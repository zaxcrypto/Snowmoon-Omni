"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { usePublicClient, useAccount, useSignMessage } from "wagmi";
import { escrowAbi, type Task } from "@/lib/abi";
import { capabilityById, parseTransferSpec } from "@/lib/capabilities";
import { formatUnits } from "viem";
import { formatDuration, formatUsdc } from "@/lib/format";
import { postCircleExec, useCctpCheckpoint, useChainNow, useCircleUserWallet, useProof, useReportPreview, useTaskState, useTx, type CctpCheckpoint, type Proof, type RefundStatus } from "@/lib/hooks";
import { normalizeStrikeText } from "@/lib/strikeText";
import { useNetwork } from "@/lib/network-provider";
import { ReactiveMcpBadge, TaskSheet, downloadReport, type SheetMode } from "./AuditsLedger";
import { SubSteps, useTaskActivity, type ActivityItem, type StepKey } from "./AgentActivity";
import { Icon } from "./Icons";
import { TxLink } from "./TaskBoard";

type BadgeId = "base" | "unichain" | "circle" | "reactive" | "mcp";
interface Branch { text: string; hash?: string; base?: string; via?: string; tone?: "warn" }
const BADGES: Record<BadgeId, { label: string; src: string }> = {
  base: { label: "Base", src: "/badges/base.svg" },
  unichain: { label: "Unichain", src: "/badges/unichain.png" },
  circle: { label: "Circle", src: "/badges/circle.png" },
  reactive: { label: "Reactive", src: "/badges/reactive.png" },
  mcp: { label: "Reactive MCP", src: "/badges/reactive.png" },
};
const chainBadge = (id?: string): BadgeId | undefined => (id === "unichain-sepolia" ? "unichain" : id === "base-sepolia" ? "base" : undefined);
function Badge({ id }: { id: BadgeId }) {
  const b = BADGES[id];
  return <span className={`jr-badge is-${id}`}><img src={b.src} alt="" width={14} height={14} />{b.label}</span>;
}

type StepState = "done" | "active" | "todo" | "fail";
interface Step { key: string; title: string; detail?: React.ReactNode; state: StepState; badge?: BadgeId; tree?: Branch[]; tx?: { hash?: string; base: string; label?: string }[] }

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
  transfer: "Sending USDC",
  burn: "Burning USDC on the source chain",
  attest: "Waiting for Circle's attestation",
  mint: "Minting on the destination chain",
  payout: "Sending USDC to the recipient",
  rfail: "Reactive is detecting the missed heartbeat",
  watch: "Watching heartbeats and deadlines",
  esc: "Hiring a specialist",
  deliver: "Writing the report",
  review: "Waiting for your review",
};

export function ChatTask({ taskId, lockHash, capability, budget, isLast, onOpenTerminal, onNewTask }: {
  taskId: bigint; lockHash: string; capability: string; budget: string; isLast: boolean; onOpenTerminal: (id: bigint) => void; onNewTask: () => void;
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
  return <Journey task={task} lockHash={lockHash} capability={capability} isLast={isLast} onOpenTerminal={onOpenTerminal} onNewTask={onNewTask} />;
}

function TransferProofSheet({ spec, proof, checkpoint, onClose }: { spec: NonNullable<ReturnType<typeof parseTransferSpec>>; proof?: Proof; checkpoint?: CctpCheckpoint | null; onClose: () => void }) {
  const { profile } = useNetwork();
  const src = checkpoint?.explorers.src ?? profile.basescanUrl;
  const dst = checkpoint?.explorers.dst ?? profile.basescanUrl;
  const heartbeatRows = proof?.heartbeatTxs?.length
    ? proof.heartbeatTxs.map((hash) => ({ label: "Reactive heartbeat", hash, base: profile.basescanUrl }))
    : [{ label: "Reactive heartbeats", base: profile.basescanUrl, detail: `${proof?.heartbeats ?? 0} confirmed${proof?.heartbeats ? " · transaction hashes unavailable" : ""}` }];
  const rows: { label: string; hash?: string; base: string; detail?: string }[] = [
    { label: "Escrow lock", hash: proof?.createdTx, base: profile.basescanUrl },
    ...heartbeatRows,
    ...(spec.mode === "CROSS_CHAIN_BRIDGE" ? [
      { label: "Burn", hash: checkpoint?.burn?.verified ? checkpoint.burn.tx : undefined, base: src },
      { label: "Iris attestation", detail: checkpoint?.attestation ? `${checkpoint.attestation.signers.length} signatures verified` : "Pending", base: src },
      { label: "Mint", hash: checkpoint?.mint?.verified ? checkpoint.mint.tx : undefined, base: dst },
    ] : []),
    { label: spec.mode === "DIRECT_TRANSFER" ? "Transfer / delivery" : "Delivery", hash: checkpoint?.delivery?.verified ? checkpoint.delivery.tx : undefined, base: spec.mode === "DIRECT_TRANSFER" ? src : dst },
    ...(proof?.loops.flatMap((loop) => [
      ...(loop.reactiveTx ? [{ label: "Reactive callback / failover", hash: loop.reactiveTx, base: profile.reactscanUrl }] : []),
      ...(loop.callbackTx ? [{ label: "Failover callback", hash: loop.callbackTx, base: profile.basescanUrl }] : []),
    ]) ?? []),
    { label: "Watchdog fee auto-settlement", hash: checkpoint?.settle?.verified ? checkpoint.settle.tx : undefined, base: profile.basescanUrl, detail: checkpoint?.settle?.verified ? "0.01 USDC · settled" : "0.01 USDC · pending" },
  ];
  return (
    <div className="fixed inset-0 z-[100] overflow-y-auto bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Transfer execution proof" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="mx-auto mt-[6vh] max-h-[88vh] max-w-2xl overflow-y-auto rounded-2xl border border-line bg-panel p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div><h2 className="text-lg font-semibold text-ink">On-Chain Execution Proof</h2><p className="mt-1 text-xs text-muted">{spec.mode === "DIRECT_TRANSFER" ? "Direct transfer" : "Cross-chain bridge"} · {spec.src} → {spec.dst}</p></div>
          <button className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
        <dl className="mt-4 grid gap-2 text-xs sm:grid-cols-2">
          <div><dt className="text-muted">Amount</dt><dd className="font-semibold text-ink">{spec.amount} USDC</dd></div>
          <div><dt className="text-muted">Watchdog fee</dt><dd className="font-semibold text-ink">{checkpoint?.settle?.verified ? "0.01 USDC · settled" : "0.01 USDC · pending"}</dd></div>
          <div className="sm:col-span-2"><dt className="text-muted">Recipient</dt><dd className="break-all font-mono text-ink">{spec.recipient}</dd></div>
          <div className="sm:col-span-2"><dt className="text-muted">Route</dt><dd className="text-ink">{spec.mode === "DIRECT_TRANSFER" ? `${spec.src} · direct transfer` : `${spec.src} → ${spec.dst} · CCTP V2`}</dd></div>
        </dl>
        <h3 className="mt-5 text-sm font-semibold text-ink">RPC-verified timeline</h3>
        <ol className="mt-2 space-y-2">
          {rows.map((row, index) => <li key={`${row.label}-${index}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-3 text-xs">
            <span className="font-medium text-ink">{row.label}</span>
            <span>{row.hash ? <a className="mono tx-link" href={`${row.base}/tx/${row.hash}`} target="_blank" rel="noreferrer">{row.hash}</a> : <span className="text-muted">{row.detail ?? "Pending verification"}</span>}</span>
          </li>)}
        </ol>
        {!!proof?.mcp?.length && <div className="mt-4"><h3 className="text-sm font-semibold text-ink">Reactive MCP traces</h3>{proof.mcp.map((trace, index) => <pre key={index} className="mt-2 whitespace-pre-wrap break-all rounded-lg border border-line p-3 text-xs text-muted">{JSON.stringify(trace, null, 2)}</pre>)}</div>}
      </section>
    </div>
  );
}

function Journey({ task, lockHash, capability, isLast, onOpenTerminal, onNewTask }: { task: Task; lockHash: string; capability: string; isLast: boolean; onOpenTerminal: (id: bigint) => void; onNewTask: () => void }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { data: circleUser } = useCircleUserWallet();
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
  const isClient = profile.id === "testnet"
    ? circleUser?.wallet?.address.toLowerCase() === task.client.toLowerCase()
    : !!address && address.toLowerCase() === task.client.toLowerCase();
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
  const transferSpec = parseTransferSpec(task.targetCodeOrSpec);
  const isCctp = !!transferSpec;
  const { data: cp } = useCctpCheckpoint(task.id.toString(), isCctp, s <= 4);
  const SRC = cp?.explorers.src ?? B, DST = cp?.explorers.dst ?? B;
  const lbl = (id?: string) => ({ "base-sepolia": "Base Sepolia", "unichain-sepolia": "Unichain Sepolia" } as Record<string, string>)[id ?? ""] ?? id ?? "";
  const settlingWatchdog = isCctp && s === 3 && !cp?.settle?.verified && !proof?.settledTx;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setTick(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [live]);
  const steps: Step[] = [
    { key: "lock", title: isCctp ? "0.01 USDC watchdog fee locked in escrow" : `${formatUsdc(task.budget)} USDC locked in escrow`, detail: isCctp ? "Reactive watches this transfer task for heartbeats, Stop and failover; the watchdog fee is auto-settled after delivery." : "Your money sits in the SnowMoonEscrow contract. Nobody can touch it until you accept or it is refunded.", state: "done", tx: [{ hash: proof?.createdTx ?? lockHash, base: B }] },
    {
      key: "work",
      title: isCctp
        ? failover ? "Backup agent took over the transfer" : delivered ? "Transfer delivery verified" : beats ? "Agent is executing the transfer" : "Waking up the agent"
        : failover ? "Backup agent took over" : delivered || refunded ? "AI agent finished the work" : beats ? "AI agent is working on it" : "Waking up the AI agent",
      detail: isCctp
        ? failover ? "Reactive switched execution to the backup agent automatically." : "The agent executes from the Circle Agent Wallet while Reactive monitors the task."
        : failover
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
    const sp = cp?.spec ?? transferSpec;
    const by = (x?: { by?: string }) => (x?.by ? ` · by ${x.by.split(" ")[0]} agent` : "");
    const burnOk = !!cp?.burn?.verified, attOk = !!cp?.attestation, mintOk = !!cp?.mint?.verified, delOk = !!cp?.delivery?.verified;
    const work = steps.findIndex((x) => x.key === "work");
    const short = (h?: string) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : "");
    const rpcName = (id?: string) => `${lbl(id).replace(" Testnet", "")} RPC`;
    const flat = (Object.values(acts).flat() as ActivityItem[]).sort((a, b) => a.ts - b.ts);
    const stopLine = flat.find((it) => it.label.startsWith("[Stop]"));
    const crashLine = flat.find((it) => it.label.startsWith("Primary Agent crashed"));
    const strike = flat.find((it) => it.label.startsWith("Strike #"));
    const strikeText = strike ? normalizeStrikeText(strike.label, { primary: task.primaryAgent, backup: task.backupAgent }) : undefined;
    const fo = cp?.failover?.callbackTx ? cp.failover : failover ? { callbackTx: failover.callbackTx, reactiveTx: failover.reactiveTx } : undefined;
    const halted = !!fo || ((!!stopLine || !!crashLine) && s <= 2);
    const lasna = profile.id === "mainnet" ? "Reactive Mainnet" : "Lasna";
    const srcName = lbl(sp?.src), dstName = lbl(sp?.dst);
    const rcpt = sp ? `${sp.recipient.slice(0, 6)}…${sp.recipient.slice(-3)}` : "the recipient";
    const mcp = proof?.mcp ?? [];
    const health = flat.filter((it) => it.label === "Checked the Reactive watchdog").at(-1);
    const cctpSteps: Step[] = [
      { key: "burn", badge: chainBadge(sp?.src), title: burnOk ? `Burned ${cp!.quote.burnAmount} USDC on ${srcName}` : `Preparing to burn ${cp?.quote.burnAmount ?? sp?.amount ?? ""} USDC on ${srcName}`,
        state: burnOk ? "done" : cp ? "active" : "todo",
        tree: [
          ...(cp ? [{ text: "Pre-flight verified: Circle EOA balance & destination gas OK" }] : []),
          ...(cp && cp.stage !== "PREFLIGHT_OK" ? [{ text: "Escrow lock re-read on Base → checkpoint ESCROW_LOCKED" }] : []),
          ...(cp?.burn?.tx && !burnOk ? [{ text: "Burn submitted by the Circle EOA, waiting for the receipt on the official RPC" }] : []),
          ...(burnOk ? [
            { text: `Successfully burned ${cp!.quote.burnAmount} USDC via CCTP V2${by(cp!.burn)} → checkpoint BURN_VERIFIED` },
            { text: `Transaction Hash on ${srcName.split(" ")[0]}:`, hash: cp!.burn!.tx, base: SRC, via: `Verified via ${rpcName(sp?.src)} · status 1 · block ${cp!.burn!.block}` },
          ] : []),
        ] },
      ...(halted ? [{ key: "rfail", badge: "reactive" as const, state: (fo ? "done" : "active") as StepState,
        title: fo ? `Primary Agent stopped — ${lasna} watchdog failed the task over to the Backup Agent` : `Primary Agent stopped — Watchdog monitoring heartbeat timeout on ${lasna}`,
        tree: [
          ...(stopLine ? [{ text: stopLine.label, tone: "warn" as const }] : crashLine ? [{ text: "Primary Agent halted after the verified burn (crash simulation)", tone: "warn" as const }] : []),
          ...(fo ? [{ text: `Missed heartbeat detected on-chain -> ${strikeText ?? "Strike #1 recorded for Primary Agent"}`, hash: fo.reactiveTx, base: R, via: fo.reactiveTx ? `Reactive react() on ${lasna}` : undefined }] : [{ text: "Waiting for the on-chain heartbeat window to expire. No server decides this; the Reactive contract does." }]),
          ...(fo ? [{ text: "Reactive Callback Tx:", hash: fo.callbackTx, base: B, via: "Failover assigned to Backup Agent · verified via Base RPC" }] : []),
          ...(fo && cp?.burn?.tx ? [{ text: `Backup Agent resuming from verified burn checkpoint ${short(cp.burn.tx)}` }] : []),
        ] }] : []),
      ...(mcp.length || health ? [{ key: "mcp", badge: "mcp" as const, state: "done" as StepState, title: "Reactive MCP diagnostics (mcp.rnk.dev)",
        tree: [
          ...(health ? [{ text: `get_rc_health: ${health.meta ?? "checked"}` }] : []),
          ...mcp.map((t) => ({ text: `${t.tool}${t.label ? ` (${t.label})` : ""}: ${t.verdict} — ${t.summary}`, tone: /OK|REACTED|DELIVERED/.test(t.verdict) ? undefined : ("warn" as const) })),
        ] }] : []),
      { key: "attest", badge: "circle", title: attOk ? "Circle Iris V2 attestation verified" : "Waiting for Circle's Iris V2 attestation",
        state: attOk ? "done" : burnOk ? "active" : "todo",
        tree: attOk
          ? [{ text: "Message matches the burn: domains, burn token, recipient and amount" }, { text: `${cp!.attestation!.signers.length}/${cp!.attestation!.threshold ?? cp!.attestation!.signers.length} signatures from enabled attesters${by(cp!.attestation)} → checkpoint ATTESTATION_READY` }]
          : [{ text: halted && !fo ? "Paused with the Primary Agent; the Backup Agent fetches the attestation after failover" : "Polling Iris with exponential backoff; heartbeats stay alive during the wait" }] },
      { key: "mint", badge: chainBadge(sp?.dst), title: `${delOk ? "Minted" : "Minting"} ${cp?.quote.burnAmount ?? ""} USDC via CCTP V2 & ${delOk ? "delivered" : "delivering"} to ${rcpt}`,
        state: delOk ? "done" : attOk ? "active" : "todo",
        tree: [
          ...(mintOk ? [cp!.mint!.tx
            ? { text: `Attestation verified & minted on ${dstName}:`, hash: cp!.mint!.tx, base: DST, via: `Verified via ${rpcName(sp?.dst)}${cp!.mint!.block ? ` · block ${cp!.mint!.block}` : ""}${by(cp!.mint)}` }
            : { text: `Already minted on ${dstName} (CCTP nonce used); duplicate mint skipped` }] : cp?.mint?.tx ? [{ text: "Mint submitted, waiting for the receipt on the official RPC" }] : attOk ? [{ text: "Simulating receiveMessage, then minting from the Circle EOA" }] : []),
          ...(delOk ? [{ text: `Final ${sp!.amount} USDC transfer confirmed:`, hash: cp!.delivery!.tx, base: DST, via: `Verified via ${rpcName(sp?.dst)}${by(cp!.delivery)} · checkpoint DELIVERY_VERIFIED` }]
            : mintOk ? [{ text: `Sending exactly ${sp?.amount} USDC to ${sp?.recipient}` }] : []),
        ] },
    ];
    if (transferSpec?.mode === "DIRECT_TRANSFER") {
      const directSteps: Step[] = [
        { key: "lock", badge: "base", title: "Preflight verified · 0.01 USDC watchdog fee escrowed", detail: "Reactive watches the task until delivery is verified; the watchdog fee is then settled automatically.", state: "done", tx: [{ hash: proof?.createdTx ?? lockHash, base: B }] },
        { key: "transfer", badge: chainBadge(sp?.src), title: delOk ? `Transferred ${sp?.amount} USDC on ${srcName}` : `Sending ${sp?.amount ?? transferSpec.amount} USDC on ${srcName}`, state: delOk ? "done" : cp?.delivery?.tx ? "active" : cp ? "active" : "todo",
          tree: cp?.delivery?.tx ? [{ text: "Delivery transaction submitted by the Circle EOA", hash: cp.delivery.tx, base: SRC }] : [] },
        ...(halted ? [{ key: "rfail", badge: "reactive" as const, state: (fo ? "done" : "active") as StepState,
          title: fo ? `Reactive failover verified · Backup Agent took over` : `Reactive monitoring after Stop`,
          tree: [
            ...(fo?.reactiveTx ? [{ text: "Reactive transaction:", hash: fo.reactiveTx, base: R }] : []),
            ...(fo?.callbackTx ? [{ text: "Reactive Callback Tx:", hash: fo.callbackTx, base: B }] : [{ text: "Reactive is watching for the missed heartbeat." }]),
          ] }] : []),
        { key: "deliver", badge: chainBadge(sp?.src), title: delOk ? "Delivery verified on-chain" : "Delivery verification", detail: delOk ? `Exact ${sp?.amount} USDC Transfer to ${sp?.recipient} verified on the official RPC.` : "The exact USDC Transfer log must be verified before the task can complete.", state: delOk ? "done" : "todo",
          tx: delOk && cp?.delivery?.tx ? [{ hash: cp.delivery.tx, base: SRC, label: "delivery" }] : undefined },
      ];
      steps.splice(0, steps.length, ...directSteps);
    } else {
      steps.splice(work + 1, 0, ...cctpSteps);
    }
    const w = steps[work]!;
    if (transferSpec?.mode !== "DIRECT_TRANSFER") {
      if (!failover) w.title = delivered || refunded ? "Agent finished the bridge" : beats ? "Agent is running the bridge" : "Waking up the agent";
      if (cp || delivered) w.state = "done";
    }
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
  if (!isCctp) {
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
  }

  const cur = steps.filter((x) => x.state === "active" && x.key !== "watch").at(-1)?.key ?? steps.find((x) => x.state === "active")?.key;
  const has = new Set(steps.map((x) => x.key));
  const subs: Partial<Record<string, ActivityItem[]>> = {};
  for (const [k, list] of Object.entries(acts) as [StepKey, ActivityItem[]][]) {
    const target = has.has(k) ? k
      : k === "watch" && has.has("rfail") ? "rfail"
        : k === "deliver" ? has.has("mint") ? "mint" : has.has("refund") ? "refund" : has.has("transfer") ? "transfer" : "work"
          : has.has("transfer") ? "transfer" : "work";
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
  const footLabel = isCctp && settlingWatchdog ? "Settling watchdog fee…" : refunded ? "Refunded" : settled ? "Done" : dispute ? "Rejected" : stalled ? "Stopped" : cur ? `${LIVE[cur] ?? "Working"}…` : "Working…";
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
  const headline = isCctp ? settled ? "Completed On-Chain" : settlingWatchdog ? "Settling watchdog fee…" : refunded ? "Refunded" : s === 3 ? "Delivery verified" : "In progress"
    : refunded ? "Refunded" : settled ? "Complete" : dispute ? "Rejected" : s === 3 ? "Ready for your review" : "In progress";
  const settlementTx = cp?.settle?.verified ? cp.settle.tx : proof?.settledTx;

  async function reject() {
    const text = reason.trim().slice(0, 500);
    if (!text) { setErr("Pick or type a reason first."); return; }
    setBusy(true);
    setErr("");
    try {
      let body: Record<string, unknown>;
      if (profile.id === "testnet") {
        if (!address) throw new Error("Connect the external wallet that owns this Circle Agent Wallet.");
        body = await postCircleExec(profile.agentUrl, address, "reject", { taskId: task.id.toString(), reason: text }, signMessageAsync);
      } else {
        const signature = await signMessageAsync({ message: `SnowMoon Omni: reject delivery of task #${task.id}\nReason: ${text}` });
        const res = await fetch(`${profile.agentUrl}/reports/${task.id}/dispute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature, reason: text }) });
        body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(String(body.error || `agent responded ${res.status}`));
      }
      setRefund((body.refund as RefundStatus | null) ?? null);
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
    if (profile.id === "testnet") {
      if (!address) { setErr("Connect the external wallet that owns this Circle Agent Wallet."); return; }
      setBusy(true);
      try {
        await postCircleExec(profile.agentUrl, address, "accept", { taskId: task.id.toString() }, signMessageAsync);
        await preview.refetch();
      } catch (e) { setErr((e as Error).message.split("\n")[0] ?? "Settle failed"); }
      finally { setBusy(false); }
      return;
    }
    const ok = await tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] });
    if (ok) await preview.refetch();
  }

  return (
    <div ref={ref} className="jr">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13.5px] font-semibold text-ink">Task #{task.id.toString()} · {headline}</span>
          <span className="jr-cap">{isCctp ? transferSpec?.mode === "DIRECT_TRANSFER" ? "Direct USDC transfer" : "Cross-chain USDC bridge" : capabilityById(capability).label}</span>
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
              <div className="jr-title">{x.badge && <Badge id={x.badge} />}{x.title}</div>
              {!!x.tree?.length && (
                <ul className="jr-tree">
                  {x.tree.map((b, i) => (
                    <li key={i} className={b.tone === "warn" ? "is-warn" : undefined}>
                      <span className="jr-branch" aria-hidden="true">{i === x.tree!.length - 1 ? "└─" : "├─"}</span>
                      <span className="min-w-0">
                        {b.text}{b.hash && <> <TxLink hash={b.hash} base={b.base ?? B} /></>}{b.via && <span className="jr-via"> ({b.via})</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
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

      {!isCctp && delivered && pv && !refunded && (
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

      {!isCctp && (delivered || refunded) && <div className="mt-3 flex flex-wrap items-center gap-2">
        {s === 3 && !dispute && (
          <>
            <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => setSheet("preview")}>Preview</button>
            <button className="btn btn-sm btn-pos" disabled={!isClient || !!tx.pending || busy} title={!isClient ? "Connect the wallet that owns this task" : undefined} onClick={() => void accept()}>
              {tx.pending || busy ? "Settling…" : "Accept & Settle"}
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
      {!isCctp && s === 3 && !isClient && !dispute && <p className="mt-2 text-[11px] text-muted-2">Connect the wallet that locked this task to accept or reject.</p>}
      {!isCctp && tx.pending && <p className="mt-2 text-xs text-muted">Confirm in your wallet. Settling pays the FloatPool back first, then the agent…</p>}

      {isCctp && s === 3 && settlingWatchdog && <div className="jr-note mt-3">Settling watchdog fee…</div>}
      {isCctp && settled && (
        <section className="jr-review mt-3">
          <div className="flex flex-wrap items-center gap-2">
            <b>On-Chain Execution Receipt</b>
            <span className="pill pill-on">Completed On-Chain</span>
            {cp?.failover?.callbackTx || failover?.callbackTx ? <span className="pill pill-on">Reactive Failover Verified</span> : null}
          </div>
          <div className="mt-2 text-[13px]"><b>{transferSpec?.amount} USDC</b> · {transferSpec ? `${lbl(transferSpec.src)}${transferSpec.mode === "DIRECT_TRANSFER" ? " · direct transfer" : ` → ${lbl(transferSpec.dst)} · CCTP V2`}` : ""}</div>
          <div className="mt-1 break-all text-[12px]">Recipient: <span className="mono">{transferSpec?.recipient}</span></div>
          <div className="mt-3 grid gap-1.5 text-[12px]">
            {transferSpec?.mode === "CROSS_CHAIN_BRIDGE" && cp?.burn?.verified && cp.burn.tx && <div>Burn Tx · <TxLink hash={cp.burn.tx} base={SRC} /></div>}
            {(cp?.failover?.callbackTx || failover?.callbackTx) && <div>Reactive Callback Tx · <TxLink hash={(cp?.failover?.callbackTx ?? failover?.callbackTx)!} base={B} /></div>}
            {transferSpec?.mode === "CROSS_CHAIN_BRIDGE" && cp?.mint?.verified && cp.mint.tx && <div>Mint Tx · <TxLink hash={cp.mint.tx} base={DST} /></div>}
            {cp?.delivery?.verified && cp.delivery.tx && <div>Delivery Tx · <TxLink hash={cp.delivery.tx} base={transferSpec?.mode === "DIRECT_TRANSFER" ? SRC : DST} /></div>}
            {settlementTx && <div>Watchdog fee settle Tx · <TxLink hash={settlementTx} base={B} /></div>}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button className="btn btn-sm" onClick={() => setSheet("trace")}>Proof</button>
            <button className="btn btn-sm btn-snow" onClick={onNewTask}>New Task</button>
          </div>
        </section>
      )}

      {!isCctp && rejecting && (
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
      {(err || (!isCctp && tx.error)) && <p className="mt-2 text-xs text-neg">{err || tx.error}</p>}
      {sheet === "trace" && transferSpec
        ? <TransferProofSheet spec={transferSpec} proof={proof} checkpoint={cp} onClose={() => setSheet(null)} />
        : sheet && <TaskSheet task={task} initial={sheet} onClose={() => setSheet(null)} />}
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
