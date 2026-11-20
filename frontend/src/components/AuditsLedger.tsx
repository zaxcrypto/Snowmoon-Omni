"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useAccount } from "wagmi";
import { escrowAbi, type Task } from "@/lib/abi";
import { capabilityById, describeSpec } from "@/lib/capabilities";
import { formatUsdc, shortAddr } from "@/lib/format";
import { useChainNow, useProof, useReport, useTasks, useTx } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { Countdown, ProofLedger, TxLink } from "./TaskBoard";

export const STATE = ["Working", "Working", "Failed Over", "Submitted", "Settled", "Auto-Released", "Refunded"] as const;
const STATE_BADGE = ["badge-accent", "badge-accent", "badge-amber", "badge-amber", "badge-pos", "badge-pos", "badge-neg"];

type DrawerMode = "report" | "proof";

export function ReportBody({ uri }: { uri: string }) {
  const { data, isLoading, error } = useReport(uri, true);
  if (!/^https?:\/\//.test(uri)) return <p className="mono break-all text-muted">{uri}</p>;
  if (isLoading) return <p className="text-xs text-muted">Loading report…</p>;
  if (error) return <p className="text-xs text-neg">Could not load the report: {(error as Error).message}</p>;
  if (!data) return null;
  return (
    <>
      {data.verified !== null && (
        <span className={`badge mb-3 ${data.verified ? "badge-pos" : "badge-neg"}`}>
          {data.verified ? "SHA-256 matches on-chain URI" : "SHA-256 mismatch: report differs from on-chain hash"}
        </span>
      )}
      <div className="report"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.markdown}</ReactMarkdown></div>
    </>
  );
}

function ProofBody({ task }: { task: Task }) {
  const { profile } = useNetwork();
  const { data: proof, isLoading } = useProof(task);
  const now = useChainNow();
  return (
    <>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {[
          { k: "Client", v: shortAddr(task.client) },
          { k: "Budget", v: `${formatUsdc(task.budget)} USDC · ${(profile.tiers[task.tier] ?? profile.tiers[0]).label}` },
          { k: "Primary agent", v: shortAddr(task.primaryAgent) },
          { k: "Backup agent", v: /^0x0+$/.test(task.backupAgent) ? "none" : shortAddr(task.backupAgent) },
        ].map((r) => (
          <div key={r.k} className="flow px-3.5 py-2.5">
            <div className="text-[11px] uppercase tracking-wide text-muted-2">{r.k}</div>
            <div className="mono mt-0.5 text-ink-2">{r.v}</div>
          </div>
        ))}
      </div>
      <Countdown task={task} now={now} />
      <ProofLedger proof={proof} loading={isLoading} />
      {proof?.settledTx && (
        <div className="mt-2 text-xs text-muted">Settlement tx: <TxLink hash={proof.settledTx} base={profile.basescanUrl} /></div>
      )}
      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold text-muted">Target code</summary>
        <pre className="flow mono mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words px-4 py-3 text-ink-2">{task.targetCodeOrSpec}</pre>
      </details>
    </>
  );
}

export function Drawer({ task, mode, onClose }: { task: Task; mode: DrawerMode; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Portal to <body>: the cards' backdrop-filter would otherwise trap a fixed-position drawer inside them.
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={`Task #${task.id}`}>
      <button className="absolute inset-0 cursor-default bg-black/60 backdrop-blur-sm" aria-label="Close" onClick={onClose} />
      <aside className="drawer relative flex h-full w-full max-w-[720px] flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2 className="text-[15px] font-semibold text-ink">Task #{task.id.toString()}</h2>
            <span className={`badge ${STATE_BADGE[task.status]}`}>{STATE[task.status]}</span>
            <span className="text-xs text-muted">{mode === "report" ? `${capabilityById(describeSpec(task.targetCodeOrSpec).capability).label} deliverable` : "3-Tx cross-chain proof"}</span>
          </div>
          <button className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {mode === "report" ? (task.auditReportURI ? <ReportBody uri={task.auditReportURI} /> : <p className="text-sm text-muted">No report submitted yet.</p>) : <ProofBody task={task} />}
        </div>
      </aside>
    </div>,
    document.body,
  );
}

function Row({ task, open, onOpenLive }: { task: Task; open: (t: Task, m: DrawerMode) => void; onOpenLive?: (id: bigint) => void }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const tx = useTx();
  const { data: proof } = useProof(task);
  const failedOver = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const worker = failedOver ? task.backupAgent : task.primaryAgent;
  const isClient = !!address && address.toLowerCase() === task.client.toLowerCase();
  const tier = profile.tiers[task.tier] ?? profile.tiers[0];
  const spec = describeSpec(task.targetCodeOrSpec);
  const title = spec.title;

  return (
    <tr>
      <td>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="max-w-[260px] truncate font-medium text-ink" title={title}>{title}</span>
          <span className="mono text-[11px] text-muted-2">#{task.id.toString()} · {capabilityById(spec.capability).label} · {tier.label}</span>
        </div>
      </td>
      <td>
        <div className="flex flex-wrap items-center gap-1.5">
          {failedOver ? (
            <span className="badge badge-amber" title={`Primary ${task.primaryAgent} → Backup ${task.backupAgent}`}>Primary → Backup</span>
          ) : (
            <span className="badge">Primary</span>
          )}
          <span className="mono text-muted">{shortAddr(worker)}</span>
        </div>
      </td>
      <td className="num whitespace-nowrap text-ink">{formatUsdc(task.budget)} USDC</td>
      <td>
        <span className={`badge ${STATE_BADGE[task.status]}`}>
          
          {failedOver && task.status <= 1 ? "Failed Over" : STATE[task.status]}
        </span>
      </td>
      <td>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {task.status === 3 && (
            <button
              className="btn btn-sm btn-pos"
              disabled={!isClient || !!tx.pending}
              title={!isClient ? "Only the client who created this audit can approve it" : undefined}
              onClick={() => tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] })}
            >
              {tx.pending ? "Paying…" : "Approve & Pay"}
            </button>
          )}
          {onOpenLive && task.status <= 2 && <button className="btn btn-sm" onClick={() => onOpenLive(task.id)}>Live</button>}
          <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => open(task, "report")}>View Report</button>
          <button className="btn btn-sm" onClick={() => open(task, "proof")}>3-Tx Proof</button>
        </div>
        {tx.error && <div className="mt-1 text-right text-[11px] text-neg">{tx.error}</div>}
      </td>
    </tr>
  );
}

export function useDrawer() {
  const [state, setState] = useState<{ id: bigint; mode: DrawerMode } | null>(null);
  return { state, open: (t: Task, mode: DrawerMode) => setState({ id: t.id, mode }), close: () => setState(null) };
}

export function AuditsLedger({ onOpenLive }: { onOpenLive?: (id: bigint) => void } = {}) {
  const { profile } = useNetwork();
  const { data, isLoading, error } = useTasks();
  const drawer = useDrawer();
  const active = drawer.state && data?.tasks.find((t) => t.id === drawer.state!.id);

  return (
    <section className="card !px-0 !pb-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-6">
        <h2 className="card-title">Tasks &amp; Escrow Ledger</h2>
        <span className="text-xs text-muted-2">{data ? `${data.count} task${data.count === 1 ? "" : "s"} on-chain · refreshes every 3s` : `Reading ${profile.baseLabel}…`}</span>
      </div>
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr><th>Task</th><th>Active worker</th><th>Amount</th><th>State</th><th className="!text-right">Action</th></tr>
          </thead>
          <tbody>
            {!profile.escrowAddress ? (
              <tr><td colSpan={5} className="empty-row">Escrow address is not configured for this profile.</td></tr>
            ) : error ? (
              <tr><td colSpan={5} className="empty-row !text-neg">Could not read the escrow: {(error as Error).message.split("\n")[0]}</td></tr>
            ) : isLoading ? (
              <tr><td colSpan={5} className="empty-row">Loading tasks…</td></tr>
            ) : !data?.tasks.length ? (
              <tr><td colSpan={5} className="empty-row">No tasks yet. {profile.canMint ? "Mint Test USDC" : "Fund your wallet with USDC"} and create the first one from New Task.</td></tr>
            ) : (
              data.tasks.map((t) => <Row key={t.id.toString()} task={t} open={drawer.open} onOpenLive={onOpenLive} />)
            )}
          </tbody>
        </table>
      </div>
      {active && <Drawer task={active} mode={drawer.state!.mode} onClose={drawer.close} />}
    </section>
  );
}
