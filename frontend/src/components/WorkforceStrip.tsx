"use client";

import { useAccount } from "wagmi";
import { escrowAbi } from "@/lib/abi";
import { BACKUP_AGENT, BASE_SEPOLIA_ID, ESCROW_ADDRESS, PRIMARY_AGENT } from "@/lib/config";
import { shortAddr } from "@/lib/format";
import { useAgentControl, useAgentStatus, useTx } from "@/lib/hooks";

function AgentPill({ name, alive, address, working }: { name: string; alive: boolean | null; address?: string; working: string[] }) {
  return (
    <div className="flow flex min-w-0 items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-ink">{name}</div>
        <div className="mono truncate text-muted-2">{shortAddr(address)}</div>
      </div>
      <div className="flex flex-none flex-col items-end gap-1">
        {alive === null ? (
          <span className="badge">Unknown</span>
        ) : alive ? (
          <span className="badge badge-pos"><span className="dot dot-live" /> Online</span>
        ) : (
          <span className="badge badge-neg"><span className="dot" /> Offline</span>
        )}
        <span className="text-[11px] text-muted-2">{working.length ? `Auditing #${working.join(", #")}` : "Idle"}</span>
      </div>
    </div>
  );
}

export function WorkforceStrip() {
  const { data, isError } = useAgentStatus();
  const control = useAgentControl();
  const { isConnected, chainId } = useAccount();
  const tick = useTx();
  const reachable = !!data && !isError;
  const working = (role: string) => (data?.activeTasks ?? []).filter((j) => j.role === role).map((j) => j.taskId);

  return (
    <section className="card !py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="card-title">Workforce</h2>
        {reachable ? (
          <span className="badge">{data.ai?.engine === "near-ai" ? "NEAR AI live" : "Local fallback auditor"}</span>
        ) : (
          <span className="badge badge-neg">Agent service unreachable</span>
        )}
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <AgentPill name="Primary agent" alive={reachable ? data.primaryAlive : null} address={data?.agents?.primary ?? PRIMARY_AGENT} working={working("primary")} />
        <AgentPill name="Backup agent" alive={reachable ? data.backupAlive : null} address={data?.agents?.backup ?? BACKUP_AGENT} working={working("backup")} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        {reachable && !data.primaryAlive ? (
          <button className="btn btn-pos" disabled={control.pending} onClick={() => control.call("revive-primary")}>
            {control.pending ? "Reviving…" : "Revive Primary AI"}
          </button>
        ) : (
          <button className="btn btn-neg" disabled={!reachable || control.pending} onClick={() => control.call("kill-primary")}>
            {control.pending ? "Killing…" : "Kill Primary AI Agent"}
          </button>
        )}
        <button
          className="btn"
          disabled={!ESCROW_ADDRESS || !isConnected || chainId !== BASE_SEPOLIA_ID || !!tick.pending}
          title="Emits HeartbeatTick so Reactive Network re-checks every timer immediately"
          onClick={() => tick.send("tick", { address: ESCROW_ADDRESS!, abi: escrowAbi, functionName: "triggerTick" })}
        >
          {tick.pending ? "Sending tick…" : "Send Wake-Up Tick"}
        </button>
      </div>
      {(control.error || tick.error) && <p className="mt-2 text-xs text-neg">{control.error || tick.error}</p>}
    </section>
  );
}
