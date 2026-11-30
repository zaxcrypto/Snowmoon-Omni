"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useAccount } from "wagmi";
import type { Hex } from "viem";
import { escrowAbi, type Task } from "@/lib/abi";
import { STATUS_LABEL } from "@/lib/config";
import { formatDuration, formatUsdc, shortAddr, shortHash } from "@/lib/format";
import { useChainNow, useProof, useReportPreview, useReviewDuration, useReport, useTasks, useTx, type Proof } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

const STATUS_BADGE = ["badge-accent", "badge-pos", "badge-amber", "badge-amber", "badge-pos", "badge-pos", "badge-neg"];

export function TxLink({ hash, base }: { hash?: string; base: string }) {
  if (!hash) return <span className="mono text-muted-2">pending</span>;
  return (
    <a className="mono tx-link" href={`${base}/tx/${hash}`} target="_blank" rel="noreferrer">
      {shortHash(hash)}
    </a>
  );
}

const OVERDUE = 300;

/** Seconds left until the task's next deadline, and what happens when it passes. */
function countdown(task: Task, now: number) {
  const s = task.status;
  if (s <= 2) {
    const hbLeft = Number(task.lastHeartbeat + task.heartbeatInterval) - now;
    const execLeft = Number(task.executionDeadline) - now;
    // After reassignment only the execution deadline is enforced on the backup.
    if (s === 2 || execLeft < hbLeft) {
      const total = Number(task.executionDeadline - task.createdAt);
      return { label: "Execution deadline", left: execLeft, total, onExpiry: "refund to client" };
    }
    return { label: "Heartbeat window", left: hbLeft, total: Number(task.heartbeatInterval), onExpiry: "failover to backup" };
  }
  if (s === 3) {
    return { label: "Review window", left: Number(task.reviewDeadline) - now, total: 0, onExpiry: "auto-release to agent" };
  }
  return null;
}

export function Countdown({ task, now }: { task: Task; now: number }) {
  const { profile } = useNetwork();
  const reviewTotal = useReviewDuration(task);
  const pv = useReportPreview(task.auditReportURI, task.status === 3 && !!task.auditReportURI).data;
  const c = countdown(task, now);
  if (!c || now === 0) return null;
  if (task.status === 3 && pv?.dispute) {
    const r = pv.refund;
    return (
      <div className="mt-4 flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="text-muted">Rejected by you</span>
        <span className="font-semibold text-ink">
          {r?.state === "paid" ? <>{formatUsdc(BigInt(r.amount))} USDC refunded to you by the agent · <TxLink hash={r.tx} base={profile.basescanUrl} /></> : "Refund pending · the agent sends it automatically"}
        </span>
      </div>
    );
  }
  const total = c.total || reviewTotal || Math.max(c.left, 1);
  const pct = Math.max(0, Math.min(100, (c.left / total) * 100));
  const expired = c.left <= 0;
  const color = expired || pct < 25 ? "var(--neg)" : "var(--ink-2)";
  return (
    <div className="mt-4">
      <div className="mb-1.5 flex items-baseline justify-between text-xs">
        <span className="text-muted">{c.label}</span>
        <span className="num font-semibold" style={{ color }}>
          {!expired ? `${formatDuration(c.left)} left` : -c.left < OVERDUE ? `Time is up · Reactive is sending the ${c.onExpiry}` : `Reactive ${c.onExpiry} overdue by ${formatDuration(-c.left)} · the watchdog may have been offline`}
        </span>
      </div>
      <div className="bar" role="progressbar" aria-label={c.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <span style={{ width: `${pct}%`, backgroundColor: color }} />
      </div>
      {!expired && <div className="mt-1 text-[11px] text-muted-2">On expiry: {c.onExpiry}</div>}
    </div>
  );
}

export function ProofLedger({ proof, loading }: { proof?: Proof; loading: boolean }) {
  const { profile } = useNetwork();
  const reactiveTxs = proof?.loops.map((loop) => loop.reactiveTx).filter((hash): hash is Hex => !!hash) ?? [];
  const callbackTxs = proof?.loops.map((loop) => loop.callbackTx).filter((hash): hash is Hex => !!hash) ?? [];
  if (proof?.escalation?.advanceTx) callbackTxs.push(proof.escalation.advanceTx);
  return (
    <div className="flow mt-4 overflow-x-auto px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-ink">Five-Act Proof Ledger</span>
        <span className="text-[11px] text-muted-2">{profile.baseLabel} → {profile.reactiveLabel} → {profile.baseLabel}</span>
      </div>
      <table className="w-full min-w-[520px] text-left text-xs">
        <thead className="text-muted-2">
          <tr>
            <th className="pb-1.5 pr-3 font-medium">Escrow Lock</th>
            <th className="pb-1.5 pr-3 font-medium">Reactive Tx</th>
            <th className="pb-1.5 pr-3 font-medium">Callback &amp; FloatPool advance</th>
            <th className="pb-1.5 pr-3 font-medium">x402 settlement</th>
            <th className="pb-1.5 font-medium">Waterfall payout</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-line">
            <td className="py-2 pr-3"><TxLink hash={proof?.createdTx} base={profile.basescanUrl} /></td>
            <td className="py-2 pr-3">
              {reactiveTxs.length ? <div className="flex flex-col items-start gap-1">{reactiveTxs.map((hash) => <TxLink key={hash} hash={hash} base={profile.reactscanUrl} />)}</div> : profile.reactiveAddress ? <a className="text-muted underline underline-offset-4" href={`${profile.reactscanUrl}/address/${profile.reactiveAddress}`} target="_blank" rel="noreferrer">view contract</a> : <span className="text-muted-2">{loading ? "Loading…" : "Pending"}</span>}
            </td>
            <td className="py-2 pr-3">
              {callbackTxs.length ? <div className="flex flex-col items-start gap-1">{callbackTxs.map((hash) => <TxLink key={hash} hash={hash} base={profile.basescanUrl} />)}</div> : <span className="text-muted-2">{loading ? "Loading…" : "Pending"}</span>}
            </td>
            <td className="py-2 pr-3"><TxLink hash={proof?.escalation?.specialistTx} base={profile.basescanUrl} /></td>
            <td className="py-2"><TxLink hash={proof?.escalation?.repayTx ?? proof?.settledTx} base={profile.basescanUrl} /></td>
          </tr>
        </tbody>
      </table>
      {!!proof?.loops?.length && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
          {proof.loops.filter((l) => l.latency).map((l, i) => (
            <span key={i} className="inline-flex items-center gap-1.5 text-[11px] text-muted">
              <span className="font-semibold text-ink-2">{l.kind === "autoRelease" ? "Trustless Auto-Settlement" : "Failover"}:</span>
              <span className="num">origin→react {l.latency!.originToReactSec}s</span>
              <span aria-hidden>·</span>
              <span className="num">react→callback {l.latency!.reactToCallbackSec}s</span>
              <span aria-hidden>·</span>
              <span className="num">total loop {l.latency!.totalReactiveLoopSec}s</span>
            </span>
          ))}
        </div>
      )}
      {proof && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-2 text-[11px] text-muted">
          <span>Created: <TxLink hash={proof.createdTx} base={profile.basescanUrl} /></span>
          <span className="num">Heartbeats: {proof.heartbeats}</span>
          {proof.submittedTx && <span>Submitted: <TxLink hash={proof.submittedTx} base={profile.basescanUrl} /></span>}
          {!!proof.mcp?.length && (
            <span className="basis-full min-w-0">
              {proof.mcp.map((t) => (
                <span key={`${t.tool}-${t.at}`} className="proof-mcp-line block">
                  Reactive MCP · {t.tool}{t.label ? ` (${t.label})` : ""}: <span className={/OK|REACTED|DELIVERED/.test(t.verdict) ? "text-pos" : "text-neg"}>{t.verdict}</span> — {t.summary}
                </span>
              ))}
            </span>
          )}
          {proof.reactiveLookupFailed && <span className="text-muted-2">Reactive RPC lookup failed; use the contract link.</span>}
          {proof.execution && (
            <span>
              Primary: {proof.execution.engine === "near-ai" ? "NEAR AI" : proof.execution.engine === "gemini-fallback" ? "Gemini fallback" : "Local fallback"}
              {" · "}{proof.execution.model}{" · "}{proof.execution.attested ? "attested" : "not attested"}
            </span>
          )}
          {proof.escalation?.specialistModel && (
            <span>Specialist: {proof.escalation.specialistProvider ?? "provider unavailable"} · {proof.escalation.specialistModel}</span>
          )}
          {!!proof.escalation?.specialistFallbacks?.length && (
            <span>Specialist fallbacks: {proof.escalation.specialistFallbacks.map((item) => `${item.model}: ${item.reason}`).join("; ")}</span>
          )}
        </div>
      )}
    </div>
  );
}

export function Report({ uri }: { uri: string }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading, error } = useReport(uri, open);
  const fetchable = /^https?:\/\//.test(uri);
  return (
    <div className="mt-4">
      <button className="btn btn-sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? "Hide audit report" : "View audit report"}
      </button>
      {open && (
        <div className="flow mt-3 max-h-[520px] overflow-auto px-5 py-4">
          {!fetchable && <p className="mono break-all text-muted">{uri}</p>}
          {isLoading && <p className="text-xs text-muted">Loading report…</p>}
          {error && <p className="text-xs text-neg">Could not load the report: {(error as Error).message}. URI: <span className="mono break-all">{uri}</span></p>}
          {data && (
            <>
              {data.verified !== null && (
                <span className={`badge mb-3 ${data.verified ? "badge-pos" : "badge-neg"}`}>
                  {data.verified ? "SHA-256 matches on-chain URI" : "SHA-256 mismatch: report differs from on-chain hash"}
                </span>
              )}
              <div className="report"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.markdown}</ReactMarkdown></div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function TaskCard({ task, now }: { task: Task; now: number }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const tx = useTx();
  const { data: proof, isLoading } = useProof(task);
  const [showCode, setShowCode] = useState(false);

  const reassigned = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const activeAgent = reassigned ? task.backupAgent : task.primaryAgent;
  const isClient = !!address && address.toLowerCase() === task.client.toLowerCase();
  const tier = profile.tiers[task.tier] ?? profile.tiers[0];

  return (
    <article className="card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold text-ink">Audit #{task.id.toString()}</h3>
            <span className={`badge ${STATUS_BADGE[task.status]}`}>
              
              {STATUS_LABEL[task.status]}
            </span>
            <span className="badge">{tier.label}</span>
          </div>
          <div className="mt-1.5 text-xs text-muted">
            Client <span className="mono">{shortAddr(task.client)}</span>
            {isClient && <span className="text-muted-2"> (you)</span>}
          </div>
        </div>
        <div className="text-right">
          <div className="stat-value !mt-0 !text-[22px]">{formatUsdc(task.budget)} <span className="text-sm text-muted">USDC</span></div>
          <div className="text-[11px] text-muted-2">{task.status >= 4 ? (task.status === 6 ? "refunded to client" : "paid to agent") : "locked in escrow"}</div>
        </div>
      </div>

      <div className="mt-4 grid gap-2.5 sm:grid-cols-2">
        {[
          { name: "Primary agent", addr: task.primaryAgent, active: !reassigned, dead: reassigned },
          { name: "Backup agent", addr: task.backupAgent, active: reassigned, dead: false },
        ].map((a) => (
          <div key={a.name} className="flow flex items-center justify-between gap-2 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-xs text-muted">{a.name}</div>
              <div className="mono truncate text-ink-2">{/^0x0+$/.test(a.addr) ? "none" : shortAddr(a.addr)}</div>
            </div>
            {a.active ? <span className="badge badge-pos">Active</span> : a.dead ? <span className="badge badge-neg">Replaced</span> : <span className="badge">Standby</span>}
          </div>
        ))}
      </div>

      <Countdown task={task} now={now} />

      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        {task.status === 3 && (
          <button
            className="btn btn-pos"
            disabled={!isClient || !!tx.pending}
            title={!isClient ? "Only the client who created this audit can approve it" : undefined}
            onClick={() => tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] })}
          >
            {tx.pending ? "Paying…" : `Approve & Pay ${formatUsdc(task.budget)} USDC`}
          </button>
        )}
        <button className="btn btn-sm" aria-expanded={showCode} onClick={() => setShowCode((s) => !s)}>
          {showCode ? "Hide target code" : "View target code"}
        </button>
        {task.status === 3 && !isClient && <span className="text-xs text-muted-2">Waiting for {shortAddr(task.client)} to approve</span>}
        {tx.error && <span className="text-xs text-neg">{tx.error}</span>}
      </div>
      {showCode && (
        <pre className="flow mono mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words px-4 py-3 text-ink-2">{task.targetCodeOrSpec}</pre>
      )}

      {task.auditReportURI && <Report uri={task.auditReportURI} />}
      <ProofLedger proof={proof} loading={isLoading} />
      <div className="mt-2 text-[11px] text-muted-2">
        {task.status === 4 || task.status === 5 ? (
          <>Paid out to <span className="mono">{shortAddr(activeAgent)}</span></>
        ) : task.status === 6 ? (
          <>Refunded to client <span className="mono">{shortAddr(task.client)}</span></>
        ) : (
          <>Pays out to the active agent <span className="mono">{shortAddr(activeAgent)}</span> on approval</>
        )}
      </div>
    </article>
  );
}

export function TaskBoard() {
  const { profile } = useNetwork();
  const { data, isLoading, error } = useTasks();
  const now = useChainNow();
  const { isConnected } = useAccount();
  const tick = useTx();

  return (
    <section className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 px-1">
        <div>
          <h2 className="text-base font-semibold text-ink">Live Task Board</h2>
          <p className="text-xs text-muted-2">{data ? `${data.count} audit${data.count === 1 ? "" : "s"} on-chain · refreshes every 3s` : `Reading ${profile.baseLabel}…`}</p>
        </div>
        <div className="flex items-center gap-2.5">
          {tick.error && <span className="text-xs text-neg">{tick.error}</span>}
          <button
            className="btn btn-sm"
            disabled={!profile.escrowAddress || !isConnected || !!tick.pending}
            title="Emits HeartbeatTick so Reactive Network re-checks every timer immediately"
            onClick={() => tick.send("tick", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "triggerTick" })}
          >
            {tick.pending ? "Sending tick…" : "Send Wake-Up Tick"}
          </button>
        </div>
      </div>

      {!profile.escrowAddress ? (
        <div className="card text-sm text-muted">Escrow address is not configured for this profile.</div>
      ) : error ? (
        <div className="card text-sm text-neg">Could not read the escrow: {(error as Error).message.split("\n")[0]}</div>
      ) : isLoading ? (
        <div className="card text-sm text-muted">Loading audits…</div>
      ) : !data?.tasks.length ? (
        <div className="card text-sm text-muted">No audits yet. {profile.canMint ? "Mint Test USDC" : "Fund your wallet with USDC"} and create the first one.</div>
      ) : (
        <div className="space-y-4">
          {data.tasks.map((t) => <TaskCard key={t.id.toString()} task={t} now={now} />)}
        </div>
      )}
    </section>
  );
}
