-- OAuth 2.1 for the MCP endpoint (/mcp), so Claude (claude.ai connectors,
-- Claude Code) can act on a person's ledgers after they approve it in the
-- browser. Tally is its own authorization server: a person signs in with the
-- usual email code, sees a consent page, and the client gets tokens.
-- All timestamps are epoch ms. No secret is ever stored raw: codes and
-- tokens are kept as sha256 hex, like sessions.

-- Dynamic client registration (RFC 7591). Public clients only: there is no
-- client secret, PKCE (S256) is what binds a code to whoever asked for it.
CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY,
  name          TEXT,
  redirect_uris TEXT NOT NULL,            -- JSON array of strings
  created_at    INTEGER NOT NULL
);

-- Authorization codes: one minute, single use (consumed by DELETE).
CREATE TABLE oauth_codes (
  id             TEXT PRIMARY KEY,        -- sha256(code)
  client_id      TEXT NOT NULL,
  email          TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,           -- S256 only
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);

-- One row per approval: what "Connected apps" in the app lists, and what
-- Disconnect deletes (with every token minted under it). A token only works
-- while its grant row exists. last_used_at is touched at most hourly.
CREATE TABLE oauth_grants (
  id           TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL,
  email        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_grants_email ON oauth_grants(email);

-- Access and refresh tokens. A grant is one approval; every token minted
-- from it (and from its refreshes) shares grant_id, so replaying a used
-- refresh token revokes the whole grant.
CREATE TABLE oauth_tokens (
  id         TEXT PRIMARY KEY,            -- sha256(token)
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  grant_id   TEXT NOT NULL,
  client_id  TEXT NOT NULL,
  email      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER                      -- refresh tokens: set when rotated
);
CREATE INDEX idx_oauth_tokens_grant ON oauth_tokens(grant_id);
CREATE INDEX idx_oauth_tokens_email ON oauth_tokens(email);
