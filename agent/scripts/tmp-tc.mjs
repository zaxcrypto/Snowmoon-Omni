import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";
const pc = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const abi = [{ type: "function", name: "taskCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }];
const n = await pc.readContract({ address: "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e", abi, functionName: "taskCount" });
console.log("taskCount:", n.toString());
