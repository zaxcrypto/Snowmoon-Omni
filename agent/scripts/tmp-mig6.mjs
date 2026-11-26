import { circleTransferUsdc, circleTransferNative } from "../dist/circle.js";
import { createWalletClient, createPublicClient, http, parseUnits, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";

const NATIVE = "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9";
const W49 = { address: "0x49Ba8f71bc761aa6daEac1956f14fD40ec3d2709", ids: {
  "base-sepolia": "c9b17a65-c4d8-5b36-b844-312b53e627d0",
  "unichain-sepolia": "7086ef94-3f35-5bb1-ba82-6dcde5128284",
} };
const moves = [
  ["base-sepolia", "usdc", "15"], ["base-sepolia", "eth", "0.07"],
  ["unichain-sepolia", "usdc", "15"], ["unichain-sepolia", "eth", "0.08"],
];
for (const [chain, asset, amt] of moves) {
  try {
    const fn = asset === "usdc" ? circleTransferUsdc : circleTransferNative;
    const r = await fn(chain, `mig2:${chain}:${asset}:v1`, NATIVE, amt, undefined, undefined, W49);
    console.log(`OK ${amt} ${asset} ${chain}: ${r.txHash}`);
  } catch (e) { console.log(`FAIL ${asset} ${chain}:`, String(e.message ?? e).slice(0, 130)); }
}
// lasna with legacy gasPrice
const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
const account = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const pc = createPublicClient({ chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
const wc = createWalletClient({ account, chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
try {
  const gasPrice = await pc.getGasPrice().catch(() => 0n);
  console.log("lasna gasPrice:", gasPrice.toString());
  const hash = await wc.sendTransaction({ to: NATIVE, value: parseUnits("5", 18), gasPrice, type: "legacy" });
  console.log("OK lreact tx:", hash);
} catch (e) { console.log("FAIL lreact:", String(e.message ?? e).slice(0, 200)); }
