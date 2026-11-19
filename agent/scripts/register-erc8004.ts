import "dotenv/config";
import { createPublicClient, createWalletClient, http, parseAbi, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { NETWORK_PROFILE } from "../src/network.js";

const key = process.env.PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
if (!key) throw new Error("PRIVATE_KEY is required");
const privateKey = (key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`;
const account = privateKeyToAccount(privateKey);
const registry = NETWORK_PROFILE.identityRegistry as Address;
const uri = `${(process.env.AGENT_PUBLIC_URL || "http://localhost:8787").replace(/\/+$/, "")}/.well-known/agent-registration.json`;
const abi = parseAbi(["function register(string agentURI) returns (uint256 agentId)"]);
const transport = http(NETWORK_PROFILE.baseRpcUrl);
const wallet = createWalletClient({ account, chain: NETWORK_PROFILE.chain, transport });
const pub = createPublicClient({ chain: NETWORK_PROFILE.chain, transport });

const hash = await wallet.writeContract({ address: registry, abi, functionName: "register", args: [uri] });
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error(`ERC-8004 registration reverted (${hash})`);
console.log(`Registered ${uri} on ${NETWORK_PROFILE.name}: ${hash}`);
