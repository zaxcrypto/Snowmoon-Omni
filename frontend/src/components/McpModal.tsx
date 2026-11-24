"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Address } from "viem";
import { ensureSession } from "@/lib/session";
import { Icon } from "./Icons";

interface McpKey { id: string; label: string; perTxUsdc: string; dailyUsdc: string; createdAt: string; lastUsedAt?: string }
interface Props {
  agentUrl: string;
  owner: Address;
  signMessage: (args: { message: string }) => Promise<`0x${string}`>;
  onClose: () => void;
}

const CLIENT_TABS: { id: string; label: string; snippet: (endpoint: string) => string }[] = [
  {
    id: "claude", label: "Claude",
    snippet: (e) => `# Claude Desktop — claude_desktop_config.json\n{\n  "mcpServers": {\n    "snowmoon-omni": {\n      "type": "http",\n      "url": "${e}",\n      "headers": { "Authorization": "Bearer sm_mcp_…" }\n    }\n  }\n}`,
  },
  {
    id: "chatgpt", label: "ChatGPT",
    snippet: (e) => `# ChatGPT → Settings → Apps & Connectors → Advanced → Developer Mode → New App\n# (or a Custom MCP connector)\nServer URL: ${e}\nAuthentication: Bearer token\nToken: sm_mcp_…`,
  },
  {
    id: "gemini", label: "Gemini / MCP CLI",
    snippet: (e) => `# gemini-cli or any MCP client\nmcp-remote ${e} \\\n  --header "Authorization: Bearer sm_mcp_…"`,
  },
  {
    id: "cursor", label: "Cursor",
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

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/40" ref={overlay} onMouseDown={(e) => { if (e.target === overlay.current) onClose(); }}>
      <section className="sheet mcp-sheet p-6" role="dialog" aria-modal="true" aria-label="Connect AI via MCP">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Connect AI (MCP)</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={15} /></button>
        </div>
        <p className="mt-2 text-sm text-muted">ChatGPT, Claude, Gemini or Cursor can run pre-flight checked transfers, bridges and audits — scoped to your Circle Agent Wallet with a personal key and USDC caps. If a client stops mid-task, the Reactive watchdog fails over to the Backup Agent.</p>

        <div className="mt-4">
          <div className="text-xs font-medium text-ink">MCP Endpoint</div>
          <div className="mt-1.5 flex items-center gap-2">
            <code className="mono flex-1 truncate rounded-lg border border-line bg-panel-2 px-3 py-2 text-xs">{endpoint}</code>
            <button className="btn btn-sm" onClick={() => copy("endpoint", endpoint)}>{copied === "endpoint" ? "Copied" : "Copy"}</button>
          </div>
        </div>

        {newToken && (
          <div className="mt-4 rounded-lg border border-accent/40 bg-accent/10 p-3">
            <div className="text-xs font-medium text-ink">Your MCP key — shown once, save it now</div>
            <div className="mt-1.5 flex items-center gap-2">
              <code className="mono flex-1 truncate rounded-lg border border-line bg-panel px-3 py-2 text-xs">{newToken}</code>
              <button className="btn btn-sm" onClick={() => copy("token", newToken)}>{copied === "token" ? "Copied" : "Copy"}</button>
            </div>
          </div>
        )}

        <div className="mt-4 flex items-end gap-2">
          <label className="text-xs text-muted">Per-tx cap (USDC)<input className="field num mt-1 !w-20 !rounded-lg !px-2 !py-1.5 !text-xs" value={perTx} inputMode="decimal" onChange={(e) => setPerTx(e.target.value.trim())} /></label>
          <label className="text-xs text-muted">Daily cap (USDC)<input className="field num mt-1 !w-20 !rounded-lg !px-2 !py-1.5 !text-xs" value={daily} inputMode="decimal" onChange={(e) => setDaily(e.target.value.trim())} /></label>
          <button className="btn btn-sm btn-snow" disabled={busy} onClick={() => void generate()}>{busy ? "Working…" : keys && keys.length ? "Generate new key" : "Generate key"}</button>
        </div>

        {keys && keys.length > 0 && (
          <div className="mt-4">
            <div className="text-xs font-medium text-ink">Your keys</div>
            {keys.map((k) => (
              <div key={k.id} className="mt-2 flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-xs">
                <code className="mono text-muted">sm_mcp_…{k.id}</code>
                {k.label && <span className="text-muted">{k.label}</span>}
                <span className="flex-1 text-muted">{k.perTxUsdc}/tx · {k.dailyUsdc}/day</span>
                <button className="ghost-btn !text-neg" disabled={busy} onClick={() => void revoke(k.id)}>Revoke</button>
              </div>
            ))}
          </div>
        )}

        <div className="mt-4">
          <div className="text-xs font-medium text-ink">Setup</div>
          <div className="mt-2 flex gap-1">
            {CLIENT_TABS.map((t) => (
              <button key={t.id} className={`pill ${tab === t.id ? "pill-on" : ""}`} onClick={() => setTab(t.id)}>{t.label}</button>
            ))}
          </div>
          <pre className="mono mt-2 overflow-auto rounded-lg border border-line bg-panel-2 p-3 text-[11px] leading-relaxed text-muted">{CLIENT_TABS.find((t) => t.id === tab)!.snippet(endpoint)}</pre>
        </div>

        {error && <p className="mt-3 text-xs text-neg">{error}</p>}
      </section>
    </div>,
    document.body,
  );
}
