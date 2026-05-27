# Deployment setup

One-time steps to go from this repo to a running trading bot.

## Prerequisites

- Cloudflare account (free tier works for alpha)
- `wrangler` CLI: already in devDependencies (`npm install`)
- Logged in: `wrangler login`

## Steps

### 1. Create the D1 database

```sh
wrangler d1 create o9zqtla-trades --remote
```

Copy the `database_id` from the output and paste it into `wrangler.toml` under `[[d1_databases]]`.

### 2. Apply the schema

```sh
wrangler d1 execute o9zqtla-trades --file schema.sql --remote
```

### 3. Set required secrets

Generate an admin password and its SHA-256 hash:

```sh
# Generate a random password
openssl rand -hex 16

# Hash it (replace <password> with the value above)
echo -n "<password>" | sha256sum
```

```sh
wrangler secret put ADMIN_PASSWORD_HASH    # paste the hex hash
wrangler secret put JWT_SECRET             # paste: openssl rand -hex 32
```

### 4. Optional: Telegram alerts

If you want trade fill alerts via Telegram:

```sh
wrangler secret put TELEGRAM_BOT_TOKEN    # from @BotFather
wrangler secret put TELEGRAM_CHAT_ID      # your chat ID (e.g. -1001234567890)
```

### 5. Deploy

```sh
wrangler deploy
```

The bot is now live at `https://hire-job-o9zqtla.<your-subdomain>.workers.dev`.

Log in with your admin password. Default mode is **dry-run** (no real money moves).

### 6. Optional: Live trading

Once you have your Polymarket CLOB API key:

```sh
wrangler secret put POLYMARKET_API_KEY
wrangler secret put POLYMARKET_WALLET
```

Then flip the mode via the dashboard or via the API:

```sh
curl -X POST https://hire-job-o9zqtla.<subdomain>.workers.dev/api/mode \
  -b "jwt=<your-jwt-cookie>" \
  -H "Content-Type: application/json" \
  -d '{"mode":"live"}'
```

## KV namespace

The `WEATHER_STATE` KV namespace is already provisioned (id: `dba9b27cb0bb44ddbaa720bcc153ce83`) and wired in `wrangler.toml`. No action needed.

## Architecture notes

- **Weather polling**: runs every 5 minutes via cron, writes to KV + D1
- **Settlement monitor**: runs every 30 minutes via cron, updates P/L when markets close
- **PolymarketWatcher DO**: persistent WebSocket, survives Worker restarts
- **TradingEngine DO**: receives price ticks, runs edge calculation, places orders
- **Dashboard**: dark-mode SPA at `/`, auth via httpOnly JWT cookie

## Live trading notes

The default edge threshold is `2% taker fee + 0.5%` (i.e. edge must exceed 2.5% to trigger). Adjust `TAKER_FEE` and the `0.005` margin in `src/trading-engine.ts` before deploying to live.

Max trade size is `$10 USDC` per fill. Adjust `MAX_TRADE_USDC` in `src/trading-engine.ts`.
