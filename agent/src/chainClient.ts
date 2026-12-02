import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  http,
  parseAbi,
  type Chain,
  type Address,
  type Hex,
} from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { NETWORK_PROFILE, type NetworkName } from "./network.js";

export const escrowAbi = parseAbi([
  "struct Task { uint256 id; address client; address primaryAgent; address backupAgent; uint256 budget; uint8 tier; uint256 createdAt; uint256 heartbeatInterval; uint256 lastHeartbeat; uint256 executionDeadline; uint256 reviewDeadline; string targetCodeOrSpec; string auditReportURI; uint8 status; }",
  "function taskCount() view returns (uint256)",
  "function getTask(uint256 taskId) view returns (Task)",
  "function getActiveAgent(uint256 taskId) view returns (address)",
  "function quarantined(address agent) view returns (bool)",
  "function admin() view returns (address)",
  "function reviveAgent(address agent)",
  "function sendHeartbeat(uint256 taskId)",
  "function submitWork(uint256 taskId, string auditReportURI)",
  "function requestEscalation(uint256 taskId, string reason)",
  "function escalated(uint256 taskId) view returns (bool)",
  "function createTask(address primaryAgent, address backupAgent, uint256 budget, uint256 heartbeatInterval, uint256 executionDuration, uint256 reviewDuration, string targetCodeOrSpec) returns (uint256)",
  "function approveWork(uint256 taskId)",
  "function floatPool() view returns (address)",
  "event EscalationRequested(uint256 indexed taskId, address indexed requester, uint256 timestamp, string reason)",
  "event AgentQuarantined(address indexed agent, uint256 strikes)",
  "event AgentRevived(address indexed agent)",
  "event EscalationApproved(uint256 indexed taskId, address indexed agent, uint256 principal)",
  "event EscalationDeclined(uint256 indexed taskId, bytes reason)",
  "event AdvanceSettled(uint256 indexed taskId, uint256 advanceRepaid, uint256 agentNet)",
  "error AlreadyEscalated()",
  "event TaskCreated(uint256 indexed taskId, address indexed client, address indexed primaryAgent, address backupAgent, uint256 budget, uint8 tier, uint256 heartbeatInterval, uint256 executionDeadline, uint256 reviewDuration, uint256 createdAt)",
  "event TaskReassigned(uint256 indexed taskId, address indexed backupAgent, uint256 timestamp)",
  "error NotActiveAgent()",
  "error InvalidStatus(uint8 status)",
  "error UnknownTask()",
]);

export const erc20TransferAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 value) returns (bool)",
]);

export const floatPoolAbi = parseAbi([
  "function openAdvanceOf(uint256 taskId) view returns (uint256 principal, uint256 fee, bool open)",
  "function advances(uint256 taskId) view returns (address agent, uint256 principal, uint256 fee, uint64 openedAt, uint8 status)",
  "function advanceRate(address agent) view returns (uint16)",
  "function totalAssets() view returns (uint256)",
  "function totalOutstanding() view returns (uint256)",
  "function idle() view returns (uint256)",
  "function reserve() view returns (uint256)",
  "function totalShares() view returns (uint256)",
  "function totalWrittenOff() view returns (uint256)",
  "function maxAdvance() view returns (uint256)",
  "function maxTotalExposure() view returns (uint256)",
  "function paused() view returns (bool)",
  "function circuitBreakerTripped() view returns (bool)",
  "function resetCircuitBreaker()",
  "function issueAdvance(uint256 taskId, address agent, uint256 budget) returns (uint256)",
  "function acceptedTasks(address agent) view returns (uint32)",
  "function writtenOffTasks(address agent) view returns (uint32)",
  "event AdvanceIssued(uint256 indexed taskId, address indexed agent, uint256 principal, uint256 fee, uint16 rateBps)",
  "event AdvanceRepaid(uint256 indexed taskId, uint256 principal, uint256 fee, uint256 toReserve)",
  "event AdvanceWrittenOff(uint256 indexed taskId, uint256 reserveUsed, uint256 socialized)",
  "event RateChanged(address indexed agent, uint16 newRateBps)",
  "event Deposited(address indexed lp, uint256 assets, uint256 shares)",
]);

export const TaskStatus = {
  OPEN: 0,
  IN_PROGRESS: 1,
  REASSIGNED: 2,
  SUBMITTED: 3,
  APPROVED: 4,
  AUTO_RELEASED: 5,
  REFUNDED: 6,
} as const;

export const STATUS_NAMES = [
  "OPEN",
  "IN_PROGRESS",
  "REASSIGNED",
  "SUBMITTED",
  "APPROVED",
  "AUTO_RELEASED",
  "REFUNDED",
] as const;

export const TIER_NAMES = ["FAST_SCAN", "STANDARD_AUDIT", "DEEP_REASONING"] as const;
export type TierName = (typeof TIER_NAMES)[number];

export interface OnchainTask {
  id: bigint;
  client: Address;
  primaryAgent: Address;
  backupAgent: Address;
  budget: bigint;
  tier: number;
  createdAt: bigint;
  heartbeatInterval: bigint;
  lastHeartbeat: bigint;
  executionDeadline: bigint;
  reviewDeadline: bigint;
  targetCodeOrSpec: string;
  auditReportURI: string;
  status: number;
}

export type Role = "primary" | "backup";

export interface ChainConfig {
  rpcUrl: string;
  escrow: Address;
  usdc: string;
  network: NetworkName;
  profile: typeof NETWORK_PROFILE;
  primaryKey: Hex;
  backupKey: Hex;
}

function normalizeKey(raw: string, name: string): Hex {
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} must be a 32-byte hex private key`);
  return key as Hex;
}

function isNonceConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as { cause?: unknown; details?: unknown; message?: unknown; shortMessage?: unknown };
    const message = [value.message, value.shortMessage, value.details]
      .filter((part): part is string => typeof part === "string")
      .join(" ");
    if (/nonce too low|nonce provided.*lower than the current nonce|replacement underpriced/i.test(message)) return true;
    current = value.cause;
  }
  return typeof current === "string" && /nonce too low|nonce provided.*lower than the current nonce|replacement underpriced/i.test(current);
}

export function loadChainConfig(env: NodeJS.ProcessEnv): ChainConfig {
  const escrow = env.ESCROW_ADDRESS ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(escrow)) throw new Error("ESCROW_ADDRESS is missing or not an address");
  if (!env.PRIMARY_AGENT_PRIVATE_KEY) throw new Error("PRIMARY_AGENT_PRIVATE_KEY is missing");
  if (!env.BACKUP_AGENT_PRIVATE_KEY) throw new Error("BACKUP_AGENT_PRIVATE_KEY is missing");
  return {
    rpcUrl: NETWORK_PROFILE.baseRpcUrl,
    escrow: escrow as Address,
    usdc: env.USDC_ADDRESS || NETWORK_PROFILE.defaultUsdc,
    network: NETWORK_PROFILE.name,
    profile: NETWORK_PROFILE,
    primaryKey: normalizeKey(env.PRIMARY_AGENT_PRIVATE_KEY, "PRIMARY_AGENT_PRIVATE_KEY"),
    backupKey: normalizeKey(env.BACKUP_AGENT_PRIVATE_KEY, "BACKUP_AGENT_PRIVATE_KEY"),
  };
}

/** Thin viem wrapper around SnowMoonEscrow for the selected Base profile. */
export class ChainClient {
  readonly chain: Chain = defineChain({ ...NETWORK_PROFILE.chain });
  readonly profile = NETWORK_PROFILE;
  readonly network = NETWORK_PROFILE.name;
  readonly networkId = NETWORK_PROFILE.caip2;
  readonly escrow: Address;
  readonly usdcAddress: Address | null;
  readonly publicClient;
  private readonly wallets;
  private readonly writeQueues = new Map<Address, Promise<void>>();
  readonly addresses: Record<Role, Address>;

  constructor(cfg: ChainConfig) {
    this.escrow = cfg.escrow;
    this.usdcAddress = /^0x[0-9a-fA-F]{40}$/.test(cfg.usdc) ? cfg.usdc as Address : null;
    // Primary RPC (env-configurable, e.g. Alchemy) with the official endpoint and a public
    // fallback behind it — a flaky primary degrades gracefully instead of failing writes.
    const urls = [cfg.rpcUrl, ...cfg.profile.baseRpcFallbackUrls.filter((u) => u !== cfg.rpcUrl)];
    const transport = fallback(urls.map((u) => http(u, { retryCount: 2, timeout: 15_000 })), { rank: false });
    this.publicClient = createPublicClient({ chain: this.chain, transport });
    const primary = privateKeyToAccount(cfg.primaryKey, { nonceManager });
    const backup = privateKeyToAccount(cfg.backupKey, { nonceManager });
    if (primary.address === backup.address) throw new Error("Primary and backup agents must be different wallets");
    this.wallets = {
      primary: createWalletClient({ account: primary, chain: this.chain, transport }),
      backup: createWalletClient({ account: backup, chain: this.chain, transport }),
    };
    this.addresses = { primary: primary.address, backup: backup.address };
  }

  async assertChain(): Promise<void> {
    const id = await this.publicClient.getChainId();
    if (id !== this.chain.id) throw new Error(`RPC is chain ${id}, expected ${this.profile.name} (${this.chain.id})`);
  }

  blockNumber(): Promise<bigint> {
    return this.publicClient.getBlockNumber();
  }

  taskCount(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.escrow, abi: escrowAbi, functionName: "taskCount" });
  }

  async getTask(taskId: bigint): Promise<OnchainTask> {
    const t = await this.publicClient.readContract({
      address: this.escrow,
      abi: escrowAbi,
      functionName: "getTask",
      args: [taskId],
    });
    return t as OnchainTask;
  }

  getActiveAgent(taskId: bigint): Promise<Address> {
    return this.publicClient.readContract({
      address: this.escrow,
      abi: escrowAbi,
      functionName: "getActiveAgent",
      args: [taskId],
    });
  }

  usdcBalance(address: Address): Promise<bigint> {
    if (!this.usdcAddress) throw new Error("USDC address is not configured");
    return this.publicClient.readContract({
      address: this.usdcAddress,
      abi: erc20TransferAbi,
      functionName: "balanceOf",
      args: [address],
    });
  }

  async transferUsdc(
    role: Role,
    to: Address,
    amount: bigint,
    onSubmitted?: (hash: Hex) => Promise<void>,
  ): Promise<Hex> {
    if (!this.usdcAddress) throw new Error("USDC address is not configured");
    const wallet = this.wallets[role];
    const { request } = await this.publicClient.simulateContract({
      account: wallet.account,
      address: this.usdcAddress,
      abi: erc20TransferAbi,
      functionName: "transfer",
      args: [to, amount],
    });
    const hash = await this.queueWrite(role, async () => {
      const tx = await wallet.writeContract(request);
      await onSubmitted?.(tx);
      return tx;
    });
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`USDC refund transfer reverted in tx ${hash}`);
    return hash;
  }

  /** Task ids announced by TaskCreated / TaskReassigned in [fromBlock, toBlock]. */
  async pollEvents(fromBlock: bigint, toBlock: bigint): Promise<{ created: bigint[]; reassigned: bigint[] }> {
    const logs = await this.publicClient.getContractEvents({
      address: this.escrow,
      abi: escrowAbi,
      fromBlock,
      toBlock,
    });
    const created: bigint[] = [];
    const reassigned: bigint[] = [];
    for (const log of logs) {
      if (log.eventName === "TaskCreated") created.push(log.args.taskId as bigint);
      else if (log.eventName === "TaskReassigned") reassigned.push(log.args.taskId as bigint);
    }
    return { created, reassigned };
  }

  account(role: Role) {
    return this.wallets[role].account;
  }

  private poolAddr: Address | null = null;
  async floatPool(): Promise<Address | null> {
    if (this.poolAddr) return this.poolAddr;
    const a = (await this.publicClient.readContract({ address: this.escrow, abi: escrowAbi, functionName: "floatPool" }).catch(() => null)) as Address | null;
    if (a && !/^0x0{40}$/i.test(a)) this.poolAddr = a;
    return this.poolAddr;
  }

  async isEscalated(taskId: bigint): Promise<boolean> {
    return (await this.publicClient.readContract({ address: this.escrow, abi: escrowAbi, functionName: "escalated", args: [taskId] })) as boolean;
  }

  private queueWrite(role: Role, write: () => Promise<Hex>): Promise<Hex> {
    const address = this.wallets[role].account.address.toLowerCase() as Address;
    const previous = this.writeQueues.get(address) ?? Promise.resolve();
    const operation = previous.then(() => this.writeWithRetry(role, write));
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.writeQueues.set(address, tail);
    void tail.then(() => {
      if (this.writeQueues.get(address) === tail) this.writeQueues.delete(address);
    });
    return operation;
  }

  private async writeWithRetry(role: Role, write: () => Promise<Hex>): Promise<Hex> {
    try {
      return await write();
    } catch (error) {
      if (!isNonceConflict(error)) throw error;
      const account = this.wallets[role].account;
      nonceManager.reset({ address: account.address, chainId: this.chain.id });
      return write();
    }
  }

  async openAdvanceOf(taskId: bigint): Promise<{ principal: bigint; fee: bigint; open: boolean } | null> {
    const pool = await this.floatPool();
    if (!pool) return null;
    const [principal, fee, open] = (await this.publicClient.readContract({ address: pool, abi: floatPoolAbi, functionName: "openAdvanceOf", args: [taskId] })) as [bigint, bigint, boolean];
    return { principal, fee, open };
  }

  async advanceStatus(taskId: bigint): Promise<number> {
    const pool = await this.floatPool();
    if (!pool) return 0;
    const r = (await this.publicClient.readContract({ address: pool, abi: floatPoolAbi, functionName: "advances", args: [taskId] })) as readonly unknown[];
    return Number(r[4]);
  }

  requestEscalation(role: Role, taskId: bigint, reason: string): Promise<Hex> {
    return this.send(role, "requestEscalation", [taskId, reason]);
  }

  private async send(role: Role, functionName: "sendHeartbeat" | "submitWork" | "requestEscalation", args: readonly unknown[]): Promise<Hex> {
    const wallet = this.wallets[role];
    // Simulate first so a zombie agent gets a clean NotActiveAgent / InvalidStatus error instead of burning gas.
    const { request } = await this.publicClient.simulateContract({
      account: wallet.account,
      address: this.escrow,
      abi: escrowAbi,
      functionName,
      args,
    } as never);
    const hash = await this.queueWrite(role, () => wallet.writeContract(request as never));
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted in tx ${hash}`);
    return hash;
  }

  sendHeartbeat(role: Role, taskId: bigint): Promise<Hex> {
    return this.send(role, "sendHeartbeat", [taskId]);
  }

  submitWork(role: Role, taskId: bigint, reportUri: string): Promise<Hex> {
    return this.send(role, "submitWork", [taskId, reportUri]);
  }
}
