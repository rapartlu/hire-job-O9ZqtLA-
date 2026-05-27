// Scheduled: runs every 30 minutes.
// Checks Polymarket for resolved events and updates actual_trade P/L rows.

import type { Env } from '../types';

interface PolymarketMarket {
  condition_id: string;
  question: string;
  active: boolean;
  closed: boolean;
  tokens: Array<{ token_id: string; outcome: string; price: number }>;
}

async function fetchMarket(conditionId: string, apiKey: string): Promise<PolymarketMarket | null> {
  try {
    const resp = await fetch(
      `https://clob.polymarket.com/markets/${conditionId}`,
      { headers: { Authorization: `Bearer ${apiKey}` } }
    );
    if (!resp.ok) return null;
    return resp.json() as Promise<PolymarketMarket>;
  } catch {
    return null;
  }
}

export async function checkSettlements(env: Env): Promise<void> {
  if (!env.POLYMARKET_API_KEY || !env.DB) {
    // No credentials or no D1 database: nothing to settle
    return;
  }

  // Find actual_trades with no outcome yet
  const { results } = await env.DB.prepare(
    `SELECT at.id, at.intent_id, at.filled_shares, at.actual_price_usdc,
            ti.condition_id, ti.token_id, ti.side
     FROM actual_trades at
     JOIN trade_intents ti ON at.intent_id = ti.id
     WHERE at.outcome IS NULL
     LIMIT 50`
  ).all<{
    id: number;
    intent_id: number;
    filled_shares: number;
    actual_price_usdc: number;
    condition_id: string;
    token_id: string;
    side: string;
  }>();

  for (const row of results) {
    const market = await fetchMarket(row.condition_id, env.POLYMARKET_API_KEY);
    if (!market || !market.closed) continue;

    // Find the token outcome
    const token = market.tokens.find((t) => t.token_id === row.token_id);
    if (!token) continue;

    // Price of 1.0 = won, 0.0 = lost
    const won = token.price >= 0.99;
    const pl = won
      ? row.filled_shares * (1 - row.actual_price_usdc) // win: profit per share
      : -row.filled_shares * row.actual_price_usdc; // loss: cost basis

    await env.DB.prepare(
      `UPDATE actual_trades SET outcome = ?, pl_usdc = ? WHERE id = ?`
    )
      .bind(won ? 'win' : 'loss', pl, row.id)
      .run();

    // Update polymarket_events resolution status
    await env.DB.prepare(
      `UPDATE polymarket_events
       SET resolution_status = 'resolved',
           resolved_at = datetime('now'),
           resolved_outcome = ?
       WHERE condition_id = ?`
    )
      .bind(token.outcome, row.condition_id)
      .run();
  }
}
