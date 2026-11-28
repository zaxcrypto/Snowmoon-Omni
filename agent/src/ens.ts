import { createPublicClient, http, isAddress, getAddress, type Address } from "viem";
import { mainnet } from "viem/chains";

/**
 * Real ENS resolution via Ethereum mainnet RPC (the ENS registry lives on mainnet).
 * No mocking: a name either resolves on-chain or the rule creation is rejected.
 */

const RPCS = [
  process.env.ETH_MAINNET_RPC_URL || "",
  "https://ethereum-rpc.publicnode.com",
  "https://eth.llamarpc.com",
].filter(Boolean);

const client = createPublicClient({
  chain: mainnet,
  transport: http(RPCS[0], { retryCount: 2, timeout: 8_000 }),
});

export interface ResolvedRecipient {
  input: string;
  address: Address;
  ensName?: string;
}

/**
 * Resolve `input` as either a raw 0x address or a real ENS name.
 * Returns null when the input is neither a valid address nor a resolvable ENS name.
 */
export async function resolveRecipient(raw: string): Promise<ResolvedRecipient | null> {
  const input = raw.trim();
  if (!input) return null;
  if (isAddress(input)) return { input, address: getAddress(input) };
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(input) || input.length > 255) return null;
  try {
    const address = await client.getEnsAddress({ name: input.toLowerCase() });
    if (!address || !isAddress(address)) return null;
    return { input, address: getAddress(address), ensName: input.toLowerCase() };
  } catch {
    return null;
  }
}
