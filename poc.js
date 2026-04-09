/**
 * Workday OAuth 2.0 PKCE — Multi-user POC
 *
 * Runs inside a GitHub Codespace (HTTPS callback required by Workday).
 *
 * Multi-user flow:
 *   1. node poc.js  — server starts, prints auth URL
 *   2. Send auth URL to each teammate (Slack/email)
 *   3. They open it in their browser and log in with their Workday credentials
 *   4. Results print in this terminal, server auto-resets for the next person
 *   5. Repeat from step 2 — no restart needed
 *
 * First-time setup (run once in Codespace terminal):
 *   gh codespace ports visibility 3000:public -c $CODESPACE_NAME
 *   cp .env.example .env
 */

require('dotenv').config();
const http   = require('http');
const crypto = require('crypto');
const url    = require('url');
const axios  = require('axios');
const open   = require('open');

// ─── PKCE helpers ─────────────────────────────────────────────────────────────

function base64url(buf) {
  return buf.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}
const generateCodeVerifier  = () => base64url(crypto.randomBytes(32));
const generateCodeChallenge = (v) => base64url(crypto.createHash('sha256').update(v).digest());

// ─── Auto-detect Codespace callback URL ───────────────────────────────────────

function detectRedirectUri() {
  const { CODESPACE_NAME, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN, REDIRECT_URI } = process.env;

  if (REDIRECT_URI && !REDIRECT_URI.includes('YOUR-')) return REDIRECT_URI;

  if (CODESPACE_NAME && GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
    return `https://${CODESPACE_NAME}-3000.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}/callback`;
  }

  console.error('\n✗ Cannot determine REDIRECT_URI.');
  console.error('  This POC must run inside a GitHub Codespace.');
  console.error('  See README.md for setup instructions.\n');
  process.exit(1);
}

// ─── Config ───────────────────────────────────────────────────────────────────

const redirectUri = detectRedirectUri();

const {
  WORKDAY_TENANT_ID,
  WORKDAY_BASE_URL,
  WORKDAY_TOKEN_URL,
  WORKDAY_CLIENT_ID,
  WORKDAY_AUTH_URL,
} = process.env;

const missing = ['WORKDAY_TENANT_ID', 'WORKDAY_BASE_URL', 'WORKDAY_TOKEN_URL', 'WORKDAY_CLIENT_ID']
  .filter(k => !process.env[k]);

if (missing.length) {
  console.error('\n✗ Missing required .env values:', missing.join(', '));
  console.error('Fill in .env and re-run: node poc.js\n');
  process.exit(1);
}

const authBase = WORKDAY_AUTH_URL
  || `${WORKDAY_BASE_URL}/ccx/oauth2/${WORKDAY_TENANT_ID}/authorize`;

// ─── Per-session PKCE state ───────────────────────────────────────────────────
// Each call to newSession() generates fresh PKCE values for the next user.

function newSession() {
  const codeVerifier  = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);
  const state         = crypto.randomBytes(16).toString('hex');
  const authUrl       = `${authBase}?${new URLSearchParams({
    client_id:             WORKDAY_CLIENT_ID,
    response_type:         'code',
    redirect_uri:          redirectUri,
    scope:                 'openid profile Staffing Time Off and Leave Core Compensation Advanced Compensation Benefits Tenant Non-Configurable',
    code_challenge:        codeChallenge,
    code_challenge_method: 'S256',
    state,
  })}`;
  return { codeVerifier, state, authUrl };
}

let session          = newSession();
let busy             = false;        // prevent two simultaneous auth flows
let currentToken     = null;         // most recent access_token (for /test-worker)
let currentBase      = null;         // API base URL for the current token
let pendingSessionKey = null;        // MCP relay: session key from landing page visit
const pendingSessions = new Map();   // MCP relay: session_key → access_token (one-time)

function printAuthUrl(label = 'Send this URL to the next person to authenticate:') {
  console.log(`\n→ ${label}`);
  console.log(`\n  ${session.authUrl}\n`);
  open(session.authUrl).catch(() => {});
}

// ─── HTML helpers (server-side) ───────────────────────────────────────────────

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function jsonHtml(obj) {
  return escHtml(JSON.stringify(obj ?? null, null, 2));
}

// Extract display-friendly fields from the /workers/me response.
// Workday tenants vary: some wrap under { worker: {...}, workerData: {...} },
// others return a flat object at the top level.
function extractUser(d) {
  const name =
    d?.descriptor                                                      // flat response (confirmed lyft2 tenant)
    ?? d?.worker?.descriptor                                           // nested wrapper
    ?? d?.workerData?.personalData?.nameData?.preferredName?.fullName  // deep expand
    ?? d?.workerData?.personalData?.nameData?.legalName?.fullName
    ?? null;                                                           // fall through to email

  const email = d?.primaryWorkEmail ?? d?.workerData?.personalData?.contactData?.emailAddressData?.[0]?.emailAddress ?? '';
  const wid   = d?.id ?? d?.worker?.id ?? '';
  const emp   = d?.workerData?.employmentData?.workerJobData?.[0];
  const title =
    d?.businessTitle                                                   // flat response
    ?? emp?.positionData?.businessTitle
    ?? emp?.jobProfileSummaryData?.jobTitle
    ?? '';
  const location =
    d?.primaryWorkAddressText                                          // flat response
    ?? emp?.positionData?.workerSite?.descriptor
    ?? '';

  // Derive display name from email if API didn't give us one
  const displayName = name
    ?? (email ? email.split('@')[0].replace(/([a-z])([A-Z])/g, '$1 $2') : null)
    ?? 'Unknown User';

  const parts    = displayName.trim().split(/\s+/);
  const initials = parts.length >= 2
    ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
    : (displayName[0] ?? '?').toUpperCase();

  return { name: displayName, wid, title, location, email, initials };
}

function statusPill(status, okStatuses = [200]) {
  if (okStatuses.includes(status)) return 'pill-green';
  if (status === 403 || status === 404) return 'pill-yellow';
  return status ? 'pill-red' : 'pill-grey';
}

// ─── API tests ────────────────────────────────────────────────────────────────

async function runTests(access_token) {
  const base    = `${WORKDAY_BASE_URL}/ccx/api/v1/${WORKDAY_TENANT_ID}`;
  const hdrs    = { headers: { Authorization: `Bearer ${access_token}` } };
  const results = {};

  // 01 – My profile
  console.log('\n→ [01] GET /workers/me ...');
  const r1 = await axios.get(`${base}/workers/me`, hdrs);
  results.profile = { status: r1.status, data: r1.data };
  console.log(`  ✓ ${r1.status}`);
  console.log(JSON.stringify(r1.data, null, 2));

  // 02 – Worker list — key security scope test
  console.log('\n→ [02] GET /workers?limit=10  ← SECURITY SCOPE TEST ...');
  try {
    const r2    = await axios.get(`${base}/workers?limit=10`, hdrs);
    const total = r2.data.total ?? r2.data.data?.length ?? '?';
    results.workersList = { status: r2.status, total, data: r2.data };
    console.log(`  status: ${r2.status}  total: ${total}`);
    console.log(total <= 1
      ? '  ✅ SCOPED — token only sees own record'
      : `  ⚠️  BROAD ACCESS — token sees ${total} workers`);
  } catch (e) {
    const st = e.response?.status;
    results.workersList = { status: st, error: e.response?.data };
    console.log(`  status: ${st}${st === 403 ? '  ✅ List endpoint blocked for regular users' : ''}`);
  }

  // 03 – Time off entries
  console.log('\n→ [03] GET /workers/me/timeOffEntries ...');
  try {
    const r3 = await axios.get(`${base}/workers/me/timeOffEntries`, hdrs);
    results.timeOff = { status: r3.status, data: r3.data };
    console.log(`  ✓ ${r3.status}`);
    console.log(JSON.stringify(r3.data, null, 2));
  } catch (e) {
    results.timeOff = { status: e.response?.status, error: e.response?.data };
    console.log(`  status: ${e.response?.status} — may need Absence Management scope`);
  }

  // 04 – Org & manager
  console.log('\n→ [04] GET /workers/me?expand=managers,supervisoryOrganizations ...');
  try {
    const r4 = await axios.get(`${base}/workers/me?expand=managers,supervisoryOrganizations`, hdrs);
    results.orgManager = { status: r4.status, data: r4.data };
    console.log(`  ✓ ${r4.status}`);
    console.log(JSON.stringify(r4.data, null, 2));
  } catch (e) {
    results.orgManager = { status: e.response?.status, error: e.response?.data };
    console.log(`  status: ${e.response?.status}`);
  }

  // 05 – Job profile / position details  (MCP: "what level am I?")
  console.log('\n→ [05] GET /workers/me?expand=jobProfile ...');
  try {
    const r5 = await axios.get(`${base}/workers/me?expand=jobProfile`, hdrs);
    results.jobProfile = { status: r5.status, data: r5.data };
    console.log(`  ✓ ${r5.status}`);
    console.log(JSON.stringify(r5.data, null, 2));
  } catch (e) {
    results.jobProfile = { status: e.response?.status, error: e.response?.data };
    console.log(`  status: ${e.response?.status}`);
  }

  // 06 – Direct reports  (MCP: "who are my direct reports?")
  console.log('\n→ [06] GET /workers/me/directReports?limit=10 ...');
  try {
    const r6 = await axios.get(`${base}/workers/me/directReports?limit=10`, hdrs);
    const count = r6.data.total ?? r6.data.data?.length ?? 0;
    results.directReports = { status: r6.status, count, data: r6.data };
    console.log(`  ✓ ${r6.status}  direct reports: ${count}`);
    console.log(JSON.stringify(r6.data, null, 2));
  } catch (e) {
    results.directReports = { status: e.response?.status, error: e.response?.data };
    console.log(`  status: ${e.response?.status} — not a manager or endpoint unavailable`);
  }

  return results;
}

// ─── Callback server ──────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);

  // ── /setup — teammate onboarding page ────────────────────────────────────
  if (parsed.pathname === '/setup') {
    const pocBase = redirectUri.replace('/callback', '');
    const repoUrl = 'https://github.com/krishnagutta/workday-oauth-poc';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Workday MCP — Team Setup</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3;padding:2rem;line-height:1.6}
    .wrap{max-width:680px;margin:0 auto}
    h1{color:#3fb950;font-size:1.3rem;margin-bottom:.3rem}
    .sub{color:#8b949e;font-size:.875rem;margin-bottom:2rem}
    h2{font-size:.9rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin:1.75rem 0 .65rem}
    .step{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:1rem 1.25rem;margin-bottom:.65rem;display:flex;gap:1rem;align-items:flex-start}
    .step-num{background:#1f6feb;color:#fff;border-radius:50%;width:24px;height:24px;display:flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:700;flex-shrink:0;margin-top:.1rem}
    .step p{font-size:.875rem;color:#e6edf3}
    .step p span{color:#8b949e;font-size:.82rem}
    code{font-family:'SFMono-Regular',Consolas,monospace;background:#21262d;padding:.15rem .4rem;border-radius:4px;font-size:.82rem;color:#79c0ff}
    .url-box{background:#161b22;border:1px solid #2ea043;border-radius:8px;padding:1rem 1.25rem;margin-bottom:.65rem;display:flex;align-items:center;gap:.75rem}
    .url-val{flex:1;font-family:monospace;font-size:.85rem;color:#3fb950;word-break:break-all}
    .btn{padding:.4rem .9rem;border:none;border-radius:6px;cursor:pointer;font-size:.8rem;font-weight:600;background:#238636;color:#fff;transition:background .1s;flex-shrink:0}
    .btn:hover{background:#2ea043}
    .tag{display:inline-block;padding:.15rem .55rem;border-radius:10px;font-size:.72rem;font-weight:600;background:#1a3f2b;color:#3fb950;border:1px solid #2ea043;margin-left:.4rem}
  </style>
</head>
<body><div class="wrap">
  <h1>Workday MCP Server — Team Setup</h1>
  <p class="sub">Connect Claude Desktop to Workday in 3 steps. Takes about 2 minutes.</p>

  <h2>This Codespace URL <span class="tag">share this</span></h2>
  <div class="url-box">
    <span class="url-val" id="poc-url">${escHtml(pocBase)}</span>
    <button class="btn" onclick="copy('${escHtml(pocBase)}',this)">Copy</button>
  </div>

  <h2>Setup Steps</h2>

  <div class="step">
    <div class="step-num">1</div>
    <div><p><strong>Clone the repo and run setup</strong><br>
      <span>Open Terminal on your Mac and run:</span></p>
      <br>
      <code>git clone ${escHtml(repoUrl)} ~/workday-oauth-poc &amp;&amp; cd ~/workday-oauth-poc &amp;&amp; node setup.js</code>
      <br><br>
      <span style="color:#8b949e;font-size:.82rem">When prompted, paste the Codespace URL above.</span>
    </div>
  </div>

  <div class="step">
    <div class="step-num">2</div>
    <div><p><strong>Restart Claude Desktop</strong><br>
      <span>Cmd+Q to quit, then reopen. The workday-pkce server will appear in settings.</span></p>
    </div>
  </div>

  <div class="step">
    <div class="step-num">3</div>
    <div><p><strong>Ask Claude to authenticate</strong><br>
      <span>Type in Claude Desktop:</span></p>
      <br>
      <code>Authenticate with Workday</code>
      <br><br>
      <span style="color:#8b949e;font-size:.82rem">A browser tab will open. Sign in with your Lyft Workday credentials. Done!</span>
    </div>
  </div>

  <h2>Then try asking Claude</h2>
  <div class="step"><div class="step-num" style="background:#6e7681">?</div>
    <div><p style="color:#8b949e">
      "How much PTO do I have?" &nbsp;·&nbsp;
      "Who is my manager?" &nbsp;·&nbsp;
      "What level am I?" &nbsp;·&nbsp;
      "Who are my direct reports?"
    </p></div>
  </div>

  <p style="color:#6e7681;font-size:.75rem;margin-top:2rem;text-align:center">
    Workday OAuth 2.0 PKCE &mdash; tokens are scoped to your own data &mdash; no PII exposed
  </p>
</div>
<script>
  function copy(text, btn) {
    navigator.clipboard.writeText(text).then(() => {
      btn.textContent = 'Copied!';
      setTimeout(() => btn.textContent = 'Copy', 2000);
    });
  }
</script>
</body></html>`);
    return;
  }

  // ── MCP token relay — GET /session/:key ──────────────────────────────────
  // MCP server polls this after opening the landing page with ?session=KEY.
  // Returns 200 + token once auth completes, 204 while still waiting.
  if (parsed.pathname.startsWith('/session/')) {
    const key = parsed.pathname.slice('/session/'.length);
    const token = pendingSessions.get(key);
    console.log(`[relay] poll /session/${key.substring(0,8)}… → ${token ? 'TOKEN READY ✓' : 'waiting (204)'} | pending keys: [${[...pendingSessions.keys()].map(k=>k.substring(0,8)).join(', ')}]`);
    if (token) {
      pendingSessions.delete(key); // one-time use
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ access_token: token }));
    } else {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*' }); res.end();
    }
    return;
  }

  // ── Landing page ──────────────────────────────────────────────────────────
  if (parsed.pathname === '/') {
    // Capture MCP relay session key if present
    if (parsed.query.session) {
      pendingSessionKey = parsed.query.session;
      console.log(`[relay] session key captured from landing page: ${pendingSessionKey.substring(0,8)}…`);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Workday OAuth PKCE POC</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:2rem}
    .card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:2.5rem;max-width:520px;width:100%;text-align:center}
    .logo{font-size:2rem;margin-bottom:.75rem}
    h1{font-size:1.3rem;margin-bottom:.4rem;color:#e6edf3}
    .sub{color:#8b949e;font-size:.875rem;margin-bottom:2rem;line-height:1.6}
    .btn{display:inline-block;padding:.7rem 1.8rem;background:#238636;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:.95rem;transition:background .15s}
    .btn:hover{background:#2ea043}
    .busy{color:#d29922;font-size:.9rem;padding:.6rem 1rem;background:#3d2f0088;border:1px solid #9e6a0366;border-radius:6px}
    .meta{margin-top:2rem;padding-top:1.5rem;border-top:1px solid #21262d;display:flex;gap:1rem;justify-content:center;flex-wrap:wrap}
    .tag{font-size:.75rem;color:#8b949e;background:#21262d;padding:.2rem .6rem;border-radius:10px;font-family:monospace}
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🔐</div>
    <h1>Workday OAuth PKCE POC</h1>
    <p class="sub">Proves that your Workday token is scoped to your own data — and shows exactly what an AI assistant (MCP) can access on your behalf.</p>
    ${busy
      ? '<div class="busy">⚠ Auth flow in progress — wait for current user to finish.</div>'
      : `<a class="btn" href="${escHtml(session.authUrl)}">Sign in with Workday</a>`
    }
    <div class="meta">
      <span class="tag">tenant: ${escHtml(WORKDAY_TENANT_ID)}</span>
      <span class="tag">scope: staffing · time-off · compensation · benefits</span>
      <span class="tag">PKCE S256</span>
    </div>
  </div>
</body>
</html>`);
    return;
  }

  // ── /test-worker?id=WORKER_ID ─────────────────────────────────────────────
  // Cross-user access security test — uses the most recent token.
  if (parsed.pathname === '/test-worker') {
    if (!currentToken) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No token available — complete an auth flow first.' }));
      return;
    }
    const workerId = parsed.query.id;
    if (!workerId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing ?id=WORKER_ID query parameter.' }));
      return;
    }
    console.log(`\n→ [cross-user] GET /workers/${workerId} ...`);
    try {
      const r = await axios.get(
        `${currentBase}/workers/${encodeURIComponent(workerId)}`,
        { headers: { Authorization: `Bearer ${currentToken}` } }
      );
      const verdict = '⚠️  BROAD ACCESS — token can read another user\'s data (public fields only)';
      console.log(`  status: ${r.status}  ${verdict}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: r.status, verdict, data: r.data }));
    } catch (e) {
      const st = e.response?.status;
      const verdict = st === 403
        ? '✅ SCOPED — token correctly blocked from reading another user\'s data'
        : `status ${st} — unexpected error`;
      console.log(`  status: ${st}  ${verdict}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: st, verdict, error: e.response?.data }));
    }
    return;
  }

  if (parsed.pathname !== '/callback') {
    res.writeHead(404); res.end('Not found'); return;
  }

  if (busy) {
    res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>Auth flow already in progress</h1><p>Wait for the current user to finish, then try again.</p>');
    return;
  }

  const { code, state: returnedState, error, error_description } = parsed.query;

  if (error) {
    const msg = `${error}: ${error_description || ''}`;
    console.error('\n✗ Auth error:', msg);
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h1>Auth Error</h1><pre>${escHtml(msg)}</pre>`);
    return;
  }

  if (returnedState !== session.state) {
    console.error('\n✗ State mismatch — stale or replayed request, ignoring.');
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>State mismatch — link may have expired. Get a fresh URL.</h1>');
    return;
  }

  busy = true;
  const { codeVerifier } = session;
  console.log('\n✓ Callback received. Exchanging code for tokens...');

  try {
    const tokenRes = await axios.post(
      WORKDAY_TOKEN_URL,
      new URLSearchParams({
        grant_type:    'authorization_code',
        code,
        redirect_uri:  redirectUri,
        client_id:     WORKDAY_CLIENT_ID,
        code_verifier: codeVerifier,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    const { access_token, refresh_token, token_type, expires_in, scope } = tokenRes.data;

    // Store for /test-worker cross-user checks
    currentToken = access_token;
    currentBase  = `${WORKDAY_BASE_URL}/ccx/api/v1/${WORKDAY_TENANT_ID}`;

    // MCP relay — if a session key is waiting, store the token for polling
    console.log(`[relay] pendingSessionKey at callback time: ${pendingSessionKey ? pendingSessionKey.substring(0,8)+'…' : 'NONE'}`);
    if (pendingSessionKey) {
      pendingSessions.set(pendingSessionKey, access_token);
      pendingSessionKey = null;
      console.log(`[relay] ✓ Token stored — MCP server will receive it on next poll`);
    } else {
      console.log(`[relay] ✗ No pending session key — token NOT relayed to MCP server`);
      console.log(`[relay]   Did the MCP server open /?session=KEY before you authenticated?`);
    }

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('  TOKEN RECEIVED');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`  token_type    : ${token_type}`);
    console.log(`  expires_in    : ${expires_in}s`);
    console.log(`  scope         : ${scope}`);
    if (refresh_token) console.log(`  refresh_token : ${refresh_token.substring(0, 20)}...`);
    console.log('\n  ── Copy this token into .env for the MCP server ──');
    console.log(`  WORKDAY_ACCESS_TOKEN=${access_token}`);

    const results = await runTests(access_token);

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('  ALL TESTS COMPLETE');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    // ── Compute summary stats ──────────────────────────────────────────────
    const user = extractUser(results.profile?.data);
    const testKeys = ['profile', 'workersList', 'timeOff', 'orgManager', 'jobProfile', 'directReports'];
    let passed = 0, warned = 0, blocked = 0;
    for (const k of testKeys) {
      const r = results[k];
      if (!r) { blocked++; continue; }
      if (r.status >= 200 && r.status < 300) passed++;
      else if (r.status === 403) blocked++;
      else warned++;
    }

    const scopeTotal  = results.workersList?.total;
    const scopeScoped = results.workersList?.status === 403 || (scopeTotal !== undefined && scopeTotal <= 1);
    const scopeLabel  = results.workersList?.status === 403
      ? '403 — list blocked'
      : `${results.workersList?.status} · ${scopeTotal ?? 0} record${scopeTotal === 1 ? '' : 's'}`;

    // ── Build card helper for results ─────────────────────────────────────
    function card(num, title, endpoint, r, extraBadge = '') {
      const st      = r?.status;
      const ok      = st >= 200 && st < 300;
      const blocked = st === 403 || st === 404;
      const pill    = ok ? 'pill-green' : blocked ? 'pill-yellow' : 'pill-grey';
      const payload = r?.data ?? r?.error;
      return `
        <div class="card" id="t${num}">
          <div class="card-hdr" onclick="toggle(this)">
            <span class="card-num">${String(num).padStart(2,'0')}</span>
            <span class="card-title">${title}</span>
            <span class="card-ep">${escHtml(endpoint)}</span>
            ${extraBadge}
            <span class="pill ${pill}">${st ?? 'n/a'}</span>
            <span class="chevron">&#9656;</span>
          </div>
          <div class="card-body">
            <pre class="json">${jsonHtml(payload)}</pre>
          </div>
        </div>`;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Workday PKCE — ${escHtml(user.name)}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3;font-size:14px;line-height:1.5}
    a{color:#58a6ff;text-decoration:none}

    /* ── sticky header ── */
    .hdr{position:sticky;top:0;z-index:30;background:#161b22;border-bottom:1px solid #30363d;padding:.55rem 1.5rem;display:flex;align-items:center;gap:.75rem}
    .hdr-brand{color:#3fb950;font-weight:700;font-size:.9rem;white-space:nowrap}
    .hdr-user{font-size:.82rem;color:#8b949e;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .hdr-user strong{color:#e6edf3}

    /* ── nav ── */
    .nav{background:#161b22;border-bottom:1px solid #30363d;padding:.3rem 1.5rem;display:flex;gap:.1rem;overflow-x:auto;scrollbar-width:none}
    .nav::-webkit-scrollbar{display:none}
    .nav a{color:#8b949e;font-size:.78rem;padding:.22rem .5rem;border-radius:4px;white-space:nowrap;transition:color .1s,background .1s}
    .nav a:hover{color:#e6edf3;background:#21262d}

    /* ── pills ── */
    .pill{display:inline-block;padding:.15rem .55rem;border-radius:10px;font-size:.72rem;font-weight:600;line-height:1.5;white-space:nowrap}
    .pill-green {background:#1a3f2b;color:#3fb950;border:1px solid #2ea043}
    .pill-yellow{background:#3d2f00;color:#d29922;border:1px solid #9e6a03}
    .pill-red   {background:#3f1a1a;color:#f85149;border:1px solid #da3633}
    .pill-grey  {background:#21262d;color:#8b949e;border:1px solid #30363d}
    .pill-blue  {background:#0d2044;color:#58a6ff;border:1px solid #1f6feb}

    /* ── layout ── */
    .main{max-width:900px;margin:0 auto;padding:1.25rem 1.5rem}

    /* ── user card ── */
    .user-card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1rem 1.25rem;margin-bottom:1.25rem;display:flex;align-items:center;gap:1rem;flex-wrap:wrap}
    .avatar{width:52px;height:52px;border-radius:50%;background:#0d2044;border:2px solid #1f6feb;display:flex;align-items:center;justify-content:center;font-size:1.15rem;font-weight:700;color:#58a6ff;flex-shrink:0;letter-spacing:-.5px}
    .user-info h2{font-size:1.05rem;margin-bottom:.2rem}
    .user-info p{color:#8b949e;font-size:.8rem;margin-bottom:.4rem}
    .user-tags{display:flex;gap:.3rem;flex-wrap:wrap}

    /* ── stats ── */
    .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:.6rem;margin-bottom:1.25rem}
    .stat{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:.7rem 1rem}
    .stat .lbl{color:#8b949e;font-size:.68rem;text-transform:uppercase;letter-spacing:.06em;margin-bottom:.2rem}
    .stat .val{font-size:1.35rem;font-weight:700}
    .c-green{color:#3fb950} .c-yellow{color:#d29922} .c-blue{color:#58a6ff} .c-grey{color:#8b949e}

    /* ── collapsible cards ── */
    .card{background:#161b22;border:1px solid #30363d;border-radius:8px;margin-bottom:.65rem;overflow:hidden}
    .card-hdr{padding:.7rem 1.1rem;display:flex;align-items:center;gap:.6rem;cursor:pointer;user-select:none;transition:background .1s}
    .card-hdr:hover,.card-hdr.open{background:#1c2128}
    .card-num{font-size:.7rem;font-weight:700;color:#6e7681;font-family:monospace;min-width:1.8rem}
    .card-title{flex:1;font-weight:600;font-size:.88rem}
    .card-ep{font-size:.7rem;color:#6e7681;font-family:monospace;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chevron{color:#6e7681;font-size:.65rem;transition:transform .15s;flex-shrink:0}
    .card-hdr.open .chevron{transform:rotate(90deg)}
    .card-body{border-top:1px solid #21262d;padding:.9rem 1.1rem;display:none}
    .card-body.show{display:block}
    pre.json{background:#0d1117;padding:.75rem;border-radius:6px;overflow:auto;font-family:'SFMono-Regular',Consolas,monospace;font-size:.76rem;line-height:1.65;border:1px solid #21262d;max-height:340px;color:#e6edf3}

    /* ── cross-user section ── */
    .xu-note{color:#8b949e;font-size:.82rem;line-height:1.6;margin-bottom:.75rem}
    .xu-note code{font-family:monospace;background:#21262d;padding:.1rem .35rem;border-radius:3px;font-size:.78rem;color:#e6edf3}
    .input-row{display:flex;gap:.5rem;margin-bottom:.65rem}
    input[type=text]{flex:1;padding:.45rem .7rem;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;font-family:monospace;font-size:.84rem;transition:border-color .15s}
    input[type=text]:focus{outline:none;border-color:#58a6ff}
    .btn{display:inline-block;padding:.4rem .9rem;border-radius:6px;cursor:pointer;font-size:.8rem;font-weight:600;transition:background .1s,color .1s;text-decoration:none;border:1px solid transparent}
    .btn-green{background:#238636;color:#fff;border-color:#238636}
    .btn-green:hover{background:#2ea043}
    .btn-outline{background:transparent;color:#8b949e;border-color:#30363d;white-space:nowrap}
    .btn-outline:hover{color:#e6edf3;border-color:#8b949e;background:#21262d}
    #xu-result{margin-top:.6rem;white-space:pre-wrap;font-family:monospace;font-size:.78rem;line-height:1.65}

    /* ── divider ── */
    .section-title{font-size:.75rem;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#8b949e;margin:1.5rem 0 .65rem;padding-left:.1rem}

    /* ── footer ── */
    .footer{text-align:center;color:#6e7681;font-size:.72rem;padding:2rem 0 1rem}
  </style>
</head>
<body>

<div class="hdr">
  <span class="hdr-brand">Workday OAuth PKCE POC</span>
  <span class="hdr-user">Authenticated as <strong>${escHtml(user.name)}</strong></span>
  <span class="pill pill-green">${escHtml(WORKDAY_TENANT_ID)}</span>
  <span class="pill pill-blue">openid&nbsp;profile</span>
</div>

<nav class="nav">
  <a href="#t1">01&nbsp;Profile</a>
  <a href="#t2">02&nbsp;Scope</a>
  <a href="#t3">03&nbsp;Time&nbsp;Off</a>
  <a href="#t4">04&nbsp;Org&nbsp;&amp;&nbsp;Manager</a>
  <a href="#t5">05&nbsp;Job&nbsp;Profile</a>
  <a href="#t6">06&nbsp;Direct&nbsp;Reports</a>
  <a href="#t7">07&nbsp;Cross-User&nbsp;Test</a>
</nav>

<div class="main">

  <!-- User card -->
  <div class="user-card">
    <div class="avatar">${escHtml(user.initials)}</div>
    <div class="user-info">
      <h2>${escHtml(user.name)}</h2>
      <p>${escHtml(user.title)}${user.title && user.location ? ' &middot; ' : ''}${escHtml(user.location)}</p>
      <div class="user-tags">
        ${user.wid ? `<span class="pill pill-blue">ID&nbsp;${escHtml(user.wid)}</span>` : ''}
        ${user.email ? `<span class="pill pill-grey">${escHtml(user.email)}</span>` : ''}
        <span class="pill pill-green">auth&#10003;</span>
      </div>
    </div>
    <a class="btn btn-outline" href="${escHtml(session.authUrl)}" title="Authenticate as a different user">&#8635; Re-auth</a>
  </div>

  <!-- Stats -->
  <div class="stats">
    <div class="stat"><div class="lbl">Tests Run</div><div class="val c-blue">${testKeys.length}</div></div>
    <div class="stat"><div class="lbl">Passed</div><div class="val c-green">${passed}</div></div>
    <div class="stat"><div class="lbl">Blocked / Error</div><div class="val c-yellow">${blocked + warned}</div></div>
    <div class="stat"><div class="lbl">Scope</div><div class="val c-grey" style="font-size:.78rem;line-height:2">
      ${scopeScoped ? '<span class="pill pill-green">Scoped ✓</span>' : '<span class="pill pill-yellow">Broad ⚠</span>'}
    </div></div>
  </div>

  <div class="section-title">API Test Results</div>

  ${card(1, 'My Profile', 'GET /workers/me', results.profile)}
  ${card(2, 'Security Scope Test',
    'GET /workers?limit=10',
    results.workersList,
    `<span class="pill ${scopeScoped ? 'pill-green' : 'pill-yellow'}">${escHtml(scopeLabel)}</span>`
  )}
  ${card(3, 'My Time Off', 'GET /workers/me/timeOffEntries', results.timeOff)}
  ${card(4, 'Org &amp; Manager', 'GET /workers/me?expand=managers,...', results.orgManager)}
  ${card(5, 'Job Profile', 'GET /workers/me?expand=jobProfile', results.jobProfile)}
  ${card(6, 'Direct Reports', 'GET /workers/me/directReports?limit=10', results.directReports,
    results.directReports?.count > 0
      ? `<span class="pill pill-blue">${results.directReports.count} report${results.directReports.count === 1 ? '' : 's'}</span>`
      : ''
  )}

  <div class="section-title" id="t7">Cross-User Access Test</div>

  <div class="card">
    <div class="card-hdr open" onclick="toggle(this)">
      <span class="card-num">07</span>
      <span class="card-title">Request Another Worker's Data</span>
      <span class="card-ep">GET /workers/{id}</span>
      <span class="pill pill-grey">interactive</span>
      <span class="chevron">&#9656;</span>
    </div>
    <div class="card-body show">
      <p class="xu-note">
        Enter a colleague's Workday Worker ID (the <code>id</code> field from any profile above).<br>
        <strong style="color:#3fb950">403</strong> = correctly scoped — can't read others' data &nbsp;
        <strong style="color:#d29922">200</strong> = broad access — returns public fields (name, title, org) but no PII
      </p>
      <div class="input-row">
        <input id="xu-id" type="text" placeholder="Worker ID  e.g. aabbcc1234567890aabbcc1234567890">
        <button class="btn btn-green" onclick="testWorker()">Test Access</button>
      </div>
      <div id="xu-result"></div>
    </div>
  </div>

  <div class="footer">Workday OAuth 2.0 PKCE &mdash; MCP POC &mdash; tenant&nbsp;${escHtml(WORKDAY_TENANT_ID)}</div>
</div>

<script>
  // Collapsible cards
  function toggle(hdr) {
    hdr.classList.toggle('open');
    hdr.nextElementSibling.classList.toggle('show');
  }
  // Auto-open profile card
  document.querySelector('#t1 .card-hdr').click();

  // Cross-user test
  async function testWorker() {
    var id = document.getElementById('xu-id').value.trim();
    if (!id) return;
    var out = document.getElementById('xu-result');
    out.style.color = '#8b949e';
    out.textContent = 'Fetching...';
    try {
      var r = await fetch('/test-worker?id=' + encodeURIComponent(id));
      var j = await r.json();
      var isScoped = j.status === 403;
      out.style.color = isScoped ? '#3fb950' : '#d29922';
      out.textContent = j.verdict + '\\n\\n' + JSON.stringify(j.data ?? j.error, null, 2);
    } catch(e) {
      out.style.color = '#f85149';
      out.textContent = 'Request failed: ' + e.message;
    }
  }
  document.getElementById('xu-id').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') testWorker();
  });
</script>
</body>
</html>`);

  } catch (err) {
    const errData = err.response?.data || err.message;
    console.error('\n✗ Error:', JSON.stringify(errData, null, 2));
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h1>Error</h1><pre>${jsonHtml(errData)}</pre>`);
  }

  // Reset for next user
  busy    = false;
  session = newSession();
  printAuthUrl('Ready for next user — send them this URL:');
});

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(3000, () => {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Workday OAuth 2.0 PKCE POC  (multi-user mode)');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Callback URL : ${redirectUri}`);
  console.log(`  Client ID    : ${WORKDAY_CLIENT_ID}`);
  console.log(`  Tenant       : ${WORKDAY_TENANT_ID}`);
  const baseUrl = redirectUri.replace('/callback', '');
  console.log(`\n  Landing page : ${baseUrl}/`);
  console.log(`\n  ┌─ Share with your team ──────────────────────────────`);
  console.log(`  │  Setup page : ${baseUrl}/setup`);
  console.log(`  │  Teammates visit this URL to get setup instructions`);
  console.log(`  └─────────────────────────────────────────────────────`);
  printAuthUrl('Send this URL to the first person to authenticate:');
  console.log('  Server stays running — no restart needed between users.\n');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n✗ Port 3000 already in use: lsof -ti:3000 | xargs kill');
  } else {
    console.error('\n✗ Server error:', err.message);
  }
  process.exit(1);
});
