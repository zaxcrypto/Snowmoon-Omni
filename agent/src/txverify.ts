/**
 * Strict on-chain RPC verification gate for transaction hashes.
 *
 * Every hash the backend serves in proofs (and therefore every explorer link the UI or an MCP
 * receipt renders) is verified with eth_getTransactionReceipt on the exact chain that matches its
 * explorer URL. Positive results are persisted in Postgres (a confirmed transaction never
 * disappears), negatives are cached briefly and re-checked. Verification fails closed: a hash
 * that cannot be confirmed on-chain is stripped instead of surfacing a dead or wrong-chain link.
 */
import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { base, baseSepolia } from "viem/chains";
import { kvGet, kvSet } from "./db.js";
import { NETWORK_PROFILE } from "./network.js";

interface ChainPoint { chainId: number; rpc: string; chain: typeof base | typeof baseSepolia | undefined }

function chainPoint(chainId: number): ChainPoint | null {
  if (chainId === NETWORK_PROFILE.chainId) return { chainId, rpc: NETWORK_PROFILE.baseRpcUrl, chain: NETWORK_PROFILE.chain };
  if (chainId === NETWORK_PROFILE.reactiveChainId) return { chainId, rpc: NETWORK_PROFILE.reactiveRpcUrl, chain: undefined };
  // Destination chains used by bridges/transfers.
  if (chainId === 1301) return { chainId, rpc: process.env.UNICHAIN_SEPOLIA_RPC_URL || "https://sepolia.unichain.org", chain: undefined };
  if (chainId === 130) return { chainId, rpc: process.env.UNICHAIN_RPC_URL || "https://mainnet.unichain.org", chain: undefined };
  // Explicit fallbacks so a profile mismatch still verifies against the real network.
  if (chainId === 84532) return { chainId, rpc: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", chain: baseSepolia };
  if (chainId === 8453) return { chainId, rpc: process.env.BASE_RPC_URL || "https://mainnet.base.org", chain: base };
  if (chainId === 5318007) return { chainId, rpc: process.env.REACTIVE_LASNA_RPC_URL || "https://lasna-rpc.rnk.dev/", chain: undefined };
  if (chainId === 1597) return { chainId, rpc: process.env.REACTIVE_RPC_URL || "https://mainnet-rpc.rnk.dev/", chain: undefined };
  return null;
}

const clients = new Map<number, PublicClient>();
function clientFor(chainId: number): PublicClient | null {
  const cp = chainPoint(chainId);
  if (!cp) return null;
  let c = clients.get(chainId);
  if (!c) {
    c = createPublicClient({ chain: cp.chain, transport: http(cp.rpc, { retryCount: 2, timeout: 12_000 }) }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
}

const memory = new Map<string, { ok: boolean; at: number }>();
const NEGATIVE_TTL_MS = 60_000;

/** True only when the transaction exists on the given chain. Never throws. */
export async function verifyTxOnChain(chainId: number, hash: string | undefined | null): Promise<boolean> {
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return false;
  const key = `${chainId}:${hash.toLowerCase()}`;
  const hit = memory.get(key);
  if (hit && (hit.ok || Date.now() - hit.at < NEGATIVE_TTL_MS)) return hit.ok;
  const kvKey = `txv:${key}`;
  try {
    if ((await kvGet(kvKey)) === "1") {
      memory.set(key, { ok: true, at: Date.now() });
      return true;
    }
  } catch { /* cache miss is fine */ }
  const client = clientFor(chainId);
  if (!client) {
    memory.set(key, { ok: false, at: Date.now() });
    return false;
  }
  try {
    const receipt = await client.getTransactionReceipt({ hash: hash as Hex });
    const ok = !!receipt && receipt.status !== undefined;
    memory.set(key, { ok, at: Date.now() });
    if (ok) kvSet(kvKey, "1").catch(() => undefined);
    return ok;
  } catch {
    memory.set(key, { ok: false, at: Date.now() });
    return false;
  }
}

interface ProofLike {
  heartbeats: number;
  heartbeatTxs?: string[];
  loops: { kind: string; originTx?: string; reactiveTx?: string; callbackTx?: string; originChainId?: number }[];
  createdTx?: string;
  submittedTx?: string;
  settledTx?: string;
  escalation?: Record<string, unknown> & { requestTx?: string; advanceTx?: string; specialistTx?: string };
  [k: string]: unknown;
}

/**
 * Returns a copy of the proof with every hash RPC-verified on its matching chain; unverifiable
 * hashes are removed (fail-closed) so no dead or wrong-chain explorer link can render.
 */
export async function verifyProofHashes<T extends ProofLike>(proof: T, baseChainId = NETWORK_PROFILE.chainId, reactiveChainId = NETWORK_PROFILE.reactiveChainId): Promise<T> {
  const out: ProofLike = { ...proof, loops: [] };
  const jobs: Promise<void>[] = [];
  const gate = async (chainId: number, hash: string | undefined, drop: () => void) => {
    if (!hash) return;
    if (!(await verifyTxOnChain(chainId, hash))) drop();
  };
  if (proof.createdTx) {
    const h = proof.createdTx;
    jobs.push(gate(baseChainId, h, () => { if (out.createdTx === h) delete out.createdTx; }));
  }
  if (proof.submittedTx) {
    const h = proof.submittedTx;
    jobs.push(gate(baseChainId, h, () => { if (out.submittedTx === h) delete out.submittedTx; }));
  }
  if (proof.settledTx) {
    const h = proof.settledTx;
    jobs.push(gate(baseChainId, h, () => { if (out.settledTx === h) delete out.settledTx; }));
  }
  if (proof.heartbeatTxs?.length) {
    jobs.push((async () => {
      const checks = await Promise.all(proof.heartbeatTxs!.map((h) => verifyTxOnChain(baseChainId, h)));
      out.heartbeatTxs = proof.heartbeatTxs!.filter((_, i) => checks[i]);
    })());
  }
  if (proof.escalation) {
    const esc = { ...proof.escalation };
    out.escalation = esc;
    for (const key of ["requestTx", "advanceTx", "specialistTx"] as const) {
      const h = esc[key];
      if (h) jobs.push(gate(baseChainId, h, () => { delete esc[key]; }));
    }
  }
  for (const loop of proof.loops) {
    const clean: ProofLike["loops"][number] = { ...loop };
    const inner: Promise<void>[] = [];
    if (loop.originTx) {
      const chainId = loop.originChainId ?? baseChainId;
      inner.push(gate(chainId, loop.originTx, () => { delete clean.originTx; }));
    }
    if (loop.reactiveTx) inner.push(gate(reactiveChainId, loop.reactiveTx, () => { delete clean.reactiveTx; }));
    if (loop.callbackTx) inner.push(gate(baseChainId, loop.callbackTx, () => { delete clean.callbackTx; }));
    jobs.push((async () => {
      await Promise.all(inner);
      if (clean.originTx || clean.reactiveTx || clean.callbackTx) out.loops.push(clean);
    })());
  }
  await Promise.all(jobs);
  return out as T;
}
