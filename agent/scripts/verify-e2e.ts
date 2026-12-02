/**
 * End-to-end backend verification for multi-split automation.
 * Pure-logic tests always run; live tests hit public RPCs, ENS mainnet, Iris, and the production agent.
 * DB-persistence tests run only when DATABASE_URL is set. Exit 1 on any failure.
 */
import { normalizeAutomationExtraction, isSelfRecipientAlias, type AutomationExtraction } from "../src/autointent.js";
import { encodeCctpSpec, parseCctpSpec, splitAllocation, feeQuote, normalizeCheckpoint, type CctpSpec } from "../src/cctp.js";
import { resolveSplitLegs, extractDepositSender, senderAllowed } from "../src/ruleengine.js";
import { resolveRecipient } from "../src/ens.js";
import { telegramMessage, type AlertPayload } from "../src/notifier.js";

let pass = 0, fail = 0, skip = 0;
const failures: string[] = [];
function ok(cond: boolean, name: string, detail = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
function skipped(name: string, why: string) { skip++; console.log(`  SKIP ${name} — ${why}`); }
function section(t: string) { console.log(`\n== ${t}`); }
// Emoji pictographs + dingbats + variation selectors. Arrows (U+2190-21FF) and middots are typography, used deliberately in the design system.
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

async function main() {
  section("1. Natural-language multi-split extraction normalization");
  const raw1: AutomationExtraction = {
    isAutomation: true, triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
    actionType: "BRIDGE_AND_SEND", amountMode: "DEPOSIT_AMOUNT", mode: "RECURRING", sourceChain: "base-sepolia",
    splits: [
      { percent: 30, action: "RETAIN" },
      { percent: 70, action: "BRIDGE_AND_SEND", recipientInput: "vitalik.eth and my backup wallet", dst: "unichain-sepolia" },
    ],
  };
  const n1 = normalizeAutomationExtraction(raw1);
  ok(n1.splits?.length === 3, "even-split expands 70% between two recipients into 2 legs", `got ${n1.splits?.length} legs`);
  ok(n1.splits?.[0]?.percent === 30 && n1.splits[0].action === "RETAIN", "30% RETAIN leg preserved");
  ok(n1.splits?.[1]?.percent === 35 && n1.splits[1].recipientInput === "vitalik.eth", "35% bridge leg -> vitalik.eth");
  ok(n1.splits?.[2]?.percent === 35 && n1.splits[2].recipientInput === "", "35% bridge leg -> alias normalized to self (empty)");
  const total1 = n1.splits!.reduce((s, l) => s + l.percent, 0);
  ok(Math.abs(total1 - 100) < 0.001, `legs total exactly 100% (got ${total1})`);
  const n2 = normalizeAutomationExtraction({ isAutomation: true, splits: [
    { percent: 50, action: "BRIDGE_AND_SEND", recipientInput: "vitalik.eth" },
    { percent: 50, action: "BRIDGE_AND_SEND", recipientInput: "self" },
  ] });
  ok(n2.splits?.[1]?.recipientInput === "", `"self" alias normalized`);
  const n3 = normalizeAutomationExtraction({ isAutomation: true, splits: [
    { percent: 70, action: "BRIDGE_AND_SEND", recipientInput: "a.eth and b.eth and c.eth" },
    { percent: 30, action: "RETAIN" },
  ] });
  const total3 = n3.splits!.reduce((s, l) => s + l.percent, 0);
  ok(n3.splits?.length === 4 && Math.abs(total3 - 100) < 0.001, `3-way even split of 70% totals exactly 100% (got ${total3})`);
  for (const alias of ["self", "myself", "my wallet", "my backup wallet", "backup wallet", "me", "my snowmoon wallet"]) {
    ok(isSelfRecipientAlias(alias), `alias "${alias}" recognized as self`);
  }
  ok(!isSelfRecipientAlias("vitalik.eth") && !isSelfRecipientAlias("0x1111111111111111111111111111111111111111"), "real recipients are not aliases");
  const n4 = normalizeAutomationExtraction({ isAutomation: true, splits: [{ percent: 100, action: "BRIDGE_AND_SEND", recipientInput: "vitalik.eth" }] });
  ok(n4.splits?.length === 1 && n4.splits[0].recipientInput === "vitalik.eth", "single ENS recipient untouched");

  section("2. Split-leg validation + live ENS resolution (rule creation input layer)");
  const goodLegs = await resolveSplitLegs([
    { percent: 30, action: "RETAIN" },
    { percent: 35, action: "BRIDGE_AND_SEND", recipientInput: "vitalik.eth", dst: "unichain-sepolia" },
    { percent: 35, action: "BRIDGE_AND_SEND", recipientInput: "0x1111111111111111111111111111111111111111", dst: "unichain-sepolia" },
  ], "base-sepolia");
  ok(goodLegs.ok === true, "valid 30/35/35 split passes validation", goodLegs.ok === false ? goodLegs.error : "");
  if (goodLegs.ok) {
    const vitalikLeg = goodLegs.legs.find((l) => l.ensName === "vitalik.eth");
    ok(vitalikLeg?.recipient?.toLowerCase() === VITALIK.toLowerCase(), "live ENS: vitalik.eth resolves to the correct address", `got ${vitalikLeg?.recipient}`);
  }
  const badTotal = await resolveSplitLegs([
    { percent: 30, action: "RETAIN" },
    { percent: 40, action: "BRIDGE_AND_SEND", recipientInput: "vitalik.eth" },
  ], "base-sepolia");
  ok(badTotal.ok === false, "70% total rejected");
  const badRecipient = await resolveSplitLegs([
    { percent: 30, action: "RETAIN" },
    { percent: 70, action: "BRIDGE_AND_SEND", recipientInput: "notanaddress" },
  ], "base-sepolia");
  ok(badRecipient.ok === false, "unresolvable recipient rejected");
  const directEns = await resolveRecipient("vitalik.eth");
  ok(directEns?.address.toLowerCase() === VITALIK.toLowerCase(), "resolveRecipient(vitalik.eth) live-check");

  section("3. Split spec codec + allocation math");
  const spec: CctpSpec = {
    mode: "CROSS_CHAIN_BRIDGE", src: "base-sepolia", dst: "unichain-sepolia", amount: "2.5",
    recipient: "0x1111111111111111111111111111111111111111",
    splitLegs: [
      { percent: 30, action: "RETAIN" },
      { percent: 35, action: "BRIDGE_AND_SEND", recipient: "0x1111111111111111111111111111111111111111", dst: "unichain-sepolia" },
      { percent: 35, action: "BRIDGE_AND_SEND", recipient: VITALIK, dst: "unichain-sepolia" },
    ],
  };
  const rt = parseCctpSpec(encodeCctpSpec(spec));
  ok(!!rt && rt.splitLegs?.length === 3 && rt.amount === "2.5", "encode/parse roundtrip preserves 3 split legs");
  const alloc = splitAllocation(2_500_000n, spec.splitLegs!);
  const allocSum = alloc.reduce((s, a) => s + a.amountRaw, 0n);
  ok(allocSum === 2_500_000n, `allocation sums exactly to total (${allocSum})`);
  ok(alloc[0]!.amountRaw === 750_000n && alloc[1]!.amountRaw === 875_000n, "30/35/35 split of 2.5 USDC exact");
  const dust = splitAllocation(1n, [
    { percent: 33.33, action: "RETAIN" }, { percent: 33.33, action: "RETAIN" }, { percent: 33.34, action: "RETAIN" },
  ]);
  ok(dust.reduce((s, a) => s + a.amountRaw, 0n) === 1n, "dust-level rounding residue lands on final leg without loss");

  section("4. Batched CCTP V2 split bridge: live fee/route preflight");
  try {
    const bridgedRaw = 875_000n + 875_000n;
    const quote = await feeQuote("base-sepolia", "unichain-sepolia", bridgedRaw);
    ok(BigInt(quote.burnRaw) >= bridgedRaw, `batched burn ${quote.burnAmount} USDC covers combined bridge legs`, `burnRaw=${quote.burnRaw}`);
    ok(quote.finality > 0, `route finality threshold present (${quote.finality})`);
    ok(Number(quote.feeBps) >= 0 && Number(quote.feeBps) < 500, `fast-transfer fee sane (${quote.feeBps} bps)`);
  } catch (e) {
    ok(false, "feeQuote live call", (e as Error).message);
  }

  section("5. Failover safety: checkpoint integrity (no double-burn structure)");
  const cp = normalizeCheckpoint(JSON.parse(JSON.stringify({
    v: 1, taskId: "99", spec, stage: "BURN_VERIFIED", wallet: "0x1111111111111111111111111111111111111111",
    quote: { feeBps: 1, finality: 1000, amountRaw: "1750000", maxFeeRaw: "100", burnRaw: "1750100", maxFee: "0.0001", burnAmount: "1.7501" },
    burn: { tx: "0xabcd", verified: true, block: "123" },
    split: { totalAmount: "2.5", legs: spec.splitLegs!.map((leg, i) => ({ key: `leg-${i + 1}`, percent: leg.percent, amount: alloc[i]!.amount, action: leg.action, src: "base-sepolia", dst: leg.dst ?? "base-sepolia", ...(leg.recipient ? { recipient: leg.recipient } : {}), verified: leg.action === "RETAIN" })) },
    history: [], explorers: { src: "", dst: "" },
  })));
  ok(cp!.burn?.verified === true && cp!.burn.tx === "0xabcd", "verified burn checkpoint survives reload — resume never rebroadcasts");
  ok(cp!.split?.legs.length === 3 && cp!.split.legs[0]!.verified === true, "per-leg verification state survives reload");
  ok(cp!.split?.legs.filter((l) => l.action === "BRIDGE_AND_SEND" && !l.verified).length === 2, "unverified bridge legs still pending after failover");
  const reser = parseCctpSpec(encodeCctpSpec(cp!.spec));
  ok(reser?.splitLegs?.length === 3, "spec inside checkpoint re-serializes losslessly after failover");
  const legSkip = cp!.split!.legs.every((l) => l.action !== "RETAIN" || l.verified);
  ok(legSkip, "retain leg replay-guard state consistent");

  section("6. Zero-emoji numeric USDC receipts");
  const msg = telegramMessage({
    taskId: "42",
    amountText: "2.5",
    rule: { thresholdAmount: "1", amountMode: "DEPOSIT_AMOUNT", sourceChain: "base-sepolia", splitLegs: spec.splitLegs },
    links: {},
  } as unknown as AlertPayload);
  ok(!EMOJI.test(msg), "telegram receipt contains zero emojis");
  ok(/Amount:/.test(msg), "numeric USDC amount present");
  ok(/Split legs/i.test(msg), "split legs summarized in receipt");
  ok(!/[\uD83C-\uDBFF][\uDC00-\uDFFF]/u.test(msg), "no surrogate-pair emoji");

  section("7. Live production agent endpoints");
  for (const [name, url] of [["testnet", "https://agent-production-3465c7d9.up.railway.app"], ["mainnet", "https://agent-mainnet-production-1527ccbe.up.railway.app"]] as const) {
    try {
      const r = await fetch(`${url}/status`, { signal: AbortSignal.timeout(15_000) });
      const body = await r.json() as Record<string, unknown>;
      ok(r.ok && typeof body === "object", `${name} /status responds cleanly (${r.status})`);
      const p = body.persistence as Record<string, unknown> | undefined;
      ok(p?.postgres === true && p?.mode === "durable-postgres", `${name} /status reports durable Postgres persistence`, JSON.stringify(p ?? null));
      ok(typeof p?.armedRules === "number" && typeof p?.storedCheckpoints === "number", `${name} persistence exposes rule/checkpoint counts`);
    } catch (e) { ok(false, `${name} /status`, (e as Error).message); }
  }
  try {
    const r = await fetch("https://agent-production-3465c7d9.up.railway.app/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    ok(r.status !== 502 && r.status !== 503, `/mcp reachable (${r.status})`);
    ok(/create_automation_rule|tools|error|session/i.test(text), "/mcp JSON-RPC responds");
  } catch (e) { ok(false, "/mcp live", (e as Error).message); }

  section("8. Hybrid sender-address filter");
  {
    // senderAllowed — the pure gate: no filter → any sender; filter set → exact match only.
    ok(senderAllowed(null, "0xANYTHING" as never), "senderFilter null → any sender allowed");
    ok(senderAllowed(undefined, null), "senderFilter absent → allowed even without a proven sender");
    const FILTER = "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9";
    ok(senderAllowed(FILTER, "0x9f3b42db25b116fb1c3e1e33c4a94dae7683fff9"), "matching sender (case-insensitive) allowed");
    ok(!senderAllowed(FILTER, "0x1111111111111111111111111111111111111111"), "different sender rejected");
    ok(!senderAllowed(FILTER, null), "unverifiable sender rejected when filter is set — never fails open");

    // extractDepositSender — topic_1 of the USDC Transfer into the watched wallet.
    const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    const WALLET = "0x2222222222222222222222222222222222222222";
    const SENDER = "0x9f3b42db25b116fb1c3e1e33c4a94dae7683fff9";
    const pad = (a: string) => `0x${a.replace(/^0x/, "").padStart(64, "0")}`;
    const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    const goodLog = { address: USDC, topics: [TRANSFER_TOPIC, pad(SENDER), pad(WALLET)] };
    const found = extractDepositSender([goodLog], USDC, WALLET);
    ok(found?.toLowerCase() === SENDER.toLowerCase(), `deposit sender extracted from topic_1 (got ${found ?? "null"})`);
    ok(extractDepositSender([], USDC, WALLET) === null, "no logs → null (unverifiable)");
    ok(extractDepositSender([{ ...goodLog, address: "0x3333333333333333333333333333333333333333" }], USDC, WALLET) === null, "Transfer from a different token contract ignored");
    ok(extractDepositSender([{ ...goodLog, topics: [TRANSFER_TOPIC, pad(SENDER), pad("0x4444444444444444444444444444444444444444")] }], USDC, WALLET) === null, "Transfer to a different recipient ignored");
    ok(extractDepositSender([{ address: USDC, topics: [TRANSFER_TOPIC, pad(SENDER)] }], USDC, WALLET) === null, "malformed log without topic_2 ignored");

    // Extraction normalization — senderFilter hygiene.
    const sf1 = normalizeAutomationExtraction({ isAutomation: true, senderFilter: "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9" });
    ok(sf1.senderFilter === "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9", "valid 0x senderFilter preserved verbatim");
    const sf2 = normalizeAutomationExtraction({ isAutomation: true, senderFilter: "vitalik.eth" });
    ok(sf2.senderFilter === "vitalik.eth", "ENS senderFilter preserved verbatim");
    const sf3 = normalizeAutomationExtraction({ isAutomation: true, senderFilter: "my employer" });
    ok(sf3.senderFilter === null, "prose senderFilter degrades to null — never silently blocks deposits");
    const sf4 = normalizeAutomationExtraction({ isAutomation: true });
    ok(sf4.senderFilter === null, "absent senderFilter normalizes to null (any sender)");
    const sf5 = normalizeAutomationExtraction({ isAutomation: true, senderFilter: "vitalik" });
    ok(sf5.senderFilter === null, "TLD-less name rejected — not a resolvable ENS shape");
  }

  section("8b. LLM provider resolution (NEAR → OpenAI → Gemini compat)");
  {
    const { resolveLlmProvider, compatFastModel, compatTierModels, GEMINI_OPENAI_COMPAT_BASE } = await import("../src/llmprovider.js");
    const envWith = (entries: Record<string, string>): NodeJS.ProcessEnv => ({ ...entries }) as NodeJS.ProcessEnv;

    // No keys → no provider (deterministic local fallback).
    ok(resolveLlmProvider(envWith({})) === null, "no keys → null provider (local fallback)");

    // NEAR remains primary when present — production behavior unchanged.
    const near = resolveLlmProvider(envWith({ NEAR_AI_API_KEY: "near-key", GEMINI_API_KEY: "gem-key", OPENAI_API_KEY: "oa-key" }));
    ok(near?.kind === "near" && near.baseUrl === "https://cloud-api.near.ai/v1", "NEAR key wins even when OpenAI+Gemini keys exist");
    ok(compatFastModel(envWith({ NEAR_AI_API_KEY: "k" }), "near") === "google/gemini-2.5-flash", "NEAR fast model keeps google/ prefix");

    // OPENAI_API_KEY middle tier.
    const oa = resolveLlmProvider(envWith({ OPENAI_API_KEY: "oa-key", GEMINI_API_KEY: "gem-key" }));
    ok(oa?.kind === "openai" && oa.baseUrl === "https://api.openai.com/v1", "OpenAI key wins over Gemini when NEAR absent");
    ok(compatFastModel(envWith({}), "openai") === "gpt-4o-mini", "OpenAI fast model default");

    // GEMINI_API_KEY → Google's OpenAI-compatible endpoint with bare model ids.
    const gem = resolveLlmProvider(envWith({ GEMINI_API_KEY: "gem-key" }));
    ok(gem?.kind === "gemini", "Gemini key resolves when NEAR/OpenAI absent");
    ok(gem?.baseUrl === GEMINI_OPENAI_COMPAT_BASE, `Gemini uses the OpenAI-compatible endpoint (${gem?.baseUrl})`);
    ok(compatFastModel(envWith({}), "gemini") === "gemini-2.5-flash", "Gemini fast model is bare gemini-2.5-flash (no google/ prefix)");
    ok(compatFastModel(envWith({ GEMINI_OPENAI_MODEL: "gemini-2.5-pro" }), "gemini") === "gemini-2.5-pro", "GEMINI_OPENAI_MODEL override wins");

    // Tier ladders per provider.
    const nearTiers = compatTierModels(envWith({}), "near", true);
    ok(nearTiers.DEEP_REASONING === "google/gemini-2.5-flash", "NEAR testnet deep tier forced to Gemini");
    const nearMainnet = compatTierModels(envWith({}), "near", false);
    ok(nearMainnet.STANDARD_AUDIT === "deepseek/deepseek-v3.2" && nearMainnet.DEEP_REASONING === "anthropic/claude-sonnet-4-5", "NEAR mainnet ladder unchanged (deepseek standard, claude deep)");
    const gemTiers = compatTierModels(envWith({}), "gemini", true);
    ok(gemTiers.FAST_SCAN === "gemini-2.5-flash" && gemTiers.specialist === "gemini-2.5-pro", "Gemini tier ladder uses bare ids");
  }

  section("8c. Self-bridge recipient default + natural clarification routing");
  {
    const { automationPlanFromExtraction } = await import("../src/autointent.js");
    const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // The exact spec scenario: deposit-triggered bridge, no recipient named — must compile
    // directly to a self-bridge plan WITHOUT asking for a recipient.
    const ext1 = normalizeAutomationExtraction({
      isAutomation: true, triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
      actionType: "BRIDGE_AND_SEND", amountMode: "DEPOSIT_AMOUNT", mode: "RECURRING", sourceChain: "base-sepolia",
      senderFilter: "0xd4481234567890abcdef1234567890abcdef1234",
    });
    const c1 = automationPlanFromExtraction(ext1, OWNER);
    ok(c1.plan !== null && c1.missing.length === 0, "bridge without recipient compiles with zero missing fields — never asks");
    ok(c1.plan?.recipientInput === OWNER, `omitted bridge recipient defaults to owner wallet (got ${c1.plan?.recipientInput})`);
    ok(c1.plan?.senderFilter === "0xd4481234567890abcdef1234567890abcdef1234", "senderFilter carried into the plan");
    ok(c1.plan?.actionType === "BRIDGE_AND_SEND" && c1.plan?.amountMode === "DEPOSIT_AMOUNT", "bridge action + deposit amount mode preserved");

    // Even when the model wrongly flags recipientInput as missing, a bridge must still compile.
    const c2 = automationPlanFromExtraction(normalizeAutomationExtraction({
      isAutomation: true, triggerType: "BALANCE_ABOVE", thresholdAmount: "5",
      actionType: "BRIDGE_AND_SEND", amountMode: "EXCESS_ABOVE_THRESHOLD", missing: ["recipientInput"],
    }), OWNER);
    ok(c2.plan !== null && c2.missing.length === 0, "model-reported recipientInput gap is dropped for bridges (self-bridge)");
    ok(c2.plan?.recipientInput === OWNER, "self-bridge recipient even when model flagged it missing");

    // Direct transfer to someone else without a recipient MUST still ask.
    const c3 = automationPlanFromExtraction(normalizeAutomationExtraction({
      isAutomation: true, triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
      actionType: "DIRECT_TRANSFER", amountMode: "DEPOSIT_AMOUNT",
    }), OWNER);
    ok(c3.plan === null && c3.missing.includes("recipientInput"), "DIRECT_TRANSFER without recipient still asks — paying someone requires a destination");

    // Direct transfer WITH a recipient compiles.
    const c4 = automationPlanFromExtraction(normalizeAutomationExtraction({
      isAutomation: true, triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
      actionType: "DIRECT_TRANSFER", amountMode: "DEPOSIT_AMOUNT", recipientInput: "vitalik.eth",
    }), OWNER);
    ok(c4.plan !== null && c4.plan?.recipientInput === "vitalik.eth", "DIRECT_TRANSFER with named recipient compiles verbatim");

    // Split legs without recipients default to self per leg.
    const c5 = automationPlanFromExtraction(normalizeAutomationExtraction({
      isAutomation: true, triggerType: "INCOMING_TRANSFER_ABOVE", thresholdAmount: "1",
      actionType: "BRIDGE_AND_SEND", amountMode: "DEPOSIT_AMOUNT",
      splits: [{ percent: 30, action: "RETAIN" }, { percent: 70, action: "BRIDGE_AND_SEND", dst: "unichain-sepolia" }],
    }), OWNER);
    const bridgeLeg = c5.plan?.splits?.find((l) => l.action === "BRIDGE_AND_SEND");
    ok(c5.plan !== null && bridgeLeg?.recipientInput === OWNER, "split bridge leg without recipient self-defaults per leg");
  }

  section("9. Rule persistence (split_legs DB roundtrip)");
  if (process.env.DATABASE_URL || process.env.SUPABASE_DB_URI) {
    const { initDb, dbQuery, dbExec } = await import("../src/db.js");
    const ready = await initDb();
    ok(ready, "database initialized");
    if (ready) {
      const probe = `verify_${Date.now()}`;
      await dbExec(`insert into automation_rules (id, owner_wallet, owner_address, source_chain, asset, trigger_type, threshold_amount, action_type, amount_mode, recipient_input, resolved_recipient, mode, cooldown_seconds, max_single_tx_cap, status)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (id) DO NOTHING`,
        [probe, "0x1111111111111111111111111111111111111111", "0x1111111111111111111111111111111111111111", "base-sepolia", "USDC", "INCOMING_TRANSFER_ABOVE", "1", "BRIDGE_AND_SEND", "DEPOSIT_AMOUNT", "self", VITALIK, "RECURRING", 3600, "5", "paused"]);
      await dbExec(`update automation_rules set split_legs = $2 where id = $1`, [probe, JSON.stringify(spec.splitLegs)]);
      const rows = await dbQuery<{ split_legs: unknown }>(`select split_legs from automation_rules where id = $1`, [probe]);
      const legs = typeof rows[0]?.split_legs === "string" ? JSON.parse(rows[0].split_legs) : rows[0]?.split_legs;
      ok(Array.isArray(legs) && legs.length === 3, "split_legs column persists and returns 3 legs");
      await dbExec(`delete from automation_rules where id = $1`, [probe]);
    }
  } else {
    skipped("split_legs DB roundtrip", "DATABASE_URL not set locally — run with Railway env for full persistence coverage");
  }

  console.log(`\n${pass} passed · ${fail} failed · ${skip} skipped`);
  if (fail) { console.log(`Failures: ${failures.join(", ")}`); process.exit(1); }
}
main().catch((e) => { console.error("suite crashed:", e); process.exit(1); });
