// Self-contained OAuth 2.1 authorization server for the MCP endpoint.
//
// Implements the pieces of the MCP Authorization spec (2025-06-18) needed for
// an MCP client (Claude Code, Cursor, Claude Desktop, etc.) to connect without a
// pre-shared API key:
//   - RFC 9728 Protected Resource Metadata
//   - RFC 8414 Authorization Server Metadata
//   - RFC 7591 Dynamic Client Registration
//   - Authorization Code grant with PKCE (RFC 7636)
//   - Refresh Token grant
//
// Registered clients and issued tokens are persisted in SQLite so they survive
// restarts. Authorization codes are short-lived and kept in memory.

import Database from "better-sqlite3"
import { join } from "path"
import { randomBytes, createHash } from "crypto"

const DB_PATH = process.env.OAUTH_DB_PATH || join(process.cwd(), "oauth.db")

// Access tokens live for 1 hour; clients refresh with the long-lived refresh token.
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000
// Authorization codes are single-use and expire quickly.
const AUTH_CODE_TTL_MS = 10 * 60 * 1000

let db: Database.Database | null = null

function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH)
    db.pragma("journal_mode = WAL")
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id                  TEXT PRIMARY KEY,
        client_name                TEXT,
        redirect_uris              TEXT NOT NULL,
        grant_types                TEXT,
        token_endpoint_auth_method TEXT DEFAULT 'none',
        created_at                 INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        access_token  TEXT PRIMARY KEY,
        refresh_token TEXT UNIQUE,
        client_id     TEXT NOT NULL,
        scope         TEXT,
        resource      TEXT,
        expires_at    INTEGER NOT NULL,
        created_at    INTEGER NOT NULL
      );
    `)
  }
  return db
}

// ── Client registration (RFC 7591) ─────────────────────────────────────────

export interface RegisteredClient {
  client_id: string
  client_name?: string
  redirect_uris: string[]
  grant_types: string[]
  token_endpoint_auth_method: string
}

interface ClientRegistrationInput {
  client_name?: string
  redirect_uris?: unknown
  grant_types?: unknown
  token_endpoint_auth_method?: string
}

export function registerClient(input: ClientRegistrationInput): RegisteredClient {
  const redirectUris = Array.isArray(input.redirect_uris)
    ? (input.redirect_uris as unknown[]).filter((u): u is string => typeof u === "string")
    : []
  const grantTypes =
    Array.isArray(input.grant_types) && input.grant_types.length
      ? (input.grant_types as unknown[]).filter((g): g is string => typeof g === "string")
      : ["authorization_code", "refresh_token"]
  const authMethod = input.token_endpoint_auth_method ?? "none"
  const clientId = "mcp_" + randomBytes(16).toString("hex")

  getDb()
    .prepare(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      clientId,
      input.client_name ?? null,
      JSON.stringify(redirectUris),
      JSON.stringify(grantTypes),
      authMethod,
      Date.now(),
    )

  return {
    client_id: clientId,
    client_name: input.client_name,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    token_endpoint_auth_method: authMethod,
  }
}

interface ClientRow {
  client_id: string
  client_name: string | null
  redirect_uris: string
  grant_types: string | null
  token_endpoint_auth_method: string
}

export function getClient(clientId: string): RegisteredClient | null {
  const row = getDb().prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow | undefined
  if (!row) return null
  return {
    client_id: row.client_id,
    client_name: row.client_name ?? undefined,
    redirect_uris: JSON.parse(row.redirect_uris),
    grant_types: row.grant_types ? JSON.parse(row.grant_types) : [],
    token_endpoint_auth_method: row.token_endpoint_auth_method,
  }
}

// ── Authorization codes (in memory, short-lived) ────────────────────────────

interface AuthCode {
  clientId: string
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: string
  scope?: string
  resource?: string
  expiresAt: number
}

const authCodes = new Map<string, AuthCode>()

export function createAuthCode(data: Omit<AuthCode, "expiresAt">): string {
  const code = randomBytes(32).toString("hex")
  authCodes.set(code, { ...data, expiresAt: Date.now() + AUTH_CODE_TTL_MS })
  return code
}

export function consumeAuthCode(code: string): AuthCode | null {
  const data = authCodes.get(code)
  if (!data) return null
  authCodes.delete(code)
  if (Date.now() > data.expiresAt) return null
  return data
}

// ── PKCE (RFC 7636) ─────────────────────────────────────────────────────────

export function verifyPkce(verifier: string, challenge: string, method: string): boolean {
  if (!verifier || !challenge) return false
  if (method === "plain") return verifier === challenge
  // Default / S256
  const hash = createHash("sha256").update(verifier).digest("base64url")
  return hash === challenge
}

// ── Tokens ──────────────────────────────────────────────────────────────────

export interface IssuedTokens {
  access_token: string
  refresh_token: string
  token_type: "Bearer"
  expires_in: number
  scope?: string
}

export function issueTokens(opts: { clientId: string; scope?: string; resource?: string }): IssuedTokens {
  const accessToken = randomBytes(32).toString("hex")
  const refreshToken = randomBytes(32).toString("hex")
  const now = Date.now()
  const expiresAt = now + ACCESS_TOKEN_TTL_MS

  getDb()
    .prepare(
      `INSERT INTO oauth_tokens (access_token, refresh_token, client_id, scope, resource, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(accessToken, refreshToken, opts.clientId, opts.scope ?? null, opts.resource ?? null, expiresAt, now)

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    scope: opts.scope,
  }
}

interface TokenRow {
  access_token: string
  refresh_token: string | null
  client_id: string
  scope: string | null
  resource: string | null
  expires_at: number
}

// Rotates the refresh token: the old one is invalidated and a new token pair is issued.
export function refreshAccessToken(refreshToken: string): IssuedTokens | null {
  if (!refreshToken) return null
  const row = getDb().prepare("SELECT * FROM oauth_tokens WHERE refresh_token = ?").get(refreshToken) as
    | TokenRow
    | undefined
  if (!row) return null
  getDb().prepare("DELETE FROM oauth_tokens WHERE refresh_token = ?").run(refreshToken)
  return issueTokens({
    clientId: row.client_id,
    scope: row.scope ?? undefined,
    resource: row.resource ?? undefined,
  })
}

// Returns true when the bearer token is a known, unexpired access token.
export function verifyAccessToken(token: string): boolean {
  if (!token) return false
  const row = getDb().prepare("SELECT expires_at FROM oauth_tokens WHERE access_token = ?").get(token) as
    | { expires_at: number }
    | undefined
  if (!row) return false
  if (Date.now() > row.expires_at) {
    getDb().prepare("DELETE FROM oauth_tokens WHERE access_token = ?").run(token)
    return false
  }
  return true
}

// ── Discovery metadata ──────────────────────────────────────────────────────

export function protectedResourceMetadata(publicUrl: string) {
  return {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
    bearer_methods_supported: ["header"],
    resource_documentation: `${publicUrl}/`,
  }
}

export function authorizationServerMetadata(publicUrl: string) {
  return {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/authorize`,
    token_endpoint: `${publicUrl}/token`,
    registration_endpoint: `${publicUrl}/register`,
    scopes_supported: ["mcp"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256", "plain"],
  }
}

// ── Consent / login page for the authorization endpoint ─────────────────────

export interface AuthorizePageParams {
  client_id?: string
  redirect_uri?: string
  response_type?: string
  code_challenge?: string
  code_challenge_method?: string
  state?: string
  scope?: string
  resource?: string
}

function esc(value: string | undefined): string {
  return (value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  )
}

// Renders the browser-facing approval form. Carries the OAuth params through as
// hidden fields so the POST can complete the authorization once the password checks out.
export function renderAuthorizePage(opts: {
  params: AuthorizePageParams
  clientName?: string
  error?: string | null
}): string {
  const { params, clientName, error } = opts
  const hidden = (
    [
      "client_id",
      "redirect_uri",
      "response_type",
      "code_challenge",
      "code_challenge_method",
      "state",
      "scope",
      "resource",
    ] as const
  )
    .map((k) => `<input type="hidden" name="${k}" value="${esc(params[k])}" />`)
    .join("\n      ")

  const errorBox = error ? `<p class="error">${esc(error)}</p>` : ""
  const appName = esc(clientName || "An MCP client")

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Authorize MCP client</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f0f0f; color: #e1e1e1; min-height: 100vh; display: flex;
      align-items: center; justify-content: center; padding: 20px; }
    .card { background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 12px;
      padding: 32px; width: 100%; max-width: 400px; }
    h1 { font-size: 1.25rem; color: #fff; margin-bottom: 8px; }
    p { font-size: 0.9rem; color: #999; line-height: 1.6; margin-bottom: 20px; }
    p strong { color: #93c5fd; }
    label { display: block; font-size: 0.8rem; color: #777; margin-bottom: 6px; }
    input[type=password] { width: 100%; padding: 12px 14px; border-radius: 8px;
      border: 1px solid #333; background: #111; color: #fff; font-size: 0.95rem; }
    button { width: 100%; margin-top: 20px; padding: 12px; border-radius: 8px; border: none;
      background: #2563eb; color: #fff; font-size: 0.95rem; font-weight: 500; cursor: pointer; }
    button:hover { opacity: 0.9; }
    .error { color: #f87171; background: #2e0d0d; border: 1px solid #7f1d1d;
      border-radius: 8px; padding: 10px 14px; font-size: 0.85rem; margin-bottom: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize access</h1>
    <p><strong>${appName}</strong> is requesting access to your Microsoft To&nbsp;Do MCP server. Enter your dashboard password to approve.</p>
    ${errorBox}
    <form method="POST" action="/authorize">
      ${hidden}
      <label for="password">Dashboard password</label>
      <input type="password" id="password" name="password" autofocus required />
      <button type="submit">Approve</button>
    </form>
  </div>
</body>
</html>`
}
