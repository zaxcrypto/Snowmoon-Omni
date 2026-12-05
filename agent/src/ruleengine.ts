import { createPublicClient, createWalletClient, formatUnits, http, isAddress, parseAbi, parseUnits, getAddress, type Address, type Hex } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { dbQuery, dbExec, dbReady, kvGet, kvSet } from "./db.js";
import { resolveRecipient } from "./ens.js";
import { encodeCctpSpec, type CctpSplitLeg } from "./cctp.js";
import { NETWORK_PROFILE } from "./network.js";
import type { LineLevel } from "./indexer.js";
import type { NativeWallet } from "./nativewallet.js";

/**
 * "Set It & Forget It" autonomous rules engine.
 *
 * Trigger path (zero manual clicks): a USDC deposit lands in the owner's SnowMoon wallet on Base Sepolia
 * → the Reactive Network subscription (topic2-filtered per wallet) delivers the Transfer log to
 * SnowMoonRuleWatcher on Lasna → react() emits DepositSeen → this engine indexes the Lasna log,
 * verifies the real balance on-chain, and locks the escrow task itself. The normal task machinery then
 * runs the full pipeline — CRON failover + AI recovery + trustless auto-settlement included for free.
 */

export const RULE_WATCHER_ADDRESS = (process.env.RULE_WATCHER_ADDRESS || "0xfb4a932AcA48BA48e0E2ff6650d9360E68C92f48") as Address;

/** Per-origin-chain watcher deployments on Lasna — one SnowMoonRuleWatcher instance per watched chain. */
export interface ChainWatcher { address: Address; deployBlock: bigint; label: string; usdc: Address; rpc: string }
export const CHAIN_WATCHERS: Record<string, ChainWatcher> = {
  "base-sepolia": {
    address: RULE_WATCHER_ADDRESS,
    deployBlock: BigInt(process.env.RULE_WATCHER_DEPLOY_BLOCK || "9431999"),
    label: "Base Sepolia",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    rpc: process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org",
  },
  "unichain-sepolia": {
    address: (process.env.RULE_WATCHER_ADDRESS_UNI || "0x1907b016ea746141735aacbe4a21a4ad4c730c43") as Address,
    deployBlock: BigInt(process.env.RULE_WATCHER_UNI_DEPLOY_BLOCK || "9609300"),
    label: "Unichain Sepolia",
    usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F",
    rpc: process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org",
  },
};
const SOURCE_CHAINS = Object.keys(CHAIN_WATCHERS);
const WATCHDOG_FEE_RAW = 10_000n; // 0.01 USDC escrow budget
const CCTP_FEE_MARGIN_RAW = 5_000n; // 0.005 USDC headroom for the CCTP fast-finality fee
export const MIN_THRESHOLD_USDC = "0.5";

const watcherAbi = parseAbi([
  "function watched(address wallet) view returns (bool)",
  "function watchWallet(address wallet)",
  "event DepositSeen(address indexed wallet, uint256 amount, uint256 originTxHash, uint256 originBlockNumber)",
]);
const erc20BalanceAbi = parseAbi(["function balanceOf(address account) view returns (uint256)"]);

/** keccak256("Transfer(address,address,uint256)") — the ERC-20 transfer event signature. */
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Extracts the sender (topic_1 / `from`) of the USDC Transfer that deposited into `wallet`,
 * from a source-chain transaction receipt's logs. Returns null when no matching log exists —
 * callers must treat that as unverifiable, never as a match.
 * Pure and exported for tests.
 */
export function extractDepositSender(
  logs: readonly { address: string; topics: readonly string[] }[],
  usdc: string,
  wallet: string,
): Address | null {
  const wantTo = wallet.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  for (const log of logs) {
    if (log.address.toLowerCase() !== usdc.toLowerCase()) continue;
    if (!log.topics.length || log.topics[0]!.toLowerCase() !== TRANSFER_TOPIC) continue;
    const to = (log.topics[2] ?? "").toLowerCase().replace(/^0x/, "");
    if (to !== wantTo) continue;
    const from = (log.topics[1] ?? "").toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{64}$/.test(from)) continue;
    return getAddress(`0x${from.slice(24)}`);
  }
  return null;
}

/** Hybrid sender gate: no filter → any sender fires; filter set → exact (case-insensitive) match only. Pure and exported for tests. */
export function senderAllowed(senderFilter: string | null | undefined, from: string | null): boolean {
  if (!senderFilter) return true;
  if (!from) return false;
  return from.toLowerCase() === senderFilter.toLowerCase();
}

export interface AutomationRule {
  id: string;
  ownerWallet: Address;
  ownerAddress: Address;
  sourceChain: string;
  asset: string;
  triggerType: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount: string;
  actionType: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode: "EXCESS_ABOVE_THRESHOLD" | "FIXED_AMOUNT" | "FULL_BALANCE" | "DEPOSIT_AMOUNT";
  fixedAmount?: string;
  recipientInput: string;
  resolvedRecipient: Address;
  ensName?: string;
  mode: "ONE_TIME" | "RECURRING";
  cooldownSeconds: number;
  maxSingleTxCap: string;
  notifyTelegram: boolean;
  notifyEmail: boolean;
  status: "ACTIVE" | "PAUSED" | "TRIGGERED" | "COMPLETED";
  lastTriggeredAt?: string;
  lastTriggerTxHash?: string;
  lastTaskId?: string;
  executionCount: number;
  createdAt: string;
  /** Percentage-routed legs executed atomically by one escrow task. */
  splitLegs?: CctpSplitLeg[];
  /** Optional hybrid sender filter — when set, only deposits whose Transfer `from` matches fire the rule. */
  senderFilter?: Address;
  /** ENS the sender filter was written as, when the user named one (display only). */
  senderFilterEns?: string;
}

interface RuleRow {
  id: string; owner_wallet: string; owner_address: string; source_chain: string; asset: string;
  trigger_type: string; threshold_amount: string; action_type: string; amount_mode: string; fixed_amount: string | null;
  recipient_input: string; resolved_recipient: string; ens_name: string | null; mode: string;
  cooldown_seconds: number; max_single_tx_cap: string; status: string;
  notify_telegram?: boolean; notify_email?: boolean; split_legs?: string | null;
  sender_filter?: string | null; sender_filter_ens?: string | null;
  last_triggered_at: Date | null; last_trigger_tx_hash: string | null; last_task_id: string | null;
  execution_count: number; created_at: Date;
}

function rowToRule(r: RuleRow): AutomationRule {
  return {
    id: r.id,
    ownerWallet: getAddress(r.owner_wallet),
    ownerAddress: getAddress(r.owner_address),
    sourceChain: r.source_chain,
    asset: r.asset,
    triggerType: r.trigger_type as AutomationRule["triggerType"],
    thresholdAmount: r.threshold_amount,
    actionType: r.action_type as AutomationRule["actionType"],
    amountMode: r.amount_mode as AutomationRule["amountMode"],
    ...(r.fixed_amount ? { fixedAmount: r.fixed_amount } : {}),
    recipientInput: r.recipient_input,
    resolvedRecipient: getAddress(r.resolved_recipient),
    ...(r.ens_name ? { ensName: r.ens_name } : {}),
    mode: r.mode as AutomationRule["mode"],
    cooldownSeconds: r.cooldown_seconds,
    maxSingleTxCap: r.max_single_tx_cap,
    notifyTelegram: r.notify_telegram !== false,
    notifyEmail: r.notify_email !== false,
    status: r.status as AutomationRule["status"],
    ...(r.last_triggered_at ? { lastTriggeredAt: new Date(r.last_triggered_at).toISOString() } : {}),
    ...(r.last_trigger_tx_hash ? { lastTriggerTxHash: r.last_trigger_tx_hash } : {}),
    ...(r.last_task_id ? { lastTaskId: r.last_task_id } : {}),
    executionCount: r.execution_count,
    createdAt: new Date(r.created_at).toISOString(),
    ...(r.sender_filter ? { senderFilter: getAddress(r.sender_filter) } : {}),
    ...(r.sender_filter_ens ? { senderFilterEns: r.sender_filter_ens } : {}),
    ...(() => {
      if (!r.split_legs) return {};
      try {
        const legs = JSON.parse(r.split_legs) as CctpSplitLeg[];
        return Array.isArray(legs) && legs.length ? { splitLegs: legs } : {};
      } catch { return {}; }
    })(),
  };
}

export interface RuleEngineDeps {
  push: (level: LineLevel, text: string) => void;
  baseRpcUrl: string;
  lasnaRpcUrl: string;
  usdcAddress: Address;
  agents: { primary: Address; backup: Address };
  timers: { heartbeat: number; execution: number; review: number };
  lockTask: (
    owner: Address,
    wallet: NativeWallet,
    params: Record<string, unknown>,
    lockId: string,
    opts?: { automation?: boolean },
  ) => Promise<
    | { ok: true; taskId: string; txs: { approve: string; create: string }; duplicate?: boolean }
    | { ok: false; status: number; body: Record<string, unknown> }
  >;
  walletForOwner: (owner: Address) => Promise<NativeWallet | null>;
  spawnExecution: (taskId: bigint) => void;
  loadCheckpoint: (taskId: string) => Promise<{ stage?: string; settle?: { verified?: boolean } } | null>;
}

type RuleExecutedHook = (rule: AutomationRule, receipt: { taskId: string; stage: string; settled: boolean }) => void;
const executedHooks: RuleExecutedHook[] = [];
/** Phase-2-ready structured notification hook — read-only alerts (Telegram/Email) plug in here. */
export function onRuleExecuted(hook: RuleExecutedHook): void {
  executedHooks.push(hook);
}

function decimalValid(s: string): boolean {
  return /^\d+(\.\d{1,6})?$/.test(s) && Number(s) > 0;
}

export async function resolveSplitLegs(rawSplits: unknown, sourceChain: string): Promise<{ ok: true; legs: CctpSplitLeg[]; primaryRecipient: Address; primaryInput: string; primaryEns?: string } | { ok: false; error: string }> {
  if (!Array.isArray(rawSplits) || rawSplits.length < 2 || rawSplits.length > 8) {
    return { ok: false, error: "splits must contain 2-8 legs whose percentages total exactly 100" };
  }
  const opposite = sourceChain === "unichain-sepolia" ? "base-sepolia" : "unichain-sepolia";
  const validChains = [sourceChain, opposite];
  let total = 0;
  const legs: CctpSplitLeg[] = [];
  let primaryRecipient: Address | null = null;
  let primaryInput = "";
  let primaryEns: string | undefined;
  for (const [index, item] of rawSplits.entries()) {
    if (!item || typeof item !== "object") return { ok: false, error: `split leg ${index + 1} must be an object` };
    const j = item as Record<string, unknown>;
    const percent = typeof j.percent === "number" ? j.percent : typeof j.percent === "string" ? Number(j.percent) : NaN;
    const action = j.action === "RETAIN" || j.action === "DIRECT_TRANSFER" || j.action === "BRIDGE_AND_SEND" ? j.action : null;
    if (!action) return { ok: false, error: `split leg ${index + 1} action must be RETAIN, DIRECT_TRANSFER, or BRIDGE_AND_SEND` };
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return { ok: false, error: `split leg ${index + 1} percent must be > 0 and <= 100` };
    total += percent;
    const input = typeof j.recipientInput === "string" ? j.recipientInput.trim() : typeof j.recipient === "string" ? j.recipient.trim() : "";
    let leg: CctpSplitLeg;
    if (action === "RETAIN") {
      leg = { percent, action, dst: sourceChain as CctpSplitLeg["dst"] };
    } else {
      if (!input) return { ok: false, error: `split leg ${index + 1} requires recipientInput (0x address or ENS name)` };
      const resolved = await resolveRecipient(input);
      if (!resolved) return { ok: false, error: `split leg ${index + 1}: "${input}" is neither a valid 0x address nor an ENS name that resolves on Ethereum mainnet` };
      const rawDst = typeof j.dst === "string" ? j.dst.trim() : "";
      const dst = action === "BRIDGE_AND_SEND" ? (rawDst || opposite) : sourceChain;
      if (!validChains.includes(dst)) return { ok: false, error: `split leg ${index + 1} dst must be ${validChains.join(" or ")}` };
      leg = { percent, action, recipient: resolved.address, ...(resolved.ensName ? { ensName: resolved.ensName } : {}), dst: dst as CctpSplitLeg["dst"] };
      if (!primaryRecipient) {
        primaryRecipient = resolved.address;
        primaryInput = input;
        primaryEns = resolved.ensName;
      }
    }
    legs.push(leg);
  }
  if (Math.abs(total - 100) > 0.001) return { ok: false, error: `split percentages total ${total}%, they must total exactly 100%` };
  const bridgeRoutes = new Set(legs.filter((l) => l.action === "BRIDGE_AND_SEND").map((l) => `${sourceChain}->${l.dst}`));
  if (bridgeRoutes.size > 1) return { ok: false, error: "all BRIDGE_AND_SEND split legs must use the same destination route in one atomic workflow" };
  if (!primaryRecipient) return { ok: false, error: "at least one split leg must transfer or bridge to a recipient" };
  return { ok: true, legs, primaryRecipient, primaryInput, ...(primaryEns ? { primaryEns } : {}) };
}

export class RuleEngine {
  private readonly deps: RuleEngineDeps;
  private readonly baseClient;
  private readonly lasnaClient;
  private readonly adminWallet;
  private readonly adminAccount;
  private running = false;
  private processing = new Set<string>();

  constructor(deps: RuleEngineDeps, adminKey?: Hex) {
    this.deps = deps;
    this.baseClient = createPublicClient({ chain: NETWORK_PROFILE.chain, transport: http(deps.baseRpcUrl, { retryCount: 2, timeout: 15_000 }) });
    const lasnaChain = {
      id: NETWORK_PROFILE.reactiveChainId,
      name: "Reactive Lasna",
      nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 },
      rpcUrls: { default: { http: [deps.lasnaRpcUrl] } },
    } as const;
    this.lasnaClient = createPublicClient({ chain: lasnaChain, transport: http(deps.lasnaRpcUrl, { retryCount: 2, timeout: 15_000 }) });
    if (adminKey) {
      this.adminAccount = privateKeyToAccount(adminKey, { nonceManager });
      this.adminWallet = createWalletClient({ account: this.adminAccount, chain: lasnaChain, transport: http(deps.lasnaRpcUrl, { retryCount: 2, timeout: 15_000 }) });
    }
  }

  // ───────────────────────────── Rule CRUD ─────────────────────────────

  async createRule(owner: Address, raw: Record<string, unknown>): Promise<{ ok: true; rule: AutomationRule } | { ok: false; error: string }> {
    if (!dbReady()) return { ok: false, error: "rules database is not configured" };
    const wallet = await this.deps.walletForOwner(owner);
    if (!wallet) return { ok: false, error: "create your SnowMoon Wallet first" };

    const sourceChainRaw = typeof raw.sourceChain === "string" ? raw.sourceChain.trim() : "";
    if (sourceChainRaw && !SOURCE_CHAINS.includes(sourceChainRaw)) {
      return { ok: false, error: `sourceChain must be one of: ${SOURCE_CHAINS.join(", ")}` };
    }
    const sourceChain = SOURCE_CHAINS.includes(sourceChainRaw) ? sourceChainRaw : "base-sepolia";
    const notifyTelegram = raw.notifyTelegram !== false;
    const notifyEmail = raw.notifyEmail !== false;
    const watcher = CHAIN_WATCHERS[sourceChain]!;
    const triggerType = raw.triggerType === "INCOMING_TRANSFER_ABOVE" ? "INCOMING_TRANSFER_ABOVE" : "BALANCE_ABOVE";
    const actionType = raw.actionType === "DIRECT_TRANSFER" ? "DIRECT_TRANSFER" : "BRIDGE_AND_SEND";
    const amountMode = raw.amountMode === "FULL_BALANCE" ? "FULL_BALANCE" : raw.amountMode === "FIXED_AMOUNT" ? "FIXED_AMOUNT" : raw.amountMode === "DEPOSIT_AMOUNT" ? "DEPOSIT_AMOUNT" : "EXCESS_ABOVE_THRESHOLD";
    const mode = raw.mode === "RECURRING" ? "RECURRING" : "ONE_TIME";
    const thresholdAmount = typeof raw.thresholdAmount === "string" ? raw.thresholdAmount.trim() : "";
    const fixedAmount = typeof raw.fixedAmount === "string" ? raw.fixedAmount.trim() : "";
    // cap defaults to the requested transfer amount (never below it): a "bridge 25 USDC" rule must be able to move 25 USDC
    const capFloor = amountMode === "FIXED_AMOUNT" && decimalValid(fixedAmount) ? fixedAmount : thresholdAmount;
    const providedCap = typeof raw.maxSingleTxCap === "string" && raw.maxSingleTxCap.trim() ? raw.maxSingleTxCap.trim() : "";
    const maxSingleTxCap = providedCap && decimalValid(providedCap) && Number(providedCap) >= Number(capFloor) ? providedCap : capFloor;
    const cooldownSeconds = typeof raw.cooldownSeconds === "number" && Number.isFinite(raw.cooldownSeconds)
      ? Math.max(60, Math.min(86_400, Math.floor(raw.cooldownSeconds)))
      : 3600;
    let recipientInput = typeof raw.recipientInput === "string" ? raw.recipientInput.trim() : "";

    if (!decimalValid(thresholdAmount) || Number(thresholdAmount) < Number(MIN_THRESHOLD_USDC)) {
      return { ok: false, error: `thresholdAmount must be a positive decimal of at least ${MIN_THRESHOLD_USDC} USDC` };
    }
    if (amountMode === "FIXED_AMOUNT" && !decimalValid(fixedAmount)) {
      return { ok: false, error: "fixedAmount must be a positive decimal string for FIXED_AMOUNT rules" };
    }
    if (amountMode === "DEPOSIT_AMOUNT" && triggerType !== "INCOMING_TRANSFER_ABOVE") {
      return { ok: false, error: "DEPOSIT_AMOUNT rules must use triggerType INCOMING_TRANSFER_ABOVE" };
    }
    if (!decimalValid(maxSingleTxCap)) return { ok: false, error: "maxSingleTxCap must be a positive decimal string" };

    let splitLegs: CctpSplitLeg[] | undefined;
    let primaryEns: string | undefined;
    let resolvedRecipient: Address | null = null;
    if (raw.splits !== undefined || raw.splitLegs !== undefined) {
      const plan = await resolveSplitLegs(raw.splits ?? raw.splitLegs, sourceChain);
      if (!plan.ok) return { ok: false, error: plan.error };
      splitLegs = plan.legs;
      resolvedRecipient = plan.primaryRecipient;
      recipientInput = recipientInput || plan.primaryInput;
      primaryEns = plan.primaryEns;
    } else {
      if (!recipientInput) return { ok: false, error: "recipientInput is required (0x address or ENS name)" };
      const single = await resolveRecipient(recipientInput);
      if (!single) {
        return { ok: false, error: `"${recipientInput}" is neither a valid 0x address nor an ENS name that resolves on Ethereum mainnet` };
      }
      resolvedRecipient = single.address;
      primaryEns = single.ensName;
    }
    const resolved = { address: resolvedRecipient!, ...(primaryEns ? { ensName: primaryEns } : {}) };

    // Hybrid sender filter: absent/null → any deposit sender fires the rule; present → only deposits
    // whose Transfer `from` matches. Accepts a 0x address or an ENS name resolved on Ethereum mainnet.
    let senderFilter: Address | null = null;
    let senderFilterEns: string | null = null;
    const senderRaw = typeof raw.senderFilter === "string" ? raw.senderFilter.trim() : "";
    if (senderRaw) {
      const senderResolved = await resolveRecipient(senderRaw);
      if (!senderResolved) {
        return { ok: false, error: `senderFilter "${senderRaw}" is neither a valid 0x address nor an ENS name that resolves on Ethereum mainnet` };
      }
      senderFilter = senderResolved.address;
      senderFilterEns = senderResolved.ensName ?? null;
    }

    const id = `rule_${randomBytes(8).toString("hex")}`;
    await dbExec(
      `insert into automation_rules (id, owner_wallet, owner_address, source_chain, asset, trigger_type, threshold_amount,
         action_type, amount_mode, fixed_amount, recipient_input, resolved_recipient, ens_name, mode, cooldown_seconds,
         max_single_tx_cap, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        id, wallet.address.toLowerCase(), owner.toLowerCase(), sourceChain, "USDC", triggerType, thresholdAmount,
        actionType, amountMode, fixedAmount || null, recipientInput, resolved.address.toLowerCase(), resolved.ensName ?? null,
        mode, cooldownSeconds, maxSingleTxCap, "ACTIVE",
      ],
    );
    await dbExec(`update automation_rules set notify_telegram = $1, notify_email = $2 where id = $3`, [notifyTelegram, notifyEmail, id]);
    if (splitLegs) await dbExec(`update automation_rules set split_legs = $1 where id = $2`, [JSON.stringify(splitLegs), id]);
    if (senderFilter) await dbExec(`update automation_rules set sender_filter = $1, sender_filter_ens = $2 where id = $3`, [senderFilter.toLowerCase(), senderFilterEns, id]);
    const rule: AutomationRule = {
      id, ownerWallet: wallet.address, ownerAddress: owner, sourceChain, asset: "USDC",
      triggerType, thresholdAmount, actionType, amountMode, ...(fixedAmount ? { fixedAmount } : {}),
      recipientInput, resolvedRecipient: resolved.address, ...(resolved.ensName ? { ensName: resolved.ensName } : {}),
      mode, cooldownSeconds, maxSingleTxCap, notifyTelegram, notifyEmail, status: "ACTIVE", executionCount: 0, createdAt: new Date().toISOString(),
      ...(splitLegs ? { splitLegs } : {}),
      ...(senderFilter ? { senderFilter } : {}),
      ...(senderFilterEns ? { senderFilterEns } : {}),
    };
    const actionSummary = splitLegs
      ? `split atomically: ${splitLegs.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retain" : leg.action === "DIRECT_TRANSFER" ? "transfer" : "bridge"}${leg.ensName ? ` to ${leg.ensName}` : leg.recipient ? ` to ${leg.recipient.slice(0, 8)}…` : ""}`).join(" · ")}`
      : `${actionType === "BRIDGE_AND_SEND" ? "bridge" : "transfer"} to ${resolved.ensName ?? resolved.address.slice(0, 10) + "…"}`;
    this.deps.push("ok", `Automation rule ${id} armed: when ${wallet.address.slice(0, 8)}… ${watcher.label} USDC passes ${thresholdAmount} → ${actionSummary} (${mode === "ONE_TIME" ? "one-time" : "recurring"}, cap ${maxSingleTxCap} USDC)`);
    void this.ensureWatched(wallet.address, sourceChain).catch(() => {});
    return { ok: true, rule };
  }

  async listRules(owner: Address): Promise<AutomationRule[]> {
    const rows = await dbQuery<RuleRow>(
      `select * from automation_rules where owner_address = $1 order by created_at desc`, [owner.toLowerCase()],
    );
    return rows.map(rowToRule);
  }

  async getRule(id: string): Promise<AutomationRule | null> {
    const rows = await dbQuery<RuleRow>(`select * from automation_rules where id = $1`, [id]);
    return rows.length ? rowToRule(rows[0]!) : null;
  }

  async setRulePaused(id: string, owner: Address, paused: boolean): Promise<{ ok: boolean; error?: string }> {
    const rule = await this.getRule(id);
    if (!rule || rule.ownerAddress.toLowerCase() !== owner.toLowerCase()) return { ok: false, error: "unknown rule" };
    if (rule.status === "COMPLETED") return { ok: false, error: "a completed one-time rule cannot be changed" };
    const next = paused ? "PAUSED" : "ACTIVE";
    await dbExec(`update automation_rules set status = $1 where id = $2`, [next, id]);
    this.deps.push("info", `Automation rule ${id} ${paused ? "paused" : "resumed"} by the owner`);
    return { ok: true };
  }

  async deleteRule(id: string, owner: Address): Promise<{ ok: boolean; error?: string }> {
    const rule = await this.getRule(id);
    if (!rule || rule.ownerAddress.toLowerCase() !== owner.toLowerCase()) return { ok: false, error: "unknown rule" };
    await dbExec(`delete from automation_rules where id = $1`, [id]);
    this.deps.push("info", `Automation rule ${id} deleted`);
    return { ok: true };
  }

  // ─────────────────────── Watcher subscription care ───────────────────────

  /** Ensure the Lasna watcher contract subscribes to deposits into `wallet` (idempotent). */
  async ensureWatched(wallet: Address, chainKey = "base-sepolia"): Promise<void> {
    if (!this.adminWallet || !this.adminAccount) return;
    const watcher = CHAIN_WATCHERS[chainKey];
    if (!watcher) return;
    try {
      const isWatched = await this.lasnaClient.readContract({
        address: watcher.address, abi: watcherAbi, functionName: "watched", args: [wallet],
      }) as boolean;
      if (isWatched) return;
      const hash = await this.adminWallet.writeContract({
        account: this.adminAccount,
        address: watcher.address,
        abi: watcherAbi,
        functionName: "watchWallet",
        args: [wallet],
        // Lasna nodes reject zero-tip transactions ("gas tip cap 0, minimum needed 1") yet report
        // maxPriorityFeePerGas=0 in fee estimation — pin a minimal nonzero tip explicitly.
        maxPriorityFeePerGas: 1_000_000_000n,
      });
      const receipt = await this.lasnaClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (receipt.status === "success") {
        this.deps.push("reactive", `Rule watcher on Lasna now subscribed to ${watcher.label} USDC deposits into ${wallet.slice(0, 8)}…${wallet.slice(-4)} (tx ${hash}) — Reactive Network will pick up every incoming transfer autonomously`);
      } else {
        this.deps.push("warn", `Rule watcher watchWallet tx ${hash} reverted on Lasna — rule triggers will not fire until it succeeds`);
      }
    } catch (e) {
      this.deps.push("warn", `Rule watcher subscription failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 140)}`);
    }
  }

  // ─────────────────────────── Lasna event loop ───────────────────────────

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop().catch(() => {});
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.scanOnce();
        await this.trackTriggeredRules();
      } catch { /* keep the loop alive; next tick retries */ }
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }

  private lastWatchSweep = 0;

  /** Re-arm watcher subscriptions for ACTIVE rules whose wallets never got subscribed (self-healing). */
  private async sweepWatched(): Promise<void> {
    if (!this.adminWallet || Date.now() - this.lastWatchSweep < 60_000) return;
    this.lastWatchSweep = Date.now();
    try {
      const rows = await dbQuery<{ owner_wallet: string; source_chain: string }>(`select distinct owner_wallet, source_chain from automation_rules where status in ('ACTIVE','PAUSED')`);
      for (const row of rows) {
        await this.ensureWatched(row.owner_wallet as Address, row.source_chain).catch(() => {});
      }
    } catch { /* next sweep retries */ }
  }

  private async scanOnce(): Promise<void> {
    void this.sweepWatched().catch(() => {});
    const latest = await this.lasnaClient.getBlockNumber();
    for (const [chainKey, watcher] of Object.entries(CHAIN_WATCHERS)) {
      // Per-chain fault isolation: one chain's scan failure must never starve the others.
      try {
        const cursorKey = `rules:lasna:cursor:${chainKey}`;
        const cursorRaw = await kvGet(cursorKey);
        // A brand-new watcher has no history before its deployment — start at the tip when no deploy block is known.
        const cursor = cursorRaw ? BigInt(cursorRaw) : (watcher.deployBlock > 0n ? watcher.deployBlock : latest);
        if (latest <= cursor) {
          if (!cursorRaw) await kvSet(cursorKey, cursor.toString()).catch(() => {});
          continue;
        }
        const to = cursor + 4_999n < latest ? cursor + 4_999n : latest;
        const logs = await this.lasnaClient.getContractEvents({
          address: watcher.address,
          abi: watcherAbi,
          eventName: "DepositSeen",
          fromBlock: cursor + 1n,
          toBlock: to,
        });
        for (const log of logs) {
          const args = log.args as { wallet?: Address; amount?: bigint; originTxHash?: bigint; originBlockNumber?: bigint };
          if (!args.wallet || args.amount === undefined || args.originTxHash === undefined) continue;
          const txHash = `0x${args.originTxHash.toString(16).padStart(64, "0")}` as Hex;
          await this.processDeposit(args.wallet, args.amount, txHash, args.originBlockNumber ?? 0n, log.transactionHash as Hex | undefined, chainKey);
        }
        await kvSet(cursorKey, to.toString());
      } catch (e) {
        this.deps.push("warn", `rules scan (${chainKey}) error: ${(e instanceof Error ? e.message : String(e)).slice(0, 140)}`);
      }
    }
  }

  // ───────────────────────── Trigger processing ─────────────────────────

  private async processDeposit(wallet: Address, amountRaw: bigint, txHash: Hex, blockNumber: bigint, lasnaTx?: Hex, chainKey = "base-sepolia"): Promise<void> {
    const rows = await dbQuery<RuleRow>(
      `select * from automation_rules where owner_wallet = $1 and status = 'ACTIVE' and source_chain = $2`, [wallet.toLowerCase(), chainKey],
    );
    if (!rows.length) return;
    for (const row of rows) {
      const rule = rowToRule(row);
      const dedupeKey = `${rule.id}:${txHash}`;
      if (this.processing.has(dedupeKey)) continue;
      this.processing.add(dedupeKey);
      void this.fireRule(rule, amountRaw, txHash, blockNumber, lasnaTx)
        .catch((e) => this.deps.push("warn", `rule ${rule.id} trigger errored: ${(e instanceof Error ? e.message : String(e)).slice(0, 140)}`))
        .finally(() => this.processing.delete(dedupeKey));
    }
  }

  private readonly chainClients = new Map<string, ReturnType<typeof createPublicClient>>();

  private chainClient(chainKey: string) {
    let c = this.chainClients.get(chainKey);
    if (!c) {
      const w = CHAIN_WATCHERS[chainKey];
      if (!w) return this.baseClient;
      c = createPublicClient({ transport: http(w.rpc, { retryCount: 2, timeout: 15_000 }) });
      this.chainClients.set(chainKey, c);
    }
    return c;
  }

  private async fireRule(rule: AutomationRule, depositRaw: bigint, txHash: Hex, blockNumber: bigint, lasnaTx?: Hex): Promise<void> {
    // Strict idempotency: the (rule_id, trigger_tx_hash) unique constraint is the single-fire guarantee.
    const runId = `run_${randomBytes(8).toString("hex")}`;
    const inserted = await dbExec(
      `insert into automation_runs (id, rule_id, trigger_tx_hash, trigger_amount, balance_seen, exec_amount, status, lasna_tx_hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (rule_id, trigger_tx_hash) do nothing`,
      [runId, rule.id, txHash, formatUnits(depositRaw, 6), "0", "0", "EVALUATING", lasnaTx ?? null],
    );
    if (!inserted) return; // already fired (or firing) for this exact deposit

    try {
      // Real on-chain balance check — never trust the event amount alone.
      const watcher = CHAIN_WATCHERS[rule.sourceChain] ?? CHAIN_WATCHERS["base-sepolia"]!;
      const balanceRaw = await this.chainClient(rule.sourceChain).readContract({
        address: watcher.usdc, abi: erc20BalanceAbi, functionName: "balanceOf", args: [rule.ownerWallet],
      }) as bigint;
      const thresholdRaw = parseUnits(rule.thresholdAmount, 6);

      const triggerHit = rule.triggerType === "INCOMING_TRANSFER_ABOVE"
        ? depositRaw >= thresholdRaw
        : balanceRaw >= thresholdRaw;
      if (!triggerHit) {
        await dbExec(`update automation_runs set status = $1, balance_seen = $2 where id = $3`, ["SKIPPED_BELOW_THRESHOLD", formatUnits(balanceRaw, 6), runId]);
        return;
      }

      // Hybrid sender filter: when armed, verify the deposit's actual `from` (topic_1 of the USDC
      // Transfer log in the origin transaction) before anything moves. Unverifiable ≠ matching —
      // a rule with a sender filter never fires on a deposit whose sender cannot be proven.
      if (rule.senderFilter) {
        let from: Address | null = null;
        try {
          const receipt = await this.chainClient(rule.sourceChain).getTransactionReceipt({ hash: txHash });
          if (receipt) from = extractDepositSender(receipt.logs, watcher.usdc, rule.ownerWallet);
        } catch { /* treated as unverifiable below */ }
        if (!senderAllowed(rule.senderFilter, from)) {
          const reason = from ? `sender ${from.slice(0, 10)}… ≠ filter ${rule.senderFilter.slice(0, 10)}…` : "deposit sender could not be verified on-chain";
          await dbExec(`update automation_runs set status = $1, balance_seen = $2 where id = $3`, ["SKIPPED_SENDER", formatUnits(balanceRaw, 6), runId]);
          this.deps.push("info", `rule ${rule.id}: deposit ignored — ${reason} — no funds moved`);
          return;
        }
      }

      // Cooldown enforcement.
      if (rule.lastTriggeredAt && Date.now() - Date.parse(rule.lastTriggeredAt) < rule.cooldownSeconds * 1000) {
        await dbExec(`update automation_runs set status = $1, balance_seen = $2 where id = $3`, ["SKIPPED_COOLDOWN", formatUnits(balanceRaw, 6), runId]);
        this.deps.push("info", `rule ${rule.id}: deposit seen but cooldown active (${rule.cooldownSeconds}s) — skipped without moving funds`);
        return;
      }

      // Execution amount per mode, hard-capped. A FIXED_AMOUNT above the safety cap is a
      // misconfiguration — the run is blocked outright (never silently sends a different amount).
      // Dynamic modes (EXCESS/FULL) are clamped down to the cap instead.
      const capRaw = parseUnits(rule.maxSingleTxCap, 6);
      let execRaw: bigint;
      if (rule.amountMode === "FIXED_AMOUNT") {
        execRaw = parseUnits(rule.fixedAmount!, 6);
        if (execRaw > capRaw) {
          await dbExec(`update automation_runs set status = $1, balance_seen = $2 where id = $3`, ["BLOCKED_CAP", formatUnits(balanceRaw, 6), runId]);
          this.deps.push("warn", `rule ${rule.id} BLOCKED by maxSingleTxCap: fixed amount ${rule.fixedAmount} USDC exceeds cap ${rule.maxSingleTxCap} USDC — no funds moved. Lower the fixed amount or raise the cap.`);
          return;
        }
      }
      else if (rule.amountMode === "FULL_BALANCE") execRaw = balanceRaw - WATCHDOG_FEE_RAW - CCTP_FEE_MARGIN_RAW;
      else if (rule.amountMode === "DEPOSIT_AMOUNT") execRaw = depositRaw;
      else execRaw = balanceRaw - thresholdRaw; // EXCESS_ABOVE_THRESHOLD
      if (execRaw > capRaw) execRaw = capRaw;
      const totalNeed = execRaw + WATCHDOG_FEE_RAW + CCTP_FEE_MARGIN_RAW;
      if (execRaw <= 0n || balanceRaw < totalNeed) {
        await dbExec(`update automation_runs set status = $1, balance_seen = $2 where id = $3`, ["SKIPPED_INSUFFICIENT", formatUnits(balanceRaw, 6), runId]);
        this.deps.push("info", `rule ${rule.id}: balance ${formatUnits(balanceRaw, 6)} USDC does not cover execution amount + watchdog fee — skipped without moving funds`);
        return;
      }

      const execAmount = formatUnits(execRaw, 6);
      await dbExec(`update automation_runs set balance_seen = $1, exec_amount = $2, status = $3 where id = $4`,
        [formatUnits(balanceRaw, 6), execAmount, "FIRING", runId]);
      const triggerAction = rule.splitLegs?.length
        ? `split ${execAmount} USDC atomically across ${rule.splitLegs.length} legs (${rule.splitLegs.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retain" : leg.action === "DIRECT_TRANSFER" ? "direct" : "bridge"}`).join(" · ")})`
        : rule.actionType === "BRIDGE_AND_SEND" ? `bridge ${execAmount} USDC to Unichain Sepolia` : `transfer ${execAmount} USDC`;
      this.deps.push("reactive",
        `Reactive rule trigger: deposit ${formatUnits(depositRaw, 6)} USDC into ${rule.ownerWallet.slice(0, 8)}… (${watcher.label} tx ${txHash.slice(0, 14)}… block ${blockNumber}) picked up on Lasna → rule ${rule.id} firing autonomously: ${triggerAction}${rule.splitLegs?.length ? "" : ` for ${rule.ensName ?? rule.resolvedRecipient.slice(0, 10) + "…"}`}`);

      const owner = rule.ownerAddress;
      const wallet = await this.deps.walletForOwner(owner);
      if (!wallet) throw new Error("owner wallet vault lookup failed");
      const firstBridgeDst = rule.splitLegs?.find((leg) => leg.action === "BRIDGE_AND_SEND")?.dst;
      const spec = {
        v: 1 as const,
        mode: rule.actionType === "DIRECT_TRANSFER" ? "DIRECT_TRANSFER" as const : "CROSS_CHAIN_BRIDGE" as const,
        src: rule.sourceChain as "base-sepolia" | "unichain-sepolia",
        dst: (firstBridgeDst ?? (rule.actionType === "DIRECT_TRANSFER" ? rule.sourceChain : rule.sourceChain === "base-sepolia" ? "unichain-sepolia" : "base-sepolia")) as "base-sepolia" | "unichain-sepolia",
        amount: execAmount,
        recipient: rule.resolvedRecipient,
        ...(rule.splitLegs?.length ? { splitLegs: rule.splitLegs } : {}),
      };
      const target = encodeCctpSpec(spec);
      const lockId = `rule-${rule.id}-${txHash.slice(2, 18)}`;
      const result = await this.deps.lockTask(owner, wallet, {
        primary: this.deps.agents.primary,
        backup: this.deps.agents.backup,
        amount: WATCHDOG_FEE_RAW.toString(),
        heartbeat: String(this.deps.timers.heartbeat),
        execution: String(this.deps.timers.execution),
        review: String(this.deps.timers.review),
        target,
      }, lockId, { automation: true });
      if (!result.ok) throw new Error(String(result.body.error ?? "lock failed").slice(0, 200));

      await dbExec(`update automation_runs set status = $1, task_id = $2 where id = $3`, ["FIRED", result.taskId, runId]);
      await dbExec(
        `update automation_rules set status = $1, last_triggered_at = now(), last_trigger_tx_hash = $2, last_task_id = $3, execution_count = execution_count + 1 where id = $4`,
        [rule.mode === "ONE_TIME" ? "TRIGGERED" : "ACTIVE", txHash, result.taskId, rule.id],
      );
      this.deps.push("ok", `rule ${rule.id} fired — escrow task #${result.taskId} locked autonomously (zero manual clicks); the standard pipeline (CCTP V2 + CRON failover + AI recovery + trustless settlement) is now executing`);
      this.deps.spawnExecution(BigInt(result.taskId));
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 240);
      await dbExec(`update automation_runs set status = $1, error = $2 where id = $3`, ["ERROR", message, runId]);
      this.deps.push("alert", `rule ${rule.id} trigger failed before locking: ${message} — no funds moved`);
    }
  }

  /**
   * Completion tracking for every fired rule task. ONE_TIME rules move TRIGGERED → COMPLETED;
   * RECURRING rules stay ACTIVE so they keep watching, but their run row still transitions
   * FIRED → COMPLETED exactly once — that transition is what fires the receipt hooks, so
   * recurring executions deliver Telegram/Email receipts just like one-time ones.
   */
  private async trackTriggeredRules(): Promise<void> {
    const rows = await dbQuery<RuleRow & { run_id: string; run_task_id: string | null }>(
      `select ar.*, r.id as run_id, r.task_id as run_task_id
       from automation_rules ar
       join automation_runs r on r.rule_id = ar.id and r.task_id = ar.last_task_id
       where ar.last_task_id is not null and r.status = 'FIRED'`,
    );
    for (const row of rows) {
      const cp = await this.deps.loadCheckpoint(row.last_task_id!).catch(() => null);
      if (!cp || cp.stage !== "DELIVERY_VERIFIED") continue;
      const settled = Boolean(cp.settle?.verified);
      await dbExec(`update automation_runs set status = 'COMPLETED' where id = $1`, [row.run_id]);
      if (row.status === "TRIGGERED") {
        await dbExec(`update automation_rules set status = 'COMPLETED' where id = $1`, [row.id]);
      }
      const rule = rowToRule(row);
      this.deps.push("ok", `Automation rule ${row.id} run COMPLETED: task #${row.last_task_id} delivered${settled ? " and trustlessly settled" : ""} on-chain — set-it-and-forget-it loop closed autonomously${row.status === "ACTIVE" ? " (recurring rule re-armed for the next deposit)" : ""}`);
      for (const hook of executedHooks) {
        try { hook(rule, { taskId: row.last_task_id!, stage: cp.stage, settled }); } catch { /* hooks never break the engine */ }
      }
    }
  }
}

const balanceClients = new Map<string, ReturnType<typeof createPublicClient>>();
/** Live USDC balance of `address` on any rule-supported source chain (base or unichain). */
export async function usdcBalanceForChain(chainKey: string, address: Address): Promise<bigint> {
  const w = CHAIN_WATCHERS[chainKey] ?? CHAIN_WATCHERS["base-sepolia"]!;
  let c = balanceClients.get(w.label);
  if (!c) {
    c = createPublicClient({ transport: http(w.rpc, { retryCount: 2, timeout: 15_000 }) });
    balanceClients.set(w.label, c);
  }
  return c.readContract({ address: w.usdc, abi: erc20BalanceAbi, functionName: "balanceOf", args: [address] }) as Promise<bigint>;
}

/** Public shape returned to UI/MCP with live balance context. */
export async function ruleWithLiveState(rule: AutomationRule, balanceRaw: bigint): Promise<Record<string, unknown>> {
  const thresholdRaw = parseUnits(rule.thresholdAmount, 6);
  const progress = thresholdRaw > 0n ? Math.min(100, Number((balanceRaw * 1000n) / thresholdRaw) / 10) : 0;
  return {
    ...rule,
    liveBalance: formatUnits(balanceRaw, 6),
    progressPct: progress,
  };
}
