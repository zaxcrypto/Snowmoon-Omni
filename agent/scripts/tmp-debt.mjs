import { createPublicClient, http, defineChain, formatEther } from "viem";
const lasna = defineChain({ id: 5318007, name: "Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } } });
const pc = createPublicClient({ chain: lasna, transport: http("https://lasna-rpc.rnk.dev/") });
const RC = "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8";
const abi = [{ type: "function", name: "debt", stateMutability: "view", inputs: [{ name: "contract_", type: "address" }], outputs: [{ type: "uint256" }] }];
// system contract candidates: the canonical reactive system contract address
for (const sys of ["0x0000000000000000000000000000000000fffFfF", "0x0000000000000000000000000000000000fffFfE"]) {
  try {
    const d = await pc.readContract({ address: sys, abi, functionName: "debt", args: [RC] });
    console.log(`debt via ${sys.slice(-6)}: ${formatEther(d)} lREACT`);
  } catch (e) { console.log(`${sys.slice(-6)} err:`, String(e).slice(0, 80)); }
}
// also check subscription service active subscriptions count is harder; check contract balance direct
const bal = await pc.getBalance({ address: RC });
console.log("RC balance:", formatEther(bal), "lREACT");
