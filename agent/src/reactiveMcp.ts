import { keccak256, toBytes } from "viem";
import type { SourceFile } from "./capabilities.js";

/** Client for the official Reactive Network MCP server (public, zero-auth, streamable HTTP). */
export const REACTIVE_MCP_URL = (process.env.REACTIVE_MCP_URL || "https://mcp.rnk.dev/mcp").replace(/\/+$/, "");

export type RnkNetwork = "mainnet" | "lasna";

export interface McpFinding { stage?: string; verdict: string; confidence?: string; summary: string }
export interface McpResult {
  tool: string;
  verdict: string;
  confidence?: string;
  summary: string;
  findings: McpFinding[];
  fix: string[];
  data?: Record<string, unknown>;
}

let rpcId = 0;

export async function mcpCall(name: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<McpResult> {
  const res = await fetch(REACTIVE_MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Reactive MCP ${name}: HTTP ${res.status}`);
  const raw = await res.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  const msg = JSON.parse(line ? line.slice(6) : raw) as {
    result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: Partial<McpResult> };
    error?: { message?: string };
  };
  if (msg.error) throw new Error(`Reactive MCP ${name}: ${msg.error.message ?? "error"}`);
  const s = msg.result?.structuredContent;
  const text = msg.result?.content?.[0]?.text ?? "";
  if (msg.result?.isError || !s) throw new Error(`Reactive MCP ${name}: ${text.slice(0, 200) || "no structured result"}`);
  return {
    tool: name, verdict: String(s.verdict ?? "UNKNOWN"), confidence: s.confidence, summary: String(s.summary ?? ""),
    findings: (s.findings ?? []) as McpFinding[], fix: (s.fix ?? []) as string[], data: s.data as Record<string, unknown> | undefined,
  };
}

// ───────────────────────── Live watchdog health ─────────────────────────

export const SNOWMOON_RC: Record<RnkNetwork, `0x${string}`> = {
  mainnet: (process.env.REACTIVE_MAINNET_ADDRESS || "0x9d620fd3be140f1c227876ccf208c8bd5e11d5a4") as `0x${string}`,
  lasna: (process.env.REACTIVE_LASNA_ADDRESS || "0x1E125Da78b8AC9eCbdA814B94f6BB2572E4b7D50") as `0x${string}`,
};

export interface RcHealth {
  network: RnkNetwork;
  chainId: number;
  rc: string;
  verdict: string;
  summary: string;
  balanceReact: string | null;
  debtReact: string | null;
  inDebt: boolean | null;
  activeSubscriptions: number | null;
  totalSubscriptions: number | null;
  reactRevertsPerHour: number | null;
  checkedAt: number;
  error?: string;
}

const toReact = (wei: unknown) => (wei == null ? null : (Number(BigInt(String(wei))) / 1e18).toFixed(4));
const healthCache = new Map<RnkNetwork, { at: number; value: RcHealth }>();
const HEALTH_TTL_MS = 60_000;

export async function rcHealth(network: RnkNetwork, force = false): Promise<RcHealth> {
  const hit = healthCache.get(network);
  if (!force && hit) {
    if (Date.now() - hit.at >= HEALTH_TTL_MS) void rcHealth(network, true);
    return hit.value;
  }
  const pending = inflight.get(network);
  if (pending) return pending;
  const run = fetchHealth(network).finally(() => inflight.delete(network));
  inflight.set(network, run);
  return run;
}

const inflight = new Map<RnkNetwork, Promise<RcHealth>>();

/** Keep both networks' health warm so the UI never waits on a cold MCP round trip. */
export function startHealthWarmer(intervalMs = 50_000) {
  const tick = () => { for (const n of ["mainnet", "lasna"] as const) void rcHealth(n, true); };
  tick();
  setInterval(tick, intervalMs).unref?.();
}

async function fetchHealth(network: RnkNetwork): Promise<RcHealth> {
  const rc = SNOWMOON_RC[network];
  const base: RcHealth = {
    network, chainId: network === "mainnet" ? 1597 : 5318007, rc, verdict: "UNREACHABLE", summary: "",
    balanceReact: null, debtReact: null, inDebt: null, activeSubscriptions: null, totalSubscriptions: null,
    reactRevertsPerHour: null, checkedAt: Date.now(),
  };
  try {
    const [health, subs] = await Promise.all([
      mcpCall("get_rc_health", { rc, network }),
      mcpCall("list_subscriptions", { rc, network }, 90_000).catch(() => null),
    ]);
    const account = (health.data?.account ?? {}) as Record<string, unknown>;
    const healthSubs = (health.data?.subscriptions ?? {}) as { total?: number; active?: number };
    const listed = (subs?.data?.subscriptions ?? null) as { active?: boolean }[] | null;
    const debt = BigInt(String(account.debt ?? 0)) + BigInt(String(account.legacyDebt ?? 0));
    const value: RcHealth = {
      ...base,
      verdict: health.verdict,
      summary: health.summary,
      balanceReact: toReact(account.balance),
      debtReact: toReact(debt),
      inDebt: debt > 0n,
      activeSubscriptions: listed ? listed.filter((s) => s.active).length : healthSubs.active ?? null,
      totalSubscriptions: listed ? listed.length : healthSubs.total ?? null,
      reactRevertsPerHour: Number((health.data?.revertRate as { perHour?: number } | undefined)?.perHour ?? 0),
    };
    healthCache.set(network, { at: Date.now(), value });
    return value;
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}

/** One terminal line for the watchdog health of a network. */
export function describeHealth(h: RcHealth): string {
  if (h.error) return `Reactive MCP get_rc_health unavailable (${h.error.slice(0, 120)})`;
  return `Reactive MCP · get_rc_health + list_subscriptions on ${h.network === "mainnet" ? "Reactive Mainnet 1597" : "Lasna 5318007"}: `
    + `balance ${h.balanceReact} REACT, inDebt: ${h.inDebt}, ${h.activeSubscriptions}/${h.totalSubscriptions} subscriptions active `
    + `(${h.verdict}; SnowMoonReactive implements pay(), so its balance settles debt)`;
}

// ───────────────────────── Callback & error tracing ─────────────────────────

export interface McpTrace { tool: string; verdict: string; summary: string; at: number; label?: string }

export async function traceReactiveTx(txHash: string, network: RnkNetwork): Promise<McpTrace> {
  const r = await mcpCall("trace_reactive_tx", { txHash, network }, 90_000);
  const reacted = r.findings.some((f) => f.verdict === "REACTED");
  return { tool: r.tool, verdict: reacted ? "REACTED" : r.verdict, summary: firstReactionFinding(r), at: Date.now() };
}

export async function traceOriginEvent(originChainId: number, txHash: string, network: RnkNetwork): Promise<McpTrace> {
  const r = await mcpCall("trace_origin_event", { originChainId, txHash, rc: SNOWMOON_RC[network], network }, 120_000);
  return { tool: r.tool, verdict: r.verdict, summary: r.summary, at: Date.now() };
}

export async function explainError(input: { data?: string; name?: string; message?: string }): Promise<McpTrace> {
  const r = await mcpCall("explain_error", Object.fromEntries(Object.entries(input).filter(([, v]) => v)), 20_000);
  return { tool: r.tool, verdict: r.verdict, summary: r.summary, at: Date.now() };
}

function firstReactionFinding(r: McpResult): string {
  const reacted = r.findings.find((f) => f.verdict === "REACTED");
  return reacted ? `${reacted.summary} ${r.verdict !== "REACTED" ? `Delivery: ${r.summary}` : ""}`.trim() : r.summary;
}

// ───────────────────────── Reactive source verification ─────────────────────────

const REACTIVE_PRIMITIVES = /\b(IReactive|AbstractReactive|AbstractCallback|REACTIVE_IGNORE)\b|\bsubscribe\s*\(|\breact\s*\(/;

export function usesReactivePrimitives(source: string): boolean {
  return REACTIVE_PRIMITIVES.test(source);
}

export interface ReactiveVerification {
  files: { name: string; verdict: string; summary: string; findings: McpFinding[] }[];
  subscriptions: { constant: string; event?: string; verdict: string; summary: string; fix?: string }[];
}

/** Events declared in the source, keyed by a normalized name, as canonical "Name(type,…)" signatures with indexed markers. */
function declaredEvents(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/\bevent\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/g)) out.set(m[1]!.toLowerCase(), `event ${m[1]}(${m[2]!.replace(/\s+/g, " ").trim()})`);
  return out;
}

/** topic0 constants (e.g. `uint256 constant TASK_CREATED_TOPIC_0 = 0x…`) that the RC subscribes with. */
function topicConstants(source: string): { name: string; value: string }[] {
  return [...source.matchAll(/\b(?:uint256|uint|bytes32)\s+(?:(?:private|internal|public|constant|immutable)\s+)*([A-Za-z_]\w*)\s*=\s*(0x[0-9a-fA-F]{1,64})\s*;/g)]
    .filter((m) => /TOPIC|SIG|EVENT/i.test(m[1]!) && m[2]!.length > 10)
    .map((m) => ({ name: m[1]!, value: m[2]! }));
}

const norm = (s: string) => s.toLowerCase().replace(/_?topic_?0?$|_?topic$|_?sig$|_?event$|_/g, "");

export async function verifyReactiveSources(files: SourceFile[], onStep?: (text: string) => void): Promise<ReactiveVerification | null> {
  const reactive = files.filter((f) => /\.sol$/i.test(f.name) || /pragma solidity/.test(f.content)).filter((f) => usesReactivePrimitives(f.content)).slice(0, 6);
  if (!reactive.length) return null;
  onStep?.(`Reactive primitives detected in ${reactive.map((f) => f.name.split("/").pop()).join(", ")} -> calling check_rc_source + validate_subscription on ${REACTIVE_MCP_URL}`);
  const out: ReactiveVerification = { files: [], subscriptions: [] };
  const allSource = files.map((f) => f.content).join("\n");
  const events = declaredEvents(allSource);
  for (const f of reactive) {
    try {
      const r = await mcpCall("check_rc_source", { source: f.content.slice(0, 200_000) }, 30_000);
      out.files.push({ name: f.name, verdict: r.verdict, summary: r.summary, findings: r.findings });
    } catch (e) {
      out.files.push({ name: f.name, verdict: "MCP_UNAVAILABLE", summary: e instanceof Error ? e.message : String(e), findings: [] });
    }
    for (const c of topicConstants(f.content).slice(0, 12)) {
      const key = norm(c.name);
      const sig = events.get(key) ?? [...events.entries()].find(([k]) => k === key || k.includes(key) || key.includes(k))?.[1];
      try {
        const r = await mcpCall("validate_subscription", {
          chainId: "any", contract: "any", topic0: c.value, ...(sig ? { eventSignature: sig } : {}),
        }, 30_000);
        out.subscriptions.push({ constant: c.name, event: sig?.replace(/^event\s+/, ""), verdict: r.verdict, summary: r.summary, fix: r.fix[0] });
      } catch (e) {
        out.subscriptions.push({ constant: c.name, event: sig, verdict: "MCP_UNAVAILABLE", summary: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return out;
}

const ISSUE = /MISMATCH|WILDCARD|LEGACY|MISSING|NO_ONLY|UNSAFE|ERROR|FAIL|BAD|INVALID|DRIFT/i;

export function reactiveVerificationMarkdown(v: ReactiveVerification): string {
  const issues = v.files.reduce((n, f) => n + f.findings.filter((x) => ISSUE.test(x.verdict)).length, 0)
    + v.subscriptions.filter((s) => ISSUE.test(s.verdict)).length;
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n+/g, " ").slice(0, 400);
  const lines = [
    "",
    "## Reactive MCP Verification",
    "",
    `**Verified via Reactive MCP** (\`${REACTIVE_MCP_URL}\`) · official Reactive Network diagnostics · ${issues} issue(s) flagged`,
    "",
    "| Check | Target | Verdict | Official diagnostic |",
    "|---|---|---|---|",
    ...v.files.map((f) => `| \`check_rc_source\` | \`${f.name.split("/").pop()}\` | **${f.verdict}** | ${esc(f.summary)} |`),
    ...v.files.flatMap((f) => f.findings.filter((x) => x.verdict !== f.verdict).map((x) => `| ↳ finding | \`${f.name.split("/").pop()}\` | ${x.verdict} | ${esc(x.summary)} |`)),
    ...v.subscriptions.map((s) => `| \`validate_subscription\` | \`${s.constant}\`${s.event ? ` → \`${esc(s.event)}\`` : ""} | **${s.verdict}** | ${esc(s.summary)}${s.fix && ISSUE.test(s.verdict) ? ` Fix: ${esc(s.fix)}` : ""} |`),
    "",
    "_Reactive MCP static checks are \"likely\" findings, not proofs; topic0 checks are exact keccak256 comparisons._",
    "",
  ];
  return lines.join("\n");
}

/** Read back the verification block from a stored report (for the gated preview). */
export function parseReactiveVerification(md: string): { verified: boolean; issues: number; checks: { tool: string; target: string; verdict: string }[] } | null {
  const at = md.indexOf("## Reactive MCP Verification");
  if (at < 0) return null;
  const block = md.slice(at).split(/\n## (?!Reactive MCP)/)[0]!;
  const issues = Number(/·\s*(\d+) issue\(s\) flagged/.exec(block)?.[1] ?? 0);
  const checks = [...block.matchAll(/^\|\s*`(check_rc_source|validate_subscription)`\s*\|\s*([^|]+?)\s*\|\s*\*\*([A-Z0-9_]+)\*\*/gm)]
    .map((m) => ({ tool: m[1]!, target: m[2]!.replace(/`/g, ""), verdict: m[3]! }));
  return { verified: true, issues, checks };
}

export const topic0Of = (signature: string) => keccak256(toBytes(signature));
