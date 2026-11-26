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
}

const CLIENT_TABS: { id: string; label: string; Logo: (p: { size?: number }) => React.ReactElement; snippet: (endpoint: string) => string }[] = [
  {
    id: "claude", label: "Claude",
    Logo: ({ size = 15 }) => <ClaudeIcon size={size} />,
    snippet: (e) => `# Claude Desktop — claude_desktop_config.json\n{\n  "mcpServers": {\n    "snowmoon-omni": {\n      "type": "http",\n      "url": "${e}",\n      "headers": { "Authorization": "Bearer sm_mcp_…" }\n    }\n  }\n}`,
  },
  {
    id: "chatgpt", label: "ChatGPT",
    Logo: ({ size = 15 }) => <OpenAiIcon size={size} />,
    snippet: (e) => `# ChatGPT → Settings → Apps & Connectors → Advanced\n# → Developer Mode → New App (or a Custom MCP connector)\nServer URL: ${e}\nAuthentication: Bearer token\nToken: sm_mcp_…`,
  },
  {
    id: "gemini", label: "Gemini",
    Logo: ({ size = 15 }) => <GeminiIcon size={size} />,
    snippet: (e) => `# gemini-cli or any MCP client\nmcp-remote ${e} \\\n  --header "Authorization: Bearer sm_mcp_…"`,
  },
  {
    id: "cursor", label: "Cursor",
    Logo: ({ size = 15 }) => <CursorIcon size={size} />,
    snippet: (e) => `# Cursor → Settings → MCP → New MCP Server (~/.cursor/mcp.json)\n{\n  "mcpServers": {\n    "snowmoon-omni": {\n      "url": "${e}",\n      "headers": { "Authorization": "Bearer sm_mcp_…" }\n    }\n  }\n}`,
  },
];

export function McpModal({ agentUrl, owner, signMessage, onClose }: Props) {
  const [endpoint, setEndpoint] = useState(`${agentUrl}/mcp`);
  const [keys, setKeys] = useState<McpKey[] | null>(null);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [perTx, setPerTx] = useState("5");
  const [daily, setDaily] = useState("20");
  const [tab, setTab] = useState("claude");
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

  const activeSnippet = CLIENT_TABS.find((t) => t.id === tab)!.snippet(endpoint);

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/40" ref={overlay} onMouseDown={(e) => { if (e.target === overlay.current) onClose(); }}>
      <section className="sheet mcp-sheet" role="dialog" aria-modal="true" aria-label="Connect AI via MCP">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Connect AI (MCP)</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={15} /></button>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-muted">Run pre-flight checked transfers, bridges and audits from your AI client — with spending caps and Reactive failover.</p>

        {/* Step 1 — Endpoint */}
        <div className="mcp-step">
          <div className="mcp-step-label"><span className="mcp-step-num">1</span> Copy Endpoint URL</div>
          <div className="flex items-center gap-2">
            <code className="mono flex-1 truncate rounded-xl border border-line bg-panel-2 px-3.5 py-2.5 text-xs">{endpoint}</code>
            <button className="mcp-copy-mini" onClick={() => copy("endpoint", endpoint)}>
              <Icon name={copied === "endpoint" ? "check" : "copy"} size={13} /> {copied === "endpoint" ? "Copied!" : "Copy"}
            </button>
          </div>
        </div>

        {/* Step 2 — Caps & key */}
        <div className="mcp-step">
          <div className="mcp-step-label"><span className="mcp-step-num">2</span> Set Safety Caps &amp; Generate Key</div>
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

        {/* Step 3 — AI client setup */}
        <div className="mcp-step">
          <div className="mcp-step-label"><span className="mcp-step-num">3</span> Connect in Your AI App</div>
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

        {error && <p className="mt-3 text-xs text-neg">{error}</p>}
      </section>
    </div>,
    document.body,
  );
}
