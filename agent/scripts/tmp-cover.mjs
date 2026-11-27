import { createWalletClient, createPublicClient, http, defineChain, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";
const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
const RC = "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8";
const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
const account = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const pc = createPublicClient({ chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
const wc = createWalletClient({ account, chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
const abi = [{ type: "function", name: "coverDebt", stateMutability: "nonpayable", inputs: [], outputs: [] }];
try {
  const gasPrice = await pc.getGasPrice();
  const hash = await wc.writeContract({ address: RC, abi, functionName: "coverDebt", gasPrice, type: "legacy" });
  const rc = await pc.waitForTransactionReceipt({ hash, timeout: 60000 });
  console.log("coverDebt tx:", hash, "status:", rc.status);
  const bal = await pc.getBalance({ address: RC });
  console.log("RC balance after:", formatEther(bal), "lREACT");
} catch (e) { console.log("FAIL:", String(e).slice(0, 200)); }
