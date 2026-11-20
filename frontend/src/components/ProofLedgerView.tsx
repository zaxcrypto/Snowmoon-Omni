"use client";

import type { Task } from "@/lib/abi";
import { useProof, useTasks } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { Drawer, STATE, useDrawer } from "./AuditsLedger";
import { TxLink } from "./TaskBoard";

function ProofRows({ task, open }: { task: Task; open: () => void }) {
  const { profile } = useNetwork();
  const { data: proof, isLoading, isError } = useProof(task);
  const loops = proof?.loops ?? [];
  const reactive = loops.map((l) => l.reactiveTx).filter((tx): tx is `0x${string}` => !!tx);
  const callbacks = loops.map((l) => l.callbackTx).filter((tx): tx is `0x${string}` => !!tx);
  if (proof?.escalation?.advanceTx) callbacks.push(proof.escalation.advanceTx);
  const cells: { title: string; hashes: (`0x${string}` | undefined)[]; base: string; pending: string }[] = [
    { title: "Escrow Lock", hashes: [proof?.createdTx], base: profile.basescanUrl, pending: "Awaiting task creation" },
    { title: "Reactive Tx", hashes: reactive, base: profile.reactscanUrl, pending: "Awaiting failover or escalation" },
    { title: "Callback & FloatPool advance", hashes: callbacks, base: profile.basescanUrl, pending: "Awaiting callback" },
    { title: "x402 settlement", hashes: [proof?.escalation?.specialistTx], base: profile.basescanUrl, pending: "No specialist settlement" },
    { title: "Waterfall payout", hashes: [proof?.escalation?.repayTx ?? proof?.settledTx], base: profile.basescanUrl, pending: "Awaiting settlement" },
  ];
  return (
    <tr>
      <td>
        <button className="text-left" onClick={open}>
          <div className="font-medium text-ink underline decoration-line-2 underline-offset-4">Audit #{task.id.toString()}</div>
          <div className="text-[11px] text-muted-2">{STATE[task.status]} · created <TxLink hash={proof?.createdTx} base={profile.basescanUrl} /></div>
        </button>
      </td>
      {cells.map((cell) => (
        <td key={cell.title} className="min-w-[130px] align-top">
          {cell.hashes.filter((hash): hash is `0x${string}` => !!hash).length ? (
            <div className="flex flex-col items-start gap-1">
              {cell.hashes.filter((hash): hash is `0x${string}` => !!hash).map((hash) => <TxLink key={hash} hash={hash} base={cell.base} />)}
            </div>
          ) : (
            <span className="text-muted-2">{isError ? "Indexer unavailable" : isLoading ? "Loading…" : cell.pending}</span>
          )}
        </td>
      ))}
    </tr>
  );
}

export function ProofLedgerView() {
  const { profile } = useNetwork();
  const { data } = useTasks();
  const drawer = useDrawer();
  const active = drawer.state && data?.tasks.find((t) => t.id === drawer.state!.id);
  return (
    <section className="card !px-0 !pb-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-6">
        <h2 className="card-title">Five-Act Proof Ledger</h2>
        <span className="text-xs text-muted-2">{profile.baseLabel} → {profile.reactiveLabel} → {profile.baseLabel}</span>
      </div>
      <div className="table-wrap">
        <table className="ledger min-w-[900px]">
          <thead>
            <tr><th>Audit</th><th>Escrow Lock</th><th>Reactive Tx</th><th>Callback &amp; FloatPool advance</th><th>x402 settlement</th><th>Waterfall payout</th></tr>
          </thead>
          <tbody>
            {data?.tasks.length ? (
              data.tasks.map((t) => <ProofRows key={t.id.toString()} task={t} open={() => drawer.open(t, "proof")} />)
            ) : (
              <tr><td colSpan={6} className="empty-row">No audits yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {profile.reactiveAddress && (
        <p className="px-6 pt-3 text-xs text-muted-2">
          Reactive contract:{" "}
          <a className="mono underline underline-offset-4" href={`${profile.reactscanUrl}/address/${profile.reactiveAddress}`} target="_blank" rel="noreferrer">{profile.reactiveAddress}</a>
        </p>
      )}
      {active && <Drawer task={active} mode={drawer.state!.mode} onClose={drawer.close} />}
    </section>
  );
}
