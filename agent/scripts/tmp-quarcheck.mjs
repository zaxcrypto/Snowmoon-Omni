import { createPublicClient, http, parseAbi } from "viem";
import { baseSepolia } from "viem/chains";
const abi = parseAbi(["function quarantined(address) view returns (bool)"]);
const pc = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const ESCROW = "0x61da29aCA7bdB72f2fe4c978eF6eBE88A3a8e52e";
for (const [role, addr] of [["primary", "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4"], ["backup", "0x0FCbD06cc0675F4baFD920E21d9046498337600E"]]) {
  const q = await pc.readContract({ address: ESCROW, abi, functionName: "quarantined", args: [addr] });
  console.log(role, addr.slice(0, 10), "quarantined:", q);
}
