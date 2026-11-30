"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { zeroAddress, type Abi, type Address, type Hex } from "viem";
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from "wagmi";
import { useSignMessage } from "./walletChain";
import { sessionPost } from "./session";
import { escrowAbi, usdcAbi, type Task } from "./abi";
import { errorMessage } from "./format";
import { useNetwork } from "./network-provider";

const MAX_TASKS = 12;
const TASK_COUNT_BATCH = 100;
const isRealTask = (task: Pick<Task, "client">) => task.client.toLowerCase() !== zeroAddress;

/** Chain time in seconds, ticking every second and re-anchored to the latest selected Base profile block. */
export function useChainNow(): number {
  const { profile } = useNetwork();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  const { data: offset } = useQuery({
    queryKey: ["chain-clock-offset", profile.id],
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
  const { profile } = useNetwork();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  const enabled = !!client && !!profile.escrowAddress;
  const taskIdCeiling = useQuery({
    queryKey: ["task-id-ceiling", profile.id, profile.escrowAddress],
    enabled,
    refetchInterval: 5_000,
    queryFn: async () => client!.readContract({ address: profile.escrowAddress!, abi: escrowAbi, functionName: "taskCount" }),
  });
  const realTaskCount = useQuery({
    queryKey: ["real-task-count", profile.id, profile.escrowAddress, taskIdCeiling.data?.toString()],
    enabled: enabled && taskIdCeiling.data !== undefined,
    staleTime: Infinity,
    queryFn: async () => {
      const taskIdLimit = taskIdCeiling.data!;
      let count = 0;
      for (let firstId = 1n; firstId <= taskIdLimit; firstId += BigInt(TASK_COUNT_BATCH)) {
        const ids: bigint[] = [];
        for (let id = firstId; id <= taskIdLimit && ids.length < TASK_COUNT_BATCH; id++) ids.push(id);
        const tasks = await client!.multicall({
          contracts: ids.map((id) => ({
            address: profile.escrowAddress!,
            abi: escrowAbi,
            functionName: "getTask" as const,
            args: [id] as const,
          })),
          allowFailure: false,
        });
        count += tasks.filter(isRealTask).length;
      }
      return count;
    },
  });
  const tasksQuery = useQuery({
    queryKey: ["tasks", profile.id, profile.escrowAddress, taskIdCeiling.data?.toString()],
    enabled: enabled && taskIdCeiling.data !== undefined,
    refetchInterval: (q) => (q.state.data?.some((t) => t.status <= 2) ? 3_000 : false),
    queryFn: async (): Promise<Task[]> => {
      const count = taskIdCeiling.data!;
      const ids: bigint[] = [];
      for (let id = count; id >= 1n && ids.length < MAX_TASKS; id--) ids.push(id);
      const pinned = typeof window === "undefined" ? null : window.localStorage.getItem(`snowmoon:pinned:${profile.id}`);
      if (pinned && /^\d+$/.test(pinned)) {
        const pinnedId = BigInt(pinned);
        if (pinnedId > 0n && pinnedId <= count && !ids.includes(pinnedId)) ids.push(pinnedId);
      }
      const tasks = await Promise.all(
        ids.map((id) =>
          client!.readContract({ address: profile.escrowAddress!, abi: escrowAbi, functionName: "getTask", args: [id] }),
        ),
      );
      return (tasks as Task[]).filter(isRealTask);
    },
  });
  return {
    ...tasksQuery,
    data: tasksQuery.data
      ? { count: realTaskCount.data ?? tasksQuery.data.length, tasks: tasksQuery.data }
      : undefined,
    error: tasksQuery.error ?? taskIdCeiling.error,
    isLoading: tasksQuery.isLoading || taskIdCeiling.isLoading,
  };
}

export function useUsdc() {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  return useQuery({
    queryKey: ["usdc", profile.id, profile.usdcAddress, address],
    enabled: !!client && !!profile.usdcAddress && !!address,
    refetchInterval: 12_000,
    queryFn: async () => {
      const [balance, allowance] = await Promise.all([
        client!.readContract({ address: profile.usdcAddress!, abi: usdcAbi, functionName: "balanceOf", args: [address!] }),
        profile.escrowAddress
          ? client!.readContract({
              address: profile.usdcAddress!,
              abi: usdcAbi,
              functionName: "allowance",
              args: [address!, profile.escrowAddress],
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
  attested: boolean | null;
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
  escrowAdmin?: Address | null;
  circuitBreaker?: { tripped: boolean; paused: boolean };
  ai?: { engine: string; models: Record<string, string>; specialistModel?: string; geminiModel?: string };
  forceSpecialist?: boolean;
  cctp?: { enabled: boolean; crashAfterBurn: boolean; missingEnv: string[] };
  specialist?: Address | null;
  floatPool?: Address | null;
  indexer?: { ready: boolean; baseBlock?: string; reactiveBlock?: string; error: string | null; reactiveError: string | null };
}

export function useAgentStatus() {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["agent-status", profile.id],
    refetchInterval: 10_000,
    retry: false,
    queryFn: async (): Promise<AgentStatus> => {
      const res = await fetch(`${profile.agentUrl}/status`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export function useAgentControl() {
  const { profile } = useNetwork();
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const call = useCallback(
    async (action: "kill-primary" | "revive-primary" | "force-specialist" | "demo/escalate" | "demo/crash-after-burn", body?: Record<string, unknown>) => {
      setPending(true);
      setError("");
      try {
        const res = await fetch(`${profile.agentUrl}/${action}`, {
          method: "POST",
          headers: body ? { "content-type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        if (!res.ok) throw new Error(`agent responded ${res.status}`);
        qc.setQueryData(["agent-status", profile.id], await res.json());
      } catch (e) {
        setError(`Agent unreachable: ${errorMessage(e)}`);
      } finally {
        setPending(false);
      }
    },
    [profile.agentUrl, profile.id, qc],
  );
  return { call, pending, error };
}

/** Sends a contract write, waits for the receipt and refreshes on-chain queries. */
export function useTx() {
  const { profile } = useNetwork();
  const { writeContractAsync } = useWriteContract();
  const { chainId, address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { switchChainAsync } = useSwitchChain();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  const qc = useQueryClient();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [lastHash, setLastHash] = useState<Hex | null>(null);

  const send = useCallback(
    async (label: string, req: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }) => {
      setPending(label);
      setError("");
      try {
        if (profile.id === "testnet" && req.functionName === "approveWork") {
          if (!address) throw new Error("Connect the external wallet that owns this Circle Agent Wallet.");
          const taskId = req.args?.[0];
          if (typeof taskId !== "bigint" && typeof taskId !== "string") throw new Error("Task id is missing.");
          const result = await postCircleExec(profile.agentUrl, address, "accept", { taskId: String(taskId) }, signMessageAsync);
          if (typeof result.tx !== "string") throw new Error("Agent did not return a verified settlement transaction.");
          setLastHash(result.tx as Hex);
          await qc.invalidateQueries();
          return result.tx as Hex;
        }
        if (chainId && chainId !== profile.baseChain.id) await switchChainAsync({ chainId: profile.baseChain.id });
        const hash = await writeContractAsync({ ...req, chainId: profile.baseChain.id } as never);
        setLastHash(hash);
        const receipt = await client!.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error("Transaction reverted");
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["tasks", profile.id] }),
          qc.invalidateQueries({ queryKey: ["usdc", profile.id] }),
          qc.invalidateQueries({ queryKey: ["proof", profile.id] }),
        ]);
        return hash;
      } catch (e) {
        setError(errorMessage(e));
        return null;
      } finally {
        setPending(null);
      }
    },
    [writeContractAsync, switchChainAsync, signMessageAsync, chainId, address, profile, client, qc],
  );
  return { send, pending, error, lastHash };
}

// ───────────────────────── 3-Tx proof ledger ─────────────────────────

export type LoopKind = "failover" | "autoRelease" | "refund" | "escalation";
export interface EscalationProof {
  reason?: string; requestTx?: Hex; advanceTx?: Hex; agent?: string; principal?: string; fee?: string; declined?: boolean;
  specialistTx?: Hex; specialistAmount?: string; repaid?: string; agentNet?: string; repayTx?: Hex;
  specialistModel?: string; specialistProvider?: string; specialistFallbacks?: { model: string; reason: string }[];
}
export interface PrimaryExecution { engine: string; model: string; attested: boolean }
export interface ProofLoop {
  kind: LoopKind;
  originTx?: Hex;
  reactiveTx?: Hex;
  callbackTx?: Hex;
  originChainId?: number;
  latency?: { originToReactSec: number; reactToCallbackSec: number; totalReactiveLoopSec: number };
}
export interface Proof {
  escalation?: EscalationProof;
  execution?: PrimaryExecution;
  createdTx?: Hex;
  submittedTx?: Hex;
  settledTx?: Hex;
  heartbeats: number;
  heartbeatTxs?: Hex[];
  loops: ProofLoop[];
  reactiveLookupFailed: boolean;
  mcp?: McpTrace[];
}
export interface McpTrace { tool: string; verdict: string; summary: string; at: number; label?: string }

export interface RcHealth {
  network: "mainnet" | "lasna"; chainId: number; rc: string; verdict: string; summary: string;
  balanceReact: string | null; debtReact: string | null; inDebt: boolean | null;
  activeSubscriptions: number | null; totalSubscriptions: number | null; checkedAt: number; error?: string;
}
export interface ReactiveMcpHealth { endpoint: string; connected: boolean; network: "mainnet" | "lasna"; current: RcHealth; networks: Record<"mainnet" | "lasna", RcHealth> }

/** True when the watchdog cannot react right now (in debt or every subscription paused). */
export function reactiveOffline(h?: RcHealth | null): boolean {
  return !!h && !h.error && (h.inDebt === true || h.activeSubscriptions === 0);
}

export function useReactiveMcp() {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["reactive-mcp", profile.id],
    refetchInterval: 60_000,
    retry: 1,
    queryFn: async (): Promise<ReactiveMcpHealth> => {
      const res = await fetch(`${profile.agentUrl}/api/reactive-mcp/health`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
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
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["float", profile.id],
    refetchInterval: 20_000,
    retry: false,
    queryFn: async (): Promise<FloatData> => {
      const res = await fetch(`${profile.agentUrl}/float`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

/** Proof ledger rows come from the agent's indexer, which backfills from the escrow's deployment block. */
export function useProof(task: Task) {
  const { profile } = useNetwork();
  const settled = task.status >= 4;
  return useQuery({
    queryKey: ["proof", profile.id, profile.escrowAddress, task.id.toString()],
    refetchInterval: (q) => (settled && q.state.data?.loops.every((l) => l.reactiveTx || !profile.reactiveAddress) ? 30_000 : 4_000),
    retry: 1,
    queryFn: async (): Promise<Proof> => {
      const res = await fetch(`${profile.agentUrl}/proof/${task.id}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export interface TerminalLine { seq: number; ts: number; level: "info" | "ok" | "warn" | "alert" | "reactive"; text: string }

interface LogStore { lines: TerminalLine[]; online: boolean | null; after: number; subs: Set<() => void>; timer?: ReturnType<typeof setInterval> }
const logStores = new Map<string, LogStore>();

/** One shared 2 s poller per agent, however many components read the stream. */
function logStore(url: string): LogStore {
  let st = logStores.get(url);
  if (st) return st;
  const store: LogStore = { lines: [], online: null, after: 0, subs: new Set() };
  logStores.set(url, store);
  st = store;
  return st;
}

async function pollLogs(url: string, st: LogStore) {
  try {
    const res = await fetch(`${url}/logs?after=${st.after}`, { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    const body = (await res.json()) as { lines: TerminalLine[]; lastSeq: number };
    if (body.lastSeq < st.after) { st.after = 0; st.lines = []; return; } // agent restarted
    if (body.lines.length) st.lines = [...st.lines, ...body.lines].slice(-400);
    st.after = body.lastSeq;
    if (body.lines.length || st.online !== true) { st.online = true; st.subs.forEach((f) => f()); }
  } catch {
    if (st.online !== false) { st.online = false; st.subs.forEach((f) => f()); }
  }
}

export function useLogStream() {
  const { profile } = useNetwork();
  const url = profile.agentUrl;
  const [, bump] = useState(0);
  useEffect(() => {
    const st = logStore(url);
    const f = () => bump((n) => n + 1);
    st.subs.add(f);
    const onVisible = () => { if (!document.hidden) void pollLogs(url, st); };
    document.addEventListener("visibilitychange", onVisible);
    if (!st.timer) {
      void pollLogs(url, st);
      st.timer = setInterval(() => { if (!document.hidden) void pollLogs(url, st); }, 2_000);
    }
    f();
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      st.subs.delete(f);
      if (!st.subs.size && st.timer) { clearInterval(st.timer); st.timer = undefined; }
    };
  }, [url]);
  const st = logStore(url);
  return { lines: st.lines, online: st.online };
}

/** Polls the agent's live event stream, keeping the newest 300 lines. */
export function useAgentLogs() {
  const { profile } = useNetwork();
  const { lines: all, online } = useLogStream();
  const [marker, setMarker] = useState({ network: profile.id, seq: 0 });
  const seq = marker.network === profile.id ? marker.seq : 0;
  const lines = useMemo(() => all.filter((l) => l.seq > seq).slice(-300), [all, all.length, seq]); // eslint-disable-line react-hooks/exhaustive-deps
  const clear = useCallback(() => setMarker({ network: profile.id, seq: all.at(-1)?.seq ?? 0 }), [all, profile.id]);
  return { lines, online, clear };
}

export function useReport(uri: string, enabled: boolean) {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["report", profile.id, uri],
    enabled: enabled && /^https?:\/\//.test(uri),
    staleTime: Infinity,
    refetchInterval: (q) => (q.state.data?.locked ? 5_000 : false),
    retry: 1,
    queryFn: async () => {
      const [url, fragment] = uri.split("#");
      const res = await fetch(url!, { cache: "no-store" });
      if (res.status === 403) {
        const body = await res.json().catch(() => ({}));
        return { markdown: "", verified: null as boolean | null, locked: true, refunded: body.error === "refunded" };
      }
      if (!res.ok) throw new Error(`Report server responded ${res.status}`);
      const markdown = await res.text();
      const expected = /sha256=([0-9a-f]{64})/.exec(fragment ?? "")?.[1];
      let verified: boolean | null = null;
      if (expected && globalThis.crypto?.subtle) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown));
        const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
        verified = hex === expected;
      }
      return { markdown, verified, locked: false, refunded: false };
    },
  });
}

export interface ReportPreview {
  taskId: string;
  status: number | null;
  unlocked: boolean;
  sha256: string;
  summary: string;
  severity: { critical: number; high: number; medium: number; low: number };
  findingCount: number;
  firstFinding: { severity: string; title: string; snippet: string } | null;
  lockedSections: string[];
  words: number;
  dispute: { client: string; reason: string; at: string } | null;
  refund?: RefundStatus | null;
  reactiveMcp?: { verified: boolean; issues: number; checks: { tool: string; target: string; verdict: string }[] } | null;
}

export interface RefundStatus {
  state: "paid" | "pending";
  tx?: string;
  amount: string;
  to: Address;
  at: string;
}

export interface TaskState {
  actionRequired: boolean;
  reason: string | null;
  urls: string[];
  since: string | null;
  executionDeadline: number;
  cancelled: boolean;
  resumed: boolean;
  refund: RefundStatus | null;
  job?: { role: "primary" | "backup"; phase: string; error: string | null; lastHeartbeatAt: number | null } | null;
  agentOnline?: boolean;
}

export interface ChainBalance { chain: string; label: string; usdc: string; gas: string; gasSymbol: string; error?: string }
export interface CircleWalletInfo {
  enabled: boolean; configured?: boolean; missing?: string[]; error?: string; address?: Address;
  balances?: ChainBalance[]; explorers?: Record<string, string>; checkedAt?: string;
}

/** The agent's Circle developer-controlled EOA with live balances read from each chain's official RPC. */
export function useCircleWallet(enabled = true) {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["circle-wallet", profile.id],
    enabled: enabled && profile.id !== "mainnet",
    refetchInterval: 20_000,
    retry: false,
    queryFn: async (): Promise<CircleWalletInfo> => {
      const res = await fetch(`${profile.agentUrl}/circle/wallet`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export interface CircleUserWalletInfo {
  wallet: { address: Address; walletIds: Partial<Record<"base-sepolia" | "unichain-sepolia", string>> } | null;
  balances: Record<"base-sepolia" | "unichain-sepolia", { usdc: string; eth: string; error?: string }>;
  lreact?: string;
  steps?: string[];
}

export function useCircleUserWallet(enabled = true) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  return useQuery({
    queryKey: ["circle-user-wallet", profile.id, address],
    enabled: enabled && profile.id === "testnet" && !!address,
    refetchInterval: 10_000,
    retry: false,
    queryFn: async (): Promise<CircleUserWalletInfo> => {
      const res = await fetch(`${profile.agentUrl}/circle/user-wallet?owner=${address}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

export function circleSetupMessage(owner: Address): string {
  return `SnowMoon Omni: setup SnowMoon Wallet\nOwner: ${owner.toLowerCase()}\nTimestamp: ${new Date().toISOString()}`;
}

export async function postCircleExec(
  agentUrl: string,
  owner: Address,
  action: "lock" | "accept" | "reject",
  params: Record<string, unknown>,
  signMessage: (args: { message: string }) => Promise<Hex>,
  lockId?: string,
): Promise<Record<string, unknown>> {
  const requestId = crypto.randomUUID();
  const response = await sessionPost(agentUrl, "/circle/exec", owner, { owner, action, params, requestId, lockId }, signMessage);
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `agent responded ${response.status}`);
  return body;
}

export interface CctpTxStep { circleId?: string; tx?: string; block?: string; verified?: boolean; by?: string; at?: string; note?: string }
export interface AiRecovery {
  action: string; doubleBurnPrevented: boolean; reasoning: string; model: string;
  latencyMs: number; triggeredByTx?: string; decisionHash: string; decidedBy: string; guardrailOverride?: boolean; at: string;
}
export interface CctpCheckpoint {
  aiRecovery?: AiRecovery;
  taskId: string; stage: "PREFLIGHT_OK" | "ESCROW_LOCKED" | "BURN_VERIFIED" | "ATTESTATION_READY" | "MINT_VERIFIED" | "DELIVERY_VERIFIED";
  spec: { mode: "DIRECT_TRANSFER" | "CROSS_CHAIN_BRIDGE"; src: string; dst: string; amount: string; recipient: Address }; wallet: Address;
  quote: { feeBps: number; maxFee: string; burnAmount: string; finality: number };
  approve?: CctpTxStep; burn?: CctpTxStep; mint?: CctpTxStep; delivery?: CctpTxStep; settle?: CctpTxStep;
  attestation?: { nonce: string; signers: string[]; threshold: number | null; at: string; by: string };
  failover?: { reactiveTx?: string; callbackTx?: string };
  history: { stage: string; at: string; by: string }[];
  explorers: { src: string; dst: string };
}

export function useCctpCheckpoint(taskId: string, enabled: boolean, live: boolean) {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["cctp", profile.id, taskId],
    enabled,
    refetchInterval: (q) => enabled && live && !q.state.data?.settle?.verified ? 1_200 : false,
    retry: false,
    queryFn: async (): Promise<CctpCheckpoint | null> => {
      const res = await fetch(`${profile.agentUrl}/tasks/${taskId}/cctp`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return ((await res.json()) as { checkpoint: CctpCheckpoint | null }).checkpoint;
    },
  });
}

export function useTaskState(taskId: string, enabled: boolean) {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["task-state", profile.id, taskId],
    enabled,
    refetchInterval: enabled ? 5_000 : false,
    retry: false,
    queryFn: async (): Promise<TaskState> => {
      const res = await fetch(`${profile.agentUrl}/tasks/${taskId}/state`, { cache: "no-store" });
      if (!res.ok) throw new Error(`agent responded ${res.status}`);
      return res.json();
    },
  });
}

/** Teaser of a deliverable; the agent serves the full report only after on-chain settlement. */
export function useReportPreview(uri: string, enabled: boolean) {
  const { profile } = useNetwork();
  return useQuery({
    queryKey: ["preview", profile.id, uri],
    enabled: enabled && /^https?:\/\//.test(uri),
    refetchInterval: (q) => (q.state.data?.refund?.state === "pending" ? 6_000 : q.state.data?.unlocked ? false : 6_000),
    retry: 1,
    queryFn: async (): Promise<ReportPreview | null> => {
      const res = await fetch(`${uri.split("#")[0]}/preview`, { cache: "no-store" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Report server responded ${res.status}`);
      return res.json();
    },
  });
}

/** Full review window of a task in seconds (0 until known), used to scale the review countdown bar. */
export function useReviewDuration(task: Task): number {
  const { profile } = useNetwork();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  const { data } = useQuery({
    queryKey: ["review-duration", profile.id, profile.escrowAddress, task.id.toString()],
    enabled: !!client && !!profile.escrowAddress && task.status === 3,
    staleTime: Infinity,
    queryFn: () =>
      client!.readContract({ address: profile.escrowAddress!, abi: escrowAbi, functionName: "reviewDurationOf", args: [task.id] }),
  });
  return data ? Number(data) : 0;
}
