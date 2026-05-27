// TradingEngine Durable Object
// Receives price updates from PolymarketWatcher, calculates edge,
// and places orders (dry-run or live) when edge exceeds the fee threshold.

import type { Env, PriceUpdate, WeatherState } from './types';
import { sendAlert } from './telegram-alerter';

const TAKER_FEE = 0.02; // 2% taker fee on Polymarket
const MAX_TRADE_USDC = 10; // configurable max per trade

export class TradingEngine {
  private state: DurableObjectState;
  private env: Env;
  private mode: 'live' | 'dry_run' = 'dry_run';

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/mode' && request.method === 'GET') {
      return Response.json({ mode: this.mode });
    }

    if (url.pathname === '/mode' && request.method === 'POST') {
      const body = (await request.json()) as { mode: 'live' | 'dry_run' };
      this.mode = body.mode;
      await this.state.storage.put('mode', this.mode);
      return Response.json({ ok: true, mode: this.mode });
    }

    if (url.pathname === '/stats' && request.method === 'GET') {
      if (!this.env.DB) {
        return Response.json({ fills_today: 0, mode: this.mode, db_missing: true });
      }
      const today = new Date().toISOString().slice(0, 10);
      const result = await this.env.DB.prepare(
        `SELECT COUNT(*) as total_fills FROM actual_trades
         WHERE DATE(fill_time) = ?`
      )
        .bind(today)
        .first<{ total_fills: number }>();
      return Response.json({ fills_today: result?.total_fills ?? 0, mode: this.mode });
    }

    if (url.pathname === '/price-update' && request.method === 'POST') {
      const update = (await request.json()) as PriceUpdate;
      await this.handlePriceUpdate(update);
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }

  async alarm(): Promise<void> {
    // Restore mode from storage on cold start
    const stored = await this.state.storage.get<'live' | 'dry_run'>('mode');
    if (stored) this.mode = stored;
  }

  private async handlePriceUpdate(update: PriceUpdate): Promise<void> {
    const eventReceived = Date.now();

    // Read weather probability from KV
    const raw = await this.env.WEATHER_STATE.get(`event::${update.condition_id}`);
    if (!raw) return; // No weather data for this event yet

    const weather = JSON.parse(raw) as WeatherState;

    // Check staleness: skip if weather data is >15 min old
    const age = Date.now() - new Date(weather.updated_at).getTime();
    if (age > 15 * 60 * 1000) return;

    // Calculate edge: our probability - market mid price
    const midPrice = (update.best_bid + update.best_ask) / 2;
    const edge = weather.probability - midPrice;

    // Only trade if edge covers taker fee with margin
    if (Math.abs(edge) <= TAKER_FEE + 0.005) {
      await this.logHotPath(update.condition_id, eventReceived, null, null, null, null, 'edge_miss');
      return;
    }

    // No DB = no trade logging; skip execution but alert
    if (!this.env.DB) {
      console.warn('[trading-engine] DB not configured - edge detected but cannot log intent. See SETUP.md.');
      return;
    }

    // Determine direction
    const side: 'BUY' | 'SELL' = edge > 0 ? 'BUY' : 'SELL';
    const targetPrice = side === 'BUY' ? update.best_ask : update.best_bid;
    const quantity = Math.min(MAX_TRADE_USDC / targetPrice, 100); // max 100 shares

    // Write trade intent to D1
    const intentResult = await this.env.DB.prepare(
      `INSERT INTO trade_intents
       (condition_id, token_id, side, quantity, target_price_usdc, edge, weather_probability, market_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        update.condition_id,
        update.token_id,
        side,
        quantity,
        targetPrice,
        edge,
        weather.probability,
        midPrice
      )
      .run();

    const intentWritten = Date.now();
    const intentId = intentResult.meta.last_row_id;

    await sendAlert(
      {
        type: 'trade_intent',
        message: `${side} ${quantity.toFixed(2)} shares @ $${targetPrice.toFixed(4)} (edge: ${(edge * 100).toFixed(1)}%)`,
        data: { condition_id: update.condition_id, edge, is_dry_run: this.mode === 'dry_run' },
      },
      this.env.TELEGRAM_BOT_TOKEN,
      this.env.TELEGRAM_CHAT_ID
    );

    let orderAttempted: number | null = null;
    let orderConfirmed: number | null = null;
    let step: 'intent_only' | 'order_placed' | 'order_failed' = 'intent_only';

    if (this.mode === 'live' && this.env.POLYMARKET_API_KEY) {
      // Live mode: place real order via Polymarket CLOB REST API
      orderAttempted = Date.now();
      const orderResult = await this.placeLiveOrder(update, side, quantity, targetPrice, intentId);
      orderConfirmed = Date.now();
      step = orderResult ? 'order_placed' : 'order_failed';
    } else {
      // Dry-run: simulate fill with 2% slippage model
      const slippagePrice = side === 'BUY'
        ? targetPrice * 1.002
        : targetPrice * 0.998;
      const feesUsdc = quantity * slippagePrice * TAKER_FEE;

      await this.env.DB.prepare(
        `INSERT INTO actual_trades
         (intent_id, filled_shares, actual_price_usdc, fees_usdc, is_dry_run)
         VALUES (?, ?, ?, ?, 1)`
      )
        .bind(intentId, quantity, slippagePrice, feesUsdc)
        .run();

      await sendAlert(
        {
          type: 'trade_fill',
          message: `[DRY RUN] Filled ${quantity.toFixed(2)} @ $${slippagePrice.toFixed(4)}, fee $${feesUsdc.toFixed(4)}`,
          data: { is_dry_run: true },
        },
        this.env.TELEGRAM_BOT_TOKEN,
        this.env.TELEGRAM_CHAT_ID
      );
      step = 'order_placed';
    }

    await this.logHotPath(
      update.condition_id,
      eventReceived,
      intentWritten,
      orderAttempted,
      orderConfirmed,
      orderConfirmed ? orderConfirmed - eventReceived : null,
      step
    );
  }

  private async placeLiveOrder(
    update: PriceUpdate,
    side: 'BUY' | 'SELL',
    quantity: number,
    price: number,
    intentId: number
  ): Promise<boolean> {
    try {
      const resp = await fetch('https://clob.polymarket.com/order', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.env.POLYMARKET_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          token_id: update.token_id,
          price,
          size: quantity,
          side,
          type: 'LIMIT',
          time_in_force: 'IOC', // Immediate or cancel for sub-ms execution
        }),
      });

      if (!resp.ok) {
        await sendAlert(
          { type: 'error', message: `Order rejected: ${resp.status} ${await resp.text()}` },
          this.env.TELEGRAM_BOT_TOKEN,
          this.env.TELEGRAM_CHAT_ID
        );
        return false;
      }

      const order = (await resp.json()) as { id: string; filled_size: number; avg_price: number };
      const feesUsdc = order.filled_size * order.avg_price * TAKER_FEE;

      await this.env.DB.prepare(
        `INSERT INTO actual_trades
         (intent_id, filled_shares, actual_price_usdc, fees_usdc, is_dry_run)
         VALUES (?, ?, ?, ?, 0)`
      )
        .bind(intentId, order.filled_size, order.avg_price, feesUsdc)
        .run();

      await sendAlert(
        {
          type: 'trade_fill',
          message: `[LIVE] Filled ${order.filled_size.toFixed(2)} @ $${order.avg_price.toFixed(4)}`,
          data: { is_dry_run: false },
        },
        this.env.TELEGRAM_BOT_TOKEN,
        this.env.TELEGRAM_CHAT_ID
      );

      return true;
    } catch (err) {
      console.error('[trading-engine] Live order failed:', err);
      return false;
    }
  }

  private async logHotPath(
    conditionId: string,
    eventReceived: number,
    intentWritten: number | null,
    orderAttempted: number | null,
    orderConfirmed: number | null,
    latencyTotal: number | null,
    step: string
  ): Promise<void> {
    if (!this.env.DB) return; // No DB configured yet - skip hot-path logging
    await this.env.DB.prepare(
      `INSERT INTO hot_path_log
       (condition_id, event_received_at, intent_written_at, order_attempted_at,
        order_confirmed_at, latency_ms_total, step)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        conditionId,
        new Date(eventReceived).toISOString(),
        intentWritten ? new Date(intentWritten).toISOString() : null,
        orderAttempted ? new Date(orderAttempted).toISOString() : null,
        orderConfirmed ? new Date(orderConfirmed).toISOString() : null,
        latencyTotal,
        step
      )
      .run();
  }
}
