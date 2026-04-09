# Workday MCP — Teammate Setup Guide

Get Claude Desktop connected to Workday in ~3 minutes. No GitHub account, no installs, no code.

---

## Prerequisites

- [Claude Desktop](https://claude.ai/download) installed on your Mac
- Your Workday credentials (SSO or username/password)

---

## Step 1 — Authenticate

Open this URL in your browser (ask Krishna for the current Codespace URL):

```
https://<CODESPACE-URL>/setup
```

Click **Connect Workday Account** and complete the login flow. Workday will redirect you back to the setup page automatically.

---

## Step 2 — Copy your config

After authenticating, the setup page shows a config snippet like this:

```json
{
  "mcpServers": {
    "workday": {
      "type": "http",
      "url": "https://<CODESPACE-URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR-TOKEN>"
      }
    }
  }
}
```

Click **Copy to clipboard**.

---

## Step 3 — Add to Claude Desktop

1. Open Claude Desktop
2. Go to **Settings → Developer → Edit Config** (or open the file directly)

   **macOS path:**
   ```
   ~/Library/Application Support/Claude/claude_desktop_config.json
   ```

3. Paste the `workday` block into the `mcpServers` section of your config file.

   If the file already has other MCP servers, merge the `workday` key in — don't replace the whole file:

   ```json
   {
     "mcpServers": {
       "some-other-server": { ... },
       "workday": {
         "type": "http",
         "url": "https://<CODESPACE-URL>/mcp",
         "headers": {
           "Authorization": "Bearer <YOUR-TOKEN>"
         }
       }
     }
   }
   ```

4. **Restart Claude Desktop** (quit fully, reopen)

---

## Step 4 — Test it

In Claude Desktop, try:

> "Show me my Workday inbox"

or

> "What's my current job profile?"

You should see live data from Workday.

---

## Token Expiry

Workday tokens expire after ~1 hour. If Claude starts returning auth errors:

1. Re-visit `https://<CODESPACE-URL>/setup`
2. Click **Re-authenticate**
3. Copy the new token from the config snippet
4. Replace the `Bearer <TOKEN>` value in your Claude Desktop config
5. Restart Claude Desktop

---

## Available Tools

Once connected, Claude can help you with:

| Tool | What it does |
|------|-------------|
| `get_my_profile` | Your name, title, department, location |
| `get_my_job_profile` | Job family, level, management level |
| `get_my_manager` | Your manager's details |
| `get_my_direct_reports` | Your direct reports (if any) |
| `get_my_inbox` | Pending approval tasks in your Workday inbox |
| `approve_inbox_item` | Approve an inbox task by ID |
| `deny_inbox_item` | Deny an inbox task by ID |
| `get_my_time_off` | Upcoming and recent time-off requests |
| `get_my_time_off_balance` | Current PTO/sick/vacation balances |
| `get_eligible_absence_types` | What time-off types you can request |
| `request_time_off` | Submit a time-off request |
| `get_my_compensation` | Your current compensation details |
| `get_worker_compensation` | Another worker's comp (requires access) |
| `get_my_benefits` | Your benefit elections (healthcare, 401k, etc.) |
| `get_org_chart` | Your org's supervisory structure |
| `get_org_members` | Members of an org by ID |
| `get_orgs_i_manage` | Orgs you manage (for managers/HRBPs) |
| `search_workers` | Search for a colleague by name |
| `lookup_worker` | Get a worker's details by ID |
| `get_my_worker_history` | Your employment history and role changes |
| `get_job_profiles` | Browse Workday job profiles |
| `get_my_full_summary` | All-in-one snapshot (profile + inbox + time off) |
| `get_event_status` | Check the status of a business process event |
| `request_one_time_payment_soap` | Submit a spot bonus / one-time payment |

---

## Troubleshooting

**"Tool not found" or no Workday tools appear**
→ Make sure you restarted Claude Desktop after editing the config.

**"Unauthorized" or 401 errors**
→ Token expired. Re-authenticate at `/setup` and update your config.

**"403 Forbidden" on a specific tool**
→ Your Workday security role doesn't permit that action. The tool works — you just need the right access in Workday.

**Tools appear but return empty results**
→ The Codespace may have been paused. Ask Krishna to restart `node server.mjs` and make sure port 3000 is public.

---

## Questions?

Ping Krishna on Slack.
