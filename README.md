# SnowMoon Omni

**Autonomous, offline-resilient AI security-audit escrow, powered by Reactive Network.**

AI reasons. Code enforces. Reactive monitors & reacts.

> **⚠️ Network Notice — Testnet Only:** Mainnet deployment is currently incomplete and disabled in the UI. Please do **not** attempt Mainnet transactions yet — use **Testnet** (`Base Sepolia`, `Unichain Sepolia`, and `Reactive Lasna 5318007`) only.

Choose a network profile: Base Sepolia (`84532`) + Reactive Lasna (`5318007`) for testing, or Base (`8453`) + Reactive (`1597`) with real USDC and micro-budgets for mainnet. A primary AI agent does the work and proves it is alive with on-chain heartbeats. Reactive can fail over to a backup, quarantine repeatedly failed agents, and trip the FloatPool circuit breaker during escalation bursts.

No keeper bot and no cron server: every timeout is enforced by the Origin Tx → Reactive Tx → Callback Tx loop.

```
┌────────────────────────── Base Sepolia (84532) ──────────────────────────┐
│  Circle USDC ──► SnowMoonEscrow                                          │
│               createTask / sendHeartbeat / submitWork / approveWork      │
│               emits TaskCreated, AgentHeartbeat, WorkSubmitted, …        │
│               callbacks: onAgentOffline / onReviewTimeout /              │
│                          onExecutionExpired   ◄──── Callback Proxy       │
└──────────────┬───────────────────────────────────────────▲───────────────┘
        1. Origin Tx (event log)                    3. Callback Tx
               ▼                                           │
┌────────────────────────── Reactive Lasna (5318007) ──────┴───────────────┐
│  SnowMoonReactive.react()   2. Reactive Tx                               │
│   · mirrors every task (status, lastHeartbeat, deadlines)                │
│   · on every wake-up compares block.timestamp against the timers         │
│   · requests a callback when one has lapsed                              │
└──────────────────────────────────────────────────────────────────────────┘
        ▲ agent/  primary + backup AI workers (viem, NEAR AI, Express)
        ▲ frontend/  Next.js dashboard (RainbowKit + wagmi + viem)
```


## Live deployment (for judges)

**Dashboard:** https://snowmoon-omni-app.vercel.app (locked to **Testnet** — Mainnet is disabled until deployment is complete; claim free test USDC from the Circle faucet). This is the single canonical deployment — the MCP server metadata and every backend reference standardize on this domain.

| Contract | Chain | Address |
|---|---|---|
| `SnowMoonEscrow` | Base mainnet (8453) | [`0xfd3b02772afcaa74023c90e8c3a6aca4dfcf21db`](https://basescan.org/address/0xfd3b02772afcaa74023c90e8c3a6aca4dfcf21db) |
| `SnowMoonFloatPool` | Base mainnet (8453) | [`0xf00150705188661fcd03d0dd35a97ad09e133bf6`](https://basescan.org/address/0xf00150705188661fcd03d0dd35a97ad09e133bf6) |
| `SnowMoonReactive` | Reactive mainnet (1597) | [`0x9d620fd3be140f1c227876ccf208c8bd5e11d5a4`](https://reactscan.net/address/0x9d620fd3be140f1c227876ccf208c8bd5e11d5a4) |
| `SnowMoonEscrow` | Base Sepolia (84532) | [`0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e`](https://sepolia.basescan.org/address/0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e) |
| `SnowMoonFloatPool` | Base Sepolia (84532) | [`0xb42009d20F470631B253F4B01781A1eaC7BE29ed`](https://sepolia.basescan.org/address/0xb42009d20F470631B253F4B01781A1eaC7BE29ed) |
| `Circle USDC (EIP-3009)` | Base Sepolia (84532) | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| `SnowMoonReactive` | Reactive Lasna (5318007) | [`0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8`](https://lasna.reactscan.net/address/0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8) |

Mainnet five-act proof hashes (task #3): see [Mainnet proof run](#mainnet-proof-run-task-3-050-usdc-all-five-acts).

**Judge quickstart (no contract experience needed):**
1. Open the dashboard (already locked to **Testnet**), connect a wallet, and claim USDC from the [Circle faucet](https://faucet.circle.com).
2. Type a plain-English request, e.g. "audit https://github.com/owner/repo". The pre-flight rules board asks for any missing target, chain or budget and blocks private/404 repos before any USDC moves.
3. Click **Lock & Dispatch**. The terminal opens and streams the run: lock, heartbeats, Reactive watchdog, optional FloatPool advance + x402 specialist, delivery.
4. Use **Preview** (gated teaser), then **Accept & Settle** (pool repaid first, agent paid net) or **Reject & Refund** (reason required). Walk away at any point: Reactive enforces every timer on-chain.

Older testnet sets (v1–v6) are retired; their settled tasks stay on-chain. The reactive contract wakes on the Reactive `Cron10` topic (about every 10 s) while tasks are active.

### Verified full-loop executions (Testnet, December 2026)

End-to-end USDC automation runs — natural-language prompt → escrow lock → CCTP V2 burn → Circle Iris attestation → mint → recipient delivery → trustless auto-settlement — verified on-chain:

| Task | Flow | Proof |
|---|---|---|
| **#176** | Deposit-triggered automation rule — multi-split atomic execution (30% retain · 35% + 35% bridged legs, one escrow task) | escrow events on [`SnowMoonEscrow`](https://sepolia.basescan.org/address/0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e#events) |
| **#177** | 1 USDC split bridge Base Sepolia → Unichain Sepolia, `vitalik.eth` resolved live on Ethereum mainnet | auto-settlement: [`0x8c207e36…3851a83`](https://sepolia.basescan.org/tx/0x8c207e36e4572b514ccc6db6298dcad5c23d41b8e4e6a8d59d760331f3851a83) |
| **#178** | 0.5 USDC bridge Base Sepolia → Unichain Sepolia, delivery verified + auto-settled | burn: [`0xe2e23a56…f719d10`](https://sepolia.basescan.org/tx/0xe2e23a56ff2cfa9fcc5e7c96a53460cd815e47e6623c138316b64dd05f719d10) · delivery: [`0x5dd7c9c8…0fb4e9f`](https://unichain-sepolia.blockscout.com/tx/0x5dd7c9c818fa7da19375e7732e49809508726bce9dcdfe7af062489760fb4e9f) · settlement: [`0xe8dafd96…02bd3ba2`](https://sepolia.basescan.org/tx/0xe8dafd9643644e1d194be1e595e725875d07d4906abf4884f3ed419502bd3ba2) |

**Shipped feature surface:** natural-language bridging/transfers/automation rules in chat (self-bridge by default when no recipient is named), multi-split atomic treasury routing with even-split expansion and ENS resolution, hybrid optional sender-address filters on deposit triggers (`senderFilter`), Postgres-durable rules/checkpoints surviving redeploys, Telegram + email delivery receipts fired at `DELIVERY_VERIFIED`, live step-by-step MCP progress (`execute_financial_task` non-blocking + structured `get_task_status` steps) for ChatGPT/Claude/Gemini/Cursor, cross-surface Recent Executions board, RPC failover transport everywhere (Alchemy/premium primary → official → public fallback), and LLM provider chain (`NEAR_AI_API_KEY` → `OPENAI_API_KEY` → `GEMINI_API_KEY` via Google's OpenAI-compatible endpoint).

## Reactive MCP Integration (`https://mcp.rnk.dev/mcp`)

The workforce calls the official **Reactive Network MCP server** (public, zero-auth, streamable HTTP; client in [`agent/src/reactiveMcp.ts`](agent/src/reactiveMcp.ts)) at three points:

| Touchpoint | MCP tools | What the user sees |
|---|---|---|
| **Audit verification** — any audited file using `IReactive`, `AbstractReactive`, `subscribe(`, `REACTIVE_IGNORE` or `react(` | `check_rc_source`, `validate_subscription` (each `*_TOPIC_0` constant checked against the declared event, e.g. `uint` vs `uint256`) | A **Reactive MCP Verification** section merged into the report *before* it is hashed on-chain, and a **Verified via Reactive MCP** badge in the gated Preview and the full report |
| **Live watchdog health** — `GET /api/reactive-mcp/health` on each agent | `get_rc_health`, `list_subscriptions` for `SnowMoonReactive` on Reactive Mainnet `1597` and Lasna `5318007` | Balance, `inDebt`, active subscriptions logged in the Live Terminal when every task starts; **Reactive MCP · Connected** in the Workforce panel |
| **Callback & error tracing** — every Reactive dispatch (failover, refund, auto-release, escalation), circuit-breaker trip, declined advance, or escalation with no reaction after 120 s | `trace_reactive_tx`, `explain_error`, `trace_origin_event` | Decoded official diagnostics streamed into the Live Terminal and listed under the task's Five-Act Proof Ledger |

All MCP calls are read-only. `SnowMoonReactive` inherits `AbstractPayer.pay()`, so `get_rc_health`'s `LOW_RESERVES` note (system-contract reserves are 0) is expected: the contract's own REACT balance settles debt.

## SnowMoon Omni Remote MCP Server (`POST /mcp`)

The agent exposes a **Streamable HTTP MCP server** at `https://<agent>/mcp` so ChatGPT, Claude, Gemini and Cursor can run SnowMoon Omni tasks directly.

**Auth & safety** — a signed-in user generates a per-wallet Bearer key (`sm_mcp_…`) from the **Connect AI (MCP)** modal in the web app. Keys are stored hashed (SHA-256), bound to the user's Circle Agent Wallet, and carry guardrails: per-transaction cap (default 5 USDC), daily cap (default 20 USDC), a strict Base Sepolia ⇄ Unichain Sepolia chain allowlist, and per-key rate limiting. Financial tools are two-step: `prepare_financial_task` runs the 6-point Pre-Flight Gate and returns a 2-minute single-use `confirmationToken`; only `execute_financial_task` spends funds.

**Tools** — `get_wallet_status` · `prepare_financial_task` · `execute_financial_task` · `run_repo_audit` · `get_task_status` · `get_reactive_health`. Execution locks the 0.01 USDC watchdog fee in escrow, streams `notifications/progress` (`ESCROW_LOCKED → BURN_VERIFIED → ATTESTATION_READY → MINT_VERIFIED → DELIVERY_VERIFIED`), and auto-settles after RPC-verified delivery.

**Client stop → Reactive failover** — if the AI client aborts the request mid-task (`notifications/cancelled` or a connection close), the run behaves exactly like the web app's Stop button: before the escrow lock it aborts with zero funds moved; after the lock it suspends Primary heartbeats (`[MCP Client Stopped]`), Reactive Lasna counts the missed heartbeat on-chain, records a strike and fails the task over to the Backup Agent, which finishes delivery from the checkpoint. `get_task_status` then returns the `Completed On-Chain · Reactive Failover Verified` receipt — and the same task appears in the web app history.

## Five acts: one watchdog for liveness and liquidity

SnowMoon Omni now combines Reactive Network's watchdog with a Snapfall-style working-capital pool. The same Origin → Reactive → Callback proof chain covers crashes **and** capital.

| Act | What happens | Proof |
|---|---|---|
| 1. Lock | Client locks USDC in `SnowMoonEscrow`; the primary agent starts and heartbeats on-chain | `TaskCreated`, `AgentHeartbeat` |
| 2. Failover | Kill the primary: Reactive Lasna sees the missed heartbeat and calls `onAgentOffline`; the backup takes over | Origin → Reactive → `TaskReassigned` |
| 3. Escalate | `verifyDeliverable()` fails twice, NEAR AI is unavailable, or the operator presses **Trigger Escalation / Force Specialist**: the agent emits `EscalationRequested`; Reactive calls back `onEscalationApproved` | Origin → Reactive → `EscalationApproved` |
| 4. Advance + hire | Inside that callback `SnowMoonFloatPool` advances working capital to the active agent (rate from its on-chain record). The agent hires a deep-reasoning specialist over **x402**: `402 Payment Required` → EIP-3009 `transferWithAuthorization` signed by the agent → settled on Base Sepolia before the work is released | `AdvanceIssued`, USDC `AuthorizationUsed` |
| 5. Waterfall | The merged report is submitted. On approval (or Reactive auto-release) `_payout` repays the pool **first** (principal + 2% fee) and pays the agent the net, in one transaction; the agent's advance rate rises 5% | `AdvanceSettled`, `AdvanceRepaid`, `RateChanged` |

**Credit curve:** `rate = clamp(50% + 5% × accepted − 15% × written off, 30%, 85%)`. Fee 2%, of which 20% funds a first-loss reserve. A refunded task writes its advance off against the reserve first, then LP capital. Advances only go to allowlisted worker wallets, one per task, capped at 25% of pool assets per agent and 80% utilization.

**Profile-aware x402:** the agent reads the configured USDC EIP-712 name/version, supports v1 and v2 headers, and defaults to a self-facilitator. `X402_FACILITATOR=http` (or `circle`) enables an HTTP facilitator adapter.

**Demo:** open the terminal drawer, press **Trigger Escalation / Force Specialist** (beside **Kill Primary AI Agent**), lock a task, and watch: escalation → Reactive callback → FloatPool advance → x402 payment → merged report → Approve & Pay → pool repaid first. The **Float Pool** page shows TVL, idle liquidity, outstanding advances, reserve, per-agent rates and rate history.

## Repository layout

| Path | What it is |
|---|---|
| `contracts/` | Foundry project: `MockUSDC`, `SnowMoonEscrow`, `SnowMoonReactive`, tests, deploy scripts |
| `agent/` | TypeScript worker: primary + backup agents, NEAR AI model router, kill-switch HTTP API |
| `frontend/` | Next.js App Router + Tailwind dashboard, visual identity ported from [zaxcrypto/SnowMoon](https://github.com/zaxcrypto/SnowMoon) |

## Task lifecycle

```
OPEN ──heartbeat──► IN_PROGRESS ──submitWork──► SUBMITTED ──approveWork──► APPROVED
  │                     │                           └──onReviewTimeout──► AUTO_RELEASED
  └──onAgentOffline─────┴──► REASSIGNED ──submitWork──► SUBMITTED
OPEN / IN_PROGRESS / REASSIGNED ──onExecutionExpired──► REFUNDED
```

| Budget | Tier | Default NEAR AI model |
|---|---|---|
| < 5 USDC | `FAST_SCAN` | `google/gemini-2.5-flash` |
| 5–14.99 USDC | `STANDARD_AUDIT` | `deepseek/deepseek-v3.2` |
| ≥ 15 USDC | `DEEP_REASONING` | `anthropic/claude-sonnet-4-5` |

## The four edge cases

| # | Risk | How it is handled |
|---|---|---|
| 1 | Block-number timers break across chains | Every timer in both contracts uses `block.timestamp`. `block.number` is never read. |
| 2 | "Zombie" primary submits after failover | `sendHeartbeat` and `submitWork` require `msg.sender == getActiveAgent(taskId)` and a status of `OPEN`, `IN_PROGRESS` or `REASSIGNED`. After `onAgentOffline`, the active agent is the backup, so the primary reverts with `NotActiveAgent`. Callbacks that arrive late (task already submitted, paid or refunded, or the timer no longer lapsed) change nothing and emit `CallbackSkipped`, so nothing is paid twice. |
| 3 | Dead air: a crashed agent emits no event, so `react()` never runs | While any task is active, `SnowMoonReactive` also subscribes to a high-traffic Base Sepolia contract's `Sync` and `Swap` (V2 and V3) logs and, optionally, a Reactive Cron topic. Each of those wakes `react()`, which sweeps the timers. `triggerTick()` on the escrow is a manual wake-up for demos. The extra subscriptions are dropped when no task is active, to save gas. |
| 4 | Callbacks stop when a contract runs out of gas funds | Both constructors are `payable` and the deploy scripts fund them (`REACTIVE_GAS_RESERVE`, `CALLBACK_GAS_RESERVE`). Both expose `coverDebt()` and accept top-ups via `receive()`. |

Sweeps are bounded (12 tasks scanned and 3 callbacks requested per `react()`, round-robin) so a wake-up always fits the reactive gas cap, and a 20-second cooldown stops duplicate callback requests.

## Reactive Network version

The contracts target the current **Reactive Omni** stack ([`reactive-lib-omni`](https://github.com/Reactive-Network/reactive-lib-omni)): system contract `0x8888…8888`, `react()` guarded by `onlySystem`, callbacks requested with `requestCallbackV_1_0`. The Base Sepolia callback proxy defaults to `0x476F44b11F5C942c58f4c8E3d0300E5710743585` and can be overridden with `CALLBACK_PROXY_ADDRESS`. Check the [Reactive docs](https://dev.reactive.network/origins-and-destinations) for the current addresses before deploying.

## 1. Contracts

Requires [Foundry](https://getfoundry.sh).

```bash
git clone --recurse-submodules https://github.com/zaxcrypto/Snowmoon-Omni
cd Snowmoon-Omni/contracts
forge build
forge test -vvv
```

The Foundry suite covers task lifecycle, pool-first waterfall, callback authorization, quarantine/strike memory, escalation dedupe and circuit-breaker windows, exposure and depositor controls, and both tier profiles.

### Deploy

Select the RPC profile matching the chain you are deploying to. The Base mainnet script requires the real Base USDC address plus explicit `POOL_MAX_ADVANCE` and `MAX_TOTAL_EXPOSURE`; it never deploys or mints MockUSDC and defaults to a zero pool seed.

```bash
cp .env.example .env    # set PRIVATE_KEY, optionally WAKE_UP_CONTRACT and CRON_TOPIC
source .env

# 1. Deploy Reactive contract on Lasna or Reactive mainnet
forge script script/DeployReactive.s.sol --rpc-url "$REACTIVE_RPC_URL" --broadcast
export REACTIVE_ADDRESS=0x...

# 2. Deploy the matching Base profile
forge script script/DeployBase.s.sol --rpc-url "$BASE_RPC_URL" --broadcast
export ESCROW_ADDRESS=0x...
export FLOAT_POOL_ADDRESS=0x...

# 3. Wire the one-time escrow + FloatPool subscriptions
forge script script/DeployReactive.s.sol:WireReactive --rpc-url "$REACTIVE_RPC_URL" --broadcast
```

### Current Base Sepolia / Lasna v7 deployment

- Base Sepolia (chain 84532): Escrow `0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e`, FloatPool `0xb42009d20F470631B253F4B01781A1eaC7BE29ed`, official Circle USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`.
- Reactive Lasna (chain 5318007): `SnowMoonReactive` `0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8`.
- Base contracts were deployed at block `61957424`; the Reactive contract was deployed at block `8938995`. Testnet task ids start at #111 on this deployment.
- Configured primary and backup agents: `0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4` and `0x0FCbD06cc0675F4baFD920E21d9046498337600E`.
- Testnet agent: https://agent-production-3465c7d9.up.railway.app

### Current Base mainnet / Reactive mainnet deployment

- Base (chain 8453): Escrow `0xfd3b02772afcaa74023c90e8c3a6aca4dfcf21db`, FloatPool `0xf00150705188661fcd03d0dd35a97ad09e133bf6`, real USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.
- Reactive mainnet (chain 1597): `SnowMoonReactive` `0x9d620fd3be140f1c227876ccf208c8bd5e11d5a4`.
- Base contracts were deployed at block `59741330`; the Reactive contract was deployed at block `9811687`.
- Mainnet agent: https://agent-mainnet-production-1527ccbe.up.railway.app
- Both profiles use primary `0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4` and backup `0x0FCbD06cc0675F4baFD920E21d9046498337600E`.

Use `NETWORK=base-sepolia` for testnet or `NETWORK=base` for mainnet in the agent. Testnet tiers/cap remain 5/15/1,000 USDC; Base mainnet uses 0.50/1.00/1.00 USDC. Mainnet presets are 0.10, 0.50 and 1.00 USDC.

Maintenance:

```bash
# top up and settle gas debt
cast send $ESCROW_ADDRESS --value 0.01ether --rpc-url $BASE_SEPOLIA_RPC_URL --private-key $PRIVATE_KEY
cast send $ESCROW_ADDRESS "coverDebt()" --rpc-url $BASE_SEPOLIA_RPC_URL --private-key $PRIVATE_KEY
cast send $REACTIVE_ADDRESS "coverDebt()" --rpc-url $REACTIVE_LASNA_RPC_URL --private-key $PRIVATE_KEY
```

### Mainnet proof run (task #3, 0.50 USDC, all five acts)

| Act | Transaction |
|---|---|
| 1. Lock 0.50 USDC | [0xb865…fdc3](https://basescan.org/tx/0xb8657207a805d3cdce593d82584abf648d9605be1893417dc2a9f3dbf930fdc3) |
| 2. EscalationRequested | [0x24dd…d009](https://basescan.org/tx/0x24dd2156eef9c0ec504ab7a5f4047095fe3d317754225aaf54b836da18bad009) |
| 3. Reactive 1597 → FloatPool advance 0.275 | [Reactscan 0xaf09…bafc0](https://reactscan.net/tx/0xaf09add4046022826fa9b413c85aca5f2b77e7a43ad2858e2a21e8b2eabbafc0) · [advance 0xcd47…8360](https://basescan.org/tx/0xcd47ff899df5d84ca1dd4115bc3190cda7ab43ec6033679432d3234f5e3d8360) |
| 4. x402 specialist paid 0.03 USDC | [0x5d6e…d987](https://basescan.org/tx/0x5d6e435d4b4592af60e400249f39a1d75551281e79ad5d3711ad856e0a00d987) |
| 5. Settlement: pool repaid 0.2805 first, agent net 0.2195 | [0x10f0…f442](https://basescan.org/tx/0x10f0fc5e89a230771ea7ee62c2b8720ef54c0eebb467d3e88662740df126f442) |

Cap enforcement on mainnet: task #2's 0.55 USDC advance exceeded `maxAdvance` (0.50) and was declined on-chain with `AdvanceTooLarge` ([callback](https://basescan.org/tx/0x108a3c86b10bd90bfc34c18744b6fcb650242564268293803de099a977d9534a)).

## 2. Agent

```bash
cd agent
npm install
cp .env.example .env    # ESCROW_ADDRESS + two funded agent keys
npm run build
npm start
```

One process runs both workers. The primary handles `TaskCreated`; the backup handles `TaskReassigned`. While auditing, a worker calls `sendHeartbeat()` every `max(10, heartbeatInterval / 2)` seconds. If the escrow rejects it with `NotActiveAgent` or `InvalidStatus`, the worker stands down instead of retrying.

### Capabilities

Every task carries one of six capabilities, stored on-chain as a `[snowmoon:capability=<id>]` header on the task spec (older tasks without it are Security Audits): `security-audit`, `analysis`, `research`, `code-review`, `summarization`, `data-extraction`. `agent/src/capabilities.ts` holds a strict playbook per capability (DOs, DON'Ts, required output sections, verification standard), ported from the SnowMoon capability rules. The rules apply even when the client gives no instructions: a Security Audit always runs the Reentrancy, Access Control, Arithmetic & Logic and External Calls & DoS checklist, classifies severity as Critical/High/Medium/Low, and gives an exploit scenario and patched code per finding.

Source files reach the model with a line-number gutter. GitHub file and repo links in the task are fetched by the worker (repos: the highest-risk files first). After the model answers, the worker checks the deliverable for every required section, checklist item and valid line reference; if anything is missing it asks for one corrected pass, and anything still missing is listed under "Verification Notes".

Audits go to NEAR AI Cloud, `https://cloud-api.near.ai/v1/chat/completions` (the older `api.near.ai` endpoint now returns HTTP 410), with the model chosen by tier. With `NEAR_AI_API_KEY` blank, or if the request fails, a deterministic rule-based analyzer produces the report (reentrancy, access control, timestamp and block pitfalls, gas). The report is stored by the worker and its URL plus SHA-256 is written on-chain; the dashboard re-hashes what it downloads.

| Endpoint | Purpose |
|---|---|
| `GET /status` | `{ primaryAlive, backupAlive, activeTasks, … }` |
| `POST /kill-primary` | Halts the primary's heartbeats and audits immediately |
| `POST /revive-primary` | Restarts the primary for the next run |
| `GET /reports/:taskId` | Markdown audit report |
| `POST /preflight` | Free Chat-mode check: `{ capability, input, budgetUsdc, history? }` → verdict (`ready`, `needs_input`, `mismatch`), detected input, execution plan, reply. Uses the Fast model; 30 requests per IP per 10 minutes |
| `GET /capabilities` | The six capability playbooks (sections and checklist) |
| `GET /logs?after=<seq>` | Live terminal events (audit locked, heartbeats, kill, Reactive callbacks, submissions) |
| `GET /proof/:taskId` | 3-Tx proof for one audit: Origin, Reactive and Callback tx hashes |

The worker also indexes every escrow event from `ESCROW_DEPLOY_BLOCK` and every `CallbackDispatched` log on Lasna from `REACTIVE_DEPLOY_BLOCK`. It reads logs from `LOG_RPC_URL` in `LOG_BLOCK_RANGE` chunks: public Base Sepolia allows 200-block `eth_getLogs`, while Alchemy's free tier allows only 10, so keep logs on the public node even when `BASE_SEPOLIA_RPC_URL` is Alchemy.

The control endpoints have no authentication. Run the worker on localhost or behind your own access control.

## 3. Frontend

```bash
cd frontend
npm install
cp .env.example .env.local   # contract + agent addresses
npm run build
npm run dev                  # http://localhost:3000
```

Browser reads go through the `/api/rpc` route, which forwards read-only JSON-RPC methods to the server-only `BASE_SEPOLIA_RPC_URL`, so a keyed RPC URL never reaches the browser bundle. The 3-Tx proof ledger and the live terminal come from the agent's `/proof` and `/logs` endpoints.

Wallets: with `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` blank, RainbowKit offers the injected browser wallet only, so no API key is needed.

The workspace is a single prompt composer: `+` attaches `.sol .rs .ts .js .py .md` files (or drop them in), `@` or the strip under the box picks the capability, the budget pill sets the USDC tier and timers, and Worker routing sets the primary and backup wallets. Sending always runs the free NEAR AI preflight first; its reply has a **Lock N USDC & Run** button that approves and locks USDC in the escrow. The **Terminal** button in the top bar opens the slide-over drawer with the live agent stream, the kill switch, and the selected task's deliverable, Approve & Pay and 3-Tx proof. The left rail switches to the Tasks & Escrow Ledger and Workforce & Reactive Health views.

## Live failover demo

1. Connect a wallet on Base Sepolia and click **Mint 1,000 Test USDC**.
2. Paste Solidity code (or click the SnowVault suggestion), pick **15 USDC · Deep** and **Demo Fast-Mode** (60s heartbeat, 120s review, 300s execution) and send. When the preflight reply appears, click **Lock 15 USDC & Run**. The terminal drawer opens on the new task.
3. The primary agent picks the task up and the heartbeat bar keeps refilling.
4. Click **Kill Primary AI Agent** in the drawer. The bar runs down to zero.
5. Reactive Lasna detects the lapsed heartbeat and calls `onAgentOffline`. The card flips to **Reassigned** and the proof ledger shows the three transactions. If Base Sepolia is quiet, click **Send Wake-Up Tick**.
6. The backup agent submits the report. Click **Approve & Pay**, or wait 120 seconds for the auto-release.
7. Click **Revive Primary AI** before the next run.

### 3-Tx proof

| Step | Chain | What to look for | Explorer |
|---|---|---|---|
| Origin Tx | Base Sepolia | The log that woke `react()` (escrow event, DEX `Sync`/`Swap`, or `HeartbeatTick`) | `https://sepolia.basescan.org/tx/…` |
| Reactive Tx | Reactive Lasna | `SnowMoonReactive` emits `CallbackDispatched(taskId, kind, originChainId, originTxHash)` | `https://lasna.reactscan.net/tx/…` |
| Callback Tx | Base Sepolia | Escrow emits `TaskReassigned`, `TaskCompleted(autoReleased = true)` or `TaskRefunded` | `https://sepolia.basescan.org/tx/…` |

## Local end-to-end run without testnets

```bash
anvil --chain-id 84532 --block-time 1
```

Deploy `MockUSDC` and `SnowMoonEscrow` with `forge create`, passing an Anvil account as the callback proxy and any address as the reactive contract. Start the agent and frontend against `http://127.0.0.1:8545`, then play the role of Reactive Network by calling `onAgentOffline(reactive, taskId)` from the proxy account.

## Licence

MIT
