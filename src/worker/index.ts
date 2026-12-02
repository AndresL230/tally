import { Hono } from "hono";
import type { AppContext } from "./env";
import { getUser, registerAuth, requireUser, sameOriginOnly } from "./auth";
import { ledgerDetail, ledgerForMember, listLedgers } from "./db";
import { registerMutations } from "./mutations";
import { registerReceipts } from "./receipts";
import { registerPrefs } from "./prefs";
import { isAdmin, registerAdmin } from "./admin";
import { registerOAuth } from "./oauth";
import { registerMcp } from "./mcp";
import { registerConnections } from "./connections";

const app = new Hono<AppContext>();

// The Origin check goes FIRST, ahead of the auth routes: they are exactly
// what a cross-site page would target (login-CSRF — signing the victim into
// the attacker's account), and middleware registered after a route never
// runs for it.
app.use("/api/*", sameOriginOnly);

// Order matters: the two routes that MINT a session are registered first,
// so the session check below never sees them (Hono runs a matching route
// before middleware registered after it). Everything else under /api/*
// requires a live session.
registerAuth(app);
app.use("/api/*", requireUser);

// The MCP endpoint and the OAuth server that issues its tokens. Neither
// lives under /api/*: they authenticate with bearer tokens / PKCE, not the
// session cookie (the consent page reads the cookie itself).
registerOAuth(app);
registerMcp(app);

registerMutations(app);
registerReceipts(app);
registerPrefs(app);
registerAdmin(app);
registerConnections(app);

app.get("/api/me", async (c) => {
  const email = c.get("email");
  const row = await c.env.DB.prepare(
    "SELECT email, display_name, accent_color FROM users WHERE email = ?1",
  )
    .bind(email)
    .first<{ email: string; display_name: string | null; accent_color: string | null }>();
  return c.json({
    ...(row ?? { email, display_name: null, accent_color: null }),
    is_admin: isAdmin(c.env, email),
  });
});

app.get("/api/ledgers", async (c) => {
  return c.json({ ledgers: await listLedgers(c.env.DB, c.get("email")) });
});

app.get("/api/ledgers/:id", async (c) => {
  const email = c.get("email");
  const ledger = await ledgerForMember(c.env.DB, c.req.param("id"), email);
  if (!ledger) return c.json({ error: "not found" }, 404);
  return c.json(await ledgerDetail(c.env.DB, ledger, email));
});

// The root has two faces: a signed-in browser (a live session cookie) gets
// the app shell; everyone else gets the public landing page. The app's URL
// never changes.
app.get("/", async (c) => {
  const user = await getUser(c.req.raw, c.env);
  const url = new URL(user ? "/" : "/welcome", c.req.url);
  return c.env.ASSETS.fetch(new Request(url));
});

// /login serves the app shell; the client sees the 401 from /api/me and
// renders the sign-in screen. (welcome.html links here.)
app.get("/login", (c) => {
  return c.env.ASSETS.fetch(new Request(new URL("/", c.req.url)));
});

app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "not found" }, 404);
  }
  // Non-API paths are normally served by Static Assets before the Worker
  // runs (run_worker_first is scoped to /api/*); this is a dev/test fallback.
  return c.env.ASSETS.fetch(c.req.raw);
});

export default app;
