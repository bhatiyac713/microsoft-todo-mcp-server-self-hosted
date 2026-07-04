# Microsoft To Do MCP — Self Hosted

A self-hosted [Model Context Protocol](https://modelcontextprotocol.io) server for Microsoft To Do. The key problem this solves: **the Microsoft Graph API silently omits user-created lists on personal accounts** (`GET /me/todo/lists` only returns well-known lists like "Flagged Emails"). This server works around it with a local SQLite registry that tracks every list you create, so your lists always show up.

Run it on your own VPS, expose it over HTTPS, and connect any MCP-compatible AI client (Claude Code, Cursor, Claude Desktop) from any machine.

> **Credits:** Based on [jordanburke/microsoft-todo-mcp-server](https://github.com/jordanburke/microsoft-todo-mcp-server), which is a fork of [@jhirono/todomcp](https://github.com/jhirono/todomcp).

---

## The problem this fixes

Microsoft's Graph API has a limitation for personal Microsoft accounts (outlook.com, hotmail.com, live.com, Gmail linked accounts, etc.):

- `POST /me/todo/lists` — works, creates the list, returns an ID ✅
- `GET /me/todo/lists` — only returns built-in lists like "Flagged Emails", silently drops everything you created ❌

This means any MCP server that relies purely on the API for listing will never show your custom lists. This repo fixes it by maintaining a local SQLite database (`lists.db`) that persists every list created through the server, then merges it with the API response so nothing is ever missing.

---

## How it works

```
Your laptop / any machine
        │
        │  claude mcp add --transport http ...
        ▼
https://todo-mcp.yourdomain.com
        │
        ├── /                                        → Dashboard (connection status + quick-add commands)
        ├── /auth                                     → Start Microsoft OAuth
        ├── /callback                                 → Microsoft OAuth callback (saves tokens)
        ├── /health                                   → Health check
        ├── /.well-known/oauth-protected-resource     → MCP OAuth resource metadata (RFC 9728)
        ├── /.well-known/oauth-authorization-server   → MCP OAuth server metadata (RFC 8414)
        ├── /register                                 → Dynamic Client Registration (RFC 7591)
        ├── /authorize                                → OAuth authorization endpoint (PKCE)
        ├── /token                                    → OAuth token endpoint
        └── /mcp                                      → MCP endpoint (OAuth 2.1 protected)
```

You authenticate your Microsoft account once via the dashboard. Tokens are stored on your server and auto-refreshed. The MCP endpoint itself is protected with **OAuth 2.1**: MCP clients discover the flow automatically, register, and obtain an access token — no pre-shared API key to copy around. You approve each client in the browser with your dashboard password.

---

## Features

- **Fixes personal account list limitation** — SQLite registry ensures all your lists are always visible
- **HTTP transport** — connect from any machine, not just localhost
- **Dashboard** — web UI to connect your Microsoft account and get copy-paste setup commands for Claude Code, Cursor, and Claude Desktop
- **OAuth 2.1 auth** — the `/mcp` endpoint is protected with standard OAuth (Dynamic Client Registration + PKCE); clients authenticate automatically, no pasted API key
- **Dashboard password** — HTTP basic auth on the dashboard, and the login used to approve MCP clients during authorization
- **Auto token refresh** — tokens refresh automatically, no manual intervention
- **15 MCP tools** — full task management: lists, tasks, checklist items

---

## Prerequisites

- Node.js 18+
- A server or VPS (DigitalOcean, Hetzner, etc.) with a domain pointed at it
- A Microsoft account (personal or work)
- An Azure App Registration (see below)

---

## Azure App Registration

1. Go to [portal.azure.com](https://portal.azure.com) → **App registrations** → **New registration**
2. Name it (e.g. `todo-mcp`)
3. Supported account types: **Personal Microsoft accounts** (`consumers`) or **any account** (`common`)
4. Redirect URI: `https://todo-mcp.yourdomain.com/callback` (Web)
5. After creating, go to **Certificates & secrets** → create a client secret, copy it
6. Go to **API permissions** → Add → Microsoft Graph → Delegated:
   - `Tasks.Read`, `Tasks.ReadWrite`, `Tasks.Read.Shared`, `Tasks.ReadWrite.Shared`, `User.Read`
7. Click **Grant admin consent**
8. Copy your **Application (client) ID** from the Overview page

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/akkilesh-a/microsoft-todo-mcp-server.git
cd microsoft-todo-mcp-server
npm install
npm run build
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
CLIENT_ID=your_azure_app_client_id
CLIENT_SECRET=your_azure_app_client_secret
TENANT_ID=consumers
PORT=3001
PUBLIC_URL=https://todo-mcp.yourdomain.com
REDIRECT_URI=https://todo-mcp.yourdomain.com/callback
DASHBOARD_USERNAME=admin               # username for dashboard login
DASHBOARD_PASSWORD=your_dashboard_pass  # set this — protects /auth AND approves OAuth clients
# MCP_API_KEY=your_secret_api_key       # optional legacy fallback (openssl rand -hex 32)
```

The `/mcp` endpoint uses OAuth 2.1, so there's no API key to configure — clients authenticate through the OAuth flow. `DASHBOARD_PASSWORD` is what you enter in the browser to approve a client.

### 3. Run the server

```bash
node dist/todo-index.js
```

### 4. Authenticate

Open `https://todo-mcp.yourdomain.com` in your browser, enter your dashboard password, and click **Connect Microsoft Account**. After OAuth completes, tokens are saved on the server.

### 5. Connect your AI client

The dashboard shows ready-to-copy commands. There's no API key — just point your client at the `/mcp` URL and it will start the OAuth flow. On first connection your client opens a browser window; enter your dashboard password to approve it.

**Claude Code:**
```bash
claude mcp add --transport http mstodo https://todo-mcp.yourdomain.com/mcp
```

**Cursor** — add to `~/.cursor/mcp.json`:
```json
{
  "mcpServers": {
    "mstodo": {
      "url": "https://todo-mcp.yourdomain.com/mcp"
    }
  }
}
```

**Claude Desktop** — add to `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "mstodo": {
      "url": "https://todo-mcp.yourdomain.com/mcp"
    }
  }
}
```

Your client detects the `401` + `WWW-Authenticate` response, discovers the authorization server, registers itself (Dynamic Client Registration), and runs the Authorization Code + PKCE flow. Access tokens are refreshed automatically.

---

## Security

| Layer | Protection |
|-------|-----------|
| `/mcp` | **OAuth 2.1** — Authorization Code + PKCE; every request needs a valid access token |
| OAuth authorization (`/authorize`) | `DASHBOARD_PASSWORD` — you approve each client in the browser |
| Dashboard `/`, `/auth`, `/callback` | `DASHBOARD_USERNAME` + `DASHBOARD_PASSWORD` — HTTP basic auth |

Always set `DASHBOARD_PASSWORD`. It does double duty: it protects the dashboard, and it's the login that approves MCP clients during authorization. **Without it the authorization endpoint approves any client automatically** (fine for local dev, unsafe when exposed). `DASHBOARD_USERNAME` defaults to `admin`.

### OAuth endpoints

The server acts as its own OAuth 2.1 authorization server, implementing:

- **RFC 9728** — Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
- **RFC 8414** — Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
- **RFC 7591** — Dynamic Client Registration (`/register`)
- **RFC 7636** — Authorization Code grant with PKCE (`/authorize`, `/token`)
- Refresh Token grant with token rotation

Registered clients and issued tokens are stored in a local SQLite database (`oauth.db`, configurable via `OAUTH_DB_PATH`).

### Legacy API key

If you have older clients that can't do OAuth, set `MCP_API_KEY`. When present, that static key is also accepted as a bearer token on `/mcp` (`Authorization: Bearer <key>`). Leave it unset to use OAuth exclusively.

---

## MCP Tools

### Task Lists
| Tool | Description |
|------|-------------|
| `get-task-lists` | List all task lists (API + local SQLite registry) |
| `create-task-list` | Create a new list |
| `update-task-list` | Rename a list |
| `delete-task-list` | Delete a list and all its tasks |

### Tasks
| Tool | Description |
|------|-------------|
| `get-tasks` | Get tasks with filtering, sorting, pagination |
| `create-task` | Create a task (title, body, due date, importance) |
| `update-task` | Update any task properties |
| `delete-task` | Delete a task |

### Checklist Items
| Tool | Description |
|------|-------------|
| `get-checklist-items` | Get subtasks for a task |
| `create-checklist-item` | Add a subtask |
| `update-checklist-item` | Update subtask text or completion |
| `delete-checklist-item` | Remove a subtask |

### Other
| Tool | Description |
|------|-------------|
| `auth-status` | Check token status and expiry |
| `archive-completed-tasks` | Archive all completed tasks in a list |
| `get-task-lists-organized` | Grouped/categorized view of lists |

---

## License

MIT — see [LICENSE](LICENSE)
