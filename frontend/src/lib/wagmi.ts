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
import { BASE_CHAIN, BASE_RPC_URL, WALLETCONNECT_PROJECT_ID } from "./config";

// Without a WalletConnect project id only the injected (browser extension) wallet is offered,
// so the app works out of the box with zero API keys.
const wallets = WALLETCONNECT_PROJECT_ID
  ? [injectedWallet, metaMaskWallet, coinbaseWallet, rainbowWallet, walletConnectWallet]
  : [injectedWallet];

const connectors = connectorsForWallets([{ groupName: "Wallets", wallets }], {
  appName: "SnowMoon Omni",
  projectId: WALLETCONNECT_PROJECT_ID || "snowmoon-omni-injected-only",
});

export const wagmiConfig = createConfig({
  chains: [BASE_CHAIN],
  connectors,
  // Reads go through /api/rpc so the Alchemy key stays server-side; falls back to the public RPC.
  transports: {
    [base.id]: fallback([http("/api/rpc"), http(BASE_RPC_URL)]),
    [baseSepolia.id]: fallback([http("/api/rpc"), http(BASE_RPC_URL)]),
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
