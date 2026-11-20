"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { createPublicClient, defineChain, formatEther, http } from "viem";
import { usePublicClient } from "wagmi";
import { shortAddr } from "@/lib/format";
import { useAgentStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

export function ReactiveStatus() {
  const { profile } = useNetwork();
  const base = usePublicClient({ chainId: profile.baseChain.id });
  const reactiveClient = useMemo(() => createPublicClient({
    chain: defineChain({
      id: profile.reactiveChainId,
      name: profile.reactiveLabel,
      nativeCurrency: { name: "REACT", symbol: profile.canMint ? "lREACT" : "REACT", decimals: 18 },
      rpcUrls: { default: { http: [profile.reactiveRpc] } },
    }),
    transport: http(profile.reactiveRpc),
  }), [profile]);
  const { data: agent } = useAgentStatus();
  const { data } = useQuery({
    queryKey: ["reserves", profile.id, profile.escrowAddress, profile.reactiveAddress, agent?.agents?.primary],
    refetchInterval: 15_000,
    enabled: !!base,
    queryFn: async () => ({
      escrow: profile.escrowAddress ? await base!.getBalance({ address: profile.escrowAddress }) : null,
      reactive: profile.reactiveAddress ? await reactiveClient.getBalance({ address: profile.reactiveAddress }).catch(() => null) : null,
      primary: agent?.agents?.primary ? await base!.getBalance({ address: agent.agents.primary }) : null,
      backup: agent?.agents?.backup ? await base!.getBalance({ address: agent.agents.backup }) : null,
    }),
  });
  const idx = agent?.indexer;
  const rows = [
    { k: `Escrow · ${profile.baseLabel}`, v: profile.escrowAddress, href: profile.escrowAddress && `${profile.basescanUrl}/address/${profile.escrowAddress}`, extra: data?.escrow != null ? `${Number(formatEther(data.escrow)).toFixed(4)} ETH callback reserve` : "" },
    { k: `Primary worker · ${profile.baseLabel}`, v: agent?.agents?.primary ?? profile.primaryAgent, href: (agent?.agents?.primary ?? profile.primaryAgent) && `${profile.basescanUrl}/address/${agent?.agents?.primary ?? profile.primaryAgent}`, extra: data?.primary != null ? `${Number(formatEther(data.primary)).toFixed(4)} ETH for heartbeats & submissions` : "" },
    { k: `Backup worker · ${profile.baseLabel}`, v: agent?.agents?.backup ?? profile.backupAgent, href: (agent?.agents?.backup ?? profile.backupAgent) && `${profile.basescanUrl}/address/${agent?.agents?.backup ?? profile.backupAgent}`, extra: data?.backup != null ? `${Number(formatEther(data.backup)).toFixed(4)} ETH for heartbeats & submissions` : "" },
    { k: profile.reactiveLabel, v: profile.reactiveAddress, href: profile.reactiveAddress && `${profile.reactscanUrl}/address/${profile.reactiveAddress}`, extra: data?.reactive != null ? `${Number(formatEther(data.reactive)).toFixed(3)} ${profile.canMint ? "lREACT" : "REACT"} gas reserve` : "" },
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
          Indexed to Base block {idx.baseBlock ?? "—"} · Reactive block {idx.reactiveBlock ?? "—"}
          {idx.error ? ` · Indexer error: ${idx.error}` : idx.reactiveError ? ` · Reactive error: ${idx.reactiveError}` : ""}
        </p>
      )}
    </section>
  );
}
