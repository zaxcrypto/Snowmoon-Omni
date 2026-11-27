import { createWalletClient, createPublicClient, http, parseUnits, defineChain, formatEther } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { nativeSigningAccount } from "../dist/nativewallet.js";
import { initDb } from "../dist/db.js";
import fs from "fs";

await initDb();
const results = [];

// 1. 5 lREACT: deployer -> SnowMoonReactive on Lasna (legacy gas)
const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
const deployer = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const pl = createPublicClient({ chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
const wl = createWalletClient({ account: deployer, chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
try {
  const gasPrice = await pl.getGasPrice();
  const hash = await wl.sendTransaction({ to: "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8", value: parseUnits("5", 18), gasPrice, type: "legacy" });
  const rc = await pl.waitForTransactionReceipt({ hash, timeout: 60000 });
  results.push(["5 lREACT -> SnowMoonReactive", hash, rc.status]);
} catch (e) { results.push(["lREACT topup FAIL", String(e).slice(0, 120), ""]); }

// 2. 0.01 ETH base each -> primary + backup from native test wallet
const OWNER = "0xe2ED006Dbb1726e0f577733F65d30a94D34bDD77";
const signer = await nativeSigningAccount(OWNER);
if (!signer) { results.push(["native signer missing", "", ""]); }
else {
  const pb = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
  const wb = createWalletClient({ account: signer, chain: baseSepolia, transport: http("https://sepolia.base.org") });
  for (const [label, to] of [["Primary", "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4"], ["Backup", "0x0FCbD06cc0675F4baFD920E21d9046498337600E"]]) {
    try {
      const nonce = await pb.getTransactionCount({ address: signer.address, blockTag: "pending" });
      const hash = await wb.sendTransaction({ to, value: parseUnits("0.01", 18), nonce });
      const rc = await pb.waitForTransactionReceipt({ hash, timeout: 60000 });
      results.push([`0.01 ETH -> ${label}`, hash, rc.status]);
    } catch (e) { results.push([`${label} topup FAIL`, String(e).slice(0, 120), ""]); }
  }
}
for (const r of results) console.log("RESULT:" + JSON.stringify(r));
