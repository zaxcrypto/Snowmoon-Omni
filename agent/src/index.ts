import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import cors from "cors";
import express from "express";
import {
  ChainClient,
  TIER_NAMES,
  TaskStatus,
  loadChainConfig,
  type OnchainTask,
  type Role,
} from "./chainClient.js";
import { EscrowIndexer, loadIndexerConfig } from "./indexer.js";
import { NearAiRouter, loadRouterConfig } from "./nearAiRouter.js";

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_URL = (process.env.AGENT_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 3000;
const MIN_AUDIT_SECONDS = Number(process.env.MIN_AUDIT_SECONDS ?? 25);
const SKIP_EXISTING = process.env.SKIP_EXISTING_TASKS === "true";
const REPORT_DIR = path.resolve(process.env.REPORT_DIR || "data/reports");

type Phase = "auditing" | "submitting" | "submitted" | "halted" | "lost" | "failed";

interface Job {
  taskId: bigint;
  role: Role;
  phase: Phase;
  startedAt: number;
  heartbeats: number;
  lastHeartbeatAt: number | null;
  lastHeartbeatTx: string | null;
  submitTx: string | null;
  model: string | null;
  engine: string | null;
  error: string | null;
  abort: AbortController;
  timer: NodeJS.Timeout | null;
}

const chain = new ChainClient(loadChainConfig(process.env));
const router = new NearAiRouter(loadRouterConfig(process.env));
const alive: Record<Role, boolean> = { primary: true, backup: true };
const jobs = new Map<string, Job>();
const startedAt = Date.now();
const indexer = new EscrowIndexer(loadIndexerConfig(process.env, chain.escrow, chain.addresses, REPORT_DIR));
const agentName = (role: Role) => `${role === "primary" ? "Primary" : "Backup"} Agent ${chain.addresses[role].slice(0, 6)}…${chain.addresses[role].slice(-4)}`;

const log = (role: Role | "system", msg: string) =>
  console.log(`${new Date().toISOString()} [${role}] ${msg}`);
const jobKey = (role: Role, taskId: bigint) => `${role}:${taskId}`;
const errMsg = (e: unknown) => (e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e));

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
  if (!alive[job.role] || job.phase !== "auditing") return;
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
  if (existing && ["auditing", "submitting", "submitted"].includes(existing.phase)) return;

  const job: Job = {
    taskId: task.id, role, phase: "auditing", startedAt: Date.now(), heartbeats: 0, lastHeartbeatAt: null,
    lastHeartbeatTx: null, submitTx: null, model: null, engine: null, error: null,
    abort: new AbortController(), timer: null,
  };
  jobs.set(key, job);
  const tier = TIER_NAMES[task.tier] ?? "FAST_SCAN";
  log(role, `task #${task.id} accepted (${tier}, heartbeat every ${task.heartbeatInterval}s)`);
  indexer.push("info", `${agentName(role)} ${role === "backup" ? "reassigned -> " : ""}executing ${router.liveMode ? "NEAR AI" : "local"} job on #${task.id} (${tier} · ${router.modelFor(tier)})`);

  try {
    await heartbeat(job);
    if (job.phase !== "auditing") return;
    const everySec = Math.max(10, Math.floor(Number(task.heartbeatInterval) / 2));
    job.timer = setInterval(() => void heartbeat(job), everySec * 1000);

    const [result] = await Promise.all([
      router.audit({
        taskId: task.id, tier: task.tier, budget: task.budget, target: task.targetCodeOrSpec,
        agentLabel: `${role === "primary" ? "Primary" : "Backup"} agent ${chain.addresses[role]}`,
        signal: job.abort.signal,
        onStep: (level, text) => { if (alive[role] && job.phase === "auditing") indexer.push(level, text); },
      }),
      sleep(MIN_AUDIT_SECONDS * 1000, job.abort.signal),
    ]);
    if (!alive[role] || job.phase !== "auditing") return;
    job.model = result.model;
    job.engine = result.engine;

    await mkdir(REPORT_DIR, { recursive: true });
    await writeFile(path.join(REPORT_DIR, `${task.id}.md`), result.markdown, "utf8");
    const uri = `${PUBLIC_URL}/reports/${task.id}#sha256=${result.sha256}`;
    indexer.push("info", `#${task.id} ${result.capability} deliverable hashed (sha256:${result.sha256.slice(0, 12)}…) -> ${agentName(role)} submitting on-chain...`);

    job.phase = "submitting";
    if (job.timer) clearInterval(job.timer);
    job.timer = null;
    job.submitTx = await chain.submitWork(role, task.id, uri);
    job.phase = "submitted";
    log(role, `task #${task.id} submitted via ${result.engine} (${result.model}) ${job.submitTx}`);
  } catch (e) {
    if (job.phase === "halted" || job.phase === "lost") return;
    const msg = errMsg(e);
    const lost = /NotActiveAgent|InvalidStatus/.test(msg);
    stopJob(job, lost ? "lost" : "failed", msg);
    log(role, `task #${task.id} ${lost ? "lost to failover" : "failed"}: ${msg}`);
    indexer.push("warn", `${agentName(role)} ${lost ? "lost audit #" + task.id + " to failover" : "failed audit #" + task.id + ": " + msg.slice(0, 140)}`);
  }
}

/** Starts work on a task if this role is its active agent and the task is still workable. */
async function consider(taskId: bigint) {
  const task = await chain.getTask(taskId);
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
  if (!SKIP_EXISTING) await resumeOpenTasks();
  indexer.onWork = (id) => void consider(id).catch((e) => log("system", `consider #${id} failed: ${errMsg(e)}`));
  log("system", `watching escrow ${chain.escrow}`);
  await indexer.run(POLL_INTERVAL_MS, (m) => log("system", m));
}

async function resumeOpenTasks() {
  const count = await chain.taskCount();
  const from = count > 25n ? count - 24n : 1n;
  for (let id = from; id <= count; id++) await consider(id);
}

function killPrimary() {
  alive.primary = false;
  for (const job of jobs.values()) {
    if (job.role === "primary" && (job.phase === "auditing" || job.phase === "submitting")) {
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

function statusBody() {
  return {
    primaryAlive: alive.primary,
    backupAlive: alive.backup,
    activeTasks: [...jobs.values()]
      .filter((j) => j.phase === "auditing" || j.phase === "submitting")
      .map(serializeJob),
    recentTasks: [...jobs.values()].slice(-20).map(serializeJob),
    agents: chain.addresses,
    escrow: chain.escrow,
    chainId: chain.chain.id,
    ai: router.describe(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    indexer: { ready: indexer.ready, baseBlock: indexer.cursor.toString(), reactiveBlock: indexer.reactiveCursor.toString(), reactiveError: indexer.reactiveError },
  };
}

function serializeJob(j: Job) {
  return {
    taskId: j.taskId.toString(), role: j.role, phase: j.phase, startedAt: j.startedAt, heartbeats: j.heartbeats,
    lastHeartbeatAt: j.lastHeartbeatAt, lastHeartbeatTx: j.lastHeartbeatTx, submitTx: j.submitTx,
    model: j.model, engine: j.engine, error: j.error,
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

app.get("/", (_req, res) => { res.json({ service: "snowmoon-omni-agent", ...statusBody() }); });
app.get("/status", (_req, res) => { res.json(statusBody()); });
app.post("/kill-primary", (_req, res) => { killPrimary(); res.json(statusBody()); });
app.post("/revive-primary", async (_req, res) => { await revivePrimary(); res.json(statusBody()); });
app.post("/preflight", async (req, res) => {
  const body = (req.body ?? {}) as { capability?: unknown; input?: unknown; budgetUsdc?: unknown; history?: unknown };
  const input = typeof body.input === "string" ? body.input : "";
  if (!input.trim()) { res.status(400).json({ error: "input is required" }); return; }
  if (input.length > 300_000) { res.status(413).json({ error: "input too large" }); return; }
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
  if (!preflightAllowed(ip)) { res.status(429).json({ error: "Preflight limit reached (30 per 10 minutes). Try again shortly." }); return; }
  try {
    const history = Array.isArray(body.history)
      ? (body.history as { role?: unknown; content?: unknown }[])
          .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content as string }))
      : [];
    const result = await router.preflight({ capability: String(body.capability ?? ""), input, budgetUsdc: Number(body.budgetUsdc), history });
    indexer.push("info", `Chat preflight · ${result.capabilityLabel}: ${result.verdict.replace("_", " ")} (${result.detected}) via ${result.engine === "near-ai" ? `NEAR AI ${result.model}` : "heuristic check"}`);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: errMsg(e) });
  }
});
app.get("/capabilities", (_req, res) => { res.json(router.describe().capabilities); });
app.get("/logs", (req, res) => { res.json(indexer.linesAfter(Number(req.query.after) || 0)); });
app.get("/proof", (_req, res) => { res.json({ ready: indexer.ready, proofs: indexer.allProofs() }); });
app.get("/proof/:taskId", (req, res) => {
  if (!/^\d+$/.test(req.params.taskId)) { res.status(400).json({ error: "invalid task id" }); return; }
  res.json({ ready: indexer.ready, ...indexer.proof(BigInt(req.params.taskId)) });
});
app.get("/reports/:taskId", async (req, res) => {
  if (!/^\d+$/.test(req.params.taskId)) { res.status(400).json({ error: "invalid task id" }); return; }
  try {
    const markdown = await readFile(path.join(REPORT_DIR, `${req.params.taskId}.md`), "utf8");
    res.type("text/markdown; charset=utf-8").send(markdown);
  } catch {
    res.status(404).json({ error: "report not found" });
  }
});

async function main() {
  await chain.assertChain();
  app.listen(PORT, () => {
    log("system", `HTTP on :${PORT} | primary ${chain.addresses.primary} | backup ${chain.addresses.backup}`);
    log("system", `AI engine: ${router.liveMode ? "NEAR AI" : "deterministic local fallback (no NEAR_AI_API_KEY)"}`);
    indexer.push("info", `snowmoon@omni worker online · ${agentName("primary")} · ${agentName("backup")} · ${router.liveMode ? "NEAR AI Cloud" : "local auditor"}`);
  });
  await watch();
}

main().catch((e) => {
  console.error(`fatal: ${errMsg(e)}`);
  process.exit(1);
});

