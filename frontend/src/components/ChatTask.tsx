"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { usePublicClient, useAccount, useSignMessage } from "wagmi";
import { escrowAbi, type Task } from "@/lib/abi";
import { capabilityById } from "@/lib/capabilities";
import { formatUnits } from "viem";
import { formatDuration, formatUsdc } from "@/lib/format";
import { useChainNow, useProof, useReportPreview, useTx, type RefundStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { ReactiveMcpBadge, TaskSheet, downloadReport, type SheetMode } from "./AuditsLedger";
import { SubSteps, useTaskActivity, type ActivityItem, type StepKey } from "./AgentActivity";
import { Icon } from "./Icons";
import { TxLink } from "./TaskBoard";

type StepState = "done" | "active" | "todo" | "fail";
interface Step { key: string; title: string; detail?: React.ReactNode; state: StepState; tx?: { hash?: string; base: string; label?: string }[] }

const usdc = (v?: string | bigint) => Number(formatUnits(BigInt(v ?? 0), 6)).toLocaleString("en-US", { maximumFractionDigits: 4 });

const REASONS = ["Incomplete audit / source not analyzed", "Missed vulnerability", "Low quality / generic report"];

/** Reads one task straight from the escrow so old chats keep working after it drops out of the recent list. */
function useChatTask(id: bigint) {
  const { profile } = useNetwork();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  return useQuery({
    queryKey: ["tasks", profile.id, "one", id.toString()],
    enabled: !!client && !!profile.escrowAddress,
    refetchInterval: (q) => ((q.state.data?.status ?? 0) >= 4 ? 30_000 : 3_000),
    queryFn: async () => (await client!.readContract({ address: profile.escrowAddress!, abi: escrowAbi, functionName: "getTask", args: [id] })) as Task,
  });
}

const LIVE: Record<string, string> = {
  work: "Agent is working",
  watch: "Watching heartbeats and deadlines",
  esc: "Hiring a specialist",
  deliver: "Writing the report",
  review: "Waiting for your review",
};

function StepIcon({ state, current }: { state: StepState; current: boolean }) {
  if (state === "active" && !current) return <span className="jr-dot is-on"><i /></span>;
  if (state === "done") return <span className="jr-dot is-done"><svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></span>;
  if (state === "active") return <span className="jr-dot is-active"><b /><i /></span>;
  if (state === "fail") return <span className="jr-dot is-fail">!</span>;
  return <span className="jr-dot" />;
}

export function ChatTask({ taskId, lockHash, capability, budget, isLast, onOpenTerminal }: {
  taskId: bigint; lockHash: string; capability: string; budget: string; isLast: boolean; onOpenTerminal: (id: bigint) => void;
}) {
  const { profile } = useNetwork();
  const { data: task } = useChatTask(taskId);
  if (!task) {
    return (
      <div className="ai-card">
        <div className="text-[13.5px] font-semibold text-ink">Task #{taskId.toString()} locked in escrow</div>
        <p className="mt-1 text-xs text-muted">{budget} USDC locked on {profile.baseLabel} · <TxLink hash={lockHash} base={profile.basescanUrl} /> · loading live status…</p>
      </div>
    );
  }
  return <Journey task={task} lockHash={lockHash} capability={capability} isLast={isLast} onOpenTerminal={onOpenTerminal} />;
}

function Journey({ task, lockHash, capability, isLast, onOpenTerminal }: { task: Task; lockHash: string; capability: string; isLast: boolean; onOpenTerminal: (id: bigint) => void }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { data: proof } = useProof(task);
  const preview = useReportPreview(task.auditReportURI, !!task.auditReportURI);
  const tx = useTx();
  const now = useChainNow();
  const [sheet, setSheet] = useState<SheetMode | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [refund, setRefund] = useState<RefundStatus | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  const s = task.status;
  const isClient = !!address && address.toLowerCase() === task.client.toLowerCase();
  const esc = proof?.escalation;
  const escLoop = proof?.loops.find((l) => l.kind === "escalation");
  const failover = proof?.loops.find((l) => l.kind === "failover" && l.callbackTx);
  const refundLoop = proof?.loops.find((l) => l.kind === "refund");
  const autoLoop = proof?.loops.find((l) => l.kind === "autoRelease");
  const mcp = proof?.mcp?.[proof.mcp.length - 1];
  const beats = proof?.heartbeats ?? 0;
  const delivered = s >= 3 && s !== 6;
  const settled = s === 4 || s === 5;
  const refunded = s === 6;
  const dispute = preview.data?.dispute;
  const refundInfo = refund ?? preview.data?.refund ?? null;
  const pv = preview.data;
  const reviewLeft = Number(task.reviewDeadline) - now;
  const execLeft = Number(task.executionDeadline) - now;
  const B = profile.basescanUrl;
  const R = profile.reactscanUrl;

  const acts = useTaskActivity(task.id);
  const steps: Step[] = [
    { key: "lock", title: `${formatUsdc(task.budget)} USDC locked in escrow`, detail: "Your money sits in the SnowMoonEscrow contract. Nobody can touch it until you accept or it is refunded.", state: "done", tx: [{ hash: proof?.createdTx ?? lockHash, base: B }] },
    {
      key: "work",
      title: failover ? "Backup agent took over" : delivered || refunded ? "AI agent finished the work" : beats ? "AI agent is working on it" : "Waking up the AI agent",
      detail: failover
        ? "The primary agent went silent, so Reactive switched the job to the backup agent automatically."
        : beats
          ? `${beats} on-chain heartbeat${beats === 1 ? "" : "s"}${delivered || refunded ? " proved the agent stayed alive." : " so far: proof the agent is alive."}`
          : "The primary agent picks up the job and sends its first on-chain heartbeat.",
      state: delivered || refunded ? "done" : "active",
      tx: failover ? [{ hash: failover.callbackTx, base: B, label: "failover" }] : undefined,
    },
    {
      key: "watch",
      title: `${profile.reactiveLabel} is watching`,
      detail: s <= 2
        ? `Reactive checks heartbeats and deadlines on-chain. If the agent goes quiet it switches to the backup; if time runs out (${execLeft > 0 ? formatDuration(execLeft) : "now"}) you are refunded. You can close this page.`
        : "Reactive kept watch the whole time, no bots or servers needed.",
      state: s <= 2 ? "active" : "done",
    },
  ];
  if (esc?.requestTx) {
    steps.push({
      key: "esc",
      title: esc.declined ? "Extra help requested, advance declined" : esc.specialistTx ? "Specialist hired and paid" : esc.advanceTx ? "Reactive approved working capital" : "Agent asked for a specialist",
      detail: esc.declined
        ? "The FloatPool safety caps declined the advance on-chain; the agent continues on its own."
        : esc.specialistTx
          ? `FloatPool advanced ${usdc(esc.principal)} USDC via a Reactive callback, and the agent paid a specialist ${usdc(esc.specialistAmount)} USDC over x402.`
          : esc.advanceTx
            ? `Reactive approved it and FloatPool advanced ${usdc(esc.principal)} USDC to the agent. Hiring the specialist over x402…`
            : "Waiting for Reactive to approve working capital from the FloatPool…",
      state: esc.declined ? "fail" : esc.specialistTx || delivered ? "done" : "active",
      tx: [
        { hash: esc.requestTx, base: B, label: "request" },
        ...(escLoop?.reactiveTx ? [{ hash: escLoop.reactiveTx, base: R, label: "reactive" }] : []),
        ...(esc.advanceTx ? [{ hash: esc.advanceTx, base: B, label: "advance" }] : []),
        ...(esc.specialistTx ? [{ hash: esc.specialistTx, base: B, label: "x402" }] : []),
      ],
    });
  }
  if (refunded) {
    steps.push({ key: "refund", title: "Refunded to you", detail: "The deadline passed without a delivery, so the escrow returned your USDC automatically.", state: "done", tx: [{ hash: proof?.settledTx ?? refundLoop?.callbackTx, base: B }] });
  } else {
    steps.push({
      key: "deliver",
      title: delivered ? "Report delivered and fingerprinted on-chain" : "Report on its way",
      detail: delivered
        ? "The report's SHA-256 fingerprint is stored on-chain, so nobody can swap it later."
        : "When the agent finishes, its report fingerprint is written on-chain.",
      state: delivered ? "done" : "todo",
      tx: delivered ? [{ hash: proof?.submittedTx, base: B }] : undefined,
    });
    steps.push({
      key: "review",
      title: settled ? (s === 5 ? "Auto-released after the review window" : "You accepted the work") : dispute ? "You rejected this delivery" : "Your review",
      detail: settled
        ? esc?.repaid && esc.agentNet
          ? `Paid in one transaction: FloatPool repaid ${usdc(esc.repaid)} USDC first, agent got ${usdc(esc.agentNet)} USDC.`
          : esc?.advanceTx && !esc.declined
            ? "Paid in one transaction: FloatPool is repaid first, then the agent. Loading the split…"
            : `The agent received ${formatUsdc(task.budget)} USDC.`
        : dispute
          ? `Reason: ${dispute.reason || "none"}. ${refundInfo?.state === "paid" ? "Refund sent." : "Refund pending until the escrow releases."}`
          : s === 3
            ? `Check the preview, then accept to pay and unlock the full report, or reject for a refund. Auto-releases in ${reviewLeft > 0 ? formatDuration(reviewLeft) : "now"}.`
            : "You will see a preview here before paying anything.",
      state: settled ? "done" : dispute ? "fail" : s === 3 ? "active" : "todo",
      tx: settled ? [{ hash: proof?.settledTx ?? autoLoop?.callbackTx, base: B }] : refundInfo?.tx ? [{ hash: refundInfo.tx, base: B, label: "refund" }] : undefined,
    });
  }

  const cur = steps.filter((x) => x.state === "active" && x.key !== "watch").at(-1)?.key ?? steps.find((x) => x.state === "active")?.key;
  const has = new Set(steps.map((x) => x.key));
  const subs: Partial<Record<string, ActivityItem[]>> = {};
  for (const [k, list] of Object.entries(acts) as [StepKey, ActivityItem[]][]) {
    const target = has.has(k) ? k : k === "deliver" || k === "review" ? (has.has("refund") ? "refund" : "work") : "work";
    subs[target] = [...(subs[target] ?? []), ...list].sort((a, b) => a.ts - b.ts);
  }
  const stage = steps.filter((x) => x.state === "done").length + "/" + steps.length;
  const headline = refunded ? "Refunded" : settled ? "Complete" : dispute ? "Rejected" : s === 3 ? "Ready for your review" : "In progress";
  useEffect(() => {
    if (isLast) ref.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [isLast, s, steps.length, !!pv]); // eslint-disable-line react-hooks/exhaustive-deps

  async function reject() {
    const text = reason.trim().slice(0, 500);
    if (!text) { setErr("Pick or type a reason first."); return; }
    setBusy(true);
    setErr("");
    try {
      const signature = await signMessageAsync({ message: `SnowMoon Omni: reject delivery of task #${task.id}\nReason: ${text}` });
      const res = await fetch(`${profile.agentUrl}/reports/${task.id}/dispute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature, reason: text }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `agent responded ${res.status}`);
      setRefund(body.refund ?? null);
      setRejecting(false);
      await preview.refetch();
    } catch (e) {
      setErr((e as Error).message.split("\n")[0] ?? "Reject failed");
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    setErr("");
    const ok = await tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] });
    if (ok) await preview.refetch();
  }

  return (
    <div ref={ref} className="ai-card jr">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13.5px] font-semibold text-ink">Task #{task.id.toString()} · {headline}</span>
          <span className="badge">{capabilityById(capability).label}</span>
          <span className="mono text-[11px] text-muted-2">{stage}</span>
        </div>
        <button className="btn btn-sm" onClick={() => onOpenTerminal(task.id)}><Icon name="terminal" size={14} /> Live terminal</button>
      </div>

      <ol className="jr-steps">
        {steps.map((x) => (
          <li key={x.key} className={`jr-step is-${x.state}`}>
            <StepIcon state={x.state} current={x.key === cur} />
            <div className="min-w-0 flex-1">
              <div className="jr-title">{x.title}</div>
              {x.detail && <div className="jr-detail">{x.detail}</div>}
              {!!x.tx?.length && (
                <div className="jr-tx">
                  {x.tx.filter((t) => t.hash).map((t) => (
                    <span key={`${t.label}-${t.hash}`}>{t.label && <span className="text-muted-2">{t.label} </span>}<TxLink hash={t.hash} base={t.base} /></span>
                  ))}
                </div>
              )}
              <SubSteps items={subs[x.key] ?? []} live={x.key === cur} liveLabel={LIVE[x.key]} />
            </div>
          </li>
        ))}
      </ol>

      {mcp && (
        <div className="jr-note">Reactive MCP trace · <b>{mcp.verdict}</b> · {mcp.label ?? mcp.tool}</div>
      )}

      {delivered && pv && !refunded && (
        <div className="jr-review">
          <div className="flex flex-wrap items-center gap-2">
            {(["critical", "high", "medium", "low"] as const).map((k) => (
              <span key={k} className="jr-sev" data-hot={k === "critical" && pv.severity[k] ? "1" : undefined}>{pv.severity[k]} {k}</span>
            ))}
            {pv.reactiveMcp && <ReactiveMcpBadge issues={pv.reactiveMcp.issues} checks={pv.reactiveMcp.checks.length} />}
          </div>
          {pv.summary && <p className="jr-summary">{pv.summary.replace(/[#*_`>]/g, "").slice(0, 320)}{pv.summary.length > 320 ? "…" : ""}</p>}
          <div className="mono text-[11px] text-muted-2">SHA-256 {pv.sha256.slice(0, 12)}…{pv.sha256.slice(-8)}</div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {s === 3 && !dispute && (
          <>
            <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => setSheet("preview")}>Preview</button>
            <button className="btn btn-sm btn-pos" disabled={!isClient || !!tx.pending} title={!isClient ? "Connect the wallet that locked this task" : undefined} onClick={() => void accept()}>
              {tx.pending ? "Settling…" : "Accept & Settle"}
            </button>
            <button className="btn btn-sm btn-neg" disabled={!isClient || busy} onClick={() => setRejecting((v) => !v)}>Reject &amp; Refund</button>
          </>
        )}
        {settled && (
          <>
            <button className="btn btn-sm btn-pos" disabled={!task.auditReportURI} onClick={() => setSheet("full")}>View Full Audit</button>
            <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => downloadReport(task).catch((e: Error) => setErr(e.message))}>Download Report</button>
          </>
        )}
        <button className="btn btn-sm" onClick={() => setSheet("trace")}>Proof</button>
      </div>
      {s === 3 && !isClient && !dispute && <p className="mt-2 text-[11px] text-muted-2">Connect the wallet that locked this task to accept or reject.</p>}
      {tx.pending && <p className="mt-2 text-xs text-muted">Confirm in your wallet. Settling pays the FloatPool back first, then the agent…</p>}

      {rejecting && (
        <div className="jr-reject">
          <div className="flex flex-wrap gap-1.5">
            {REASONS.map((r) => (
              <button key={r} className={`suggest-chip !mt-0 !py-1 !text-[11.5px] ${reason === r ? "!text-ink !border-[color:var(--border-2)]" : ""}`} onClick={() => setReason(r)}>{r}</button>
            ))}
          </div>
          <input className="field mt-2 !py-2 !text-xs" maxLength={500} placeholder="Or write your own reason" value={REASONS.includes(reason) ? "" : reason} onChange={(e) => setReason(e.target.value)} />
          <p className="mt-1 text-[11px] text-muted-2">Your wallet signs the rejection (no gas). The full budget is refunded to you.</p>
          <div className="mt-2 flex gap-2">
            <button className="btn btn-sm btn-neg" disabled={busy || !reason.trim()} onClick={() => void reject()}>{busy ? "Signing…" : "Sign & Reject"}</button>
            <button className="btn btn-sm" onClick={() => setRejecting(false)}>Cancel</button>
          </div>
        </div>
      )}
      {(err || tx.error) && <p className="mt-2 text-xs text-neg">{err || tx.error}</p>}
      {sheet && <TaskSheet task={task} initial={sheet} onClose={() => setSheet(null)} />}
    </div>
  );
}
