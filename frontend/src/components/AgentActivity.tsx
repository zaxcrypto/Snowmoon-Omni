"use client";

import { useEffect, useMemo, useState } from "react";
import { useLogStream, type TerminalLine } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { normalizeStrikeText } from "@/lib/strikeText";
import { TxLink } from "./TaskBoard";

type Kind = "agent" | "chain" | "reactive" | "market" | "pay" | "check" | "warn";
interface Item { key: string; ts: number; kind: Kind; label: string; meta?: string; tx?: string; short?: string; base?: string }
const explorerOf = (t: string) => (/Tx on Unichain Sepolia|on Unichain Sepolia official RPC/.test(t) ? "https://unichain-sepolia.blockscout.com" : undefined);
type Stored = Pick<TerminalLine, "ts" | "level" | "text">;

const FULL = /0x[0-9a-fA-F]{64}/;
const SHORT = /tx: (0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4})/;
const MAX_KEEP = 80;

const RULES: [RegExp, (m: RegExpMatchArray) => [Kind, string, string?] | null][] = [
  [/((?:Direct Transfer|Cross-Chain Bridge) #\d+ locked \(0\.01 USDC watchdog fee\)).*assigned to (Primary|Backup) Agent (\S+)/, (m) => ["chain", m[1]!, `assigned to ${m[2]} Agent · ${m[3]}`]],
  [/locked on .*?\(([\d.]+) USDC.*assigned to (Primary|Backup) Agent (\S+)/, (m) => ["chain", `Job assigned to the ${m[2]} Agent`, `${m[3]} · ${m[1]} USDC in escrow`]],
  [/executing NEAR AI job on/, () => null],
  [/executing (direct USDC transfer|cross-chain USDC bridge|cross-chain USDC job) #\d+: (.*)/, (m) => ["agent", m[1] === "direct USDC transfer" ? "Started the direct USDC transfer" : "Started the cross-chain USDC bridge", m[2]]],
  [/Pre-flight passed: (.*)/, (m) => ["check", "Pre-flight passed", m[1]!.slice(0, 120)]],
  [/Pre-flight re-check/, () => ["check", "Re-checking balances, gas and recipient", "official RPCs + Circle API"]],
  [/Approve confirmed on (.*?) \(tx/, (m) => ["chain", `USDC approved for CCTP on ${m[1]}`]],
  [/Burn Tx on (.*?): /, (m) => ["chain", `Burn Tx submitted on ${m[1]}`]],
  [/Burn verified on (.*?) official RPC: status 1, block (\d+)/, (m) => ["check", `Burn verified on ${m[1]}`, `status 1 · block ${m[2]} · checkpoint saved`]],
  [/\[Stop\] Execution halted by user/, () => ["warn", "[Stop] Execution halted by user — Primary Agent heartbeats suspended", "checkpoint kept · funds safe"]],
  [/Reactive watchdog on (.*?) is now counting/, (m) => ["reactive", `Watchdog on ${m[1]} is counting the heartbeat timeout`]],
  [/REACTIVE: Missed heartbeat detected/, () => ["reactive", "Missed heartbeat detected on-chain", "Reactive react() → failover callback"]],
  [/Reactive MCP · (\S+)(?: #\d+)? \(([^)]+)\): ([^—]+) — ([\s\S]*)/, (m) => ["reactive", `Reactive MCP · ${m[1]} (${m[2]})`, `${m[3]!.trim()} — ${m[4]}`]],
  [/explain_error #\d+ \(([^)]+)\): (\w+) — (.*)/, (m) => ["reactive", `Reactive MCP explained the error (${m[1]})`, m[3]]],
  [/Escrow lock verified on (.*?) official RPC/, (m) => ["check", `Escrow lock verified on ${m[1]}`, "checkpoint ESCROW_LOCKED"]],
  [/receiveMessage simulated on (.*?) RPC: (\d+) gas/, (m) => ["check", `Mint simulated on ${m[1]}`, `${m[2]} gas · will not revert`]],
  [/receiveMessage gas estimate failed on (.*?) \(try (\d+)\)/, (m) => ["warn", `Mint simulation retry ${m[2]} on ${m[1]}`, "backoff + fallback RPC"]],
  [/Iris V2 API (.*?) \((\d+)x\)/, (m) => ["warn", "Circle Iris API slow, backing off", `${m[1]} · ${m[2]} tries · heartbeats alive`]],
  [/Backup Agent finished the stopped task/, () => ["agent", "Primary Agent restarted for the next task", "its strike stays on-chain"]],
  [/SIMULATED MID-BRIDGE CRASH/, () => ["warn", "Primary Agent crashed after the burn (simulation)", "funds safe in CCTP · waiting for Reactive"]],
  [/Reactive failover -> (.*?) takes over the (?:transfer|bridge)/, (m) => ["reactive", "Reactive failed over the USDC execution", `${m[1]} takes over`]],
  [/(?:Execution|CCTP) checkpoint loaded: (\S+)/, (m) => ["agent", "Resumed from the saved checkpoint", m[1]]],
  [/Waiting for Circle Iris V2 attestation/, () => ["agent", "Waiting for Circle's attestation", "Iris V2"]],
  [/Iris V2 attestation verified: .*?, (\d+\/\S+) signatures/, (m) => ["check", "Circle attestation verified", `${m[1]} attester signatures`]],
  [/Mint Tx on (.*?): /, (m) => ["chain", `Mint Tx submitted on ${m[1]}`]],
  [/Mint verified on (.*?) official RPC: status 1, block (\d+)/, (m) => ["check", `Mint verified on ${m[1]}`, `status 1 · block ${m[2]}`]],
  [/Sending exactly ([\d.]+) USDC to (\S+)/, (m) => ["pay", `Sending ${m[1]} USDC to the recipient`, m[2]]],
  [/Delivery Tx on (.*?): /, (m) => ["pay", `Delivery Tx submitted on ${m[1]}`]],
  [/Delivery verified on (.*?) official RPC/, (m) => ["check", `Delivery verified on ${m[1]}`, "exact USDC Transfer found"]],
  [/cross-chain proof report hashed \(sha256:(\w+)/, (m) => ["agent", "Report fingerprinted", `sha256 ${m[1]}…`]],
  [/Burning ([\d.]+) USDC on (.*?) via/, (m) => ["agent", `Burning ${m[1]} USDC on ${m[2]}`, "CCTP V2 depositForBurn"]],
  [/Minting on (.*?):/, (m) => ["agent", `Minting on ${m[1]}`, "receiveMessage"]],
  [/Approving TokenMessengerV2/, () => ["agent", "Approving USDC for CCTP", "Circle wallet · no pop-up"]],
  [/get_rc_health.*?balance ([\d.]+) REACT, inDebt: (\w+), (\d+\/\d+) subscriptions/, (m) => ["reactive", "Checked the Reactive watchdog", `${Number(m[1]).toFixed(2)} REACT · ${m[3]} subscriptions live${m[2] === "true" ? " · in debt" : ""}`]],
  [/capability rules loaded: ([^·]+)·[^(]*(?:\((.*)\))?/, (m) => ["agent", `Loaded the ${m[1]!.trim()} playbook`, m[2]]],
  [/no client instructions/, () => null],
  [/Mapped (\S+) and fetched (\d+) highest-priority file\(s\): (.*)/, (m) => ["agent", `Read the repo ${m[1]}`, `${m[2]} key files · ${m[3]}`]],
  [/context ready: (.*)/, (m) => ["agent", "Source code loaded", m[1]]],
  [/executing NEAR AI (\S+) \((\w+)\)/, (m) => ["agent", "Analysing the code", `${m[1]} · ${m[2]}`]],
  [/heartbeat #(\d+) confirmed on-chain/, (m) => ["chain", `Heartbeat #${m[1]} sent on-chain`, "proof the agent is alive"]],
  [/ESCALATION: #\d+ (.*?) ->/, (m) => ["warn", "Asked for extra help (escalation)", m[1]]],
  [/Operator triggered escalation|Operator escalation #\d+: executed/, () => null],
  [/EscalationRequested mined/, () => ["chain", "Escalation posted on-chain", "waiting for Reactive to approve working capital"]],
  [/REACTIVE: EscalationRequested observed/, () => ["reactive", "Reactive saw the escalation and approved it", "react() → callback to Base"]],
  [/Callback landed .*FloatPool advanced ([\d.]+) USDC/, (m) => ["reactive", "Reactive callback landed on Base", `FloatPool sent ${m[1]} USDC to the agent`]],
  [/FLOATPOOL: advance ([\d.]+) USDC issued .*fee ([\d.]+) USDC/, (m) => ["pay", `Borrowed ${m[1]} USDC working capital`, `fee ${m[2]} USDC · repaid first at settlement`]],
  [/FloatPool declined the advance/, () => ["warn", "FloatPool declined the advance", "safety cap · agent continues alone"]],
  [/trace_reactive_tx #\d+ \(([^)]+)\): (\w+)/, (m) => ["reactive", `Reactive MCP traced the ${m[1]}`, m[2]]],
  [/NEAR AI responded in ([\d.]+)s \(([\d,]+) tokens\)/, (m) => ["agent", "First draft written", `${m[1]}s · ${m[2]} tokens`]],
  [/verification failed \(([^)]+)\)/, (m) => ["check", "Self-check found a gap, fixing it", m[1]]],
  [/verification: (.*)/, (m) => ["check", "Self-check done", m[1]]],
  [/Reactive primitives detected in (.*?) ->/, (m) => ["reactive", "Found Reactive contracts, asking Reactive MCP", m[1]]],
  [/Verified via Reactive MCP: (.*?) ->/, (m) => ["reactive", "Reactive MCP checked the contracts", m[1]]],
  [/searching the ERC-8004 agent registry/, () => ["market", "Looking for a specialist agent", "ERC-8004 agent registry"]],
  [/ERC-8004: agent #(\d+) "([^"]+)"/, (m) => ["market", `Found specialist "${m[2]}"`, `ERC-8004 agent #${m[1]}`]],
  [/external specialist unavailable/, () => ["market", "No outside specialist available", "hiring SnowMoon's x402 specialist"]],
  [/replied 402 Payment Required \(([\d.]+) USDC\)/, (m) => ["pay", `Specialist asked for ${m[1]} USDC`, "HTTP 402 · agent signs an EIP-3009 payment"]],
  [/authorization from .* verified/, () => ["pay", "Specialist verified the signed payment", "settling on-chain"]],
  [/x402: payment settled .*delivered (\S+) review/, (m) => ["pay", "Specialist paid via x402", `delivered a ${m[1]} review`]],
  [/\[specialist\] (?:#\d+ )?(.*)/, (m) => ["market", "Specialist at work", m[1]!.slice(0, 120)]],
  [/merging specialist review/, () => ["agent", "Merging the specialist review into the report"]],
  [/deliverable hashed \(sha256:(\w+)/, (m) => ["agent", "Report fingerprinted", `sha256 ${m[1]}…`]],
  [/Audit report for #\d+ submitted/, () => ["chain", "Report delivered on-chain", "SHA-256 matches"]],
  [/credit curve/, () => null],
  [/WATERFALL #\d+: FloatPool repaid ([\d.]+) USDC.*net ([\d.]+) USDC/, (m) => ["pay", "Paid out in one transaction", `pool repaid ${m[1]} USDC · agent got ${m[2]} USDC`]],
  [/settled: client approved, ([\d.]+) USDC paid/, (m) => ["pay", "Work accepted and paid", `${m[1]} USDC to the agent`]],
  [/auto-released by Reactive callback: ([\d.]+) USDC/, (m) => ["reactive", "Reactive auto-released the payment", `${m[1]} USDC to the agent`]],
  [/Review window expired/, () => ["reactive", "Review window ended", "Reactive triggers the auto-release"]],
  [/rejected by the client/, () => ["warn", "You rejected the delivery", "signed dispute recorded"]],
  [/refund paid to client \(([\d.]+) USDC/, (m) => ["pay", "Refund sent to you", `${m[1]} USDC from the agent`]],
];

function humanize(l: Stored, id: string, agents: { primary?: string; backup?: string }): Item | null {
  const text = l.text;
  const full = text.match(FULL)?.[0];
  const short = full ? undefined : text.match(SHORT)?.[1];
  const strike = normalizeStrikeText(text, agents);
  if (strike) return { key: `${l.ts}-${text.length}`, ts: l.ts, kind: "reactive", label: strike, tx: full, short, base: explorerOf(text) };
  for (const [re, fn] of RULES) {
    const m = text.match(re);
    if (!m) continue;
    const out = fn(m);
    if (!out) return null;
    return { key: `${l.ts}-${text.length}`, ts: l.ts, kind: out[0], label: out[1], meta: out[2], tx: full, short, base: explorerOf(text) };
  }
  const kind: Kind = l.level === "reactive" || l.level === "alert" ? "reactive" : l.level === "warn" ? "warn" : "agent";
  const cleanLabel = text.replace(new RegExp(`#${id}\\b:?\\s*`), "").replace(/\s*\(tx: [^)]+\)/, "");
  const label = /Reactive MCP|trace_reactive_tx|explain_error/i.test(text) ? cleanLabel : cleanLabel.slice(0, 140);
  return { key: `${l.ts}-${text.length}`, ts: l.ts, kind, label, tx: full, short };
}

/** Real agent log lines for one task, cached so the feed survives a refresh or an agent restart. */
function useTaskLines(taskId: bigint): Stored[] {
  const { profile } = useNetwork();
  const { lines } = useLogStream();
  const id = taskId.toString();
  const key = `snowmoon:activity:${profile.id}:${id}`;
  const [cached, setCached] = useState<Stored[]>(() => {
    try { return JSON.parse(window.localStorage.getItem(key) ?? "[]") as Stored[]; } catch { return []; }
  });
  const re = useMemo(() => new RegExp(`#${id}(?!\\d)`), [id]);
  const live = useMemo(() => lines.filter((l) => re.test(l.text)), [lines, re]);
  useEffect(() => {
    if (!live.length) return;
    setCached((old) => {
      const seen = new Set(old.map((l) => `${l.ts}|${l.text}`));
      const add = live.filter((l) => !seen.has(`${l.ts}|${l.text}`)).map(({ ts, level, text }) => ({ ts, level, text }));
      if (!add.length) return old;
      const next = [...old, ...add].sort((a, b) => a.ts - b.ts).slice(-MAX_KEEP);
      try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage full */ }
      return next;
    });
  }, [live, key]);
  return cached;
}

const ago = (ts: number, now: number) => {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

export type StepKey = "lock" | "work" | "watch" | "transfer" | "esc" | "deliver" | "review";

function stepOf(it: Item): StepKey {
  const l = it.label;
  if (/^(Job assigned|Pre-flight passed|Escrow lock verified)/.test(l)) return "lock";
  if (/^(Sending [\d.]+ USDC to|Delivery Tx submitted|Started the direct USDC transfer|Resumed from the saved checkpoint)/.test(l)) return "transfer";
  if (/^Re-checking balances/.test(l)) return "lock";
  if (/^Delivery verified/.test(l)) return "deliver";
  if (/^(Report fingerprinted|Report delivered)/.test(l)) return "deliver";
  if (/^(Paid out|Work accepted|You rejected|Refund sent|Reactive auto-released)/.test(l)) return "review";
  if (/^(Checked the Reactive watchdog|Review window ended)|reassigned|takes over|failed audit|lost audit|standing down/.test(l)) return "watch";
  if (it.kind === "market" || it.kind === "pay" || /escalation|working capital|Reactive callback|Reactive MCP traced|FloatPool declined|specialist review/i.test(l)) return "esc";
  return "work";
}

/** The task's real agent log lines, humanized and grouped under the chat card's main steps. */
export function useTaskActivity(taskId: bigint): Record<StepKey, Item[]> {
  const raw = useTaskLines(taskId);
  const { profile } = useNetwork();
  return useMemo(() => {
    const out: Record<StepKey, Item[]> = { lock: [], work: [], watch: [], transfer: [], esc: [], deliver: [], review: [] };
    for (const l of raw) {
      const it = humanize(l, taskId.toString(), { primary: profile.primaryAgent, backup: profile.backupAgent });
      if (!it) continue;
      const list = out[stepOf(it)];
      const prev = list.at(-1);
      if (prev && prev.label.startsWith("Heartbeat #") && it.label.startsWith("Heartbeat #")) list[list.length - 1] = it;
      else if (prev && prev.label === it.label && prev.meta === it.meta) continue;
      else list.push(it);
    }
    return out;
  }, [raw, taskId, profile.primaryAgent, profile.backupAgent]);
}

export type ActivityItem = Item;

/** Sub-steps under one main step: Main step → └ what the agent actually did. */
export function SubSteps({ items, live, liveLabel = "Working" }: { items: Item[]; live: boolean; liveLabel?: string }) {
  const { profile } = useNetwork();
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [live]);
  if (!items.length && !live) return null;
  const shown = all ? items : items.slice(-4);
  return (
    <ul className="jr-sub">
      {items.length > shown.length && (
        <li className="jr-sub-more"><button onClick={() => setAll(true)}>+{items.length - shown.length} earlier</button></li>
      )}
      {shown.map((it) => (
        <li key={it.key} className="jr-sub-item">
          <div className="min-w-0 flex-1">
            <span className="jr-sub-label">{it.label}</span>
            {(it.meta || it.tx || it.short) && (
              <span className="jr-sub-meta">
                {it.meta && <span>{it.meta}</span>}
                {it.tx ? <TxLink hash={it.tx} base={it.base ?? profile.basescanUrl} /> : it.short ? <span className="mono">{it.short}</span> : null}
              </span>
            )}
          </div>
          <span className="act-time">{ago(it.ts, now)}</span>
        </li>
      ))}
      {live && (
        <li className="jr-sub-item jr-sub-live" aria-live="polite">
          <span className="jr-spin" aria-hidden="true" />
          <span className="jr-shimmer">{liveLabel}…</span>
          {!!items.length && <span className="act-time">{ago(items[items.length - 1]!.ts, now)} since last step</span>}
        </li>
      )}
    </ul>
  );
}
