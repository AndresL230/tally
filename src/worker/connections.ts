// "Use with Claude" in the app: the person's own MCP connections (OAuth
// grants), and Disconnect. Session-only routes under /api/*; an MCP
// connection can't list or end connections itself (not in DELEGATED_ROUTES).

import type { Hono } from "hono";
import type { AppContext } from "./env";
import type { Connection } from "../shared/types";
import { revokeGrant } from "./oauth";

function hostOf(redirectUris: string | null): string | null {
  if (!redirectUris) return null;
  try {
    const first = (JSON.parse(redirectUris) as string[])[0];
    return first ? new URL(first).hostname : null;
  } catch {
    return null;
  }
}

export function registerConnections(app: Hono<AppContext>): void {
  app.get("/api/connections", async (c) => {
    const now = Date.now();
    // Live = it can still get in: an unexpired access token, or a refresh
    // token that is unexpired and not yet rotated away.
    const { results } = await c.env.DB.prepare(
      `SELECT g.id, g.created_at, g.last_used_at, cl.name, cl.redirect_uris
       FROM oauth_grants g LEFT JOIN oauth_clients cl ON cl.id = g.client_id
       WHERE g.email = ?1 AND EXISTS (
         SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.expires_at > ?2
           AND (t.kind = 'access' OR t.used_at IS NULL)
       )
       ORDER BY g.created_at DESC`,
    )
      .bind(c.get("email"), now)
      .all<{ id: string; created_at: number; last_used_at: number; name: string | null; redirect_uris: string | null }>();
    const connections: Connection[] = results.map((r) => ({
      id: r.id,
      name: r.name,
      host: hostOf(r.redirect_uris),
      connected_at: r.created_at,
      last_used_at: r.last_used_at,
    }));
    return c.json({ connections });
  });

  app.delete("/api/connections/:id", async (c) => {
    const grant = await c.env.DB.prepare("SELECT id FROM oauth_grants WHERE id = ?1 AND email = ?2")
      .bind(c.req.param("id"), c.get("email"))
      .first<{ id: string }>();
    // Someone else's connection reads exactly like a missing one.
    if (!grant) return c.json({ error: "not found" }, 404);
    await revokeGrant(c.env.DB, grant.id);
    return c.body(null, 204);
  });
}
