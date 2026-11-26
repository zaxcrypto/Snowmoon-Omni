import { createWalletClient, createPublicClient, http, parseAbi } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";
const ESCROW = "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e";
const PRIMARY = "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4";
const abi = parseAbi(["function quarantined(address) view returns (bool)", "function strikes(address) view returns (uint256)", "function reviveAgent(address agent)"]);
const pc = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const q = await pc.readContract({ address: ESCROW, abi, functionName: "quarantined", args: [PRIMARY] }).catch(e => "err");
let s = await pc.readContract({ address: ESCROW, abi, functionName: "strikes", args: [PRIMARY] }).catch(() => "no-fn");
console.log("quarantined:", q, "strikes:", String(s));
if (true) {
  const pk = fs.readFileSync(process.env.HOME + "/omni-deploy/testnet-deployer-key", "utf8").trim();
  const account = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
  const wc = createWalletClient({ account, chain: baseSepolia, transport: http("https://sepolia.base.org") });
  try {
    const hash = await wc.writeContract({ address: ESCROW, abi, functionName: "reviveAgent", args: [PRIMARY] });
    console.log("revive tx:", hash);
    const rc = await pc.waitForTransactionReceipt({ hash });
    console.log("revive status:", rc.status);
    const s2 = await pc.readContract({ address: ESCROW, abi, functionName: "strikes", args: [PRIMARY] }).catch(() => "?");
    console.log("strikes after:", String(s2));
  } catch (e) { console.log("revive fail:", String(e.message ?? e).slice(0, 160)); }
} else console.log("no revive needed");
