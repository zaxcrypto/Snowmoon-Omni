import { createHash } from "node:crypto";
import { createPublicClient, erc20Abi, fallback, formatUnits, getAddress, http, isAddress, type Address, type Hex } from "viem";
import { parseUnits } from "viem";
import { baseSepolia, unichainSepolia } from "viem/chains";
import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";
import { kvGet, kvSet } from "./db.js";

/** The only chains Circle wallets and CCTP tasks are enabled on (testnet). */
export type CctpChainId = "base-sepolia" | "unichain-sepolia";

export interface CctpChain {
  id: CctpChainId;
  label: string;
  circle: "BASE-SEPOLIA" | "UNI-SEPOLIA";
  chainId: number;
  domain: number;
  usdc: Address;
  rpc: string;
  explorer: string;
  gasSymbol: string;
  viemChain: typeof baseSepolia | typeof unichainSepolia;
}

// Addresses, domains and RPCs from developers.circle.com.
export const TOKEN_MESSENGER_V2: Address = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";
export const MESSAGE_TRANSMITTER_V2: Address = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275";
export const IRIS_API = (process.env.CIRCLE_IRIS_API || "https://iris-api-sandbox.circle.com").replace(/\/+$/, "");

export const CCTP_CHAINS: Record<CctpChainId, CctpChain> = {
  "base-sepolia": {
    id: "base-sepolia", label: "Base Sepolia", circle: "BASE-SEPOLIA", chainId: 84532, domain: 6,
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", rpc: process.env.CCTP_BASE_SEPOLIA_RPC || "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org", gasSymbol: "ETH", viemChain: baseSepolia,
  },
  "unichain-sepolia": {
    id: "unichain-sepolia", label: "Unichain Sepolia", circle: "UNI-SEPOLIA", chainId: 1301, domain: 10,
    usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F", rpc: process.env.CCTP_UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org",
    explorer: "https://unichain-sepolia.blockscout.com", gasSymbol: "ETH", viemChain: unichainSepolia,
  },
};
export const CCTP_CHAIN_IDS = Object.keys(CCTP_CHAINS) as CctpChainId[];

const FALLBACK_RPCS: Record<CctpChainId, string[]> = {
  "base-sepolia": ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
  "unichain-sepolia": ["https://sepolia.unichain.org", "https://unichain-sepolia-rpc.publicnode.com"],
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
    c = createPublicClient({ chain: ch.viemChain, transport: fallback(urls.map((u) => http(u, { retryCount: 0, timeout: 8_000 })), { rank: false }) }) as ReturnType<typeof createPublicClient>;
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
const userWallets = new Map<string, CircleWallet>();
const userWalletPromises = new Map<string, Promise<{ wallet: CircleWallet; steps: string[] }>>();

function parseCircleWallet(raw: string | null): CircleWallet | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { address?: unknown; ids?: Record<string, unknown> };
    if (typeof value.address !== "string" || !isAddress(value.address)) return null;
    const ids: CircleWallet["ids"] = {};
    for (const id of CCTP_CHAIN_IDS) if (typeof value.ids?.[id] === "string") ids[id] = value.ids[id] as string;
    return { address: getAddress(value.address), ids };
  } catch {
    return null;
  }
}

function walletSetId(): string {
  const id = process.env.CIRCLE_WALLET_SET_ID?.trim();
  if (!id) throw new Error("Circle wallet not configured: missing CIRCLE_WALLET_SET_ID");
  return id;
}

async function listOwnerWallets(owner: Address) {
  return (await client().listWallets({ walletSetId: walletSetId(), refId: owner.toLowerCase(), pageSize: 50 })).data?.wallets ?? [];
}

export async function getUserCircleWallet(owner: Address): Promise<CircleWallet | null> {
  const key = owner.toLowerCase();
  const cached = userWallets.get(key);
  if (cached) return cached;
  const stored = parseCircleWallet(await kvGet(`circle:user:${key}`));
  if (stored) {
    userWallets.set(key, stored);
    return stored;
  }
  if (circleMissingEnv().length) return null;
  const entries = (await listOwnerWallets(owner)).filter((w) => w.accountType === "EOA" && w.state === "LIVE");
  if (!entries.length) return null;
  const anchor = entries.find((w) => w.blockchain === "BASE-SEPOLIA") ?? entries[0]!;
  const ids: CircleWallet["ids"] = {};
  for (const id of CCTP_CHAIN_IDS) {
    const found = entries.find((w) => w.blockchain === CCTP_CHAINS[id].circle && w.address.toLowerCase() === anchor.address.toLowerCase());
    if (found) ids[id] = found.id;
  }
  const found = { address: getAddress(anchor.address), ids };
  userWallets.set(key, found);
  return found;
}

export async function ensureUserCircleWallet(owner: Address): Promise<{ wallet: CircleWallet; steps: string[] }> {
  const key = owner.toLowerCase();
  const pending = userWalletPromises.get(key);
  if (pending) return pending;
  const run = (async () => {
    const c = client();
    const setId = walletSetId();
    const entries = (await listOwnerWallets(owner)).filter((w) => w.accountType === "EOA" && w.state === "LIVE");
    const steps: string[] = [];
    let anchor = entries.find((w) => w.blockchain === "BASE-SEPOLIA") ?? entries[0];
    if (!anchor) {
      const created = (await c.createWallets({
        accountType: "EOA", blockchains: ["BASE-SEPOLIA"], count: 1, walletSetId: setId,
        metadata: [{ name: "SnowMoon Agent Wallet", refId: key }],
        idempotencyKey: uuidFrom(`circle:user:${key}:base-sepolia`),
      })).data?.wallets ?? [];
      anchor = created[0];
      if (!anchor) throw new Error("Circle createWallets returned no Base Sepolia wallet");
      steps.push("Created your Circle EOA on Base Sepolia.");
    } else {
      steps.push("Found your Circle EOA by owner refId.");
    }
    const address = getAddress(anchor.address);
    const ids: CircleWallet["ids"] = {};
    for (const id of CCTP_CHAIN_IDS) {
      const chain = CCTP_CHAINS[id];
      const existing = entries.find((w) => w.blockchain === chain.circle && w.address.toLowerCase() === address.toLowerCase())
        ?? (anchor.blockchain === chain.circle ? anchor : undefined);
      if (existing) {
        ids[id] = existing.id;
        if (id === "base-sepolia" && entries.length) steps.push("Base Sepolia wallet is ready.");
        if (id === "unichain-sepolia") steps.push("Unichain Sepolia wallet is ready.");
        continue;
      }
      const derived = (await c.deriveWallet({
        id: anchor.id, blockchain: chain.circle,
        metadata: { name: "SnowMoon Agent Wallet", refId: key },
      })).data?.wallet;
      if (!derived || derived.address.toLowerCase() !== address.toLowerCase()) {
        throw new Error(`Circle could not derive the same wallet address on ${chain.label}`);
      }
      ids[id] = derived.id;
      steps.push(`Derived the same Circle EOA on ${chain.label}.`);
    }
    const result = { address, ids };
    userWallets.set(key, result);
    await kvSet(`circle:user:${key}`, JSON.stringify(result));
    await kvSet(`circle:address:${address.toLowerCase()}`, key);
    return { wallet: result, steps };
  })().finally(() => userWalletPromises.delete(key));
  userWalletPromises.set(key, run);
  return run;
}

export async function findCircleWalletByAddress(address: Address): Promise<CircleWallet | null> {
  const normalized = getAddress(address);
  for (const found of userWallets.values()) if (found.address.toLowerCase() === normalized.toLowerCase()) return found;
  const owner = await kvGet(`circle:address:${normalized.toLowerCase()}`);
  if (owner && isAddress(owner)) {
    const found = await getUserCircleWallet(getAddress(owner));
    if (found?.address.toLowerCase() === normalized.toLowerCase()) return found;
  }
  if (circleMissingEnv().length) return null;
  const entries = (await client().listWallets({ walletSetId: walletSetId(), address: normalized, pageSize: 50 })).data?.wallets ?? [];
  const matches = entries.filter((w) => w.accountType === "EOA" && w.state === "LIVE" && w.address.toLowerCase() === normalized.toLowerCase());
  const ids: CircleWallet["ids"] = {};
  for (const id of CCTP_CHAIN_IDS) {
    const found = matches.find((w) => w.blockchain === CCTP_CHAINS[id].circle);
    if (found) ids[id] = found.id;
  }
  return Object.keys(ids).length ? { address: normalized, ids } : null;
}

export async function circleWalletForTaskClient(clientAddress: Address): Promise<CircleWallet> {
  return (await findCircleWalletByAddress(clientAddress)) ?? ensureCircleWallet();
}

/** One EOA address on both chains: reuse the wallet set's EOA, derive it onto any missing chain, create it if none exists. */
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
    return { chain: id, label: ch.label, usdc: formatUnits(usdc, 6), usdcRaw: usdc.toString(), gas: formatUnits(gas, 18), gasRaw: gas.toString(), gasSymbol: ch.gasSymbol };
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
export async function circleExecute(chain: CctpChainId, key: string, contractAddress: Address, abiFunctionSignature: string, abiParameters: (string | number | boolean)[], signal?: AbortSignal, onSubmitted?: (circleId: string) => void | Promise<void>, selectedWallet?: CircleWallet): Promise<CircleTxResult> {
  const w = selectedWallet ?? await ensureCircleWallet();
  const walletId = w.ids[chain];
  if (!walletId) throw new Error(`No Circle wallet on ${CCTP_CHAINS[chain].label}`);
  const res = await client().createContractExecutionTransaction({
    walletId, contractAddress, abiFunctionSignature, abiParameters,
    fee: { type: "level", config: { feeLevel: "MEDIUM" } }, idempotencyKey: uuidFrom(key),
  });
  const id = res.data?.id;
  if (!id) throw new Error("Circle did not return a transaction id");
  await onSubmitted?.(id);
  return waitCircle(id, signal);
}

/** Exact native ETH transfer from the Circle EOA (no token contract). */
export async function circleTransferNative(chain: CctpChainId, key: string, to: Address, amountEth: string, signal?: AbortSignal, onSubmitted?: (circleId: string) => void | Promise<void>, selectedWallet?: CircleWallet): Promise<CircleTxResult> {
  const w = selectedWallet ?? await ensureCircleWallet();
  const walletId = w.ids[chain];
  if (!walletId) throw new Error(`No Circle wallet on ${CCTP_CHAINS[chain].label}`);
  const payload = {
    walletId, destinationAddress: to, amount: [amountEth],
    tokenAddress: "", blockchain: CCTP_CHAINS[chain].circle,
    fee: { type: "level", config: { feeLevel: "MEDIUM" } }, idempotencyKey: uuidFrom(key),
  } as unknown as Parameters<ReturnType<typeof client>["createTransaction"]>[0];
  let res;
  try {
    res = await client().createTransaction(payload);
  } catch (e) {
    const ax = e as { response?: { data?: unknown; status?: number }; code?: string; message?: string };
    const detail = JSON.stringify(ax.response?.data ?? null)?.slice(0, 400);
    throw new Error(`${ax.message ?? e} [native-transfer debug: status=${ax.response?.status ?? "?"} code=${ax.code ?? "?"} wallet=${walletId.slice(0, 8)} body=${detail}]`);
  }
  const id = res.data?.id;
  if (!id) throw new Error("Circle did not return a transaction id");
  await onSubmitted?.(id);
  return waitCircle(id, signal);
}

/** Reactive Lasna (5318007) — read-only native lREACT balance for the unified EVM address.
 *  Circle's signing API rejects chainId 5318007 (error 155807), so lREACT is display-only. */
export const LASNA_RPC = "https://lasna-rpc.rnk.dev/";
export async function lasnaReactBalance(address: Address): Promise<string> {
  try {
    const res = await fetch(LASNA_RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }),
      signal: AbortSignal.timeout(8_000),
    });
    const json = await res.json() as { result?: string };
    if (!json.result) return "0";
    return formatUnits(BigInt(json.result), 18);
  } catch { return "0"; }
}

/** Exact USDC transfer from the Circle EOA. */
export async function circleTransferUsdc(chain: CctpChainId, key: string, to: Address, amount: string, signal?: AbortSignal, onSubmitted?: (circleId: string) => void | Promise<void>, selectedWallet?: CircleWallet): Promise<CircleTxResult> {
  return circleExecute(chain, `${key}:erc20`, CCTP_CHAINS[chain].usdc, "transfer(address,uint256)", [to, parseUnits(amount, 6).toString()], signal, onSubmitted, selectedWallet);
}

export async function resumeCircleTx(id: string, signal?: AbortSignal): Promise<CircleTxResult> {
  return waitCircle(id, signal);
}

/** Independent check against the chain's official RPC: the receipt must exist with status 1. */
export async function verifyOnRpc(chain: CctpChainId, hash: Hex): Promise<{ ok: boolean; block: string }> {
  const r = await rpcClient(chain).waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 2_000 });
  return { ok: r.status === "success", block: r.blockNumber.toString() };
}
