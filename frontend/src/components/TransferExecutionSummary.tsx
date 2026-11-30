"use client";

import type { TransferSpec } from "@/lib/capabilities";
import type { CctpCheckpoint, Proof } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

export function TransferExecutionSummary({ spec, proof, checkpoint, onClose }: {
  spec: TransferSpec;
  proof?: Proof;
  checkpoint?: CctpCheckpoint | null;
  onClose?: () => void;
}) {
  const { profile } = useNetwork();
  const src = checkpoint?.explorers.src ?? profile.basescanUrl;
  const dst = checkpoint?.explorers.dst ?? profile.basescanUrl;
  const heartbeatRows = proof?.heartbeatTxs?.length
    ? proof.heartbeatTxs.map((hash) => ({ label: "Reactive heartbeat", hash, base: profile.basescanUrl }))
    : [{ label: "Reactive heartbeats", base: profile.basescanUrl, detail: `${proof?.heartbeats ?? 0} confirmed${proof?.heartbeats ? " · transaction hashes unavailable" : ""}` }];
  const failover = proof?.loops.find((loop) => loop.kind === "failover");
  const reactiveTx = checkpoint?.failover?.reactiveTx ?? failover?.reactiveTx;
  const callbackTx = checkpoint?.failover?.callbackTx ?? failover?.callbackTx;
  const settled = checkpoint?.settle?.verified || !!proof?.settledTx;
  const rows: { label: string; hash?: string; base: string; detail?: string }[] = [
    { label: "Escrow lock", hash: proof?.createdTx, base: profile.basescanUrl },
    ...heartbeatRows,
    ...(spec.mode === "CROSS_CHAIN_BRIDGE" ? [
      { label: "Burn", hash: checkpoint?.burn?.verified ? checkpoint.burn.tx : undefined, base: src },
      { label: "Iris attestation", detail: checkpoint?.attestation ? `${checkpoint.attestation.signers.length} signatures verified` : "Pending", base: src },
      { label: "Mint", hash: checkpoint?.mint?.verified ? checkpoint.mint.tx : undefined, base: dst },
    ] : []),
    { label: spec.mode === "DIRECT_TRANSFER" ? "Transfer / delivery" : "Delivery", hash: checkpoint?.delivery?.verified ? checkpoint.delivery.tx : undefined, base: spec.mode === "DIRECT_TRANSFER" ? src : dst },
    ...(reactiveTx ? [{ label: "Reactive callback / failover", hash: reactiveTx, base: profile.reactscanUrl }] : []),
    ...(callbackTx ? [{ label: "Failover callback", hash: callbackTx, base: profile.basescanUrl }] : []),
    { label: "Watchdog fee auto-settlement", hash: checkpoint?.settle?.verified ? checkpoint.settle.tx : proof?.settledTx, base: profile.basescanUrl, detail: settled ? "0.01 USDC · settled" : "0.01 USDC · pending" },
  ];

  return (
    <div>
      <div className="flex items-start justify-between gap-4">
        <div><h2 className="text-lg font-semibold text-ink">On-Chain Execution Proof</h2><p className="mt-1 text-xs text-muted">{spec.mode === "DIRECT_TRANSFER" ? "Direct transfer" : "Cross-chain bridge"} · {spec.src} → {spec.dst}</p></div>
        {onClose && <button className="btn btn-sm" onClick={onClose}>Close</button>}
      </div>
      <dl className="mt-4 grid gap-2 text-xs sm:grid-cols-2">
        <div><dt className="text-muted">Amount</dt><dd className="font-semibold text-ink">{spec.amount} USDC</dd></div>
        <div><dt className="text-muted">Watchdog fee</dt><dd className="font-semibold text-ink">{settled ? "0.01 USDC · settled" : "0.01 USDC · pending"}</dd></div>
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
      {!!proof?.loops?.filter((l) => l.latency).length && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold text-ink">3-Hop Reactive Proof · measured latencies</h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {proof.loops.filter((l) => l.latency).map((l, i) => (
              <span key={i} className="inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-[11px] text-muted">
                <span className="font-semibold text-ink-2">{l.kind === "autoRelease" ? "Auto-Settlement" : "Failover"}</span>
                <span className="num">origin→react {l.latency!.originToReactSec}s</span>
                <span aria-hidden>·</span>
                <span className="num">react→callback {l.latency!.reactToCallbackSec}s</span>
                <span aria-hidden>·</span>
                <span className="num">total {l.latency!.totalReactiveLoopSec}s</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {!!proof?.mcp?.length && <div className="mt-4"><h3 className="text-sm font-semibold text-ink">Reactive MCP traces</h3>{proof.mcp.map((trace, index) => <pre key={index} className="mt-2 whitespace-pre-wrap break-all rounded-lg border border-line p-3 text-xs text-muted">{JSON.stringify(trace, null, 2)}</pre>)}</div>}
    </div>
  );
}

export function TransferExecutionSheet({ spec, proof, checkpoint, onClose }: {
  spec: TransferSpec;
  proof?: Proof;
  checkpoint?: CctpCheckpoint | null;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[100] overflow-y-auto bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Transfer execution proof" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="mx-auto mt-[6vh] max-h-[88vh] max-w-2xl overflow-y-auto rounded-2xl border border-line bg-panel p-5 shadow-2xl">
        <TransferExecutionSummary spec={spec} proof={proof} checkpoint={checkpoint} onClose={onClose} />
      </section>
    </div>
  );
}
