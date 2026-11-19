"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { createPublicClient, defineChain, http, numberToHex, type Abi, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { escrowAbi, reactiveAbi, usdcAbi, type Task } from "./abi";
import {
  AGENT_URL,
  BASE_SEPOLIA_ID,
  ESCROW_ADDRESS,
  REACTIVE_ADDRESS,
  REACTIVE_LASNA_ID,
  REACTIVE_RPC_URL,
  USDC_ADDRESS,
} from "./config";
import { errorMessage } from "./format";

const MAX_TASKS = 12;
const MAX_LOG_LOOKBACK = 9_000n;

/** Chain time in seconds, ticking every second and re-anchored to the latest Base Sepolia block. */
export function useChainNow(): number {
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const { data: offset } = useQuery({
    queryKey: ["chain-clock-offset"],
    enabled: !!client,
    refetchInterval: 20_000,
    queryFn: async () => {
      const block = await client!.getBlock();
      return Number(block.timestamp) - Date.now() / 1000;
    },
  });
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now() / 1000);
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);
  // Blocks lag wall-clock by up to one block time; never run behind the last block.
  return now === 0 ? 0 : Math.floor(now + Math.max(offset ?? 0, 0));
}

export function useTasks() {
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  return useQuery({
    queryKey: ["tasks", ESCROW_ADDRESS],
    enabled: !!client && !!ESCROW_ADDRESS,
    refetchInterval: 3_000,
    queryFn: async (): Promise<{ count: number; tasks: Task[] }> => {
      const count = await client!.readContract({ address: ESCROW_ADDRESS!, abi: escrowAbi, functionName: "taskCount" });
      const ids: bigint[] = [];
      for (let id = count; id >= 1n && ids.length < MAX_TASKS; id--) ids.push(id);
      const tasks = await Promise.all(
        ids.map((id) =>
          client!.readContract({ address: ESCROW_ADDRESS!, abi: escrowAbi, functionName: "getTask", args: [id] }),
        ),
      );
      return { count: Number(count), tasks: tasks as Task[] };
    },
  });
}

export function useUsdc() {
  const { address } = useAccount();
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  return useQuery({
    queryKey: ["usdc", USDC_ADDRESS, address],
    enabled: !!client && !!USDC_ADDRESS && !!address,
    refetchInterval: 5_000,
    queryFn: async () => {
      const [balance, allowance] = await Promise.all([
        client!.readContract({ address: USDC_ADDRESS!, abi: usdcAbi, functionName: "balanceOf", args: [address!] }),
        ESCROW_ADDRESS
          ? client!.readContract({
              address: USDC_ADDRESS!,
              abi: usdcAbi,
              functionName: "allowance",
              args: [address!, ESCROW_ADDRESS],
            })
          : 0n,
      ]);
      return { balance, allowance };
    },
  });
}

export interface AgentJob {
  taskId: string;
  role: "primary" | "backup";
  phase: string;
  heartbeats: number;
  model: string | null;
  engine: string | null;
  error: string | null;
}
export interface AgentStatus {
  primaryAlive: boolean;
  backupAlive: boolean;
  activeTasks: AgentJob[];
  recentTasks?: AgentJob[];
  agents?: { primary: Address; backup: Address };
  ai?: { engine: string; models: Record<string, string> };
}

export function useAgentStatus() {
  return useQuery({
    queryKey: ["agent-status"],
    refetchInterval: 3_000,
    retry: false,
    queryFn: async (): Promise<AgentStatus> => {
      const res = await fetch(`${AGENT_URL}/status`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export function useAgentControl() {
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const call = useCallback(
    async (action: "kill-primary" | "revive-primary") => {
      setPending(true);
      setError("");
      try {
        const res = await fetch(`${AGENT_URL}/${action}`, { method: "POST" });
        if (!res.ok) throw new Error(`agent responded ${res.status}`);
        qc.setQueryData(["agent-status"], await res.json());
      } catch (e) {
        setError(`Agent unreachable: ${errorMessage(e)}`);
      } finally {
        setPending(false);
      }
    },
    [qc],
  );
  return { call, pending, error };
}

/** Sends a contract write, waits for the receipt and refreshes on-chain queries. */
export function useTx() {
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const qc = useQueryClient();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [lastHash, setLastHash] = useState<Hex | null>(null);

  const send = useCallback(
    async (label: string, req: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }) => {
      setPending(label);
      setError("");
      try {
        const hash = await writeContractAsync({ ...req, chainId: BASE_SEPOLIA_ID } as never);
        setLastHash(hash);
        const receipt = await client!.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error("Transaction reverted");
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["tasks"] }),
          qc.invalidateQueries({ queryKey: ["usdc"] }),
          qc.invalidateQueries({ queryKey: ["proof"] }),
        ]);
        return hash;
      } catch (e) {
        setError(errorMessage(e));
        return null;
      } finally {
        setPending(null);
      }
    },
    [writeContractAsync, client, qc],
  );
  return { send, pending, error, lastHash };
}

// ───────────────────────── 3-Tx proof ledger ─────────────────────────

const lasna = defineChain({
  id: REACTIVE_LASNA_ID,
  name: "Reactive Lasna",
  nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [REACTIVE_RPC_URL] } },
});
const lasnaClient = createPublicClient({ chain: lasna, transport: http(REACTIVE_RPC_URL) });

export type LoopKind = "failover" | "autoRelease" | "refund";
export interface ProofLoop {
  kind: LoopKind;
  originTx?: Hex;
  reactiveTx?: Hex;
  callbackTx?: Hex;
}
export interface Proof {
  createdTx?: Hex;
  submittedTx?: Hex;
  heartbeats: number;
  loops: ProofLoop[];
  reactiveLookupFailed: boolean;
}

const KIND_BY_INDEX: LoopKind[] = ["failover", "autoRelease", "refund"];

export function useProof(task: Task, chainNow: number) {
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const settled = task.status >= 4;
  return useQuery({
    queryKey: ["proof", ESCROW_ADDRESS, task.id.toString()],
    enabled: !!client && !!ESCROW_ADDRESS && chainNow > 0,
    refetchInterval: (q) => (settled && q.state.data?.loops.every((l) => l.reactiveTx || !REACTIVE_ADDRESS) ? false : 5_000),
    queryFn: async (): Promise<Proof> => {
      const head = await client!.getBlockNumber();
      const age = BigInt(Math.max(0, chainNow - Number(task.createdAt))) + 300n;
      const lookback = age > MAX_LOG_LOOKBACK ? MAX_LOG_LOOKBACK : age;
      const fromBlock = head > lookback ? head - lookback : 0n;
      const logs = await client!.getContractEvents({
        address: ESCROW_ADDRESS!,
        abi: escrowAbi,
        fromBlock,
        toBlock: head,
        // every task event has taskId as its first indexed topic
        args: { taskId: task.id } as never,
      });

      const proof: Proof = { heartbeats: 0, loops: [], reactiveLookupFailed: false };
      const callbacks: Partial<Record<LoopKind, Hex>> = {};
      for (const log of logs) {
        const args = log.args as { taskId?: bigint; autoReleased?: boolean };
        if (args.taskId !== task.id) continue;
        const tx = log.transactionHash ?? undefined;
        switch (log.eventName) {
          case "TaskCreated": proof.createdTx = tx; break;
          case "AgentHeartbeat": proof.heartbeats++; break;
          case "WorkSubmitted": proof.submittedTx = tx; break;
          case "TaskReassigned": callbacks.failover = tx; break;
          case "TaskCompleted": if (args.autoReleased) callbacks.autoRelease = tx; break;
          case "TaskRefunded": callbacks.refund = tx; break;
        }
      }

      const dispatched: Partial<Record<LoopKind, { originTx: Hex; reactiveTx: Hex }>> = {};
      if (REACTIVE_ADDRESS) {
        try {
          const rHead = await lasnaClient.getBlockNumber();
          const rLogs = await lasnaClient.getContractEvents({
            address: REACTIVE_ADDRESS,
            abi: reactiveAbi,
            eventName: "CallbackDispatched",
            args: { taskId: task.id },
            fromBlock: rHead > MAX_LOG_LOOKBACK ? rHead - MAX_LOG_LOOKBACK : 0n,
            toBlock: rHead,
          });
          for (const log of rLogs) {
            const kind = KIND_BY_INDEX[Number(log.args.kind)];
            if (!kind || !log.transactionHash || log.args.originTxHash === undefined) continue;
            dispatched[kind] = {
              originTx: numberToHex(log.args.originTxHash, { size: 32 }),
              reactiveTx: log.transactionHash,
            };
          }
        } catch {
          proof.reactiveLookupFailed = true;
        }
      }

      for (const kind of KIND_BY_INDEX) {
        const d = dispatched[kind];
        const callbackTx = callbacks[kind];
        if (!d && !callbackTx) continue;
        proof.loops.push({ kind, originTx: d?.originTx, reactiveTx: d?.reactiveTx, callbackTx });
      }
      return proof;
    },
  });
}

export function useReport(uri: string, enabled: boolean) {
  return useQuery({
    queryKey: ["report", uri],
    enabled: enabled && /^https?:\/\//.test(uri),
    staleTime: Infinity,
    retry: 1,
    queryFn: async () => {
      const [url, fragment] = uri.split("#");
      const res = await fetch(url!, { cache: "no-store" });
      if (!res.ok) throw new Error(`Report server responded ${res.status}`);
      const markdown = await res.text();
      const expected = /sha256=([0-9a-f]{64})/.exec(fragment ?? "")?.[1];
      let verified: boolean | null = null;
      if (expected && globalThis.crypto?.subtle) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown));
        const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
        verified = hex === expected;
      }
      return { markdown, verified };
    },
  });
}

/** Full review window of a task in seconds (0 until known), used to scale the review countdown bar. */
export function useReviewDuration(task: Task): number {
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const { data } = useQuery({
    queryKey: ["review-duration", ESCROW_ADDRESS, task.id.toString()],
    enabled: !!client && !!ESCROW_ADDRESS && task.status === 3,
    staleTime: Infinity,
    queryFn: () =>
      client!.readContract({ address: ESCROW_ADDRESS!, abi: escrowAbi, functionName: "reviewDurationOf", args: [task.id] }),
  });
  return data ? Number(data) : 0;
}
