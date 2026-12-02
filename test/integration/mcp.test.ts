// The MCP endpoint and the OAuth server behind it: a client registers, the
// person approves on the consent page, the client trades the code (PKCE)
// for tokens, and the tools act on that person's ledgers through the same
// routes the app uses.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { authedFetch, sessionCookieFor } from "../helpers/auth";
import { ALEX, JORDAN, OUTSIDER, SAM, insertExpense, insertLedger } from "../helpers/fixtures";
import { installMailPatch, outbox, removeMailPatch } from "../helpers/mail";
import { REGISTRATIONS_PER_HOUR } from "../../src/worker/oauth";
import { actingAs } from "../../src/worker/auth";
import type { Connection, LedgerSummary } from "../../src/shared/types";

const BASE = "https://tally.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const verifier = b64url(raw);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

async function register(redirectUris: string[] = [REDIRECT], name = "Claude"): Promise<Response> {
  return await SELF.fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris }),
  });
}

async function registeredClient(redirectUris: string[] = [REDIRECT]): Promise<string> {
  const res = await register(redirectUris);
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "st-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "ledger",
    resource: `${BASE}/mcp`,
    ...extra,
  });
}

async function approve(email: string, params: URLSearchParams, decision = "allow"): Promise<Response> {
  const body = new URLSearchParams(params);
  body.set("decision", decision);
  return await SELF.fetch(`${BASE}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: await sessionCookieFor(email),
      Origin: BASE,
    },
    body,
  });
}

async function token(params: Record<string, string>): Promise<Response> {
  return await SELF.fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

/** The whole dance: register, approve as `email`, exchange the code. */
async function connect(email: string): Promise<Tokens & { clientId: string }> {
  const clientId = await registeredClient();
  const { verifier, challenge } = await pkce();
  const res = await approve(email, authorizeParams(clientId, challenge));
  expect(res.status).toBe(303);
  const code = new URL(res.headers.get("Location")!).searchParams.get("code")!;
  const tok = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
  });
  expect(tok.status).toBe(200);
  return { ...((await tok.json()) as Tokens), clientId };
}

let rpcId = 0;
async function rpc(accessToken: string, method: string, params?: unknown): Promise<Response> {
  return await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
}

interface ToolResult {
  content: { type: string; text: string }[];
  isError: boolean;
}

async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = await rpc(accessToken, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: ToolResult };
  return body.result;
}

async function text(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await callTool(accessToken, name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
  return result.content[0]!.text;
}

async function balanceFor(email: string, ledgerId: string): Promise<number> {
  const res = await authedFetch("/api/ledgers", email);
  const { ledgers } = (await res.json()) as { ledgers: LedgerSummary[] };
  const l = ledgers.find((x) => x.id === ledgerId)!;
  return email === l.person_a ? l.balance_cents : -l.balance_cents;
}

describe("OAuth discovery", () => {
  it("points the MCP resource at Tally's own authorization server", async () => {
    const pr = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(pr.status).toBe(200);
    expect(await pr.json()).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });

    const as = await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(await as.json()).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("answers /mcp without a token with 401 and a pointer to the metadata", async () => {
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("allows cross-origin preflight on the machine endpoints", async () => {
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://inspector.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("client registration", () => {
  it("accepts https and loopback redirect URIs", async () => {
    const res = await register([REDIRECT, "http://localhost:43210/callback"]);
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(typeof body.client_id).toBe("string");
  });

  it("refuses non-https, scripted and fragment redirect URIs", async () => {
    for (const uri of [
      "http://evil.example/cb",
      "javascript:alert(1)",
      "https://claude.ai/cb#frag",
      "https://user:pw@claude.ai/cb",
    ]) {
      const res = await register([uri]);
      expect(res.status, uri).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
    expect((await register([])).status).toBe(400);
  });

  it("caps registrations per hour", async () => {
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: REGISTRATIONS_PER_HOUR }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?1, 'x', '[]', ?2)",
        ).bind(`c-${i}`, now),
      ),
    );
    expect((await register()).status).toBe(429);
  });
});

describe("authorization", () => {
  it("sends a signed-out visitor to sign in, then back to the consent page", async () => {
    const clientId = await registeredClient();
    const { challenge } = await pkce();
    const params = authorizeParams(clientId, challenge);
    const res = await SELF.fetch(`${BASE}/oauth/authorize?${params}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!, BASE);
    expect(loc.pathname).toBe("/login");
    expect(loc.searchParams.get("next")).toBe(`/oauth/authorize?${params}`);
  });

  it("shows a signed-in person the consent page, framed nowhere", async () => {
    const clientId = await registeredClient();
    const { challenge } = await pkce();
    const res = await SELF.fetch(`${BASE}/oauth/authorize?${authorizeParams(clientId, challenge)}`, {
      headers: { Cookie: await sessionCookieFor(ALEX) },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    // Under no-referrer, browsers post the form with `Origin: null` and the
    // approval's Origin check would refuse every real click.
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    const html = await res.text();
    expect(html).toContain("Connect Claude to your ledgers?");
    expect(html).toContain(ALEX);
    expect(html).toContain("claude.ai");
    expect(html).toContain("add expenses and settle-ups");
    expect(html).toContain("can't change, void or delete entries, or start new ledgers");
  });

  it("escapes the client's self-chosen name", async () => {
    const res = await register([REDIRECT], `<script>alert(1)</script>`);
    const { client_id } = (await res.json()) as { client_id: string };
    const { challenge } = await pkce();
    const page = await SELF.fetch(`${BASE}/oauth/authorize?${authorizeParams(client_id, challenge)}`, {
      headers: { Cookie: await sessionCookieFor(ALEX) },
    });
    const html = await page.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("never redirects to an unknown client or an unregistered redirect URI", async () => {
    const { challenge } = await pkce();
    const unknown = await SELF.fetch(`${BASE}/oauth/authorize?${authorizeParams("nope", challenge)}`, {
      redirect: "manual",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("Location")).toBeNull();

    const clientId = await registeredClient();
    const wrong = await SELF.fetch(
      `${BASE}/oauth/authorize?${authorizeParams(clientId, challenge, { redirect_uri: "https://evil.example/cb" })}`,
      { redirect: "manual" },
    );
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("Location")).toBeNull();
  });

  it("lets a loopback redirect differ only in port", async () => {
    const clientId = await registeredClient(["http://localhost:1111/callback"]);
    const { challenge } = await pkce();
    const params = authorizeParams(clientId, challenge, { redirect_uri: "http://localhost:2222/callback" });
    const res = await approve(ALEX, params);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")!.startsWith("http://localhost:2222/callback?code=")).toBe(true);

    const other = authorizeParams(clientId, challenge, { redirect_uri: "http://localhost:2222/elsewhere" });
    expect((await approve(ALEX, other)).status).toBe(400);
  });

  it("requires PKCE S256", async () => {
    const clientId = await registeredClient();
    const res = await SELF.fetch(
      `${BASE}/oauth/authorize?${authorizeParams(clientId, "x".repeat(43), { code_challenge_method: "plain" })}`,
      { redirect: "manual", headers: { Cookie: await sessionCookieFor(ALEX) } },
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("invalid_request");
    expect(loc.searchParams.get("state")).toBe("st-123");
  });

  it("refuses an approval posted from another origin", async () => {
    const clientId = await registeredClient();
    const { challenge } = await pkce();
    const body = authorizeParams(clientId, challenge);
    body.set("decision", "allow");
    for (const origin of [null, "https://evil.example"]) {
      const headers: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: await sessionCookieFor(ALEX),
      };
      if (origin) headers.Origin = origin;
      const res = await SELF.fetch(`${BASE}/oauth/authorize`, { method: "POST", redirect: "manual", headers, body });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
    }
    const codes = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>();
    expect(codes!.n).toBe(0);
  });

  it("sends access_denied back when the person cancels", async () => {
    const clientId = await registeredClient();
    const { challenge } = await pkce();
    const res = await approve(ALEX, authorizeParams(clientId, challenge), "deny");
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("code")).toBeNull();
    expect(loc.searchParams.get("state")).toBe("st-123");
  });
});

describe("token endpoint", () => {
  async function codeFor(email: string): Promise<{ clientId: string; code: string; verifier: string }> {
    const clientId = await registeredClient();
    const { verifier, challenge } = await pkce();
    const res = await approve(email, authorizeParams(clientId, challenge));
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.searchParams.get("iss")).toBe(BASE);
    return { clientId, code: loc.searchParams.get("code")!, verifier };
  }

  it("exchanges a code once, and only with the right verifier", async () => {
    const { clientId, code, verifier } = await codeFor(ALEX);
    const wrong = await token({
      grant_type: "authorization_code",
      code,
      code_verifier: "a".repeat(43),
      client_id: clientId,
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_grant");
    // A failed redemption burns the code: a thief without the verifier
    // can't keep guessing.
    const again = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
    expect(again.status).toBe(400);
  });

  it("issues bearer tokens, and a code works exactly once", async () => {
    const { clientId, code, verifier } = await codeFor(ALEX);
    const params = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT };
    const ok = await token(params);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    const body = (await ok.json()) as Tokens;
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(3600);
    expect(body.access_token.startsWith("tally_at_")).toBe(true);
    expect(body.refresh_token.startsWith("tally_rt_")).toBe(true);
    expect((await token(params)).status).toBe(400);

    // Only hashes are stored.
    const { results } = await env.DB.prepare("SELECT id FROM oauth_tokens").all<{ id: string }>();
    expect(results.map((r) => r.id)).not.toContain(body.access_token);
  });

  it("refuses a code presented by another client", async () => {
    const { code, verifier } = await codeFor(ALEX);
    const other = await registeredClient();
    const res = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: other });
    expect(res.status).toBe(400);
  });

  it("refuses an expired code", async () => {
    const { clientId, code, verifier } = await codeFor(ALEX);
    await env.DB.prepare("UPDATE oauth_codes SET expires_at = ?1").bind(Date.now() - 1).run();
    const res = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
    expect(res.status).toBe(400);
  });

  it("rotates refresh tokens and revokes the grant when one is replayed", async () => {
    const first = await connect(ALEX);
    const r1 = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: first.clientId });
    expect(r1.status).toBe(200);
    const second = (await r1.json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await rpc(second.access_token, "ping")).status).toBe(200);

    // Replaying the first refresh token: refused, and everything from that
    // grant — including the fresh pair — stops working.
    const replay = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: first.clientId });
    expect(replay.status).toBe(400);
    expect((await rpc(second.access_token, "ping")).status).toBe(401);
    const r2 = await token({ grant_type: "refresh_token", refresh_token: second.refresh_token, client_id: first.clientId });
    expect(r2.status).toBe(400);
  });

  it("stops accepting an expired access token", async () => {
    const t = await connect(ALEX);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ?1 WHERE kind = 'access'").bind(Date.now() - 1).run();
    expect((await rpc(t.access_token, "ping")).status).toBe(401);
  });

  it("revokes a grant through the revocation endpoint", async () => {
    const t = await connect(ALEX);
    const res = await SELF.fetch(`${BASE}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: t.refresh_token }),
    });
    expect(res.status).toBe(200);
    expect((await rpc(t.access_token, "ping")).status).toBe(401);
  });

  it("rejects unknown grant types", async () => {
    const res = await token({ grant_type: "password", username: ALEX });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("unsupported_grant_type");
  });
});

describe("access token scope", () => {
  it("lets in-process MCP calls reach only the read and add-entry routes", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    const allowed: [string, string][] = [
      ["GET", "/api/ledgers"],
      ["GET", `/api/ledgers/${ledger}`],
      ["POST", `/api/ledgers/${ledger}/expenses`],
      ["POST", `/api/ledgers/${ledger}/settlements`],
    ];
    for (const [method, path] of allowed) {
      expect(() => actingAs(new Request(BASE + path, { method }), ALEX), `${method} ${path}`).not.toThrow();
    }
    const refused: [string, string][] = [
      ["POST", "/api/ledgers"],
      ["POST", `/api/ledgers/${ledger}/expenses/x/void`],
      ["POST", `/api/ledgers/${ledger}/expenses/x/payer`],
      ["POST", `/api/ledgers/${ledger}/expenses/x/date`],
      ["POST", `/api/ledgers/${ledger}/receipts`],
      ["POST", "/api/receipts/x/extract"],
      ["GET", "/api/me"],
      ["PUT", "/api/me"],
      ["GET", "/api/admin"],
      ["PUT", "/api/admin/signup-mode"],
      ["POST", "/api/auth/code"],
      ["POST", "/api/auth/signout"],
      ["GET", `/api/ledgers/${ledger}/expenses`],
      ["DELETE", `/api/ledgers/${ledger}`],
      ["GET", "/api/connections"],
      ["DELETE", "/api/connections/x"],
    ];
    for (const [method, path] of refused) {
      expect(() => actingAs(new Request(BASE + path, { method }), ALEX), `${method} ${path}`).toThrow();
    }
  });

  it("does not open the app's /api routes", async () => {
    const t = await connect(ALEX);
    const res = await SELF.fetch(`${BASE}/api/ledgers`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    expect(res.status).toBe(401);
  });

  it("is withdrawn from strangers when sign-up closes", async () => {
    const admin = env.ADMIN_EMAIL!;
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('signup_mode', 'open')").run();
    const stranger = await connect(OUTSIDER);
    const member = await connect(ALEX);
    await insertLedger(ALEX, JORDAN);
    const res = await authedFetch("/api/admin/signup-mode", admin, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "invite" }),
    });
    expect(res.status).toBe(200);
    expect((await rpc(stranger.access_token, "ping")).status).toBe(401);
    expect((await rpc(member.access_token, "ping")).status).toBe(200);
  });
});

describe("MCP protocol", () => {
  it("initializes, negotiating the protocol version", async () => {
    const t = await connect(ALEX);
    const res = await rpc(t.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: object } };
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.serverInfo.name).toBe("tally");
    expect(body.result.capabilities).toHaveProperty("tools");

    const unknown = await rpc(t.access_token, "initialize", { protocolVersion: "1999-01-01" });
    const ub = (await unknown.json()) as { result: { protocolVersion: string } };
    expect(ub.result.protocolVersion).toBe("2025-11-25");
  });

  it("accepts notifications with 202 and no body", async () => {
    const t = await connect(ALEX);
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(res.status).toBe(202);
  });

  it("lists the tools with schemas", async () => {
    const t = await connect(ALEX);
    const res = await rpc(t.access_token, "tools/list");
    const body = (await res.json()) as { result: { tools: { name: string; inputSchema: { type: string } }[] } };
    expect(body.result.tools.map((x) => x.name)).toEqual([
      "list_ledgers",
      "get_ledger",
      "add_expense",
      "settle_up",
    ]);
    for (const tool of body.result.tools) expect(tool.inputSchema.type).toBe("object");
  });

  it("answers unknown methods with a JSON-RPC error", async () => {
    const t = await connect(ALEX);
    const res = await rpc(t.access_token, "resources/list");
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32601);
  });

  it("refuses GET (no server-sent stream) with 405", async () => {
    const t = await connect(ALEX);
    const res = await SELF.fetch(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    expect(res.status).toBe(405);
  });
});

describe("MCP tools", () => {
  beforeEach(() => {
    installMailPatch();
  });
  afterEach(() => {
    removeMailPatch();
  });

  it("lists ledgers with balances from the caller's side", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    await env.DB.prepare("INSERT INTO users (email, display_name) VALUES (?1, 'Jordan')").bind(JORDAN).run();
    await insertExpense({ ledger_id: ledger, occurred_on: "2026-11-01", total_cents: 4000, payer: ALEX, other_share_cents: 2000 });

    const alex = await connect(ALEX);
    const forAlex = await text(alex.access_token, "list_ledgers");
    expect(forAlex).toContain(`Signed in as ${ALEX}`);
    expect(forAlex).toContain("Jordan owes you $20.00");

    const jordan = await connect(JORDAN);
    expect(await text(jordan.access_token, "list_ledgers")).toContain(`you owe ${ALEX} $20.00`);
  });

  it("adds expenses with even, percent and exact splits", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    const t = await connect(ALEX);

    const even = await text(t.access_token, "add_expense", {
      description: "Groceries",
      total_cents: 1001,
      paid_by: "me",
      date: "2026-11-02",
    });
    expect(even).toContain(`${JORDAN} owes you $5.01 for it`);
    expect(await balanceFor(ALEX, ledger)).toBe(501);

    await text(t.access_token, "add_expense", {
      ledger: JORDAN,
      description: "Concert",
      total_cents: 10000,
      paid_by: "friend",
      split: "percent",
      percent: 25,
    });
    expect(await balanceFor(ALEX, ledger)).toBe(501 - 2500);

    const exact = await text(t.access_token, "add_expense", {
      description: "Dinner",
      total_cents: 6000,
      paid_by: "me",
      split: "amount",
      amount_cents: 3999,
      note: "their steak",
    });
    expect(await balanceFor(ALEX, ledger)).toBe(501 - 2500 + 3999);
    expect(exact).toContain("Balance now: " + `${JORDAN} owes you $20.00`);

    // The friend sees the same entries, from their side.
    expect(await balanceFor(JORDAN, ledger)).toBe(-(501 - 2500 + 3999));
    const row = await env.DB.prepare("SELECT method, note, created_by FROM expenses WHERE merchant = 'Dinner'").first();
    expect(row).toMatchObject({ method: "manual", note: "their steak", created_by: ALEX });
  });

  it("reports bad input as a tool error, not a protocol error", async () => {
    await insertLedger(ALEX, JORDAN);
    const t = await connect(ALEX);
    const cases: Record<string, unknown>[] = [
      { description: "x", total_cents: 12.5, paid_by: "me" },
      { description: "x", total_cents: 1000, paid_by: "alex" },
      { description: "x", total_cents: 1000, paid_by: "me", split: "amount", amount_cents: 1001 },
      { description: "x", total_cents: 1000, paid_by: "me", split: "percent" },
      { description: "x", total_cents: 1000, paid_by: "me", date: "2026-02-30" },
    ];
    for (const args of cases) {
      const result = await callTool(t.access_token, "add_expense", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("asks which ledger when there are several, and finds one by name or email", async () => {
    await insertLedger(ALEX, JORDAN);
    const samLedger = await insertLedger(ALEX, SAM);
    await env.DB.prepare("INSERT INTO users (email, display_name) VALUES (?1, 'Sam Rivera')").bind(SAM).run();
    const t = await connect(ALEX);

    const ambiguous = await callTool(t.access_token, "get_ledger");
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0]!.text).toContain("say which one");

    expect(await text(t.access_token, "get_ledger", { ledger: "sam rivera" })).toContain(`id ${samLedger}`);
    expect(await text(t.access_token, "get_ledger", { ledger: "Sam" })).toContain(`id ${samLedger}`);
    expect(await text(t.access_token, "get_ledger", { ledger: SAM })).toContain(`id ${samLedger}`);
  });

  it("never reaches a ledger the caller isn't in", async () => {
    const theirs = await insertLedger(JORDAN, SAM);
    await insertLedger(ALEX, JORDAN);
    const t = await connect(ALEX);
    const res = await callTool(t.access_token, "add_expense", {
      ledger: theirs,
      description: "sneaky",
      total_cents: 100,
      paid_by: "me",
    });
    expect(res.isError).toBe(true);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("settles the whole balance when no amount is given", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    await insertExpense({ ledger_id: ledger, occurred_on: "2026-11-01", total_cents: 3000, payer: JORDAN, other_share_cents: 1500 });
    const t = await connect(ALEX);
    const out = await text(t.access_token, "settle_up", {});
    expect(out).toContain(`you paid ${JORDAN} $15.00`);
    expect(out).toContain("you're even");
    expect(await balanceFor(ALEX, ledger)).toBe(0);

    const even = await callTool(t.access_token, "settle_up", {});
    expect(even.isError).toBe(true);

    // A partial payment the other way still works with an amount.
    await text(t.access_token, "settle_up", { amount_cents: 500, paid_by: "friend" });
    expect(await balanceFor(ALEX, ledger)).toBe(-500);
  });

  it("has no tools beyond reading ledgers and adding entries", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    const exp = await insertExpense({ ledger_id: ledger, occurred_on: "2026-11-01", total_cents: 2000, payer: ALEX, other_share_cents: 1000 });
    const t = await connect(ALEX);
    const attempts: [string, Record<string, unknown>][] = [
      ["void_entry", { entry_id: exp }],
      ["update_entry", { entry_id: exp, paid_by: "friend" }],
      ["create_ledger", { friend_email: "new.person@example.com" }],
    ];
    for (const [name, args] of attempts) {
      const res = await rpc(t.access_token, "tools/call", { name, arguments: args });
      const body = (await res.json()) as { error?: { code: number } };
      expect(body.error?.code, name).toBe(-32602);
    }
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses").first<{ n: number }>();
    expect(rows!.n).toBe(1);
    const ledgers = await env.DB.prepare("SELECT COUNT(*) AS n FROM ledgers").first<{ n: number }>();
    expect(ledgers!.n).toBe(1);
    expect(outbox).toEqual([]);
  });

  it("shows itemized receipts' items in get_ledger", async () => {
    const ledger = await insertLedger(ALEX, JORDAN);
    const receipt = "rcpt-0000-1";
    await env.DB.prepare(
      "INSERT INTO receipts (id, ledger_id, sha256, status, uploaded_by, created_at) VALUES (?1, ?2, 'abc', 'posted', ?3, ?4)",
    )
      .bind(receipt, ledger, ALEX, Date.now())
      .run();
    await env.DB.prepare(
      "INSERT INTO receipt_items (id, receipt_id, label, qty, price_cents, assigned_to) VALUES ('it-1', ?1, 'Oat milk', '2', 598, ?2)",
    )
      .bind(receipt, JORDAN)
      .run();
    await insertExpense({ ledger_id: ledger, occurred_on: "2026-11-01", merchant: "Market", total_cents: 598, payer: ALEX, other_share_cents: 598, method: "items", receipt_id: receipt });
    const t = await connect(ALEX);
    const out = await text(t.access_token, "get_ledger");
    expect(out).toContain(`- Oat milk ×2 $5.98 → ${JORDAN}`);
  });
});

describe("connected apps (Use with Claude)", () => {
  async function list(email: string): Promise<Connection[]> {
    const res = await authedFetch("/api/connections", email);
    expect(res.status).toBe(200);
    return ((await res.json()) as { connections: Connection[] }).connections;
  }

  it("lists a person's own connections, once each, however often they refresh", async () => {
    const t = await connect(ALEX);
    await connect(JORDAN);
    const r = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId });
    expect(r.status).toBe(200);
    const mine = await list(ALEX);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ name: "Claude", host: "claude.ai" });
    expect(typeof mine[0]!.connected_at).toBe("number");
    expect((await list(JORDAN)).map((c) => c.id)).not.toContain(mine[0]!.id);
  });

  it("needs a session (an MCP token doesn't open it)", async () => {
    const t = await connect(ALEX);
    const res = await SELF.fetch(`${BASE}/api/connections`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    expect(res.status).toBe(401);
  });

  it("disconnects: every token from that approval stops working", async () => {
    const t = await connect(ALEX);
    const [conn] = await list(ALEX);

    // Someone else can't, and learns nothing.
    const foreign = await authedFetch(`/api/connections/${conn!.id}`, JORDAN, { method: "DELETE" });
    expect(foreign.status).toBe(404);
    expect((await rpc(t.access_token, "ping")).status).toBe(200);

    const res = await authedFetch(`/api/connections/${conn!.id}`, ALEX, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect((await rpc(t.access_token, "ping")).status).toBe(401);
    const refresh = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId });
    expect(refresh.status).toBe(400);
    expect(await list(ALEX)).toEqual([]);
  });

  it("drops a connection revoked from the client side", async () => {
    const t = await connect(ALEX);
    await SELF.fetch(`${BASE}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: t.refresh_token }),
    });
    expect(await list(ALEX)).toEqual([]);
  });

  it("drops a connection whose refresh token ran out", async () => {
    await connect(ALEX);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ?1").bind(Date.now() - 1).run();
    expect(await list(ALEX)).toEqual([]);
  });

  it("records when a connection was last used, at most hourly", async () => {
    const t = await connect(ALEX);
    const longAgo = Date.now() - 3 * 60 * 60 * 1000;
    await env.DB.prepare("UPDATE oauth_grants SET last_used_at = ?1").bind(longAgo).run();
    await rpc(t.access_token, "ping");
    const [conn] = await list(ALEX);
    expect(conn!.last_used_at).toBeGreaterThan(longAgo);
  });
});
