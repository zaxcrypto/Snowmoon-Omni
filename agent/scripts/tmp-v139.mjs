import { createPublicClient, http, defineChain } from "viem";
import { baseSepolia } from "viem/chains";
const pb = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
// burn tx on base
const burn = await pb.getTransactionReceipt({ hash: "0xab1a1bf8ae58488e914e04e21d24fc6c7e27e098918816ce4450b29002075034" }).catch(() => null);
console.log("burn:", burn ? `status ${burn.status} block ${burn.blockNumber} time-verifiable` : "NOT FOUND");
// escrow task 139 status
const abi = [{ type: "function", name: "getTask", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "tuple", components: [
  { name: "id", type: "uint256" }, { name: "client", type: "address" }, { name: "primaryAgent", type: "address" }, { name: "backupAgent", type: "address" },
  { name: "budget", type: "uint256" }, { name: "tier", type: "uint8" }, { name: "createdAt", type: "uint256" }, { name: "heartbeatInterval", type: "uint256" },
  { name: "lastHeartbeat", type: "uint256" }, { name: "executionDeadline", type: "uint256" }, { name: "reviewDeadline", type: "uint256" },
  { name: "targetCodeOrSpec", type: "string" }, { name: "auditReportURI", type: "string" }, { name: "status", type: "uint8" }] }] }];
const t = await pb.readContract({ address: "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e", abi, functionName: "getTask", args: [139n] }).catch(e => String(e).slice(0, 80));
if (typeof t === "object" && t) console.log("task 139: client", t.client?.slice(0, 12), "status", t.status, "budget", t.budget?.toString());
else console.log("task 139 err:", t);
// delivery on unichain
const uni = defineChain({ id: 1301, name: "Uni", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["https://sepolia.unichain.org"] } } });
const pu = createPublicClient({ chain: uni, transport: http("https://sepolia.unichain.org") });
const del = await pu.getTransactionReceipt({ hash: "0xf2bb5661a0105863ba6373759f756ecb8de6efae3909db7a27701cb5004fc507" }).catch(() => null);
console.log("delivery on unichain:", del ? `status ${del.status}` : "NOT FOUND");
