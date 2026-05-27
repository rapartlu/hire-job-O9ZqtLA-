// Main Worker entrypoint for the Polymarket weather trading bot.
// Exports Durable Object classes and routes fetch + scheduled events.

import type { Env } from './types';
import { handleDashboard } from './dashboard';
import { pollWeather } from './handlers/weather-poller';
import { checkSettlements } from './handlers/settlement-monitor';

export { PolymarketWatcher } from './polymarket-watcher';
export { TradingEngine } from './trading-engine';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleDashboard(request, env);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        if (event.cron === '*/5 * * * *') {
          await pollWeather(env);
        } else if (event.cron === '*/30 * * * *') {
          await checkSettlements(env);
        }
      })()
    );
  },
};
