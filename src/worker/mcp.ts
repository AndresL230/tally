// Remote MCP server: /mcp, Streamable HTTP, stateless (every POST is a
// self-contained JSON-RPC exchange answered with application/json; no
// sessions, no server-sent events). Authenticated by an OAuth bearer token
// from src/worker/oauth.ts.
//
// The tools don't touch the database themselves. Each one dispatches into
// the very same /api/* routes the app uses, in-process, as the token's owner
// (auth.ts `actingAs`). Validation, membership checks, idempotency, the
// penny rule and the append-only rules are therefore exactly the app's —
// there is no second implementation to drift.

import type { Context, Hono } from "hono";
import { cors } from "hono/cors";
import type { AppContext } from "./env";
import type { ApiEntry, LedgerDetail, LedgerSummary } from "../shared/types";
import { actingAs } from "./auth";
import { bearerToken, emailForAccessToken, resourceMetadataUrl } from "./oauth";
import { expenseEffect, viewerDelta } from "../shared/ledger";
import { percentShare } from "../shared/money";
import { moneyAbs } from "../shared/format";
import { chainTip, isVoided, voidChain } from "../shared/voids";
import { looksLikeEmail } from "../shared/prefs";
import { isValidDate } from "./validate";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "tally", title: "Tally", version: "0.1.0" };

const INSTRUCTIONS = `Tally is a shared expense ledger between exactly two people. Each ledger is between the signed-in person ("you") and one friend.
- All money is integer cents: $12.34 is 1234. Never pass dollars.
- Balances are from the signed-in person's side: "Sam owes you $12" or "you owe Sam $12".
- An expense records who paid and how much of it the OTHER person is responsible for; the balance moves by that amount.
- The ledger is append-only. Mistakes are fixed by voiding (void_entry / restore_entry), or by update_entry for the payer or date.
- Every write is visible to the friend too. Confirm amounts, who paid and the split with the person before adding entries.`;

// ---- JSON-RPC ---------------------------------------------------------------

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type RpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function rpcError(id: RpcRequest["id"], code: number, message: string): RpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

// ---- Calling the app --------------------------------------------------------

/** A failure the tool reports back to the model as an error result. */
class ToolError extends Error {}

interface ToolContext {
  email: string;
  call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; data: T }>;
}

function makeContext(app: Hono<AppContext>, c: Context<AppContext>, email: string): ToolContext {
  const base = new URL(c.req.url).origin;
  let executionCtx: Parameters<typeof app.fetch>[2];
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = undefined;
  }
  return {
    email,
    async call<T>(method: "GET" | "POST", path: string, body?: unknown) {
      const request = actingAs(
        new Request(base + path, {
          method,
          headers: body === undefined ? {} : { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        email,
      );
      const res = await app.fetch(request, c.env, executionCtx);
      const data = (await res.json().catch(() => ({}))) as T & { error?: unknown };
      if (!res.ok) {
        const message = typeof data.error === "string" ? data.error : `request failed (${res.status})`;
        throw new ToolError(message);
      }
      return { status: res.status, data };
    },
  };
}

// ---- Helpers ------------------------------------------------------------------

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function friendLabel(l: LedgerSummary): string {
  return l.friend_name?.trim() || l.friend_email;
}

/** Viewer-relative: positive = the friend owes you. */
function balancePhrase(cents: number, friend: string): string {
  if (cents === 0) return "you're even";
  return cents > 0 ? `${friend} owes you ${moneyAbs(cents)}` : `you owe ${friend} ${moneyAbs(-cents)}`;
}

function effectPhrase(cents: number, friend: string): string {
  if (cents === 0) return "no change to the balance";
  return cents > 0 ? `+${moneyAbs(cents)} in your favor` : `−${moneyAbs(-cents)} (in ${friend}'s favor)`;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ToolError(`${key} must be a string`);
  return v.trim();
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const v = optionalString(args, key);
  if (!v) throw new ToolError(`${key} is required`);
  return v;
}

function optionalInt(args: Record<string, unknown>, key: string, min: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new ToolError(
      key.endsWith("_cents") ? `${key} must be a whole number of cents (e.g. $12.34 is 1234)` : `${key} must be a whole number`,
    );
  }
  if (v < min) throw new ToolError(`${key} must be at least ${min}`);
  return v;
}

function optionalDate(args: Record<string, unknown>, key: string): string | undefined {
  const v = optionalString(args, key);
  if (v === undefined) return undefined;
  if (!isValidDate(v)) throw new ToolError(`${key} must be a real date as YYYY-MM-DD`);
  return v;
}

function whoArg(args: Record<string, unknown>, key: string): "me" | "friend" | undefined {
  const v = optionalString(args, key);
  if (v === undefined) return undefined;
  if (v !== "me" && v !== "friend") throw new ToolError(`${key} must be "me" or "friend"`);
  return v;
}

async function listLedgers(ctx: ToolContext): Promise<LedgerSummary[]> {
  return (await ctx.call<{ ledgers: LedgerSummary[] }>("GET", "/api/ledgers")).data.ledgers;
}

/** A ledger by id, the friend's email, or the friend's name — or the only
 *  ledger, when there is just one and none was named. */
async function resolveLedger(ctx: ToolContext, args: Record<string, unknown>): Promise<LedgerSummary> {
  const ledgers = await listLedgers(ctx);
  const ref = optionalString(args, "ledger");
  const names = () => ledgers.map((l) => `${friendLabel(l)} (${l.friend_email}, id ${l.id})`).join("; ");
  if (!ref) {
    if (ledgers.length === 1) return ledgers[0]!;
    if (ledgers.length === 0) throw new ToolError("You have no ledgers yet. Start one with create_ledger.");
    throw new ToolError(`You have ${ledgers.length} ledgers; say which one. Your ledgers: ${names()}`);
  }
  const needle = ref.toLowerCase();
  const exact =
    ledgers.find((l) => l.id === ref) ??
    ledgers.find((l) => l.friend_email === needle) ??
    ledgers.find((l) => l.friend_name?.trim().toLowerCase() === needle);
  if (exact) return exact;
  const partial = ledgers.filter(
    (l) => l.friend_email.includes(needle) || (l.friend_name ?? "").toLowerCase().includes(needle),
  );
  if (partial.length === 1) return partial[0]!;
  throw new ToolError(
    ledgers.length
      ? `No single ledger matches "${ref}". Your ledgers: ${names()}`
      : "You have no ledgers yet. Start one with create_ledger.",
  );
}

async function ledgerDetail(ctx: ToolContext, id: string): Promise<LedgerDetail> {
  return (await ctx.call<LedgerDetail>("GET", `/api/ledgers/${encodeURIComponent(id)}`)).data;
}

function nameOf(detail: LedgerDetail, email: string | null, viewer: string): string {
  if (!email) return "someone";
  if (email === viewer) return "you";
  return detail.members[email]?.display_name?.trim() || email;
}

function describeEntry(detail: LedgerDetail, e: ApiEntry, viewer: string, friend: string): string {
  const effect = effectPhrase(viewerDelta(e.delta_cents, viewer, detail.ledger), friend);
  const voids = voidChain(detail.entries);
  if (e.settlement) {
    const s = e.settlement;
    return `${e.occurred_on} · Settle-up: ${nameOf(detail, s.from_email, viewer)} paid ${nameOf(detail, s.to_email, viewer)} ${moneyAbs(s.amount_cents)} · ${effect} · id ${e.id}`;
  }
  const x = e.expense!;
  if (x.reverses_id) {
    const what = x.note === "Unvoid" ? "Restored" : "Voided";
    return `${e.occurred_on} · ${what}: ${x.merchant} · ${effect} · id ${e.id}`;
  }
  const parts = [
    `${e.occurred_on} · ${x.merchant} · ${moneyAbs(x.total_cents)} paid by ${nameOf(detail, x.payer, viewer)}`,
    effect,
    `id ${e.id}`,
  ];
  if (isVoided(e.id, voids)) parts.push("VOIDED");
  if (x.amended_at) parts.push(`edited by ${nameOf(detail, x.amended_by, viewer)}`);
  if (x.note) parts.push(`note: ${x.note}`);
  let line = parts.join(" · ");
  if (x.items?.length) {
    for (const it of x.items) {
      const owner =
        it.assigned_to === "half"
          ? "split evenly"
          : it.assigned_to
            ? it.share_cents !== null
              ? `${nameOf(detail, it.assigned_to, viewer)} pays ${moneyAbs(it.share_cents)} of it`
              : nameOf(detail, it.assigned_to, viewer)
            : "unassigned";
      line += `\n    - ${it.label ?? "(item)"}${it.qty ? ` ×${it.qty.replace(/^[×xX]\s*/, "")}` : ""} ${moneyAbs(it.price_cents ?? 0)} → ${owner}`;
    }
  }
  return line;
}

/** The original expense an entry id belongs to (a void row maps back to
 *  the entry it voided), or a ToolError. */
function originalExpense(detail: LedgerDetail, entryId: string): ApiEntry {
  const byId = new Map(detail.entries.map((e) => [e.id, e]));
  let entry = byId.get(entryId);
  if (!entry) throw new ToolError(`No entry ${entryId} in this ledger. Use get_ledger to see entry ids.`);
  if (entry.settlement) {
    throw new ToolError(
      "Settle-ups can't be voided or edited. To undo one, record a settle-up of the same amount in the other direction.",
    );
  }
  const seen = new Set<string>();
  while (entry.expense?.reverses_id && !seen.has(entry.id)) {
    seen.add(entry.id);
    const prev = byId.get(entry.expense.reverses_id);
    if (!prev) break;
    entry = prev;
  }
  return entry;
}

// ---- Tools --------------------------------------------------------------------

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

const LEDGER_PARAM = {
  type: "string",
  description:
    "Which ledger: its id, or the friend's email or name. Optional when you have only one ledger.",
};

const DATE_PARAM = {
  type: "string",
  description: "YYYY-MM-DD. Defaults to today (UTC).",
  pattern: "^\\d{4}-\\d{2}-\\d{2}$",
};

const TOOLS: Tool[] = [
  {
    name: "list_ledgers",
    title: "List ledgers",
    description:
      "List the signed-in person's ledgers: who each one is with and the current balance (from the signed-in person's side).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, ctx) {
      const ledgers = await listLedgers(ctx);
      if (!ledgers.length) return `Signed in as ${ctx.email}. No ledgers yet — start one with create_ledger.`;
      const lines = ledgers.map((l) => {
        const friend = friendLabel(l);
        const bal = viewerDelta(l.balance_cents, ctx.email, l);
        const last = l.last_entry_on ? `, last on ${l.last_entry_on}` : "";
        return `- ${friend} <${l.friend_email}> · ${balancePhrase(bal, friend)} · ${l.entry_count} entries${last} · id ${l.id}`;
      });
      return `Signed in as ${ctx.email}.\n${lines.join("\n")}`;
    },
  },
  {
    name: "get_ledger",
    title: "Show a ledger",
    description:
      "Show one ledger: the balance and its entries, newest first. Each entry shows its effect on the balance from the signed-in person's side, and its id (needed by void_entry, restore_entry and update_entry). Itemized receipt entries list their items.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        limit: { type: "integer", minimum: 1, maximum: 500, description: "How many entries to show (default 25)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const summary = await resolveLedger(ctx, args);
      const limit = optionalInt(args, "limit", 1) ?? 25;
      const detail = await ledgerDetail(ctx, summary.id);
      const friend = friendLabel(summary);
      const bal = viewerDelta(summary.balance_cents, ctx.email, summary);
      const shown = [...detail.entries].reverse().slice(0, limit);
      const head = `Ledger with ${friend} <${summary.friend_email}> (id ${summary.id}): ${balancePhrase(bal, friend)}.`;
      if (!shown.length) return `${head}\nNo entries yet.`;
      const more =
        detail.entries.length > shown.length
          ? `\n(${detail.entries.length - shown.length} older entries not shown; raise limit to see them.)`
          : "";
      return `${head}\n${shown.map((e) => describeEntry(detail, e, ctx.email, friend)).join("\n")}${more}`;
    },
  },
  {
    name: "add_expense",
    title: "Add an expense",
    description:
      "Record something one person paid for that both share. Say who paid and how much of the total the OTHER person (the one who didn't pay) is responsible for: split 'even' (half each), 'percent' (the other person's percent), or 'amount' (the other person's exact share in cents). For a receipt you've read, work out the other person's share from the items and pass it with split 'amount'. Confirm the details with the person first: the entry is visible to their friend.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        description: { type: "string", maxLength: 200, description: "What it was, e.g. the merchant: \"Trader Joe's\"." },
        total_cents: { type: "integer", minimum: 1, description: "The full amount paid, in cents ($42.50 is 4250)." },
        paid_by: { type: "string", enum: ["me", "friend"], description: "Who paid: the signed-in person (me) or their friend." },
        split: {
          type: "string",
          enum: ["even", "percent", "amount"],
          description: "How to split it. Defaults to even.",
        },
        percent: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "With split 'percent': the percent of the total the person who did NOT pay owes.",
        },
        amount_cents: {
          type: "integer",
          minimum: 0,
          description: "With split 'amount': how many cents of the total the person who did NOT pay owes.",
        },
        date: DATE_PARAM,
        note: { type: "string", maxLength: 500, description: "Optional note shown on the entry." },
      },
      required: ["description", "total_cents", "paid_by"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, ctx) {
      const summary = await resolveLedger(ctx, args);
      const merchant = requiredString(args, "description");
      const total = optionalInt(args, "total_cents", 1);
      if (total === undefined) throw new ToolError("total_cents is required");
      const paidBy = whoArg(args, "paid_by");
      if (!paidBy) throw new ToolError('paid_by is required: "me" or "friend"');
      const split = optionalString(args, "split") ?? "even";
      let otherShare: number;
      let method: "percent" | "manual";
      if (split === "even" || split === "percent") {
        let pct = 50;
        if (split === "percent") {
          const p = args.percent;
          if (typeof p !== "number" || !Number.isSafeInteger(p) || p < 0 || p > 100) {
            throw new ToolError("percent must be a whole number from 0 to 100");
          }
          pct = p;
        }
        otherShare = percentShare(total, pct);
        method = "percent";
      } else if (split === "amount") {
        const amount = optionalInt(args, "amount_cents", 0);
        if (amount === undefined) throw new ToolError("amount_cents is required with split 'amount'");
        if (amount > total) throw new ToolError("amount_cents can't be more than total_cents");
        otherShare = amount;
        method = "manual";
      } else {
        throw new ToolError("split must be 'even', 'percent' or 'amount'");
      }
      const date = optionalDate(args, "date") ?? todayUtc();
      const note = optionalString(args, "note");
      const payer = paidBy === "me" ? ctx.email : summary.friend_email;
      const { data } = await ctx.call<{ entry: ApiEntry }>("POST", `/api/ledgers/${summary.id}/expenses`, {
        id: crypto.randomUUID(),
        occurred_on: date,
        merchant,
        total_cents: total,
        payer,
        method,
        other_share_cents: otherShare,
        note: note ?? null,
      });
      const friend = friendLabel(summary);
      const effect = expenseEffect(otherShare, paidBy === "me");
      const effectText =
        effect.kind === "none"
          ? "It doesn't change the balance."
          : effect.kind === "friend_owes_viewer"
            ? `${friend} owes you ${moneyAbs(effect.cents)} for it.`
            : `You owe ${friend} ${moneyAbs(effect.cents)} for it.`;
      const after = (await listLedgers(ctx)).find((l) => l.id === summary.id);
      const now = after ? viewerDelta(after.balance_cents, ctx.email, after) : 0;
      return `Added "${merchant}", ${moneyAbs(total)} paid by ${paidBy === "me" ? "you" : friend} on ${date}. ${effectText} Balance now: ${balancePhrase(now, friend)}. Entry id ${data.entry.id}.`;
    },
  },
  {
    name: "settle_up",
    title: "Record a settle-up",
    description:
      "Record money changing hands to pay down the balance (cash, Venmo, a bank transfer). With no amount, settles the whole current balance, paid by whoever owes it.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        amount_cents: { type: "integer", minimum: 1, description: "How much was paid, in cents. Defaults to the full balance." },
        paid_by: {
          type: "string",
          enum: ["me", "friend"],
          description: "Who handed over the money. Defaults to whoever currently owes.",
        },
        date: DATE_PARAM,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, ctx) {
      const summary = await resolveLedger(ctx, args);
      const friend = friendLabel(summary);
      const bal = viewerDelta(summary.balance_cents, ctx.email, summary);
      let paidBy = whoArg(args, "paid_by");
      let amount = optionalInt(args, "amount_cents", 1);
      if (amount === undefined) {
        if (bal === 0) throw new ToolError(`You and ${friend} are already even; give an amount to record a payment anyway.`);
        const owes = bal > 0 ? "friend" : "me";
        if (paidBy && paidBy !== owes) {
          throw new ToolError(`${owes === "me" ? "You owe" : `${friend} owes`} the balance; give an amount for a payment the other way.`);
        }
        paidBy = owes;
        amount = Math.abs(bal);
      }
      paidBy ??= bal < 0 ? "me" : "friend";
      const from = paidBy === "me" ? ctx.email : summary.friend_email;
      const to = paidBy === "me" ? summary.friend_email : ctx.email;
      const date = optionalDate(args, "date") ?? todayUtc();
      const { data } = await ctx.call<{ entry: ApiEntry }>("POST", `/api/ledgers/${summary.id}/settlements`, {
        id: crypto.randomUUID(),
        occurred_on: date,
        from_email: from,
        to_email: to,
        amount_cents: amount,
      });
      const after = (await listLedgers(ctx)).find((l) => l.id === summary.id);
      const now = after ? viewerDelta(after.balance_cents, ctx.email, after) : bal;
      return `Recorded: ${paidBy === "me" ? `you paid ${friend}` : `${friend} paid you`} ${moneyAbs(amount)} on ${date}. Balance now: ${balancePhrase(now, friend)}. Entry id ${data.entry.id}.`;
    },
  },
  {
    name: "void_entry",
    title: "Void an expense",
    description:
      "Void an expense so it no longer counts toward the balance. The ledger is append-only, so this adds a reversing entry; restore_entry puts it back. Settle-ups can't be voided.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        entry_id: { type: "string", description: "The expense's id, from get_ledger." },
      },
      required: ["entry_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(args, ctx) {
      return await toggleVoid(args, ctx, "void");
    },
  },
  {
    name: "restore_entry",
    title: "Restore a voided expense",
    description: "Undo a void: the expense counts toward the balance again.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        entry_id: { type: "string", description: "The voided expense's id, from get_ledger." },
      },
      required: ["entry_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, ctx) {
      return await toggleVoid(args, ctx, "restore");
    },
  },
  {
    name: "update_entry",
    title: "Change who paid or the date",
    description:
      "Correct an expense in place: who paid it, or the date it happened. These are the only edits; for anything else, void it and add it again.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: LEDGER_PARAM,
        entry_id: { type: "string", description: "The expense's id, from get_ledger." },
        paid_by: { type: "string", enum: ["me", "friend"], description: "Who actually paid." },
        date: { ...DATE_PARAM, description: "The date it actually happened, YYYY-MM-DD." },
      },
      required: ["entry_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, ctx) {
      const summary = await resolveLedger(ctx, args);
      const entryId = requiredString(args, "entry_id");
      const paidBy = whoArg(args, "paid_by");
      const date = optionalDate(args, "date");
      if (!paidBy && !date) throw new ToolError("Give paid_by, date, or both.");
      const detail = await ledgerDetail(ctx, summary.id);
      const entry = detail.entries.find((e) => e.id === entryId);
      if (!entry) throw new ToolError(`No entry ${entryId} in this ledger. Use get_ledger to see entry ids.`);
      if (entry.settlement) throw new ToolError("Settle-ups can't be edited.");
      const base = `/api/ledgers/${summary.id}/expenses/${encodeURIComponent(entryId)}`;
      let latest = entry;
      if (paidBy) {
        const payer = paidBy === "me" ? ctx.email : summary.friend_email;
        latest = (await ctx.call<{ entry: ApiEntry }>("POST", `${base}/payer`, { payer })).data.entry;
      }
      if (date) {
        latest = (await ctx.call<{ entry: ApiEntry }>("POST", `${base}/date`, { occurred_on: date })).data.entry;
      }
      const friend = friendLabel(summary);
      const after = (await listLedgers(ctx)).find((l) => l.id === summary.id);
      const now = after ? viewerDelta(after.balance_cents, ctx.email, after) : 0;
      const x = latest.expense!;
      return `Updated "${x.merchant}": paid by ${x.payer === ctx.email ? "you" : friend} on ${latest.occurred_on}. Balance now: ${balancePhrase(now, friend)}.`;
    },
  },
  {
    name: "create_ledger",
    title: "Start a ledger",
    description:
      "Start a ledger with someone by email. If they've never used Tally, they're emailed an invitation. If a ledger with them already exists, that one is returned.",
    inputSchema: {
      type: "object",
      properties: {
        friend_email: { type: "string", description: "The other person's email address." },
      },
      required: ["friend_email"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args, ctx) {
      const friendEmail = requiredString(args, "friend_email").toLowerCase();
      if (!looksLikeEmail(friendEmail)) throw new ToolError("friend_email must be an email address");
      const { status, data } = await ctx.call<{ ledger: LedgerSummary }>("POST", "/api/ledgers", {
        id: crypto.randomUUID(),
        friend_email: friendEmail,
      });
      const l = data.ledger;
      return status === 201
        ? `Started a ledger with ${friendLabel(l)} (id ${l.id}). If they're new to Tally, they've been emailed an invite.`
        : `You already have a ledger with ${friendLabel(l)} (id ${l.id}): ${balancePhrase(viewerDelta(l.balance_cents, ctx.email, l), friendLabel(l))}.`;
    },
  },
];

async function toggleVoid(args: Record<string, unknown>, ctx: ToolContext, want: "void" | "restore"): Promise<string> {
  const summary = await resolveLedger(ctx, args);
  const entryId = requiredString(args, "entry_id");
  const detail = await ledgerDetail(ctx, summary.id);
  const original = originalExpense(detail, entryId);
  const chain = voidChain(detail.entries);
  const voided = isVoided(original.id, chain);
  const name = original.expense!.merchant;
  if (want === "void" && voided) return `"${name}" is already voided.`;
  if (want === "restore" && !voided) return `"${name}" isn't voided; nothing to restore.`;
  // Append-only: the new reversal targets the chain's tip (see shared/voids).
  const tip = chainTip(original.id, chain);
  await ctx.call("POST", `/api/ledgers/${summary.id}/expenses/${encodeURIComponent(tip)}/void`, {
    id: crypto.randomUUID(),
    occurred_on: todayUtc(),
  });
  const friend = friendLabel(summary);
  const after = (await listLedgers(ctx)).find((l) => l.id === summary.id);
  const now = after ? viewerDelta(after.balance_cents, ctx.email, after) : 0;
  return `${want === "void" ? "Voided" : "Restored"} "${name}" (${original.occurred_on}). Balance now: ${balancePhrase(now, friend)}.`;
}

// ---- Dispatch -------------------------------------------------------------------

async function handle(msg: RpcRequest, ctx: ToolContext): Promise<RpcResponse | null> {
  const id = msg.id;
  const isNotification = id === undefined;
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      const version =
        typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0]!;
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      };
    }
    case "ping":
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
            name,
            title,
            description,
            inputSchema,
            annotations: { title, ...annotations },
          })),
        },
      };
    case "tools/call": {
      const name = msg.params?.name;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(id, INVALID_PARAMS, `unknown tool: ${String(name)}`);
      const rawArgs = msg.params?.arguments ?? {};
      if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
        return rpcError(id, INVALID_PARAMS, "arguments must be an object");
      }
      try {
        const text = await tool.run(rawArgs as Record<string, unknown>, ctx);
        return { jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError: false } };
      } catch (err) {
        if (!(err instanceof ToolError)) {
          console.error(`mcp tool ${tool.name} failed`, err);
        }
        const text = err instanceof ToolError ? err.message : "Something went wrong on Tally's side. Try again.";
        return { jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError: true } };
      }
    }
    default:
      // Notifications (initialized, cancelled, …) need no answer.
      if (isNotification) return null;
      return rpcError(id, METHOD_NOT_FOUND, `method not found: ${msg.method}`);
  }
}

function isRpcRequest(value: unknown): value is RpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.jsonrpc === "2.0" && typeof v.method === "string";
}

export function registerMcp(app: Hono<AppContext>): void {
  app.use(
    "/mcp",
    cors({
      origin: "*",
      allowHeaders: ["Authorization", "Content-Type", "Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID"],
      allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
      exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id"],
      maxAge: 86400,
    }),
  );

  const unauthorized = (c: Context<AppContext>) =>
    c.json({ error: "unauthenticated" }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl(c.req.raw)}"`,
    });

  // Stateless server: no standalone SSE stream to open, no session to end.
  app.get("/mcp", async (c) => {
    const token = bearerToken(c.req.raw);
    if (!token || !(await emailForAccessToken(c.env.DB, token))) return unauthorized(c);
    return c.body(null, 405, { Allow: "POST" });
  });
  app.delete("/mcp", (c) => c.body(null, 405, { Allow: "POST" }));

  app.post("/mcp", async (c) => {
    const token = bearerToken(c.req.raw);
    const email = token ? await emailForAccessToken(c.env.DB, token) : null;
    if (!email) return unauthorized(c);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(rpcError(null, PARSE_ERROR, "body must be JSON"), 400);
    }
    const ctx = makeContext(app, c, email);
    const batch = Array.isArray(body);
    const messages = batch ? (body as unknown[]) : [body];
    if (messages.length === 0 || messages.length > 20) {
      return c.json(rpcError(null, INVALID_REQUEST, "expected 1 to 20 JSON-RPC messages"), 400);
    }
    const responses: RpcResponse[] = [];
    for (const m of messages) {
      if (!isRpcRequest(m)) {
        // A JSON-RPC response from the client (we never send requests) or
        // junk: responses need no answer, junk gets one.
        const v = m as Record<string, unknown> | null;
        if (v && typeof v === "object" && ("result" in v || "error" in v)) continue;
        responses.push(rpcError(null, INVALID_REQUEST, "not a JSON-RPC 2.0 request"));
        continue;
      }
      const res = await handle(m, ctx);
      if (res) responses.push(res);
    }
    if (responses.length === 0) return c.body(null, 202);
    return c.json(batch ? responses : responses[0]);
  });
}
