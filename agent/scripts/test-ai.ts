import { readFile } from "node:fs/promises";
import { NearAiRouter, loadRouterConfig, type ChatResult } from "../src/nearAiRouter.js";

const configSource = await readFile(new URL("../../frontend/src/lib/config.ts", import.meta.url), "utf8");
const sampleMatch = /export const SAMPLE_CONTRACT = `([\s\S]*?)`;/m.exec(configSource);
if (!sampleMatch?.[1]) throw new Error("Could not load the SnowVault sample from frontend/src/lib/config.ts");
const snowVault = sampleMatch[1];
const mainnetBudgets = new Set(["0.10", "0.50", "1.00"]);
let failures = 0;

function safeMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const name of ["NEAR_AI_API_KEY", "GEMINI_API_KEY"]) {
    const secret = process.env[name];
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message.replace(/\s+/g, " ").slice(0, 600);
}

async function check(name: string, run: () => Promise<string>): Promise<void> {
  try {
    const detail = await run();
    console.log(`PASS ${name}: ${detail}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${safeMessage(error)}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function routeCase(
  router: NearAiRouter,
  name: string,
  message: string,
  intent: ChatResult["intent"],
  network: "base" | "base-sepolia" = "base",
  expectedBudget?: string,
): Promise<string> {
  const result = await router.routeChat({ message, capability: "security-audit" }, network);
  assert(result.intent === intent, `expected ${intent}, received ${result.intent}`);
  assert(result.router.provider !== "heuristic", `live providers unavailable; router used ${result.router.model}`);
  if (result.intent === "ACTIONABLE_TASK") {
    assert(result.task, "actionable response omitted task");
    assert(result.task.scope.length <= 280, "scope exceeded 280 characters");
    assert(network !== "base" || mainnetBudgets.has(result.task.recommendedBudget), `invalid mainnet budget ${result.task.recommendedBudget}`);
    assert(network !== "base-sepolia" || result.task.recommendedBudget === "2", `invalid testnet budget ${result.task.recommendedBudget}`);
    assert(!expectedBudget || result.task.recommendedBudget === expectedBudget, `expected budget ${expectedBudget}, received ${result.task.recommendedBudget}`);
  }
  return `${result.router.provider}/${result.router.model}${result.task ? ` · ${result.task.recommendedBudget} USDC` : ""}`;
}

async function primaryCase(router: NearAiRouter, expectedEngine: "near-ai" | "gemini-fallback"): Promise<string> {
  const result = await router.audit({
    taskId: expectedEngine === "near-ai" ? 9001n : 9002n,
    tier: 0,
    budget: 100_000n,
    target: `[snowmoon:capability=security-audit]\n${snowVault}`,
    agentLabel: "AI test primary",
  });
  assert(result.engine === expectedEngine, `expected ${expectedEngine}, received ${result.engine} (${result.model})`);
  assert(result.attested === (expectedEngine === "near-ai"), `unexpected attested=${result.attested}`);
  return `${result.engine}/${result.model} · ${result.attested ? "attested" : "not attested"}`;
}

const router = new NearAiRouter(loadRouterConfig(process.env));
if (!process.env.NEAR_AI_API_KEY || !process.env.GEMINI_API_KEY) {
  throw new Error("NEAR_AI_API_KEY and GEMINI_API_KEY must be loaded from Railway variables before running test:ai");
}

await check('router "hi" → CHAT', () => routeCase(router, "hi", "hi", "CHAT"));
await check('router "bye" → CHAT', () => routeCase(router, "bye", "bye", "CHAT"));
await check('router FloatPool question → CHAT', () => routeCase(router, "what is FloatPool?", "what is FloatPool?", "CHAT"));
await check("router GitHub repository → ACTIONABLE_TASK with mainnet preset", () =>
  routeCase(router, "https://github.com/OpenZeppelin/openzeppelin-contracts", "https://github.com/OpenZeppelin/openzeppelin-contracts", "ACTIONABLE_TASK", "base", "1.00"));
await check("router Solidity snippet → ACTIONABLE_TASK", () =>
  routeCase(router, "pragma solidity ^0.8.20;\ncontract Example { uint256 public value; }", "pragma solidity ^0.8.20;\ncontract Example { uint256 public value; }", "ACTIONABLE_TASK", "base", "0.50"));
await check("router contract audit → ACTIONABLE_TASK", () =>
  routeCase(router, "audit 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "audit 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "ACTIONABLE_TASK", "base", "0.50"));
await check("router testnet profile → budget 2", () =>
  routeCase(router, "audit 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "audit 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "ACTIONABLE_TASK", "base-sepolia", "2"));

await check("specialist SnowVault uses Claude Sonnet 4.5", async () => {
  const expectedModel = "anthropic/claude-sonnet-4-5";
  const specialist = new NearAiRouter(loadRouterConfig({ ...process.env, NEAR_AI_SPECIALIST_MODEL: expectedModel }));
  const result = await specialist.specialistReview({
    taskId: 9101n, tier: 2, budget: 1_000_000n, target: `[snowmoon:capability=security-audit]\n${snowVault}`,
    agentLabel: "AI test specialist", primaryReport: "Primary finding: verify access control on all privileged functions.",
  });
  assert(result.provider === "near-ai" && result.model === expectedModel, `expected ${expectedModel}, received ${result.provider}/${result.model}`);
  return `${result.provider}/${result.model}`;
});
await check("specialist unsupported model falls back to Gemini 2.5 Pro", async () => {
  const missingModel = "anthropic/does-not-exist";
  const specialist = new NearAiRouter(loadRouterConfig({ ...process.env, NEAR_AI_SPECIALIST_MODEL: missingModel }));
  const result = await specialist.specialistReview({
    taskId: 9102n, tier: 2, budget: 1_000_000n, target: `[snowmoon:capability=security-audit]\n${snowVault}`,
    agentLabel: "AI test specialist", primaryReport: "Primary finding: verify access control on all privileged functions.",
  });
  assert(result.model === "google/gemini-2.5-pro", `expected google/gemini-2.5-pro, received ${result.model}`);
  assert(result.fallbacks.some((item) => item.model === missingModel), "missing-model attempt was not recorded");
  return `${result.provider}/${result.model}; fallback: ${result.fallbacks[0]?.reason}`;
});

await check("primary NEAR AI execution is attested", () => primaryCase(router, "near-ai"));
await check("unreachable NEAR AI uses direct Gemini fallback", async () => {
  const fallback = new NearAiRouter(loadRouterConfig({ ...process.env, NEAR_AI_BASE_URL: "http://127.0.0.1:1/v1" }));
  return primaryCase(fallback, "gemini-fallback");
});

console.log(`AI test result: ${failures === 0 ? "PASS" : "FAIL"} (${failures} failed cases)`);
if (failures) process.exitCode = 1;
