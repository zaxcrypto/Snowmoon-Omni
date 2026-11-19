"use client";

import { useState } from "react";
import { isAddress, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { escrowAbi, usdcAbi } from "@/lib/abi";
import {
  BACKUP_AGENT,
  BASE_LABEL,
  BASE_SEPOLIA_ID,
  BUDGET_PRESETS,
  ESCROW_ADDRESS,
  PRIMARY_AGENT,
  SAMPLE_CONTRACT,
  TIERS,
  IS_MAINNET,
  TIMER_PRESETS,
  USDC_ADDRESS,
  USDC_DECIMALS,
  tierIndexForBudget,
  type TimerPreset,
} from "@/lib/config";
import { formatUsdc } from "@/lib/format";
import { useAgentStatus, useTx, useUsdc } from "@/lib/hooks";

export function CreateAuditPanel() {
  const { isConnected, chainId } = useAccount();
  const { data: usdc } = useUsdc();
  const { data: agent } = useAgentStatus();
  const tx = useTx();

  const [code, setCode] = useState(SAMPLE_CONTRACT);
  const [primaryInput, setPrimaryInput] = useState<string | null>(null);
  const [backupInput, setBackupInput] = useState<string | null>(null);
  const [budget, setBudget] = useState(String(BUDGET_PRESETS[2]));
  const [preset, setPreset] = useState<TimerPreset>("fast");
  const [created, setCreated] = useState(false);

  // Env values first, then whatever the running worker reports, until the user types.
  const primary = primaryInput ?? PRIMARY_AGENT ?? agent?.agents?.primary ?? "";
  const backup = backupInput ?? BACKUP_AGENT ?? agent?.agents?.backup ?? "";

  const budgetNum = Number(budget);
  const validBudget = Number.isFinite(budgetNum) && budgetNum > 0 && /^\d+(\.\d{1,6})?$/.test(budget);
  const amount = validBudget ? parseUnits(budget, USDC_DECIMALS) : 0n;
  const tier = TIERS[tierIndexForBudget(validBudget ? budgetNum : 0)];
  const timers = TIMER_PRESETS[preset];

  const problem = !ESCROW_ADDRESS || !USDC_ADDRESS
    ? "Contract addresses are not configured (see frontend/.env.example)."
    : !isConnected
      ? "Connect a wallet to create an audit."
      : chainId !== BASE_SEPOLIA_ID
        ? `Switch your wallet to ${BASE_LABEL}.`
        : !code.trim()
          ? "Paste the Solidity code to audit."
          : !isAddress(primary)
            ? "Primary agent address is invalid."
            : backup && !isAddress(backup)
              ? "Backup agent address is invalid."
              : backup.toLowerCase() === primary.toLowerCase()
                ? "Primary and backup agents must differ."
                : !validBudget
                  ? "Enter a USDC budget."
                  : usdc && usdc.balance < amount
                    ? `Insufficient balance (${formatUsdc(usdc.balance)} USDC).${IS_MAINNET ? "" : " Mint Test USDC first."}`
                    : "";

  const needsApproval = !!usdc && usdc.allowance < amount;

  async function submit() {
    setCreated(false);
    if (needsApproval) {
      const ok = await tx.send("Approving USDC…", {
        address: USDC_ADDRESS!, abi: usdcAbi, functionName: "approve", args: [ESCROW_ADDRESS!, amount],
      });
      if (!ok) return;
    }
    const hash = await tx.send("Locking USDC…", {
      address: ESCROW_ADDRESS!,
      abi: escrowAbi,
      functionName: "createTask",
      args: [
        primary as Address,
        (backup || zeroAddress) as Address,
        amount,
        BigInt(timers.heartbeat),
        BigInt(timers.execution),
        BigInt(timers.review),
        code,
      ],
    });
    if (hash) setCreated(true);
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Create &amp; Fund Audit</h2>
        <span className="badge badge-accent" title={`NEAR AI model: ${tier.model}`}>
          {tier.label} · {tier.model}
        </span>
      </div>

      <label className="label" htmlFor="code">Target Solidity code or contract specification</label>
      <textarea
        id="code"
        className="field mono min-h-[190px] resize-y !text-xs leading-relaxed"
        spellCheck={false}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="// paste Solidity source here"
      />

      <details className="flow mt-4 px-3.5 py-2.5 open:pb-3.5">
        <summary className="cursor-pointer select-none text-xs font-semibold text-muted-2">
          Advanced: Worker Routing <span className="font-normal text-muted">(pre-filled with the default workers)</span>
        </summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="primary">Primary agent</label>
            <input id="primary" className="field mono !text-xs" value={primary} placeholder="0x…" onChange={(e) => setPrimaryInput(e.target.value.trim())} />
          </div>
          <div>
            <label className="label" htmlFor="backup">Backup agent</label>
            <input id="backup" className="field mono !text-xs" value={backup} placeholder="0x… (empty = refund on failure)" onChange={(e) => setBackupInput(e.target.value.trim())} />
          </div>
        </div>
      </details>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <span className="label">USDC budget</span>
          <div className="flex flex-wrap items-center gap-2">
            {BUDGET_PRESETS.map((b) => (
              <button key={b} type="button" className={`pill ${budget === String(b) ? "pill-on" : ""}`} onClick={() => setBudget(String(b))}>
                {b} USDC
              </button>
            ))}
            <input
              aria-label="Custom USDC budget"
              className="field num !w-20 !rounded-full !px-3 !py-1.5 !text-xs"
              inputMode="decimal"
              value={budget}
              onChange={(e) => setBudget(e.target.value.trim())}
            />
          </div>
          <p className="mt-2 text-xs text-muted-2">
            {TIERS.map((t) => `${t.label} ${t.range}`).join(" · ")}
          </p>
        </div>
        <div>
          <span className="label">Timers</span>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(TIMER_PRESETS) as TimerPreset[]).map((k) => (
              <button key={k} type="button" className={`pill ${preset === k ? "pill-on" : ""}`} onClick={() => setPreset(k)}>
                {TIMER_PRESETS[k].label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-2">{timers.detail}</p>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button className="btn btn-snow" disabled={!!problem || !!tx.pending} onClick={submit}>
          {tx.pending ?? (needsApproval ? `Approve & Lock ${validBudget ? budget : "—"} USDC` : `Lock ${validBudget ? budget : "—"} USDC & Start Audit`)}
        </button>
        {problem && <span className="text-xs text-muted">{problem}</span>}
        {!problem && tx.error && <span className="text-xs text-neg">{tx.error}</span>}
        {!problem && !tx.error && created && <span className="text-xs text-pos">Audit funded. Follow it in the live stream and the ledger below.</span>}
      </div>
    </section>
  );
}
