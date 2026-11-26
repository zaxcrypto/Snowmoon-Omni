import { createPublicClient, createWalletClient, defineChain, erc20Abi, formatUnits, http, parseUnits, type Address, type Hex } from "viem";
import { baseSepolia, unichainSepolia } from "viem/chains";
import type { PrivateKeyAccount } from "viem/accounts";
import { withBackoff, CCTP_CHAINS, type CctpChainId } from "./circle.js";

// Direct on-chain execution engine — every transaction is signed locally by the
// user's SnowMoon Native Wallet (decrypted in memory) and broadcast to official
// RPCs. No Circle Wallets API in the path: no idempotency-key failures, no
// asset/allowlist rejection, and full support for any EVM chain including
// Reactive Lasna (5318007).

export type NativeChainId = CctpChainId | "reactive-lasna";

export const lasna = defineChain({
  id: 5318007,
  name: "Reactive Lasna",
  nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } },
  blockExplorers: { default: { name: "Lasna Reactscan", url: "https://lasna.reactscan.net" } },
  testnet: true,
});

export const SNOWMOON_REACTIVE_LASNA: Address = (process.env.REACTIVE_LASNA_ADDRESS || "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8") as Address;

export interface NativeChain {
  id: NativeChainId;
  label: string;
  chainId: number;
  rpc: string;
  explorer: string;
  gasSymbol: string;
  viemChain: typeof baseSepolia | typeof unichainSepolia | typeof lasna;
  usdc?: Address;
}

export const NATIVE_CHAINS: Record<NativeChainId, NativeChain> = {
  "base-sepolia": {
    id: "base-sepolia", label: "Base Sepolia", chainId: 84532,
    rpc: CCTP_CHAINS["base-sepolia"].rpc, explorer: "https://sepolia.basescan.org",
    gasSymbol: "ETH", viemChain: baseSepolia, usdc: CCTP_CHAINS["base-sepolia"].usdc,
  },
  "unichain-sepolia": {
    id: "unichain-sepolia", label: "Unichain Sepolia", chainId: 1301,
    rpc: CCTP_CHAINS["unichain-sepolia"].rpc, explorer: "https://unichain-sepolia.blockscout.com",
    gasSymbol: "ETH", viemChain: unichainSepolia, usdc: CCTP_CHAINS["unichain-sepolia"].usdc,
  },
  "reactive-lasna": {
    id: "reactive-lasna", label: "Reactive Lasna", chainId: 5318007,
    rpc: process.env.REACTIVE_LASNA_RPC_URL || "https://lasna-rpc.rnk.dev/", explorer: "https://lasna.reactscan.net",
    gasSymbol: "lREACT", viemChain: lasna,
  },
};
export const NATIVE_CHAIN_IDS = Object.keys(NATIVE_CHAINS) as NativeChainId[];

const publicClients = new Map<NativeChainId, ReturnType<typeof createPublicClient>>();
export function nativePublicClient(id: NativeChainId) {
  let c = publicClients.get(id);
  if (!c) {
    const ch = NATIVE_CHAINS[id];
    c = createPublicClient({ chain: ch.viemChain, transport: http(ch.rpc, { retryCount: 2, timeout: 10_000 }) }) as ReturnType<typeof createPublicClient>;
    publicClients.set(id, c);
  }
  return c;
}

// Serialize signing per account: nonce is fetched (pending) and consumed inside
// the lock, so two concurrent steps can never reuse a nonce. Failover safety
// comes from checkpointed tx hashes + on-chain verification before re-signing.
const locks = new Map<string, Promise<unknown>>();
async function withWalletLock<T>(address: Address, fn: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase();
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(key, run);
  try { return await run; } finally { if (locks.get(key) === run) locks.delete(key); }
}

export interface NativeTxResult { txHash: Hex }

function walletClientFor(id: NativeChainId, account: PrivateKeyAccount) {
  const ch = NATIVE_CHAINS[id];
  return createWalletClient({ account, chain: ch.viemChain, transport: http(ch.rpc, { retryCount: 2, timeout: 10_000 }) });
}

/** Sign + broadcast a raw transaction. `onBroadcast` fires the moment the hash exists
 *  so checkpoints persist it before any receipt waiting — backup failover never double-sends. */
export async function nativeSend(id: NativeChainId, account: PrivateKeyAccount, tx: { to: Address; data?: Hex; value?: bigint }, onBroadcast?: (hash: Hex) => void | Promise<void>): Promise<NativeTxResult> {
  return withWalletLock(account.address, async () => {
    const pc = nativePublicClient(id);
    const wc = walletClientFor(id, account);
    const nonce = await withBackoff(() => pc.getTransactionCount({ address: account.address, blockTag: "pending" }), 4);
    // Reactive Lasna does not support EIP-1559 — use legacy gasPrice there; CCTP chains use 1559.
    const legacy = id === "reactive-lasna" ? { gasPrice: await pc.getGasPrice().catch(() => undefined), type: "legacy" as const } : {};
    const hash = await withBackoff(() => wc.sendTransaction({
      to: tx.to, data: tx.data, value: tx.value, nonce, ...legacy,
    } as never), 3);
    await onBroadcast?.(hash);
    return { txHash: hash };
  });
}

/** Contract call encoded through viem's abi encoding. */
export async function nativeContractCall(id: NativeChainId, account: PrivateKeyAccount, params: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint }, onBroadcast?: (hash: Hex) => void | Promise<void>): Promise<NativeTxResult> {
  const { encodeFunctionData } = await import("viem");
  const data = encodeFunctionData({ abi: params.abi, functionName: params.functionName, args: params.args } as never) as Hex;
  return nativeSend(id, account, { to: params.address, data, value: params.value }, onBroadcast);
}

/** Exact native gas-token transfer (ETH on Base/Unichain Sepolia, lREACT on Reactive Lasna). */
export async function nativeTransferGas(id: NativeChainId, account: PrivateKeyAccount, to: Address, amount: string, onBroadcast?: (hash: Hex) => void | Promise<void>): Promise<NativeTxResult> {
  return nativeSend(id, account, { to, value: parseUnits(amount, 18) }, onBroadcast);
}

/** Exact USDC transfer. */
export async function nativeTransferUsdc(id: CctpChainId, account: PrivateKeyAccount, to: Address, amount: string, onBroadcast?: (hash: Hex) => void | Promise<void>): Promise<NativeTxResult> {
  return nativeContractCall(id, account, {
    address: CCTP_CHAINS[id].usdc, abi: erc20Abi, functionName: "transfer",
    args: [to, parseUnits(amount, 6)],
  }, onBroadcast);
}

/** Wait for the receipt; throws if the tx reverted. */
export async function nativeConfirm(id: NativeChainId, hash: Hex): Promise<{ block: string }> {
  const r = await nativePublicClient(id).waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 2_000 });
  if (r.status !== "success") throw new Error(`transaction ${hash} reverted on ${NATIVE_CHAINS[id].label}`);
  return { block: r.blockNumber.toString() };
}

/** Native gas-token balance of an address on any supported chain. */
export async function nativeGasBalance(id: NativeChainId, address: Address): Promise<string> {
  try {
    const bal = await nativePublicClient(id).getBalance({ address });
    return formatUnits(bal, 18);
  } catch { return "0"; }
}

/** Live gas estimate + fee data for "send all" reserve math. */
export async function nativeGasReserve(id: NativeChainId): Promise<bigint> {
  const pc = nativePublicClient(id);
  try {
    const fees = await pc.estimateFeesPerGas().catch(() => null);
    const perGas = fees?.maxFeePerGas ?? await pc.getGasPrice().catch(() => 0n);
    // simple transfer = 21000 gas; keep a 30% headroom over live fee
    return (21000n * perGas * 13n) / 10n;
  } catch {
    return parseUnits("0.0001", 18);
  }
}
