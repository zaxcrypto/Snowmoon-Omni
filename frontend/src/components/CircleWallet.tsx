"use client";

import { shortAddr } from "@/lib/format";
import { useCircleWallet } from "@/lib/hooks";

/** Agent-held Circle EOA: the same address on all three CCTP testnets, balances straight from each chain's RPC. */
export function CircleWalletPanel({ compact = false }: { compact?: boolean }) {
  const { data, isLoading, isError } = useCircleWallet();
  if (data && !data.enabled) return null;
  if (isLoading) return <div className="text-[12px] text-muted-2">Loading Circle wallet…</div>;
  if (isError || !data) return <div className="text-[12px] text-neg">Circle wallet status unavailable (agent unreachable).</div>;
  if (!data.configured) {
    return (
      <div className="text-[12px] text-muted">
        <b className="text-ink-2">Circle wallet not connected.</b>{" "}
        {data.missing?.length ? <>Agent needs: {data.missing.map((m) => <code key={m} className="mono mr-1">{m}</code>)}</> : data.error}
      </div>
    );
  }
  return (
    <div className="text-[12px]">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="text-muted-2">Circle EOA</span>
        <a className="mono tx-link" href={`${data.explorers?.["base-sepolia"]}/address/${data.address}`} target="_blank" rel="noreferrer">{compact ? shortAddr(data.address) : data.address}</a>
        <span className="text-muted-2">· signs every bridge step, no wallet pop-ups</span>
      </div>
      <div className="mt-1.5 grid gap-1" style={{ gridTemplateColumns: "minmax(110px,auto) 1fr 1fr" }}>
        {data.balances?.map((b) => (
          <div key={b.chain} className="contents">
            <span className="text-ink-2">{b.label}</span>
            <span className="mono text-ink-2">{Number(b.usdc).toLocaleString("en-US", { maximumFractionDigits: 4 })} USDC</span>
            <span className="mono text-muted">{b.error ? <span className="text-neg">RPC error</span> : b.gasSymbol === "USDC" ? "gas paid in USDC" : `${Number(b.gas).toFixed(5)} ETH gas`}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
