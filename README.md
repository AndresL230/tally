# Tally

A receipt-scanning debt ledger for exactly two people, on Cloudflare Workers.
One person photographs a receipt — in one shot, or several for a long one —
or uploads the PDF one that arrived by email; the app extracts merchant,
date, total, and line items; the uploader assigns items; the balance
updates. Extraction drafts, never posts — a human confirms every entry.

## Stack

- **One Cloudflare Worker** — Workers Static Assets serves the client,
  `/api/*` is a [Hono](https://hono.dev) app (`src/worker/`).
- **React + Vite + TypeScript** client (`src/client/`), ported from the
  design mockup in `mockup/` (kept for reference).
- **D1** for data (`migrations/`), **R2** for receipt files (JPEG, PNG,
  WebP or PDF, 8 MB each; up to 10 files make one receipt).
- **Anthropic API through Cloudflare AI Gateway** for extraction — a photo
  goes up as an image block, a PDF as a document block, and a receipt of
  several files sends one block per file — one call either way. The API
  key is a Worker secret; the client never calls the model.
- **Own sign-in** — a 6-digit code emailed through Cloudflare Email
  Sending (the `EMAIL` binding), sessions in D1
  (`src/worker/auth.ts`, `session.ts`). See "Sign-in" below.
- **Vitest with `@cloudflare/vitest-pool-workers`** — tests run in real
  workerd with real D1/R2 bindings; the only fakes are outbound mail
  (a recording `EMAIL` binding) and the model API (fixture responses).

## Money rules (non-negotiable)

- All money is **integer cents** everywhere, including tests.
- The ledger is **append-only**; voids are reversing entries
  (`expenses.reverses_id`).
- **Penny rule**: compute one side, derive the other by subtraction. For the
  proportional tax/tip ("extra") split, the non-payer's share is rounded and
  the payer absorbs the remainder, so the two shares always sum to the total.
- Balances are **derived** (a window function over the `ledger_entries`
  view), never stored.
- Deltas are stored from `person_a`'s perspective forever (`person_a` is the
  lexicographically smaller email); the UI negates for `person_b`, so both
  viewers see positive = "I'm owed".

## Local development

```sh
npm install
npm run seed          # apply migrations + demo data into local D1
npm run build         # build the client once
npm run dev           # wrangler dev on http://127.0.0.1:8787
```

For a client dev loop with HMR, additionally run `npm run dev:client` (Vite
on :5173, proxying `/api` to wrangler).

No `.dev.vars` is required. `wrangler dev` simulates the `EMAIL` binding:
nothing is sent, and the terminal shows each mail's From/To/Subject plus
the path of a `.txt` file holding the body. Sign in as `alex@example.com`
(a seeded ledger member) and copy the six digits from that file. `cp .dev.vars.example .dev.vars` makes alex the owner locally so the
owner settings screen shows.

### Tests

```sh
npm test              # typecheck (worker, client, tests) + vitest
```

Migrations are applied from zero on every run. Auth tests mint real session
rows and, for the code flow, swap `env.EMAIL` for a fake that records what
would have been sent (`test/helpers/mail.ts`).

## Sign-in

Tally signs people in itself: email → a six-digit code by email → a session.
There are no passwords and no third-party identity provider.

- **Codes** (`src/worker/auth.ts`): `POST /api/auth/code` emails a code
  (10 minutes, single use, five wrong tries and it's dead); `POST
  /api/auth/verify` exchanges it for a session cookie. Only the code's hash
  is stored. Requests are rate-limited per address and globally.
- **Sessions** (`src/worker/session.ts`): a 256-bit token in an
  `HttpOnly; SameSite=Lax; Secure` cookie, its sha256 as the D1 row.
  90 days, extended on use; `POST /api/auth/signout` deletes the row.
- **Who can sign in**: invite-only by default — the owner (`ADMIN_EMAIL`),
  any ledger member, or an explicit invite. The owner can invite by email or
  open sign-up to anyone from the app's "Owner settings" screen. Creating a
  ledger with someone's email is itself an invite (they get an email).
  Switching back to invite-only signs out anyone who is neither a ledger
  member nor invited, so opening sign-up is reversible.
- **Mail** (`src/worker/mailer.ts`): Cloudflare Email Sending through the
  `send_email` binding `EMAIL`, from `MAIL_FROM`. No API key: the domain
  is onboarded once (`npx wrangler email sending enable tally.andresl.dev`,
  which adds its SPF/DKIM records to the zone). The binding only allows
  `sign-in@tally.andresl.dev` as sender, so `MAIL_FROM` must use it.
- **Scan caps** (`src/worker/receipts.ts`): 30 uploads per person and
  200 overall per 24 h, so opening sign-up can't drain the model key.

### Adding a friend

In the app, "New ledger" → enter their email. That's it — they get an
invite email and can sign in.

## Connecting Claude (MCP)

Tally is also a remote [MCP](https://modelcontextprotocol.io) server, so
Claude can read and write a person's ledgers for them: "what does Sam owe
me?", "add $42.50 at Trader Joe's, I paid, split evenly", "we settled up".

- **claude.ai**: Settings → Connectors → Add custom connector, URL
  `https://tally.andresl.dev/mcp`. Leave the OAuth client fields empty.
- **Claude Code**:

  ```sh
  claude mcp add --transport http tally https://tally.andresl.dev/mcp
  ```

  then run `/mcp` inside Claude Code and pick tally to sign in.

In the app, **Use with Claude** (under your name, in the account area of
"Your ledgers" or the desktop rail) opens a modal with the URL and the
Claude Code command to copy, and the apps you've connected, each with a
Disconnect (`GET`/`DELETE /api/connections`, session only).

Either way the browser opens Tally: sign in with the usual email code, and
press Allow on the consent page. Who can connect follows the sign-in rules
above (invite-only unless sign-up is open).

**What it can do** — read ledgers and add entries, nothing else:

- `list_ledgers`, `get_ledger`: who each ledger is with, the balance, and
  the entries (itemized receipts list their items).
- `add_expense`: description, total, who paid, the split (even, the other
  person's percent, or their exact share), date and note — the same fields
  as the app's manual entry.
- `settle_up`: amount (defaults to the whole balance), who paid, date.

Editing or voiding entries, starting ledgers (which emails a stranger),
receipt uploads, profile and owner settings stay in the app. That's
enforced, not just left out of the tool list: in-process MCP requests may
reach only `GET /api/ledgers`, `GET /api/ledgers/:id`, and `POST` to a
ledger's `expenses` and `settlements` (`DELEGATED_ROUTES` in `auth.ts`).
Claude can still read a receipt itself and post it with an exact split.

**How it's built**:

- `src/worker/mcp.ts` — the `/mcp` endpoint: Streamable HTTP, stateless,
  JSON responses (no SSE). Each tool dispatches in-process into the same
  `/api/*` routes the app uses, as the token's owner (`actingAs` in
  `auth.ts`, a WeakMap keyed by the Request object, so nothing a client
  sends can claim it). All validation, idempotency and money rules are
  therefore the app's own.
- `src/worker/oauth.ts` — Tally is its own OAuth 2.1 authorization server:
  discovery metadata (RFC 9728 / 8414), dynamic client registration
  (public clients, https or loopback redirect URIs, 50/hour), PKCE S256
  required, 2-minute single-use codes, 1-hour access tokens, 90-day
  refresh tokens rotated on every use (replaying an old one revokes the
  whole grant), and `/oauth/revoke`. Each approval is a row in
  `oauth_grants`; a token only works while its grant exists, which is what
  Disconnect deletes. Codes and tokens are stored as
  sha256, like sessions (`migrations/0006_oauth.sql`).
- The consent page needs a session; without one it sends the visitor to
  `/login?next=…`, and the client returns there after sign-in (only
  `/oauth/authorize` is honoured as a `next`).
- Bearer tokens open `/mcp` only, not `/api/*`. Closing sign-up revokes
  strangers' tokens along with their sessions.
- The OAuth tables (`0006_oauth.sql`) have to exist in the remote D1
  before the deployed code can use them. `npm run deploy` applies pending
  remote migrations first, so that is handled; a bare `wrangler deploy`
  is not. Without the tables the failure is quiet: discovery and the
  `/mcp` 401 still answer normally, since neither reads D1, while client
  registration, `/oauth/token` and any authenticated `/mcp` call return
  500. A connector reports that as "Couldn't register with the sign-in
  service"; `wrangler tail` shows the real `no such table` error.

## PWA

The client ships a manifest + icons and installs to the home screen
(standalone display). The dev-only state gallery — the mockup's demo-jump
sidebar reborn as a QA tool — is served ONLY by `npm run dev:client` at
`http://localhost:5173/#gallery` and is excluded from production bundles.
When the session expires inside the installed app, the client navigates to
`/login`, which renders the sign-in screen in place.

## Repository map

```
migrations/   D1 schema (append-only ledger; view + window fn for balances)
src/worker/   Hono app: session middleware, auth/admin routes, D1 queries, mail,
              the MCP endpoint and its OAuth server
src/client/   React app ported from the mockup
src/shared/   Types, money math, canonical<->viewer translation, formatting
test/         Integration (real workerd/D1) + unit/property tests
seed/         Demo data mirroring the mockup
mockup/       The design mockup (reference only; not built)
```

See `DEVIATIONS.md` for every place the implementation deliberately departs
from the spec or mockup.
