"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { PROFILES, type NetworkId, type NetworkProfile } from "./config";

interface NetworkContextValue {
  profile: NetworkProfile;
  setNetwork: (network: NetworkId) => void;
}

const NetworkContext = createContext<NetworkContextValue | null>(null);

export function NetworkProvider({ children }: { children: ReactNode }) {
  // TESTNET-LOCKED: mainnet deployment is incomplete and disabled product-wide.
  // The lock is enforced here — the single source of truth — so no surface (toggle clicks,
  // stale localStorage, future URL params) can ever put the app into mainnet mode.
  const [network, setNetworkState] = useState<NetworkId>("testnet");

  useEffect(() => {
    // Scrub any pre-lock stored value: even "mainnet" written by an older build is ignored.
    if (window.localStorage.getItem("snowmoon.network") !== "testnet") {
      window.localStorage.setItem("snowmoon.network", "testnet");
    }
  }, []);

  const setNetwork = useCallback((next: NetworkId) => {
    if (next !== "testnet") return; // mainnet locked — Coming Soon
    window.localStorage.setItem("snowmoon.network", next);
    setNetworkState(next);
  }, []);
  const value = useMemo(() => ({ profile: PROFILES[network], setNetwork }), [network, setNetwork]);

  return <NetworkContext.Provider value={value}>{children}</NetworkContext.Provider>;
}

export function useNetwork(): NetworkContextValue {
  const value = useContext(NetworkContext);
  if (!value) throw new Error("useNetwork must be used within NetworkProvider");
  return value;
}
