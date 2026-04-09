# Workday OAuth 2.0 PKCE — POC

Validates that a regular employee's Workday token is scoped to their own data only.
Runs inside a **GitHub Codespace** (requires HTTPS callback — Workday does not allow `localhost` redirect URIs).

---

## What it tests

| # | Endpoint | Purpose |
|---|---|---|
| 01 | `GET /workers/me` | Returns your own profile |
| 02 | `GET /workers?limit=10` | **Security test** — scoped (total=1) vs broad access (total=1000+) |
| 03 | `GET /workers/me/timeOffEntries` | PTO/absence data accessible? |
| 04 | `GET /workers/me?expand=managers,...` | Manager and org hierarchy visible? |

---

## Setup

### 1. Open a Codespace

```
github.com/krishnagutta/workday-oauth-poc → Code → Codespaces → New codespace
```

### 2. Get your callback URL (run in Codespace terminal)

```bash
echo "https://${CODESPACE_NAME}-3000.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}/callback"
```

**Give this URL to your Workday admin** — it must be registered as a Redirect URI on the API client.

### 3. Make port 3000 public

```bash
gh codespace ports visibility 3000:public -c $CODESPACE_NAME
```

Or: Ports tab → right-click 3000 → Public.

### 4. Create `.env`

```bash
cp .env.example .env
```

`REDIRECT_URI` is auto-detected — leave it blank.
All other values are pre-filled in `.env.example`.

### 5. Run

```bash
node poc.js
```

The terminal prints an auth URL — open it in your browser, log in with your Workday credentials.
Results appear in the terminal and at the callback URL in your browser.

---

## Workday API client settings (for admin)

| Field | Value |
|---|---|
| Client Grant Type | Authorization Code Grant |
| PKCE | ✅ Enabled |
| Redirect URI | `https://{codespace-name}-3000.app.github.dev/callback` |
| Access Token Type | Bearer |
| Scope (Functional Areas) | Staffing, Human Resources, Absence Management |
| Allow User Delegation | ✅ Enabled |

---

## Multi-user testing (teammates)

**Same Codespace, different credentials** (no extra Workday setup):
```bash
# Teammate SSHs into your Codespace
gh cs ssh --codespace miniature-goldfish-5rp545gv4j5c4vpv

# They run poc.js and log in with their own credentials
node poc.js
```

**Own Codespace** (parallel testing — admin must add their callback URL to Workday):
```
github.com/krishnagutta/workday-oauth-poc → Code → Codespaces → New codespace
```
