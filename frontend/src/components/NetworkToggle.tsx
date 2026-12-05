"use client";

import { useNetwork } from "@/lib/network-provider";

export function NetworkToggle() {
  const { profile, setNetwork } = useNetwork();

  return (
    <div className="flex items-center gap-3 text-xs" role="group" aria-label="Network profile">
      {(["mainnet", "testnet"] as const).map((network) => (
        <button
          key={network}
          type="button"
          aria-pressed={profile.id === network}
          className={`cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 ${
            profile.id === network ? "text-ink underline decoration-1 underline-offset-4" : "text-muted hover:text-ink"
          }`}
          onClick={() => setNetwork(network)}
          disabled={network === "mainnet"}
          title={network === "mainnet" ? "Mainnet deployment is incomplete — Coming Soon" : undefined}
        >
          {network === "mainnet" ? "Mainnet (Coming Soon)" : "Testnet"}
        </button>
      ))}
    </div>
  );
}
