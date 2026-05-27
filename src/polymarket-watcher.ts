// PolymarketWatcher Durable Object
// Maintains a persistent WebSocket connection to the Polymarket CLOB feed.
// Filters for weather event markets and forwards price updates to TradingEngine.
// Handles reconnection with exponential backoff.

import type { Env, PriceUpdate } from './types';
import { sendAlert } from './telegram-alerter';

const POLYMARKET_WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/';
const MARKET_CHANNEL = 'market';
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 60_000;

interface PolymarketMessage {
  type: string;
  asset_id?: string;
  market?: string;
  price?: string;
  bid_price?: string;
  ask_price?: string;
  timestamp?: string;
}

export class PolymarketWatcher {
  private state: DurableObjectState;
  private env: Env;
  private ws: WebSocket | null = null;
  private connected = false;
  private reconnectDelay = RECONNECT_BASE_MS;
  private heartbeat: string | null = null;
  private subscriptions: Set<string> = new Set();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        connected: this.connected,
        last_heartbeat: this.heartbeat,
        subscriptions: Array.from(this.subscriptions),
      });
    }

    if (url.pathname === '/subscribe' && request.method === 'POST') {
      const body = (await request.json()) as { condition_ids: string[] };
      for (const id of body.condition_ids) {
        this.subscriptions.add(id);
      }
      if (!this.connected && this.env.POLYMARKET_API_KEY) {
        this.connect();
      }
      return Response.json({ ok: true, subscriptions: Array.from(this.subscriptions) });
    }

    if (url.pathname === '/start') {
      if (this.env.POLYMARKET_API_KEY && !this.connected) {
        this.connect();
      }
      return Response.json({ ok: true, has_credentials: !!this.env.POLYMARKET_API_KEY });
    }

    return new Response('Not found', { status: 404 });
  }

  async alarm(): Promise<void> {
    // Reconnect alarm: fired when we schedule a reconnect
    if (!this.connected && this.env.POLYMARKET_API_KEY) {
      this.connect();
    }
  }

  private connect(): void {
    if (!this.env.POLYMARKET_API_KEY) return;

    try {
      // Polymarket CLOB WS requires an API key in the Authorization header.
      // CF Workers WebSocket does not support custom headers on construction,
      // so we use a subprotocol to pass the token (a common workaround).
      this.ws = new WebSocket(POLYMARKET_WS, ['authorization', this.env.POLYMARKET_API_KEY]);

      this.ws.addEventListener('open', () => {
        this.connected = true;
        this.reconnectDelay = RECONNECT_BASE_MS;
        this.heartbeat = new Date().toISOString();

        // Subscribe to market channel for tracked events
        const sub = {
          type: 'subscribe',
          channel: MARKET_CHANNEL,
          assets_ids: Array.from(this.subscriptions),
        };
        this.ws?.send(JSON.stringify(sub));

        sendAlert(
          { type: 'ws_reconnect', message: `WebSocket connected. Tracking ${this.subscriptions.size} events.` },
          this.env.TELEGRAM_BOT_TOKEN,
          this.env.TELEGRAM_CHAT_ID
        ).catch(() => {});
      });

      this.ws.addEventListener('message', (event) => {
        this.heartbeat = new Date().toISOString();
        this.handleMessage(event.data as string);
      });

      this.ws.addEventListener('close', () => {
        this.connected = false;
        this.scheduleReconnect();
        sendAlert(
          { type: 'ws_disconnect', message: `WebSocket disconnected. Reconnecting in ${this.reconnectDelay / 1000}s.` },
          this.env.TELEGRAM_BOT_TOKEN,
          this.env.TELEGRAM_CHAT_ID
        ).catch(() => {});
      });

      this.ws.addEventListener('error', () => {
        this.connected = false;
        this.scheduleReconnect();
      });
    } catch (err) {
      console.error('[watcher] connect() failed:', err);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.state.storage.setAlarm(Date.now() + delay).catch(() => {});
  }

  private handleMessage(raw: string): void {
    try {
      // Polymarket sends arrays of events
      const messages: PolymarketMessage[] = Array.isArray(JSON.parse(raw))
        ? (JSON.parse(raw) as PolymarketMessage[])
        : [JSON.parse(raw) as PolymarketMessage];

      for (const msg of messages) {
        if (msg.type === 'price_change' && msg.asset_id && msg.market) {
          const update: PriceUpdate = {
            condition_id: msg.market,
            token_id: msg.asset_id,
            best_bid: parseFloat(msg.bid_price ?? '0'),
            best_ask: parseFloat(msg.ask_price ?? '0'),
            last_price: parseFloat(msg.price ?? '0'),
            timestamp: new Date(msg.timestamp ?? Date.now()).getTime(),
            received_at: Date.now(),
          };

          // Forward to TradingEngine DO
          const engineId = this.env.TRADING_ENGINE.idFromName('singleton');
          const engineStub = this.env.TRADING_ENGINE.get(engineId);
          engineStub
            .fetch('https://do/price-update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(update),
            })
            .catch(() => {}); // Non-fatal: don't crash WS on engine error
        }
      }
    } catch {
      // Malformed message: ignore
    }
  }
}
