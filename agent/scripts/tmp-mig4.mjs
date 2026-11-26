import { circleTransferUsdc, circleTransferNative } from "../dist/circle.js";
import { createWalletClient, http, parseUnits, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";

const NATIVE = "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9";
const moves = [
  ["base-sepolia", "usdc", "15"], ["base-sepolia", "eth", "0.07"],
  ["unichain-sepolia", "usdc", "15"], ["unichain-sepolia", "eth", "0.08"],
];
for (const [chain, asset, amt] of moves) {
  try {
    const fn = asset === "usdc" ? circleTransferUsdc : circleTransferNative;
    const r = await fn(chain, `mig:${chain}:${asset}:v1`, NATIVE, amt);
    console.log(`migrated ${amt} ${asset} on ${chain}: ${r.txHash}`);
  } catch (e) { console.log(`FAIL ${asset} ${chain}:`, String(e.message ?? e).slice(0, 150)); }
}
const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
const account = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const wc = createWalletClient({ account, chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
try {
  const hash = await wc.sendTransaction({ to: NATIVE, value: parseUnits("5", 18) });
  console.log("lreact migration tx:", hash);
} catch (e) { console.log("FAIL lreact:", String(e.message ?? e).slice(0, 150)); }
