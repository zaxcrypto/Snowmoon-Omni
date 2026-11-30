"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { useNetwork } from "@/lib/network-provider";
import { BaseLogo, UnichainLogo, ReactLogo, UsdcLogo, TelegramLogo, EnsLogo, EmailLogo } from "./BrandLogos";
import { useSessionToken } from "@/lib/session";

/** Detects a freshly armed automation rule in an assistant reply so the live tree can mount. */
export function detectArmedRule(reply: string): string | null {
  if (!/(armed|watching on-chain)/i.test(reply)) return null;
  const m = reply.match(/rule_[a-f0-9]{16}/);
  return m ? m[0] : null;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const baseTx = (h: string) => `https://sepolia.basescan.org/tx/${h}`;
const uniTx = (h: string) => `https://unichain-sepolia.blockscout.com/tx/${h}`;
const lasnaTx = (h: string) => `https://lasna.reactscan.net/tx/${h}`;

interface RuleState {
  id: string;
  status: string;
  thresholdAmount: string;
  triggerType: string;
  fixedAmount?: string;
  amountMode: string;
  actionType: string;
  recipientInput: string;
  resolvedRecipient: string;
  ensName?: string;
  liveBalance?: string;
  mode: string;
  lastTaskId?: string;
  createdAt: string;
}
interface RunState {
  ruleId: string;
  taskId: string | null;
  status: string;
  error?: string;
  execAmount: string;
  triggerAmount: string;
  triggerTxHash?: string | null;
  at: string;
  telegramNotified: boolean;
  emailNotified: boolean;
}
interface Checkpoint {
  stage?: string;
  history?: { stage: string; at: string; by?: string }[];
  approve?: { tx?: string };
  burn?: { tx?: string };
  mint?: { tx?: string };
  delivery?: { tx?: string; verified?: boolean };
  settle?: { tx?: string; verified?: boolean };
}
interface ProofLoop { kind: string; reactiveTx?: string; callbackTx?: string; latency?: { totalReactiveLoopSec?: number } }

type StepStatus = "pending" | "running" | "done" | "error";

function StepIcon({ s }: { s: StepStatus }) {
  if (s === "done") return <span className="tree-ico tree-ico-done"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M1.5 5.2 4 7.7 8.5 2.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg></span>;
  if (s === "running") return <span className="tree-ico tree-ico-running" />;
  if (s === "error") return <span className="tree-ico tree-ico-error">!</span>;
  return <span className="tree-ico tree-ico-pending" />;
}

function Mark({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return <span className="tree-mark">{icon}{children}</span>;
}

function Node({ status, children }: { status: StepStatus; children: React.ReactNode }) {
  return (
    <div className={`tree-node ${status}`}>
      <span className="tree-icowrap"><StepIcon s={status} /></span>
      <div className="tree-text">{children}</div>
    </div>
  );
}

function Children({ children }: { children: React.ReactNode }) {
  return <div className="tree-children">{children}</div>;
}

const brand = {
  base: <BaseLogo size={12} />,
  unichain: <UnichainLogo size={12} />,
  reactive: <ReactLogo size={12} />,
  circle: <UsdcLogo size={12} />,
  usdc: <UsdcLogo size={12} />,
  telegram: <TelegramLogo size={12} />,
  ens: <EnsLogo size={12} />,
  email: <EmailLogo size={12} />,
};

function fmtElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

export function AutomationTree({ ruleId, createdAt }: { ruleId: string; createdAt?: number }) {
  const { profile } = useNetwork();
  const agentUrl = profile.agentUrl;
  const { address } = useAccount();
  const token = useSessionToken(agentUrl, address);

  const [rule, setRule] = useState<RuleState | null>(null);
  const [run, setRun] = useState<RunState | null>(null);
  const [cp, setCp] = useState<Checkpoint | null>(null);
  const [loops, setLoops] = useState<ProofLoop[]>([]);
  const [lockTx, setLockTx] = useState<string | null>(null);
  const [alertsLinked, setAlertsLinked] = useState<{ tg: boolean; email: boolean } | null>(null);
  const [gone, setGone] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const startRef = useRef(createdAt ?? Date.now());

  // 1s elapsed timer while the rule is still waiting
  const waiting = !!rule && !run && rule.status !== "COMPLETED" && rule.status !== "TRIGGERED";
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - startRef.current) / 1000))), 1000);
    return () => clearInterval(t);
  }, [waiting]);

  const refresh = useCallback(async () => {
    if (!address || !token) return;
    try {
      const r = await fetch(`${agentUrl}/automations`, { headers: { authorization: `Bearer ${token}` } });
      const body = await r.json();
      if (!r.ok) return;
      if (alertsLinked === null) {
        fetch(`${agentUrl}/automations/alerts`, { headers: { authorization: `Bearer ${token}` } })
          .then((x) => x.json())
          .then((b) => setAlertsLinked({ tg: !!(b.settings?.telegramChatId && b.settings?.telegramEnabled), email: !!(b.settings?.emailAddress && b.settings?.emailEnabled) }))
          .catch(() => undefined);
      }
      const found = (body.rules ?? []).find((x: RuleState) => x.id === ruleId) ?? null;
      setRule(found);
      if (!found) setGone(true);
      const foundRun = (body.runs ?? []).find((x: RunState) => x.ruleId === ruleId) ?? null;
      setRun(foundRun);
      const taskId = foundRun?.taskId ?? found?.lastTaskId;
      if (taskId) {
        const [c, p] = await Promise.all([
          fetch(`${agentUrl}/tasks/${taskId}/cctp`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json()).catch(() => null),
          fetch(`${agentUrl}/proof/${taskId}`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json()).catch(() => null),
        ]);
        if (c?.checkpoint) setCp(c.checkpoint);
        if (p?.loops) setLoops(p.loops);
        if (p?.createdTx) setLockTx(p.createdTx);
      }
    } catch { /* transient */ }
  }, [agentUrl, address, token, ruleId, alertsLinked]);

  const terminal = gone || (!!run && (run.status === "ERROR" || run.status === "BLOCKED_CAP")) || (rule?.status === "COMPLETED" && (!!cp?.settle?.verified || loops.some((l) => l.kind === "autoRelease" && l.callbackTx)));
  useEffect(() => {
    void refresh();
    if (terminal) return;
    const t = setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => clearInterval(t);
  }, [refresh, terminal]);

  if (!rule) {
    return (
      <div className="tree-card">
        <div className="tree-head">Automation Armed · <span className="font-mono">{ruleId.slice(0, 14)}…</span></div>
        <div className="tree-body"><Node status="running">Registering watcher on Reactive Lasna…</Node></div>
      </div>
    );
  }

  const amount = rule.amountMode === "FIXED_AMOUNT" ? `${rule.fixedAmount} USDC` : rule.amountMode === "FULL_BALANCE" ? "full balance" : "excess";
  const stages = new Set((cp?.history ?? []).map((h) => h.stage));
  const fired = !!run || stages.size > 0 || rule.status === "COMPLETED" || rule.status === "TRIGGERED";
  const delivered = stages.has("DELIVERY_VERIFIED");
  const settled = !!cp?.settle?.verified || loops.some((l) => l.kind === "autoRelease" && l.callbackTx);
  const failover = (cp?.history ?? []).some((h) => (h.by ?? "").includes("Backup"));
  const runError = !!run && (run.status === "ERROR" || run.status === "BLOCKED_CAP");
  const settleLoop = loops.find((l) => l.kind === "autoRelease");

  const waitStatus: StepStatus = fired ? "done" : "running";
  const stageStatus = (stage: string): StepStatus => (stages.has(stage) ? "done" : fired ? "running" : "pending");
  const bridgeDone = delivered;
  const bridgeStatus: StepStatus = delivered ? "done" : stages.has("BURN_VERIFIED") || stages.has("ESCROW_LOCKED") ? "running" : fired ? "running" : "pending";

  return (
    <div className="tree-card">
      <div className="tree-head">
        Automation {fired ? "Executed" : "Armed"}{" · "}Rule <span className="font-mono">{rule.id.slice(0, 14)}…</span>
        {!fired && <span className="tree-live"><span className="tree-live-dot" />live</span>}
      </div>
      <div className="tree-body">

      <Node status={waitStatus}>
        {fired ? (
          <>Deposit detected on <Mark icon={brand.base}>Base Sepolia</Mark>
            {run?.triggerTxHash && <> · <a className="tree-link" href={baseTx(run.triggerTxHash)} target="_blank" rel="noreferrer">{short(run.triggerTxHash)} ↗</a></>}
            {run && <> · <span className="font-mono">{run.triggerAmount} USDC</span></>}
          </>
        ) : (
          <>{rule.triggerType === "BALANCE_ABOVE" ? <>Waiting for balance to pass <b>{rule.thresholdAmount} USDC</b></> : <>Waiting for a deposit of <b>{rule.thresholdAmount} USDC</b></>} on <Mark icon={brand.base}>Base Sepolia</Mark>
            <span className="tree-timer">{fmtElapsed(elapsed)}</span>
          </>
        )}
      </Node>
      {!fired && (
        <Children>
          <Node status="running">
            <Mark icon={brand.reactive}>Reactive Lasna</Mark> watcher (5318007) monitoring Base <Mark icon={brand.usdc}>USDC</Mark> Transfer events…
          </Node>
        </Children>
      )}
      {fired && (
        <Children>
          <Node status="done">
            <Mark icon={brand.reactive}>Reactive Lasna</Mark> watcher caught the transfer, rule fired autonomously
          </Node>
        </Children>
      )}

      <Node status={runError ? "error" : delivered ? "done" : fired ? "running" : "pending"}>
        Target: {rule.actionType === "BRIDGE_AND_SEND" ? "Bridge" : "Send"} <b>{amount}</b>
        {rule.actionType === "BRIDGE_AND_SEND" && <> to <Mark icon={brand.unichain}>Unichain Sepolia</Mark></>}
        {" → "}{rule.ensName ? <><Mark icon={brand.ens}>{rule.ensName}</Mark>{" "}</> : null}<span className="font-mono text-muted">{short(rule.resolvedRecipient)}</span>
        {runError && <span className="tree-error">{run.status === "BLOCKED_CAP" ? "blocked: amount exceeds this rule's safety cap" : (run.error ?? "execution failed")}</span>}
      </Node>

      {fired && !runError && (
        <Children>
          <Node status={stageStatus("ESCROW_LOCKED")}>
            ENS resolution + escrow lock on <Mark icon={brand.base}>Base Sepolia</Mark>
            {lockTx && <> · <a className="tree-link" href={baseTx(lockTx)} target="_blank" rel="noreferrer">{short(lockTx)} ↗</a></>}
          </Node>
          <Node status={bridgeStatus}>
            <Mark icon={brand.circle}>CCTP V2</Mark> bridge
            {cp?.burn?.tx && <> burn <a className="tree-link" href={baseTx(cp.burn.tx)} target="_blank" rel="noreferrer">{short(cp.burn.tx)} ↗</a></>}
            {stages.has("ATTESTATION_READY") && <> · Circle Iris attested</>}
            {cp?.mint?.tx && <> · mint <a className="tree-link" href={uniTx(cp.mint.tx)} target="_blank" rel="noreferrer">{short(cp.mint.tx)} ↗</a></>}
            {cp?.delivery?.tx && <> · delivery <a className="tree-link" href={uniTx(cp.delivery.tx)} target="_blank" rel="noreferrer">{short(cp.delivery.tx)} ↗</a></>}
          </Node>
          {failover && (
            <Node status="done">
              Heartbeat failover, <Mark icon={brand.reactive}>Reactive</Mark> watchdog reassigned to Backup Agent mid-flight, zero double-burn
            </Node>
          )}
          <Node status={settled ? "done" : delivered ? "running" : "pending"}>
            Trustless auto-settlement via <Mark icon={brand.reactive}>Reactive</Mark> callback
            {cp?.settle?.tx && <> · <a className="tree-link" href={baseTx(cp.settle.tx)} target="_blank" rel="noreferrer">{short(cp.settle.tx)} ↗</a></>}
            {settleLoop?.latency?.totalReactiveLoopSec != null && <> · {settleLoop.latency.totalReactiveLoopSec}s loop</>}
          </Node>
        </Children>
      )}

      <Node status={!fired ? "pending" : run && (run.telegramNotified || run.emailNotified) ? "done" : delivered ? "done" : "pending"}>
        Alerts: <Mark icon={brand.telegram}>Telegram</Mark> @SnowMoonOmni_bot &amp; <Mark icon={brand.email}>Email</Mark>
        {!fired && alertsLinked && (alertsLinked.tg || alertsLinked.email) && <> · {[alertsLinked.tg && "Telegram", alertsLinked.email && "Email"].filter(Boolean).join(" & ")} receipt armed</>}
        {!fired && (!alertsLinked || (!alertsLinked.tg && !alertsLinked.email)) && <> · not linked yet, connect in Automations → Notifications</>}
        {fired && run && (run.telegramNotified || run.emailNotified) && (
          <> · {run.telegramNotified ? "Telegram receipt sent" : ""}{run.telegramNotified && run.emailNotified ? " · " : ""}{run.emailNotified ? "Email sent" : ""}</>
        )}
        {fired && run && !run.telegramNotified && !run.emailNotified && delivered && <> · link channels in the Notifications column for receipts</>}
      </Node>
      </div>
    </div>
  );
}
