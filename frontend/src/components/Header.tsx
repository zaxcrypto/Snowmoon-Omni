"use client";

import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useAccount, useSwitchChain } from "wagmi";
import { usdcAbi } from "@/lib/abi";
import { MINT_AMOUNT } from "@/lib/config";
import { formatUsdc } from "@/lib/format";
import { useAgentStatus, useTx, useUsdc } from "@/lib/hooks";
import { Icon } from "./Icons";
import { NetworkToggle } from "./NetworkToggle";
import { ThemeToggle } from "./ThemeToggle";
import { useNetwork } from "@/lib/network-provider";

function Wordmark() {
  // SnowMoon wordmark, ported from the reference repo.
  return (
    <svg height="24" viewBox="0 0 180 34" fill="none" aria-label="SnowMoon" className="block text-ink">
      <g stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16.8 10.6 C16.3 8.2 13.9 7 10.6 7 C6.9 7 4.6 8.8 4.6 11.4 C4.6 14.2 7.2 15.2 10.8 16.1 C14.6 17 17.2 18.2 17.2 21.4 C17.2 24.2 14.4 26 10.5 26 C6.7 26 4.1 24.3 3.6 21.6" />
        <path d="M24 13 V26" />
        <path d="M24 18.6 C24 14.8 26.8 13 30.5 13 C34.4 13 37 15.2 37 19 V26" />
        <circle cx="49.5" cy="19.5" r="6.5" />
        <path d="M61.5 13 L66 25.6 L71.2 14.8 L76.4 25.6 L81 13" />
        <path d="M94 26 V7.5 L105 21.5 L116 7.5 V26" />
        <circle cx="129.5" cy="19.5" r="6.5" />
        <path d="M134 24.4 L143 14.6" />
        <circle cx="147.5" cy="19.5" r="6.5" />
        <path d="M152 24.4 L160 15.6" />
        <path d="M160 13 V26" />
        <path d="M160 18.6 C160 14.8 162.8 13 166.5 13 C170.4 13 173 15.2 173 19 V26" />
      </g>
    </svg>
  );
}

export function Header({ terminalOpen, onToggleTerminal }: { terminalOpen: boolean; onToggleTerminal: () => void }) {
  const { data: agent } = useAgentStatus();
  const running = agent?.activeTasks?.length ?? 0;
  const { address, isConnected, chainId } = useAccount();
  const { switchChain, isPending: switching } = useSwitchChain();
  const { data: usdc } = useUsdc();
  const tx = useTx();
  const { profile } = useNetwork();
  const wrongChain = isConnected && chainId !== profile.baseChain.id;

  return (
    <header className="topbar">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <Wordmark />
          <span className="badge badge-accent">OMNI</span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="badge hidden md:inline-flex">{profile.baseLabel}</span>
          {isConnected && !wrongChain && (
            <span className="badge mono !text-xs !text-ink" title="USDC balance">
              USDC · {formatUsdc(usdc?.balance)}
            </span>
          )}
          {wrongChain ? (
            <button className="btn btn-sm btn-neg" disabled={switching} onClick={() => switchChain({ chainId: profile.baseChain.id })}>
              {switching ? "Switching…" : `Switch to ${profile.baseLabel.split(" · ")[0]}`}
            </button>
          ) : profile.canMint ? (
            <button
              className="btn btn-sm"
              disabled={!isConnected || !profile.usdcAddress || !!tx.pending}
              title={!profile.usdcAddress ? "Test USDC address is not configured" : !isConnected ? "Connect a wallet first" : undefined}
              onClick={() =>
                tx.send("mint", { address: profile.usdcAddress!, abi: usdcAbi, functionName: "mint", args: [address!, MINT_AMOUNT] })
              }
            >
              {tx.pending ? "Minting…" : "Mint 1,000 Test USDC"}
            </button>
          ) : null}
          <NetworkToggle />
          <ThemeToggle />
          <ConnectButton showBalance={false} chainStatus="none" accountStatus="address" />
          <button className={`term-toggle ${terminalOpen ? "on" : ""}`} aria-pressed={terminalOpen} onClick={onToggleTerminal} title="Toggle the live agent terminal">
            <Icon name="terminal" size={15} /> Terminal
            {running > 0 && <span className="term-count">{running}</span>}
          </button>
        </div>
      </div>
      {tx.error && <div className="border-t border-line px-7 py-1.5 text-center text-xs text-neg">{tx.error}</div>}
    </header>
  );
}
