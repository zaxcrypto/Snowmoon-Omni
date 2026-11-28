import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { NETWORK_PROFILE } from "./network.js";
import { escrowAbi } from "./chainClient.js";
import type { LineLevel } from "./indexer.js";

/**
 * Testnet-only automatic Primary Agent revival.
 *
 * Hard rules:
 * - Active ONLY on Base Sepolia (`NETWORK_PROFILE.name === "base-sepolia"`, chain 84532).
 *   Mainnet stays strictly manual admin-signature only — this module is inert there by construction.
 * - The admin key comes from TESTNET_ESCROW_ADMIN_PRIVATE_KEY and is verified against the escrow's
 *   on-chain `admin()` before any transaction is ever sent; a mismatch disables the module.
 * - Every revive is verified on-chain (receipt status + quarantined flag re-read) before it is logged.
 */

type PushFn = (level: LineLevel, line: string) => void;

class AutoReviver {
  private readonly account;
  private readonly wallet;
  private readonly client;
  private readonly escrow: Address;
  private readonly primary: Address;
  private readonly push: PushFn;
  private adminChecked = false;
  private adminMatches = false;
  private inflight: Promise<boolean> | null = null;

  constructor(key: Hex, deps: { escrow: Address; primary: Address; rpcUrl: string; push: PushFn }) {
    this.account = privateKeyToAccount(key, { nonceManager });
    const transport = http(deps.rpcUrl, { retryCount: 3, timeout: 20_000 });
    this.wallet = createWalletClient({ account: this.account, chain: NETWORK_PROFILE.chain, transport });
    this.client = createPublicClient({ chain: NETWORK_PROFILE.chain, transport });
    this.escrow = deps.escrow;
    this.primary = deps.primary;
    this.push = deps.push;
  }

  private async verifyAdminMatches(): Promise<boolean> {
    if (this.adminChecked) return this.adminMatches;
    this.adminChecked = true;
    try {
      const admin = await this.client.readContract({
        address: this.escrow, abi: escrowAbi, functionName: "admin",
      }) as Address;
      this.adminMatches = admin.toLowerCase() === this.account.address.toLowerCase();
      if (!this.adminMatches) {
        this.push("warn", `Auto-revive disabled: TESTNET_ESCROW_ADMIN_PRIVATE_KEY wallet ${this.account.address.slice(0, 8)}… does not match on-chain escrow admin ${admin.slice(0, 8)}… — manual revive only`);
      }
    } catch {
      this.adminChecked = false; // retry on next invocation
    }
    return this.adminMatches;
  }

  private async isPrimaryQuarantined(): Promise<boolean> {
    try {
      return await this.client.readContract({
        address: this.escrow, abi: escrowAbi, functionName: "quarantined", args: [this.primary],
      }) as boolean;
    } catch {
      return false;
    }
  }

  /** Revive the Primary if quarantined. Returns true only when a revive tx confirmed on-chain. */
  async reviveIfNeeded(trigger: string): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const run = (async (): Promise<boolean> => {
      try {
        if (!(await this.verifyAdminMatches())) return false;
        if (!(await this.isPrimaryQuarantined())) return false;
        this.push("reactive", `Auto-revive: Primary Agent is quarantined on-chain — testnet admin key reviving automatically (${trigger})…`);
        const { request } = await this.client.simulateContract({
          account: this.account,
          address: this.escrow,
          abi: escrowAbi,
          functionName: "reviveAgent",
          args: [this.primary],
        });
        const hash = await this.wallet.writeContract(request);
        const receipt = await this.client.waitForTransactionReceipt({ hash, timeout: 60_000 });
        if (receipt.status !== "success") {
          this.push("alert", `Auto-revive transaction ${hash} reverted on-chain — manual admin revive still available in the web app`);
          return false;
        }
        if (await this.isPrimaryQuarantined()) {
          this.push("alert", `Auto-revive tx ${hash} mined but the quarantine flag is still set — manual admin revive required`);
          return false;
        }
        this.push("ok", `Auto-revive confirmed on-chain: reviveAgent tx ${hash} (block ${receipt.blockNumber}) — Primary Agent active for the next task, no manual signature needed`);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.push("alert", `Auto-revive failed (${message.slice(0, 140)}) — manual admin revive still available in the web app`);
        return false;
      } finally {
        this.inflight = null;
      }
    })();
    this.inflight = run;
    return run;
  }
}

let reviver: AutoReviver | null = null;
let disabledReason: string | null = null;

function normalizeKey(raw: string): Hex | null {
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  return /^0x[0-9a-fA-F]{64}$/.test(key) ? (key as Hex) : null;
}

export function initAutoRevive(deps: {
  escrow: Address;
  primary: Address;
  rpcUrl: string;
  push: PushFn;
}): { enabled: boolean; reason?: string } {
  if (NETWORK_PROFILE.name !== "base-sepolia" || NETWORK_PROFILE.chainId !== 84532) {
    disabledReason = "mainnet profile — automatic revival is testnet-only; admin signature stays manual";
    reviver = null;
    return { enabled: false, reason: disabledReason };
  }
  const raw = (process.env.TESTNET_ESCROW_ADMIN_PRIVATE_KEY ?? "").trim();
  if (!raw) {
    disabledReason = "TESTNET_ESCROW_ADMIN_PRIVATE_KEY not configured — manual admin revive only";
    reviver = null;
    return { enabled: false, reason: disabledReason };
  }
  const key = normalizeKey(raw);
  if (!key) {
    disabledReason = "TESTNET_ESCROW_ADMIN_PRIVATE_KEY is not a valid 32-byte hex key — auto-revive disabled";
    reviver = null;
    return { enabled: false, reason: disabledReason };
  }
  reviver = new AutoReviver(key, deps);
  disabledReason = null;
  return { enabled: true };
}

export function autoReviveStatus(): { enabled: boolean; reason?: string } {
  return reviver ? { enabled: true } : { enabled: false, reason: disabledReason ?? "not initialised" };
}

/**
 * Revive the Primary Agent on-chain if it is quarantined. No-ops (returns false) when the module
 * is disabled, the key does not match the admin, or the primary is not quarantined. Concurrent
 * callers share one in-flight transaction. Returns true when a revive transaction confirmed.
 */
export async function autoRevivePrimaryIfNeeded(trigger: string): Promise<boolean> {
  if (!reviver) return false;
  return reviver.reviveIfNeeded(trigger);
}

const POST_SETTLE_DELAY_MS = 30_000;

/**
 * Schedule the automatic revive 30 seconds after a failover task settles — the quarantine state
 * stays genuinely recorded on-chain and visible in the receipt/trace, then resets before the next task.
 */
export function schedulePostSettlementRevive(taskId: string, hadFailover: boolean): void {
  if (!reviver || !hadFailover) return;
  const timer = setTimeout(() => {
    void autoRevivePrimaryIfNeeded(`30s after failover task #${taskId} settled`).catch(() => {});
  }, POST_SETTLE_DELAY_MS);
  timer.unref?.();
}
