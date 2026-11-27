import { createWalletClient, createPublicClient, http, parseUnits, defineChain } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";

const USER = "0xD26903b2D95Bb86eb1269e937ce3C79148ad3d33";
const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
const deployer = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const out = [];

// base sepolia: 0.03 ETH
{
  const pc = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
  const wc = createWalletClient({ account: deployer, chain: baseSepolia, transport: http("https://sepolia.base.org") });
  try {
    const hash = await wc.sendTransaction({ to: USER, value: parseUnits("0.03", 18) });
    const rc = await pc.waitForTransactionReceipt({ hash, timeout: 60000 });
    out.push(["0.03 ETH base-sepolia", hash, rc.status]);
  } catch (e) { out.push(["base FAIL", String(e).slice(0, 100), ""]); }
}
// unichain sepolia: 0.03 ETH
{
  const uni = defineChain({ id: 1301, name: "Unichain Sepolia", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["https://sepolia.unichain.org"] } } });
  const pc = createPublicClient({ chain: uni, transport: http("https://sepolia.unichain.org") });
  const wc = createWalletClient({ account: deployer, chain: uni, transport: http("https://sepolia.unichain.org") });
  try {
    const hash = await wc.sendTransaction({ to: USER, value: parseUnits("0.03", 18) });
    const rc = await pc.waitForTransactionReceipt({ hash, timeout: 60000 });
    out.push(["0.03 ETH unichain-sepolia", hash, rc.status]);
  } catch (e) { out.push(["unichain FAIL", String(e).slice(0, 100), ""]); }
}
// lasna: 3 lREACT (legacy gas)
{
  const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
  const pc = createPublicClient({ chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
  const wc = createWalletClient({ account: deployer, chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
  try {
    const gasPrice = await pc.getGasPrice();
    const hash = await wc.sendTransaction({ to: USER, value: parseUnits("3", 18), gasPrice, type: "legacy" });
    const rc = await pc.waitForTransactionReceipt({ hash, timeout: 60000 });
    out.push(["3 lREACT lasna", hash, rc.status]);
  } catch (e) { out.push(["lasna FAIL", String(e).slice(0, 100), ""]); }
}
for (const r of out) console.log("FUND:" + JSON.stringify(r));
