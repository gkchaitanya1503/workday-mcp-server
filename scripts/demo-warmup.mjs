#!/usr/bin/env node
/**
 * Demo Warmup Script
 * Run before the offsite demo to verify the server is up and all sessions are ready.
 *
 * Usage: npm run demo-warmup
 */

const BASE      = 'https://miniature-goldfish-5rp545gv4j5c4vpv-3000.app.github.dev';
const ADMIN_KEY = process.env.ADMIN_KEY ?? 'workday-admin';

const GREEN  = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED    = '\x1b[31m';
const BOLD   = '\x1b[1m';
const RESET  = '\x1b[0m';

function ok(msg)   { console.log(`  ${GREEN}✅${RESET} ${msg}`); }
function warn(msg) { console.log(`  ${YELLOW}⚠️  ${RESET}${msg}`); }
function fail(msg) { console.log(`  ${RED}❌${RESET} ${msg}`); }
function line()    { console.log('  ' + '─'.repeat(54)); }

async function main() {
  console.log(`\n${BOLD}  Workday MCP — Demo Warmup Check${RESET}`);
  console.log(`  ${new Date().toLocaleString()}\n`);

  // ── 1. Health check ───────────────────────────────────────
  let health;
  try {
    const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(10_000) });
    health = r.ok ? await r.json() : null;
  } catch (_) {}

  if (!health) {
    fail(`Server not responding at ${BASE}`);
    console.log(`\n  To restart the Codespace server, open it and run:\n  ${BOLD}npm run reload${RESET}\n`);
    process.exit(1);
  }
  ok(`Server is UP`);
  console.log(`     URL:    ${BASE}`);
  console.log(`     Setup:  ${BASE}/setup`);
  console.log(`     Admin:  ${BASE}/admin?key=${ADMIN_KEY}`);
  line();

  // ── 2. Parse admin page for session info ──────────────────
  let sessionCount = 0;
  let sessionNames = [];
  try {
    const r = await fetch(`${BASE}/admin?key=${ADMIN_KEY}`, { signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      const html = await r.text();
      // Extract userSession count from the heading badge
      const m = html.match(/Active Sessions[^<]*<span[^>]*>(\d+)<\/span>/);
      sessionCount = m ? parseInt(m[1]) : 0;
      // Extract user names from the sessions table
      const nameMatches = [...html.matchAll(/<td>([A-Z][a-z]+ [A-Z][a-z]+)<\/td>/g)];
      sessionNames = [...new Set(nameMatches.map(m => m[1]))].slice(0, 10);
    }
  } catch (_) {}

  if (sessionCount > 0) {
    ok(`${sessionCount} active MCP session(s)`);
    if (sessionNames.length) {
      console.log(`     Users: ${sessionNames.join(', ')}`);
    }
  } else {
    warn(`No active MCP sessions right now`);
    console.log(`     (Normal if Claude Desktop hasn't connected yet)`);
  }
  line();

  // ── 3. Pre-demo checklist ──────────────────────────────────
  console.log(`\n${BOLD}  Pre-Demo Checklist${RESET}\n`);
  console.log(`  ${YELLOW}[  ]${RESET} All demo participants have authenticated via /setup`);
  console.log(`  ${YELLOW}[  ]${RESET} Claude Desktop config pasted + restarted on each laptop`);
  console.log(`  ${YELLOW}[  ]${RESET} GitHub Actions keep-alive workflow is ENABLED`);
  console.log(`       → github.com/krishnagutta/workday-oauth-poc/actions`);
  console.log(`  ${YELLOW}[  ]${RESET} Codespace inactivity timeout set to 240 min`);
  console.log(`       → github.com/settings/codespaces`);
  console.log(`  ${YELLOW}[  ]${RESET} Admin dashboard open in a browser tab during demo`);
  console.log(`       → ${BASE}/admin?key=${ADMIN_KEY}`);
  console.log(`  ${YELLOW}[  ]${RESET} Test a tool call: ask Claude "What is my PTO balance?"\n`);

  console.log(`  Share setup link with demo participants:`);
  console.log(`  ${BOLD}${BASE}/setup${RESET}\n`);
}

main().catch(e => { console.error(e); process.exit(1); });
