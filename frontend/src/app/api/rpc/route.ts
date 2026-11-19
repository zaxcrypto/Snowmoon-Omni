import { NextResponse, type NextRequest } from "next/server";

const mainnet = process.env.NEXT_PUBLIC_NETWORK === "base";
const UPSTREAM = mainnet
  ? process.env.BASE_RPC_URL || "https://mainnet.base.org"
  : process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
// Read-only methods the dashboard needs; writes go through the user's wallet, never this proxy.
const ALLOWED = new Set(["eth_chainId", "eth_blockNumber", "eth_call", "eth_getBlockByNumber", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode", "eth_getTransactionCount", "net_version"]);

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const calls = Array.isArray(body) ? body : [body];
  if (!body || calls.length > 20 || calls.some((c) => !c || typeof c.method !== "string" || !ALLOWED.has(c.method))) {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "method not allowed" } }, { status: 400 });
  }
  const res = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  return new NextResponse(await res.text(), { status: res.status, headers: { "content-type": "application/json" } });
}
