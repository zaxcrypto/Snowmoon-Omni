import { parseAbi, type Address, type PublicClient } from "viem";
import { NETWORK_PROFILE } from "./network.js";

const identityRegistryAbi = parseAbi(["function tokenURI(uint256 agentId) view returns (string)"]);

export interface ExternalSpecialist {
  agentId: string;
  name: string;
  endpoint: string;
}

function metadataUrl(uri: string): string {
  if (uri.startsWith("https://") || uri.startsWith("http://")) return uri;
  if (uri.startsWith("ipfs://")) {
    const gateway = (process.env.IPFS_GATEWAY || "https://ipfs.io/ipfs/").replace(/\/?$/, "/");
    return `${gateway}${uri.slice("ipfs://".length).replace(/^ipfs\//, "")}`;
  }
  return uri;
}

async function readMetadata(uri: string): Promise<Record<string, unknown>> {
  if (uri.startsWith("data:application/json")) {
    const [prefix, data = ""] = uri.split(",", 2);
    const json = prefix?.includes(";base64")
      ? Buffer.from(data, "base64").toString("utf8")
      : decodeURIComponent(data);
    return JSON.parse(json) as Record<string, unknown>;
  }
  const response = await fetch(metadataUrl(uri), { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`metadata HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}

export async function discoverExternalSpecialist(
  client: PublicClient,
  idsValue = process.env.EXTERNAL_SPECIALIST_AGENT_IDS || "",
): Promise<ExternalSpecialist | null> {
  const registry = NETWORK_PROFILE.identityRegistry as Address;
  for (const raw of idsValue.split(",").map((id) => id.trim()).filter(Boolean)) {
    try {
      const agentId = BigInt(raw);
      const uri = await client.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] });
      const metadata = await readMetadata(uri);
      if (metadata.x402Support !== true || metadata.active === false || !Array.isArray(metadata.services)) continue;
      const service = metadata.services.find((entry) =>
        entry && typeof entry === "object" && ["x402-audit", "x402"].includes(String((entry as { name?: unknown }).name)));
      const endpoint = service && typeof service === "object" ? (service as { endpoint?: unknown }).endpoint : null;
      if (typeof endpoint !== "string" || !/^https?:\/\//.test(endpoint)) continue;
      const name = typeof metadata.name === "string" ? metadata.name : "unnamed";
      return { agentId: raw, name, endpoint };
    } catch {
      continue;
    }
  }
  return null;
}
