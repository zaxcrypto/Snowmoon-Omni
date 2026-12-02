import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import cors from "cors";
import { createWalletClient, formatUnits, getAddress, http, isAddress, parseEventLogs, parseUnits, verifyMessage, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import express from "express";
import {
  ChainClient,
  escrowAbi,
  floatPoolAbi,
  TIER_NAMES,
  TaskStatus,
  loadChainConfig,
  type OnchainTask,
  type Role,
} from "./chainClient.js";
import type { SourceFile } from "./capabilities.js";
import { EscrowIndexer, loadIndexerConfig } from "./indexer.js";
import { verifyProofHashes } from "./txverify.js";
import { loopLatency } from "./latency.js";
import { NearAiRouter, SourceUnreachableError, intakeGate, loadRouterConfig, type AuditResult } from "./nearAiRouter.js";
import { mergeSpecialistReport, Treasury, type SpecialistResult } from "./treasury.js";
import {
  buildChallenge, decodeB64, encodeB64, settleWithFacilitator, setTokenDomain, tokenMetadataAbi,
  verifyWithFacilitator, type PaymentPayload,
} from "./x402.js";
import { NETWORK_PROFILE } from "./network.js";
import { discoverExternalSpecialist } from "./erc8004.js";
import { initDb, kvGet, kvKeys, kvSet, kvSetIfAbsent, dbQuery } from "./db.js";
import { nativeConfirm, nativeContractCall, nativeGasBalance } from "./nativeexec.js";
import { ensureUserNativeWallet, getUserNativeWallet, nativeSigningAccount, nativeSigningAccountForAddress, ownerForNativeWallet, walletCryptoConfigured, type NativeWallet } from "./nativewallet.js";
import { githubReachable, githubRepoUrlsIn } from "./sources.js";
import {
  CCTP_CHAIN_IDS, chainBalance,
  rpcClient, verifyOnRpc, withBackoff,} from "./circle.js";
import {
  AgentHalted, PreflightBlocked, encodeCctpSpec, loadCheckpoint, looksCrossChain, noteFailover, parseCctpIntent,
  parseCctpSpec, recordAutoSettlement, recordAutoSettlementSubmitted, runCctp, runPreflight, saveCheckpoint, setCheckpointNamespace, type CctpFields, type CctpSpec,
  geminiFinancialIntent, type WalletContext,
} from "./cctp.js";
import { decideRecovery, saveRecovery, loadRecovery } from "./airecovery.js";
import { initAutoRevive, autoRevivePrimaryIfNeeded, schedulePostSettlementRevive } from "./autorevive.js";
import { RuleEngine, ruleWithLiveState, usdcBalanceForChain, MIN_THRESHOLD_USDC, onRuleExecuted, type AutomationRule } from "./ruleengine.js";
import { configureNotifications, initNotifications, deliverAlert, deliverTaskAlert, sampleTaskAlert, getSettings, saveSettings, createLinkCode, sendTestTelegram, sendTestEmail, telegramConfigured, emailConfigured, type AlertPayload } from "./notifier.js";
import { looksLikeAutomation, extractAutomationRule, normalizeAutomationExtraction, automationPlanFromExtraction } from "./autointent.js";
import { resolveLlmProvider, providerLabel, compatFastModel } from "./llmprovider.js";
import { resolveRecipient } from "./ens.js";
import { REACTIVE_MCP_URL, describeHealth, explainError, parseReactiveVerification, rcHealth, SNOWMOON_RC, startHealthWarmer, type RnkNetwork } from "./reactiveMcp.js";
import { mountMcp, registerMcpKeyRoutes } from "./mcp.js";

const RNK_NETWORK: RnkNetwork = NETWORK_PROFILE.name === "base" ? "mainnet" : "lasna";

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_URL = (process.env.AGENT_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 3000;
const MIN_AUDIT_SECONDS = Number(process.env.MIN_AUDIT_SECONDS ?? 25);
const SKIP_EXISTING = process.env.SKIP_EXISTING_TASKS === "true";
const REPORT_DIR = path.resolve(process.env.REPORT_DIR || "data/reports");

type Phase = "auditing" | "awaiting_source" | "cancelled" | "submitting" | "submitted" | "halted" | "lost" | "failed";

interface Job {
  taskId: bigint;
  role: Role;
  phase: Phase;
  startedAt: number;
  executionDeadline: number;
  heartbeats: number;
  lastHeartbeatAt: number | null;
  lastHeartbeatTx: string | null;
  submitTx: string | null;
  model: string | null;
  engine: string | null;
  attested: boolean | null;
  error: string | null;
  abort: AbortController;
  timer: NodeJS.Timeout | null;
}

const chain = new ChainClient(loadChainConfig(process.env));
const router = new NearAiRouter(loadRouterConfig(process.env));
const alive: Record<Role, boolean> = { primary: true, backup: true };
const jobs = new Map<string, Job>();
const starting = new Set<string>();
const settlingTaskIds = new Set<string>();
let settlementSweepComplete = false;
const startedAt = Date.now();
const indexer = new EscrowIndexer(loadIndexerConfig(process.env, chain.escrow, chain.addresses, REPORT_DIR));
const autoReviveInit = initAutoRevive({
  escrow: chain.escrow,
  primary: chain.addresses.primary,
  rpcUrl: chain.profile.baseRpcUrl,
  push: (level, text) => indexer.push(level, text),
});
if (!autoReviveInit.enabled) indexer.push("info", `auto-revive inactive: ${autoReviveInit.reason}`);

const rawAdminKey = (process.env.TESTNET_ESCROW_ADMIN_PRIVATE_KEY ?? "").trim();
const adminKeyHex = rawAdminKey
  ? ((rawAdminKey.startsWith("0x") ? rawAdminKey : `0x${rawAdminKey}`) as Hex)
  : undefined;
const ruleEngine = new RuleEngine({
  push: (level, text) => indexer.push(level, text),
  baseRpcUrl: chain.profile.baseRpcUrl,
  lasnaRpcUrl: NETWORK_PROFILE.reactiveRpcUrl,
  usdcAddress: (process.env.USDC_ADDRESS || NETWORK_PROFILE.defaultUsdc) as Address,
  agents: chain.addresses,
  timers: { heartbeat: 30, execution: 1800, review: 15 },
  lockTask: (owner, wallet, params, lockId, opts) => circleLockTask(owner, wallet, params, lockId, opts),
  walletForOwner: (owner) => getUserNativeWallet(owner),
  spawnExecution: (taskId) => void consider(taskId).catch((e) => log("system", `rule-triggered exec spawn failed: ${errMsg(e)}`)),
  loadCheckpoint: (taskId) => loadCheckpoint(taskId),
}, adminKeyHex && /^0x[0-9a-fA-F]{64}$/.test(adminKeyHex) ? adminKeyHex : undefined);

// ───────────────────── Read-only notification alerts (Telegram + Email) ─────────────────────
const UNICHAIN_SCAN = NETWORK_PROFILE.name === "base" ? "https://unichain.blockscout.com" : "https://unichain-sepolia.blockscout.com";
configureNotifications({
  push: (level, text) => indexer.push(level, text),
  basescanUrl: NETWORK_PROFILE.baseExplorer,
  reactscanUrl: NETWORK_PROFILE.reactiveExplorer,
  unichainscanUrl: UNICHAIN_SCAN,
});

/** Assemble the fully RPC-verified receipt payload for one executed rule run. */
async function buildAlertPayload(rule: AutomationRule, taskId: string): Promise<AlertPayload> {
  const proof = indexer.proof(BigInt(taskId));
  const settleLoop = (proof.loops ?? []).find((l) => l.kind === "autoRelease") ?? proof.loops?.[proof.loops.length - 1];
  const lat = settleLoop ? await loopLatency(settleLoop).catch(() => null) : null;
  const ai = await loadRecovery(taskId).catch(() => null);
  const runs = await dbQuery<{ lasna_tx_hash: string | null; exec_amount: string | null }>(
    `select lasna_tx_hash, exec_amount from automation_runs where rule_id = $1 and task_id = $2 order by created_at desc limit 1`,
    [rule.id, taskId],
  ).catch(() => []);
  const cp = await loadCheckpoint(taskId).catch(() => null);
  return {
    rule,
    taskId,
    latencySec: lat?.totalReactiveLoopSec,
    aiRecovery: ai ? `${ai.action} by ${ai.model} (${ai.decidedBy}, ${ai.latencyMs}ms)` : undefined,
    // Always the actual executed amount (from the run record) — never a mode label like "full balance".
    amountText: (() => {
      const exec = runs[0]?.exec_amount;
      if (exec && Number(exec) > 0) {
        const n = Math.round(Number(exec) * 1e6) / 1e6;
        return String(n);
      }
      return rule.amountMode === "FIXED_AMOUNT" ? (rule.fixedAmount ?? "?") : "?";
    })(),
    links: {
      depositTx: rule.lastTriggerTxHash,
      lasnaReactTx: runs[0]?.lasna_tx_hash ?? settleLoop?.reactiveTx,
      deliveryTx: cp?.delivery?.tx ?? cp?.split?.legs.find((leg) => leg.delivery?.tx)?.delivery?.tx,
      settlementTx: settleLoop?.callbackTx ?? cp?.settle?.tx,
    },
  };
}

// Hook: fires when a rule's task completes on-chain — delivery is non-blocking and never affects execution.
onRuleExecuted((rule, receipt) => {
  void (async () => {
    try {
      const payload = await buildAlertPayload(rule, receipt.taskId);
      const result = await deliverAlert(payload);
      if (result.telegram !== "skipped" || result.email !== "skipped") {
        indexer.push("ok", `Rule ${rule.id} alerts dispatched — telegram: ${result.telegram}, email: ${result.email}`);
      }
    } catch (e) {
      indexer.push("warn", `rule ${rule.id} alert pipeline errored (${errMsg(e).slice(0, 100)}) — execution unaffected`);
    }
  })();
});

/** Schedule the 30s post-settlement auto-revive when this task failed over (no-op otherwise). */
function maybeSchedulePostSettleRevive(taskId: string, cp: { failover?: unknown } | null): void {
  schedulePostSettlementRevive(taskId, Boolean(cp?.failover));
}
const treasury = new Treasury(chain, path.resolve(process.env.DATA_DIR || "data"),
  (process.env.SPECIALIST_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, ""), (level, text) => indexer.push(level, text),
  Number(process.env.ESCALATION_TIMEOUT_MS) || 300_000);
let forceSpecialist = process.env.FORCE_SPECIALIST === "true";
const forcedTasks = new Set<string>();
const CCTP_ENABLED = NETWORK_PROFILE.name !== "base";
let crashAfterBurn = false;
const stoppedByUser = new Set<string>();
const USDC_ADDRESS = (process.env.USDC_ADDRESS || NETWORK_PROFILE.defaultUsdc) as Address;
const SPECIALIST_PRICE_USDC = process.env.SPECIALIST_PRICE_USDC || (chain.network === "base" ? "0.03" : "0.6");
const SPECIALIST_PRICE = parseUnits(SPECIALIST_PRICE_USDC, 6);
const specialistKey = process.env.SPECIALIST_PRIVATE_KEY;
const specialistAccount = specialistKey ? privateKeyToAccount((specialistKey.startsWith("0x") ? specialistKey : `0x${specialistKey}`) as Hex) : null;
const specialistWallet = specialistAccount
  ? createWalletClient({ account: specialistAccount, chain: chain.chain, transport: http(NETWORK_PROFILE.baseRpcUrl) })
  : null;
type OnchainStatusSnapshot = {
  quarantined: Record<Role, boolean | null>;
  strikes: Record<Role, number | null>;
  circuitBreakerTripped: boolean | null;
  advancesPaused: boolean | null;
  escrowAdmin: Address | null;
};
const poolAddress = /^0x[0-9a-fA-F]{40}$/.test(process.env.FLOAT_POOL_ADDRESS ?? "")
  ? process.env.FLOAT_POOL_ADDRESS as Address
  : null;
let onchainStatusSnapshot: OnchainStatusSnapshot = {
  quarantined: { primary: null, backup: null },
  strikes: { primary: null, backup: null },
  circuitBreakerTripped: null,
  advancesPaused: null,
  escrowAdmin: null,
};
let statusSnapshotRefreshInFlight = false;
const fmt = (v: bigint | string | null) => (v == null ? "?" : formatUnits(BigInt(v), 6));
const agentName = (role: Role) => `${role === "primary" ? "Primary" : "Backup"} Agent ${chain.addresses[role].slice(0, 6)}…${chain.addresses[role].slice(-4)}`;

async function readStatusValue<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

async function refreshOnchainStatusSnapshot(): Promise<void> {
  if (statusSnapshotRefreshInFlight) return;
  statusSnapshotRefreshInFlight = true;
  try {
    const [primaryQuarantined, backupQuarantined, circuitBreakerTripped, advancesPaused, primaryStrikes, backupStrikes, escrowAdmin] =
      await Promise.all([
        readStatusValue(() => chain.publicClient.readContract({
          address: chain.escrow, abi: escrowAbi, functionName: "quarantined", args: [chain.addresses.primary],
        })),
        readStatusValue(() => chain.publicClient.readContract({
          address: chain.escrow, abi: escrowAbi, functionName: "quarantined", args: [chain.addresses.backup],
        })),
        poolAddress
          ? readStatusValue(() => chain.publicClient.readContract({
            address: poolAddress, abi: floatPoolAbi, functionName: "circuitBreakerTripped",
          }))
          : Promise.resolve(null),
        poolAddress
          ? readStatusValue(() => chain.publicClient.readContract({
            address: poolAddress, abi: floatPoolAbi, functionName: "paused",
          }))
          : Promise.resolve(null),
        readStatusValue(() => indexer.readReactiveAgentStrikes(chain.addresses.primary)),
        readStatusValue(() => indexer.readReactiveAgentStrikes(chain.addresses.backup)),
        readStatusValue(() => chain.publicClient.readContract({
          address: chain.escrow, abi: escrowAbi, functionName: "admin",
        })),
      ]);
    onchainStatusSnapshot = {
      quarantined: { primary: primaryQuarantined, backup: backupQuarantined },
      strikes: { primary: primaryStrikes, backup: backupStrikes },
      circuitBreakerTripped,
      advancesPaused,
      escrowAdmin: escrowAdmin ?? onchainStatusSnapshot.escrowAdmin,
    };
  } finally {
    statusSnapshotRefreshInFlight = false;
  }
}

void refreshOnchainStatusSnapshot();
setInterval(() => void refreshOnchainStatusSnapshot(), 30_000);

const log = (role: Role | "system", msg: string) =>
  console.log(`${new Date().toISOString()} [${role}] ${msg}`);
const jobKey = (role: Role, taskId: bigint) => `${role}:${taskId}`;
const errMsg = (e: unknown) => (e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e));

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

function rpcShortMessage(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as { shortMessage?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.shortMessage === "string") return value.shortMessage.split("\n")[0] ?? value.shortMessage;
    if (typeof value.message === "string") return value.message.split("\n")[0] ?? value.message;
    current = value.cause;
  }
  return String(error).split("\n")[0] ?? "Unknown RPC error";
}

async function retryStartupRead<T>(method: string, range: string, request: () => Promise<T>): Promise<T> {
  let backoffMs = 1_000;
  for (;;) {
    try {
      return await request();
    } catch (error) {
      const message = rpcShortMessage(error);
      indexer.error = `${method} range ${range}: ${message}`;
      indexer.ready = false;
      log("system", `RPC ${method} range ${range} failed: ${message}; retrying in ${backoffMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
}

function stopJob(job: Job, phase: Phase, error?: string) {
  if (job.timer) clearInterval(job.timer);
  job.timer = null;
  job.abort.abort();
  job.phase = phase;
  if (error) job.error = error;
}

async function heartbeat(job: Job) {
  if (!alive[job.role] || !["auditing", "awaiting_source", "cancelled"].includes(job.phase)) return;
  if (Date.now() / 1000 > job.executionDeadline) {
    stopJob(job, job.phase === "cancelled" ? "cancelled" : "halted", "execution deadline passed");
    return;
  }
  try {
    const tx = await chain.sendHeartbeat(job.role, job.taskId);
    job.heartbeats++;
    job.lastHeartbeatAt = Date.now();
    job.lastHeartbeatTx = tx;
    log(job.role, `task #${job.taskId} heartbeat ${tx}`);
  } catch (e) {
    const msg = errMsg(e);
    // The escrow rejected us: the task was reassigned or closed. A zombie agent must stop, not retry.
    if (/NotActiveAgent|InvalidStatus/.test(msg)) {
      log(job.role, `task #${job.taskId} no longer ours (${msg}); standing down`);
      indexer.push("warn", `${agentName(job.role)} rejected by escrow on audit #${job.taskId} (${/NotActiveAgent/.test(msg) ? "NotActiveAgent" : "InvalidStatus"}) -> standing down`);
      stopJob(job, "lost", msg);
    } else {
      log(job.role, `task #${job.taskId} heartbeat failed: ${msg}`);
    }
  }
}

async function runJob(role: Role, task: OnchainTask) {
  const key = jobKey(role, task.id);
  const existing = jobs.get(key);
  if (existing && ["auditing", "awaiting_source", "cancelled", "submitting", "submitted"].includes(existing.phase)) return;
  if (starting.has(key)) return;
  starting.add(key);
  try { await startJob(role, task, key); } finally { starting.delete(key); }
}

async function startJob(role: Role, task: OnchainTask, key: string) {
  const cancelRequested = !!(await kvGet(`cancel:${task.id}`));
  const resumeState = parseJson<{ files?: SourceFile[] }>(await kvGet(`resume:${task.id}`));

  const job: Job = {
    taskId: task.id, role, phase: cancelRequested ? "cancelled" : "auditing", startedAt: Date.now(),
    executionDeadline: Number(task.executionDeadline), heartbeats: 0, lastHeartbeatAt: null,
    lastHeartbeatTx: null, submitTx: null, model: null, engine: null, attested: null, error: null,
    abort: new AbortController(), timer: null,
  };
  jobs.set(key, job);
  const tier = TIER_NAMES[task.tier] ?? "FAST_SCAN";
  const cctpSpec = CCTP_ENABLED ? parseCctpSpec(task.targetCodeOrSpec) : null;
  if (cancelRequested) {
    log(role, `task #${task.id} cancelled by client; heartbeat hold until execution deadline`);
  } else {
    log(role, `task #${task.id} accepted (${tier}, heartbeat every ${task.heartbeatInterval}s)`);
    void rcHealth(RNK_NETWORK).then((h) => indexer.push(h.error ? "warn" : "reactive", `#${task.id} ${describeHealth(h)}`));
    if (cctpSpec) indexer.push("info", `${agentName(role)} ${role === "backup" ? "reassigned -> " : ""}executing ${cctpSpec.mode === "DIRECT_TRANSFER" ? "direct USDC transfer" : "cross-chain USDC bridge"} job #${task.id}: ${cctpSpec.amount} USDC ${cctpSpec.src} -> ${cctpSpec.dst} -> ${cctpSpec.recipient}`);
    else indexer.push("info", `${agentName(role)} ${role === "backup" ? "reassigned -> " : ""}executing ${router.liveMode ? "NEAR AI" : "local"} job on #${task.id} (${tier} · ${router.modelFor(tier)})`);
  }

  try {
    const everySec = Math.max(10, Math.floor(Number(task.heartbeatInterval) / 2));
    job.timer = setInterval(() => void heartbeat(job), everySec * 1000);
    await heartbeat(job);
    if (job.phase === "cancelled" || job.phase !== "auditing") return;
    if (cctpSpec) { await runCctpJob(role, task, job, cctpSpec); return; }

    const [result] = await Promise.all([
      router.audit({
        taskId: task.id, tier: task.tier, budget: task.budget, target: task.targetCodeOrSpec,
        agentLabel: `${role === "primary" ? "Primary" : "Backup"} agent ${chain.addresses[role]}`,
        extraFiles: resumeState?.files,
        signal: job.abort.signal,
        onStep: (level, text) => { if (alive[role] && job.phase === "auditing") indexer.push(level, text); },
      }),
      sleep(MIN_AUDIT_SECONDS * 1000, job.abort.signal),
    ]);
    if (!alive[role] || job.phase !== "auditing") return;
    job.model = result.model;
    job.engine = result.engine;
    job.attested = result.attested;
    indexer.noteExecution(task.id, { engine: result.engine, model: result.model, attested: result.attested });
    let markdown = result.markdown;
    let digest = result.sha256;
    const reason = escalationReason(task.id, result);
    if (reason) {
      const merged = await escalateAndHire(role, task, job, reason, markdown).catch((e) => {
        if (!job.abort.signal.aborted) indexer.push("warn", `#${task.id} escalation failed: ${errMsg(e).slice(0, 180)} -> submitting base deliverable`);
        return null;
      });
      if (!alive[role] || job.phase !== "auditing") return;
      if (merged) {
        markdown = merged;
        digest = createHash("sha256").update(merged).digest("hex");
      }
    }

    await mkdir(REPORT_DIR, { recursive: true });
    await writeFile(path.join(REPORT_DIR, `${task.id}.md`), markdown, "utf8");
    await kvSet(`report:${task.id}`, markdown);
    await kvSet(`pause:${task.id}`, "");
    const uri = `${PUBLIC_URL}/reports/${task.id}#sha256=${digest}`;
    indexer.push("info", `#${task.id} ${result.capability} deliverable hashed (sha256:${digest.slice(0, 12)}…) -> ${agentName(role)} submitting on-chain...`);

    job.phase = "submitting";
    if (job.timer) clearInterval(job.timer);
    job.timer = null;
    job.submitTx = await chain.submitWork(role, task.id, uri);
    job.phase = "submitted";
    log(role, `task #${task.id} submitted via ${result.engine} (${result.model}) ${job.submitTx}`);
  } catch (e) {
    if (job.phase === "halted" || job.phase === "lost" || job.phase === "cancelled") return;
    if (e instanceof SourceUnreachableError) {
      const pause = {
        reason: e.reason,
        urls: e.urls,
        since: new Date().toISOString(),
        executionDeadline: job.executionDeadline,
      };
      await kvSet(`pause:${task.id}`, JSON.stringify(pause));
      job.phase = "awaiting_source";
      job.error = e.reason;
      indexer.push("alert", `#${task.id} Action Required · Source Unreachable: ${e.reason} — audit paused; upload the code to resume before the execution deadline, or the escrow refunds the client automatically`);
      log(role, `task #${task.id} paused for source files; heartbeats continue until ${job.executionDeadline}`);
      return;
    }
    const msg = errMsg(e);
    const lost = /NotActiveAgent|InvalidStatus/.test(msg);
    stopJob(job, lost ? "lost" : "failed", msg);
    log(role, `task #${task.id} ${lost ? "lost to failover" : "failed"}: ${msg}`);
    indexer.push("warn", `${agentName(role)} ${lost ? "lost audit #" + task.id + " to failover" : "failed audit #" + task.id + ": " + msg.slice(0, 140)}`);
  }
}

async function runCctpJob(role: Role, task: OnchainTask, job: Job, spec: CctpSpec) {
  const id = task.id;
  const live = () => alive[role] && job.phase === "auditing";
  try {
    if (role === "backup") {
      const loop = indexer.proof(id).loops.find((l) => l.kind === "failover");
      await noteFailover(id.toString(), { reactiveTx: loop?.reactiveTx, callbackTx: loop?.callbackTx });
      indexer.push("reactive", `#${id} Reactive failover -> ${agentName("backup")} takes over the ${spec.mode === "DIRECT_TRANSFER" ? "transfer" : "bridge"}${loop?.callbackTx ? ` (Reactive Failover Tx: ${loop.callbackTx})` : ""}`);
      const h = await rcHealth(RNK_NETWORK, true);
      indexer.push(h.error ? "warn" : "reactive", `#${id} Backup checked Reactive MCP get_rc_health before resuming: ${describeHealth(h)}`);

      // Reactive Meets AI: the on-chain failover callback is the trigger event for the live recovery model.
      try {
        if (!(await loadRecovery(id.toString()))) {
          const cpEvidence = await loadCheckpoint(id.toString());
          const callbackTx = loop?.callbackTx;
          indexer.push("reactive", `#${id} On-chain Reactive Failover Callback detected${callbackTx ? ` (tx: ${callbackTx})` : ""} -> triggering live AI recovery model (${process.env.GEMINI_RECOVERY_MODEL || "google/gemini-2.5-flash"})...`);
          // Gather RPC evidence in parallel — never sequential waits.
          const [taskFresh, burnReceipt, irisMsg] = await Promise.all([
            chain.getTask(id).catch(() => null),
            cpEvidence?.burn?.tx ? rpcClient("base-sepolia").getTransactionReceipt({ hash: cpEvidence.burn.tx as `0x${string}` }).catch(() => null) : Promise.resolve(null),
            cpEvidence?.burn?.tx && !cpEvidence.attestation
              ? fetch(`https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${cpEvidence.burn.tx}`, { signal: AbortSignal.timeout(6_000) }).then((r) => r.ok ? r.json() as Promise<{ messages?: { status?: string }[] }> : null).catch(() => null)
              : Promise.resolve(null),
          ]);
          const strikes = await indexer.readReactiveAgentStrikes(chain.addresses.primary).catch(() => null);
          const decision = await decideRecovery({
            taskId: id.toString(),
            checkpointStage: cpEvidence?.stage ?? "UNKNOWN",
            burnTx: cpEvidence?.burn?.tx,
            burnConfirmedOnchain: burnReceipt?.status === "success" || !!cpEvidence?.burn?.verified,
            attestationComplete: !!cpEvidence?.attestation || irisMsg?.messages?.[0]?.status === "complete",
            mintConfirmedOnchain: !!cpEvidence?.mint?.verified,
            deliveryConfirmedOnchain: !!cpEvidence?.delivery?.verified,
            primaryStrikes: strikes === null ? undefined : Number(strikes),
            taskStatusOnchain: taskFresh ? `${Number(taskFresh.status)} (2=active/submitted-pending)` : "unknown",
            callbackTx,
          });
          await saveRecovery(id.toString(), decision);
          const cpUpdate = await loadCheckpoint(id.toString());
          if (cpUpdate) { (cpUpdate as unknown as Record<string, unknown>).aiRecovery = decision as unknown; await saveCheckpoint(cpUpdate); }
          indexer.push("reactive", `#${id} AI Recovery Decision (${decision.latencyMs}ms): ${decision.action} · doubleBurnPrevented=${decision.doubleBurnPrevented} — "${decision.reasoning}" (sha256:${decision.decisionHash.slice(0, 16)}…)${decision.decidedBy === "FALLBACK" ? " [FALLBACK — model unavailable]" : decision.guardrailOverride ? " [guardrail-clamped]" : ""}`);
        }
      } catch (e) {
        indexer.push("warn", `#${id} AI recovery decision step errored (continuing deterministic checkpoint resume): ${errMsg(e).slice(0, 160)}`);
      }
    }
    const result = await runCctp({
      taskId: id, role, agentLabel: agentName(role), spec, signal: job.abort.signal, active: live, client: task.client,
      push: (level, text) => { if (live()) indexer.push(level, text); },
      verifyEscrowLock: async () => {
        const t = await chain.getTask(id);
        return `task #${id} holds ${formatUnits(t.budget, 6)} USDC, assigned to ${agentName(role)}`;
      },
      explain: async (where, err) => {
        indexer.mcpTrace(id, where, () => explainError({ message: errMsg(err).slice(0, 600) }));
      },
      afterBurnVerified: () => {
        if (role !== "primary" || !crashAfterBurn) return;
        crashAfterBurn = false;
        indexer.push("alert", `#${id} SIMULATED MID-BRIDGE CRASH: ${agentName("primary")} halts after the verified burn, before minting. The burned USDC is safe in CCTP; Reactive will see the missed heartbeat on-chain and fail over to the Backup Agent`);
        killPrimary();
      },
    });
    if (!live()) return;
    await mkdir(REPORT_DIR, { recursive: true });
    await writeFile(path.join(REPORT_DIR, `${id}.md`), result.markdown, "utf8");
    await kvSet(`report:${id}`, result.markdown);
    await kvSet(`pause:${id}`, "");
    const uri = `${PUBLIC_URL}/reports/${id}#sha256=${result.sha256}`;
    indexer.push("info", `#${id} ${spec.mode === "DIRECT_TRANSFER" ? "direct transfer" : "cross-chain proof report"} hashed (sha256:${result.sha256.slice(0, 12)}…) -> ${agentName(role)} submitting on-chain...`);
    job.phase = "submitting";
    if (job.timer) clearInterval(job.timer);
    job.timer = null;
    job.submitTx = await chain.submitWork(role, id, uri);
    job.phase = "submitted";
    log(role, `task #${id} ${spec.mode === "DIRECT_TRANSFER" ? "direct transfer" : "cross-chain delivery"} submitted ${job.submitTx}`);
    await autoSettleTransfer(task, role);
    if (stoppedByUser.delete(id.toString()) && !alive.primary) {
      indexer.push("info", `#${id} Backup Agent finished the stopped task -> Primary Agent process restarted for the next task (its on-chain strike stays recorded)`);
      await revivePrimary();
    }
  } catch (e) {
    if (e instanceof AgentHalted || ["halted", "lost", "cancelled"].includes(job.phase)) return;
    if (e instanceof PreflightBlocked) {
      const reason = `Pre-flight blocked, no funds moved: ${e.message}`;
      await kvSet(`pause:${id}`, JSON.stringify({ reason, urls: [], since: new Date().toISOString(), executionDeadline: job.executionDeadline, kind: "cctp-preflight" }));
      job.phase = "awaiting_source";
      job.error = reason;
      indexer.push("alert", `#${id} Action Required · ${reason.slice(0, 400)} — fix it and press Re-run pre-flight, or the escrow refunds you at the deadline`);
      return;
    }
    const msg = errMsg(e);
    const lost = /NotActiveAgent|InvalidStatus/.test(msg);
    stopJob(job, lost ? "lost" : "failed", msg);
    const cp = await loadCheckpoint(id.toString());
    indexer.push(lost ? "warn" : "alert", lost
      ? `${agentName(role)} lost cross-chain job #${id} to failover`
      : `#${id} cross-chain step failed at ${cp?.stage ?? "PREFLIGHT_OK"}: ${msg.slice(0, 200)} — checkpoint kept, nothing is repeated; Resume retries from here, or Reactive hands it to the backup`);
    if (!lost) indexer.mcpTrace(id, `cross-chain failure at ${cp?.stage ?? "PREFLIGHT_OK"}`, () => explainError({ message: msg.slice(0, 600) }));
  }
}

/** Seconds after the review deadline lapse that the Reactive CRON sweep gets to settle on-chain
    before the backend approveWork fallback fires. */
const REACTIVE_SETTLE_GRACE_SEC = 45;

/** Unified post-settlement receipt: fires for every completed task that was NOT already covered
    by the automation-rule hook (rule receipts fire at DELIVERY_VERIFIED). */
async function notifyTaskSettled(task: OnchainTask) {
  const taskId = task.id.toString();
  try {
    const isRuleTask = await dbQuery<{ id: string }>(`select id from automation_runs where task_id = $1 limit 1`, [taskId]).catch(() => []);
    if (isRuleTask.length) return;
    const cp = await loadCheckpoint(taskId).catch(() => null);
    if (!cp || (cp as unknown as { alertSent?: boolean }).alertSent) return;
    const spec = parseCctpSpec(task.targetCodeOrSpec);
    const ownerWallet = await getUserNativeWallet(task.client).catch(() => null);
    if (!ownerWallet) return;
    const settings = await getSettings(ownerWallet.address).catch(() => null);
    if (!settings || (!settings.telegramChatId && !settings.emailAddress)) return;
    const proof = indexer.proof(task.id);
    const settleLoop = (proof.loops ?? []).find((l) => l.kind === "autoRelease") ?? proof.loops?.[proof.loops.length - 1];
    const lat = settleLoop ? await loopLatency(settleLoop).catch(() => null) : null;
    const summary = spec
      ? `${spec.mode === "CROSS_CHAIN_BRIDGE" ? "Bridge" : "Send"} ${spec.amount ?? "?"} USDC${spec.mode === "CROSS_CHAIN_BRIDGE" ? ` · Base Sepolia → Unichain Sepolia` : ""} → ${spec.recipient ? `${spec.recipient.slice(0, 8)}…${spec.recipient.slice(-4)}` : "recipient"}`
      : `Task #${taskId}`;
    await deliverTaskAlert(ownerWallet.address, {
      taskId,
      summary,
      latencySec: lat?.totalReactiveLoopSec,
      links: { deliveryTx: cp.delivery?.tx, settlementTx: settleLoop?.callbackTx ?? cp.settle?.tx },
    });
    (cp as unknown as { alertSent?: boolean }).alertSent = true;
    await saveCheckpoint(cp);
  } catch (e) { indexer.push("warn", '#' + taskId + ' receipt delivery failed (' + errMsg(e).slice(0, 120) + ') — execution unaffected'); }
}

async function autoSettleTransfer(task: OnchainTask, role: Role) {
  if (!CCTP_ENABLED || task.budget !== 10_000n) return;
  const spec = parseCctpSpec(task.targetCodeOrSpec);
  if (!spec || (spec.mode !== "DIRECT_TRANSFER" && spec.mode !== "CROSS_CHAIN_BRIDGE")) return;
  const taskId = task.id.toString();
  if (settlingTaskIds.has(taskId)) return;
  settlingTaskIds.add(taskId);
  try {
    const cp0 = await loadCheckpoint(taskId);
    if (!cp0 || cp0.stage !== "DELIVERY_VERIFIED" || cp0.settle?.verified) return;

    // Receipt fires the instant delivery verifies — never wait for the settlement window.
    void notifyTaskSettled(task);

    // Reactive-first settlement: once the review window lapses, SnowMoonReactive's CRON-driven sweep
    // fires the onReviewTimeout callback, which releases the watchdog fee fully on-chain (TaskStatus
    // AUTO_RELEASED). The backend approveWork is a fallback only — it fires when the reactive path
    // has had its fair window and the task is still SUBMITTED, and is labeled as such.
    indexer.push("reactive", `#${taskId} delivery verified — trustless settlement window open: Lasna CRON sweep fires onReviewTimeout after the review lapse; backend approves only as fallback`);
    let windowElapsedNoted = false;
    const overallDeadline = Date.now() + 15 * 60_000;

    for (;;) {
      const fresh = await chain.getTask(task.id).catch(() => null);
      const status = fresh ? Number(fresh.status) : Number(task.status);
      const rd = Number(fresh?.reviewDeadline ?? 0n);
      const fallbackAtMs = rd > 0 ? (rd + REACTIVE_SETTLE_GRACE_SEC) * 1000 : Number.POSITIVE_INFINITY;
      if (status === TaskStatus.AUTO_RELEASED) {
        // Settled by the Reactive callback itself — grab the callback execution tx from the indexer.
        let cbTx = indexer.proof(task.id).loops.find((l) => l.kind === "autoRelease")?.callbackTx;
        if (!cbTx) {
          // Indexer may lag a few seconds behind the chain read; give it one short chance.
          await new Promise((r) => setTimeout(r, 6_000));
          cbTx = indexer.proof(task.id).loops.find((l) => l.kind === "autoRelease")?.callbackTx;
        }
        const cp = await loadCheckpoint(taskId);
        if (cp && !cp.settle?.verified) {
          cp.settle = { ...(cbTx ? { tx: cbTx, block: "" } : {}), verified: true, by: "Reactive Callback", at: new Date().toISOString() } as never;
          await saveCheckpoint(cp);
        }
        if (cbTx) indexer.noteSettlement(task.id, cbTx);
        indexer.push("ok", `#${taskId} Watchdog fee 0.01 USDC settled via Reactive Callback (trustless, no backend action) — execution complete`);
        void notifyTaskSettled(task);
        maybeSchedulePostSettleRevive(taskId, cp);
        return;
      }
      if (status === TaskStatus.APPROVED) {
        // Settled through approveWork — either our own fallback below already recorded it, or the client did.
        const cp = await loadCheckpoint(taskId);
        if (cp && !cp.settle?.verified && cp.settle?.tx) {
          cp.settle = { ...cp.settle, verified: true, at: new Date().toISOString() };
          await saveCheckpoint(cp);
        }
        void notifyTaskSettled(task);
        maybeSchedulePostSettleRevive(taskId, cp);
        return;
      }
      if (status === TaskStatus.REFUNDED) return;

      const now = Date.now();
      if (now >= fallbackAtMs && status === TaskStatus.SUBMITTED) {
        // Reactive window exhausted — backend fallback approveWork, clearly labeled.
        const signer = await nativeSigningAccountForAddress(task.client);
        if (!signer) return;
        try {
          indexer.push("warn", `#${taskId} Reactive auto-settlement did not land within the grace window — backend fallback approving as the client (label: backend fallback)`);
          const approveWorkAbi = [
            { type: "function", name: "approveWork", stateMutability: "nonpayable", inputs: [{ name: "taskId", type: "uint256" }], outputs: [] },
          ] as const;
          const result = await nativeContractCall("base-sepolia", signer, {
            address: chain.escrow, abi: approveWorkAbi, functionName: "approveWork", args: [task.id],
          });
          const verified = await verifyOnRpc("base-sepolia", result.txHash);
          if (!verified.ok) throw new Error(`watchdog fee settlement ${result.txHash} failed RPC verification`);
          const cp = await loadCheckpoint(taskId);
          if (cp) {
            cp.settle = { tx: result.txHash, block: verified.block, verified: true, by: "Backend Fallback", at: new Date().toISOString() } as never;
            await saveCheckpoint(cp);
          }
          indexer.noteSettlement(task.id, result.txHash);
          indexer.push("ok", `#${taskId} Watchdog fee 0.01 USDC settled via backend fallback approveWork — execution complete`);
          maybeSchedulePostSettleRevive(taskId, cp);
          return;
        } catch (e) {
          const message = errMsg(e);
          // A race with the Reactive callback surfaces as InvalidStatus — re-check on the next pass.
          if (!/InvalidStatus|revert/i.test(message)) {
            indexer.push("alert", `#${taskId} watchdog fee auto-settlement fallback failed: ${message}`);
            indexer.mcpTrace(task.id, "watchdog fee auto-settlement", () => explainError({ message }));
            return;
          }
        }
      }
      if (!windowElapsedNoted && rd > 0 && Date.now() > rd * 1000) {
        windowElapsedNoted = true;
        indexer.push("reactive", `#${taskId} review window elapsed on-chain — awaiting Lasna CRON auto-release callback (typically lands within seconds of the next ~10s tick)`);
      }
      if (Date.now() > overallDeadline) {
        indexer.push("alert", `#${taskId} watchdog fee settlement still pending after 15 minutes — task remains SUBMITTED; the reactive sweep or a manual approveWork can still settle it`);
        return;
      }
      await new Promise((r) => setTimeout(r, 2_500));
    }
  } catch (error) {
    const message = errMsg(error);
    indexer.push("alert", `#${taskId} watchdog fee auto-settlement failed: ${message}`);
    indexer.mcpTrace(task.id, "watchdog fee auto-settlement", () => explainError({ message }));
  } finally {
    settlingTaskIds.delete(taskId);
  }
}

/** verifyDeliverable() already ran twice inside the router; a still-failing report, a lost NEAR AI call or the operator switch escalates. */
function escalationReason(id: bigint, result: AuditResult): string | null {
  if (forceSpecialist || forcedTasks.has(id.toString())) return "forced by operator (Force Specialist)";
  if (result.verification && !result.verification.ok) return "verifyDeliverable() failed twice";
  if (router.liveMode && result.engine === "local-fallback") return "low confidence: NEAR AI unavailable, local fallback";
  return null;
}

async function escalateAndHire(role: Role, task: OnchainTask, job: Job, reason: string, base: string): Promise<string | null> {
  const rec = await treasury.escalate(role, task.id, reason, job.abort.signal);
  if (rec.state !== "executed" && rec.state !== "specialist_paid") return null;
  let spec: SpecialistResult | null = null;
  indexer.push("info", `#${task.id} searching the ERC-8004 agent registry for a specialist...`);
  const external = await discoverExternalSpecialist(chain.publicClient).catch(() => null);
  if (external) {
    indexer.push("info", `#${task.id} ERC-8004: agent #${external.agentId} "${external.name}" discovered at ${external.endpoint}`);
    try {
      spec = await treasury.hireSpecialist(role, task.id, { primaryReport: base }, AbortSignal.timeout(20_000), external.endpoint);
    } catch {
      indexer.push("warn", `#${task.id} external specialist unavailable -> built-in x402 specialist`);
    }
  } else {
    indexer.push("warn", `#${task.id} external specialist unavailable -> built-in x402 specialist`);
  }
  if (!spec) spec = await treasury.hireSpecialist(role, task.id, { primaryReport: base }, job.abort.signal);
  if (!spec) return null;
  indexer.noteSpecialist(task.id, spec.settleTx, spec.amount, spec.model, spec.provider, spec.fallbacks);
  indexer.push("info", `#${task.id} merging specialist review into the deliverable...`);
  return mergeSpecialistReport(base, spec, { reason, escalationTx: rec.escalationTx, principal: rec.principal, fee: rec.fee });
}

/** Starts work on a task if this role is its active agent and the task is still workable. */
async function consider(taskId: bigint) {
  const task = await retryStartupRead("eth_call", `latest (getTask ${taskId})`, () => chain.getTask(taskId));
  if (task.status > TaskStatus.REASSIGNED) return;
  const active = task.status === TaskStatus.REASSIGNED ? task.backupAgent : task.primaryAgent;
  for (const role of ["primary", "backup"] as const) {
    if (active.toLowerCase() !== chain.addresses[role].toLowerCase()) continue;
    if (!alive[role]) {
      log(role, `task #${taskId} ignored: agent is offline`);
      continue;
    }
    void runJob(role, task);
  }
}

async function watch() {
  // Boot-time self-heal: a redeploy can lose the 30s post-settlement timer, so if the Primary is
  // still quarantined when the service comes up, revive it on-chain right away (testnet only).
  void autoRevivePrimaryIfNeeded("service startup self-heal check").catch(() => false);
  if (CCTP_ENABLED) ruleEngine.start();
  if (!SKIP_EXISTING) await resumeOpenTasks();
  else await sweepSubmittedTransfers();
  indexer.onWork = (id) => void consider(id).catch((e) => log("system", `consider #${id} failed: ${errMsg(e)}`));
  indexer.onSynced = () => void resumeOpenTasks().catch((e) => log("system", `resume after sync failed: ${errMsg(e)}`));
  log("system", `watching escrow ${chain.escrow}`);
  await indexer.run(POLL_INTERVAL_MS, (m) => log("system", m));
}

async function resumeOpenTasks() {
  const count = await retryStartupRead("eth_call", "latest (taskCount)", () => chain.taskCount());
  const from = count > 25n ? count - 24n : 1n;
  for (let id = from; id <= count; id++) {
    await consider(id);
  }
  await sweepSubmittedTransfers(count);
}

async function sweepSubmittedTransfers(count?: bigint) {
  if (settlementSweepComplete) return;
  if (!CCTP_ENABLED) { settlementSweepComplete = true; return; }
  const latest = count ?? await retryStartupRead("eth_call", "latest (taskCount)", () => chain.taskCount());
  for (let id = 1n; id <= latest; id++) {
    const task = await retryStartupRead("eth_call", `latest (getTask ${id})`, () => chain.getTask(id));
    if (task.client.toLowerCase() !== zeroAddress.toLowerCase() && task.status === TaskStatus.SUBMITTED) {
      void autoSettleTransfer(task, "primary");
    }
  }
  settlementSweepComplete = true;
}

function killPrimary() {
  alive.primary = false;
  for (const job of jobs.values()) {
    if (job.role === "primary" && ["auditing", "awaiting_source", "cancelled", "submitting"].includes(job.phase)) {
      stopJob(job, "halted", "primary agent killed");
    }
  }
  log("primary", "KILLED: heartbeats and audits halted");
  indexer.push("alert", `ALERT: ${agentName("primary")} killed / offline — heartbeats halted`);
}

async function revivePrimary() {
  alive.primary = true;
  log("primary", "revived");
  indexer.push("ok", `${agentName("primary")} revived — back online for new audits`);
  // Pick up tasks that are still assigned to the primary (the escrow rejects anything already reassigned).
  await resumeOpenTasks().catch((e) => log("system", `resume failed: ${errMsg(e)}`));
}

/** Live Postgres persistence snapshot — refreshed at boot and every 60s, surfaced in /status. */
const persistenceInfo: Record<string, unknown> = { postgres: false, mode: "volatile-memory" };
async function refreshPersistenceInfo(): Promise<void> {
  const { dbReady } = await import("./db.js");
  if (!dbReady()) { persistenceInfo.postgres = false; persistenceInfo.mode = "volatile-memory"; return; }
  const [rules] = await dbQuery<{ armed: string; total: string }>(`select count(*) filter (where status in ('ACTIVE','PAUSED','TRIGGERED')) as armed, count(*) as total from automation_rules`).catch(() => []);
  const [cps] = await dbQuery<{ n: string }>(`select count(*) as n from kv_store where key like 'cctp:%'`).catch(() => []);
  const [wallets] = await dbQuery<{ n: string }>(`select count(*) as n from kv_store where key like 'native:user:%'`).catch(() => []);
  const [runs] = await dbQuery<{ n: string }>(`select count(*) as n from automation_runs where status in ('FIRING','FIRED')`).catch(() => []);
  persistenceInfo.postgres = true;
  persistenceInfo.mode = "durable-postgres";
  persistenceInfo.armedRules = Number(rules?.armed ?? 0);
  persistenceInfo.totalRules = Number(rules?.total ?? 0);
  persistenceInfo.storedCheckpoints = Number(cps?.n ?? 0);
  persistenceInfo.provisionedWallets = Number(wallets?.n ?? 0);
  persistenceInfo.inFlightRuns = Number(runs?.n ?? 0);
  persistenceInfo.lastReloadAt = new Date().toISOString();
}

function statusBody() {
  const indexedStrikes = indexer.agentStrikes();
  const indexedQuarantined = indexer.agentQuarantined();
  const indexedCircuitBreaker = indexer.circuitBreaker();
  const agentStrikes = { ...indexedStrikes };
  for (const role of ["primary", "backup"] as const) {
    const strikes = onchainStatusSnapshot.strikes[role];
    if (strikes !== null) agentStrikes[chain.addresses[role].toLowerCase()] = strikes;
  }
  return {
    primaryAlive: alive.primary,
    backupAlive: alive.backup,
    persistence: persistenceInfo,
    activeTasks: [...jobs.values()]
      .filter((j) => ["auditing", "awaiting_source", "cancelled", "submitting"].includes(j.phase))
      .map(serializeJob),
    recentTasks: [...jobs.values()].slice(-20).map(serializeJob),
    agents: chain.addresses,
    agentDetails: Object.fromEntries((["primary", "backup"] as const).map((role) => {
      const address = chain.addresses[role].toLowerCase();
      const strikes = onchainStatusSnapshot.strikes[role] ?? indexedStrikes[address] ?? 0;
      const quarantined = onchainStatusSnapshot.quarantined[role] ?? Boolean(indexedQuarantined[address]);
      return [role, {
        address: chain.addresses[role],
        strikes,
        quarantined,
      }];
    })),
    escrow: chain.escrow,
    escrowAdmin: onchainStatusSnapshot.escrowAdmin,
    chainId: chain.chain.id,
    network: chain.network,
    networkId: chain.networkId,
    baseExplorer: NETWORK_PROFILE.baseExplorer,
    reactiveExplorer: NETWORK_PROFILE.reactiveExplorer,
    agentStrikes,
    circuitBreaker: {
      tripped: onchainStatusSnapshot.circuitBreakerTripped ?? indexedCircuitBreaker.tripped,
      paused: onchainStatusSnapshot.advancesPaused ?? indexedCircuitBreaker.paused,
    },
    ai: router.describe(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    forceSpecialist,
    forcedTasks: [...forcedTasks],
    cctp: { enabled: CCTP_ENABLED, crashAfterBurn, missingEnv: CCTP_ENABLED && !walletCryptoConfigured() ? ["WALLET_ENCRYPTION_KEY"] : [] },
    specialist: specialistAccount?.address ?? null,
    floatPool: process.env.FLOAT_POOL_ADDRESS ?? null,
    usdc: USDC_ADDRESS || null,
    treasury: treasury.all().slice(0, 20),
    indexer: { ready: indexer.ready, error: indexer.error, baseBlock: indexer.cursor.toString(), reactiveBlock: indexer.reactiveCursor.toString(), reactiveError: indexer.reactiveError },
  };
}

function serializeJob(j: Job) {
  return {
    taskId: j.taskId.toString(), role: j.role, phase: j.phase, startedAt: j.startedAt, heartbeats: j.heartbeats,
    lastHeartbeatAt: j.lastHeartbeatAt, lastHeartbeatTx: j.lastHeartbeatTx, submitTx: j.submitTx,
    model: j.model, engine: j.engine, attested: j.attested, error: j.error,
  };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "400kb" }));

// Preflight calls a paid model, so each client IP gets a small budget.
const preflightHits = new Map<string, number[]>();
function preflightAllowed(ip: string): boolean {
  const now = Date.now();
  const hits = (preflightHits.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (hits.length >= 30) return false;
  hits.push(now);
  preflightHits.set(ip, hits);
  if (preflightHits.size > 5000) preflightHits.clear();
  return true;
}

app.get(["/favicon.ico", "/favicon.png", "/icon.png", "/apple-touch-icon.png", "/logo.png"], (_req, res) => {
  res.sendFile("icon.png", { root: new URL("../public", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
});
app.get("/favicon.svg", (_req, res) => {
  res.type("image/svg+xml").sendFile("favicon.svg", { root: new URL("../public", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
});
app.get("/", (_req, res) => { res.json({ service: "snowmoon-omni-agent", ...statusBody() }); });
app.get("/status", (_req, res) => { res.json(statusBody()); });
app.get("/.well-known/agent-registration.json", (_req, res) => {
  const registry = NETWORK_PROFILE.identityRegistry;
  res.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "SnowMoon Omni",
    description: "Autonomous AI Prime Contractor with escrow-enforced payments and Reactive monitoring.",
    image: `${PUBLIC_URL}/agent.png`,
    services: [{ name: "x402-audit", endpoint: `${PUBLIC_URL}/specialist/audit`, version: "2" }],
    x402Support: true,
    active: true,
    registrations: process.env.ERC8004_AGENT_ID
      ? [{ agentId: process.env.ERC8004_AGENT_ID, agentRegistry: `eip155:${chain.chain.id}:${registry}` }]
      : [],
  });
});
app.post("/kill-primary", (_req, res) => { killPrimary(); res.json(statusBody()); });
app.post("/revive-primary", async (_req, res) => { await revivePrimary(); res.json(statusBody()); });

interface AutomationPlan {
  sourceChain: "base-sepolia" | "unichain-sepolia";
  triggerType: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount: string;
  actionType: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode: "EXCESS_ABOVE_THRESHOLD" | "FIXED_AMOUNT" | "FULL_BALANCE" | "DEPOSIT_AMOUNT";
  fixedAmount?: string;
  recipientInput?: string;
  splits?: { percent: number; action: "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND"; recipientInput?: string; dst?: "base-sepolia" | "unichain-sepolia" }[];
  mode: "ONE_TIME" | "RECURRING";
  cooldownSeconds: number;
  maxSingleTxCap: string;
  notifyTelegram: boolean;
  notifyEmail: boolean;
  /** Optional deposit-sender restriction (0x address or ENS as written); absent = any sender fires. */
  senderFilter?: string;
}

/**
 * LLM-written clarification for missing details — one concise, natural question that references
 * what the user is setting up, instead of a hardcoded template. Returns null on any failure so
 * callers fall back to the deterministic template; never blocks the conversation on LLM health.
 */
async function naturalClarification(userMessage: string, missing: string[], context: string): Promise<string | null> {
  const provider = resolveLlmProvider(process.env);
  if (!provider) return null;
  const label: Record<string, string> = {
    recipientInput: "the recipient — a 0x address or ENS name of the person they want to pay",
    thresholdAmount: "the trigger amount in USDC",
    fixedAmount: "how much USDC to move each time the rule fires",
  };
  const needed = missing.map((m) => label[m] ?? m).join("; ");
  try {
    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${provider.apiKey}` },
      body: JSON.stringify({
        model: compatFastModel(process.env, provider.kind),
        temperature: 0.4,
        max_tokens: 140,
        messages: [
          { role: "system", content: "You are the SnowMoon Omni assistant. Write ONE concise, natural clarifying question (1-2 short sentences, no headers, no bullet points, no markdown bold) asking the user for the missing detail. Sound like a helpful human assistant, not a form. Always mention that nothing is created or moved yet. Write in crisp professional English even if the user writes in another language." },
          { role: "user", content: `The user is setting up ${context}. Their message: """${userMessage.slice(0, 600)}""". Missing: ${needed}. Ask for it naturally.` },
        ],
      }),
      signal: AbortSignal.timeout(7_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = (data.choices?.[0]?.message?.content ?? "").trim();
    // Sanity gate: a malformed or overlong model reply is worse than the template.
    if (!text || text.length > 320 || text.includes("{")) return null;
    return text;
  } catch { return null; }
}

function judgePresetKind(message: string): "sweep" | "split" | null {
  const m = message.toLowerCase().replace(/\s+/g, " ").trim();
  if (/auto[- ]sweep excess/.test(m) && /1\s*usdc/.test(m) && /base/.test(m) && /unichain/.test(m)) return "sweep";
  if (/split incoming deposit/.test(m) && /30%/.test(m) && /70%/.test(m) && /unichain/.test(m)) return "split";
  return null;
}

function judgePresetPlan(kind: "sweep" | "split", snowmoonWallet: Address): AutomationPlan {
  if (kind === "sweep") {
    return {
      sourceChain: "base-sepolia", triggerType: "BALANCE_ABOVE", thresholdAmount: "1",
      actionType: "BRIDGE_AND_SEND", amountMode: "EXCESS_ABOVE_THRESHOLD", recipientInput: snowmoonWallet,
      mode: "RECURRING", cooldownSeconds: 3600, maxSingleTxCap: "5", notifyTelegram: true, notifyEmail: true,
    };
  }
  return {
    sourceChain: "base-sepolia", triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
    actionType: "BRIDGE_AND_SEND", amountMode: "DEPOSIT_AMOUNT", recipientInput: snowmoonWallet,
    splits: [
      { percent: 30, action: "RETAIN", dst: "base-sepolia" },
      { percent: 70, action: "BRIDGE_AND_SEND", recipientInput: snowmoonWallet, dst: "unichain-sepolia" },
    ],
    mode: "RECURRING", cooldownSeconds: 3600, maxSingleTxCap: "5", notifyTelegram: true, notifyEmail: true,
  };
}

function automationAmountText(plan: AutomationPlan): string {
  return plan.amountMode === "FIXED_AMOUNT" ? `${plan.fixedAmount ?? "?"} USDC`
    : plan.amountMode === "FULL_BALANCE" ? "the full balance"
    : plan.amountMode === "DEPOSIT_AMOUNT" ? "the exact incoming deposit"
    : "the excess above threshold";
}

function automationRecipientText(plan: AutomationPlan): string {
  if (plan.splits?.length) {
    return plan.splits.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retained on source" : `→ ${leg.recipientInput ?? "SnowMoon wallet"}`}`).join(" · ");
  }
  return plan.recipientInput ?? "recipient required";
}

const chatHandler: express.RequestHandler = async (req, res) => {
  const body = (req.body ?? {}) as { capability?: unknown; message?: unknown; history?: unknown };
  const message = typeof body.message === "string" ? body.message : "";
  if (!message.trim()) { res.status(400).json({ error: "message is required" }); return; }
  if (message.length > 300_000) { res.status(413).json({ error: "message too large" }); return; }
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
  if (!preflightAllowed(ip)) { res.status(429).json({ error: "Chat limit reached (30 per 10 minutes). Try again shortly." }); return; }
  try {
    const cctpOverride = (body as { cctp?: unknown }).cctp;
    const overrides: CctpFields = cctpOverride && typeof cctpOverride === "object"
      ? Object.fromEntries(Object.entries(cctpOverride as Record<string, unknown>).filter(([k, v]) => ["mode", "src", "dst", "amount", "recipient"].includes(k) && typeof v === "string")) as CctpFields
      : {};
    const rawOwner = typeof (body as { owner?: unknown }).owner === "string" ? (body as { owner: string }).owner : "";
    const owner = isAddress(rawOwner) ? getAddress(rawOwner) : undefined;
    const history = Array.isArray(body.history)
      ? (body.history as { role?: unknown; content?: unknown }[])
          .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
          .slice(-6)
          .map((m) => ({ role: m.role as "user" | "assistant", content: (m.content as string).slice(-4000) }))
      : [];
    // Natural-language automation rules: extract a policy first, then let the user explicitly arm it.
    // Follow-up fragments ("1", "0xabc…", "threshold 2") only make sense inside the active automation
    // conversation — when the agent recently asked for rule details, merge the trailing user messages
    // into one extraction input so the follow-up stays inside the AUTOMATION flow.
    const automationContextOpen = history.some((h) => h.role === "assistant" && /autonomous rule|automation rule|Automation Policy/i.test(h.content))
      || history.some((h) => h.role === "user" && looksLikeAutomation(h.content));
    const automationInput = automationContextOpen && !looksLikeAutomation(message) && message.trim().length < 120
      ? [...history.filter((h) => h.role === "user").slice(-2).map((h) => h.content), message].join("\n")
      : message;
    const hintedPreset = (body as { automationPreset?: unknown }).automationPreset;
    const presetKind = judgePresetKind(automationInput)
      ?? (hintedPreset === "sweep" || hintedPreset === "split" ? hintedPreset : null);
    if (CCTP_ENABLED && owner && (presetKind || looksLikeAutomation(automationInput))) {
      try {
        const routerTag = { provider: presetKind ? "heuristic" as const : "gemini" as const, model: presetKind ? "judge-preset" : process.env.GEMINI_MODEL || "gemini-2.5-flash" };
        const nw = await getUserNativeWallet(owner);
        if (!nw) {
          res.json({ intent: "CONVERSATION", reply: "Set up your SnowMoon Wallet first, then I can arm this autonomous rule. Nothing was created.", router: routerTag });
          return;
        }
        let plan: AutomationPlan | null = presetKind ? judgePresetPlan(presetKind, nw.address) : null;
        if (!plan) {
          const ext = await extractAutomationRule(automationInput).catch(() => null);
          if (!ext) {
            // Extraction unavailable (model error/missing key): an automation-phrased message must never
            // fall through into the immediate bridge/transfer flow and start asking for a bridge amount.
            indexer.push("info", `Chat route · AUTOMATION_RULE extraction unavailable — asking instead of bridging`);
            res.json({ intent: "CONVERSATION", reply: "This reads like a persistent automation rule, but I couldn't extract its policy just now. Restate it in one line — the trigger, the amount or percentage split, and the recipient. Nothing is created or moved yet.", router: routerTag });
            return;
          }
          if (ext?.isAutomation) {
            const normalized = normalizeAutomationExtraction(ext);
            const compiled = automationPlanFromExtraction(normalized, nw.address);
            if (!compiled.plan) {
              const missing = compiled.missing;
              indexer.push("info", `Chat route · AUTOMATION_RULE incomplete (${missing.join(", ")})`);
              const natural = await naturalClarification(automationInput, missing, "a persistent automation rule that fires when the trigger hits");
              const ask = missing.includes("recipientInput") ? "the recipient (a 0x address or ENS name)"
                : missing.includes("thresholdAmount") ? "the trigger amount in USDC"
                : "how much USDC to move each time it fires";
              res.json({ intent: "CONVERSATION", reply: natural ?? `I can prepare that as a persistent autonomous rule, I just need **${ask}**. Tell me in one line, nothing is created yet.`, router: routerTag });
              return;
            }
            plan = compiled.plan;
          }
        }
        if (plan) {
          indexer.push("info", `Chat route · AUTOMATION_RULE confirmation prepared${presetKind ? ` (${presetKind} preset)` : ""}`);
          res.json({
            intent: "AUTOMATION_CONFIRM",
            automation: plan,
            reply: "Review the autonomous rule policy below. **Nothing is armed and no USDC moves until you confirm.**",
            router: routerTag,
          });
          return;
        }
      } catch { /* extraction failure falls through to normal routing */ }
    }
    const financialish = looksCrossChain(message) || /\b(usdc|eth|ether|react|lreact|balance|balances|gas|wallet|chains?|how much|how many)\b/i.test(message);
    if (CCTP_ENABLED && (Object.keys(overrides).length || financialish)) {
      // Build the live wallet context first so Gemini reasons with real balances, not regex guesses.
      let wc: WalletContext | null = null;
      if (owner) {
        try {
          const wallet = await getUserNativeWallet(owner);
          const addr = wallet?.address ?? owner;
          const rows = await Promise.all(CCTP_CHAIN_IDS.map((id) => chainBalance(id, addr)));
          const lreact = wallet?.address ? await nativeGasBalance("reactive-lasna", wallet.address).catch(() => "0") : "0";
          wc = {
            wallet: wallet?.address ?? null, network: "testnet",
            balances: Object.fromEntries(rows.map((row) => [row.chain, { usdc: row.usdc, eth: row.gas }])),
            lreact,
          } as WalletContext & { lreact?: string };
        } catch { wc = null; }
      }
      const fin = wc ? await geminiFinancialIntent(message, wc) : null;
      if (fin?.kind === "query" && !Object.keys(overrides).length) {
        const fallback = wc ? `Your SnowMoon Wallet holds ${wc.balances["base-sepolia"]?.usdc ?? "?"} USDC on Base Sepolia and ${wc.balances["unichain-sepolia"]?.usdc ?? "?"} USDC on Unichain Sepolia.` : "Connect your wallet first so I can read your live balances.";
        indexer.push("info", `Chat route · CONVERSATION via gemini (live wallet context)`);
        res.json({ intent: "CONVERSATION", reply: fin.reply?.trim() || fallback, router: { provider: "gemini", model: process.env.NEAR_AI_FAST_MODEL || "google/gemini-2.5-flash" } });
        return;
      }
      if (!Object.keys(overrides).length && fin?.kind === "unrelated" && !looksCrossChain(message)) {
        // Not financial at all — fall through to the audit pipeline below.
      } else {
      const parsed = await parseCctpIntent(message, overrides, wc, fin);
      const pf = await runPreflight(parsed.fields, parsed.ambiguous, owner ? { owner } : {});
      if (parsed.amountNote) pf.amountNote = parsed.amountNote;
      const fails = pf.checks.filter((c) => c.status === "fail");
      const replyAsset = pf.spec?.asset === "ETH" ? "ETH" : pf.spec?.asset === "LREACT" ? "lREACT" : "USDC";
      const reply = pf.ok && pf.spec
        ? pf.spec.mode === "DIRECT_TRANSFER"
          ? `Pre-flight passed. I'll send **${pf.spec.amount} ${replyAsset}** on **${pf.fields.src}** directly to \`${pf.spec.recipient}\`. Reactive watches the escrow task; the 0.01 USDC watchdog fee is auto-settled after delivery is verified.`
          : `Pre-flight passed. I'll bridge **${pf.spec.amount} USDC** from **${pf.fields.src}** to **${pf.fields.dst}** with Circle CCTP V2, then send exactly ${pf.spec.amount} USDC to \`${pf.spec.recipient}\`. Reactive watches the escrow task and the 0.01 USDC watchdog fee auto-settles after delivery is verified.${parsed.amountNote ? ` *${parsed.amountNote}*` : ""}`
        : parsed.amountError
          ? `${parsed.amountError} Nothing has been locked or sent.`
          : pf.missing.length || pf.ambiguous.length
          ? "Action required: I need a few details before anything moves. Nothing has been locked or sent."
          : `Pre-flight blocked: ${fails.map((c) => c.label).join(", ")}. Nothing has been locked or sent.`;
      indexer.push("info", `Chat route · ${parsed.mode} via ${parsed.router} · pre-flight ${pf.ok ? "passed" : "blocked"} (${pf.checks.filter((c) => c.status === "pass").length}/${pf.checks.length} checks)`);
      res.json({ intent: parsed.mode, reply, transfer: { ...pf, specText: pf.spec ? encodeCctpSpec(pf.spec) : null }, router: { provider: parsed.router.startsWith("gemini") ? "gemini" : "heuristic", model: parsed.router } });
      return;
      }
    }
    const result = await router.routeChat({
      message,
      capability: typeof body.capability === "string" ? body.capability : undefined,
      target: typeof (body as { target?: unknown }).target === "string" ? (body as { target: string }).target : undefined,
      chain: typeof (body as { chain?: unknown }).chain === "string" ? (body as { chain: string }).chain : undefined,
      budget: typeof (body as { budget?: unknown }).budget === "string" ? (body as { budget: string }).budget : undefined,
      history,
    });
    // Belt-and-suspenders: no path may surface a lock card with missing fields.
    if (result.intent === "ACTIONABLE_TASK" && result.task) {
      const gate = intakeGate({ message, capability: result.task.capability, chain: typeof (body as { chain?: unknown }).chain === "string" ? (body as { chain: string }).chain : undefined, budget: typeof (body as { budget?: unknown }).budget === "string" ? (body as { budget: string }).budget : undefined, target: typeof (body as { target?: unknown }).target === "string" ? (body as { target: string }).target : undefined }, result.task.capability);
      if (gate.missing.length) {
        Object.assign(result, { intent: "INCOMPLETE", missing: gate.missing, fields: gate.fields });
      }
    }
    if (result.intent === "ACTIONABLE_TASK" || result.intent === "INCOMPLETE") {
      const bundledTarget = typeof (body as { target?: unknown }).target === "string" ? (body as { target: string }).target : "";
      const bundledRepos = githubRepoUrlsIn(bundledTarget);
      const repoUrls = bundledRepos.length ? bundledRepos : githubRepoUrlsIn(`${message}\n${result.fields?.target ?? ""}`);
      if (repoUrls.length) {
        const unreachable = (await Promise.all(repoUrls.map((url) => githubReachable(url)))).find((result) => !result.ok);
        if (unreachable && !unreachable.ok) {
          const target = (result.fields?.target ?? bundledTarget)
            .replace(/(?:https?:\/\/)?github\.com\/[\w.-]+\/[\w.-]+(?:\/[^\s]*)?/gi, "")
            .trim();
          result.intent = "INCOMPLETE";
          result.missing = [...new Set([...(result.missing ?? []), "target"])];
          const { target: _dropped, ...otherFields } = result.fields ?? {};
          result.fields = { ...otherFields, ...(target ? { target } : {}) };
          result.invalidReason = unreachable.reason;
          result.reply = "I can't start this audit yet: the repository isn't reachable, so no escrow will be locked and no funds move. Make the repo public, or attach the code with the + button, then continue.";
          delete result.task;
        }
      }
    }
    indexer.push("info", `Chat route · ${result.intent} via ${result.router.provider} ${result.router.model}`);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: errMsg(e) });
  }
};
app.post("/chat", chatHandler);
app.get("/circle/wallet", async (_req, res) => {
  if (!CCTP_ENABLED) { res.json({ enabled: false }); return; }
  res.json({
    enabled: true, checkedAt: new Date().toISOString(),
    configured: walletCryptoConfigured(), native: true,
    missing: walletCryptoConfigured() ? [] : ["WALLET_ENCRYPTION_KEY"],
    chains: CCTP_CHAIN_IDS.map((id) => ({ id, label: id === "base-sepolia" ? "Base Sepolia" : "Unichain Sepolia" })),
  });
});
async function userWalletResponse(owner: Address) {
  const wallet = await getUserNativeWallet(owner);
  const address = wallet?.address ?? owner;
  const rows = await Promise.all(CCTP_CHAIN_IDS.map((id) => chainBalance(id, address)));
  const lreact = await nativeGasBalance("reactive-lasna", address).catch(() => "0");
  return {
    wallet: wallet ? { address: wallet.address } : null,
    balances: Object.fromEntries(rows.map((row) => [row.chain, { usdc: row.usdc, eth: row.gas, error: row.error }])),
    lreact,
  };
}
const SESSION_TTL_MS = 30 * 24 * 3600_000;
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
async function issueSession(owner: Address): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString("hex");
  const exp = Date.now() + SESSION_TTL_MS;
  await kvSet(`session:${sha256Hex(token)}`, JSON.stringify({ owner: owner.toLowerCase(), exp }));
  return { token, expiresAt: new Date(exp).toISOString() };
}
/** Owner of a valid sign-in session from `Authorization: Bearer <token>`, or null. */
async function sessionOwner(req: express.Request): Promise<Address | null> {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ""));
  if (!match) return null;
  const raw = await kvGet(`session:${sha256Hex(match[1]!)}`).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { owner?: string; exp?: number };
    if (!parsed.owner || !isAddress(parsed.owner) || !parsed.exp || parsed.exp < Date.now()) return null;
    return getAddress(parsed.owner);
  } catch { return null; }
}
/** True when the signed-in owner's Circle Agent Wallet is the on-chain client of the task. */
async function sessionOwnsTask(req: express.Request, client: Address): Promise<boolean> {
  if (!CCTP_ENABLED) return false;
  const owner = await sessionOwner(req);
  if (!owner) return false;
  const wallet = await getUserNativeWallet(owner).catch(() => null);
  return !!wallet && wallet.address.toLowerCase() === client.toLowerCase();
}
function freshSignedMessage(message: string, pattern: RegExp, owner: Address): boolean {
  const match = pattern.exec(message);
  const timestamp = match?.[2] ?? "";
  const parsedAt = Date.parse(timestamp);
  return !!match && match[1]!.toLowerCase() === owner.toLowerCase() && Number.isFinite(parsedAt)
    && new Date(parsedAt).toISOString() === timestamp && Math.abs(Date.now() - parsedAt) <= 10 * 60_000;
}
app.post("/circle/session", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "Circle sessions are testnet-only" }); return; }
  const body = (req.body ?? {}) as { owner?: unknown; message?: unknown; signature?: unknown };
  if (typeof body.owner !== "string" || !isAddress(body.owner) || typeof body.message !== "string" || typeof body.signature !== "string") {
    res.status(400).json({ error: "owner, message and signature are required" }); return;
  }
  const owner = getAddress(body.owner);
  if (!freshSignedMessage(body.message, /^SnowMoon Omni Sign-In\nOwner: (0x[0-9a-fA-F]{40})\nTimestamp: (.+)$/, owner)) {
    res.status(400).json({ error: "message must contain this owner and a current ISO timestamp" }); return;
  }
  const valid = await verifyMessage({ address: owner, message: body.message, signature: body.signature as Hex }).catch(() => false);
  if (!valid) { res.status(401).json({ error: "signature does not match owner" }); return; }
  if (!await kvSetIfAbsent(`session:nonce:${sha256Hex(body.message)}`, "1")) { res.status(409).json({ error: "sign-in message already used" }); return; }
  res.json({ ...(await issueSession(owner)), wallet: (await getUserNativeWallet(owner).catch(() => null))?.address ?? null });
});
app.get("/circle/user-wallet", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "Circle user wallets are testnet-only" }); return; }
  const rawOwner = String(req.query.owner ?? "");
  if (!isAddress(rawOwner)) { res.status(400).json({ error: "valid owner address required" }); return; }
  try { res.json(await userWalletResponse(getAddress(rawOwner))); }
  catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 200) }); }
});
app.post("/circle/user-wallet", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "Circle user wallets are testnet-only" }); return; }
  const body = (req.body ?? {}) as { owner?: unknown; message?: unknown; signature?: unknown };
  if (typeof body.owner !== "string" || !isAddress(body.owner) || typeof body.message !== "string" || typeof body.signature !== "string") {
    res.status(400).json({ error: "owner, message and signature are required" }); return;
  }
  const owner = getAddress(body.owner);
  const match = /^SnowMoon Omni: setup Circle Agent Wallet\nOwner: (0x[0-9a-fA-F]{40})\nTimestamp: (.+)$/.exec(body.message)
    ?? /^SnowMoon Omni: setup SnowMoon Wallet\nOwner: (0x[0-9a-fA-F]{40})\nTimestamp: (.+)$/.exec(body.message);
  const timestamp = match?.[2] ?? "";
  const parsedAt = Date.parse(timestamp);
  if (!match || match[1]!.toLowerCase() !== owner.toLowerCase() || !Number.isFinite(parsedAt)
    || new Date(parsedAt).toISOString() !== timestamp || Math.abs(Date.now() - parsedAt) > 10 * 60_000) {
    res.status(400).json({ error: "message must contain this owner and a current ISO timestamp" }); return;
  }
  const valid = await verifyMessage({ address: owner, message: body.message, signature: body.signature as Hex }).catch(() => false);
  if (!valid) { res.status(401).json({ error: "signature does not match owner" }); return; }
  try {
    const result = await ensureUserNativeWallet(owner);
    const response = await userWalletResponse(owner);
    const steps = result.created
      ? ["Generated your SnowMoon Native Wallet — one unified EOA across Base Sepolia, Unichain Sepolia and Reactive Lasna.", "Encrypted the key in the server vault (AES-256-GCM). It never leaves the agent."]
      : ["Found your existing SnowMoon Native Wallet."];
    res.json({ ...response, steps, session: await issueSession(owner) });
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 240) }); }
});
/** Owners with a lock currently being executed; a second lock from the same owner waits for the first to finish. */
const lockingOwners = new Set<string>();
const IDENTICAL_TRANSFER_WINDOW_MS = 10 * 60_000;
const circleExecParamsHash = (params: unknown) => createHash("sha256").update(JSON.stringify(params)).digest("hex");
export interface CircleLockParams {
  primary?: unknown; backup?: unknown; amount?: unknown;
  heartbeat?: unknown; execution?: unknown; review?: unknown; target?: unknown;
}
export type CircleLockResult =
  | { ok: true; taskId: string; txs: { approve: string; create: string }; duplicate?: boolean }
  | { ok: false; status: number; body: Record<string, unknown> };
/** Locks `amount` of Base Sepolia USDC in escrow and creates the task from the owner's Circle wallet.
    Idempotent per `lockId` and per transfer spec; one lock per owner at a time. Shared by /circle/exec and /mcp. */
export async function circleLockTask(owner: Address, wallet: NativeWallet, params: CircleLockParams, lockId: string, opts?: { automation?: boolean }): Promise<CircleLockResult> {
  const primary = typeof params.primary === "string" && isAddress(params.primary) ? getAddress(params.primary) : null;
  const backup = typeof params.backup === "string" && isAddress(params.backup) ? getAddress(params.backup) : zeroAddress;
  const amount = typeof params.amount === "string" && /^\d+$/.test(params.amount) ? BigInt(params.amount) : 0n;
  const heartbeat = typeof params.heartbeat === "string" && /^\d+$/.test(params.heartbeat) ? params.heartbeat : "";
  const execution = typeof params.execution === "string" && /^\d+$/.test(params.execution) ? params.execution : "";
  const review = typeof params.review === "string" && /^\d+$/.test(params.review) ? params.review : "";
  const target = typeof params.target === "string" ? params.target : "";
  if (!primary || !amount || !heartbeat || !execution || !review || !target || target.length > 200_000) {
    return { ok: false, status: 400, body: { error: "lock params are invalid" } };
  }
  const ownerKey = owner.toLowerCase();
  const lockKey = `circle:lock:${ownerKey}:${lockId}`;
  const previous = await kvGet(lockKey);
  if (previous) {
    const done = JSON.parse(previous) as { taskId?: string; txs?: Record<string, string>; failed?: number };
    if (done.taskId) return { ok: true, taskId: done.taskId, txs: done.txs as { approve: string; create: string }, duplicate: true };
    if (done.failed === undefined) {
      return { ok: false, status: 409, body: { error: "This confirmation is already being processed. Nothing extra will be sent.", code: "LOCK_IN_PROGRESS" } };
    }
  }
  if (lockingOwners.has(ownerKey)) {
    return { ok: false, status: 409, body: { error: "Another task from your Circle wallet is being locked right now. Nothing extra was sent.", code: "LOCK_IN_PROGRESS" } };
  }
  lockingOwners.add(ownerKey);
  try {
    // Testnet auto-revive safety net: if the Primary is still quarantined, revive it on-chain first
    // so locking proceeds seamlessly (no-op on mainnet or when the key is not configured).
    await autoRevivePrimaryIfNeeded("pre-lock safety check before creating a new task").catch(() => false);
    const quarantine = await Promise.all([primary, backup].filter((a) => a !== zeroAddress).map((a) =>
      chain.publicClient.readContract({ address: chain.escrow, abi: escrowAbi, functionName: "quarantined", args: [a] })));
    if (quarantine.some(Boolean)) {
      return { ok: false, status: 409, body: { error: "A worker agent is paused after missed heartbeats, so new tasks can't be locked right now. Nothing was sent.", code: "AGENT_QUARANTINED" } };
    }
    const lastFailed = previous ? (JSON.parse(previous) as { failed?: number }).failed : undefined;
    const attempt = lastFailed === undefined ? 0 : lastFailed + 1;
    const isTransfer = !!parseCctpSpec(target);
    const specKey = `circle:lockspec:${ownerKey}:${sha256Hex(target)}`;
    if (isTransfer) {
      const prior = await kvGet(specKey);
      if (prior) {
        const { taskId: priorId, at } = JSON.parse(prior) as { taskId: string; at: number };
        const priorCp = await loadCheckpoint(priorId).catch(() => null);
        const delivered = priorCp?.stage === "DELIVERY_VERIFIED";
        // A prior task only blocks a retry while it is genuinely alive on-chain: dead, refunded,
        // expired or settled tasks must never permanently lock a transfer spec.
        let aliveOnchain = false;
        if (!delivered) {
          const priorTask = await chain.getTask(BigInt(priorId)).catch(() => null);
          aliveOnchain = !!priorTask && priorTask.client !== zeroAddress
            && priorTask.status <= TaskStatus.REASSIGNED
            && Number(priorTask.executionDeadline) * 1000 > Date.now();
        }
        const active = aliveOnchain && !delivered;
        if (active || (!opts?.automation && delivered && Date.now() - at < IDENTICAL_TRANSFER_WINDOW_MS)) {
          return { ok: false, status: 409, body: {
            error: active
              ? `The same transfer is already running as task #${priorId}. It was not sent again.`
              : `The same transfer was already completed as task #${priorId} a few minutes ago, so it was not sent again. Change the amount or recipient, or wait 10 minutes to repeat it on purpose.`,
            code: "DUPLICATE_TRANSFER", taskId: priorId,
          } };
        }
      }
    }
    const claimed = previous === null
      ? await kvSetIfAbsent(lockKey, JSON.stringify({ pending: true, at: Date.now() }))
      : (await kvSet(lockKey, JSON.stringify({ pending: true, attempt, at: Date.now() })), true);
    if (!claimed) {
      return { ok: false, status: 409, body: { error: "This confirmation is already being processed. Nothing extra will be sent.", code: "LOCK_IN_PROGRESS" } };
    }
    try {
      if (await chain.usdcBalance(wallet.address) < amount) {
        await kvSet(lockKey, JSON.stringify({ failed: attempt - 1 }));
        return { ok: false, status: 409, body: { error: "SnowMoon wallet has insufficient Base Sepolia USDC" } };
      }
      const signer = await nativeSigningAccount(owner);
      if (!signer || signer.address.toLowerCase() !== wallet.address.toLowerCase()) throw new Error("SnowMoon wallet vault lookup failed for this owner");
      const approve = await nativeContractCall("base-sepolia", signer, {
        address: USDC_ADDRESS, abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "value", type: "uint256" }], outputs: [{ type: "bool" }] }] as const,
        functionName: "approve", args: [chain.escrow, amount],
      });
      if (!(await verifyOnRpc("base-sepolia", approve.txHash)).ok) throw new Error(`USDC approval ${approve.txHash} failed RPC verification`);
      const create = await nativeContractCall("base-sepolia", signer, {
        address: chain.escrow, abi: escrowAbi, functionName: "createTask",
        args: [primary, backup, amount, BigInt(heartbeat), BigInt(execution), BigInt(review), target],
      });
      if (!(await verifyOnRpc("base-sepolia", create.txHash)).ok) throw new Error(`task creation ${create.txHash} failed RPC verification`);
      const receipt = await rpcClient("base-sepolia").getTransactionReceipt({ hash: create.txHash });
      const created = parseEventLogs({ abi: escrowAbi, eventName: "TaskCreated", logs: receipt.logs })[0];
      if (!created) throw new Error(`TaskCreated event missing from verified transaction ${create.txHash}`);
      const taskId = created.args.taskId.toString();
      const txs = { approve: approve.txHash, create: create.txHash };
      await kvSet(lockKey, JSON.stringify({ taskId, txs, at: Date.now() }));
      if (isTransfer) await kvSet(specKey, JSON.stringify({ taskId, at: Date.now() }));
      // Start execution immediately in this process instead of waiting for the indexer to
      // observe TaskCreated — after a fresh deploy the indexer may still be backfilling.
      void consider(BigInt(taskId)).catch((e) => log("system", `immediate exec spawn for #${taskId} failed: ${errMsg(e)}`));
      return { ok: true, taskId, txs };
    } catch (e) {
      // Native signing has no idempotency-key layer: exactly-once comes from the persisted lockKey/specKey
      // records and on-chain verification, so a failure here simply keeps the lock retryable.
      await kvSet(lockKey, JSON.stringify({ failed: attempt })).catch(() => {});
      throw e;
    }
  } finally { lockingOwners.delete(ownerKey); }
}
app.post("/circle/exec", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "Circle execution is testnet-only" }); return; }
  const body = (req.body ?? {}) as { owner?: unknown; message?: unknown; signature?: unknown; action?: unknown; params?: unknown; requestId?: unknown; lockId?: unknown };
  if (typeof body.owner !== "string" || !isAddress(body.owner)
    || !["lock", "accept", "reject"].includes(String(body.action))
    || !body.params || typeof body.params !== "object" || Array.isArray(body.params)) {
    res.status(400).json({ error: "owner, action and object params are required" }); return;
  }
  const owner = getAddress(body.owner);
  const action = body.action as "lock" | "accept" | "reject";
  const params = body.params as Record<string, unknown>;
  const paramsHash = circleExecParamsHash(params);
  let requestHash: string;
  const signedIn = await sessionOwner(req);
  if (signedIn) {
    if (signedIn.toLowerCase() !== owner.toLowerCase()) { res.status(403).json({ error: "session belongs to a different wallet" }); return; }
    if (typeof body.requestId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(body.requestId)) { res.status(400).json({ error: "requestId is required" }); return; }
    requestHash = sha256Hex(`${owner.toLowerCase()}|${action}|${paramsHash}|${body.requestId}`);
  } else {
    if (typeof body.message !== "string" || typeof body.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(body.signature)) {
      res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return;
    }
    const match = /^SnowMoon Omni Circle Execution\nOwner: (0x[0-9a-fA-F]{40})\nAction: (lock|accept|reject)\nParams-SHA256: ([0-9a-f]{64})\nTimestamp: (.+)$/.exec(body.message);
    const timestamp = match?.[4] ?? "";
    const parsedAt = Date.parse(timestamp);
    if (!match || match[1]!.toLowerCase() !== owner.toLowerCase() || match[2] !== action || match[3] !== paramsHash
      || !Number.isFinite(parsedAt) || new Date(parsedAt).toISOString() !== timestamp || Math.abs(Date.now() - parsedAt) > 10 * 60_000) {
      res.status(400).json({ error: "signed message does not match owner, action, params or a current ISO timestamp" }); return;
    }
    const valid = await verifyMessage({ address: owner, message: body.message, signature: body.signature as Hex }).catch(() => false);
    if (!valid) { res.status(401).json({ error: "signature does not match owner" }); return; }
    requestHash = sha256Hex(body.message);
  }
  const nonceKey = `circle:exec:nonce:${owner.toLowerCase()}:${requestHash}`;
  try {
    if (!await kvSetIfAbsent(nonceKey, new Date().toISOString())) {
      res.status(409).json({ error: "this request has already been used" }); return;
    }
    const wallet = await getUserNativeWallet(owner);
    if (!wallet) { res.status(409).json({ error: "create the owner's SnowMoon Wallet first" }); return; }
    if (action === "lock") {
      const lockId = typeof body.lockId === "string" && /^[A-Za-z0-9:-]{4,80}$/.test(body.lockId) ? body.lockId : null;
      if (!lockId) { res.status(400).json({ error: "lockId is required" }); return; }
      const result = await circleLockTask(owner, wallet, params, lockId);
      if (!result.ok) { res.status(result.status).json(result.body); return; }
      res.json({ action, taskId: result.taskId, txs: result.txs, ...(result.duplicate ? { duplicate: true } : {}) });
      return;
    }
    const taskId = typeof params.taskId === "string" && /^\d+$/.test(params.taskId) ? BigInt(params.taskId) : 0n;
    if (!taskId) { res.status(400).json({ error: "taskId is required" }); return; }
    const task = await chain.getTask(taskId).catch(() => null);
    if (!task) { res.status(404).json({ error: "unknown task" }); return; }
    if (task.client.toLowerCase() !== wallet.address.toLowerCase()) { res.status(403).json({ error: "task is not owned by this SnowMoon wallet" }); return; }
    if (action === "accept") {
      if (Number(task.status) !== TaskStatus.SUBMITTED) { res.status(409).json({ error: "task is not awaiting review" }); return; }
      const signer = await nativeSigningAccount(owner);
      if (!signer) throw new Error("SnowMoon wallet vault lookup failed for this owner");
      const result = await nativeContractCall("base-sepolia", signer, {
        address: chain.escrow,
        abi: [{ type: "function", name: "approveWork", stateMutability: "nonpayable", inputs: [{ name: "taskId", type: "uint256" }], outputs: [] }] as const,
        functionName: "approveWork", args: [taskId],
      });
      const verified = await verifyOnRpc("base-sepolia", result.txHash);
      if (!verified.ok) throw new Error(`approval ${result.txHash} failed RPC verification`);
      res.json({ action, taskId: taskId.toString(), tx: result.txHash });
      return;
    }
    if (Number(task.status) !== TaskStatus.SUBMITTED) { res.status(409).json({ error: "task is not awaiting review" }); return; }
    const reason = typeof params.reason === "string" ? params.reason.trim().slice(0, 500) : "";
    if (!reason) { res.status(400).json({ error: "a rejection reason is required" }); return; }
    if (await kvGet(`dispute:${taskId}`)) { res.status(409).json({ error: "task already has a recorded dispute" }); return; }
    const dispute = { taskId: taskId.toString(), client: task.client, owner, reason, signature: typeof body.signature === "string" ? body.signature : "session", at: new Date().toISOString() };
    const disputeJson = JSON.stringify(dispute, null, 2);
    await kvSet(`dispute:${taskId}`, disputeJson);
    await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
    await writeFile(disputePath(taskId.toString()), disputeJson, "utf8").catch(() => {});
    indexer.push("warn", `Audit #${taskId} rejected by the client: signed owner request recorded`);
    res.json({ action, ...dispute, refund: await issueRefund(taskId.toString(), task) });
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 240) }); }
});
app.post("/cctp/preflight", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "cross-chain tasks are testnet-only" }); return; }
  const b = (req.body ?? {}) as Record<string, unknown>;
  const fields: CctpFields = {};
  if (b.mode === "DIRECT_TRANSFER" || b.mode === "CROSS_CHAIN_BRIDGE") fields.mode = b.mode;
  for (const k of ["src", "dst", "amount", "recipient"] as const) if (typeof b[k] === "string" && (b[k] as string).trim()) fields[k] = (b[k] as string).trim();
  try {
    const owner = typeof b.owner === "string" && isAddress(b.owner) ? getAddress(b.owner) : undefined;
    const pf = await runPreflight(fields, [], owner ? { owner } : {});
    res.json({ ...pf, specText: pf.spec ? encodeCctpSpec(pf.spec) : null });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});
app.get("/tasks/:taskId/cctp", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const cp = await loadCheckpoint(id);
  if (!cp) { res.json({ checkpoint: null }); return; }
  const loop = indexer.proof(BigInt(id)).loops.find((l) => l.kind === "failover");
  const { attestation, ...rest } = cp;
  res.json({
    checkpoint: {
      ...rest,
      failover: cp.failover ?? (loop?.callbackTx ? { reactiveTx: loop.reactiveTx, callbackTx: loop.callbackTx } : undefined),
      attestation: attestation ? { nonce: attestation.nonce, signers: attestation.signers, threshold: attestation.threshold, at: attestation.at, by: attestation.by } : undefined,
    },
  });
});
/** Chat Stop button: halts the Primary Agent for real. Its heartbeats stop, so Reactive detects the miss on-chain and fails the task over. */
app.post("/tasks/:taskId/stop", async (req, res) => {
  const id = String(req.params.taskId);
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "bad task id" }); return; }
  const job = jobs.get(jobKey("primary", BigInt(id))) ?? [...jobs.values()].find((j) => j.taskId.toString() === id);
  if (!job || job.role !== "primary" || !["auditing", "awaiting_source", "submitting"].includes(job.phase)) {
    res.status(409).json({ error: job ? (job.role === "backup" ? "The Backup Agent already holds this task; it finishes from the checkpoint." : `Task is ${job.phase}, nothing to stop.`) : "The agent is not running this task." });
    return;
  }
  const cp = await loadCheckpoint(id).catch(() => null);
  if (cp?.delivery?.verified || job.phase === "submitting") { res.status(409).json({ error: "Too late to stop: delivery is verified and the proof report is being submitted." }); return; }
  stoppedByUser.add(id);
  indexer.push("alert", `#${id} [Stop] Execution halted by user — Primary Agent heartbeats suspended`);
  killPrimary();
  indexer.push("reactive", `#${id} Reactive watchdog on ${NETWORK_PROFILE.name === "base" ? "Reactive 1597" : "Lasna 5318007"} is now counting the heartbeat timeout; a miss records a strike and fails over to the Backup Agent`);
  res.json(statusBody());
});
// ───────────────────────── Automations (Set It & Forget It rules) ─────────────────────────
app.get("/api/tasks", async (req, res) => {
  // Recent escrow tasks owned by the signed-in user's SnowMoon wallet — covers tasks created
  // externally via /mcp (ChatGPT/Gemini/Claude/Cursor) as well as in-app transfers and rule runs.
  if (!CCTP_ENABLED) { res.status(404).json({ error: "tasks are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  try {
    const wallet = await getUserNativeWallet(owner);
    if (!wallet) { res.json({ tasks: [] }); return; }
    const count = await chain.taskCount();
    const out: Record<string, unknown>[] = [];
    const from = count > 40n ? count - 39n : 1n;
    for (let id = count; id >= from && out.length < 15; id--) {
      const task = await chain.getTask(id).catch(() => null);
      if (!task || task.client.toLowerCase() !== wallet.address.toLowerCase()) continue;
      const spec = parseCctpSpec(task.targetCodeOrSpec);
      const cp = await loadCheckpoint(id.toString()).catch(() => null);
      out.push({
        taskId: id.toString(),
        status: Number(task.status),
        stage: cp?.stage ?? null,
        mode: spec?.mode ?? null,
        amount: spec?.amount ?? null,
        recipient: spec?.recipient ?? null,
        src: spec?.src ?? null,
        dst: spec?.dst ?? null,
        splitLegs: spec?.splitLegs?.length ?? 0,
        deliveryTx: cp?.delivery?.tx ?? null,
        burnTx: cp?.burn?.tx ?? null,
        settleTx: cp?.settle?.tx ?? null,
        failover: Boolean(cp?.failover?.callbackTx),
        settled: Boolean(cp?.settle?.verified),
      });
    }
    res.json({ tasks: out });
  } catch (e) { res.status(500).json({ error: errMsg(e).slice(0, 160) }); }
});

app.get("/automations", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  try {
    const rules = await ruleEngine.listRules(owner);
    const wallet = await getUserNativeWallet(owner);
    const balanceOf = async (r: AutomationRule): Promise<bigint> =>
      wallet ? await usdcBalanceForChain(r.sourceChain, wallet.address).catch(() => 0n) : 0n;
    const runRows = await dbQuery<{ rule_id: string; task_id: string | null; status: string; error: string | null; exec_amount: string; trigger_amount: string; trigger_tx_hash: string | null; created_at: string }>(
      `select r.rule_id, r.task_id, r.status, r.error, r.exec_amount, r.trigger_amount, r.trigger_tx_hash, r.created_at
       from automation_runs r join automation_rules ar on ar.id = r.rule_id
       where ar.owner_address = $1 order by r.created_at desc limit 25`, [owner.toLowerCase()],
    ).catch(() => []);
    const delivs = wallet ? await dbQuery<{ rule_id: string | null; task_id: string | null; channel: string; status: string }>(
      `select rule_id, task_id, channel, status from notification_deliveries where owner_wallet = $1 order by created_at desc limit 150`, [wallet.address.toLowerCase()],
    ).catch(() => []) : [];
    const runs = runRows.map((run) => ({
      ruleId: run.rule_id, taskId: run.task_id, status: run.status, error: run.error ?? undefined, execAmount: run.exec_amount, triggerAmount: run.trigger_amount, triggerTxHash: run.trigger_tx_hash, at: run.created_at,
      telegramNotified: delivs.some((d) => d.rule_id === run.rule_id && d.channel === "telegram" && d.status === "sent" && String(d.task_id ?? "") === String(run.task_id ?? "")),
      emailNotified: delivs.some((d) => d.rule_id === run.rule_id && d.channel === "email" && d.status === "sent" && String(d.task_id ?? "") === String(run.task_id ?? "")),
    }));
    res.json({ rules: await Promise.all(rules.map(async (r) => ruleWithLiveState(r, await balanceOf(r)))), runs, minThreshold: MIN_THRESHOLD_USDC });
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 200) }); }
});

app.post("/automations", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  try {
    const result = await ruleEngine.createRule(owner, (req.body ?? {}) as Record<string, unknown>);
    if (!result.ok) { res.status(400).json({ error: result.error }); return; }
    res.json({ rule: result.rule });
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 200) }); }
});

app.post("/automations/:id/toggle", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const paused = Boolean((req.body ?? {}).paused);
  const result = await ruleEngine.setRulePaused(String(req.params.id), owner, paused);
  if (!result.ok) { res.status(400).json({ error: result.error }); return; }
  res.json({ ok: true });
});

app.post("/automations/:id/delete", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const result = await ruleEngine.deleteRule(String(req.params.id), owner);
  if (!result.ok) { res.status(400).json({ error: result.error }); return; }
  res.json({ ok: true });
});

app.get("/automations/resolve", async (req, res) => {
  const input = String(req.query.input ?? "");
  if (!input.trim()) { res.status(400).json({ error: "input required" }); return; }
  const resolved = await resolveRecipient(input);
  res.json({ resolved: resolved ? { address: resolved.address, ensName: resolved.ensName ?? null } : null });
});

// ── Alert preferences (read-only outbound notifications) ──
async function alertSamplePayload(ownerWallet: string): Promise<AlertPayload | null> {
  const rows = await dbQuery<{ rule_id: string; task_id: string }>(
    `select rule_id, task_id from automation_runs where task_id is not null order by created_at desc limit 1`, [],
  ).catch(() => []);
  const rules = await ruleEngine.listRules((await ownerForWalletAddr(ownerWallet)) ?? ("" as Address)).catch(() => []);
  const rule = rows.length ? rules.find((r) => r.id === rows[0]!.rule_id) ?? rules[0] : rules[0];
  if (!rule) return null;
  const taskId = rows.length && rows[0]!.rule_id === rule.id ? rows[0]!.task_id : (rule.lastTaskId ?? null);
  if (!taskId) return null;
  return buildAlertPayload(rule, taskId);
}
async function ownerForWalletAddr(wallet: string): Promise<Address | null> {
  const rows = await dbQuery<{ owner_address: string }>(`select owner_address from automation_rules where owner_wallet = $1 limit 1`, [wallet.toLowerCase()]).catch(() => []);
  return (rows[0]?.owner_address as Address) ?? null;
}

app.get("/automations/alerts", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) { res.status(400).json({ error: "create your SnowMoon Wallet first" }); return; }
  const settings = await getSettings(wallet.address).catch(() => null);
  res.json({ settings, telegramConfigured: telegramConfigured(), emailConfigured: emailConfigured() });
});

app.post("/automations/alerts", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) { res.status(400).json({ error: "create your SnowMoon Wallet first" }); return; }
  const body = (req.body ?? {}) as { telegramChatId?: string | null; telegramEnabled?: boolean; emailAddress?: string | null; emailEnabled?: boolean };
  if (body.emailAddress !== undefined && body.emailAddress !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.emailAddress)) {
    res.status(400).json({ error: "invalid email address" }); return;
  }
  if (body.telegramChatId !== undefined && body.telegramChatId !== null && !/^-?\d{5,20}$/.test(body.telegramChatId)) {
    res.status(400).json({ error: "invalid telegram chat id (digits only — use the deep-link or paste your chat id)" }); return;
  }
  const settings = await saveSettings(wallet.address, body).catch(() => null);
  if (!settings) { res.status(502).json({ error: "could not save settings" }); return; }
  res.json({ settings, telegramConfigured: telegramConfigured(), emailConfigured: emailConfigured() });
});

app.post("/automations/alerts/telegram-link-code", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) { res.status(400).json({ error: "create your SnowMoon Wallet first" }); return; }
  if (!telegramConfigured()) { res.status(503).json({ error: "TELEGRAM_BOT_TOKEN is not configured on the backend yet" }); return; }
  res.json(createLinkCode(wallet.address));
});

app.post("/automations/alerts/test-telegram", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) { res.status(400).json({ error: "create your SnowMoon Wallet first" }); return; }
  try {
    const sample = await alertSamplePayload(wallet.address);
    if (!sample) { res.status(400).json({ error: "no executed rule yet — the test alert needs one real receipt payload" }); return; }
    const r = await sendTestTelegram(wallet.address, sample);
    res.status(r.ok ? 200 : 502).json(r);
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 200) }); }
});

app.post("/automations/alerts/test-email", async (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "automations are testnet-only" }); return; }
  const owner = await sessionOwner(req);
  if (!owner) { res.status(401).json({ error: "sign in again to continue", code: "SESSION_REQUIRED" }); return; }
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) { res.status(400).json({ error: "create your SnowMoon Wallet first" }); return; }
  try {
    const sample = await alertSamplePayload(wallet.address);
    if (!sample) { res.status(400).json({ error: "no executed rule yet — the test alert needs one real receipt payload" }); return; }
    const r = await sendTestEmail(wallet.address, sample);
    res.status(r.ok ? 200 : 502).json(r);
  } catch (e) { res.status(502).json({ error: errMsg(e).slice(0, 200) }); }
});

app.post("/demo/crash-after-burn", (req, res) => {
  if (!CCTP_ENABLED) { res.status(404).json({ error: "testnet only" }); return; }
  crashAfterBurn = (req.body ?? {}).enabled !== false;
  indexer.push(crashAfterBurn ? "warn" : "info", crashAfterBurn
    ? "Workforce control armed: Simulate Mid-Bridge Crash (Post-Burn) -> the Primary Agent will halt right after its next verified CCTP burn"
    : "Workforce control disarmed: mid-bridge crash simulation off");
  res.json(statusBody());
});
async function testTelegramFor(owner: Address): Promise<string> {
  const wallet = await getUserNativeWallet(owner);
  if (!wallet) return "Create your SnowMoon Wallet first (connect in the SnowMoon Omni app).";
  const settings = await getSettings(wallet.address).catch(() => null);
  if (!settings?.telegramChatId || !settings.telegramEnabled) {
    const link = createLinkCode(wallet.address).deepLink;
    return `Telegram is not linked for this wallet yet. Open this 1-click link and press Start in Telegram: ${link}`;
  }
  if (!telegramConfigured()) return "The backend TELEGRAM_BOT_TOKEN is not configured — ask the operator to set it.";
  const sample = await alertSamplePayload(wallet.address);
  if (sample) {
    const r = await sendTestTelegram(wallet.address, sample);
    return r.ok
      ? `Test receipt sent to your linked Telegram — a sample RPC-verified receipt for task #${sample.taskId}.`
      : `Telegram send failed: ${r.error ?? "unknown error"}`;
  }
  const r = await deliverTaskAlert(wallet.address, sampleTaskAlert("demo"));
  return r.telegram === "sent"
    ? "Test receipt sent to your linked Telegram (synthetic sample — no executed rule receipts available yet)."
    : `Telegram send failed or skipped (${r.telegram}).`;
}

const mcpDeps = {
  enabled: CCTP_ENABLED,
  rcNet: RNK_NETWORK,
  publicUrl: PUBLIC_URL,
  networkLabel: NETWORK_PROFILE.name === "base" ? "Reactive 1597" : "Lasna 5318007",
  agents: chain.addresses,
  chain: { getTask: (id: bigint) => chain.getTask(id), escrow: chain.escrow },
  push: (level: "info" | "ok" | "warn" | "alert" | "reactive", text: string) => indexer.push(level, text),
  jobs, killPrimary, stoppedByUser,
  sessionOwner, userWalletResponse, circleLockTask,
  proofFor: (id: bigint) => indexer.proof(id),
  rules: {
    create: async (owner: Address, params: Record<string, unknown>) => {
      const r = await ruleEngine.createRule(owner, params);
      return r.ok ? { ok: true as const, rule: r.rule as unknown as Record<string, unknown> } : { ok: false as const, error: r.error };
    },
    list: async (owner: Address) => {
      const rules = await ruleEngine.listRules(owner);
      const wallet = await getUserNativeWallet(owner);
      return Promise.all(rules.map(async (r) => ruleWithLiveState(r, wallet ? await usdcBalanceForChain(r.sourceChain, wallet.address).catch(() => 0n) : 0n)));
    },
    toggle: (id: string, owner: Address, paused: boolean) => ruleEngine.setRulePaused(id, owner, paused),
    remove: (id: string, owner: Address) => ruleEngine.deleteRule(id, owner),
  },
  testTelegram: testTelegramFor,
  notifyNote: async (owner: Address): Promise<string> => {
    const nw = await getUserNativeWallet(owner);
    if (!nw) return "";
    const st = await getSettings(nw.address).catch(() => null);
    if (st?.telegramChatId && st.telegramEnabled) {
      return "\n\n**Notifications:** Telegram receipts are active for this wallet, the RPC-verified receipt arrives the moment the rule executes.";
    }
    if (telegramConfigured()) {
      const { deepLink } = createLinkCode(nw.address);
      return `\n\n**Notifications:** Telegram is not linked yet, [connect in one tap](${deepLink}) and press Start, then receipts arrive automatically.`;
    }
    return "\n\n**Notifications:** Telegram alerts are not configured on this backend yet (TELEGRAM_BOT_TOKEN).";
  },
};
registerMcpKeyRoutes(app, mcpDeps);
app.all("/mcp", mountMcp(mcpDeps));
app.post("/preflight", chatHandler);
function setForceMode(req: express.Request, res: express.Response) {
  const body = (req.body ?? {}) as { enabled?: unknown; taskId?: unknown };
  if (typeof body.enabled === "boolean") forceSpecialist = body.enabled;
  if (body.taskId != null && /^\d+$/.test(String(body.taskId))) forcedTasks.add(String(body.taskId));
  indexer.push("warn", `Operator: Force Specialist ${forceSpecialist || body.taskId != null ? "ARMED" : "disarmed"}${body.taskId != null ? ` for #${body.taskId}` : ""} -> deliverables escalate via Reactive -> FloatPool -> x402 specialist`);
  res.json(statusBody());
}
app.post("/force-specialist", setForceMode);
app.post("/demo/escalate", async (req, res) => {
  const body = (req.body ?? {}) as { taskId?: unknown };
  if (body.taskId == null) {
    forceSpecialist = !forceSpecialist;
    indexer.push("warn", `Operator: Force Specialist ${forceSpecialist ? "ARMED" : "disarmed"}`);
    res.json(statusBody());
    return;
  }
  if (!/^\d+$/.test(String(body.taskId))) { res.status(400).json({ error: "invalid taskId" }); return; }
  const taskId = BigInt(String(body.taskId));
  if (forcedTasks.has(taskId.toString())) { res.json({ ...statusBody(), escalated: true }); return; }
  const task = await chain.getTask(taskId).catch(() => null);
  if (!task || task.status > TaskStatus.REASSIGNED) { res.status(409).json({ error: "task is not active" }); return; }
  const role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  if (await chain.isEscalated(taskId)) { forcedTasks.add(taskId.toString()); res.json({ ...statusBody(), escalated: true }); return; }
  forcedTasks.add(taskId.toString());
  void treasury.escalate(role, taskId, "forced by operator").then((record) => {
    indexer.push(record.state === "executed" ? "ok" : "warn", `Operator escalation #${taskId}: ${record.state}`);
  }).catch((e) => {
    forcedTasks.delete(taskId.toString());
    indexer.push("warn", `Operator escalation #${taskId} failed: ${errMsg(e)}`);
  });
  indexer.push("warn", `Operator triggered escalation for #${taskId} via treasury`);
  res.json({ ...statusBody(), escalated: true });
});

const settledNonces = new Map<string, SpecialistResult>();
const pendingNonces = new Set<string>();
/** x402 seller: fixed micro-price, paid in USDC via EIP-3009. */
app.post("/specialist/audit", async (req, res) => {
  if (!specialistAccount || !specialistWallet || !/^0x[0-9a-fA-F]{40}$/.test(USDC_ADDRESS)) {
    res.status(503).json({ error: "specialist not configured" });
    return;
  }
  let taskId: bigint;
  try { taskId = BigInt(String((req.body as { taskId?: unknown })?.taskId)); } catch { res.status(400).json({ error: "taskId required" }); return; }
  const task = await chain.getTask(taskId).catch(() => null);
  if (!task || task.client === "0x0000000000000000000000000000000000000000") { res.status(404).json({ error: "unknown task" }); return; }
  const price = SPECIALIST_PRICE;
  const challenge = buildChallenge({ payTo: specialistAccount.address, amount: price, asset: USDC_ADDRESS, description: `SnowMoon deep-reasoning specialist review · task #${taskId}` });
  const accept = challenge.accepts[0]!;
  const header = req.header("payment-signature") || req.header("x-payment");
  const payment = header ? decodeB64<PaymentPayload>(header) : null;
  const bad = !header ? "PAYMENT-SIGNATURE or X-PAYMENT header is required"
    : !payment ? "malformed payment payload" : await verifyWithFacilitator(payment, accept);
  if (bad || !payment) {
    res.setHeader("payment-required", encodeB64(challenge));
    res.status(402).json({ ...challenge, x402Version: 1, error: bad });
    return;
  }
  const nonce = payment.payload.authorization.nonce;
  const done = settledNonces.get(nonce);
  if (done) { res.json(done); return; }
  if (pendingNonces.has(nonce)) { res.status(409).json({ error: "payment already in flight" }); return; }
  pendingNonces.add(nonce);
  try {
    const from = payment.payload.authorization.from;
    indexer.push("info", `#${taskId} x402 specialist ${specialistAccount.address.slice(0, 6)}…${specialistAccount.address.slice(-4)}: authorization from ${from.slice(0, 6)}…${from.slice(-4)} verified -> settling ${fmt(price)} USDC via self-facilitator...`);
    const settleTx = await settleWithFacilitator(specialistWallet, chain.publicClient as never, USDC_ADDRESS, payment, accept);
    const review = await router.specialistReview({
      taskId, tier: 2, budget: task.budget, target: task.targetCodeOrSpec, agentLabel: `x402 Specialist ${specialistAccount.address}`,
      primaryReport: typeof req.body?.primaryReport === "string" ? req.body.primaryReport.slice(0, 60_000) : "",
      onStep: (level, text) => indexer.push(level, text.includes(`#${taskId}`) ? `[specialist] ${text}` : `#${taskId} [specialist] ${text}`),
    });
    const out: SpecialistResult = {
      markdown: review.markdown, model: review.model, provider: review.provider, fallbacks: review.fallbacks,
      settleTx, payTo: specialistAccount.address, amount: price.toString(),
    };
    settledNonces.set(nonce, out);
    const paymentResponse = encodeB64({ x402Version: payment.x402Version, success: true, transaction: settleTx });
    res.setHeader("payment-response", paymentResponse);
    res.setHeader("x-payment-response", paymentResponse);
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: errMsg(e).slice(0, 300) });
  } finally {
    pendingNonces.delete(nonce);
  }
});

app.get("/float", async (_req, res) => {
  const pool = process.env.FLOAT_POOL_ADDRESS as Address | undefined;
  if (!pool) { res.status(503).json({ error: "FLOAT_POOL_ADDRESS not set" }); return; }
  try {
    const read = (functionName: string, args: unknown[] = []) =>
      chain.publicClient.readContract({ address: pool, abi: floatPoolAbi, functionName, args } as never) as Promise<unknown>;
    const [totalAssets, totalOutstanding, idle, reserve, totalWrittenOff, maxAdvance, maxTotalExposure, paused, tripped] = await Promise.all(
      ["totalAssets", "totalOutstanding", "idle", "reserve", "totalWrittenOff", "maxAdvance", "maxTotalExposure", "paused", "circuitBreakerTripped"].map((f) => read(f)));
    const agents = await Promise.all((["primary", "backup"] as const).map(async (role) => {
      const a = chain.addresses[role];
      const [rate, accepted, writtenOff] = await Promise.all([read("advanceRate", [a]), read("acceptedTasks", [a]), read("writtenOffTasks", [a])]);
      return { role, address: a, rateBps: Number(rate), accepted: Number(accepted), writtenOff: Number(writtenOff) };
    }));
    const str = (v: unknown) => (v as bigint).toString();
    res.json({
      pool, usdc: USDC_ADDRESS, escrow: chain.escrow,
      totalAssets: str(totalAssets), totalOutstanding: str(totalOutstanding), idle: str(idle), reserve: str(reserve),
      totalWrittenOff: str(totalWrittenOff), maxAdvance: str(maxAdvance), maxTotalExposure: str(maxTotalExposure),
      paused: Boolean(paused), circuitBreakerTripped: Boolean(tripped), agents, specialist: specialistAccount?.address ?? null,
      forceSpecialist, ...indexer.floatData(), treasury: treasury.all(),
    });
  } catch (e) {
    res.status(502).json({ error: errMsg(e).slice(0, 200) });
  }
});
startHealthWarmer();

app.get("/api/reactive-mcp/health", async (req, res) => {
  const force = req.query.refresh === "1";
  const [mainnet, lasna] = await Promise.all([rcHealth("mainnet", force), rcHealth("lasna", force)]);
  res.json({
    endpoint: REACTIVE_MCP_URL, connected: !mainnet.error || !lasna.error, network: RNK_NETWORK,
    contracts: SNOWMOON_RC, networks: { mainnet, lasna }, current: RNK_NETWORK === "mainnet" ? mainnet : lasna,
  });
});
app.get("/capabilities", (_req, res) => { res.json(router.describe().capabilities); });
app.get("/logs", (req, res) => { res.json(indexer.linesAfter(Number(req.query.after) || 0)); });
app.get("/proof", async (_req, res) => {
  const proofs = indexer.allProofs();
  const entries = await Promise.all(Object.entries(proofs).map(async ([id, p]) => [id, await verifyProofHashes(p as never).catch(() => p)] as const));
  res.json({ ready: indexer.ready, proofs: Object.fromEntries(entries) });
});
app.get("/proof/:taskId", async (req, res) => {
  if (!/^\d+$/.test(req.params.taskId)) { res.status(400).json({ error: "invalid task id" }); return; }
  const proof = indexer.proof(BigInt(req.params.taskId));
  const verified = await verifyProofHashes(proof as never).catch(() => proof) as typeof proof;
  const loops = await Promise.all((verified.loops ?? []).map(async (l) => ({
    ...l,
    latency: await loopLatency(l).catch(() => null) ?? undefined,
  })));
  const settledOnchain = !!(verified.settledTx || loops.some((l) => l.kind === "autoRelease" && l.callbackTx));
  const mcp = settledOnchain && Array.isArray((verified as { mcp?: { summary?: string; verdict?: string }[] }).mcp)
    ? (verified as { mcp: { summary?: string; verdict?: string }[] }).mcp.map((t) =>
        t.summary && /No delivery result for the callback/.test(t.summary)
          ? { ...t, summary: t.summary.replace(/Delivery:[^.]*\./, "Delivery: Reaction succeeded; callback delivered and settled via Reactive Callback — verified on-chain on Base Sepolia.") }
          : t)
    : (verified as { mcp?: unknown }).mcp;
  res.json({ ready: indexer.ready, ...(verified as object), loops, mcp });
});
const SETTLED_STATUSES = new Set([4, 5]);
const reportPath = (id: string) => path.join(REPORT_DIR, `${id}.md`);
const disputePath = (id: string) => path.join(REPORT_DIR, `${id}.dispute.json`);
const disputeMessage = (id: string, reason: string) => `SnowMoon Omni: reject delivery of task #${id}\nReason: ${reason || "none"}`;
const refundRecords = new Map<string, RefundRecord>();
const refundInFlight = new Set<string>();

interface RefundRecord {
  state: "paid" | "pending";
  tx?: string;
  amount: string;
  to: Address;
  at: string;
}

interface PauseRecord {
  reason: string;
  urls: string[];
  since: string;
  executionDeadline: number;
}

async function loadRefund(id: string): Promise<RefundRecord | null> {
  const record = parseJson<RefundRecord>(await kvGet(`refund:${id}`));
  if (record && ["paid", "pending"].includes(record.state) && record.amount && record.to) {
    refundRecords.set(id, record);
    return record;
  }
  return refundRecords.get(id) ?? null;
}

async function saveRefund(id: string, refund: RefundRecord): Promise<void> {
  refundRecords.set(id, refund);
  await kvSet(`refund:${id}`, JSON.stringify(refund));
}

async function activeRole(task: OnchainTask): Promise<Role | null> {
  const active = (await chain.getActiveAgent(task.id)).toLowerCase();
  return (["primary", "backup"] as const).find((role) => chain.addresses[role].toLowerCase() === active) ?? null;
}

async function transferRefund(id: string, role: Role, refund: RefundRecord): Promise<RefundRecord> {
  if (refundInFlight.has(id)) return (await loadRefund(id)) ?? refund;
  refundInFlight.add(id);
  try {
    if (await chain.usdcBalance(chain.addresses[role]) < BigInt(refund.amount)) {
      indexer.push("warn", `Audit #${id} agent-funded refund pending: active agent wallet has insufficient USDC`);
      return refund;
    }
    const tx = await chain.transferUsdc(role, refund.to, BigInt(refund.amount), async (submitted) => {
      refund = { ...refund, tx: submitted };
      await saveRefund(id, refund);
    });
    const paid: RefundRecord = { state: "paid", tx, amount: refund.amount, to: refund.to, at: refund.at };
    await saveRefund(id, paid);
    indexer.push("ok", `Audit #${id} refund paid to client (${formatUnits(BigInt(paid.amount), 6)} USDC, tx: ${tx})`);
    return paid;
  } catch (error) {
    const pending = (await loadRefund(id)) ?? refund;
    indexer.push("warn", `Audit #${id} refund pending: ${errMsg(error).slice(0, 180)}`);
    return pending;
  } finally {
    refundInFlight.delete(id);
  }
}

async function issueRefund(id: string, task: OnchainTask): Promise<RefundRecord> {
  const existing = await loadRefund(id);
  if (existing) return existing;
  const role = await activeRole(task);
  const refund: RefundRecord = {
    state: "pending",
    amount: task.budget.toString(),
    to: task.client,
    at: new Date().toISOString(),
  };
  await saveRefund(id, refund);
  if (!role) {
    indexer.push("warn", `Audit #${id} refund pending: active agent is not configured on this worker`);
    return refund;
  }
  return transferRefund(id, role, refund);
}

async function retryPendingRefunds(): Promise<void> {
  const keys = new Set([...refundRecords.keys(), ...(await kvKeys("refund:")).map((key) => key.slice("refund:".length))]);
  for (const id of keys) {
    const refund = await loadRefund(id);
    if (!refund || refund.state !== "pending") continue;
    if (refund.tx) {
      const receipt = await chain.publicClient.getTransactionReceipt({ hash: refund.tx as Hex }).catch(() => null);
      if (!receipt) continue;
      if (receipt.status === "success") {
        const paid: RefundRecord = { state: "paid", tx: refund.tx, amount: refund.amount, to: refund.to, at: refund.at };
        await saveRefund(id, paid);
        indexer.push("ok", `Audit #${id} refund paid to client (${formatUnits(BigInt(paid.amount), 6)} USDC, tx: ${paid.tx})`);
        continue;
      }
      const { tx: _failedTx, ...withoutTx } = refund;
      await saveRefund(id, withoutTx);
    }
    const task = await chain.getTask(BigInt(id)).catch(() => null);
    if (!task || !SETTLED_STATUSES.has(Number(task.status))) continue;
    const role = await activeRole(task);
    if (!role) continue;
    const balance = await chain.usdcBalance(chain.addresses[role]).catch(() => null);
    if (balance === null || balance < BigInt(refund.amount)) continue;
    await transferRefund(id, role, await loadRefund(id) ?? refund);
  }
}

async function loadReport(id: string): Promise<string | null> {
  try { return await readFile(reportPath(id), "utf8"); } catch { /* fall through to the database */ }
  const md = await kvGet(`report:${id}`);
  if (md === null) return null;
  await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
  await writeFile(reportPath(id), md, "utf8").catch(() => {});
  return md;
}

async function loadDispute(id: string): Promise<Record<string, unknown> | null> {
  const text = await readFile(disputePath(id), "utf8").catch(async () => kvGet(`dispute:${id}`));
  if (!text) return null;
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; }
}

function reportSection(md: string, title: RegExp): string {
  const out: string[] = [];
  let on = false;
  for (const line of md.split("\n")) {
    if (/^##\s/.test(line)) {
      if (on) break;
      on = title.test(line);
      continue;
    }
    if (on) out.push(line);
  }
  return out.join("\n").trim();
}

/** Teaser shown before settlement: summary, severity counts and the first finding, never the remediation code. */
function buildPreview(md: string) {
  const severity = { critical: 0, high: 0, medium: 0, low: 0 };
  const findings: { severity: string; title: string; index: number }[] = [];
  for (const m of md.matchAll(/^###\s+\d+\.\s*\[(CRITICAL|HIGH|MEDIUM|LOW|INFO|GAS)\]\s*(.+)$/gim)) {
    const level = m[1]!.toLowerCase();
    if (level in severity) severity[level as keyof typeof severity]++;
    findings.push({ severity: m[1]!.toUpperCase(), title: m[2]!.trim(), index: m.index! });
  }
  let firstFinding: { severity: string; title: string; snippet: string } | null = null;
  const first = findings[0];
  if (first) {
    const body: string[] = [];
    for (const line of md.slice(first.index).split("\n").slice(1)) {
      if (/^#{2,3}\s/.test(line) || /^```/.test(line) || /(concrete fix|remediation|patched|recommended fix|\bfix\b\s*:)/i.test(line)) break;
      body.push(line);
    }
    firstFinding = { severity: first.severity, title: first.title, snippet: body.join("\n").trim().slice(0, 600) };
  }
  const lockedSections = [...md.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1]!.trim()).filter((h) => !/executive summary/i.test(h));
  return { reactiveMcp: parseReactiveVerification(md), summary: reportSection(md, /executive summary/i).slice(0, 1200), severity, findingCount: findings.length, firstFinding, lockedSections, words: md.split(/\s+/).length };
}

async function taskStatus(id: string): Promise<number | null> {
  try { return Number((await chain.getTask(BigInt(id))).status); } catch { return null; }
}

app.get("/tasks/:taskId/state", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  const pause = parseJson<PauseRecord>(await kvGet(`pause:${id}`));
  const resumed = !!(await kvGet(`resume:${id}`));
  const cancelled = !!(await kvGet(`cancel:${id}`));
  const activeRole: Role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  const job = jobs.get(jobKey(activeRole, task.id)) ?? [...jobs.values()].find((candidate) => candidate.taskId.toString() === id);
  const executionDeadline = pause?.executionDeadline ?? Number(task.executionDeadline);
  const actionRequired = Number(task.status) <= TaskStatus.REASSIGNED
    && Date.now() / 1000 <= executionDeadline
    && !cancelled && (job?.phase === "awaiting_source" || (!job && !!pause));
  res.json({
    actionRequired,
    reason: actionRequired ? pause?.reason ?? null : null,
    urls: actionRequired ? pause?.urls ?? [] : [],
    since: actionRequired ? pause?.since ?? null : null,
    executionDeadline,
    cancelled,
    resumed,
    refund: await loadRefund(id),
    job: job ? { role: job.role, phase: job.phase, error: job.error ?? null, lastHeartbeatAt: job.lastHeartbeatAt ?? null } : null,
    agentOnline: alive[activeRole],
  });
});

app.post("/tasks/:taskId/restart", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const signature = (req.body ?? {}).signature;
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  if (task.status > TaskStatus.REASSIGNED) { res.status(409).json({ error: "this task is already delivered or closed" }); return; }
  if (Date.now() / 1000 > Number(task.executionDeadline)) { res.status(409).json({ error: "the execution window has ended; Reactive refunds you automatically" }); return; }
  const valid = await sessionOwnsTask(req, task.client) || (typeof signature === "string" && /^0x[0-9a-fA-F]+$/.test(signature)
    && await verifyMessage({ address: task.client, message: `SnowMoon Omni: restart task #${id}`, signature: signature as Hex }).catch(() => false));
  if (!valid) { res.status(401).json({ error: "signature does not match the task client" }); return; }
  const role: Role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  const job = jobs.get(jobKey(role, task.id));
  const cctpBlocked = !!job && job.phase === "awaiting_source" && !!parseCctpSpec(task.targetCodeOrSpec);
  if (job && !cctpBlocked && ["auditing", "awaiting_source", "submitting", "submitted"].includes(job.phase)) { res.json({ restarted: false, running: true, phase: job.phase }); return; }
  if (!alive[role]) { res.status(409).json({ error: `the ${role} agent is offline; Reactive hands the job to the backup automatically` }); return; }
  log(role, `task #${id} restart requested by the client`);
  if (cctpBlocked && job) { await kvSet(`pause:${id}`, ""); stopJob(job, "halted", "re-running pre-flight"); }
  await consider(task.id);
  res.json({ restarted: true });
});

app.post("/tasks/:taskId/resume", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const body = (req.body ?? {}) as { files?: unknown; signature?: unknown };
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 10) {
    res.status(400).json({ error: "files must contain between 1 and 10 entries" });
    return;
  }
  const files: SourceFile[] = [];
  let totalChars = 0;
  for (const entry of body.files) {
    const file = entry as { name?: unknown; content?: unknown };
    if (typeof file.name !== "string" || !file.name.trim() || file.name.length > 255 || typeof file.content !== "string") {
      res.status(400).json({ error: "each file requires a name and string content" });
      return;
    }
    if (file.content.length > 60_000) { res.status(413).json({ error: "each file is limited to 60000 characters" }); return; }
    totalChars += file.content.length;
    if (totalChars > 200_000) { res.status(413).json({ error: "files are limited to 200000 total characters" }); return; }
    files.push({ name: file.name.trim(), content: file.content, origin: "attached" });
  }
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  const role: Role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  const job = jobs.get(jobKey(role, task.id));
  if (task.status > TaskStatus.REASSIGNED || !job || job.phase !== "awaiting_source") {
    res.status(409).json({ error: "task is not awaiting source files" });
    return;
  }
  if (Date.now() / 1000 > Number(task.executionDeadline)) {
    res.status(409).json({ error: "task execution deadline has passed" });
    return;
  }
  const message = `SnowMoon Omni: resume task #${id}\nFiles: ${files.map((file) => file.name).join(", ")}`;
  const valid = await sessionOwnsTask(req, task.client) || (typeof body.signature === "string"
    && await verifyMessage({ address: task.client, message, signature: body.signature as Hex }).catch(() => false));
  if (!valid) { res.status(401).json({ error: "signature does not match the task client" }); return; }
  await kvSet(`resume:${id}`, JSON.stringify({ files, at: new Date().toISOString() }));
  await kvSet(`pause:${id}`, "");
  stopJob(job, "halted", "resuming with client-provided source files");
  void runJob(role, task);
  res.json({ resumed: true, taskId: id });
});

app.post("/tasks/:taskId/cancel", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const body = (req.body ?? {}) as { signature?: unknown };
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  if (task.status > TaskStatus.REASSIGNED || Date.now() / 1000 > Number(task.executionDeadline)) {
    res.status(409).json({ error: "task cannot be cancelled after its execution deadline or submission" });
    return;
  }
  const role: Role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  const job = jobs.get(jobKey(role, task.id));
  const existingCancel = await kvGet(`cancel:${id}`);
  const pause = await kvGet(`pause:${id}`);
  if ((!job || (job.phase !== "awaiting_source" && job.phase !== "cancelled")) && !pause && !existingCancel) {
    res.status(409).json({ error: "task is not awaiting source files" });
    return;
  }
  const message = `SnowMoon Omni: cancel task #${id} and refund`;
  const valid = await sessionOwnsTask(req, task.client) || (typeof body.signature === "string" && /^0x[0-9a-fA-F]+$/.test(body.signature)
    && await verifyMessage({ address: task.client, message, signature: body.signature as Hex }).catch(() => false));
  if (!valid) { res.status(401).json({ error: "signature does not match the task client" }); return; }
  await kvSet(`cancel:${id}`, JSON.stringify({ at: new Date().toISOString() }));
  await kvSet(`pause:${id}`, "");
  if (job) {
    job.phase = "cancelled";
    job.error = null;
    job.abort.abort();
  } else {
    void runJob(role, task);
  }
  res.json({ cancelled: true, refundAt: Number(task.executionDeadline) });
});

app.get("/reports/:taskId/preview", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  let markdown: string;
  const found = await loadReport(id);
  if (found === null) { res.status(404).json({ error: "report not found" }); return; }
  markdown = found;
  const status = await taskStatus(id);
  const dispute = await loadDispute(id);
  const refund = await loadRefund(id);
  res.json({
    taskId: id, status, unlocked: status !== null && SETTLED_STATUSES.has(status),
    sha256: createHash("sha256").update(markdown).digest("hex"), dispute, refund, ...buildPreview(markdown),
  });
});

app.get("/reports/:taskId", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  if (await loadRefund(id)) { res.status(403).json({ error: "refunded" }); return; }
  const status = await taskStatus(id);
  if (status === null) { res.status(503).json({ error: "could not read the task status on-chain" }); return; }
  if (!SETTLED_STATUSES.has(status)) {
    res.status(403).json({ error: "locked", message: "Accept & Settle on-chain to unlock the full report", preview: `/reports/${id}/preview` });
    return;
  }
  const markdown = await loadReport(id);
  if (markdown === null) { res.status(404).json({ error: "report not found" }); return; }
  res.type("text/markdown; charset=utf-8").send(markdown);
});

app.post("/reports/:taskId/dispute", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const { signature, reason } = (req.body ?? {}) as { signature?: unknown; reason?: unknown };
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) { res.status(400).json({ error: "signature required" }); return; }
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  if (Number(task.status) !== 3) { res.status(409).json({ error: "only a delivered, unsettled task can be rejected" }); return; }
  const text = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  if (!text) { res.status(400).json({ error: "a rejection reason is required" }); return; }
  const valid = await verifyMessage({ address: task.client, message: disputeMessage(id, text), signature: signature as Hex }).catch(() => false);
  if (!valid) { res.status(401).json({ error: "signature does not match the task client" }); return; }
  const record = { taskId: id, client: task.client, reason: text, signature, at: new Date().toISOString() };
  const disputeJson = JSON.stringify(record, null, 2);
  await kvSet(`dispute:${id}`, disputeJson);
  await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
  await writeFile(disputePath(id), disputeJson, "utf8").catch(() => {});
  indexer.push("warn", `Audit #${id} rejected by the client: signed dispute recorded (${task.client.slice(0, 6)}…${task.client.slice(-4)})`);
  const refund = await issueRefund(id, task);
  res.json({ ...record, refund });
});

async function main() {
  const dbOn = await initDb().catch((e) => { console.error(`database init failed: ${errMsg(e)}`); return false; });
  if (dbOn) void initNotifications().then(() => indexer.push("info", "Notification alerts schema ready (read-only Telegram + Email)")).catch(() => {});
  if (dbOn) {
    await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
    let restored = 0;
    for (const key of await kvKeys("report:")) {
      const body = await kvGet(key);
      if (body !== null) { await writeFile(reportPath(key.slice("report:".length)), body, "utf8").catch(() => {}); restored++; }
    }
    for (const key of await kvKeys("dispute:")) {
      const body = await kvGet(key);
      if (body !== null) { await writeFile(disputePath(key.slice("dispute:".length)), body, "utf8").catch(() => {}); restored++; }
    }
    log("system", `database: persistent report store connected (${restored} record(s) restored)`);
    await refreshPersistenceInfo().catch(() => {});
    log("system", `database: reloaded ${persistenceInfo.armedRules ?? 0} armed automation rule(s), ${persistenceInfo.storedCheckpoints ?? 0} task checkpoint(s) and ${persistenceInfo.provisionedWallets ?? 0} wallet vault(s) from Postgres — state survives redeploys; Lasna watcher subscriptions verify-and-reattach on the first scan tick`);
    setInterval(() => void refreshPersistenceInfo().catch(() => {}), 60_000);
  } else {
    log("system", "database: DATABASE_URL unset — running on volatile in-memory state (rules, checkpoints and wallets will not survive a restart)");
  }
  setInterval(() => {
    void retryPendingRefunds().catch((error) => log("system", `pending refund retry failed: ${errMsg(error)}`));
  }, 30_000);
  const chainId = await retryStartupRead("eth_chainId", "latest", () => chain.publicClient.getChainId());
  if (chainId !== chain.chain.id) throw new Error(`RPC chainId ${chainId} does not match expected ${chain.chain.id}`);
  if (NETWORK_PROFILE.name === "base" && USDC_ADDRESS.toLowerCase() !== NETWORK_PROFILE.defaultUsdc.toLowerCase()) {
    throw new Error("USDC_ADDRESS must match Base mainnet USDC");
  }
  if (USDC_ADDRESS) {
    const name = await retryStartupRead("eth_call", "latest (USDC name)", () => chain.publicClient.readContract({ address: USDC_ADDRESS, abi: tokenMetadataAbi, functionName: "name" }));
    const version = await retryStartupRead("eth_call", "latest (USDC version)", () => chain.publicClient.readContract({ address: USDC_ADDRESS, abi: tokenMetadataAbi, functionName: "version" }));
    setTokenDomain(name, version);
  }
  app.listen(PORT, () => {
    log("system", `HTTP on :${PORT} | primary ${chain.addresses.primary} | backup ${chain.addresses.backup}`);
    const llmProvider = resolveLlmProvider(process.env);
    log("system", `AI engine: ${llmProvider ? `${providerLabel(llmProvider.kind)}` : "deterministic local fallback (no NEAR_AI_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY)"}`);
    indexer.push("info", `snowmoon@omni worker online · ${agentName("primary")} · ${agentName("backup")} · ${llmProvider ? providerLabel(llmProvider.kind) : "local auditor"}`);
  });
  await treasury.load();
  for (const r of treasury.all()) {
    if (r.specialistTx && r.specialistPrice) {
      indexer.noteSpecialist(BigInt(r.taskId), r.specialistTx, r.specialistPrice, r.specialistModel, r.specialistProvider, r.specialistFallbacks);
    }
  }
  setCheckpointNamespace(chain.escrow);
  await watch();
}

main().catch((e) => {
  console.error(`fatal: ${errMsg(e)}`);
  process.exit(1);
});
