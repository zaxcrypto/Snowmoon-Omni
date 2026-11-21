"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { usePublicClient, useAccount, useSignMessage } from "wagmi";
import { escrowAbi, type Task } from "@/lib/abi";
import { capabilityById, isCctpSpec } from "@/lib/capabilities";
import { formatUnits } from "viem";
import { formatDuration, formatUsdc } from "@/lib/format";
import { useCctpCheckpoint, useChainNow, useProof, useReportPreview, useTaskState, useTx, type RefundStatus } from "@/lib/hooks";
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
  burn: "Burning USDC on the source chain",
  attest: "Waiting for Circle's attestation",
  mint: "Minting on the destination chain",
  payout: "Sending USDC to the recipient",
  watch: "Watching heartbeats and deadlines",
  esc: "Hiring a specialist",
  deliver: "Writing the report",
  review: "Waiting for your review",
};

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
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [open, setOpen] = useState(true);
  const [tick, setTick] = useState(() => Date.now());
  const [restarting, setRestarting] = useState(false);
  const [note, setNote] = useState("");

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
  const live = s <= 3 && !dispute;
  const state = useTaskState(task.id.toString(), s <= 2);
  const isCctp = isCctpSpec(task.targetCodeOrSpec);
  const { data: cp } = useCctpCheckpoint(task.id.toString(), isCctp, s <= 2);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setTick(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [live]);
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
  if (isCctp) {
    const sp = cp?.spec;
    const SRC = cp?.explorers.src ?? B, DST = cp?.explorers.dst ?? B;
    const lbl = (id?: string) => ({ "base-sepolia": "Base Sepolia", "unichain-sepolia": "Unichain Sepolia", "arc-testnet": "Arc Testnet" } as Record<string, string>)[id ?? ""] ?? id ?? "";
    const by = (x?: { by?: string }) => (x?.by ? ` · by ${x.by.split(" ")[0]} agent` : "");
    const burnOk = !!cp?.burn?.verified, attOk = !!cp?.attestation, mintOk = !!cp?.mint?.verified, delOk = !!cp?.delivery?.verified;
    const work = steps.findIndex((x) => x.key === "work");
    steps.splice(work + 1, 0,
      { key: "burn", title: burnOk ? `Burned ${cp!.quote.burnAmount} USDC on ${lbl(sp?.src)}` : cp?.burn?.tx ? "Burn submitted, verifying on the official RPC" : "Burning USDC via CCTP V2",
        detail: burnOk ? `depositForBurn confirmed with status 1 in block ${cp!.burn!.block}${by(cp!.burn)}. Checkpoint BURN_SUBMITTED saved.` : "The agent's Circle wallet signs depositForBurn. No wallet pop-up for you.",
        state: burnOk ? "done" : cp ? "active" : "todo", tx: cp?.burn?.tx ? [{ hash: cp.burn.tx, base: SRC, label: "burn" }] : undefined },
      ...(cp?.failover?.callbackTx ? [{ key: "rfail", title: "Reactive failed the bridge over to the backup agent", detail: "The primary stopped after the burn. Reactive saw the missed heartbeat on-chain, recorded a strike and reassigned the job; the backup resumed from the saved checkpoint.", state: "done" as const,
        tx: [{ hash: cp.failover.callbackTx, base: B, label: "failover" }, ...(cp.failover.reactiveTx ? [{ hash: cp.failover.reactiveTx, base: R, label: "reactive" }] : [])] }] : []),
      { key: "attest", title: attOk ? "Circle attestation verified" : "Waiting for Circle's attestation", detail: attOk ? `Iris V2 message matches the burn; ${cp!.attestation!.signers.length} signature(s) from enabled attesters${by(cp!.attestation)}. Checkpoint ATTESTATION_READY.` : "Circle's Iris service signs the burn so it can be minted on the other chain.",
        state: attOk ? "done" : burnOk ? "active" : "todo" },
      { key: "mint", title: mintOk ? `Minted on ${lbl(sp?.dst)}` : `Minting on ${lbl(sp?.dst)}`, detail: mintOk ? `receiveMessage confirmed with status 1${cp!.mint!.block ? ` in block ${cp!.mint!.block}` : ""}${by(cp!.mint)}. Checkpoint MINT_SUBMITTED.` : "MessageTransmitterV2.receiveMessage mints the USDC to the agent's Circle wallet.",
        state: mintOk ? "done" : attOk ? "active" : "todo", tx: cp?.mint?.tx ? [{ hash: cp.mint.tx, base: DST, label: "mint" }] : undefined },
      { key: "payout", title: delOk ? `Delivered ${sp!.amount} USDC to ${sp!.recipient.slice(0, 6)}…${sp!.recipient.slice(-4)}` : `Sending ${sp?.amount ?? ""} USDC to the recipient`, detail: delOk ? `Exact USDC Transfer verified on ${lbl(sp?.dst)}'s official RPC${by(cp!.delivery)}. Checkpoint TRANSFER_DELIVERED.` : "Exact amount, checked against the official RPC before the task is marked done.",
        state: delOk ? "done" : mintOk ? "active" : "todo", tx: cp?.delivery?.tx ? [{ hash: cp.delivery.tx, base: DST, label: "delivery" }] : undefined },
    );
    const w = steps[work]!;
    if (!failover) w.title = delivered || refunded ? "Agent finished the bridge" : beats ? "Agent is running the bridge" : "Waking up the agent";
    if (cp || delivered) w.state = "done";
  }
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
      title: isCctp ? (delivered ? "Proof report fingerprinted on-chain" : "Proof report on its way") : delivered ? "Report delivered and fingerprinted on-chain" : "Report on its way",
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
  const visible = steps.filter((x) => x.state !== "todo");
  const allItems = Object.values(subs).flat() as ActivityItem[];
  const lastTs = allItems.reduce((m, it) => Math.max(m, it.ts), 0);
  const deliverTs = (subs.deliver ?? []).reduce((m, it) => Math.max(m, it.ts), 0);
  const started = Number(task.createdAt) * 1000;
  const endMs = s <= 2 ? tick : s === 3 ? deliverTs || lastTs || tick : lastTs || tick;
  const elapsed = formatDuration(Math.max(0, Math.round((endMs - started) / 1000)));
  const timer = s <= 2 ? `Working for ${elapsed}` : `Worked for ${elapsed}`;
  const quietFor = (tick - Math.max(lastTs, started)) / 1000;
  const job = state.data?.job;
  const stalled = s <= 2 && execLeft > 0 && quietFor > 60 && !state.data?.actionRequired && !state.data?.cancelled
    && (state.isError || (!!state.data && (!job || ["halted", "failed", "lost"].includes(job.phase))));
  const footLabel = refunded ? "Refunded" : settled ? "Done" : dispute ? "Rejected" : stalled ? "Stopped" : cur ? `${LIVE[cur] ?? "Working"}…` : "Working…";
  const contentKey = `${visible.length}:${allItems.length}:${s}:${!!pv}`;
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [contentKey, open]);
  useEffect(() => {
    const card = ref.current;
    if (!isLast || !card) return;
    const box = scrollParent(card);
    const target: HTMLElement | Window = box === document.scrollingElement ? window : box;
    let follow = true;
    const gap = () => box.scrollHeight - box.scrollTop - box.clientHeight;
    const onScroll = () => { if (gap() < 80) follow = true; };
    const onWheel = (e: WheelEvent) => { if (e.deltaY < 0 && !scroller.current?.contains(e.target as Node)) follow = false; };
    const onTouch = () => { if (gap() > 80) follow = false; };
    const onKey = (e: KeyboardEvent) => { if (["ArrowUp", "PageUp", "Home"].includes(e.key)) follow = false; };
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!follow) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => box.scrollTo({ top: box.scrollHeight, behavior: "smooth" }));
    });
    ro.observe(card);
    target.addEventListener("scroll", onScroll, { passive: true });
    target.addEventListener("wheel", onWheel as EventListener, { passive: true });
    target.addEventListener("touchmove", onTouch, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      target.removeEventListener("scroll", onScroll);
      target.removeEventListener("wheel", onWheel as EventListener);
      target.removeEventListener("touchmove", onTouch);
      window.removeEventListener("keydown", onKey);
    };
  }, [isLast]);
  const stage = steps.filter((x) => x.state === "done").length + "/" + steps.length;
  const headline = refunded ? "Refunded" : settled ? "Complete" : dispute ? "Rejected" : s === 3 ? "Ready for your review" : "In progress";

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

  async function restart() {
    setRestarting(true);
    setErr("");
    setNote("");
    try {
      const signature = await signMessageAsync({ message: `SnowMoon Omni: restart task #${task.id}` });
      const res = await fetch(`${profile.agentUrl}/tasks/${task.id}/restart`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `agent responded ${res.status}`);
      setNote(body.running ? "The agent is already working on it." : "Resumed. The agent picked the job up again.");
      await state.refetch();
    } catch (e) {
      setErr((e as Error).message.split("\n")[0] ?? "Resume failed");
    } finally {
      setRestarting(false);
    }
  }

  async function accept() {
    setErr("");
    const ok = await tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] });
    if (ok) await preview.refetch();
  }

  return (
    <div ref={ref} className="jr">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13.5px] font-semibold text-ink">Task #{task.id.toString()} · {headline}</span>
          <span className="jr-cap">{isCctp ? "Cross-chain USDC" : capabilityById(capability).label}</span>
          <span className="mono text-[11px] text-muted-2">{stage}</span>
        </div>
        <button className="btn btn-sm" onClick={() => onOpenTerminal(task.id)}><Icon name="terminal" size={14} /> Live terminal</button>
      </div>

      <button className="jr-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg className={`jr-chev ${open ? "is-open" : ""}`} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className={live && s <= 2 ? "jr-shimmer !flex-none" : ""}>{timer}</span>
        <span className="text-muted-2">· {visible.length} step{visible.length === 1 ? "" : "s"}</span>
      </button>

      <div className={`jr-collapse ${open ? "is-open" : ""}`}>
        <div>
      <div
        ref={scroller}
        className="jr-scroll"
        onScroll={(e) => { const el = e.currentTarget; if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) stick.current = true; }}
        onWheel={(e) => { if (e.deltaY < 0) stick.current = false; }}
        onTouchMove={(e) => { const el = e.currentTarget; if (el.scrollHeight - el.scrollTop - el.clientHeight > 40) stick.current = false; }}
      >
      <ol className="jr-steps">
        {visible.map((x) => (
          <li key={x.key} className={`jr-step is-${x.state}`}>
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
              <SubSteps items={subs[x.key] ?? []} live={false} />
            </div>
          </li>
        ))}
        <li className={`jr-step jr-foot ${live && !stalled ? "is-live" : ""}`} aria-live="polite">
          <img src="/favicon.svg" alt="" width={20} height={20} className="jr-logo" />
          <span className={live && !stalled ? "jr-shimmer" : "jr-foot-label"}>{footLabel}</span>
          {live && !stalled && lastTs > 0 && <span className="act-time">{formatDuration(Math.max(0, Math.round((tick - lastTs) / 1000)))} since last step</span>}
        </li>
      </ol>
      </div>
        </div>
      </div>

      {stalled && (
        <div className="jr-stall">
          <div>
            <b>{state.isError ? "Can't reach the agent right now." : "The agent stopped working on this task."}</b>{" "}
            Your USDC is safe in escrow: Reactive hands the job to the backup agent, or refunds you when the window ends ({formatDuration(Math.max(0, execLeft))} left).
          </div>
          <button className="btn btn-sm mt-2" disabled={restarting || !isClient} title={!isClient ? "Connect the wallet that locked this task" : undefined} onClick={() => void restart()}>
            {restarting ? "Resuming…" : "Resume task"}
          </button>
        </div>
      )}
      {isCctp && s <= 2 && state.data?.actionRequired && (
        <div className="jr-stall">
          <div><b>Action required.</b> {state.data.reason} Your fee is safe in escrow and is refunded if the deadline passes ({formatDuration(Math.max(0, execLeft))} left).</div>
          <button className="btn btn-sm mt-2" disabled={restarting || !isClient} title={!isClient ? "Connect the wallet that locked this task" : undefined} onClick={() => void restart()}>
            {restarting ? "Checking…" : "Re-run pre-flight"}
          </button>
        </div>
      )}
      {note && <p className="mt-2 text-xs text-muted">{note}</p>}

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

      {(delivered || refunded) && <div className="mt-3 flex flex-wrap items-center gap-2">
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
      </div>}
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

function scrollParent(node: HTMLElement): HTMLElement {
  for (let el = node.parentElement; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if (oy === "auto" || oy === "scroll") return el;
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}
