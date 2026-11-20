import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createPublicClient, createWalletClient, defineChain, http, parseEther, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const agentDir = path.resolve(repo, "agent");
const rpcUrl = "http://127.0.0.1:18545";
const appUrl = "http://127.0.0.1:18787";
const mnemonic = "test test test test test test test test test test test junk";
const chain = defineChain({
  id: 84532,
  name: "Local Mock Base Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});
const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
let anvil: ChildProcess | undefined;
let agent: ChildProcess | undefined;
let anvilOutput = "";
let agentOutput = "";
let tempDir = "";
let testKeys: Hex[] = [];

function redact(text: string): string {
  let result = text;
  for (const key of testKeys) result = result.replaceAll(key, "[redacted]");
  for (const name of ["NEAR_AI_API_KEY", "GEMINI_API_KEY"]) {
    const secret = process.env[name];
    if (secret) result = result.replaceAll(secret, "[redacted]");
  }
  return result;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rpcReady(): Promise<boolean> {
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForRpc(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (anvil?.exitCode !== null && anvil?.exitCode !== undefined) throw new Error("Anvil exited before the local RPC became ready");
    if (await rpcReady()) return;
    await delay(200);
  }
  throw new Error("Anvil did not start on port 18545");
}

async function loadArtifact(file: string): Promise<{ abi: Abi; bytecode: Hex }> {
  const artifact = JSON.parse(await readFile(path.resolve(repo, file), "utf8")) as { abi: Abi; bytecode: { object: string } };
  return { abi: artifact.abi, bytecode: artifact.bytecode.object as Hex };
}

async function deploy(
  wallet: ReturnType<typeof createWalletClient>,
  artifactPath: string,
  args: unknown[] = [],
  value = 0n,
): Promise<{ address: Address; abi: Abi }> {
  const artifact = await loadArtifact(artifactPath);
  const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as never, value });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  assert(receipt.contractAddress, `deployment failed for ${artifactPath}`);
  return { address: receipt.contractAddress, abi: artifact.abi };
}

async function readSnowVault(): Promise<string> {
  const source = await readFile(path.resolve(repo, "frontend/src/lib/config.ts"), "utf8");
  const match = /export const SAMPLE_CONTRACT = `([\s\S]*?)`;/m.exec(source);
  assert(match?.[1], "could not load the SnowVault sample");
  return match[1];
}

async function waitForAgent(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (agent?.exitCode !== null && agent?.exitCode !== undefined) {
      throw new Error(`Agent exited before becoming ready: ${redact(agentOutput).slice(-1000)}`);
    }
    try {
      const response = await fetch(`${appUrl}/status`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const status = await response.json() as { treasury?: { taskId?: string; state?: string }[] };
        if (status.treasury?.some((record) => record.taskId === "1" && record.state === "executed")) return;
      }
    } catch {
      // The local server is still starting.
    }
    await delay(200);
  }
  throw new Error(`Agent did not start: ${redact(agentOutput).slice(-1000)}`);
}

async function main(): Promise<void> {
  assert(process.env.NEAR_AI_API_KEY && process.env.GEMINI_API_KEY, "load NEAR_AI_API_KEY and GEMINI_API_KEY from Railway before running this test");
  assert(!(await rpcReady()), "port 18545 already has an RPC server; refusing to write to an unknown local chain");
  tempDir = await mkdtemp(path.join(tmpdir(), "snowmoon-x402-local-"));
  anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", "18545", "--chain-id", "84532", "--mnemonic", mnemonic], { stdio: ["ignore", "pipe", "pipe"] });
  anvil.stdout?.on("data", (data: Buffer) => { anvilOutput += data.toString(); });
  anvil.stderr?.on("data", (data: Buffer) => { anvilOutput += data.toString(); });
  await waitForRpc();
  const rawKeys = [...anvilOutput.matchAll(/^\(\d+\)\s+(0x[0-9a-fA-F]{64})\s*$/gm)].map((match) => match[1] as Hex);
  assert(rawKeys.length >= 5, "could not read Anvil's local test accounts");
  testKeys = rawKeys;
  const accounts = rawKeys.slice(0, 5).map((key) => privateKeyToAccount(key));
  const [owner, primary, backup, client, specialist] = accounts as [typeof accounts[number], typeof accounts[number], typeof accounts[number], typeof accounts[number], typeof accounts[number]];
  const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpcUrl) });
  assert(await publicClient.getChainId() === 84532, "local RPC is not chain 84532");

  const token = await deploy(ownerWallet, "contracts/out/MockUSDC.sol/MockUSDC.json");
  const escrow = await deploy(ownerWallet, "contracts/out/SnowMoonEscrow.sol/SnowMoonEscrow.json", [
    owner.address, owner.address, token.address, 5_000_000n, 15_000_000n, 1_000_000_000n,
  ], parseEther("0.01"));
  const amount = 500_000n;
  for (const [to, value] of [[client.address, amount], [primary.address, 100_000n]] as const) {
    const hash = await ownerWallet.writeContract({ address: token.address, abi: token.abi, functionName: "mint", args: [to, value] } as never);
    await publicClient.waitForTransactionReceipt({ hash });
  }
  const clientWallet = createWalletClient({ account: client, chain, transport: http(rpcUrl) });
  let hash = await clientWallet.writeContract({ address: token.address, abi: token.abi, functionName: "approve", args: [escrow.address, amount] } as never);
  await publicClient.waitForTransactionReceipt({ hash });
  const target = `[snowmoon:capability=security-audit]\n${await readSnowVault()}`;
  hash = await clientWallet.writeContract({
    address: escrow.address, abi: escrow.abi, functionName: "createTask",
    args: [primary.address, backup.address, amount, 60n, 900n, 600n, target],
  } as never);
  await publicClient.waitForTransactionReceipt({ hash });

  const block = await publicClient.getBlockNumber();
  const dataDir = path.join(tempDir, "agent-data");
  const reportDir = path.join(dataDir, "reports");
  await mkdir(reportDir, { recursive: true });
  const seededRecord = [{
    taskId: "1", role: "primary", reason: "local x402 integration test", state: "executed",
    escalationTx: null, principal: "30000", fee: "0", specialistPrice: null, specialistTx: null,
    specialist: null, error: null, updatedAt: Date.now(),
  }];
  await writeFile(path.join(dataDir, "treasury.json"), JSON.stringify(seededRecord), "utf8");

  const environment = {
    ...process.env,
    NETWORK: "base-sepolia",
    BASE_SEPOLIA_RPC_URL: rpcUrl,
    LOG_RPC_URL: rpcUrl,
    ESCROW_ADDRESS: escrow.address,
    USDC_ADDRESS: token.address,
    PRIMARY_AGENT_PRIVATE_KEY: rawKeys[1]!,
    BACKUP_AGENT_PRIVATE_KEY: rawKeys[2]!,
    SPECIALIST_PRIVATE_KEY: rawKeys[4]!,
    PORT: "18787",
    AGENT_PUBLIC_URL: appUrl,
    SPECIALIST_URL: appUrl,
    SPECIALIST_PRICE_USDC: "0.03",
    SPECIALIST_MAX_PRICE_USDC: "0.03",
    X402_FACILITATOR: "self",
    DATA_DIR: dataDir,
    REPORT_DIR: reportDir,
    ESCROW_DEPLOY_BLOCK: (block + 1n).toString(),
    SKIP_EXISTING_TASKS: "true",
    FORCE_SPECIALIST: "false",
  };
  agent = spawn(path.resolve(agentDir, "node_modules/.bin/tsx"), ["src/index.ts"], {
    cwd: agentDir, env: environment, stdio: ["ignore", "pipe", "pipe"],
  });
  agent.stdout?.on("data", (data: Buffer) => { agentOutput += data.toString(); });
  agent.stderr?.on("data", (data: Buffer) => { agentOutput += data.toString(); });
  await waitForAgent();

  process.env.NETWORK = "base-sepolia";
  process.env.BASE_SEPOLIA_RPC_URL = rpcUrl;
  process.env.USDC_ADDRESS = token.address;
  process.env.SPECIALIST_MAX_PRICE_USDC = "0.03";
  const [{ ChainClient, loadChainConfig }, { Treasury, mergeSpecialistReport }] = await Promise.all([
    import("../src/chainClient.js"),
    import("../src/treasury.js"),
  ]);
  const chainClient = new ChainClient(loadChainConfig({
    ...process.env,
    ESCROW_ADDRESS: escrow.address,
    PRIMARY_AGENT_PRIVATE_KEY: rawKeys[1]!,
    BACKUP_AGENT_PRIVATE_KEY: rawKeys[2]!,
  }));
  const treasury = new Treasury(chainClient, dataDir, appUrl, () => {});
  await treasury.load();
  const primaryReport = "## Primary report\n\nThe primary report is a local integration fixture.";
  const result = await treasury.hireSpecialist("primary", 1n, { primaryReport });
  assert(result, "x402 buyer received no specialist result");
  assert(result.amount === "30000", `unexpected x402 amount ${result.amount}`);
  assert(result.provider && result.model, "specialist model provenance missing");
  const paidBalance = await publicClient.readContract({
    address: token.address, abi: token.abi, functionName: "balanceOf", args: [specialist.address],
  } as never) as bigint;
  assert(paidBalance === 30_000n, `expected local specialist to receive 30000 USDC units, got ${paidBalance}`);

  const merged = mergeSpecialistReport(primaryReport, result, {
    reason: "local x402 integration test", principal: "30000", fee: "0",
  });
  const header = merged.split("\n").filter((line) => /Escalation: x402|Provider|Model|Fallbacks/.test(line)).join("\n");
  assert(header.includes(result.model), "merged report header omitted the specialist model");
  console.log(`PASS local Anvil x402: ${result.amount} MockUSDC paid; tx ${result.settleTx}; ${result.provider}/${result.model}`);
  console.log(`Merged report header:\n${header}`);
}

try {
  await main();
} catch (error) {
  console.error(`FAIL local Anvil x402: ${redact(error instanceof Error ? error.message : String(error))}`);
  process.exitCode = 1;
} finally {
  agent?.kill("SIGTERM");
  anvil?.kill("SIGTERM");
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
}
