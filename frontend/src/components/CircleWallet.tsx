"use client";

import { shortAddr } from "@/lib/format";
import { useCircleUserWallet } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

/** Agent-held Circle EOA: the same address on both CCTP testnets, balances straight from each chain's RPC. */
export function CircleWalletPanel({ compact = false }: { compact?: boolean }) {
  const { profile } = useNetwork();
  const { data, isLoading, isError } = useCircleUserWallet();
  if (profile.id === "mainnet") return null;
  if (isLoading) return <div className="text-[12px] text-muted-2">Loading Circle wallet…</div>;
  if (isError || !data) return <div className="text-[12px] text-neg">Circle wallet status unavailable (agent unreachable).</div>;
  if (!data.wallet) return <div className="text-[12px] text-muted"><b className="text-ink-2">Circle wallet not set up.</b> Connect your external wallet and complete setup in the header.</div>;
  return (
    <div className="text-[12px]">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="text-muted-2">Circle EOA</span>
        <a className="mono tx-link" href={`${profile.basescanUrl}/address/${data.wallet.address}`} target="_blank" rel="noreferrer">{compact ? shortAddr(data.wallet.address) : data.wallet.address}</a>
        <span className="text-muted-2">· signs every bridge step, no wallet pop-ups</span>
      </div>
      <div className="mt-1.5 grid gap-1" style={{ gridTemplateColumns: "minmax(110px,auto) 1fr 1fr" }}>
        {(["base-sepolia", "unichain-sepolia"] as const).map((chain) => (
          <div key={chain} className="contents">
            <span className="text-ink-2">{chain === "base-sepolia" ? "Base Sepolia" : "Unichain Sepolia"}</span>
            <span className="mono text-ink-2">{Number(data.balances[chain].usdc).toLocaleString("en-US", { maximumFractionDigits: 4 })} USDC</span>
            <span className="mono text-muted">{data.balances[chain].error ? <span className="text-neg">RPC error</span> : `${Number(data.balances[chain].eth).toFixed(5)} ETH gas`}</span>
          </div>
        ))}
        {data.lreact !== undefined && (
          <div className="contents">
            <span className="flex items-center gap-1 text-ink-2" title="lREACT on Reactive Lasna">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13 2 4.5 13.5H11L9.5 22 19.5 9.5H12.5L13 2Z" fill="#ef4444" opacity="0.85"/></svg>
              Reactive Lasna
            </span>
            <span className="mono text-ink-2">{Number(data.lreact).toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 })} lREACT</span>
            <span className="text-[10.5px] text-muted-2">read-only</span>
          </div>
        )}
      </div>
    </div>
  );
}
