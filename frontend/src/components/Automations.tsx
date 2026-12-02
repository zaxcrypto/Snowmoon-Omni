"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { useNetwork } from "@/lib/network-provider";
import { useSignMessage } from "@/lib/walletChain";
import { ensureSession, useSessionToken } from "@/lib/session";

interface Rule {
  id: string;
  ownerWallet: string;
  sourceChain: "base-sepolia" | "unichain-sepolia";
  notifyTelegram?: boolean;
  notifyEmail?: boolean;
  triggerType: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount: string;
  actionType: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode: "EXCESS_ABOVE_THRESHOLD" | "FIXED_AMOUNT" | "FULL_BALANCE" | "DEPOSIT_AMOUNT";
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
  splitLegs?: { percent: number; action: "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND"; recipient?: string; ensName?: string; dst?: string }[];
  senderFilter?: string;
  senderFilterEns?: string;
}

interface WalletTask {
  taskId: string;
  status: number;
  stage: string | null;
  mode: string | null;
  amount: string | null;
  recipient: string | null;
  src: number | null;
  dst: number | null;
  splitLegs: number;
  deliveryTx: string | null;
  burnTx: string | null;
  settleTx: string | null;
  failover: boolean;
  settled: boolean;
}

interface Run {
  ruleId: string;
  taskId: string | null;
  status: string;
  execAmount: string;
  triggerAmount: string;
  at: string;
  telegramNotified: boolean;
  emailNotified: boolean;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function fmtTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch { return iso; }
}

const srcShort = (rule: Rule) => rule.sourceChain === "unichain-sepolia" ? "Unichain" : "Base";
const dstShort = (rule: Rule) => rule.sourceChain === "unichain-sepolia" ? "Base" : "Unichain";

function ruleSummary(rule: Rule): React.ReactNode {
  const amount = rule.amountMode === "FIXED_AMOUNT" ? `${rule.fixedAmount} USDC` : rule.amountMode === "FULL_BALANCE" ? "full balance" : rule.amountMode === "DEPOSIT_AMOUNT" ? "deposit" : "excess";
  return (
    <>
      When {srcShort(rule)} USDC {rule.triggerType === "BALANCE_ABOVE" ? "reaches" : "deposit hits"} <b>{rule.thresholdAmount}</b>
      {rule.senderFilter ? <>{" from "}{rule.senderFilterEns ? <b>{rule.senderFilterEns}</b> : <span className="font-mono text-muted">{short(rule.senderFilter)}</span>}</> : null}
      {rule.splitLegs?.length ? (
        <>{" → "}Split <b>{amount}</b>: {rule.splitLegs.map((leg, index) => (
          <span key={`${leg.percent}-${index}`}>
            {index > 0 ? " · " : ""}<b>{leg.percent}%</b> {leg.action === "RETAIN" ? "keep" : leg.action === "DIRECT_TRANSFER" ? "send" : "bridge"}{leg.recipient ? <> → {leg.ensName ? <b>{leg.ensName}</b> : <span className="font-mono text-muted">{short(leg.recipient)}</span>}</> : ""}
          </span>
        ))}</>
      ) : (
        <>
          {" → "}{rule.actionType === "BRIDGE_AND_SEND" ? <>Bridge <b>{amount}</b> to {dstShort(rule)}</> : <>Send <b>{amount}</b> on {srcShort(rule)}</>}
          {" → "}{rule.ensName ? <b>{rule.ensName} </b> : ""}<span className="font-mono text-muted">{short(rule.resolvedRecipient)}</span>
        </>
      )}
    </>
  );
}

export function Automations() {
  const { profile } = useNetwork();
  const agentUrl = profile.agentUrl;
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const token = useSessionToken(agentUrl, address);
  const sign = useCallback((args: { message: string }) => signMessageAsync(args), [signMessageAsync]);

  const [rules, setRules] = useState<Rule[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pulseIds, setPulseIds] = useState<Set<string>>(new Set());
  const [tasks, setTasks] = useState<WalletTask[]>([]);
  const knownIds = useRef<Set<string> | null>(null);

  // ── alerts (read-only notifications) ──
  const [alerts, setAlerts] = useState<{ telegramChatId?: string; telegramEnabled: boolean; emailAddress?: string; emailEnabled: boolean } | null>(null);
  const [tgChatId, setTgChatId] = useState("");
  const [emailAddr, setEmailAddr] = useState("");
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  const [alertErr, setAlertErr] = useState<string | null>(null);
  const [alertBusy, setAlertBusy] = useState<string | null>(null);
  const [manualTg, setManualTg] = useState(false);
  const [tgPending, setTgPending] = useState(false);

  const loadAlerts = useCallback(async () => {
    if (!token) return;
    try {
      const r = await fetch(`${agentUrl}/automations/alerts`, { headers: { authorization: `Bearer ${token}` } });
      const body = await r.json();
      if (r.ok && body.settings) {
        setAlerts(body.settings);
        setTgChatId((cur) => cur || (body.settings.telegramChatId ?? ""));
        setEmailAddr((cur) => cur || (body.settings.emailAddress ?? ""));
      }
    } catch { /* transient */ }
  }, [agentUrl, token]);

  useEffect(() => {
    if (!token) { setTasks([]); return; }
    let live = true;
    const load = async () => {
      try {
        const r = await fetch(`${agentUrl}/api/tasks`, { headers: { authorization: `Bearer ${token}` } });
        const body = await r.json().catch(() => ({}));
        if (live && r.ok && Array.isArray(body.tasks)) setTasks(body.tasks);
      } catch { /* transient */ }
    };
    void load();
    const t = setInterval(load, 8000);
    return () => { live = false; clearInterval(t); };
  }, [agentUrl, token]);

  useEffect(() => { void loadAlerts(); }, [loadAlerts]);

  // Settings → "Telegram & Email Alerts" lands here: scroll + flash the notifications column.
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
    const t = setInterval(() => { if (!document.hidden) void loadAlerts(); }, 4000);
    const stop = setTimeout(() => setTgPending(false), 180000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [tgPending, loadAlerts]);
  useEffect(() => { if (alerts?.telegramChatId) setTgPending(false); }, [alerts]);

  const inFlight = useRef(false);
  const refresh = useCallback(async () => {
    if (!address || !token || inFlight.current) return;
    inFlight.current = true;
    try {
      const r = await fetch(`${agentUrl}/automations`, { headers: { authorization: `Bearer ${token}` } });
      const body = await r.json();
      if (r.ok) {
        const list: Rule[] = body.rules ?? [];
        // pulse newly appeared rule cards (created via chat or MCP since last poll)
        if (knownIds.current !== null) {
          const fresh = list.filter((x) => !knownIds.current!.has(x.id)).map((x) => x.id);
          if (fresh.length) {
            setPulseIds((cur) => new Set([...cur, ...fresh]));
            setTimeout(() => setPulseIds((cur) => { const next = new Set(cur); fresh.forEach((id) => next.delete(id)); return next; }), 4000);
          }
        }
        knownIds.current = new Set(list.map((x) => x.id));
        setRules(list);
        setRuns(body.runs ?? []);
      }
    } catch { /* transient */ } finally { inFlight.current = false; }
  }, [agentUrl, address, token]);

  const hasActive = rules.some((r) => r.status === "ACTIVE");
  useEffect(() => {
    void refresh();
    if (!hasActive) return;
    const t = setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => clearInterval(t);
  }, [refresh, hasActive]);
  useEffect(() => {
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  // instant re-fetch when a chat/MCP action completes anywhere in the app
  useEffect(() => {
    const onPing = () => void refresh();
    window.addEventListener("snowmoon:automations-changed", onPing);
    window.addEventListener("focus", onPing);
    return () => { window.removeEventListener("snowmoon:automations-changed", onPing); window.removeEventListener("focus", onPing); };
  }, [refresh]);

  const authedPost = async (path: string, payload: unknown) => {
    if (!address) throw new Error("Connect your wallet first.");
    const bearer = await ensureSession(agentUrl, address, sign);
    return fetch(`${agentUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
    });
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
      setAlertMsg("Saved.");
      await loadAlerts();
    } catch (e) { setAlertErr(e instanceof Error ? e.message : String(e)); } finally { setAlertBusy(null); }
  };

  const connectTelegram = async () => {
    setAlertErr(null); setAlertMsg(null); setAlertBusy("link");
    try {
      const r = await authedPost("/automations/alerts/telegram-link-code", {});
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `failed (${r.status})`);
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
      setAlertMsg(kind === "telegram" ? "Test Telegram alert sent, check your chat." : "Test email sent, check your inbox.");
    } catch (e) { setAlertErr(e instanceof Error ? e.message : String(e)); } finally { setAlertBusy(null); }
  };

  const openTask = (id: string) => {
    window.dispatchEvent(new CustomEvent("snowmoon:open-task", { detail: { taskId: id } }));
  };

  const gotoAiChat = () => {
    try { window.sessionStorage.setItem("snowmoon:pending-prefill", "/automate "); } catch { /* private mode */ }
    window.dispatchEvent(new CustomEvent("snowmoon:goto-chat"));
    window.dispatchEvent(new CustomEvent("snowmoon:prefill-prompt", { detail: { prompt: "/automate " } }));
  };

  if (!address) {
    return <div className="auto-empty">Connect your wallet to see your automation board.</div>;
  }

  const live = rules.filter((r) => r.status !== "COMPLETED");
  const completed = rules.filter((r) => r.status === "COMPLETED");
  const pulse = (id: string) => (pulseIds.has(id) ? "auto-card-pulse" : "");

  return (
    <div className="auto-wrap auto-board">
      <div className="auto-board-head">
        <div>
          <div className="auto-board-title">Automations</div>
          <div className="auto-board-sub">Create rules in plain English via SnowMoon AI chat or Gemini MCP. Reactive Network monitors on-chain and executes automatically.</div>
        </div>
        <div className="auto-board-actions">
          <span className="auto-live"><span className="auto-live-dot" />Live</span>
          <button type="button" className="auto-connect" onClick={gotoAiChat}>+ New via AI Chat</button>
        </div>
      </div>
      {error && <div className="auto-note">{error}</div>}

      <div className="auto-grid">
        {/* ── column 1: live & waiting ── */}
        <section className="auto-col">
          <div className="auto-col-head">
            <span className="auto-col-title">Live &amp; Waiting</span>
            <span className="auto-count">{live.length}</span>
          </div>
          <div className="auto-col-cap">Watching your wallet on Base and Unichain Sepolia. Fires automatically when condition hits.</div>
          <div className="auto-col-body">
            {!live.length && <div className="auto-empty">No active rules yet. Ask SnowMoon AI or Gemini to set one up.</div>}
            {live.map((rule) => {
              const pct = Math.min(100, rule.progressPct ?? 0);
              return (
                <div key={rule.id} className={`auto-rule ${pulse(rule.id)}`}>
                  <div className="auto-rule-top">
                    <span className="rule-pill">{rule.status === "ACTIVE" ? "Active" : rule.status === "PAUSED" ? "Paused" : "Triggered"}</span>
                  </div>
                  <div className="auto-rule-desc">{ruleSummary(rule)}</div>
                  {(rule.status === "ACTIVE" || rule.status === "PAUSED") && (
                    <>
                      <div className="auto-rule-balance">Balance: <b>{rule.liveBalance ?? "0"}</b> / {rule.thresholdAmount} USDC</div>
                      <div className="auto-progress-thin"><div className="auto-progress-thin-bar" style={{ width: `${pct}%` }} /></div>
                    </>
                  )}
                  <div className="auto-rule-foot">
                    <span className="auto-rule-meta">{rule.mode === "ONE_TIME" ? "One-time" : `Recurring · ${rule.cooldownSeconds}s`} · Max cap {rule.maxSingleTxCap} USDC{rule.executionCount ? ` · ${rule.executionCount} run${rule.executionCount === 1 ? "" : "s"}` : ""}</span>
                    <span className="auto-rule-spacer" />
                    {rule.status !== "TRIGGERED" && (
                      <button className="auto-btn-text" onClick={() => void toggle(rule)}>{rule.status === "ACTIVE" ? "Pause" : "Resume"}</button>
                    )}
                    <button className="auto-btn-text auto-btn-text-danger" onClick={() => void remove(rule)}>Delete</button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* ── column 2: completed ── */}
        <section className="auto-col">
          <div className="auto-col-head">
            <span className="auto-col-title">Completed</span>
            <span className="auto-count">{completed.length + runs.filter((run) => run.status === "FIRED" && !completed.some((c) => c.id === run.ruleId)).length}</span>
          </div>
          <div className="auto-col-cap">Rules that triggered on-chain, bridged via CCTP V2, and auto-settled.</div>
          <div className="auto-col-body">
            {!completed.length && !runs.length && <div className="auto-empty">Nothing executed yet. Fired rules land here with their full proof.</div>}
            {completed.map((rule) => {
              const run = runs.find((x) => x.ruleId === rule.id);
              return (
                <div key={rule.id} className="auto-rule">
                  <div className="auto-rule-top">
                    <span className="rule-pill">Completed</span>
                    {run?.at && <span className="auto-rule-time">{fmtTime(run.at)}</span>}
                  </div>
                  <div className="auto-rule-desc">{ruleSummary(rule)}</div>
                  <div className="auto-rule-foot">
                    {rule.lastTaskId && <button type="button" className="auto-task-chip font-mono" onClick={() => openTask(rule.lastTaskId!)}>Task #{rule.lastTaskId} ↗</button>}
                    {run?.telegramNotified && <span className="auto-note-badge">Telegram notified</span>}
                    {run?.emailNotified && <span className="auto-note-badge">Email sent</span>}
                    <span className="auto-rule-spacer" />
                    <button className="auto-btn-text auto-btn-text-danger" onClick={() => void remove(rule)}>Delete</button>
                  </div>
                </div>
              );
            })}
            {runs.filter((run) => run.status === "FIRED" && !completed.some((c) => c.id === run.ruleId)).map((run, i) => (
              <div key={`${run.ruleId}-${run.taskId ?? i}`} className="auto-rule">
                <div className="auto-rule-top">
                  <span className="rule-pill">Executed</span>
                  <span className="auto-rule-time">{fmtTime(run.at)}</span>
                </div>
                <div className="auto-rule-desc">Moved <b>{run.execAmount} USDC</b> autonomously after deposit trigger of {run.triggerAmount} USDC.</div>
                <div className="auto-rule-foot">
                  {run.taskId && <button type="button" className="auto-task-chip font-mono" onClick={() => openTask(run.taskId!)}>Task #{run.taskId} ↗</button>}
                  {run.telegramNotified && <span className="auto-note-badge">Telegram notified</span>}
                  {run.emailNotified && <span className="auto-note-badge">Email sent</span>}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ── column 3: notifications ── */}
        <section className={`auto-col ${alertsFlash ? "auto-alerts-flash" : ""}`} ref={alertsCardRef}>
          <div className="auto-col-head">
            <span className="auto-col-title">Notifications</span>
            <span className="auto-count">Read-only</span>
          </div>
          <div className="auto-col-cap">Get an instant RPC-verified receipt when a rule executes.</div>
          <div className="auto-col-body">
            <div className="auto-alert-block">
              <div className="auto-alert-name">Telegram</div>
              <div className="auto-alert-cap">Instant receipt when a rule executes on-chain.</div>
              <div className="auto-alert-actions">
                {alerts?.telegramChatId ? (
                  <>
                    <span className="auto-pill-neutral">Connected</span>
                    <button className="auto-btn" disabled={alertBusy !== null} onClick={() => void testAlert("telegram")}>{alertBusy === "telegram" ? "Sending…" : "Send Test"}</button>
                    <button className="auto-btn-text" disabled={alertBusy !== null} onClick={() => void saveAlerts({ telegramChatId: null, telegramEnabled: false })}>Disconnect</button>
                  </>
                ) : (
                  <>
                    <button className="auto-connect" disabled={alertBusy !== null} onClick={() => void connectTelegram()}>{alertBusy === "link" ? "Opening…" : tgPending ? "Finish in Telegram…" : "Connect Telegram"}</button>
                    <button className="auto-btn-text auto-manual-toggle" onClick={() => setManualTg((v) => !v)}>{manualTg ? "Hide manual entry" : "Enter chat ID manually"}</button>
                  </>
                )}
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
            </div>

            <div className="auto-alert-block">
              <div className="auto-alert-name">Email</div>
              <div className="auto-alert-cap">Same RPC-verified receipt in your inbox.</div>
              <div className="auto-alert-actions">
                <input className="auto-in auto-in-email" placeholder="you@example.com" value={emailAddr} onChange={(e) => setEmailAddr(e.target.value)} />
                <button className="auto-btn" disabled={alertBusy !== null || !emailAddr.trim()} onClick={() => void saveAlerts({ emailAddress: emailAddr.trim(), emailEnabled: true })}>Save</button>
                <button className="auto-btn" disabled={alertBusy !== null || !alerts?.emailAddress} onClick={() => void testAlert("email")}>{alertBusy === "email" ? "Sending…" : "Send Test"}</button>
              </div>
            </div>

            {alertErr && <div className="auto-note">{alertErr}</div>}
            {alertMsg && <div className="auto-note">{alertMsg}</div>}
          </div>
        </section>
      </div>

      {/* ── recent executions across every surface (UI, ChatGPT, Gemini, Claude, Cursor) ── */}
      {tasks.length > 0 && (
        <section className="auto-exec">
          <div className="auto-col-head">
            <span className="auto-col-title">Recent Executions</span>
            <span className="auto-count">{tasks.length}</span>
          </div>
          <div className="auto-col-cap">Every task your SnowMoon wallet runs — including ones triggered externally from ChatGPT, Gemini, Claude, or Cursor via MCP. Click any row for the live execution trace.</div>
          <div className="auto-exec-body">
            {tasks.map((t) => {
              const chainName = (id: number | null) => id === 1301 ? "Unichain" : id === 84532 ? "Base" : "—";
              const txHref = (hash: string, chain: number | null) =>
                chain === 1301 ? `https://unichain-sepolia.blockscout.com/tx/${hash}` : `https://sepolia.basescan.org/tx/${hash}`;
              const done = t.status >= 3 && (t.settled || t.stage === "DELIVERY_VERIFIED");
              const failed = t.status === 6;
              return (
                <button key={t.taskId} type="button" className="auto-exec-row" onClick={() => openTask(t.taskId)}>
                  <span className={`auto-exec-dot ${failed ? "fail" : done ? "ok" : "run"}`} />
                  <span className="auto-exec-main">
                    <b>{t.mode === "DIRECT_TRANSFER" ? "Transfer" : "Bridge"}</b>
                    {t.amount ? ` · ${t.amount} USDC` : ""}
                    {t.src && t.dst ? ` · ${chainName(t.src)} → ${chainName(t.dst)}` : ""}
                    {t.recipient ? ` → ${t.recipient.length === 42 ? short(t.recipient) : t.recipient}` : ""}
                    {t.splitLegs > 1 ? ` · ${t.splitLegs} legs` : ""}
                  </span>
                  <span className="auto-exec-meta">
                    {t.failover && <span className="auto-note-badge">Reactive failover</span>}
                    {t.burnTx && <a className="auto-task-chip font-mono" href={txHref(t.burnTx, t.src)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Burn ↗</a>}
                    {t.deliveryTx && <a className="auto-task-chip font-mono" href={txHref(t.deliveryTx, t.dst)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Delivery ↗</a>}
                    <span className={`auto-exec-stage ${failed ? "fail" : done ? "ok" : "run"}`}>
                      {failed ? "Failed" : done ? "Completed" : (t.stage ?? "In progress").replaceAll("_", " ").toLowerCase()}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
