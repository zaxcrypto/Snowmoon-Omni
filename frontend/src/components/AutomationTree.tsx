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

interface RuleState {
  id: string;
  status: string;
  sourceChain?: "base-sepolia" | "unichain-sepolia";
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
  splitLegs?: SplitLegState[];
}
interface SplitLegState {
  key?: string;
  percent: number;
  amount?: string;
  action: "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND";
  src?: "base-sepolia" | "unichain-sepolia";
  dst?: "base-sepolia" | "unichain-sepolia";
  recipient?: string;
  ensName?: string;
  retained?: boolean;
  verified?: boolean;
  delivery?: { tx?: string; verified?: boolean };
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
  split?: {
    totalAmount?: string;
    legs?: SplitLegState[];
    bridge?: {
      src?: "base-sepolia" | "unichain-sepolia";
      dst?: "base-sepolia" | "unichain-sepolia";
      amount?: string;
      approve?: { tx?: string };
      burn?: { tx?: string };
      mint?: { tx?: string };
    };
  };
}
interface ProofLoop { kind: string; reactiveTx?: string; callbackTx?: string; latency?: { totalReactiveLoopSec?: number } }

const brand = {
  base: <BaseLogo size={14} />,
  unichain: <UnichainLogo size={14} />,
  reactive: <ReactLogo size={14} />,
  circle: <UsdcLogo size={14} />,
  usdc: <UsdcLogo size={14} />,
  telegram: <TelegramLogo size={14} />,
  ens: <EnsLogo size={14} />,
  email: <EmailLogo size={14} />,
};

function fmtElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** Devin-style animated constellation orb — rendered at the active frontier step. */
function AiOrb() {
  return (
    <span className="xt-orb" aria-hidden>
      <span className="xt-orb-dot xt-orb-dot1" />
      <span className="xt-orb-dot xt-orb-dot2" />
      <span className="xt-orb-dot xt-orb-dot3" />
      <span className="xt-orb-core" />
    </span>
  );
}

function Mark({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return <span className="xt-mark">{icon}{children}</span>;
}

type StepStatus = "done" | "active" | "error" | "pending";

interface Step {
  key: string;
  status: StepStatus;
  content: React.ReactNode;
  children?: Step[];
}
interface Group {
  key: string;
  title: string;
  steps: Step[];
}

function StepRow({ step }: { step: Step }) {
  return (
    <div className={`xt-step xt-step-${step.status}`}>
      <span className="xt-step-icon">
        {step.status === "done" && (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden>
            <path d="M2 5.8 4.5 8.2 9 3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        {step.status === "active" && <AiOrb />}
        {step.status === "error" && <span className="xt-err-badge">!</span>}
      </span>
      <div className="xt-step-text">
        {step.content}
        {step.children?.length ? (
          <div className="xt-step-children">
            {step.children.map((child) => <StepRow key={child.key} step={child} />)}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function GroupBlock({ group, open, onToggle }: { group: Group; open: boolean; onToggle: () => void }) {
  return (
    <div className="xt-group">
      <button type="button" className="xt-group-head" onClick={onToggle}>
        <span className={`xt-chev${open ? " xt-chev-open" : ""}`}>›</span>
        {group.title}
      </button>
      {open && (
        <div className="xt-group-steps">
          {group.steps.map((s) => <StepRow key={s.key} step={s} />)}
        </div>
      )}
    </div>
  );
}

export function AutomationTree({ ruleId, createdAt, onTerminal }: { ruleId: string; createdAt?: number; onTerminal?: (terminal: boolean) => void }) {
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
  const [headOpen, setHeadOpen] = useState(true);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const startRef = useRef(createdAt ?? Date.now());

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

  const stages = new Set((cp?.history ?? []).map((h) => h.stage));
  const fired = !!run || stages.size > 0 || rule?.status === "COMPLETED" || rule?.status === "TRIGGERED";
  const delivered = stages.has("DELIVERY_VERIFIED");
  const settled = !!cp?.settle?.verified || loops.some((l) => l.kind === "autoRelease" && l.callbackTx);
  const notified = !!run && (run.telegramNotified || run.emailNotified);
  const runError = !!run && (run.status === "ERROR" || run.status === "BLOCKED_CAP");
  const complete = settled && (rule?.status === "COMPLETED" || notified || delivered);
  const terminal = gone || runError || complete;

  // live ticking while anything is still in-flight
  useEffect(() => {
    if (terminal) return;
    const t = setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - startRef.current) / 1000))), 1000);
    return () => clearInterval(t);
  }, [terminal]);

  useEffect(() => {
    void refresh();
    if (terminal) return;
    const t = setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => clearInterval(t);
  }, [refresh, terminal]);

  useEffect(() => { onTerminal?.(terminal); }, [terminal, onTerminal]);

  if (!rule) {
    return (
      <div className="xt-card">
        <div className="xt-head"><AiOrb /> Arming automation…</div>
      </div>
    );
  }

  const srcIsUni = rule.sourceChain === "unichain-sepolia";
  const srcLogo = srcIsUni ? brand.unichain : brand.base;
  const dstLogo = srcIsUni ? brand.base : brand.unichain;
  const srcLabel = srcIsUni ? "Unichain Sepolia" : "Base Sepolia";
  const dstLabel = srcIsUni ? "Base Sepolia" : "Unichain Sepolia";
  const dstTx = srcIsUni ? baseTx : uniTx;
  const srcTx = srcIsUni ? uniTx : baseTx;
  const splitLegs = cp?.split?.legs?.length ? cp.split.legs : (rule.splitLegs ?? []);
  const splitMode = splitLegs.length > 0;
  const splitBridge = cp?.split?.bridge;
  const hasBridgeLeg = splitLegs.some((leg) => leg.action === "BRIDGE_AND_SEND");
  const isBridge = splitMode ? hasBridgeLeg : rule.actionType === "BRIDGE_AND_SEND";
  const txForChain = (chain?: string) => chain === "unichain-sepolia" ? uniTx : baseTx;
  const logoForChain = (chain?: string) => chain === "unichain-sepolia" ? brand.unichain : brand.base;
  const labelForChain = (chain?: string) => chain === "unichain-sepolia" ? "Unichain Sepolia" : "Base Sepolia";
  const execAmount = run?.execAmount && Number(run.execAmount) > 0 ? `${run.execAmount} USDC`
    : rule.amountMode === "FIXED_AMOUNT" ? `${rule.fixedAmount} USDC` : rule.amountMode === "FULL_BALANCE" ? "full balance" : "excess";
  const settleLoop = loops.find((l) => l.kind === "autoRelease");
  const failover = (cp?.history ?? []).some((h) => (h.by ?? "").includes("Backup"));
  const hist = cp?.history ?? [];
  const completedSec = hist.length >= 2
    ? Math.max(1, Math.round((Date.parse(hist[hist.length - 1]!.at) - Date.parse(hist[0]!.at)) / 1000))
    : settleLoop?.latency?.totalReactiveLoopSec ?? null;

  // ── Ordered milestones. Progressive streaming: only reached (done) steps render,
  //    plus exactly one frontier step rendered active — future steps stay hidden. ──
  interface MS { key: string; group: string; done: boolean; active: boolean; error?: boolean; content: React.ReactNode; children?: Step[] }
  const ms: MS[] = [];

  ms.push({
    key: "deposit", group: "g1", done: fired, active: !fired,
    content: fired
      ? <>Deposit detected on <Mark icon={srcLogo}>{srcLabel}</Mark>
          {run?.triggerTxHash && <> · <a className="xt-link" href={srcTx(run.triggerTxHash)} target="_blank" rel="noreferrer">{short(run.triggerTxHash)} ↗</a></>}
          {run && Number(run.triggerAmount) > 0 && <> · <span className="font-mono">{run.triggerAmount} USDC</span></>}
        </>
      : <>{rule.triggerType === "BALANCE_ABOVE" ? <>Waiting for {srcLabel} balance to pass <b>{rule.thresholdAmount} USDC</b></> : <>Waiting for a deposit of at least <b>{rule.thresholdAmount} USDC</b></>}…</>,
  });
  ms.push({
    key: "watcher", group: "g1", done: fired, active: false,
    content: <>Verified by <Mark icon={brand.reactive}>Reactive Lasna</Mark> watcher, rule fired autonomously</>,
  });
  ms.push({
    key: "lock", group: "g1", done: stages.has("ESCROW_LOCKED") || !!lockTx || stages.size > 1, active: fired && !stages.has("ESCROW_LOCKED") && !lockTx && stages.size <= 1 && !runError,
    error: runError && !stages.has("BURN_VERIFIED"),
    content: <>ENS resolution + escrow lock{rule.ensName ? <> of <Mark icon={brand.ens}>{rule.ensName}</Mark></> : ""}
      {lockTx && <> · <a className="xt-link" href={baseTx(lockTx)} target="_blank" rel="noreferrer">{short(lockTx)} ↗</a></>}
    </>,
  });

  const burnTx = cp?.burn?.tx ?? splitBridge?.burn?.tx;
  const mintTx = cp?.mint?.tx ?? splitBridge?.mint?.tx;
  const bridgeAmountText = splitMode
    ? splitBridge?.amount ? `${splitBridge.amount} USDC` : `${splitLegs.filter((leg) => leg.action === "BRIDGE_AND_SEND").reduce((sum, leg) => sum + leg.percent, 0)}% allocation`
    : execAmount;
  const burnDone = stages.has("BURN_VERIFIED") || !!burnTx;
  const attestDone = stages.has("ATTESTATION_READY") || stages.has("MINT_VERIFIED") || !!mintTx;
  const mintDone = stages.has("MINT_VERIFIED") || !!mintTx;
  if (isBridge) {
    ms.push({
      key: "burn", group: "g2", done: burnDone, active: fired && !burnDone && !runError && (stages.has("ESCROW_LOCKED") || !!lockTx),
      error: runError && !burnDone && (stages.has("ESCROW_LOCKED") || !!lockTx),
      content: <><Mark icon={brand.circle}>CCTP V2</Mark> bridge burn {bridgeAmountText} on <Mark icon={srcLogo}>{srcLabel}</Mark>
        {burnTx && <> · <a className="xt-link" href={srcTx(burnTx)} target="_blank" rel="noreferrer">{short(burnTx)} ↗</a></>}
      </>,
    });
    ms.push({
      key: "attest", group: "g2", done: attestDone, active: burnDone && !attestDone && !runError,
      content: attestDone ? <>Circle Iris attestation received</> : <>Waiting for Circle Iris attestation…</>,
    });
    ms.push({
      key: "mint", group: "g2", done: mintDone, active: attestDone && !mintDone && !runError,
      content: <>Mint on <Mark icon={dstLogo}>{dstLabel}</Mark>
        {mintTx && <> · <a className="xt-link" href={dstTx(mintTx)} target="_blank" rel="noreferrer">{short(mintTx)} ↗</a></>}
      </>,
    });
  } else if (!splitMode) {
    ms.push({
      key: "send", group: "g2", done: delivered, active: fired && !delivered && !runError,
      content: <>Direct transfer of {execAmount} on <Mark icon={srcLogo}>{srcLabel}</Mark></>,
    });
  }
  if (splitMode) {
    let childFrontier = false;
    const childSteps: Step[] = splitLegs.map((leg, index) => {
      const verified = !!(leg.verified || leg.delivery?.verified || leg.retained);
      const active = !verified && !childFrontier && fired && (stages.has("ESCROW_LOCKED") || !!lockTx || stages.size > 1);
      if (active) childFrontier = true;
      const chain = leg.action === "RETAIN" ? leg.src ?? rule.sourceChain : leg.dst ?? (leg.action === "BRIDGE_AND_SEND" ? (srcIsUni ? "base-sepolia" : "unichain-sepolia") : rule.sourceChain);
      const amount = leg.amount ? `${leg.amount} USDC` : `${leg.percent}%`;
      const target = leg.action === "RETAIN"
        ? <>retained in SnowMoon wallet</>
        : <>{leg.action === "BRIDGE_AND_SEND" ? "bridged" : "sent"} to {leg.ensName ? <Mark icon={brand.ens}>{leg.ensName}</Mark> : <span className="font-mono">{leg.recipient ? short(leg.recipient) : "recipient"}</span>}</>;
      return {
        key: `split-${leg.key ?? index}`,
        status: verified ? "done" : active ? "active" : "pending",
        content: <><Mark icon={brand.usdc}>{leg.percent}% · {amount}</Mark> {target} on <Mark icon={logoForChain(chain)}>{labelForChain(chain)}</Mark>
          {leg.delivery?.tx && <> · <a className="xt-link" href={txForChain(chain)(leg.delivery.tx)} target="_blank" rel="noreferrer">{short(leg.delivery.tx)} ↗</a></>}
        </>,
      };
    });
    ms.push({
      key: "delivery", group: "g2", done: delivered, active: (isBridge ? mintDone : fired) && !delivered && !runError,
      error: runError && !delivered && burnDone,
      content: <>Atomic multi-split routing of <b>{execAmount}</b> across <b>{splitLegs.length} treasury legs</b></>,
      children: childSteps,
    });
  } else {
    ms.push({
      key: "delivery", group: "g2", done: delivered, active: (isBridge ? mintDone : false) && !delivered && !runError,
      error: runError && !delivered && burnDone,
      content: <>Delivery of <b>{execAmount}</b> to {rule.ensName ? <Mark icon={brand.ens}>{rule.ensName}</Mark> : <span className="font-mono">{short(rule.resolvedRecipient)}</span>} on <Mark icon={isBridge ? dstLogo : srcLogo}>{isBridge ? dstLabel : srcLabel}</Mark>
        {cp?.delivery?.tx && <> · <a className="xt-link" href={(isBridge ? dstTx : srcTx)(cp.delivery.tx)} target="_blank" rel="noreferrer">{short(cp.delivery.tx)} ↗</a></>}
      </>,
    });
  }

  ms.push({
    key: "settle", group: "g3", done: settled, active: delivered && !settled && !runError,
    content: settled
      ? <>Auto-settled via <Mark icon={brand.reactive}>Reactive</Mark> callback
          {cp?.settle?.tx && <> · <a className="xt-link" href={baseTx(cp.settle.tx)} target="_blank" rel="noreferrer">{short(cp.settle.tx)} ↗</a></>}
          {settleLoop?.latency?.totalReactiveLoopSec != null && <> · {settleLoop.latency.totalReactiveLoopSec}s loop</>}
        </>
      : <>Executing Reactive settlement callback…</>,
  });
  ms.push({
    key: "receipt", group: "g3", done: notified, active: settled && !notified && !runError,
    content: notified
      ? <>Receipt sent via {run!.telegramNotified ? <Mark icon={brand.telegram}>Telegram</Mark> : null}{run!.telegramNotified && run!.emailNotified ? " " : null}{run!.emailNotified ? <Mark icon={brand.email}>Email</Mark> : null}</>
      : <>Receipt via <Mark icon={brand.telegram}>Telegram</Mark>{alertsLinked?.email ? <> &amp; <Mark icon={brand.email}>Email</Mark></> : null}</>,
  });

  // Progressive streaming: walk in order, render done steps, stop after the first active/error frontier.
  const groups: Group[] = [
    { key: "g1", title: "Deposit & Escrow Lock", steps: [] },
    { key: "g2", title: splitMode ? "Multi-Split Treasury Routing" : isBridge ? "Circle CCTP V2 Bridge" : "Direct Transfer", steps: [] },
    { key: "g3", title: "Trustless Settlement & Alert", steps: [] },
  ];
  let frontierHit = false;
  for (const m of ms) {
    if (frontierHit) break;
    const g = groups.find((x) => x.key === m.group)!;
    if (m.done) {
      g.steps.push({ key: m.key, status: "done", content: m.content, ...(m.children ? { children: m.children } : {}) });
    } else if (m.error) {
      g.steps.push({
        key: m.key, status: "error",
        content: <>{m.content}<span className="xt-error">{run!.status === "BLOCKED_CAP" ? "blocked: amount exceeds this rule's safety cap" : (run!.error ?? "execution failed")}</span></>,
      });
      frontierHit = true;
    } else if (m.active) {
      g.steps.push({ key: m.key, status: "active", content: m.content, ...(m.children ? { children: m.children } : {}) });
      frontierHit = true;
    } else {
      // not reached and not the designated active frontier: treat as frontier if nothing is done yet beyond it
      frontierHit = true;
    }
  }
  const failoverLoop = loops.find((l) => l.kind === "failover");
  if (failover || failoverLoop) {
    const lastStage = hist.length >= 2 ? hist[Math.max(0, hist.length - 2)]!.stage.replace(/_/g, " ").toLowerCase() : "execution";
    const fo: Group = { key: "gfo", title: "Reactive Failover & Recovery", steps: [] };
    fo.steps.push({
      key: "fo-halt", status: "done",
      content: <>Primary Agent halted — heartbeat stopped at checkpoint <span className="font-mono">{lastStage}</span>, watchdog alert triggered</>,
    });
    fo.steps.push({
      key: "fo-react", status: "done",
      content: <><Mark icon={brand.reactive}>Reactive Lasna</Mark> watchdog detected the missed heartbeat
        {failoverLoop?.reactiveTx && <> · <a className="xt-link" href={`https://lasna.reactscan.net/tx/${failoverLoop.reactiveTx}`} target="_blank" rel="noreferrer">{short(failoverLoop.reactiveTx)} ↗</a></>}
      </>,
    });
    fo.steps.push({
      key: "fo-assign", status: "done",
      content: <>Secondary Agent assigned from checkpoint <span className="font-mono">{lastStage}</span> — resumed seamlessly, zero duplicate burn/lock</>,
    });
    fo.steps.push({
      key: "fo-done", status: delivered ? "done" : "active",
      content: delivered ? <>Secondary Agent completed execution, zero duplicated on-chain steps</> : <>Secondary Agent finishing execution…</>,
    });
    // Insert before the settlement group so the narrative reads in order.
    const g3idx = groups.findIndex((g) => g.key === "g3");
    groups.splice(g3idx === -1 ? groups.length : g3idx, 0, fo);
  }
  const visibleGroups = groups.filter((g) => g.steps.length > 0);

  const titleAction = splitMode ? `Executing Multi-Split Treasury Routing` : isBridge ? `Executing Cross-Chain Bridge` : `Executing Direct Transfer`;
  const headLabel = complete
    ? `Completed${completedSec != null ? ` in ${fmtElapsed(completedSec)}` : ""}`
    : runError ? "Execution failed"
    : `${fired ? titleAction : "Automation armed"} · ${fmtElapsed(elapsed)}`;

  return (
    <div className="xt-card">
      <button type="button" className="xt-head" onClick={() => setHeadOpen((v) => !v)}>
        <span className={`xt-chev${headOpen ? " xt-chev-open" : ""}`}>›</span>
        <span className="xt-head-label">{headLabel}</span>
        {!terminal && <span className="xt-live"><span className="xt-live-dot" />live</span>}
      </button>
      {headOpen && (
        <div className="xt-rail">
          {visibleGroups.map((g) => (
            <GroupBlock key={g.key} group={g} open={!closed[g.key]} onToggle={() => setClosed((c) => ({ ...c, [g.key]: !c[g.key] }))} />
          ))}
          {complete && (
            <div className="xt-final">
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden>
                <path d="M2 5.8 4.5 8.2 9 3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Settled on-chain{completedSec != null ? ` · ${fmtElapsed(completedSec)}` : ""}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
