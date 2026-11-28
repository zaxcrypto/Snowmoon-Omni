"use client";

import { useAccount } from "wagmi";
import { escrowAbi } from "@/lib/abi";
import { shortAddr } from "@/lib/format";
import { useAgentControl, useAgentStatus, useTx, type AgentStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

function ReviveOnchainButton({ data }: { data: AgentStatus }) {
  const { profile } = useNetwork();
  const { isConnected, address } = useAccount();
  const tick = useTx();
  const control = useAgentControl();
  const notAdmin = isConnected && address && data.escrowAdmin && address.toLowerCase() !== data.escrowAdmin.toLowerCase();
  return (
    <>
      <button
        className="btn btn-pos w-full"
        disabled={!isConnected || !profile.escrowAddress || !!tick.pending}
        onClick={async () => {
          const agent = data.agentDetails!.primary.address;
          const hash = await tick.send("revive", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "reviveAgent", args: [agent] });
          if (hash) control.call("revive-primary");
        }}
      >
        {tick.pending ? "Reviving on-chain…" : "Revive Primary On-Chain (admin signature)"}
      </button>
      <p className="mt-2.5 text-xs text-muted-2">
        Primary is quarantined on-chain after missed heartbeats. One wallet signature from the escrow admin
        {data.escrowAdmin ? ` (${shortAddr(data.escrowAdmin)})` : ""} revives it; new tasks cannot lock until then.
      </p>
      {!isConnected && <p className="mt-1.5 text-xs font-medium text-ink">Connect the escrow admin wallet first — the Connect Wallet button is at the top-right of the page.</p>}
      {notAdmin && <p className="mt-1.5 text-xs font-medium text-amber-500">Connected wallet {shortAddr(address ?? undefined)} is not the escrow admin — switch to {shortAddr(data.escrowAdmin ?? undefined)} in your wallet before signing or the transaction will revert.</p>}
      {tick.error && <p className="mt-1.5 text-xs text-neg">{tick.error}</p>}
    </>
  );
}

function AgentRow({ name, alive, address, working }: { name: string; alive: boolean | null; address?: string; working: string[] }) {
  return (
    <div className="flow flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-ink">{name}</div>
        <div className="mono truncate text-muted-2">{shortAddr(address)}</div>
      </div>
      <div className="flex flex-col items-end gap-1">
        {alive === null ? (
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

export function AgentControl() {
  const { profile } = useNetwork();
  const { data, isError } = useAgentStatus();
  const control = useAgentControl();
  const reachable = !!data && !isError;
  const working = (role: string) => (data?.activeTasks ?? []).filter((j) => j.role === role).map((j) => j.taskId);

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">AI Agents</h2>
        {reachable ? (
          <span className="badge">{data.ai?.engine === "near-ai" ? "NEAR AI live" : "Local fallback auditor"}</span>
        ) : (
          <span className="badge badge-neg">Agent service unreachable</span>
        )}
      </div>
      <div className="space-y-2.5">
        <AgentRow name="Primary agent" alive={reachable ? data.primaryAlive : null} address={data?.agents?.primary ?? profile.primaryAgent} working={working("primary")} />
        <AgentRow name="Backup agent" alive={reachable ? data.backupAlive : null} address={data?.agents?.backup ?? profile.backupAgent} working={working("backup")} />
      </div>
      <div className="mt-4">
        {data?.agentDetails?.primary?.quarantined ? (
          <ReviveOnchainButton data={data} />
        ) : reachable && !data.primaryAlive ? (
          <button className="btn btn-pos w-full" disabled={control.pending} onClick={() => control.call("revive-primary")}>
            {control.pending ? "Reviving…" : "Revive Primary AI"}
          </button>
        ) : (
          <button className="btn btn-neg w-full" disabled={!reachable || control.pending} onClick={() => control.call("kill-primary")}>
            {control.pending ? "Killing…" : "Kill Primary AI Agent"}
          </button>
        )}
        <p className="mt-2.5 text-xs text-muted-2">
          {reachable
            ? data.primaryAlive
              ? "Stops the primary's heartbeats. Once the heartbeat window lapses, Reactive Network reassigns the task to the backup."
              : "Primary is offline. Its open tasks fail over to the backup when the heartbeat window lapses."
            : `Start the worker and check the ${profile.label} agent URL (${profile.agentUrl}).`}
        </p>
        {control.error && <p className="mt-1.5 text-xs text-neg">{control.error}</p>}
      </div>
    </section>
  );
}
