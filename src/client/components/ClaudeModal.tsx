// "Use with Claude": how to connect Tally to Claude (claude.ai or Claude
// Code) over MCP, what a connection can do, and the apps already connected
// with a Disconnect for each. Opened from the account area; a modal rather
// than a screen so it reads as a setting, not a place.

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Connection } from "../../shared/types";
import { ApiError, api } from "../api";
import { shortDate } from "../../shared/format";
import { isoDay } from "../util";
import { ARCHIVO, CARD, INK, MONO, MUTED_1, MUTED_2, MUTED_3, MUTED_4, PAPER, SERIF, type Colors } from "../theme";

const ERROR_INK = "#8a4a3f";

const LABEL: CSSProperties = {
  display: "block",
  font: `600 9.5px ${ARCHIVO}`,
  letterSpacing: ".14em",
  textTransform: "uppercase",
  color: MUTED_3,
  marginBottom: 8,
};

const BODY: CSSProperties = { font: `400 14px ${ARCHIVO}`, lineHeight: 1.5, color: MUTED_1 };

/** The connector glyph: two linked plugs. Generic on purpose — not anyone's logo. */
export function ConnectorGlyph({ size = 16, color = INK }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "block", flex: "none" }}>
      <path d="M9 7V3M15 7V3" stroke={color} strokeWidth="2" strokeLinecap="round" />
      <path d="M6 7h12v4a6 6 0 0 1-12 0V7Z" stroke={color} strokeWidth="2" strokeLinejoin="round" />
      <path d="M12 17v4" stroke={color} strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function CopyField({ value, accent, label }: { value: string; accent: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // No clipboard permission: select it so a long-press / ⌘C works.
      field.current?.select();
    }
  };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, background: CARD, border: "1px solid rgba(0,0,0,.1)", borderRadius: 12, padding: "9px 10px 9px 12px" }}>
      <input
        ref={field}
        readOnly
        value={value}
        aria-label={label}
        onFocus={(e) => e.currentTarget.select()}
        style={{ flex: 1, minWidth: 0, border: 0, background: "transparent", padding: 0, font: `500 12.5px ${MONO}`, color: INK, textOverflow: "ellipsis" }}
      />
      <button
        onClick={() => void copy()}
        style={{ flex: "none", border: 0, background: "transparent", padding: "2px 2px", font: `600 13px ${ARCHIVO}`, color: copied ? MUTED_3 : accent, cursor: "pointer" }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function ConnectionRow({ connection, onDisconnect }: { connection: Connection; onDisconnect: (id: string) => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const where = connection.host === "localhost" || connection.host === "127.0.0.1" ? "on a computer" : connection.host;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "11px 0", borderTop: "1px solid rgba(0,0,0,.08)" }}>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", font: `600 14px ${ARCHIVO}`, color: INK, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {connection.name || "Unnamed app"}
          {where && <span style={{ font: `400 12px ${MONO}`, color: MUTED_3 }}>{`  ${where}`}</span>}
        </span>
        <span style={{ display: "block", marginTop: 3, font: `400 11.5px ${MONO}`, color: MUTED_3 }}>
          {`Connected ${shortDate(isoDay(connection.connected_at))} · last used ${shortDate(isoDay(connection.last_used_at))}`}
        </span>
      </span>
      {confirming ? (
        <span style={{ flex: "none", display: "flex", gap: 12 }}>
          <button
            onClick={() => setConfirming(false)}
            disabled={busy}
            style={{ border: 0, background: "transparent", padding: 0, font: `500 12.5px ${ARCHIVO}`, color: MUTED_3, cursor: "pointer" }}
          >
            Keep
          </button>
          <button
            onClick={async () => {
              setBusy(true);
              await onDisconnect(connection.id);
              setBusy(false);
            }}
            disabled={busy}
            style={{ border: 0, background: "transparent", padding: 0, font: `600 12.5px ${ARCHIVO}`, color: ERROR_INK, cursor: busy ? "default" : "pointer" }}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </button>
        </span>
      ) : (
        <button
          onClick={() => setConfirming(true)}
          style={{ flex: "none", border: 0, background: "transparent", padding: 0, font: `500 12.5px ${ARCHIVO}`, color: MUTED_2, cursor: "pointer" }}
        >
          Disconnect
        </button>
      )}
    </div>
  );
}

export function ClaudeModal({ colors: C, onClose }: { colors: Colors; onClose: () => void }) {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = `${window.location.origin}/mcp`;
  const command = `claude mcp add --transport http tally ${url}`;

  useEffect(() => {
    api
      .connections()
      .then((r) => setConnections(r.connections))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't load your connections."));
  }, []);

  // Escape closes the modal and nothing else: caught on the way down so the
  // app's own Escape handling (back out of a screen) never sees it.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const disconnect = async (id: string) => {
    try {
      await api.disconnect(id);
      setConnections((list) => list?.filter((c) => c.id !== id) ?? null);
    } catch {
      setError("That didn't go through — check the connection and try again.");
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 20,
        background: "rgba(20,17,12,.42)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div onClick={onClose} style={{ position: "absolute", inset: 0 }} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="claude-modal-title"
        style={{
          position: "relative",
          width: "100%",
          maxWidth: 460,
          maxHeight: "calc(100dvh - 32px)",
          overflowY: "auto",
          background: PAPER,
          borderRadius: 22,
          padding: "22px 22px 20px",
          boxShadow: "0 18px 60px rgba(20,17,12,.28)",
          animation: "tapeIn .22s ease both",
          textAlign: "left",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ width: 34, height: 34, borderRadius: 11, background: CARD, border: "1px solid rgba(0,0,0,.1)", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <ConnectorGlyph size={18} />
          </span>
          <span style={{ flex: 1 }} />
          <button
            onClick={onClose}
            aria-label="Close"
            className="navlink"
            style={{ border: 0, background: "transparent", width: 34, height: 34, borderRadius: 10, font: `400 22px ${ARCHIVO}`, lineHeight: 1, color: MUTED_3, cursor: "pointer" }}
          >
            ×
          </button>
        </div>

        <div id="claude-modal-title" style={{ marginTop: 14, fontFamily: SERIF, fontSize: 34, lineHeight: 1.05, color: INK }}>
          Use Tally with Claude
        </div>
        <div style={{ ...BODY, marginTop: 8 }}>
          Ask Claude to add an expense or a settle-up, or what's owed. It reads your ledgers and adds entries as you.
        </div>

        <div style={{ marginTop: 20 }}>
          <span style={LABEL}>Connector URL</span>
          <CopyField value={url} accent={C.me} label="Connector URL" />
        </div>

        <div style={{ marginTop: 18 }}>
          <span style={LABEL}>In claude.ai</span>
          <div style={BODY}>
            Settings → Connectors → <strong style={{ fontWeight: 600, color: INK }}>Add custom connector</strong>. Paste the URL above,
            then Connect and sign in to Tally.
          </div>
        </div>

        <div style={{ marginTop: 18 }}>
          <span style={LABEL}>In Claude Code</span>
          <CopyField value={command} accent={C.me} label="Claude Code command" />
          <div style={{ ...BODY, marginTop: 8 }}>
            Then run <code style={{ font: `500 12.5px ${MONO}`, color: INK }}>/mcp</code>, choose tally, and sign in.
          </div>
        </div>

        <div style={{ marginTop: 18, borderLeft: `3px solid ${C.me}`, paddingLeft: 13, font: `400 13px ${ARCHIVO}`, lineHeight: 1.5, color: MUTED_1 }}>
          Claude can see your ledgers and add expenses and settle-ups. It can't change, void or delete entries, or start
          ledgers — those stay here.
        </div>

        <div style={{ marginTop: 22 }}>
          <span style={LABEL}>Connected</span>
          {error && <div style={{ font: `400 13px ${ARCHIVO}`, color: ERROR_INK, marginBottom: 6 }}>{error}</div>}
          {connections === null ? (
            !error && <div style={{ font: `400 13px ${ARCHIVO}`, color: MUTED_4 }}>Loading…</div>
          ) : connections.length === 0 ? (
            <div style={{ font: `400 13px ${ARCHIVO}`, color: MUTED_3 }}>Nothing connected yet.</div>
          ) : (
            <div style={{ borderBottom: "1px solid rgba(0,0,0,.08)" }}>
              {connections.map((c) => (
                <ConnectionRow key={c.id} connection={c} onDisconnect={disconnect} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
