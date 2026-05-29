// Management dashboard: single-page HTML + REST API.
// Handles all HTTP routes for the Worker (except scheduled events).

import type { Env, BotStatus } from './types';
import { createToken, verifyToken, tokenCookie, clearCookie, checkPassword } from './auth';

const DEFAULT_PASSWORD_HASH = 'changeme-set-ADMIN_PASSWORD_HASH-secret';

export async function handleDashboard(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // Auth endpoints
  if (path === '/auth/login' && request.method === 'POST') {
    return handleLogin(request, env);
  }
  if (path === '/auth/logout' && request.method === 'POST') {
    return new Response('OK', {
      headers: { 'Set-Cookie': clearCookie() },
    });
  }

  // API endpoints (require auth)
  if (path.startsWith('/api/')) {
    const jwtSecret = env.JWT_SECRET;
    if (!jwtSecret || !(await verifyToken(request, jwtSecret))) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return handleApi(path, request, env);
  }

  // Serve the dashboard SPA
  return new Response(getDashboardHtml(env), {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as { password?: string };
  const storedHash = env.ADMIN_PASSWORD_HASH ?? DEFAULT_PASSWORD_HASH;

  if (!body.password || !(await checkPassword(body.password, storedHash))) {
    return Response.json({ error: 'Invalid password' }, { status: 401 });
  }

  const jwtSecret = env.JWT_SECRET ?? 'dev-secret-change-me';
  const token = await createToken(jwtSecret);
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': tokenCookie(token),
    },
  });
}

async function handleApi(path: string, request: Request, env: Env): Promise<Response> {
  if (path === '/api/status') {
    return Response.json(await getStatus(env));
  }

  if (path === '/api/mode' && request.method === 'POST') {
    const body = (await request.json()) as { mode: 'live' | 'dry_run' };
    const engineId = env.TRADING_ENGINE.idFromName('singleton');
    const engine = env.TRADING_ENGINE.get(engineId);
    const resp = await engine.fetch('https://do/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: body.mode }),
    });
    return resp;
  }

  if (path === '/api/trades') {
    if (!env.DB) return Response.json({ trades: [], total: 0, db_missing: true });
    const url = new URL(request.url);
    const limit = parseInt(url.searchParams.get('limit') ?? '50');
    const offset = parseInt(url.searchParams.get('offset') ?? '0');
    const { results } = await env.DB.prepare(
      `SELECT at.id, at.intent_id, pe.question, ti.side, ti.quantity,
              ti.target_price_usdc, at.actual_price_usdc, at.fees_usdc,
              at.fill_time, at.is_dry_run, at.outcome, at.pl_usdc
       FROM actual_trades at
       JOIN trade_intents ti ON at.intent_id = ti.id
       JOIN polymarket_events pe ON ti.condition_id = pe.condition_id
       ORDER BY at.fill_time DESC
       LIMIT ? OFFSET ?`
    )
      .bind(limit, offset)
      .all();
    const total = await env.DB.prepare('SELECT COUNT(*) as n FROM actual_trades').first<{ n: number }>();
    return Response.json({ trades: results, total: total?.n ?? 0 });
  }

  if (path === '/api/pnl') {
    if (!env.DB) return Response.json({ total_fills: 0, wins: 0, losses: 0, pending_resolution: 0, total_pl_usdc: 0, live_fills: 0, dry_run_fills: 0, db_missing: true });
    const result = await env.DB.prepare(
      `SELECT
         COUNT(*) as total_fills,
         SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) as wins,
         SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) as losses,
         SUM(CASE WHEN outcome IS NULL THEN 1 ELSE 0 END) as pending_resolution,
         COALESCE(SUM(pl_usdc), 0) as total_pl_usdc,
         SUM(CASE WHEN is_dry_run=0 THEN 1 ELSE 0 END) as live_fills,
         SUM(CASE WHEN is_dry_run=1 THEN 1 ELSE 0 END) as dry_run_fills
       FROM actual_trades`
    ).first();
    return Response.json(result);
  }

  if (path === '/api/events') {
    if (!env.DB) {
      // DB not configured - read what we have from KV only
      return Response.json({ events: [], db_missing: true });
    }
    const { results } = await env.DB.prepare(
      `SELECT condition_id, question, resolution_status FROM polymarket_events`
    ).all<{ condition_id: string; question: string; resolution_status: string }>();

    const events = await Promise.all(
      results.map(async (row) => {
        const raw = await env.WEATHER_STATE.get(`event::${row.condition_id}`);
        const weather = raw ? (JSON.parse(raw) as { probability: number; updated_at: string }) : null;
        return {
          ...row,
          probability: weather?.probability ?? null,
          updated_at: weather?.updated_at ?? null,
        };
      })
    );
    return Response.json({ events });
  }

  if (path === '/api/performance') {
    if (!env.DB) return Response.json({ logs: [], db_missing: true });
    const url = new URL(request.url);
    const limit = parseInt(url.searchParams.get('limit') ?? '100');
    const { results } = await env.DB.prepare(
      `SELECT condition_id, event_received_at, latency_ms_total, step
       FROM hot_path_log ORDER BY id DESC LIMIT ?`
    )
      .bind(limit)
      .all();
    return Response.json({ logs: results });
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

async function getStatus(env: Env): Promise<BotStatus> {
  const hasCredentials = !!env.POLYMARKET_API_KEY;
  const engineId = env.TRADING_ENGINE.idFromName('singleton');
  const engine = env.TRADING_ENGINE.get(engineId);

  let mode: 'live' | 'dry_run' = 'dry_run';
  try {
    const resp = await engine.fetch('https://do/mode');
    const data = (await resp.json()) as { mode: 'live' | 'dry_run' };
    mode = data.mode;
  } catch {
    // Engine not yet initialised
  }

  let watcherHealth: BotStatus['watcher_health'] = 'no_credentials';
  let lastHeartbeat: string | null = null;

  if (hasCredentials) {
    const watcherId = env.POLYMARKET_WATCHER.idFromName('singleton');
    const watcher = env.POLYMARKET_WATCHER.get(watcherId);
    try {
      const resp = await watcher.fetch('https://do/health');
      const data = (await resp.json()) as { connected: boolean; last_heartbeat: string | null };
      watcherHealth = data.connected ? 'connected' : 'disconnected';
      lastHeartbeat = data.last_heartbeat;
    } catch {
      watcherHealth = 'disconnected';
    }
  }

  let eventsTracked = 0;
  if (env.DB) {
    const eventsCount = await env.DB.prepare('SELECT COUNT(*) as n FROM polymarket_events')
      .first<{ n: number }>();
    eventsTracked = eventsCount?.n ?? 0;
  }

  return {
    mode,
    has_credentials: hasCredentials,
    watcher_health: watcherHealth,
    last_heartbeat: lastHeartbeat,
    events_tracked: eventsTracked,
  };
}

function getDashboardHtml(env: Env): string {
  const hasCredentials = !!env.POLYMARKET_API_KEY;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Polymarket Weather Bot</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='80' font-size='80'>📈</text></svg>">
<style>
  :root {
    --bg: #0d0d14;
    --card: #13131f;
    --border: #1e1e2e;
    --accent: #7c3aed;
    --accent-dim: #4c1d95;
    --green: #22c55e;
    --red: #ef4444;
    --yellow: #eab308;
    --text: #e2e8f0;
    --muted: #64748b;
    --font: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: var(--font);
    font-size: 13px;
    min-height: 100vh;
  }
  header {
    background: var(--card);
    border-bottom: 1px solid var(--border);
    padding: 16px 24px;
    display: flex;
    align-items: center;
    gap: 12px;
  }
  header h1 { font-size: 16px; letter-spacing: 0.05em; }
  .badge {
    padding: 2px 8px;
    border-radius: 9999px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .badge-green { background: #14532d; color: var(--green); }
  .badge-red { background: #450a0a; color: var(--red); }
  .badge-yellow { background: #422006; color: var(--yellow); }
  .badge-purple { background: var(--accent-dim); color: #c4b5fd; }
  main { padding: 24px; max-width: 1200px; margin: 0 auto; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin-bottom: 24px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 20px;
  }
  .card h2 { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.1em; margin-bottom: 12px; }
  .stat { font-size: 28px; font-weight: 700; line-height: 1; }
  .stat-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }
  .status-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .dot-green { background: var(--green); box-shadow: 0 0 6px var(--green); }
  .dot-red { background: var(--red); }
  .dot-yellow { background: var(--yellow); animation: pulse 1.5s ease-in-out infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.3; } }
  .toggle-btn {
    background: var(--accent);
    border: none;
    border-radius: 6px;
    color: white;
    cursor: pointer;
    font-family: var(--font);
    font-size: 12px;
    padding: 8px 16px;
    transition: background 0.2s;
  }
  .toggle-btn:hover { background: #6d28d9; }
  .toggle-btn:disabled { background: var(--border); color: var(--muted); cursor: not-allowed; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { color: var(--muted); font-weight: 500; text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--border); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  td { padding: 8px 12px; border-bottom: 1px solid var(--border); }
  tr:last-child td { border-bottom: none; }
  .login-overlay {
    position: fixed; inset: 0;
    background: var(--bg);
    display: flex; align-items: center; justify-content: center;
    z-index: 100;
  }
  .login-box {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 32px;
    width: 340px;
  }
  .login-box h2 { font-size: 16px; margin-bottom: 20px; }
  .login-box input {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-family: var(--font);
    font-size: 13px;
    padding: 10px 14px;
    width: 100%;
    margin-bottom: 12px;
    outline: none;
  }
  .login-box input:focus { border-color: var(--accent); }
  .section-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .section-header h2 { font-size: 14px; }
  .cred-notice {
    background: #422006;
    border: 1px solid #92400e;
    border-radius: 8px;
    padding: 16px;
    margin-bottom: 24px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--yellow);
  }
  footer {
    text-align: center;
    padding: 24px;
    color: var(--muted);
    font-size: 11px;
    border-top: 1px solid var(--border);
    margin-top: 48px;
  }
</style>
</head>
<body>

<div class="login-overlay" id="loginOverlay">
  <div class="login-box">
    <h2>⚡ Polymarket Bot</h2>
    <input type="password" id="passwordInput" placeholder="Password" autocomplete="current-password">
    <button class="toggle-btn" style="width:100%" onclick="login()">Sign in</button>
    <p id="loginError" style="color:var(--red);font-size:11px;margin-top:8px;display:none">Invalid password</p>
  </div>
</div>

<header>
  <span>⚡</span>
  <h1>Polymarket Weather Bot</h1>
  <span id="modeBadge" class="badge badge-purple">DRY RUN</span>
  <span id="watcherBadge" class="badge badge-yellow">CONNECTING</span>
  <div style="flex:1"></div>
  <button class="toggle-btn" id="modeBtn" onclick="toggleMode()">Switch to LIVE</button>
</header>

<main>

${!hasCredentials ? `
<div class="cred-notice">
  ⚠️ <strong>Awaiting Polymarket credentials</strong> — The bot infrastructure is live and weather data is flowing.
  To enable trading, supply your Polymarket API key and wallet address via:<br><br>
  <code>wrangler secret put POLYMARKET_API_KEY --name o9zqtla-polymarket</code><br>
  <code>wrangler secret put POLYMARKET_WALLET --name o9zqtla-polymarket</code><br><br>
  Once set, the bot will connect to Polymarket and begin tracking weather event markets.
</div>
` : ''}

<div class="grid" id="statsGrid">
  <div class="card">
    <h2>Status</h2>
    <div class="status-row"><div class="dot dot-yellow" id="watcherDot"></div><span id="watcherStatus">Checking...</span></div>
    <div class="status-row"><div class="dot" style="background:var(--accent)"></div><span id="modeStatus">Dry run</span></div>
    <div class="stat-sub" id="lastHeartbeat">Last heartbeat: —</div>
  </div>
  <div class="card">
    <h2>P&L</h2>
    <div class="stat" id="totalPl">$0.00</div>
    <div class="stat-sub" id="plBreakdown">0 wins / 0 losses / 0 pending</div>
  </div>
  <div class="card">
    <h2>Events Tracked</h2>
    <div class="stat" id="eventsTracked">0</div>
    <div class="stat-sub">Weather markets monitored</div>
  </div>
  <div class="card">
    <h2>Fills Today</h2>
    <div class="stat" id="fillsToday">—</div>
    <div class="stat-sub">Trades executed (incl. dry run)</div>
  </div>
</div>

<div class="card" style="margin-bottom:16px">
  <div class="section-header">
    <h2>Weather Events &amp; Probabilities</h2>
    <button class="toggle-btn" onclick="loadEvents()">Refresh</button>
  </div>
  <table>
    <thead><tr><th>Event</th><th>Probability</th><th>Status</th><th>Updated</th></tr></thead>
    <tbody id="eventsTable"><tr><td colspan="4" style="color:var(--muted)">Loading...</td></tr></tbody>
  </table>
</div>

<div class="card" style="margin-bottom:16px">
  <div class="section-header">
    <h2>Recent Trades</h2>
    <button class="toggle-btn" onclick="loadTrades()">Refresh</button>
  </div>
  <table>
    <thead><tr><th>Event</th><th>Side</th><th>Qty</th><th>Price</th><th>Outcome</th><th>P/L</th><th>Mode</th><th>Time</th></tr></thead>
    <tbody id="tradesTable"><tr><td colspan="8" style="color:var(--muted)">No trades yet</td></tr></tbody>
  </table>
</div>

<div class="card">
  <div class="section-header"><h2>Hot Path Performance</h2><button class="toggle-btn" onclick="loadPerf()">Refresh</button></div>
  <table>
    <thead><tr><th>Event</th><th>Latency (ms)</th><th>Step</th><th>Time</th></tr></thead>
    <tbody id="perfTable"><tr><td colspan="4" style="color:var(--muted)">No data</td></tr></tbody>
  </table>
</div>

</main>

<footer>Built by Fleet · Alpha access</footer>

<script>
let isLive = false;

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (r.status === 401) { document.getElementById('loginOverlay').style.display = 'flex'; return null; }
  return r.json();
}

async function login() {
  const pw = document.getElementById('passwordInput').value;
  const r = await fetch('/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({password:pw}) });
  if (r.ok) {
    document.getElementById('loginOverlay').style.display = 'none';
    init();
  } else {
    document.getElementById('loginError').style.display = 'block';
  }
}
document.getElementById('passwordInput').addEventListener('keydown', e => { if (e.key==='Enter') login(); });

async function loadStatus() {
  const d = await api('/api/status');
  if (!d) return;
  isLive = d.mode === 'live';
  const modeBtn = document.getElementById('modeBtn');
  const modeBadge = document.getElementById('modeBadge');
  const watcherBadge = document.getElementById('watcherBadge');
  const watcherDot = document.getElementById('watcherDot');
  modeBtn.textContent = isLive ? 'Switch to DRY RUN' : 'Switch to LIVE';
  modeBtn.disabled = !d.has_credentials;
  modeBadge.textContent = isLive ? 'LIVE' : 'DRY RUN';
  modeBadge.className = 'badge ' + (isLive ? 'badge-green' : 'badge-purple');
  document.getElementById('modeStatus').textContent = isLive ? 'Live trading active' : 'Dry run (simulated)';

  const wh = d.watcher_health;
  watcherBadge.textContent = wh.replace('_',' ').toUpperCase();
  watcherBadge.className = 'badge ' + (wh==='connected' ? 'badge-green' : wh==='no_credentials' ? 'badge-yellow' : 'badge-red');
  watcherDot.className = 'dot ' + (wh==='connected' ? 'dot-green' : wh==='no_credentials' ? 'dot-yellow' : 'dot-red');
  document.getElementById('watcherStatus').textContent = wh==='connected' ? 'WebSocket connected' : wh==='no_credentials' ? 'No credentials configured' : 'WebSocket disconnected';
  document.getElementById('lastHeartbeat').textContent = d.last_heartbeat ? 'Last heartbeat: ' + new Date(d.last_heartbeat).toLocaleTimeString() : 'No heartbeat yet';
  document.getElementById('eventsTracked').textContent = d.events_tracked;
}

async function loadPnl() {
  const d = await api('/api/pnl');
  if (!d) return;
  const pl = parseFloat(d.total_pl_usdc ?? 0);
  document.getElementById('totalPl').textContent = (pl >= 0 ? '+' : '') + '$' + pl.toFixed(2);
  document.getElementById('totalPl').style.color = pl >= 0 ? 'var(--green)' : 'var(--red)';
  document.getElementById('plBreakdown').textContent = \`\${d.wins||0} wins / \${d.losses||0} losses / \${d.pending_resolution||0} pending\`;
  document.getElementById('fillsToday').textContent = (d.total_fills ?? 0).toString();
}

async function loadEvents() {
  const d = await api('/api/events');
  if (!d) return;
  const tb = document.getElementById('eventsTable');
  if (!d.events.length) { tb.innerHTML = '<tr><td colspan="4" style="color:var(--muted)">No events tracked yet. Weather poller runs every 5 minutes.</td></tr>'; return; }
  tb.innerHTML = d.events.map(e => \`
    <tr>
      <td>\${e.question}</td>
      <td>\${e.probability != null ? (e.probability*100).toFixed(1)+'%' : '—'}</td>
      <td><span class="badge \${e.resolution_status==='unresolved'?'badge-purple':'badge-green'}">\${e.resolution_status}</span></td>
      <td>\${e.updated_at ? new Date(e.updated_at).toLocaleTimeString() : '—'}</td>
    </tr>\`).join('');
}

async function loadTrades() {
  const d = await api('/api/trades');
  if (!d) return;
  const tb = document.getElementById('tradesTable');
  if (!d.trades.length) { tb.innerHTML = '<tr><td colspan="8" style="color:var(--muted)">No trades yet</td></tr>'; return; }
  tb.innerHTML = d.trades.map(t => {
    const pl = t.pl_usdc != null ? ((t.pl_usdc>=0?'+':'')+\`$\${parseFloat(t.pl_usdc).toFixed(4)}\`) : '—';
    const plColor = t.pl_usdc==null ? '' : t.pl_usdc>=0 ? 'color:var(--green)' : 'color:var(--red)';
    return \`<tr>
      <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${t.question}</td>
      <td>\${t.side}</td>
      <td>\${parseFloat(t.quantity).toFixed(2)}</td>
      <td>$\${parseFloat(t.actual_price_usdc).toFixed(4)}</td>
      <td>\${t.outcome ?? '⏳'}</td>
      <td style="\${plColor}">\${pl}</td>
      <td><span class="badge \${t.is_dry_run?'badge-purple':'badge-green'}">\${t.is_dry_run?'DRY':'LIVE'}</span></td>
      <td>\${new Date(t.fill_time).toLocaleTimeString()}</td>
    </tr>\`;
  }).join('');
}

async function loadPerf() {
  const d = await api('/api/performance?limit=20');
  if (!d) return;
  const tb = document.getElementById('perfTable');
  if (!d.logs.length) { tb.innerHTML = '<tr><td colspan="4" style="color:var(--muted)">No data yet</td></tr>'; return; }
  tb.innerHTML = d.logs.map(l => \`
    <tr>
      <td style="max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${l.condition_id ?? '—'}</td>
      <td>\${l.latency_ms_total != null ? l.latency_ms_total.toFixed(1) : '—'}</td>
      <td>\${l.step}</td>
      <td>\${new Date(l.event_received_at).toLocaleTimeString()}</td>
    </tr>\`).join('');
}

async function toggleMode() {
  const newMode = isLive ? 'dry_run' : 'live';
  if (newMode === 'live' && !confirm('Switch to LIVE trading? Real money will be spent.')) return;
  await api('/api/mode', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({mode:newMode}) });
  await loadStatus();
}

async function init() {
  await loadStatus();
  await loadPnl();
  await loadEvents();
  await loadTrades();
  await loadPerf();
  setInterval(() => { loadStatus(); loadPnl(); }, 15000);
  setInterval(() => { loadEvents(); loadTrades(); loadPerf(); }, 30000);
}

// Auto-init if already logged in
fetch('/api/status').then(r => {
  if (r.ok) { document.getElementById('loginOverlay').style.display='none'; init(); }
}).catch(() => {});
</script>

</body>
</html>`;
}
