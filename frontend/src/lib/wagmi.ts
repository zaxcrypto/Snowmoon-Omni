import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  injectedWallet,
  metaMaskWallet,
  rainbowWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { createConfig, fallback, http } from "wagmi";
import { base, baseSepolia } from "viem/chains";
import { PROFILES, WALLETCONNECT_PROJECT_ID } from "./config";

// Without a WalletConnect project id only the injected (browser extension) wallet is offered,
// so the app works out of the box with zero API keys.
const wallets = WALLETCONNECT_PROJECT_ID
  ? [injectedWallet, metaMaskWallet, coinbaseWallet, rainbowWallet, walletConnectWallet]
  : [injectedWallet];

const connectors = connectorsForWallets([{ groupName: "Wallets", wallets }], {
  appName: "SnowMoon Omni",
  projectId: WALLETCONNECT_PROJECT_ID || "snowmoon-omni-injected-only",
});

// Primary RPC first (env-configurable, e.g. Alchemy), official endpoints behind it — duplicates removed
// for the default case where the primary IS the official endpoint.
function dedupeRpc(...urls: string[]): string[] {
  return [...new Set(urls)];
}

export const wagmiConfig = createConfig({
  chains: [base, baseSepolia],
  connectors,
  transports: {
    [base.id]: fallback(dedupeRpc(PROFILES.mainnet.baseRpc, "https://mainnet.base.org").map((u) => http(u))),
    [baseSepolia.id]: fallback(dedupeRpc(PROFILES.testnet.baseRpc, "https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com").map((u) => http(u))),
  },
  // Plain eth_call per read, so the app also works against a local Anvil fork without Multicall3.
  batch: { multicall: false },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
