import { base, baseSepolia } from "viem/chains";

export type NetworkName = "base" | "base-sepolia";

export const NETWORK_NAME: NetworkName = process.env.NETWORK === "base" ? "base" : "base-sepolia";

export const NETWORK_PROFILE = NETWORK_NAME === "base"
  ? {
      name: NETWORK_NAME,
      chain: base,
      chainId: 8453,
      caip2: "eip155:8453",
      baseRpcUrl: process.env.BASE_RPC_URL || "https://mainnet.base.org",
      baseRpcFallbackUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
      baseExplorer: "https://basescan.org",
      reactiveChainId: 1597,
      reactiveRpcUrl: process.env.REACTIVE_RPC_URL || "https://mainnet-rpc.rnk.dev/",
      reactiveExplorer: "https://reactscan.net",
      identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
      defaultUsdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    }
  : {
      name: NETWORK_NAME,
      chain: baseSepolia,
      chainId: 84532,
      caip2: "eip155:84532",
      baseRpcUrl: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
      baseRpcFallbackUrls: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
      baseExplorer: "https://sepolia.basescan.org",
      reactiveChainId: 5318007,
      reactiveRpcUrl: process.env.REACTIVE_LASNA_RPC_URL || "https://lasna-rpc.rnk.dev/",
      reactiveExplorer: "https://lasna.reactscan.net",
      identityRegistry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
      defaultUsdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    };
