"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { PROFILES, type NetworkId, type NetworkProfile } from "./config";

interface NetworkContextValue {
  profile: NetworkProfile;
  setNetwork: (network: NetworkId) => void;
}

const NetworkContext = createContext<NetworkContextValue | null>(null);

export function NetworkProvider({ children }: { children: ReactNode }) {
  const [network, setNetworkState] = useState<NetworkId>("mainnet");

  useEffect(() => {
    const stored = window.localStorage.getItem("snowmoon.network");
    if (stored === "mainnet" || stored === "testnet") setNetworkState(stored);
  }, []);

  const setNetwork = useCallback((next: NetworkId) => {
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
