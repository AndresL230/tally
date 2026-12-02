// OAuth 2.1 authorization server for the MCP endpoint. Claude (a claude.ai
// connector, Claude Code, any MCP client) registers itself, sends the person
// here to approve, and gets a bearer token for /mcp that acts as them.
//
// The pieces, all in D1 (migrations/0006_oauth.sql):
//   - metadata: /.well-known/oauth-protected-resource (RFC 9728) points at
//     /.well-known/oauth-authorization-server (RFC 8414)
//   - /oauth/register: dynamic client registration (RFC 7591), public
//     clients only (no secret)
//   - /oauth/authorize: the consent page. Sign-in is the app's own (email
//     code); a visitor without a session goes to /login and comes back.
//   - /oauth/token: authorization_code (PKCE S256 required) and
//     refresh_token (rotated; a replayed one revokes the whole grant)
//   - /oauth/revoke (RFC 7009)
//
// Every code and token is stored as its sha256, like sessions: a database
// read never yields a usable credential.

import type { Context, Hono } from "hono";
import { cors } from "hono/cors";
import type { AppContext } from "./env";
import { getUser } from "./auth";
import { randomToken, sha256Hex } from "./session";

export const CODE_TTL_MS = 2 * 60 * 1000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Registration is unauthenticated, so it is capped like the code route. */
export const REGISTRATIONS_PER_HOUR = 50;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const SCOPE = "ledger";
const ACCESS_PREFIX = "tally_at_";
const REFRESH_PREFIX = "tally_rt_";

export function origin(request: Request): string {
  return new URL(request.url).origin;
}

/** The MCP endpoint's URL: the "resource" tokens are issued for. */
export function resourceUrl(request: Request): string {
  return `${origin(request)}/mcp`;
}

export function resourceMetadataUrl(request: Request): string {
  return `${origin(request)}/.well-known/oauth-protected-resource/mcp`;
}

// ---- Clients ----------------------------------------------------------------

interface ClientRow {
  id: string;
  name: string | null;
  redirect_uris: string;
  created_at: number;
}

interface Client {
  id: string;
  name: string | null;
  redirectUris: string[];
}

class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 401 = 400,
  ) {
    super(message);
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** https anywhere, or http on a loopback address (native apps and CLIs
 *  such as Claude Code listen on localhost for the callback). Nothing else:
 *  no javascript:/data:, no fragments, no credentials in the URL. */
function assertRedirectUri(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 2000) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be URLs");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OAuthError("invalid_redirect_uri", `not a URL: ${raw}`);
  }
  if (url.hash || url.username || url.password) {
    throw new OAuthError("invalid_redirect_uri", `redirect_uri may not carry a fragment or credentials: ${raw}`);
  }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
  if (!ok) {
    throw new OAuthError("invalid_redirect_uri", `redirect_uri must be https (or http on localhost): ${raw}`);
  }
  return raw;
}

/** Exact match against a registered URI — except that a loopback URI may
 *  differ in port (RFC 8252 §7.3: the port is picked at run time). */
function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (req.protocol !== "http:" || !isLoopback(req.hostname)) return false;
  return registered.some((r) => {
    const reg = new URL(r);
    return (
      reg.protocol === req.protocol &&
      reg.hostname === req.hostname &&
      reg.pathname === req.pathname &&
      reg.search === req.search
    );
  });
}

async function findClient(db: D1Database, id: string | null | undefined): Promise<Client | null> {
  if (!id || id.length > 100) return null;
  const row = await db.prepare("SELECT * FROM oauth_clients WHERE id = ?1").bind(id).first<ClientRow>();
  if (!row) return null;
  return { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[] };
}

// ---- Tokens -----------------------------------------------------------------

interface TokenRow {
  id: string;
  kind: "access" | "refresh";
  grant_id: string;
  client_id: string;
  email: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

interface TokenPair {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Mint an access + refresh pair under a grant; `newGrant` creates the
 *  grant row first (a code exchange), a refresh reuses the existing one. */
async function issueTokens(
  db: D1Database,
  grantId: string,
  clientId: string,
  email: string,
  now: number,
  newGrant = false,
): Promise<TokenPair> {
  const access = ACCESS_PREFIX + randomToken();
  const refresh = REFRESH_PREFIX + randomToken();
  const insert = `INSERT INTO oauth_tokens (id, kind, grant_id, client_id, email, created_at, expires_at)
                  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`;
  await db.batch([
    // Housekeeping: dead tokens go whenever new ones are minted.
    db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?1").bind(now),
    // ...and so do grants left with no tokens at all (their last refresh
    // token ran out). Before the inserts, so a new grant can't be swept.
    db.prepare(
      "DELETE FROM oauth_grants WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id)",
    ),
    ...(newGrant
      ? [
          db
            .prepare(
              "INSERT INTO oauth_grants (id, client_id, email, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            )
            .bind(grantId, clientId, email, now),
        ]
      : []),
    db.prepare(insert).bind(await sha256Hex(access), "access", grantId, clientId, email, now, now + ACCESS_TTL_MS),
    db.prepare(insert).bind(await sha256Hex(refresh), "refresh", grantId, clientId, email, now, now + REFRESH_TTL_MS),
  ]);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refresh,
    scope: SCOPE,
  };
}

/** End a connection: the grant and every token minted under it. */
export async function revokeGrant(db: D1Database, grantId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ?1").bind(grantId),
    db.prepare("DELETE FROM oauth_grants WHERE id = ?1").bind(grantId),
  ]);
}

const TOUCH_GRANT_EVERY_MS = HOUR_MS;

/** The email a live access token acts as, or null. The grant must still
 *  exist (Disconnect deletes it), and its last_used_at is refreshed at most
 *  hourly so normal use stays one read. */
export async function emailForAccessToken(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<string | null> {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 100) return null;
  const row = await db
    .prepare(
      `SELECT t.email, g.id AS grant_id, g.last_used_at FROM oauth_tokens t
       JOIN oauth_grants g ON g.id = t.grant_id
       WHERE t.id = ?1 AND t.kind = 'access' AND t.expires_at > ?2`,
    )
    .bind(await sha256Hex(token), now)
    .first<{ email: string; grant_id: string; last_used_at: number }>();
  if (!row) return null;
  if (now - row.last_used_at >= TOUCH_GRANT_EVERY_MS) {
    await db.prepare("UPDATE oauth_grants SET last_used_at = ?2 WHERE id = ?1").bind(row.grant_id, now).run();
  }
  return row.email;
}

/** The bearer token on a request, if it has one. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  const m = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  return m ? m[1]! : null;
}

function base64url(bytes: ArrayBuffer): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function s256(verifier: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

// RFC 7636 §4.1: 43-128 unreserved characters.
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

// ---- Authorization requests -------------------------------------------------

interface AuthRequest {
  client: Client;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
}

/**
 * Validate an authorization request. Problems with the client or redirect
 * URI are shown on our own page (`fatal`) — redirecting to an unverified
 * URI would make this an open redirector. Anything else goes back to the
 * client as an OAuth error on its redirect URI.
 */
async function parseAuthRequest(
  db: D1Database,
  params: URLSearchParams,
): Promise<{ ok: AuthRequest } | { fatal: string } | { redirect: string }> {
  const client = await findClient(db, params.get("client_id"));
  if (!client) return { fatal: "This app isn't registered with Tally. Try connecting it again." };
  const redirectUri = params.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : null);
  if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
    return { fatal: "This app asked to be sent somewhere it didn't register. Try connecting it again." };
  }
  const state = params.get("state");
  const back = (error: string, description: string) => {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("error_description", description);
    if (state !== null) url.searchParams.set("state", state);
    return { redirect: url.toString() };
  };
  if (params.get("response_type") !== "code") {
    return back("unsupported_response_type", "response_type must be code");
  }
  const challenge = params.get("code_challenge");
  if (!challenge || params.get("code_challenge_method") !== "S256" || !CHALLENGE_RE.test(challenge)) {
    return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  return { ok: { client, redirectUri, state, codeChallenge: challenge } };
}

const PASSED_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "resource",
] as const;

// ---- Pages ------------------------------------------------------------------

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // The consent button must never be clickable inside someone else's frame.
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  // Not no-referrer: under that policy browsers send `Origin: null` on the
  // consent form's POST, and the Origin check below would refuse it.
  "Referrer-Policy": "same-origin",
};

const MARK = `<svg width="34" height="24" viewBox="0 0 64 48" fill="none" aria-hidden="true">
  <line x1="8" y1="5" x2="8" y2="43" stroke="#211f1c" stroke-width="6" stroke-linecap="round" />
  <line x1="22" y1="5" x2="22" y2="43" stroke="#211f1c" stroke-width="6" stroke-linecap="round" />
  <line x1="36" y1="5" x2="36" y2="43" stroke="#211f1c" stroke-width="6" stroke-linecap="round" />
  <line x1="50" y1="5" x2="50" y2="43" stroke="#211f1c" stroke-width="6" stroke-linecap="round" />
  <line x1="2" y1="34" x2="58" y2="12" stroke="#0a8a9b" stroke-width="6" stroke-linecap="round" />
</svg>`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)} — Tally</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Archivo:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;
         background: #e7e3d9; color: #211f1c; font-family: Archivo, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  .card { width: 100%; max-width: 420px; background: #f7f5ef; border-radius: 22px; padding: 30px 28px 26px; box-shadow: 0 1px 0 rgba(0,0,0,.04), 0 12px 40px rgba(33,31,28,.08); }
  .brand { display: flex; align-items: center; gap: 11px; margin-bottom: 22px; }
  .serif { font-family: 'Instrument Serif', Georgia, serif; font-weight: 400; }
  h1 { margin: 0 0 12px; font-size: 30px; line-height: 1.1; }
  p { margin: 0 0 12px; font-size: 15px; line-height: 1.5; color: #4a463f; }
  ul { margin: 0 0 16px; padding-left: 20px; font-size: 14.5px; line-height: 1.6; color: #4a463f; }
  .mono { font-family: 'IBM Plex Mono', monospace; font-size: 12.5px; color: #8a857c; word-break: break-all; }
  .row { display: flex; gap: 10px; margin-top: 22px; }
  button { flex: 1; height: 48px; border-radius: 14px; border: 0; font: 600 15px Archivo, system-ui, sans-serif; cursor: pointer; }
  .allow { background: #0a8a9b; color: #fff; }
  .allow:hover { background: #076d7b; }
  .deny { background: transparent; color: #4a463f; box-shadow: inset 0 0 0 1.5px #cfc9bc; }
</style>
</head>
<body><main class="card"><div class="brand">${MARK}<span class="serif" style="font-size:24px">Tally</span></div>${body}</main></body>
</html>`;
}

function errorPage(c: Context<AppContext>, message: string): Response {
  return c.body(
    page("Can't connect", `<h1 class="serif">Can't connect</h1><p>${esc(message)}</p>`),
    400,
    PAGE_HEADERS,
  );
}

function consentPage(c: Context<AppContext>, req: AuthRequest, email: string, params: URLSearchParams): Response {
  const name = req.client.name?.trim() || "An app";
  const dest = new URL(req.redirectUri);
  const hidden = PASSED_PARAMS.map((key) => {
    const value = params.get(key);
    return value === null ? "" : `<input type="hidden" name="${key}" value="${esc(value)}" />`;
  }).join("");
  const body = `
<h1 class="serif">Connect ${esc(name)} to your ledgers?</h1>
<p>It will act as <strong>${esc(email)}</strong> and be able to:</p>
<ul>
  <li>see your ledgers, balances and entries</li>
  <li>add expenses and settle-ups to them</li>
</ul>
<p>It can't change, void or delete entries, or start new ledgers. You can disconnect it any time in Tally, under Use with Claude.</p>
<p>You'll be sent back to <span class="mono">${esc(dest.host)}</span>.</p>
<form method="post" action="/oauth/authorize">
  ${hidden}
  <div class="row">
    <button class="deny" type="submit" name="decision" value="deny">Cancel</button>
    <button class="allow" type="submit" name="decision" value="allow">Allow</button>
  </div>
</form>`;
  return c.body(page("Connect", body), 200, PAGE_HEADERS);
}

// ---- Routes -----------------------------------------------------------------

function tokenError(c: Context<AppContext>, err: OAuthError): Response {
  return c.json({ error: err.code, error_description: err.message }, err.status, {
    "Cache-Control": "no-store",
  });
}

async function formBody(request: Request): Promise<URLSearchParams> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "application/json") {
    // Not the spec's encoding, but some clients send it; accept it rather
    // than fail a connection on a technicality.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new OAuthError("invalid_request", "body must be form-encoded");
    }
    const out = new URLSearchParams();
    if (body && typeof body === "object") {
      for (const [k, v] of Object.entries(body)) if (typeof v === "string") out.set(k, v);
    }
    return out;
  }
  return await urlEncoded(request);
}

/** An application/x-www-form-urlencoded body (read as bytes: workerd warns
 *  when .text() is called on a body it doesn't consider text). */
async function urlEncoded(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
}

/** client_id from the body, or from HTTP Basic (a client that registered
 *  anyway may send its id that way; there is no secret to check). */
function clientIdOf(request: Request, params: URLSearchParams): string | null {
  const fromBody = params.get("client_id");
  if (fromBody) return fromBody;
  const auth = request.headers.get("Authorization");
  const m = auth ? /^Basic\s+(\S+)$/i.exec(auth) : null;
  if (!m) return null;
  try {
    const decoded = atob(m[1]!);
    return decodeURIComponent(decoded.split(":")[0] ?? "") || null;
  } catch {
    return null;
  }
}

export function registerOAuth(app: Hono<AppContext>): void {
  // Machine-facing endpoints are bearer/PKCE only — no cookies are read —
  // so any origin may call them (browser-based MCP clients do).
  const open = cors({
    origin: "*",
    allowHeaders: ["Authorization", "Content-Type", "Mcp-Protocol-Version", "Mcp-Session-Id"],
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id"],
    maxAge: 86400,
  });
  app.use("/.well-known/*", open);
  app.use("/oauth/token", open);
  app.use("/oauth/register", open);
  app.use("/oauth/revoke", open);

  const protectedResource = (c: Context<AppContext>) =>
    c.json({
      resource: resourceUrl(c.req.raw),
      authorization_servers: [origin(c.req.raw)],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
      resource_name: "Tally",
    });
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  app.get("/.well-known/oauth-authorization-server", (c) => {
    const base = origin(c.req.raw);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  });

  app.post("/oauth/register", async (c) => {
    try {
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        body = parsed as Record<string, unknown>;
      } catch {
        throw new OAuthError("invalid_client_metadata", "body must be a JSON object");
      }
      const uris = body.redirect_uris;
      if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10) {
        throw new OAuthError("invalid_redirect_uri", "redirect_uris must list 1 to 10 URLs");
      }
      const redirectUris = uris.map(assertRedirectUri);
      const rawName = body.client_name;
      const name = typeof rawName === "string" ? rawName.trim().slice(0, 100) || null : null;
      const grants = body.grant_types;
      if (grants !== undefined && (!Array.isArray(grants) || !grants.includes("authorization_code"))) {
        throw new OAuthError("invalid_client_metadata", "grant_types must include authorization_code");
      }

      const db = c.env.DB;
      const now = Date.now();
      const recent = await db
        .prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE created_at > ?1")
        .bind(now - HOUR_MS)
        .first<{ n: number }>();
      if (recent && recent.n >= REGISTRATIONS_PER_HOUR) {
        return c.json({ error: "slow_down", error_description: "too many registrations; try later" }, 429);
      }
      // Housekeeping: a registration nobody approved within a day is dead
      // weight (every connect attempt registers afresh).
      await db
        .prepare(
          `DELETE FROM oauth_clients WHERE created_at < ?1
           AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.id)`,
        )
        .bind(now - DAY_MS)
        .run();

      const id = crypto.randomUUID();
      await db
        .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?1, ?2, ?3, ?4)")
        .bind(id, name, JSON.stringify(redirectUris), now)
        .run();
      return c.json(
        {
          client_id: id,
          client_id_issued_at: Math.floor(now / 1000),
          client_name: name ?? undefined,
          redirect_uris: redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: SCOPE,
        },
        201,
      );
    } catch (err) {
      if (err instanceof OAuthError) return tokenError(c, err);
      throw err;
    }
  });

  app.get("/oauth/authorize", async (c) => {
    const url = new URL(c.req.url);
    const parsed = await parseAuthRequest(c.env.DB, url.searchParams);
    if ("fatal" in parsed) return errorPage(c, parsed.fatal);
    if ("redirect" in parsed) return c.redirect(parsed.redirect, 302);
    const user = await getUser(c.req.raw, c.env);
    if (!user) {
      // The app's own sign-in, then straight back here (the client honours
      // ?next= only for /oauth/authorize, so it can't be an open redirect).
      const next = url.pathname + url.search;
      return c.redirect(`/login?next=${encodeURIComponent(next)}`, 302);
    }
    return consentPage(c, parsed.ok, user.email, url.searchParams);
  });

  app.post("/oauth/authorize", async (c) => {
    // CSRF: the session cookie is SameSite=Lax, so a cross-site form post
    // arrives without it anyway; the Origin check makes it explicit. A
    // forged approval would hand a code to the forger's client.
    const requestOrigin = c.req.header("Origin");
    if (requestOrigin !== origin(c.req.raw)) return errorPage(c, "This request didn't come from Tally.");
    const params = await urlEncoded(c.req.raw);
    const parsed = await parseAuthRequest(c.env.DB, params);
    if ("fatal" in parsed) return errorPage(c, parsed.fatal);
    if ("redirect" in parsed) return c.redirect(parsed.redirect, 303);
    const user = await getUser(c.req.raw, c.env);
    if (!user) return errorPage(c, "You're signed out. Go back and connect again.");

    const { redirectUri, state, client, codeChallenge } = parsed.ok;
    const back = new URL(redirectUri);
    if (params.get("decision") !== "allow") {
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("error_description", "The person declined.");
    } else {
      const code = randomToken();
      const now = Date.now();
      await c.env.DB.batch([
        c.env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?1").bind(now),
        c.env.DB.prepare(
          `INSERT INTO oauth_codes (id, client_id, email, redirect_uri, code_challenge, created_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        ).bind(await sha256Hex(code), client.id, user.email, redirectUri, codeChallenge, now, now + CODE_TTL_MS),
      ]);
      back.searchParams.set("code", code);
    }
    if (state !== null) back.searchParams.set("state", state);
    back.searchParams.set("iss", origin(c.req.raw));
    return c.redirect(back.toString(), 303);
  });

  app.post("/oauth/token", async (c) => {
    try {
      const params = await formBody(c.req.raw);
      const clientId = clientIdOf(c.req.raw, params);
      const db = c.env.DB;
      const now = Date.now();
      const grantType = params.get("grant_type");

      if (grantType === "authorization_code") {
        const code = params.get("code");
        const verifier = params.get("code_verifier");
        if (!code || code.length > 100) throw new OAuthError("invalid_request", "code is required");
        if (!verifier || !VERIFIER_RE.test(verifier)) {
          throw new OAuthError("invalid_request", "a valid code_verifier is required");
        }
        // Single use, enforced by the database: whoever deletes the row
        // owns the code; a second redemption finds nothing.
        const row = await db
          .prepare("DELETE FROM oauth_codes WHERE id = ?1 RETURNING *")
          .bind(await sha256Hex(code))
          .first<{
            client_id: string;
            email: string;
            redirect_uri: string;
            code_challenge: string;
            expires_at: number;
          }>();
        if (!row || row.expires_at <= now) throw new OAuthError("invalid_grant", "code is invalid or expired");
        if (clientId !== row.client_id) throw new OAuthError("invalid_grant", "code was issued to another client");
        const redirectUri = params.get("redirect_uri");
        if (redirectUri !== null && redirectUri !== row.redirect_uri) {
          throw new OAuthError("invalid_grant", "redirect_uri does not match");
        }
        if ((await s256(verifier)) !== row.code_challenge) {
          throw new OAuthError("invalid_grant", "code_verifier does not match");
        }
        const tokens = await issueTokens(db, crypto.randomUUID(), row.client_id, row.email, now, true);
        return c.json(tokens, 200, { "Cache-Control": "no-store" });
      }

      if (grantType === "refresh_token") {
        const token = params.get("refresh_token");
        if (!token || !token.startsWith(REFRESH_PREFIX) || token.length > 100) {
          throw new OAuthError("invalid_grant", "refresh_token is invalid");
        }
        const id = await sha256Hex(token);
        const row = await db
          .prepare("SELECT * FROM oauth_tokens WHERE id = ?1 AND kind = 'refresh'")
          .bind(id)
          .first<TokenRow>();
        if (!row || row.expires_at <= now) throw new OAuthError("invalid_grant", "refresh_token is invalid or expired");
        if (clientId !== null && clientId !== row.client_id) {
          throw new OAuthError("invalid_grant", "refresh_token was issued to another client");
        }
        // Rotation: each refresh token works once. Marking it is the
        // claim; losing that race, or presenting one already used, means
        // two parties hold it — revoke the grant rather than guess which.
        const claim = await db
          .prepare("UPDATE oauth_tokens SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL")
          .bind(id, now)
          .run();
        if (claim.meta.changes !== 1) {
          await revokeGrant(db, row.grant_id);
          throw new OAuthError("invalid_grant", "refresh_token was already used");
        }
        const tokens = await issueTokens(db, row.grant_id, row.client_id, row.email, now);
        return c.json(tokens, 200, { "Cache-Control": "no-store" });
      }

      throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
    } catch (err) {
      if (err instanceof OAuthError) return tokenError(c, err);
      throw err;
    }
  });

  // RFC 7009: always 200, whether or not the token existed. Revoking a
  // refresh token ends the whole grant (its access tokens too).
  app.post("/oauth/revoke", async (c) => {
    let params: URLSearchParams;
    try {
      params = await formBody(c.req.raw);
    } catch (err) {
      if (err instanceof OAuthError) return tokenError(c, err);
      throw err;
    }
    const token = params.get("token");
    if (token && token.length <= 100) {
      const row = await c.env.DB.prepare("SELECT grant_id, kind FROM oauth_tokens WHERE id = ?1")
        .bind(await sha256Hex(token))
        .first<{ grant_id: string; kind: string }>();
      if (row?.kind === "refresh") await revokeGrant(c.env.DB, row.grant_id);
      else if (row) {
        await c.env.DB.prepare("DELETE FROM oauth_tokens WHERE id = ?1").bind(await sha256Hex(token)).run();
      }
    }
    return c.body(null, 200);
  });
}

