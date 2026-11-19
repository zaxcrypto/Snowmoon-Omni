"use client";

import { useAccount } from "wagmi";
import { escrowAbi } from "@/lib/abi";
import { capabilityById, describeSpec } from "@/lib/capabilities";
import { BASESCAN, BASE_SEPOLIA_ID, ESCROW_ADDRESS, TIERS } from "@/lib/config";
import { formatUsdc, shortAddr } from "@/lib/format";
import { useAgentStatus, useChainNow, useProof, useTasks, useTx } from "@/lib/hooks";
import { Drawer, ReportBody, STATE, useDrawer } from "./AuditsLedger";
import { Icon } from "./Icons";
import { Countdown, ProofLedger, TxLink } from "./TaskBoard";
import { Terminal } from "./Terminal";
import { WorkforceStrip } from "./WorkforceStrip";
import type { Task } from "@/lib/abi";

const STATE_BADGE = ["badge-accent", "badge-accent", "badge-amber", "badge-amber", "badge-pos", "badge-pos", "badge-neg"];

function Deliverable({ task }: { task: Task }) {
  const { address, chainId } = useAccount();
  const now = useChainNow();
  const tx = useTx();
  const { data: agent } = useAgentStatus();
  const { data: proof, isLoading } = useProof(task);
  const modal = useDrawer();
  const spec = describeSpec(task.targetCodeOrSpec);
  const cap = capabilityById(spec.capability);
  const failedOver = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const job = agent?.activeTasks?.find((j) => j.taskId === task.id.toString());
  const isClient = !!address && address.toLowerCase() === task.client.toLowerCase();
  const tier = TIERS[task.tier] ?? TIERS[0];

  return (
    <section className="card !px-5 !py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13.5px] font-semibold text-ink" title={spec.title}>{spec.title}</div>
          <div className="mono text-[11px] text-muted-2">#{task.id.toString()} · {cap.label} · {formatUsdc(task.budget)} USDC · {tier.label}</div>
        </div>
        <span className={`badge ${STATE_BADGE[task.status]}`}>
          {task.status <= 2 && <span className="dot dot-live" />}
          {failedOver && task.status <= 1 ? "Failed Over" : STATE[task.status]}
        </span>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <span className={`badge ${failedOver ? "badge-amber" : ""}`}>{failedOver ? "Primary → Backup" : "Primary"}</span>
        <span className="mono">{shortAddr(failedOver ? task.backupAgent : task.primaryAgent)}</span>
        {job && <span className="text-ink-2">· {job.role === "primary" ? "Primary" : "Backup"} {job.phase === "submitting" ? "submitting on-chain" : `executing (${job.heartbeats} heartbeat${job.heartbeats === 1 ? "" : "s"})`}</span>}
      </div>
      <Countdown task={task} now={now} />

      {task.status === 3 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            className="btn btn-sm btn-pos"
            disabled={!isClient || chainId !== BASE_SEPOLIA_ID || !!tx.pending}
            title={!isClient ? "Only the client who created this task can approve it" : undefined}
            onClick={() => tx.send("approve", { address: ESCROW_ADDRESS!, abi: escrowAbi, functionName: "approveWork", args: [task.id] })}
          >
            {tx.pending ? "Paying…" : `Approve & Pay ${formatUsdc(task.budget)} USDC`}
          </button>
          <span className="text-[11px] text-muted-2">Otherwise Reactive auto-releases it when the review window ends.</span>
        </div>
      )}
      {task.status === 5 && <p className="mt-3 text-xs text-[color:var(--pos)]">Auto-released to the worker by the Reactive review-timeout callback.</p>}
      {task.status === 4 && <p className="mt-3 text-xs text-[color:var(--pos)]">Approved by the client and paid out.</p>}
      {tx.error && <p className="mt-1.5 text-xs text-neg">{tx.error}</p>}

      {task.auditReportURI ? (
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-2">Final deliverable</span>
            <button className="btn btn-sm" onClick={() => modal.open(task, "report")}><Icon name="expand" size={12} /> Full screen</button>
          </div>
          <div className="flow max-h-[420px] overflow-auto px-4 py-3"><ReportBody uri={task.auditReportURI} /></div>
        </div>
      ) : (
        <p className="mt-4 text-xs text-muted-2">The deliverable appears here as soon as the active worker submits it on-chain.</p>
      )}

      <div className="mt-4">
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-2">3-Tx proof · Origin → Reactive → Callback</div>
        <ProofLedger proof={proof} loading={isLoading} />
        {proof?.createdTx && <div className="mt-1 text-[11px] text-muted-2">Escrow lock: <TxLink hash={proof.createdTx} base={BASESCAN} /></div>}
      </div>
      {modal.state && <Drawer task={task} mode={modal.state.mode} onClose={modal.close} />}
    </section>
  );
}

export function TerminalDrawer({
  open, wide, onClose, onToggleWide, focusId, onFocus,
}: { open: boolean; wide: boolean; onClose: () => void; onToggleWide: () => void; focusId: bigint | null; onFocus: (id: bigint) => void }) {
  const { data } = useTasks();
  const tasks = data?.tasks ?? [];
  const task = tasks.find((t) => t.id === focusId) ?? tasks[0];

  return (
    <aside className={`term-drawer ${open ? "open" : ""} ${wide ? "wide" : ""}`} aria-hidden={!open} aria-label="Live agent terminal">
      <div className="term-drawer-head">
        <span className="text-[13px] font-semibold text-ink">Live Execution</span>
        <div className="flex items-center gap-1.5">
          <button className="icon-btn" onClick={onToggleWide} title={wide ? "Collapse width" : "Expand width"} aria-label={wide ? "Collapse drawer" : "Expand drawer"}><Icon name={wide ? "shrink" : "expand"} size={15} /></button>
          <button className="icon-btn" onClick={onClose} title="Close terminal" aria-label="Close terminal"><Icon name="close" size={16} /></button>
        </div>
      </div>
      <div className="term-drawer-body">
        <Terminal />
        <WorkforceStrip />
        {tasks.length > 0 && (
          <div className="flex items-center gap-2">
            <label htmlFor="focus-task" className="text-[11px] font-semibold uppercase tracking-wide text-muted-2">Task</label>
            <select id="focus-task" className="field !w-auto flex-1 !rounded-full !py-1.5 !text-xs" value={task?.id.toString() ?? ""} onChange={(e) => onFocus(BigInt(e.target.value))}>
              {tasks.map((t) => <option key={t.id.toString()} value={t.id.toString()}>#{t.id.toString()} · {describeSpec(t.targetCodeOrSpec).title.slice(0, 40)} · {STATE[t.status]}</option>)}
            </select>
          </div>
        )}
        {task ? <Deliverable key={task.id.toString()} task={task} /> : <p className="px-1 text-xs text-muted-2">No tasks yet. Create one from the composer.</p>}
      </div>
    </aside>
  );
}
