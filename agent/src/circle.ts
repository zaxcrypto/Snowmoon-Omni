import { createHash } from "node:crypto";
import { createPublicClient, erc20Abi, fallback, formatUnits, http, type Address, type Hex } from "viem";
import { parseUnits } from "viem";
import { arcTestnet, baseSepolia, unichainSepolia } from "viem/chains";
import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";

/** The only three chains Circle wallets and CCTP tasks are enabled on (testnet). */
export type CctpChainId = "base-sepolia" | "unichain-sepolia" | "arc-testnet";

export interface CctpChain {
  id: CctpChainId;
  label: string;
  circle: "BASE-SEPOLIA" | "UNI-SEPOLIA" | "ARC-TESTNET";
  chainId: number;
  domain: number;
  usdc: Address;
  rpc: string;
  explorer: string;
  gasSymbol: string;
  /** Arc pays gas in USDC: native and the USDC ERC-20 are one balance, never sum them. */
  usdcIsGas: boolean;
  viemChain: typeof baseSepolia | typeof unichainSepolia | typeof arcTestnet;
}

// Addresses, domains and RPCs from developers.circle.com (CCTP contract addresses, USDC contract addresses, Arc docs).
export const TOKEN_MESSENGER_V2: Address = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";
export const MESSAGE_TRANSMITTER_V2: Address = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275";
export const IRIS_API = (process.env.CIRCLE_IRIS_API || "https://iris-api-sandbox.circle.com").replace(/\/+$/, "");

export const CCTP_CHAINS: Record<CctpChainId, CctpChain> = {
  "base-sepolia": {
    id: "base-sepolia", label: "Base Sepolia", circle: "BASE-SEPOLIA", chainId: 84532, domain: 6,
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", rpc: process.env.CCTP_BASE_SEPOLIA_RPC || "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org", gasSymbol: "ETH", usdcIsGas: false, viemChain: baseSepolia,
  },
  "unichain-sepolia": {
    id: "unichain-sepolia", label: "Unichain Sepolia", circle: "UNI-SEPOLIA", chainId: 1301, domain: 10,
    usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F", rpc: process.env.CCTP_UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org",
    explorer: "https://unichain-sepolia.blockscout.com", gasSymbol: "ETH", usdcIsGas: false, viemChain: unichainSepolia,
  },
  "arc-testnet": {
    id: "arc-testnet", label: "Arc Testnet", circle: "ARC-TESTNET", chainId: 5042002, domain: 26,
    usdc: "0x3600000000000000000000000000000000000000", rpc: process.env.CCTP_ARC_TESTNET_RPC || "https://rpc.testnet.arc.io",
    explorer: "https://testnet.arcscan.app", gasSymbol: "USDC", usdcIsGas: true, viemChain: arcTestnet,
  },
};
CCTP_CHAINS["arc-testnet"].explorer = "https://explorer.testnet.arc.io";
export const CCTP_CHAIN_IDS = Object.keys(CCTP_CHAINS) as CctpChainId[];

const FALLBACK_RPCS: Record<CctpChainId, string[]> = {
  "base-sepolia": ["https://base-sepolia-rpc.publicnode.com"],
  "unichain-sepolia": ["https://unichain-sepolia-rpc.publicnode.com"],
  "arc-testnet": ["https://rpc.testnet.arc.network", "https://arc-testnet.drpc.org"],
};

/** Retries a flaky RPC/API call with exponential backoff (0.8s, 1.6s, 3.2s, … capped at 15s). */
export async function withBackoff<T>(fn: () => Promise<T>, tries = 5, onRetry?: (attempt: number, err: unknown) => void): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= tries - 1) throw e;
      onRetry?.(i + 1, e);
      await new Promise((r) => setTimeout(r, Math.min(15_000, 800 * 2 ** i)));
    }
  }
}

const clients = new Map<CctpChainId, ReturnType<typeof createPublicClient>>();
export function rpcClient(id: CctpChainId) {
  let c = clients.get(id);
  if (!c) {
    const ch = CCTP_CHAINS[id];
    // Official RPC first; a second public endpoint only takes over when the official one errors or times out.
    const urls = [ch.rpc, ...FALLBACK_RPCS[id].filter((u) => u !== ch.rpc)];
    c = createPublicClient({ chain: ch.viemChain, transport: fallback(urls.map((u) => http(u, { retryCount: 3, retryDelay: 400, timeout: 20_000 })), { rank: false }) }) as ReturnType<typeof createPublicClient>;
    clients.set(id, c);
  }
  return c;
}

export const CIRCLE_ENV = ["CIRCLE_API_KEY", "CIRCLE_ENTITY_SECRET", "CIRCLE_WALLET_SET_ID"] as const;
export function circleMissingEnv(): string[] {
  return CIRCLE_ENV.filter((k) => !process.env[k]?.trim());
}

type Sdk = ReturnType<typeof initiateDeveloperControlledWalletsClient>;
let sdk: Sdk | null = null;
function client(): Sdk {
  const missing = circleMissingEnv();
  if (missing.length) throw new Error(`Circle wallet not configured: missing ${missing.join(", ")}`);
  if (!sdk) sdk = initiateDeveloperControlledWalletsClient({ apiKey: process.env.CIRCLE_API_KEY!.trim(), entitySecret: process.env.CIRCLE_ENTITY_SECRET!.trim() });
  return sdk;
}

export interface CircleWallet { address: Address; ids: Partial<Record<CctpChainId, string>> }
let wallet: CircleWallet | null = null;
let walletPromise: Promise<CircleWallet> | null = null;

/** One EOA address on all three chains: reuse the wallet set's EOA, derive it onto any missing chain, create it if none exists. */
export function ensureCircleWallet(): Promise<CircleWallet> {
  if (wallet) return Promise.resolve(wallet);
  walletPromise ??= (async () => {
    const c = client();
    const walletSetId = process.env.CIRCLE_WALLET_SET_ID!.trim();
    const wanted = (process.env.CIRCLE_WALLET_ADDRESS || "").toLowerCase();
    const list = (await c.listWallets({ walletSetId, pageSize: 50 })).data?.wallets ?? [];
    const eoas = list.filter((w) => w.accountType === "EOA" && w.state === "LIVE" && (!wanted || w.address.toLowerCase() === wanted));
    let anchor = eoas.find((w) => CCTP_CHAIN_IDS.some((id) => CCTP_CHAINS[id].circle === w.blockchain)) ?? eoas[0];
    if (!anchor) {
      const created = (await c.createWallets({ accountType: "EOA", blockchains: ["BASE-SEPOLIA"], count: 1, walletSetId, idempotencyKey: uuidFrom(`snowmoon-wallet:${walletSetId}`) })).data?.wallets ?? [];
      anchor = created[0];
      if (!anchor) throw new Error("Circle createWallets returned no wallet");
    }
    const address = anchor.address as Address;
    const ids: CircleWallet["ids"] = {};
    for (const id of CCTP_CHAIN_IDS) {
      const ch = CCTP_CHAINS[id];
      const existing = [...eoas, anchor].find((w) => w.blockchain === ch.circle && w.address.toLowerCase() === address.toLowerCase());
      if (existing) { ids[id] = existing.id; continue; }
      const derived = (await c.deriveWallet({ id: anchor.id, blockchain: ch.circle })).data?.wallet;
      if (derived) ids[id] = derived.id;
    }
    wallet = { address, ids };
    return wallet;
  })().catch((e) => { walletPromise = null; throw e; });
  return walletPromise;
}

export interface ChainBalance { chain: CctpChainId; label: string; usdc: string; usdcRaw: string; gas: string; gasRaw: string; gasSymbol: string; error?: string }

/** Balances straight from each chain's official RPC (USDC ERC-20, 6 decimals; native gas, 18). */
export async function chainBalance(id: CctpChainId, address: Address): Promise<ChainBalance> {
  const ch = CCTP_CHAINS[id];
  const pc = rpcClient(id);
  try {
    const [usdc, gas] = await Promise.all([
      pc.readContract({ address: ch.usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      pc.getBalance({ address }),
    ]);
    return { chain: id, label: ch.label, usdc: formatUnits(usdc, 6), usdcRaw: usdc.toString(), gas: ch.usdcIsGas ? formatUnits(usdc, 6) : formatUnits(gas, 18), gasRaw: ch.usdcIsGas ? usdc.toString() : gas.toString(), gasSymbol: ch.gasSymbol };
  } catch (e) {
    return { chain: id, label: ch.label, usdc: "0", usdcRaw: "0", gas: "0", gasRaw: "0", gasSymbol: ch.gasSymbol, error: e instanceof Error ? e.message.slice(0, 160) : String(e) };
  }
}

export async function walletOverview() {
  const missing = circleMissingEnv();
  if (missing.length) return { configured: false as const, missing, chains: CCTP_CHAIN_IDS.map((id) => ({ id, label: CCTP_CHAINS[id].label })) };
  try {
    const w = await ensureCircleWallet();
    const balances = await Promise.all(CCTP_CHAIN_IDS.map((id) => chainBalance(id, w.address)));
    return { configured: true as const, address: w.address, walletIds: w.ids, accountType: "EOA", balances, explorers: Object.fromEntries(CCTP_CHAIN_IDS.map((id) => [id, CCTP_CHAINS[id].explorer])) };
  } catch (e) {
    return { configured: false as const, missing: [], error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
  }
}

/** Deterministic UUID (v4 layout) so a retried step reuses Circle's idempotency key and can never execute twice. */
export function uuidFrom(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const TERMINAL = new Set(["COMPLETE", "FAILED", "DENIED", "CANCELLED"]);

export interface CircleTxResult { circleId: string; txHash: Hex; state: string }

async function waitCircle(id: string, signal?: AbortSignal, timeoutMs = 300_000): Promise<CircleTxResult> {
  const c = client();
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new Error("aborted");
    const tx = (await c.getTransaction({ id })).data?.transaction;
    // CONFIRMED = mined with a hash; the caller verifies the receipt on the official RPC itself, so no need to wait ~3 min for COMPLETE.
    if (tx && tx.txHash && (tx.state === "CONFIRMED" || tx.state === "COMPLETE")) return { circleId: id, txHash: tx.txHash as Hex, state: String(tx.state) };
    if (tx && TERMINAL.has(String(tx.state))) {
      if (tx.state !== "COMPLETE" || !tx.txHash) throw new Error(`Circle transaction ${id} ended ${tx.state}${tx.errorReason ? `: ${tx.errorReason}` : ""}`);
      return { circleId: id, txHash: tx.txHash as Hex, state: String(tx.state) };
    }
    if (Date.now() > until) throw new Error(`Circle transaction ${id} still ${tx?.state ?? "unknown"} after ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 2500));
  }
}

/** Contract call from the Circle EOA on `chain`; `key` makes it exactly-once. */
export async function circleExecute(chain: CctpChainId, key: string, contractAddress: Address, abiFunctionSignature: string, abiParameters: (string | number | boolean)[], signal?: AbortSignal, onSubmitted?: (circleId: string) => void): Promise<CircleTxResult> {
  const w = await ensureCircleWallet();
  const walletId = w.ids[chain];
  if (!walletId) throw new Error(`No Circle wallet on ${CCTP_CHAINS[chain].label}`);
  const res = await client().createContractExecutionTransaction({
    walletId, contractAddress, abiFunctionSignature, abiParameters,
    fee: { type: "level", config: { feeLevel: "MEDIUM" } }, idempotencyKey: uuidFrom(key),
  });
  const id = res.data?.id;
  if (!id) throw new Error("Circle did not return a transaction id");
  onSubmitted?.(id);
  return waitCircle(id, signal);
}

/** Exact USDC transfer from the Circle EOA: a plain ERC-20 transfer() so the delivery is the same on every chain (Arc's USDC included). */
export async function circleTransferUsdc(chain: CctpChainId, key: string, to: Address, amount: string, signal?: AbortSignal, onSubmitted?: (circleId: string) => void): Promise<CircleTxResult> {
  return circleExecute(chain, `${key}:erc20`, CCTP_CHAINS[chain].usdc, "transfer(address,uint256)", [to, parseUnits(amount, 6).toString()], signal, onSubmitted);
}

export async function resumeCircleTx(id: string, signal?: AbortSignal): Promise<CircleTxResult> {
  return waitCircle(id, signal);
}

/** Independent check against the chain's official RPC: the receipt must exist with status 1. */
export async function verifyOnRpc(chain: CctpChainId, hash: Hex): Promise<{ ok: boolean; block: string }> {
  const r = await rpcClient(chain).waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 2_000 });
  return { ok: r.status === "success", block: r.blockNumber.toString() };
}
