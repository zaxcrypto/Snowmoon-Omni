"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { type Abi, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { escrowAbi, usdcAbi, type Task } from "./abi";
import {
  AGENT_URL,
  BASE_SEPOLIA_ID,
  ESCROW_ADDRESS,
  REACTIVE_ADDRESS,
  USDC_ADDRESS,
} from "./config";
import { errorMessage } from "./format";

const MAX_TASKS = 12;

/** Chain time in seconds, ticking every second and re-anchored to the latest selected Base profile block. */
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
  agentDetails?: {
    primary: { address: Address; strikes: number; quarantined: boolean };
    backup: { address: Address; strikes: number; quarantined: boolean };
  };
  circuitBreaker?: { tripped: boolean; paused: boolean };
  ai?: { engine: string; models: Record<string, string> };
  forceSpecialist?: boolean;
  specialist?: Address | null;
  floatPool?: Address | null;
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
    async (action: "kill-primary" | "revive-primary" | "force-specialist" | "demo/escalate", body?: Record<string, unknown>) => {
      setPending(true);
      setError("");
      try {
        const res = await fetch(`${AGENT_URL}/${action}`, {
          method: "POST",
          headers: body ? { "content-type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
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

export type LoopKind = "failover" | "autoRelease" | "refund" | "escalation";
export interface EscalationProof {
  reason?: string; requestTx?: Hex; advanceTx?: Hex; agent?: string; principal?: string; fee?: string; declined?: boolean;
  specialistTx?: Hex; specialistAmount?: string; repaid?: string; agentNet?: string; repayTx?: Hex;
}
export interface ProofLoop {
  kind: LoopKind;
  originTx?: Hex;
  reactiveTx?: Hex;
  callbackTx?: Hex;
}
export interface Proof {
  escalation?: EscalationProof;
  createdTx?: Hex;
  submittedTx?: Hex;
  settledTx?: Hex;
  heartbeats: number;
  loops: ProofLoop[];
  reactiveLookupFailed: boolean;
}


// ───────────────────────── FloatPool ─────────────────────────

export interface FloatAdvance {
  taskId: string; agent: Address; principal: string; fee: string; rateBps: number;
  status: "open" | "repaid" | "written_off"; issuedTx: Hex; closedTx?: Hex; block: string;
}
export interface FloatData {
  pool: Address; usdc: Address; escrow: Address;
  totalAssets: string; totalOutstanding: string; idle: string; reserve: string; totalWrittenOff: string;
  maxAdvance: string; maxTotalExposure: string; paused: boolean; circuitBreakerTripped: boolean;
  agents: { role: "primary" | "backup"; address: Address; rateBps: number; accepted: number; writtenOff: number }[];
  specialist: Address | null; forceSpecialist: boolean;
  rateHistory: { agent: Address; bps: number; tx: Hex; block: string }[];
  advances: FloatAdvance[];
  deposits: { lp: Address; assets: string; tx: Hex }[];
}

export function useFloat() {
  return useQuery({
    queryKey: ["float"],
    refetchInterval: 5_000,
    retry: false,
    queryFn: async (): Promise<FloatData> => {
      const res = await fetch(`${AGENT_URL}/float`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

/** Proof ledger rows come from the agent's indexer, which backfills from the escrow's deployment block. */
export function useProof(task: Task, _chainNow?: number) {
  const settled = task.status >= 4;
  return useQuery({
    queryKey: ["proof", ESCROW_ADDRESS, task.id.toString()],
    refetchInterval: (q) => (settled && q.state.data?.loops.every((l) => l.reactiveTx || !REACTIVE_ADDRESS) ? 30_000 : 4_000),
    retry: 1,
    queryFn: async (): Promise<Proof> => {
      const res = await fetch(`${AGENT_URL}/proof/${task.id}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export interface TerminalLine { seq: number; ts: number; level: "info" | "ok" | "warn" | "alert" | "reactive"; text: string }

/** Polls the agent's live event stream, keeping the newest 300 lines. */
export function useAgentLogs() {
  const [lines, setLines] = useState<TerminalLine[]>([]);
  const [online, setOnline] = useState<boolean | null>(null);
  const [cleared, setCleared] = useState(0);
  useEffect(() => {
    let after = 0;
    let stop = false;
    const poll = async () => {
      try {
        const res = await fetch(`${AGENT_URL}/logs?after=${after}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { lines: TerminalLine[]; lastSeq: number };
        if (body.lastSeq < after) after = 0; // agent restarted
        if (!stop && body.lines.length) setLines((old) => [...old, ...body.lines.filter((l) => l.seq > cleared)].slice(-300));
        after = body.lastSeq;
        if (!stop) setOnline(true);
      } catch {
        if (!stop) setOnline(false);
      }
    };
    void poll();
    const t = setInterval(poll, 2_000);
    return () => { stop = true; clearInterval(t); };
  }, [cleared]);
  const clear = useCallback(() => { setLines((l) => { setCleared(l.at(-1)?.seq ?? 0); return []; }); }, []);
  return { lines, online, clear };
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
