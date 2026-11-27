"use client";

import { CircleWalletPanel } from "./CircleWallet";
import { useState } from "react";

import { useAccount } from "wagmi";
import { escrowAbi } from "@/lib/abi";
import { capabilityById, describeSpec, parseTransferSpec } from "@/lib/capabilities";
import { formatUsdc, shortAddr } from "@/lib/format";
import { useAgentControl, useAgentStatus, useChainNow, useProof, useReactiveMcp, useTasks, useTx, type Proof } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { Drawer, ReportBody, STATE, TaskSheet, useDrawer } from "./AuditsLedger";
import { Icon } from "./Icons";
import { PinnedTask } from "./PinnedTask";
import { Countdown, ProofLedger, TxLink } from "./TaskBoard";
import { Terminal } from "./Terminal";
import type { Task } from "@/lib/abi";

function Dot({ tone }: { tone: "pos" | "neg" | "amber" | "muted" }) {
  return <span className={`ops-dot is-${tone}`} aria-hidden />;
}

function Kv({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="ops-row">
      <span className="ops-k">{k}</span>
      <div className="ops-v">{children}</div>
    </div>
  );
}

function WorkforceOps({ task }: { task?: Task }) {
  const { profile } = useNetwork();
  const { data, isError } = useAgentStatus();
  const control = useAgentControl();
  const force = useAgentControl();
  const crash = useAgentControl();
  const { isConnected } = useAccount();
  const tick = useTx();
  const mcp = useReactiveMcp();
  const rc = mcp.data?.current;
  const reachable = !!data && !isError;
  const working = (role: string) => (data?.activeTasks ?? []).filter((j) => j.role === role).map((j) => j.taskId);
  const row = (name: string, addr: string | undefined, alive: boolean | null) => (
    <Kv k={name}>
      <span className="ops-stack">
        <span className="mono text-ink-2">{shortAddr(addr)}</span>
        {addr && (() => {
          const health = addr.toLowerCase() === data?.agentDetails?.primary.address.toLowerCase()
            ? data.agentDetails.primary : data?.agentDetails?.backup;
          return health && <span className={health.quarantined ? "text-neg" : health.strikes > 0 ? "text-muted" : "text-pos"}>
            {health.quarantined ? "Quarantined" : `Strikes: ${health.strikes}/2`}
          </span>;
        })()}
        <span className="ops-status">
          <Dot tone={alive === null ? "muted" : alive ? "pos" : "neg"} />
          <span className={alive === false ? "text-neg" : "text-ink-2"}>{alive === null ? "Unknown" : alive ? "Online" : "Offline"}</span>
          <span className="text-muted-2">· {working(name.startsWith("Primary") ? "primary" : "backup").length ? `auditing #${working(name.startsWith("Primary") ? "primary" : "backup").join(", #")}` : "idle"}</span>
        </span>
      </span>
    </Kv>
  );
  return (
    <section className="ops-card">
      <div className="ops-head">
        <span className="ops-title">Workforce</span>
        <span className="text-[11px] text-muted-2">{reachable ? (data.ai?.engine === "near-ai" ? "NEAR AI" : "Local engine") : `unreachable · ${profile.agentUrl.replace(/^https?:\/\//, "")}`}</span>
      </div>
      {row("Primary agent", data?.agents?.primary ?? profile.primaryAgent, reachable ? data.primaryAlive : null)}
      {row("Backup agent", data?.agents?.backup ?? profile.backupAgent, reachable ? data.backupAlive : null)}
      <Kv k="x402 specialist">
        <span className="ops-stack">
          <span className="mono text-ink-2">{data?.specialist ? shortAddr(data.specialist) : "not configured"}</span>
          <span className="text-muted-2">Deep reasoning · paid per hire in USDC (EIP-3009) · {data?.forceSpecialist ? <span className="text-pos">force on</span> : "auto on failed verification"}</span>
        </span>
      </Kv>
      <Kv k="Reactive MCP">
        <span className="ops-stack">
          <span className="ops-status">
            <Dot tone={mcp.isLoading ? "muted" : rc && !rc.error ? (rc.inDebt ? "amber" : "pos") : "neg"} />
            <span className="text-ink-2">Reactive MCP · {mcp.isLoading ? "Checking…" : rc && !rc.error ? "Connected" : "Unreachable"}</span>
          </span>
          {rc && !rc.error && (
            <span className="text-muted-2">
              {rc.balanceReact} REACT · {rc.inDebt ? <span className="text-neg">in debt</span> : "no debt"} · {rc.activeSubscriptions}/{rc.totalSubscriptions} subscriptions active · {rc.network === "mainnet" ? "Reactive 1597" : "Lasna 5318007"}
            </span>
          )}
        </span>
      </Kv>
      {data?.cctp?.enabled && (
        <Kv k="Circle wallet">
          <CircleWalletPanel compact />
        </Kv>
      )}
      <Kv k="Circuit breaker">
        <span className={data?.circuitBreaker?.tripped ? "text-neg" : "text-pos"}>
          {data?.circuitBreaker?.tripped ? "Tripped" : "Armed"}
        </span>
        <span className="text-muted-2"> · </span>
        <span className={data?.circuitBreaker?.paused ? "text-neg" : "text-muted"}>
          {data?.circuitBreaker?.paused ? "Advances paused" : "Advances active"}
        </span>
      </Kv>
      <div className="ops-actions">
        {data?.agentDetails?.primary?.quarantined ? (
          <button
            className="ops-btn"
            disabled={!isConnected || !profile.escrowAddress || !!tick.pending}
            title="Sends reviveAgent(primary) from your connected wallet — only the escrow admin wallet succeeds"
            onClick={async () => {
              const agent = data.agentDetails!.primary.address;
              const hash = await tick.send("revive", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "reviveAgent", args: [agent] });
              if (hash) control.call("revive-primary");
            }}
          >
            {tick.pending ? "Reviving on-chain…" : "Revive On-Chain (admin)"}
          </button>
        ) : reachable && !data.primaryAlive ? (
          <button className="ops-btn" disabled={control.pending} onClick={() => control.call("revive-primary")}>
            {control.pending ? "Reviving…" : "Revive Primary AI"}
          </button>
        ) : (
          <button className="ops-btn danger" disabled={!reachable || control.pending} onClick={() => control.call("kill-primary")}>
            {control.pending ? "Killing…" : "Kill Primary AI Agent"}
          </button>
        )}
        <button
          className={`ops-btn ${data?.forceSpecialist ? "armed" : ""}`}
          disabled={!reachable || force.pending}
          aria-pressed={!!data?.forceSpecialist}
          title={task && task.status <= 2 ? "Trigger one-shot escalation for the selected active task" : "Toggle force-specialist mode for future deliverables"}
          onClick={() => force.call("demo/escalate", task && task.status <= 2 ? { taskId: task.id.toString() } : undefined)}
        >
          {force.pending ? "Updating…" : data?.forceSpecialist ? "Force Specialist: On" : "Trigger Escalation / Force Specialist"}
        </button>
        {data?.cctp?.enabled && (
          <button
            className={`ops-btn ${data.cctp.crashAfterBurn ? "armed" : ""}`}
            disabled={!reachable || crash.pending}
            aria-pressed={data.cctp.crashAfterBurn}
            title="The Primary Agent halts right after its next verified CCTP burn, before minting. Reactive detects the missed heartbeat and fails over to the Backup Agent, which finishes from the checkpoint."
            onClick={() => crash.call("demo/crash-after-burn", { enabled: !data.cctp!.crashAfterBurn })}
          >
            {crash.pending ? "Updating…" : data.cctp.crashAfterBurn ? "Mid-Bridge Crash: Armed" : "Simulate Mid-Bridge Crash (Post-Burn)"}
          </button>
        )}
        <button
          className="ops-btn"
          disabled={!profile.escrowAddress || !isConnected || !!tick.pending}
          title="Emits HeartbeatTick so Reactive Network re-checks every timer immediately"
          onClick={() => tick.send("tick", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "triggerTick" })}
        >
          {tick.pending ? "Sending tick…" : "Send Wake-Up Tick"}
        </button>
        {(control.error || force.error || crash.error || tick.error) && <span className="text-[11px] text-neg">{control.error || force.error || crash.error || tick.error}</span>}
      </div>
    </section>
  );
}

function TaskStatus({ task, failedOver }: { task: Task; failedOver: boolean }) {
  const live = task.status <= 2;
  return (
    <span className="ops-status">
      <Dot tone={live ? "pos" : task.status === 3 ? "amber" : task.status === 6 ? "neg" : "muted"} />
      {failedOver && task.status <= 1 ? "Failed Over" : STATE[task.status]}
    </span>
  );
}

function EscalationProofView({ proof }: { proof: Proof }) {
  const { profile } = useNetwork();
  const e = proof.escalation!;
  const loop = proof.loops.find((l) => l.kind === "escalation");
  const usdc = (v?: string) => (v ? `${formatUsdc(BigInt(v))} USDC` : "");
  return (
    <>
      <div className="ops-subhead"><span>Escalation · FloatPool · x402 specialist</span></div>
      <Kv k="Trigger"><span className="text-ink-2">{e.reason ?? "requested"}</span></Kv>
      <Kv k="Origin"><span className="text-muted-2">EscalationRequested · {profile.baseLabel} </span><TxLink hash={e.requestTx ?? loop?.originTx} base={profile.basescanUrl} /></Kv>
      <Kv k="Reactive"><span className="text-muted-2">{profile.reactiveLabel} dispatch </span><TxLink hash={loop?.reactiveTx} base={profile.reactscanUrl} /></Kv>
      <Kv k="Advance">
        {e.declined ? <span className="text-neg">declined by pool </span> : <span className="text-ink-2">{usdc(e.principal)} {e.fee ? `(fee ${usdc(e.fee)}) ` : ""}</span>}
        <TxLink hash={e.advanceTx ?? loop?.callbackTx} base={profile.basescanUrl} />
      </Kv>
      <Kv k="x402 hire"><span className="text-ink-2">{usdc(e.specialistAmount)} </span><TxLink hash={e.specialistTx} base={profile.basescanUrl} /></Kv>
      {e.specialistModel && <Kv k="Specialist model"><span className="text-ink-2">{e.specialistProvider ?? "provider unavailable"} · {e.specialistModel}</span></Kv>}
      {!!e.specialistFallbacks?.length && (
        <Kv k="Specialist fallbacks">
          <span className="text-muted">
            {e.specialistFallbacks.map((fallback) => `${fallback.model}: ${fallback.reason}`).join("; ")}
          </span>
        </Kv>
      )}
      <Kv k="Waterfall">
        {e.repaid ? (
          <span className="text-ink-2">pool repaid {usdc(e.repaid)} first · worker net {usdc(e.agentNet)} </span>
        ) : (
          <span className="text-muted-2">pool is repaid first when the client settles </span>
        )}
        {e.repayTx && <TxLink hash={e.repayTx} base={profile.basescanUrl} />}
      </Kv>
    </>
  );
}

function Deliverable({ task }: { task: Task }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const now = useChainNow();
  const tx = useTx();
  const { data: agent } = useAgentStatus();
  const { data: proof, isLoading } = useProof(task);
  const modal = useDrawer();
  const spec = describeSpec(task.targetCodeOrSpec);
  const transfer = parseTransferSpec(task.targetCodeOrSpec);
  const cap = capabilityById(spec.capability);
  const taskType = transfer?.mode === "DIRECT_TRANSFER" ? "Direct Transfer" : transfer ? "Cross-Chain Bridge" : cap.label;
  const failedOver = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const job = [...(agent?.activeTasks ?? []), ...(agent?.recentTasks ?? [])].find((j) => j.taskId === task.id.toString());
  const execution = proof?.execution ?? (job?.engine && job.model ? { engine: job.engine, model: job.model, attested: job.attested === true } : undefined);
  const isClient = !!address && address.toLowerCase() === task.client.toLowerCase();
  const tier = profile.tiers[task.tier] ?? profile.tiers[0];

  return (
    <section className="ops-card">
      <div className="ops-head">
        <span className="ops-title max-w-[260px] truncate" title={spec.title}>{spec.title}</span>
        <TaskStatus task={task} failedOver={failedOver} />
      </div>
      <Kv k="Task">
        <span className="mono text-ink-2">#{task.id.toString()}</span>
        <span className="text-muted-2"> · {taskType} · {tier.label}</span>
      </Kv>
      <Kv k="Escrowed">
        <span className="text-ink-2">{formatUsdc(task.budget)} USDC</span>
      </Kv>
      <Kv k="Worker">
        <span className="ops-stack">
          <span className="ops-status">
            <Dot tone={failedOver ? "amber" : "pos"} />
            <span className="text-ink-2">{failedOver ? "Primary → Backup" : "Primary"}</span>
          </span>
          <span className="mono text-muted-2">{shortAddr(failedOver ? task.backupAgent : task.primaryAgent)}</span>
          {job && <span className="text-[11px] text-ink-2">{job.phase === "submitting" ? "submitting on-chain" : `executing · ${job.heartbeats} heartbeat${job.heartbeats === 1 ? "" : "s"}`}</span>}
        </span>
      </Kv>
      <Kv k="Primary engine">
        <span className="text-ink-2">
          {execution
            ? `${execution.engine === "near-ai" ? "NEAR AI" : execution.engine === "gemini-fallback" ? "Gemini fallback" : "Local fallback"} · ${execution.model} · ${execution.attested ? "attested" : "not attested"}`
            : "pending"}
        </span>
      </Kv>
      <Countdown task={task} now={now} />

      {task.status === 3 && (
        <div className="ops-actions">
          <button
            className="ops-btn"
            disabled={!isClient || !!tx.pending}
            title={!isClient ? "Only the client who created this task can approve it" : undefined}
            onClick={() => tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] })}
          >
            {tx.pending ? "Paying…" : `Approve & Pay ${formatUsdc(task.budget)} USDC`}
          </button>
          <span className="text-[11px] text-muted-2">
            {proof?.escalation?.principal && !proof.escalation.repaid
              ? `FloatPool is repaid ${formatUsdc(BigInt(proof.escalation.principal) + BigInt(proof.escalation.fee ?? 0))} USDC first; the rest goes to the worker.`
              : "Auto-releases when the review window ends."}
          </span>
        </div>
      )}
      {task.status === 5 && <p className="ops-note text-pos">Auto-released to the worker by the Reactive review-timeout callback.</p>}
      {task.status === 4 && <p className="ops-note text-pos">Approved by the client and paid out.</p>}
      {tx.error && <p className="ops-note text-neg">{tx.error}</p>}

      <div className="ops-subhead">
        <span>Final deliverable</span>
        {task.auditReportURI && <button className="ops-link" onClick={() => modal.open(task, "report")}>Full screen ↗</button>}
      </div>
      {task.auditReportURI ? (
        <div className="ops-report"><ReportBody uri={task.auditReportURI} /></div>
      ) : (
        <p className="ops-note">Appears when the active worker submits it on-chain.</p>
      )}

      <div className="ops-subhead"><span>3-Tx proof · Origin → Reactive → Callback</span></div>
      <ProofLedger proof={proof} loading={isLoading} />
      {proof?.createdTx && <div className="ops-note">Escrow lock: <TxLink hash={proof.createdTx} base={profile.basescanUrl} /></div>}
      {proof?.escalation && <EscalationProofView proof={proof} />}
      {modal.state && <Drawer task={task} mode={modal.state.mode} onClose={modal.close} />}
    </section>
  );
}

export function TerminalDrawer({
  open, wide, onClose, onToggleWide, focusId, onFocus,
}: { open: boolean; wide: boolean; onClose: () => void; onToggleWide: () => void; focusId: bigint | null; onFocus: (id: bigint) => void }) {
  const { data } = useTasks();
  const { address } = useAccount();
  const { profile } = useNetwork();
  const [opsOpen, setOpsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [sheetId, setSheetId] = useState<bigint | null>(null);
  const tasks = data?.tasks ?? [];
  const saved = typeof window === "undefined" ? null : window.localStorage.getItem(`snowmoon:pinned:${profile.id}`);
  const savedId = saved && /^\d+$/.test(saved) ? BigInt(saved) : null;
  const clientTask = address
    ? tasks.filter((item) => item.client.toLowerCase() === address.toLowerCase()).sort((a, b) => a.id === b.id ? 0 : a.id > b.id ? -1 : 1)[0]
    : undefined;
  const task = tasks.find((item) => item.id === focusId)
    ?? tasks.find((item) => item.id === savedId)
    ?? clientTask
    ?? tasks[0];
  const pinTask = (id: bigint) => {
    window.localStorage.setItem(`snowmoon:pinned:${profile.id}`, id.toString());
    onFocus(id);
  };
  const q = query.trim().toLowerCase();
  const shown = (q ? tasks.filter((t) => t.id.toString().includes(q) || describeSpec(t.targetCodeOrSpec).title.toLowerCase().includes(q)) : tasks).slice(0, 60);
  const sheetTask = sheetId !== null ? tasks.find((t) => t.id === sheetId) : undefined;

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
        {task && <PinnedTask task={task} />}
        <div className="ops-card !px-0 !pb-1">
          <div className="flex items-center gap-2 px-3.5 pt-2.5">
            <span className="ops-k">Tasks · {tasks.length}</span>
            {searchOpen ? (
              <input className="field flex-1 !rounded-lg !py-1 !text-xs" placeholder="Search #id or title…" value={query} onChange={(e) => setQuery(e.target.value)} onBlur={() => { if (!query.trim()) setSearchOpen(false); }} autoFocus aria-label="Search tasks" />
            ) : (
              <button type="button" className="icon-btn ml-auto" onClick={() => setSearchOpen(true)} title="Search tasks" aria-label="Search tasks"><Icon name="search" size={14} /></button>
            )}
          </div>
          {tasks.length === 0 ? (
            <p className="px-3.5 py-2 text-xs text-muted-2">No tasks yet. Create one from the composer.</p>
          ) : shown.length === 0 ? (
            <p className="px-3.5 py-2 text-xs text-muted-2">No task matches &ldquo;{query}&rdquo;.</p>
          ) : (
            <div className="mini-ledger">
              {shown.map((t) => (
                <button key={t.id.toString()} type="button" className="mini-ledger-row" onClick={() => { pinTask(t.id); setSheetId(t.id); }} title="Open task details">
                  <span className="truncate text-left flex-1">#{t.id.toString()} · {describeSpec(t.targetCodeOrSpec).title}</span>
                  <span className="mono mini-ledger-amt">{formatUsdc(t.budget)}</span>
                  <span className="mini-ledger-state">{STATE[t.status]}</span>
                  <span className="mini-ledger-go"><Icon name="chevron" size={13} /></span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="button" className="ops-toggle" onClick={() => setOpsOpen((v) => !v)} aria-expanded={opsOpen}>
          <span>Workforce · controls</span>
          <span className={`chev ${opsOpen ? "is-open" : ""}`}><Icon name="chevron" size={14} /></span>
        </button>
        {opsOpen && <div className="ops-reveal"><WorkforceOps task={task} /></div>}
      </div>
      {sheetTask && <TaskSheet task={sheetTask} onClose={() => setSheetId(null)} />}
    </aside>
  );
}
