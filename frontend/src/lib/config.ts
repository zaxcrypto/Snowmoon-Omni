import { isAddress, type Address } from "viem";
import { base, baseSepolia } from "viem/chains";

const addr = (v: string | undefined): Address | undefined => (v && isAddress(v) ? (v as Address) : undefined);

export const IS_MAINNET = process.env.NEXT_PUBLIC_NETWORK === "base";
export const BASE_CHAIN = IS_MAINNET ? base : baseSepolia;
export const BASE_CHAIN_ID = BASE_CHAIN.id;
export const BASE_SEPOLIA_ID = BASE_CHAIN_ID;
export const REACTIVE_CHAIN_ID = IS_MAINNET ? 1597 : 5318007;
export const REACTIVE_LASNA_ID = REACTIVE_CHAIN_ID;
export const BASE_LABEL = IS_MAINNET ? "Base · 8453" : "Base Sepolia · 84532";
export const REACTIVE_LABEL = IS_MAINNET ? "Reactive · 1597" : "Reactive · 5318007";

export const ESCROW_ADDRESS = addr(process.env.NEXT_PUBLIC_ESCROW_ADDRESS);
export const USDC_ADDRESS = addr(process.env.NEXT_PUBLIC_USDC_ADDRESS || (IS_MAINNET ? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" : undefined));
export const REACTIVE_ADDRESS = addr(process.env.NEXT_PUBLIC_REACTIVE_ADDRESS);
export const FLOAT_POOL_ADDRESS = addr(process.env.NEXT_PUBLIC_FLOAT_POOL_ADDRESS);
export const PRIMARY_AGENT = addr(process.env.NEXT_PUBLIC_PRIMARY_AGENT);
export const BACKUP_AGENT = addr(process.env.NEXT_PUBLIC_BACKUP_AGENT);

export const AGENT_URL = (process.env.NEXT_PUBLIC_AGENT_URL || "http://localhost:8787").replace(/\/+$/, "");
export const BASE_RPC_URL = process.env.NEXT_PUBLIC_BASE_RPC_URL || process.env.NEXT_PUBLIC_BASE_SEPOLIA_RPC_URL || (IS_MAINNET ? "https://mainnet.base.org" : "https://sepolia.base.org");
export const REACTIVE_RPC_URL = process.env.NEXT_PUBLIC_REACTIVE_RPC_URL || (IS_MAINNET ? "https://mainnet-rpc.rnk.dev/" : "https://lasna-rpc.rnk.dev/");
export const WALLETCONNECT_PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || "";

export const BASESCAN = IS_MAINNET ? "https://basescan.org" : "https://sepolia.basescan.org";
export const REACTSCAN = IS_MAINNET ? "https://reactscan.net" : "https://lasna.reactscan.net";

export const USDC_DECIMALS = 6;
export const MINT_AMOUNT = 1_000_000_000n; // 1,000 USDC

export const TIERS = IS_MAINNET ? [
  { name: "FAST_SCAN", label: "Fast Scan", model: "gemini-2.5-flash", range: "< 0.50 USDC" },
  { name: "STANDARD_AUDIT", label: "Standard Audit", model: "deepseek-v3.2", range: "0.50–0.99 USDC" },
  { name: "DEEP_REASONING", label: "Deep Reasoning", model: "claude-sonnet-4-5", range: "≥ 1.00 USDC" },
] as const : [
  { name: "FAST_SCAN", label: "Fast Scan", model: "gemini-2.5-flash", range: "< 5 USDC" },
  { name: "STANDARD_AUDIT", label: "Standard Audit", model: "deepseek-v3.2", range: "5–14 USDC" },
  { name: "DEEP_REASONING", label: "Deep Reasoning", model: "claude-sonnet-4-5", range: "≥ 15 USDC" },
] as const;

export function tierIndexForBudget(usdc: number): 0 | 1 | 2 {
  return usdc >= (IS_MAINNET ? 1 : 15) ? 2 : usdc >= (IS_MAINNET ? 0.5 : 5) ? 1 : 0;
}

export const BUDGET_PRESETS = IS_MAINNET ? [0.1, 0.5, 1] as const : [2, 10, 15] as const;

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
