import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { createPublicClient, defineChain, formatUnits, http, numberToHex, parseAbi, type Address, type Hex } from "viem";
import { baseSepolia } from "viem/chains";

/** Every SnowMoonEscrow event, so one poller can drive the workers, the proof ledger and the live terminal. */
const escrowEvents = parseAbi([
  "event TaskCreated(uint256 indexed taskId, address indexed client, address indexed primaryAgent, address backupAgent, uint256 budget, uint8 tier, uint256 heartbeatInterval, uint256 executionDeadline, uint256 reviewDuration, uint256 createdAt)",
  "event AgentHeartbeat(uint256 indexed taskId, address indexed agent, uint256 timestamp)",
  "event TaskReassigned(uint256 indexed taskId, address indexed backupAgent, uint256 timestamp)",
  "event WorkSubmitted(uint256 indexed taskId, address indexed agent, uint256 reviewDeadline, string auditReportURI)",
  "event TaskCompleted(uint256 indexed taskId, address indexed recipient, uint256 amount, bool autoReleased)",
  "event TaskRefunded(uint256 indexed taskId, address indexed client, uint256 amount)",
  "event HeartbeatTick(uint256 timestamp)",
  "event CallbackSkipped(uint256 indexed taskId, bytes4 indexed callback, uint8 status)",
]);
const reactiveEvents = parseAbi([
  "event CallbackDispatched(uint256 indexed taskId, uint8 indexed kind, uint256 originChainId, uint256 originTxHash)",
]);

export type LoopKind = "failover" | "autoRelease" | "refund";
const KINDS: LoopKind[] = ["failover", "autoRelease", "refund"];
export type LineLevel = "info" | "ok" | "warn" | "alert" | "reactive";
export interface TerminalLine { seq: number; ts: number; level: LineLevel; text: string }
export interface ProofLoop { kind: LoopKind; originTx?: Hex; reactiveTx?: Hex; callbackTx?: Hex }
export interface Proof {
  createdTx?: Hex; submittedTx?: Hex; settledTx?: Hex; heartbeats: number; loops: ProofLoop[]; reactiveLookupFailed: boolean;
}
interface TaskRecord {
  createdTx?: Hex; submittedTx?: Hex; settledTx?: Hex; heartbeats: number;
  callbacks: Partial<Record<LoopKind, Hex>>; dispatched: Partial<Record<LoopKind, { originTx: Hex; reactiveTx: Hex }>>;
}

export interface IndexerConfig {
  escrow: Address; logRpcUrl: string; deployBlock: bigint; blockRange: bigint;
  reactive?: Address; reactiveRpcUrl: string; reactiveDeployBlock: bigint; reportDir: string;
  agents: { primary: Address; backup: Address };
}

export function loadIndexerConfig(env: NodeJS.ProcessEnv, escrow: Address, agents: IndexerConfig["agents"], reportDir: string): IndexerConfig {
  const reactive = env.REACTIVE_ADDRESS && /^0x[0-9a-fA-F]{40}$/.test(env.REACTIVE_ADDRESS) ? (env.REACTIVE_ADDRESS as Address) : undefined;
  return {
    escrow, agents, reportDir, reactive,
    // Public Base Sepolia allows 200-block eth_getLogs; Alchemy's free tier only 10, so logs default to the public node.
    logRpcUrl: env.LOG_RPC_URL || "https://sepolia.base.org",
    blockRange: BigInt(env.LOG_BLOCK_RANGE || 200),
    deployBlock: BigInt(env.ESCROW_DEPLOY_BLOCK || 0),
    reactiveRpcUrl: env.REACTIVE_LASNA_RPC_URL || "https://lasna-rpc.rnk.dev/",
    reactiveDeployBlock: BigInt(env.REACTIVE_DEPLOY_BLOCK || 0),
  };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usdc = (v: bigint) => formatUnits(v, 6);

export class EscrowIndexer {
  private readonly base;
  private readonly lasna;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly lines: TerminalLine[] = [];
  private seq = 0;
  cursor = 0n;
  reactiveCursor = 0n;
  reactiveError: string | null = null;
  ready = false;
  onWork: (taskId: bigint) => void = () => {};

  constructor(private readonly cfg: IndexerConfig) {
    this.base = createPublicClient({ chain: baseSepolia, transport: http(cfg.logRpcUrl, { retryCount: 3, timeout: 20_000 }) });
    const lasna = defineChain({
      id: 5318007, name: "Reactive Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 },
      rpcUrls: { default: { http: [cfg.reactiveRpcUrl] } },
    });
    this.lasna = createPublicClient({ chain: lasna, transport: http(cfg.reactiveRpcUrl, { retryCount: 3, timeout: 20_000 }) });
  }

  push(level: LineLevel, text: string) {
    this.lines.push({ seq: ++this.seq, ts: Date.now(), level, text });
    if (this.lines.length > 400) this.lines.splice(0, this.lines.length - 400);
  }

  linesAfter(after: number): { lines: TerminalLine[]; lastSeq: number } {
    return { lines: this.lines.filter((l) => l.seq > after), lastSeq: this.seq };
  }

  private rec(id: bigint): TaskRecord {
    const k = id.toString();
    let r = this.tasks.get(k);
    if (!r) this.tasks.set(k, (r = { heartbeats: 0, callbacks: {}, dispatched: {} }));
    return r;
  }

  private role(agent: string) {
    const a = agent.toLowerCase();
    return a === this.cfg.agents.primary.toLowerCase() ? "Primary Agent" : a === this.cfg.agents.backup.toLowerCase() ? "Backup Agent" : "Agent";
  }

  proof(id: bigint): Proof {
    const r = this.tasks.get(id.toString());
    const proof: Proof = { heartbeats: r?.heartbeats ?? 0, loops: [], reactiveLookupFailed: !!this.reactiveError,
      createdTx: r?.createdTx, submittedTx: r?.submittedTx, settledTx: r?.settledTx };
    for (const kind of KINDS) {
      const d = r?.dispatched[kind];
      const cb = r?.callbacks[kind];
      if (d || cb) proof.loops.push({ kind, originTx: d?.originTx, reactiveTx: d?.reactiveTx, callbackTx: cb });
    }
    return proof;
  }

  allProofs(): Record<string, Proof> {
    return Object.fromEntries([...this.tasks.keys()].map((k) => [k, this.proof(BigInt(k))]));
  }

  private async verifyReport(taskId: bigint, uri: string): Promise<boolean | null> {
    const want = /#sha256=([0-9a-f]{64})/i.exec(uri)?.[1];
    if (!want) return null;
    try {
      const md = await readFile(path.join(this.cfg.reportDir, `${taskId}.md`), "utf8");
      return createHash("sha256").update(md).digest("hex") === want.toLowerCase();
    } catch {
      return null;
    }
  }

  private async scanEscrow(from: bigint, to: bigint, live: boolean) {
    const logs = await this.base.getContractEvents({ address: this.cfg.escrow, abi: escrowEvents, fromBlock: from, toBlock: to });
    for (const log of logs) {
      const a = log.args as Record<string, unknown>;
      const id = a.taskId as bigint | undefined;
      const tx = log.transactionHash as Hex;
      const r = id !== undefined ? this.rec(id) : undefined;
      switch (log.eventName) {
        case "TaskCreated":
          r!.createdTx = tx;
          if (live) this.push("info", `Audit #${id} locked on Base Sepolia (${usdc(a.budget as bigint)} USDC, tx: ${short(tx)}) -> assigned to Primary Agent ${short(a.primaryAgent as string)}`);
          if (live) this.onWork(id!);
          break;
        case "AgentHeartbeat":
          r!.heartbeats++;
          if (live) this.push("ok", `${this.role(a.agent as string)} heartbeat #${r!.heartbeats} confirmed on-chain for audit #${id} (tx: ${short(tx)})`);
          break;
        case "TaskReassigned":
          r!.callbacks.failover = tx;
          if (live) this.push("reactive", `Callback landed on Base Sepolia: audit #${id} reassigned -> Backup Agent ${short(a.backupAgent as string)} takes over (tx: ${short(tx)})`);
          if (live) this.onWork(id!);
          break;
        case "WorkSubmitted": {
          r!.submittedTx = tx;
          if (!live) break;
          const ok = await this.verifyReport(id!, a.auditReportURI as string);
          this.push(ok === false ? "warn" : "ok", `Audit report for #${id} submitted by ${this.role(a.agent as string)}${ok === true ? " & verified (SHA-256 match)" : ok === false ? " — SHA-256 MISMATCH" : ""} (tx: ${short(tx)})`);
          break;
        }
        case "TaskCompleted":
          r!.settledTx = tx;
          if (a.autoReleased) r!.callbacks.autoRelease = tx;
          if (live) this.push("ok", a.autoReleased
            ? `Audit #${id} auto-released by Reactive callback: ${usdc(a.amount as bigint)} USDC paid to ${short(a.recipient as string)} (tx: ${short(tx)})`
            : `Audit #${id} settled: client approved, ${usdc(a.amount as bigint)} USDC paid to ${short(a.recipient as string)} (tx: ${short(tx)})`);
          break;
        case "TaskRefunded":
          r!.settledTx = tx;
          r!.callbacks.refund = tx;
          if (live) this.push("warn", `Audit #${id} execution expired: ${usdc(a.amount as bigint)} USDC refunded to client (tx: ${short(tx)})`);
          break;
        case "HeartbeatTick":
          if (live) this.push("info", `Wake-up tick emitted on Base Sepolia (tx: ${short(tx)}) -> Reactive Network re-checks every timer`);
          break;
        case "CallbackSkipped":
          if (live) this.push("info", `Stale Reactive callback for audit #${id} ignored safely (tx: ${short(tx)})`);
          break;
      }
    }
  }

  private async scanReactive(live: boolean) {
    if (!this.cfg.reactive) return;
    try {
      const head = await this.lasna.getBlockNumber();
      if (this.reactiveCursor === 0n) this.reactiveCursor = this.cfg.reactiveDeployBlock || (head > 9000n ? head - 9000n : 0n);
      while (this.reactiveCursor < head) {
        const to = head - this.reactiveCursor > 9000n ? this.reactiveCursor + 9000n : head;
        const logs = await this.lasna.getContractEvents({
          address: this.cfg.reactive, abi: reactiveEvents, eventName: "CallbackDispatched", fromBlock: this.reactiveCursor + 1n, toBlock: to,
        });
        for (const log of logs) {
          const kind = KINDS[Number(log.args.kind)];
          if (!kind || log.args.taskId === undefined || log.args.originTxHash === undefined) continue;
          const reactiveTx = log.transactionHash as Hex;
          this.rec(log.args.taskId).dispatched[kind] = { originTx: numberToHex(log.args.originTxHash, { size: 32 }), reactiveTx };
          if (live) {
            const what = kind === "failover" ? "Missed heartbeat detected" : kind === "autoRelease" ? "Review window expired" : "Execution deadline passed";
            const then = kind === "failover" ? "failover" : kind === "autoRelease" ? "auto-release" : "refund";
            this.push("alert", `REACTIVE LASNA: ${what} on audit #${log.args.taskId} -> triggering ${then} callback... (tx: ${short(reactiveTx)})`);
          }
        }
        this.reactiveCursor = to;
      }
      this.reactiveError = null;
    } catch (e) {
      this.reactiveError = e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e);
    }
  }

  /** Backfills from the deployment blocks, then follows the chain heads forever. */
  async run(pollMs: number, log: (m: string) => void) {
    const head = await this.base.getBlockNumber();
    const start = this.cfg.deployBlock || (head > 5000n ? head - 5000n : 0n);
    this.cursor = start - 1n;
    while (this.cursor < head) {
      const to = head - this.cursor > this.cfg.blockRange ? this.cursor + this.cfg.blockRange : head;
      await this.scanEscrow(this.cursor + 1n, to, false);
      this.cursor = to;
    }
    await this.scanReactive(false);
    this.ready = true;
    log(`indexed ${this.tasks.size} audits from block ${start} to ${head}`);
    this.push("info", `Indexer synced: ${this.tasks.size} audit(s) from Base Sepolia block ${start}${this.cfg.reactive ? " + Reactive Lasna" : ""}. Streaming live events...`);
    let tick = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, pollMs));
      try {
        const now = await this.base.getBlockNumber();
        while (this.cursor < now) {
          const to = now - this.cursor > this.cfg.blockRange ? this.cursor + this.cfg.blockRange : now;
          await this.scanEscrow(this.cursor + 1n, to, true);
          this.cursor = to;
        }
      } catch (e) {
        log(`escrow poll failed: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      }
      if (++tick % 2 === 0) await this.scanReactive(true);
    }
  }
}
