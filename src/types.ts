export interface Env {
  POLYMARKET_WATCHER: DurableObjectNamespace;
  TRADING_ENGINE: DurableObjectNamespace;
  DB?: D1Database; // Optional until operator creates D1 database (see SETUP.md)
  WEATHER_STATE: KVNamespace;
  // Customer-supplied secrets (optional until live trading enabled)
  POLYMARKET_API_KEY?: string;
  POLYMARKET_WALLET?: string;
  // Fleet-generated secrets
  ADMIN_PASSWORD_HASH?: string;
  JWT_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export interface PriceUpdate {
  condition_id: string;
  token_id: string;
  best_bid: number;
  best_ask: number;
  last_price: number;
  timestamp: number;
  received_at: number;
}

export interface WeatherState {
  probability: number;
  source: 'open-meteo' | 'nws' | 'ecmwf';
  forecast_value: number;
  updated_at: string;
  condition_id: string;
}

export interface BotStatus {
  mode: 'live' | 'dry_run';
  has_credentials: boolean;
  watcher_health: 'connected' | 'disconnected' | 'no_credentials';
  last_heartbeat: string | null;
  events_tracked: number;
}
