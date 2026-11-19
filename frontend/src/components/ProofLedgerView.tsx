"use client";

import type { Task } from "@/lib/abi";
import { BASESCAN, REACTIVE_ADDRESS, REACTSCAN } from "@/lib/config";
import { useProof, useTasks, type LoopKind } from "@/lib/hooks";
import { Drawer, STATE, useDrawer } from "./AuditsLedger";
import { TxLink } from "./TaskBoard";

const LOOP: Record<LoopKind, string> = { failover: "Agent failover", autoRelease: "Review auto-release", refund: "Expiry refund", escalation: "Escalation → FloatPool advance" };

function ProofRows({ task, open }: { task: Task; open: () => void }) {
  const { data: proof, isLoading, isError } = useProof(task);
  const loops = proof?.loops ?? [];
  const head = (
    <td rowSpan={Math.max(loops.length, 1)} className="align-top">
      <button className="text-left" onClick={open}>
        <div className="font-medium text-ink underline decoration-line-2 underline-offset-4">Audit #{task.id.toString()}</div>
        <div className="text-[11px] text-muted-2">{STATE[task.status]} · created <TxLink hash={proof?.createdTx} base={BASESCAN} /></div>
      </button>
    </td>
  );
  if (!loops.length) {
    return (
      <tr>
        {head}
        <td colSpan={4} className="text-muted-2">
          {isError ? "Agent indexer unreachable." : isLoading ? "Loading…" : "No Reactive callback yet. One fires when a heartbeat, review or execution timer lapses."}
        </td>
      </tr>
    );
  }
  return (
    <>
      {loops.map((l, i) => (
        <tr key={l.kind}>
          {i === 0 && head}
          <td className="text-ink-2">{LOOP[l.kind]}</td>
          <td><TxLink hash={l.originTx} base={BASESCAN} /></td>
          <td><TxLink hash={l.reactiveTx} base={REACTSCAN} /></td>
          <td><TxLink hash={l.callbackTx} base={BASESCAN} /></td>
        </tr>
      ))}
    </>
  );
}

export function ProofLedgerView() {
  const { data } = useTasks();
  const drawer = useDrawer();
  const active = drawer.state && data?.tasks.find((t) => t.id === drawer.state!.id);
  return (
    <section className="card !px-0 !pb-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-6">
        <h2 className="card-title">3-Tx Cross-Chain Proof Ledger</h2>
        <span className="text-xs text-muted-2">Origin Tx (Base Sepolia) → Reactive Tx (Lasna) → Callback Tx (Base Sepolia)</span>
      </div>
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr><th>Audit</th><th>Loop</th><th>Origin Tx · Base Sepolia</th><th>Reactive Tx · Lasna</th><th>Callback Tx · Base Sepolia</th></tr>
          </thead>
          <tbody>
            {data?.tasks.length ? (
              data.tasks.map((t) => <ProofRows key={t.id.toString()} task={t} open={() => drawer.open(t, "proof")} />)
            ) : (
              <tr><td colSpan={5} className="empty-row">No audits yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {REACTIVE_ADDRESS && (
        <p className="px-6 pt-3 text-xs text-muted-2">
          Reactive contract:{" "}
          <a className="mono underline underline-offset-4" href={`${REACTSCAN}/address/${REACTIVE_ADDRESS}`} target="_blank" rel="noreferrer">{REACTIVE_ADDRESS}</a>
        </p>
      )}
      {active && <Drawer task={active} mode={drawer.state!.mode} onClose={drawer.close} />}
    </section>
  );
}
