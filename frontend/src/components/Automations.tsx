"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { useNetwork } from "@/lib/network-provider";
import { useSignMessage } from "@/lib/walletChain";
import { ensureSession, useSessionToken } from "@/lib/session";

interface Rule {
  id: string;
  ownerWallet: string;
  triggerType: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount: string;
  actionType: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode: "EXCESS_ABOVE_THRESHOLD" | "FIXED_AMOUNT" | "FULL_BALANCE";
  fixedAmount?: string;
  recipientInput: string;
  resolvedRecipient: string;
  ensName?: string;
  mode: "ONE_TIME" | "RECURRING";
  cooldownSeconds: number;
  maxSingleTxCap: string;
  status: "ACTIVE" | "PAUSED" | "TRIGGERED" | "COMPLETED";
  executionCount: number;
  lastTaskId?: string;
  liveBalance?: string;
  progressPct?: number;
  createdAt: string;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function StatusPill({ status }: { status: Rule["status"] }) {
  const cls = status === "ACTIVE" ? "pill-active" : status === "PAUSED" ? "pill-paused" : status === "TRIGGERED" ? "pill-triggered" : "pill-completed";
  return <span className={`rule-pill ${cls}`}>{status}</span>;
}

export function Automations() {
  const { profile } = useNetwork();
  const agentUrl = profile.agentUrl;
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const token = useSessionToken(agentUrl, address);
  const sign = useCallback((args: { message: string }) => signMessageAsync(args), [signMessageAsync]);

  const [rules, setRules] = useState<Rule[]>([]);
  const [minThreshold, setMinThreshold] = useState("0.5");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // builder state
  const [threshold, setThreshold] = useState("");
  const [amountMode, setAmountMode] = useState<Rule["amountMode"]>("FIXED_AMOUNT");
  const [fixedAmount, setFixedAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [mode, setMode] = useState<Rule["mode"]>("ONE_TIME");
  const [cap, setCap] = useState("1");
  const [cooldown, setCooldown] = useState("3600");
  const [actionType, setActionType] = useState<Rule["actionType"]>("BRIDGE_AND_SEND");
  const [resolved, setResolved] = useState<{ address: string; ensName: string | null } | null | "checking" | "invalid">(null);
  const [busy, setBusy] = useState(false);
  const resolveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── alerts (read-only notifications) ──
  const [alerts, setAlerts] = useState<{ telegramChatId?: string; telegramEnabled: boolean; emailAddress?: string; emailEnabled: boolean } | null>(null);
  const [alertsCfg, setAlertsCfg] = useState<{ telegramConfigured: boolean; emailConfigured: boolean }>({ telegramConfigured: false, emailConfigured: false });
  const [tgChatId, setTgChatId] = useState("");
  const [tgOn, setTgOn] = useState(false);
  const [emailAddr, setEmailAddr] = useState("");
  const [emailOn, setEmailOn] = useState(false);
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  const [alertErr, setAlertErr] = useState<string | null>(null);
  const [linkCode, setLinkCode] = useState<{ code: string; deepLink: string } | null>(null);
  const [alertBusy, setAlertBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<"active" | "completed" | "all">("active");
  const [manualTg, setManualTg] = useState(false);
  const [tgPending, setTgPending] = useState(false);

  const loadAlerts = useCallback(async () => {
    if (!token) return;
    try {
      const r = await fetch(`${agentUrl}/automations/alerts`, { headers: { authorization: `Bearer ${token}` } });
      const body = await r.json();
      if (r.ok && body.settings) {
        setAlerts(body.settings);
        setAlertsCfg({ telegramConfigured: body.telegramConfigured, emailConfigured: body.emailConfigured });
        setTgChatId(body.settings.telegramChatId ?? "");
        setTgOn(Boolean(body.settings.telegramEnabled));
        setEmailAddr(body.settings.emailAddress ?? "");
        setEmailOn(Boolean(body.settings.emailEnabled));
      }
    } catch { /* transient */ }
  }, [agentUrl, token]);

  useEffect(() => { void loadAlerts(); }, [loadAlerts]);

  // Settings → "Telegram & Email Alerts" lands here: scroll + flash the alerts card.
  const alertsCardRef = useRef<HTMLDivElement>(null);
  const [alertsFlash, setAlertsFlash] = useState(false);
  useEffect(() => {
    const focus = () => {
      alertsCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      setAlertsFlash(true);
      setTimeout(() => setAlertsFlash(false), 2600);
    };
    let pending = false;
    try {
      pending = window.sessionStorage.getItem("snowmoon:pending-alerts-focus") === "1";
      if (pending) window.sessionStorage.removeItem("snowmoon:pending-alerts-focus");
    } catch { /* private mode */ }
    if (pending) setTimeout(focus, 250);
    const onEvent = () => setTimeout(focus, 250);
    window.addEventListener("snowmoon:open-alerts", onEvent);
    return () => window.removeEventListener("snowmoon:open-alerts", onEvent);
  }, []);

  // poll for telegram deep-link completion
  useEffect(() => {
    if (!tgPending) return;
    const t = setInterval(() => void loadAlerts(), 4000);
    const stop = setTimeout(() => setTgPending(false), 180000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [tgPending, loadAlerts]);
  useEffect(() => { if (alerts?.telegramChatId) setTgPending(false); }, [alerts]);

  const refresh = useCallback(async () => {
    if (!address || !token) return;
    setLoading(true);
    try {
      const r = await fetch(`${agentUrl}/automations`, { headers: { authorization: `Bearer ${token}` } });
      const body = await r.json();
      if (r.ok) {
        setRules(body.rules ?? []);
        if (body.minThreshold) setMinThreshold(body.minThreshold);
      }
    } catch { /* transient */ } finally { setLoading(false); }
  }, [agentUrl, address, token]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 12_000);
    return () => clearInterval(t);
  }, [refresh]);

  // live ENS / address resolution preview
  useEffect(() => {
    if (resolveTimer.current) clearTimeout(resolveTimer.current);
    const input = recipient.trim();
    if (!input) { setResolved(null); return; }
    if (/^0x[0-9a-fA-F]{40}$/.test(input)) { setResolved({ address: input, ensName: null }); return; }
    setResolved("checking");
    resolveTimer.current = setTimeout(async () => {
      try {
        const r = await fetch(`${agentUrl}/automations/resolve?input=${encodeURIComponent(input)}`);
        const body = await r.json();
        setResolved(body.resolved ? { address: body.resolved.address, ensName: body.resolved.ensName } : "invalid");
      } catch { setResolved("invalid"); }
    }, 500);
  }, [recipient, agentUrl]);

  const authedPost = async (path: string, payload: unknown) => {
    if (!address) throw new Error("Connect your wallet first.");
    const bearer = await ensureSession(agentUrl, address, sign);
    const send = () => fetch(`${agentUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
    });
    return send();
  };

  const createRule = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const r = await authedPost("/automations", {
        triggerType: "BALANCE_ABOVE",
        thresholdAmount: threshold.trim(),
        actionType,
        amountMode,
        fixedAmount: amountMode === "FIXED_AMOUNT" ? fixedAmount.trim() : undefined,
        recipientInput: recipient.trim(),
        mode,
        cooldownSeconds: Number(cooldown) || 3600,
        maxSingleTxCap: cap.trim() || "1",
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `failed (${r.status})`);
      setNotice(`Rule ${body.rule.id} armed — it now runs autonomously. Send USDC to your SnowMoon wallet on Base Sepolia and the Reactive Network fires it.`);
      setThreshold(""); setFixedAmount(""); setRecipient("");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  const toggle = async (rule: Rule) => {
    setError(null);
    try {
      const r = await authedPost(`/automations/${rule.id}/toggle`, { paused: rule.status === "ACTIVE" });
      if (!r.ok) throw new Error((await r.json()).error || "failed");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const remove = async (rule: Rule) => {
    setError(null);
    try {
      const r = await authedPost(`/automations/${rule.id}/delete`, {});
      if (!r.ok) throw new Error((await r.json()).error || "failed");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const saveAlerts = async (patch: Record<string, unknown>) => {
    setAlertErr(null); setAlertMsg(null); setAlertBusy("save");
    try {
      const r = await authedPost("/automations/alerts", patch);
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `failed (${r.status})`);
      setAlerts(body.settings);
      setAlertMsg("Alert preferences saved.");
      await loadAlerts();
    } catch (e) { setAlertErr(e instanceof Error ? e.message : String(e)); } finally { setAlertBusy(null); }
  };

  const genLinkCode = async () => {
    setAlertErr(null); setAlertMsg(null); setAlertBusy("link");
    try {
      const r = await authedPost("/automations/alerts/telegram-link-code", {});
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `failed (${r.status})`);
      setLinkCode(body);
      setTgPending(true);
      window.open(body.deepLink, "_blank", "noopener,noreferrer");
    } catch (e) { setAlertErr(e instanceof Error ? e.message : String(e)); } finally { setAlertBusy(null); }
  };

  const testAlert = async (kind: "telegram" | "email") => {
    setAlertErr(null); setAlertMsg(null); setAlertBusy(kind);
    try {
      const r = await authedPost(`/automations/alerts/test-${kind}`, {});
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `failed (${r.status})`);
      setAlertMsg(kind === "telegram" ? "Test Telegram alert sent — check your chat." : "Test email sent — check your inbox.");
    } catch (e) { setAlertErr(e instanceof Error ? e.message : String(e)); } finally { setAlertBusy(null); }
  };

  const recipientOk = resolved !== null && resolved !== "checking" && resolved !== "invalid";
  const formReady = recipientOk && Number(threshold) >= Number(minThreshold) && (amountMode !== "FIXED_AMOUNT" || Number(fixedAmount) > 0);

  if (!address) {
    return <div className="auto-empty">Connect your wallet to create automation rules.</div>;
  }

  return (
    <div className="auto-wrap">
      <div className="auto-card">
        <div className="auto-card-title">Quick Rule Builder</div>
        <div className="auto-formula">
          When <span className="chain-pill chain-pill-base">Base</span> USDC reaches
          <input className="auto-in auto-in-num" placeholder={minThreshold} value={threshold} onChange={(e) => setThreshold(e.target.value)} inputMode="decimal" />
          → {actionType === "BRIDGE_AND_SEND" ? "bridge" : "send"}
          <select className="auto-in auto-sel" value={amountMode} onChange={(e) => setAmountMode(e.target.value as Rule["amountMode"])}>
            <option value="FIXED_AMOUNT">fixed amount</option>
            <option value="EXCESS_ABOVE_THRESHOLD">excess above threshold</option>
            <option value="FULL_BALANCE">full balance</option>
          </select>
          {amountMode === "FIXED_AMOUNT" && (
            <input className="auto-in auto-in-num" placeholder="0.15" value={fixedAmount} onChange={(e) => setFixedAmount(e.target.value)} inputMode="decimal" />
          )}
          {actionType === "BRIDGE_AND_SEND" ? <>to <span className="chain-pill chain-pill-uni">Unichain</span></> : <>on <span className="chain-pill chain-pill-base">Base</span></>} → send to
          <input className="auto-in auto-in-addr" placeholder="0x… or name.eth" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
        </div>

        {recipient.trim() && (
          <div className="auto-resolve">
            {resolved === "checking" && <span className="text-muted">resolving…</span>}
            {resolved === "invalid" && <span className="auto-err-text">does not resolve — enter a valid 0x address or a real ENS name</span>}
            {recipientOk && typeof resolved === "object" && (
              <span className="auto-ok-text">{resolved.ensName ? `${resolved.ensName} → ` : ""}<span className="font-mono">{short(resolved.address)}</span> ✓ resolved on-chain</span>
            )}
          </div>
        )}

        <div className="auto-opts">
          <label className="auto-opt">
            <span className="auto-opt-label">action</span>
            <select className="auto-in auto-sel" value={actionType} onChange={(e) => setActionType(e.target.value as Rule["actionType"])}>
              <option value="BRIDGE_AND_SEND">bridge to Unichain</option>
              <option value="DIRECT_TRANSFER">direct transfer on Base</option>
            </select>
          </label>
          <label className="auto-opt">
            <span className="auto-opt-label">frequency</span>
            <select className="auto-in auto-sel" value={mode} onChange={(e) => setMode(e.target.value as Rule["mode"])}>
              <option value="ONE_TIME">one-time</option>
              <option value="RECURRING">recurring</option>
            </select>
          </label>
          <label className="auto-opt">
            <span className="auto-opt-label">safety cap / tx</span>
            <input className="auto-in auto-in-sm" value={cap} onChange={(e) => setCap(e.target.value)} inputMode="decimal" />
          </label>
          {mode === "RECURRING" && (
            <label className="auto-opt">
              <span className="auto-opt-label">cooldown (sec)</span>
              <input className="auto-in auto-in-sm" value={cooldown} onChange={(e) => setCooldown(e.target.value)} inputMode="numeric" />
            </label>
          )}
          <button className="auto-create" disabled={!formReady || busy} onClick={() => void createRule()}>
            {busy ? "Creating…" : "Create Rule"}
          </button>
        </div>
        {Number(threshold) > 0 && Number(threshold) < Number(minThreshold) && (
          <div className="auto-err-text">minimum threshold is {minThreshold} USDC</div>
        )}
        {error && <div className="auto-err-text">{error}</div>}
        {notice && <div className="auto-ok-text">{notice}</div>}
      </div>

      <div className="auto-card">
        <div className="auto-rules-head">
          <div className="auto-card-title">Rules</div>
          <div className="auto-tabs" role="tablist">
            {([
              { id: "active" as const, label: `Active (${rules.filter((r) => r.status !== "COMPLETED").length})` },
              { id: "completed" as const, label: `Completed (${rules.filter((r) => r.status === "COMPLETED").length})` },
              { id: "all" as const, label: "All" },
            ]).map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} className={`auto-tab ${tab === t.id ? "on" : ""}`} onClick={() => setTab(t.id)}>{t.label}</button>
            ))}
          </div>
        </div>
        {!rules.length && <div className="auto-empty">No rules yet, arm one above and it runs autonomously: the Reactive Network watcher on Lasna detects deposits on-chain and fires the full pipeline with zero clicks.</div>}
        <div className="auto-rules">
          {rules
            .filter((r) => (tab === "all" ? true : tab === "completed" ? r.status === "COMPLETED" : r.status !== "COMPLETED"))
            .map((rule) => {
              const pct = Math.min(100, rule.progressPct ?? 0);
              const amountText = rule.amountMode === "FIXED_AMOUNT" ? `${rule.fixedAmount} USDC` : rule.amountMode === "FULL_BALANCE" ? "full balance" : "excess";
              const live = rule.status === "ACTIVE" || rule.status === "PAUSED";
              return (
                <div key={rule.id} className="auto-rule">
                  <div className="auto-rule-top">
                    <StatusPill status={rule.status} />
                    <span className="auto-rule-summary">
                      When Base USDC ≥ <b>{rule.thresholdAmount}</b> → {rule.actionType === "BRIDGE_AND_SEND" ? <>bridge <b>{amountText}</b> to Unichain</> : <>send <b>{amountText}</b> on Base</>} → {rule.ensName ? `${rule.ensName} ` : ""}<span className="font-mono text-muted">{short(rule.resolvedRecipient)}</span>
                    </span>
                    <span className="auto-rule-spacer" />
                    {rule.status !== "COMPLETED" && rule.status !== "TRIGGERED" && (
                      <button className="auto-btn-text" onClick={() => void toggle(rule)}>{rule.status === "ACTIVE" ? "Pause" : "Resume"}</button>
                    )}
                    <button className="auto-btn-text auto-btn-text-danger" onClick={() => void remove(rule)}>Delete</button>
                  </div>
                  <div className="auto-rule-sub">
                    <span>{rule.mode === "ONE_TIME" ? "One-time" : `Recurring · ${rule.cooldownSeconds}s cooldown`} · Cap {rule.maxSingleTxCap} USDC · {rule.executionCount} run{rule.executionCount === 1 ? "" : "s"}</span>
                    {rule.lastTaskId && <span className="auto-task-chip font-mono">Task #{rule.lastTaskId} ↗</span>}
                    {live && (
                      <span className="auto-balance-stat">Current balance: <b>{rule.liveBalance ?? "0"}</b> / {rule.thresholdAmount} USDC</span>
                    )}
                  </div>
                  {live && (
                    <div className="auto-progress-thin"><div className="auto-progress-thin-bar" style={{ width: `${pct}%` }} /></div>
                  )}
                </div>
              );
            })}
          {rules.length > 0 && rules.filter((r) => (tab === "all" ? true : tab === "completed" ? r.status === "COMPLETED" : r.status !== "COMPLETED")).length === 0 && (
            <div className="auto-empty">Nothing in this tab.</div>
          )}
        </div>
      </div>

      <div className={`auto-card ${alertsFlash ? "auto-alerts-flash" : ""}`} ref={alertsCardRef}>
        <div className="auto-card-title">Notifications <span className="auto-alerts-badge">Read-only · Outbound only</span></div>
        <div className="auto-alerts-sub">Get a structured, RPC-verified receipt the moment a rule executes on-chain. These channels can never trigger transfers or modify rules.</div>

        <div className="auto-alert-row2">
          <div className="auto-alert-left">
            <div className="auto-alert-name">Telegram</div>
            <div className="auto-alert-cap">Instant receipt when a rule executes on-chain.</div>
          </div>
          <div className="auto-alert-right">
            {alerts?.telegramChatId ? (
              <>
                <span className="auto-pill-neutral">Connected</span>
                <button className="auto-btn" disabled={alertBusy !== null} onClick={() => void testAlert("telegram")}>{alertBusy === "telegram" ? "Sending…" : "Send Test"}</button>
                <button className="auto-btn-text" disabled={alertBusy !== null} onClick={() => void saveAlerts({ telegramChatId: null, telegramEnabled: false })}>Disconnect</button>
              </>
            ) : (
              <>
                <button className="auto-connect" disabled={alertBusy !== null} onClick={() => void genLinkCode()}>{alertBusy === "link" ? "Opening…" : tgPending ? "Finish in Telegram…" : "Connect Telegram"}</button>
                <button className="auto-btn-text auto-manual-toggle" onClick={() => setManualTg((v) => !v)}>{manualTg ? "Hide manual entry" : "Enter chat ID manually"}</button>
              </>
            )}
          </div>
        </div>
        {tgPending && !alerts?.telegramChatId && (
          <div className="auto-note">Telegram opened in a new tab, press <b>Start</b> there and this links automatically within a few seconds.</div>
        )}
        {manualTg && !alerts?.telegramChatId && (
          <div className="auto-alert-manual">
            <input className="auto-in auto-in-tg" placeholder="chat id" value={tgChatId} onChange={(e) => setTgChatId(e.target.value)} />
            <button className="auto-btn" disabled={alertBusy !== null || !tgChatId.trim()} onClick={() => void saveAlerts({ telegramChatId: tgChatId.trim(), telegramEnabled: true })}>{alertBusy === "save" ? "Saving…" : "Save"}</button>
          </div>
        )}

        <div className="auto-alert-row2">
          <div className="auto-alert-left">
            <div className="auto-alert-name">Email</div>
            <div className="auto-alert-cap">Same RPC-verified receipt in your inbox.</div>
          </div>
          <div className="auto-alert-right">
            <input className="auto-in auto-in-email" placeholder="you@example.com" value={emailAddr} onChange={(e) => setEmailAddr(e.target.value)} />
            <button className="auto-btn" disabled={alertBusy !== null || !emailAddr.trim()} onClick={() => void saveAlerts({ emailAddress: emailAddr.trim(), emailEnabled: true })}>Save</button>
            <button className="auto-btn" disabled={alertBusy !== null || !alerts?.emailAddress} onClick={() => void testAlert("email")}>{alertBusy === "email" ? "Sending…" : "Send Test"}</button>
          </div>
        </div>

        {alertErr && <div className="auto-note">{alertErr}</div>}
        {alertMsg && <div className="auto-note">{alertMsg}</div>}
      </div>
    </div>
  );
}
