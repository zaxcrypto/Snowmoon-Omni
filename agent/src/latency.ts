import type { Hex } from "viem";
import { kvGet, kvSet } from "./db.js";
import { verifyTxOnChain } from "./txverify.js";
import { createPublicClient, http, type PublicClient } from "viem";
import { NETWORK_PROFILE } from "./network.js";

/**
 * Full-loop latency telemetry for 3-Hop Reactive proofs.
 * All values are computed from real RPC block timestamps — never hardcoded, never estimated.
 */

export interface LoopLatency {
  originToReactSec: number;
  reactToCallbackSec: number;
  totalReactiveLoopSec: number;
  originTs: number;
  reactTs: number;
  callbackTs: number;
}

const clients = new Map<number, PublicClient>();
function clientFor(chainId: number): PublicClient | null {
  let c = clients.get(chainId);
  if (!c) {
    const rpc = chainId === NETWORK_PROFILE.reactiveChainId
      ? NETWORK_PROFILE.reactiveRpcUrl
      : chainId === 84532
        ? (process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org")
        : chainId === 8453
          ? (process.env.BASE_RPC_URL || "https://mainnet.base.org")
          : null;
    if (!rpc) return null;
    c = createPublicClient({ transport: http(rpc, { retryCount: 2, timeout: 10_000 }) }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
}

async function txTimestamp(chainId: number, hash: string): Promise<number | null> {
  const client = clientFor(chainId);
  if (!client) return null;
  try {
    const receipt = await client.getTransactionReceipt({ hash: hash as Hex });
    if (!receipt) return null;
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    return Number(block.timestamp);
  } catch {
    return null;
  }
}

/**
 * Compute (and durably cache) the hop latencies of one reactive proof loop.
 * Chain assignments: origin tx lives on `originChainId` (Lasna CRON tick or Base origin event),
 * react() always on the reactive chain, callback always on the escrow (Base) chain.
 * Returns null until every transaction timestamp is RPC-confirmed — the UI then simply omits the chips.
 */
export async function loopLatency(loop: {
  kind: string;
  originTx?: string;
  reactiveTx?: string;
  callbackTx?: string;
  originChainId?: number;
}): Promise<LoopLatency | null> {
  if (!loop.originTx || !loop.reactiveTx || !loop.callbackTx) return null;
  const cacheKey = `latency:${loop.kind}:${loop.callbackTx.toLowerCase()}`;
  try {
    const hit = await kvGet(cacheKey);
    if (hit) return JSON.parse(hit) as LoopLatency;
  } catch { /* recompute */ }

  const originChainId = loop.originChainId ?? NETWORK_PROFILE.chainId;
  const reactiveChainId = NETWORK_PROFILE.reactiveChainId;
  const escrowChainId = NETWORK_PROFILE.chainId;

  // Only compute once all three txs verify on-chain — fail closed otherwise.
  const [originOk, reactOk, callbackOk] = await Promise.all([
    verifyTxOnChain(originChainId, loop.originTx),
    verifyTxOnChain(reactiveChainId, loop.reactiveTx),
    verifyTxOnChain(escrowChainId, loop.callbackTx),
  ]);
  if (!originOk || !reactOk || !callbackOk) return null;

  const [originTs, reactTs, callbackTs] = await Promise.all([
    txTimestamp(originChainId, loop.originTx),
    txTimestamp(reactiveChainId, loop.reactiveTx),
    txTimestamp(escrowChainId, loop.callbackTx),
  ]);
  if (!originTs || !reactTs || !callbackTs) return null;

  const latency: LoopLatency = {
    originToReactSec: reactTs - originTs,
    reactToCallbackSec: callbackTs - reactTs,
    totalReactiveLoopSec: callbackTs - originTs,
    originTs, reactTs, callbackTs,
  };
  kvSet(cacheKey, JSON.stringify(latency)).catch(() => undefined);
  return latency;
}
