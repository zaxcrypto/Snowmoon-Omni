"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Address } from "viem";
import { ensureSession } from "@/lib/session";
import { Icon } from "./Icons";
import { ClaudeIcon, OpenAiIcon, GeminiIcon, CursorIcon } from "./BrandIcons";

interface McpKey { id: string; label: string; perTxUsdc: string; dailyUsdc: string; createdAt: string; lastUsedAt?: string }
interface Props {
  agentUrl: string;
  owner: Address;
  signMessage: (args: { message: string }) => Promise<`0x${string}`>;
  onClose: () => void;
  initialTab?: string;
}

const CLIENT_TABS: { id: string; label: string; Logo: (p: { size?: number }) => React.ReactElement; snippet: (endpoint: string, token: string | null) => string }[] = [
  {
    id: "gemini", label: "Gemini",
    Logo: ({ size = 15 }) => <GeminiIcon size={size} />,
    snippet: (e, t) => {
      const url = t ? `${e}?key=${t}` : "<copy the full link from Step 2 above>";
      return `# Gemini (web) — gemini.google.com — verified working
# 1. Open gemini.google.com -> Settings -> Connectors
# 2. Click "+ Connect" on a custom / MCP connector
# 3. Paste your full link (key already inside):

${url}

# 4. Leave Client ID and Client Secret EMPTY -> Connect
# 5. Approve the consent screen -> "Always allow"
# 6. Ask in English, e.g. "check my snowmoon wallet balances"`;
    },
  },
  {
    id: "claude", label: "Claude",
    Logo: ({ size = 15 }) => <ClaudeIcon size={size} />,
    snippet: (e, t) => {
      const url = t ? `${e}?key=${t}` : "<copy the full link from Step 2 above>";
      return `# claude.ai (web) — easiest
# Settings -> Connectors -> Add custom connector -> paste your full link:

${url}

# Claude Desktop — claude_desktop_config.json
{
  "mcpServers": {
    "snowmoon-omni": {
      "type": "http",
      "url": "${e}",
      "headers": { "Authorization": "Bearer ${t ?? "<your-key>"}" }
    }
  }
}`;
    },
  },
  {
    id: "chatgpt", label: "ChatGPT",
    Logo: ({ size = 15 }) => <OpenAiIcon size={size} />,
    snippet: (e, t) => {
      const url = t ? `${e}?key=${t}` : "<copy the full link from Step 2 above>";
      return `# ChatGPT — chat.openai.com
# 1. Settings -> Apps & Connectors -> Advanced -> enable Developer Mode
# 2. Create app / custom MCP connector -> Server URL: paste your FULL link:

${url}

# 3. Authentication: select "No authentication" — safe here because
#    your secret key is already inside the URL itself.
# 4. Tick "I understand and want to continue" -> Create.
# NEVER paste the bare /mcp URL — without ?key= it will always be denied.`;
    },
  },
  {
    id: "cursor", label: "Cursor",
    Logo: ({ size = 15 }) => <CursorIcon size={size} />,
    snippet: (e, t) => `# Cursor -> Settings -> MCP -> New MCP Server (~/.cursor/mcp.json)
# Cursor uses the bare endpoint + Bearer header (no ?key= needed):
{
  "mcpServers": {
    "snowmoon-omni": {
      "url": "${e}",
      "headers": { "Authorization": "Bearer ${t ?? "<your-key>"}" }
    }
  }
}`,
  },
];

export function McpModal({ agentUrl, owner, signMessage, onClose, initialTab }: Props) {
  const [endpoint, setEndpoint] = useState(`${agentUrl}/mcp`);
  const [keys, setKeys] = useState<McpKey[] | null>(null);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [perTx, setPerTx] = useState("5");
  const [daily, setDaily] = useState("20");
  const [tab, setTab] = useState(initialTab ?? "gemini");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const overlay = useRef<HTMLDivElement>(null);

  const authHeaders = useCallback(async () => ({ authorization: `Bearer ${await ensureSession(agentUrl, owner, signMessage)}`, "content-type": "application/json" }), [agentUrl, owner, signMessage]);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${agentUrl}/mcp/keys`, { headers: await authHeaders() });
      const b = (await r.json()) as { endpoint?: string; keys?: McpKey[]; error?: string };
      if (!r.ok) { setError(b.error ?? "Could not load keys"); return; }
      if (b.endpoint) setEndpoint(b.endpoint);
      setKeys(b.keys ?? []);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [agentUrl, authHeaders]);

  useEffect(() => { void load(); }, [load]);

  const generate = async () => {
    setBusy(true); setError("");
    try {
      const r = await fetch(`${agentUrl}/mcp/keys`, { method: "POST", headers: await authHeaders(), body: JSON.stringify({ perTxUsdc: perTx, dailyUsdc: daily }) });
      const b = (await r.json()) as { token?: string; error?: string };
      if (!r.ok || !b.token) { setError(b.error ?? "Could not create key"); return; }
      setNewToken(b.token);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const revoke = async (id: string) => {
    setBusy(true); setError("");
    try {
      const r = await fetch(`${agentUrl}/mcp/keys/revoke`, { method: "POST", headers: await authHeaders(), body: JSON.stringify({ id }) });
      const b = (await r.json()) as { error?: string };
      if (!r.ok) { setError(b.error ?? "Revoke failed"); return; }
      await load();
    } finally { setBusy(false); }
  };

  const copy = (label: string, value: string) => { void navigator.clipboard.writeText(value); setCopied(label); setTimeout(() => setCopied(""), 1500); };

  const activeSnippet = CLIENT_TABS.find((t) => t.id === tab)!.snippet(endpoint, newToken);
  const hasKey = Boolean(newToken) || (keys?.length ?? 0) > 0;

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/40" ref={overlay} onMouseDown={(e) => { if (e.target === overlay.current) onClose(); }}>
      <section className="sheet mcp-sheet" role="dialog" aria-modal="true" aria-label="Connect AI via MCP">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Connect AI (MCP)</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={15} /></button>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-muted">Run pre-flight checked transfers, bridges and audits from your AI client — with spending caps and Reactive failover.</p>

        {/* Step 1 — Caps & key */}
        <div className="mcp-step">
          <div className="mcp-step-label"><span className="mcp-step-num">1</span> Set Safety Caps &amp; Generate Key</div>
          <div className="mcp-caps-grid">
            <label className="mcp-cap-field">
              <span>Per-tx cap (USDC)</span>
              <input className="field num" value={perTx} inputMode="decimal" onChange={(e) => setPerTx(e.target.value.trim())} />
            </label>
            <label className="mcp-cap-field">
              <span>Daily cap (USDC)</span>
              <input className="field num" value={daily} inputMode="decimal" onChange={(e) => setDaily(e.target.value.trim())} />
            </label>
          </div>
          <button className="mcp-generate-btn" disabled={busy} onClick={() => void generate()}>
            {busy ? "Working…" : keys && keys.length ? "Generate New Key" : "Generate Key"}
          </button>

          {newToken && (
            <div className="mcp-token-banner">
              <div className="text-xs font-medium text-ink">Your MCP key — shown once, save it now</div>
              <div className="mt-2 flex items-center gap-2">
                <code className="mono flex-1 truncate rounded-lg border border-line bg-panel px-3 py-2 text-xs">{newToken}</code>
                <button className="mcp-copy-mini" onClick={() => copy("token", newToken)}>
                  <Icon name={copied === "token" ? "check" : "copy"} size={13} /> {copied === "token" ? "Copied!" : "Copy"}
                </button>
              </div>
            </div>
          )}

          {keys && keys.length > 0 && (
            <div className="mt-3">
              {keys.map((k) => (
                <div key={k.id} className="mt-2 flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-xs">
                  <code className="mono text-muted">sm_mcp_…{k.id}</code>
                  {k.label && <span className="text-muted">{k.label}</span>}
                  <span className="flex-1 text-muted">{k.perTxUsdc}/tx · {k.dailyUsdc}/day</span>
                  <button className="ghost-btn !text-neg" disabled={busy} onClick={() => void revoke(k.id)}>Revoke</button>
                </div>
              ))}
            </div>
          )}
        </div>

        {hasKey ? (
          <>
        {/* Step 2 — ready-to-paste full URL with the real key embedded */}
          <div className="mcp-step">
            <div className="mcp-step-label"><span className="mcp-step-num">2</span> Connect in Your AI App — copy your personal link</div>
            {newToken ? (
              <>
                <div className="flex items-center gap-2">
                  <code className="mono flex-1 truncate rounded-xl border border-line bg-panel-2 px-3.5 py-2.5 text-xs">{`${endpoint}?key=${newToken}`}</code>
                  <button className="mcp-copy-mini" onClick={() => copy("endpoint", `${endpoint}?key=${newToken}`)}>
                    <Icon name={copied === "endpoint" ? "check" : "copy"} size={13} /> {copied === "endpoint" ? "Copied!" : "Copy"}
                  </button>
                </div>
                <p className="mt-2 text-[11.5px] leading-relaxed text-muted">This is your <b>full personal link</b> — the key is already inside it. Paste this exact link in Gemini, Claude or ChatGPT. The bare endpoint without <code className="mono">?key=</code> will always be denied.</p>
              </>
            ) : (
              <div className="rounded-xl border border-dashed border-line px-3.5 py-3 text-xs text-muted">
                Generate your key in Step 1 first — your ready-to-paste link (with the key inside) will appear here.
                {keys && keys.length > 0 && <> You already have an active key — use the one you saved, or generate a fresh one above.</>}
              </div>
            )}
          </div>

        {/* Step 3 — AI client setup */}
        <div className="mcp-step">
          <div className="mcp-step-label">Choose your AI — exact steps update with your key</div>
          <div className="mcp-client-tabs">
            {CLIENT_TABS.map((t) => (
              <button key={t.id} className={`mcp-client-tab ${tab === t.id ? "on" : ""}`} onClick={() => setTab(t.id)}>
                <t.Logo size={15} /> <span>{t.label}</span>
              </button>
            ))}
          </div>
          <div className="mcp-code-wrap">
            <button className="mcp-code-copy" onClick={() => copy("snippet", activeSnippet)}>
              <Icon name={copied === "snippet" ? "check" : "copy"} size={12} /> {copied === "snippet" ? "Copied!" : "Copy"}
            </button>
            <pre className="mono mcp-code">{activeSnippet}</pre>
          </div>
        </div>

          </>
        ) : (
          <div className="mcp-step">
            <div className="mcp-step-label"><span className="mcp-step-num">2</span> Connect in Your AI App</div>
            <p className="text-sm leading-relaxed text-muted">Generate your key above first — the exact Gemini, Claude, ChatGPT and Cursor connection steps (with your key already inside the link) will appear here. This keeps everything copy-paste simple, no confusion.</p>
          </div>
        )}

        {error && <p className="mt-3 text-xs text-neg">{error}</p>}
      </section>
    </div>,
    document.body,
  );
}
