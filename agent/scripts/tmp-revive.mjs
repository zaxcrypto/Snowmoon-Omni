import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
const abi = parseAbi(["function reviveAgent(address) external", "function quarantined(address) view returns (bool)", "function admin() view returns (address)"]);
const pc = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const ESCROW = "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e";
const PRIMARY = "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4";
const key = process.env.PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
if (!key) { console.log("no deployer key in env"); process.exit(1); }
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
console.log("caller:", account.address, "| admin:", await pc.readContract({ address: ESCROW, abi, functionName: "admin" }));
const wc = createWalletClient({ account, chain: baseSepolia, transport: http("https://sepolia.base.org") });
const hash = await wc.writeContract({ address: ESCROW, abi, functionName: "reviveAgent", args: [PRIMARY] });
console.log("reviveAgent tx:", hash);
const rcpt = await pc.waitForTransactionReceipt({ hash });
console.log("status:", rcpt.status);
console.log("primary quarantined now:", await pc.readContract({ address: ESCROW, abi, functionName: "quarantined", args: [PRIMARY] }));
