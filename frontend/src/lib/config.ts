import { isAddress, type Address } from "viem";
import { base, baseSepolia } from "viem/chains";

const address = (value: string | undefined, fallback: string): Address | undefined => {
  const candidate = value || fallback;
  return isAddress(candidate) ? candidate : undefined;
};

const mainnetTiers = [
  { name: "FAST_SCAN", label: "Fast Scan", model: "gemini-2.5-flash", range: "< 0.50 USDC" },
  { name: "STANDARD_AUDIT", label: "Standard Audit", model: "deepseek-v3.2", range: "0.50–0.99 USDC" },
  { name: "DEEP_REASONING", label: "Deep Reasoning", model: "claude-sonnet-4-5", range: "≥ 1.00 USDC" },
] as const;

const testnetTiers = [
  { name: "FAST_SCAN", label: "Fast Scan", model: "gemini-2.5-flash", range: "< 5 USDC" },
  { name: "STANDARD_AUDIT", label: "Standard Audit", model: "deepseek-v3.2", range: "5–14 USDC" },
  { name: "DEEP_REASONING", label: "Deep Reasoning", model: "claude-sonnet-4-5", range: "≥ 15 USDC" },
] as const;

export type NetworkId = "mainnet" | "testnet";
export interface NetworkProfile {
  id: NetworkId;
  label: string;
  baseChain: typeof base | typeof baseSepolia;
  reactiveChainId: number;
  baseLabel: string;
  reactiveLabel: string;
  escrowDeployBlock?: number;
  reactiveDeployBlock?: number;
  escrowAddress?: Address;
  usdcAddress?: Address;
  reactiveAddress?: Address;
  floatPoolAddress?: Address;
  primaryAgent?: Address;
  backupAgent?: Address;
  agentUrl: string;
  baseRpc: string;
  reactiveRpc: string;
  basescanUrl: string;
  reactscanUrl: string;
  tiers: typeof mainnetTiers | typeof testnetTiers;
  budgetPresets: readonly number[];
  tierIndexForBudget: (usdc: number) => 0 | 1 | 2;
  canMint: boolean;
}

export const PROFILES: Record<NetworkId, NetworkProfile> = {
  mainnet: {
    id: "mainnet",
    label: "Mainnet",
    baseChain: base,
    reactiveChainId: 1597,
    baseLabel: "Base · 8453",
    reactiveLabel: "Reactive · 1597",
    escrowAddress: address(process.env.NEXT_PUBLIC_MAINNET_ESCROW_ADDRESS, "0xfd3b02772afcaa74023c90e8c3a6aca4dfcf21db"),
    usdcAddress: address(process.env.NEXT_PUBLIC_MAINNET_USDC_ADDRESS, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    reactiveAddress: address(process.env.NEXT_PUBLIC_MAINNET_REACTIVE_ADDRESS, "0x9d620fd3be140f1c227876ccf208c8bd5e11d5a4"),
    floatPoolAddress: address(process.env.NEXT_PUBLIC_MAINNET_FLOAT_POOL_ADDRESS, "0xf00150705188661fcd03d0dd35a97ad09e133bf6"),
    primaryAgent: address(process.env.NEXT_PUBLIC_MAINNET_PRIMARY_AGENT, "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4"),
    backupAgent: address(process.env.NEXT_PUBLIC_MAINNET_BACKUP_AGENT, "0x0FCbD06cc0675F4baFD920E21d9046498337600E"),
    agentUrl: (process.env.NEXT_PUBLIC_MAINNET_AGENT_URL || "https://agent-mainnet-production-1527ccbe.up.railway.app").replace(/\/+$/, ""),
    baseRpc: process.env.NEXT_PUBLIC_MAINNET_BASE_RPC_URL || "https://mainnet.base.org",
    reactiveRpc: process.env.NEXT_PUBLIC_MAINNET_REACTIVE_RPC_URL || "https://mainnet-rpc.rnk.dev/",
    basescanUrl: "https://basescan.org",
    reactscanUrl: "https://reactscan.net",
    tiers: mainnetTiers,
    budgetPresets: [0.1, 0.5, 1],
    tierIndexForBudget: (usdc) => usdc >= 1 ? 2 : usdc >= 0.5 ? 1 : 0,
    canMint: false,
  },
  testnet: {
    id: "testnet",
    label: "Testnet",
    baseChain: baseSepolia,
    reactiveChainId: 5318007,
    baseLabel: "Base Sepolia · 84532",
    reactiveLabel: "Reactive · 5318007",
    escrowDeployBlock: Number(process.env.NEXT_PUBLIC_TESTNET_ESCROW_DEPLOY_BLOCK || 61957424),
    reactiveDeployBlock: Number(process.env.NEXT_PUBLIC_TESTNET_REACTIVE_DEPLOY_BLOCK || 8938995),
    escrowAddress: address(process.env.NEXT_PUBLIC_TESTNET_ESCROW_ADDRESS, "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e"),
    usdcAddress: address(process.env.NEXT_PUBLIC_TESTNET_USDC_ADDRESS, "0x036CbD53842c5426634e7929541eC2318f3dCF7e"),
    reactiveAddress: address(process.env.NEXT_PUBLIC_TESTNET_REACTIVE_ADDRESS, "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8"),
    floatPoolAddress: address(process.env.NEXT_PUBLIC_TESTNET_FLOAT_POOL_ADDRESS, "0xb42009d20F470631B253F4B01781A1eaC7BE29ed"),
    primaryAgent: address(process.env.NEXT_PUBLIC_TESTNET_PRIMARY_AGENT, "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4"),
    backupAgent: address(process.env.NEXT_PUBLIC_TESTNET_BACKUP_AGENT, "0x0FCbD06cc0675F4baFD920E21d9046498337600E"),
    agentUrl: (process.env.NEXT_PUBLIC_TESTNET_AGENT_URL || "https://agent-production-3465c7d9.up.railway.app").replace(/\/+$/, ""),
    baseRpc: process.env.NEXT_PUBLIC_TESTNET_BASE_RPC_URL || "https://sepolia.base.org",
    reactiveRpc: process.env.NEXT_PUBLIC_TESTNET_REACTIVE_RPC_URL || "https://lasna-rpc.rnk.dev/",
    basescanUrl: "https://sepolia.basescan.org",
    reactscanUrl: "https://lasna.reactscan.net",
    tiers: testnetTiers,
    budgetPresets: [2, 10, 15],
    tierIndexForBudget: (usdc) => usdc >= 15 ? 2 : usdc >= 5 ? 1 : 0,
    canMint: false,
  },
};

export const WALLETCONNECT_PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || "";

export const USDC_DECIMALS = 6;
export const MINT_AMOUNT = 1_000_000_000n; // 1,000 USDC

export const TIMER_PRESETS = {
  fast: { label: "Demo Fast-Mode", detail: "60s heartbeat · 120s review", heartbeat: 60, execution: 300, review: 120 },
  standard: { label: "Standard", detail: "5m heartbeat · 24h review", heartbeat: 300, execution: 3600, review: 86400 },
} as const;
export type TimerPreset = keyof typeof TIMER_PRESETS;

export const STATUS = ["OPEN", "IN_PROGRESS", "REASSIGNED", "SUBMITTED", "APPROVED", "AUTO_RELEASED", "REFUNDED"] as const;
export const STATUS_LABEL = ["Open", "In progress", "Reassigned", "Submitted", "Approved", "Auto-released", "Refunded"] as const;

export const SAMPLE_CONTRACT = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract SnowVault {
    mapping(address => uint256) public balances;
    address public owner;
    uint256 public unlockBlock;

    constructor() {
        owner = msg.sender;
        unlockBlock = block.number + 100;
    }

    function deposit() external payable {
        balances[msg.sender] += msg.value;
    }

    function setOwner(address newOwner) public {
        owner = newOwner;
    }

    function withdraw() public {
        require(block.number >= unlockBlock, "locked");
        uint256 amount = balances[msg.sender];
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
        balances[msg.sender] = 0;
    }
}
`;
