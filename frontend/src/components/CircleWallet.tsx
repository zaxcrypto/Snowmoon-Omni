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
      </div>
    </div>
  );
}
