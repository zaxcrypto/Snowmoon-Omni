"use client";

import { useQuery } from "@tanstack/react-query";
import { createPublicClient, formatEther, http } from "viem";
import { usePublicClient } from "wagmi";
import { BASE_LABEL, BASESCAN, BASE_SEPOLIA_ID, ESCROW_ADDRESS, IS_MAINNET, REACTIVE_ADDRESS, REACTIVE_LABEL, REACTIVE_RPC_URL, REACTSCAN } from "@/lib/config";
import { shortAddr } from "@/lib/format";
import { useAgentStatus } from "@/lib/hooks";

const reactiveClient = createPublicClient({ transport: http(REACTIVE_RPC_URL) });

export function ReactiveStatus() {
  const base = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const { data: agent } = useAgentStatus();
  const { data } = useQuery({
    queryKey: ["reserves", ESCROW_ADDRESS, REACTIVE_ADDRESS, agent?.agents?.primary],
    refetchInterval: 15_000,
    enabled: !!base,
    queryFn: async () => ({
      escrow: ESCROW_ADDRESS ? await base!.getBalance({ address: ESCROW_ADDRESS }) : null,
      reactive: REACTIVE_ADDRESS ? await reactiveClient.getBalance({ address: REACTIVE_ADDRESS }).catch(() => null) : null,
      primary: agent?.agents?.primary ? await base!.getBalance({ address: agent.agents.primary }) : null,
      backup: agent?.agents?.backup ? await base!.getBalance({ address: agent.agents.backup }) : null,
    }),
  });
  const idx = (agent as { indexer?: { ready: boolean; baseBlock: string; reactiveBlock: string; reactiveError: string | null } } | undefined)?.indexer;
  const rows = [
    { k: `Escrow · ${BASE_LABEL}`, v: ESCROW_ADDRESS, href: ESCROW_ADDRESS && `${BASESCAN}/address/${ESCROW_ADDRESS}`, extra: data?.escrow != null ? `${Number(formatEther(data.escrow)).toFixed(4)} ETH callback reserve` : "" },
    { k: `Primary worker · ${BASE_LABEL}`, v: agent?.agents?.primary, href: agent?.agents?.primary && `${BASESCAN}/address/${agent.agents.primary}`, extra: data?.primary != null ? `${Number(formatEther(data.primary)).toFixed(4)} ETH for heartbeats & submissions` : "" },
    { k: `Backup worker · ${BASE_LABEL}`, v: agent?.agents?.backup, href: agent?.agents?.backup && `${BASESCAN}/address/${agent.agents.backup}`, extra: data?.backup != null ? `${Number(formatEther(data.backup)).toFixed(4)} ETH for heartbeats & submissions` : "" },
    { k: REACTIVE_LABEL, v: REACTIVE_ADDRESS, href: REACTIVE_ADDRESS && `${REACTSCAN}/address/${REACTIVE_ADDRESS}`, extra: data?.reactive != null ? `${Number(formatEther(data.reactive)).toFixed(3)} ${IS_MAINNET ? "REACT" : "lREACT"} gas reserve` : "" },
  ];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Contracts, Gas Reserves &amp; Worker Wallets</h2>
        <span className={`badge ${idx?.ready ? "badge-pos" : ""}`}>{idx?.ready ? "Indexer synced" : "Indexer starting"}</span>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {rows.map((r) => (
          <div key={r.k} className="flow px-4 py-3">
            <div className="text-xs text-muted">{r.k}</div>
            {r.href ? (
              <a className="mono mt-0.5 block truncate text-ink underline decoration-line-2 underline-offset-4" href={r.href} target="_blank" rel="noreferrer">{shortAddr(r.v)}</a>
            ) : (
              <div className="mono mt-0.5 text-muted-2">not configured</div>
            )}
            <div className="mt-1 text-[11px] text-muted-2">{r.extra}</div>
          </div>
        ))}
      </div>
      <ul className="mt-4 space-y-1.5 text-xs text-muted">
        <li>Heartbeat lapse → <span className="text-ink-2">onAgentOffline</span> reassigns the task to the backup agent.</li>
        <li>Review window lapse → <span className="text-ink-2">onReviewTimeout</span> auto-releases USDC to the worker.</li>
        <li>Execution deadline lapse → <span className="text-ink-2">onExecutionExpired</span> refunds the client.</li>
        <li>Wake-ups: escrow events, Reactive Cron10 ticks, or a manual <span className="text-ink-2">triggerTick()</span>.</li>
      </ul>
      {idx && (
        <p className="mt-3 text-[11px] text-muted-2">
          Indexed to Base block {idx.baseBlock} · Reactive block {idx.reactiveBlock}
          {idx.reactiveError ? ` · Reactive error: ${idx.reactiveError}` : ""}
        </p>
      )}
    </section>
  );
}
