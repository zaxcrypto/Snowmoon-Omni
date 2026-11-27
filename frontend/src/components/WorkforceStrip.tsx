"use client";

import { useAccount } from "wagmi";
import { escrowAbi } from "@/lib/abi";
import { shortAddr } from "@/lib/format";
import { useAgentControl, useAgentStatus, useTx } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

function AgentPill({ name, alive, address, working, quarantined, strikes }: { name: string; alive: boolean | null; address?: string; working: string[]; quarantined?: boolean; strikes?: number }) {
  return (
    <div className="flow flex min-w-0 items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-ink">{name}</div>
        <div className="mono truncate text-muted-2">{shortAddr(address)}</div>
      </div>
      <div className="flex flex-none flex-col items-end gap-1">
        {quarantined ? (
          <span className="badge badge-neg">Quarantined {typeof strikes === "number" ? `(${strikes}/2 strikes)` : ""}</span>
        ) : alive === null ? (
          <span className="badge">Unknown</span>
        ) : alive ? (
          <span className="badge badge-pos">Online</span>
        ) : (
          <span className="badge badge-neg">Offline</span>
        )}
        <span className="text-[11px] text-muted-2">{working.length ? `Auditing #${working.join(", #")}` : "Idle"}</span>
      </div>
    </div>
  );
}

export function WorkforceStrip() {
  const { profile } = useNetwork();
  const { data, isError } = useAgentStatus();
  const control = useAgentControl();
  const { isConnected } = useAccount();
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
        <AgentPill name="Primary agent" alive={reachable ? data.primaryAlive : null} address={data?.agents?.primary ?? profile.primaryAgent} working={working("primary")} quarantined={data?.agentDetails?.primary?.quarantined} strikes={data?.agentDetails?.primary?.strikes} />
        <AgentPill name="Backup agent" alive={reachable ? data.backupAlive : null} address={data?.agents?.backup ?? profile.backupAgent} working={working("backup")} quarantined={data?.agentDetails?.backup?.quarantined} strikes={data?.agentDetails?.backup?.strikes} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        {data?.agentDetails?.primary?.quarantined ? (
          <button
            className="btn btn-pos"
            disabled={!isConnected || !profile.escrowAddress || !!tick.pending}
            title="Sends reviveAgent(primary) from your connected wallet — only the escrow admin wallet succeeds"
            onClick={async () => {
              const agent = data.agentDetails!.primary.address;
              const hash = await tick.send("revive", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "reviveAgent", args: [agent] });
              if (hash) control.call("revive-primary");
            }}
          >
            {tick.pending ? "Reviving on-chain…" : "Revive Primary On-Chain (admin signature)"}
          </button>
        ) : reachable && !data.primaryAlive ? (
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
          disabled={!profile.escrowAddress || !isConnected || !!tick.pending}
          title="Emits HeartbeatTick so Reactive Network re-checks every timer immediately"
          onClick={() => tick.send("tick", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "triggerTick" })}
        >
          {tick.pending ? "Sending tick…" : "Send Wake-Up Tick"}
        </button>
      </div>
      {data?.agentDetails?.primary?.quarantined && data?.escrowAdmin && (
        <p className="mt-2 text-xs text-muted-2">
          On-chain revive needs the escrow admin wallet ({shortAddr(data.escrowAdmin)}) — connect it, then click Revive. New tasks cannot lock while quarantined.
        </p>
      )}
      {(control.error || tick.error) && <p className="mt-2 text-xs text-neg">{control.error || tick.error}</p>}
    </section>
  );
}
