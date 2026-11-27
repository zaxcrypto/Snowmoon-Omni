import { chainBalance } from "../dist/circle.js";
import { nativeGasBalance } from "../dist/nativeexec.js";
import { rcHealth } from "../dist/reactiveMcp.js";

const WALLETS = [
  ["Primary Agent", "0x4b3569f7199a6ED1ceDAafAa20Cb92800e39b6E4"],
  ["Backup Agent", "0x0FCbD06cc0675F4baFD920E21d9046498337600E"],
  ["Deployer / Sponsor", "0xe2ED006Dbb1726e0f577733F65d30a94D34bDD77"],
  ["SnowMoonReactive (contract)", "0x521EBA1C72d79dcA95af10102Be9332fC7B84dA8"],
];
const out = [];
for (const [label, addr] of WALLETS) {
  const row = { label, addr };
  try {
    const [b, u, l] = await Promise.all([
      chainBalance("base-sepolia", addr).catch(() => null),
      chainBalance("unichain-sepolia", addr).catch(() => null),
      nativeGasBalance("reactive-lasna", addr).catch(() => null),
    ]);
    row.baseEth = b?.gas ?? "err"; row.baseUsdc = b?.usdc ?? "err";
    row.uniEth = u?.gas ?? "err"; row.uniUsdc = u?.usdc ?? "err";
    row.lreact = l ?? "err";
  } catch (e) { row.error = String(e).slice(0, 80); }
  out.push(row);
}
console.log("BALANCES_JSON:" + JSON.stringify(out));
// reactive health via rnk MCP
try {
  const h = await rcHealth("testnet");
  console.log("RC_HEALTH:" + JSON.stringify({ balanceReact: h.balanceReact, debtReact: h.debtReact, inDebt: h.inDebt, activeSubscriptions: h.activeSubscriptions, totalSubscriptions: h.totalSubscriptions, verdict: h.verdict, summary: (h.summary ?? "").slice(0, 150) }));
} catch (e) { console.log("RC_HEALTH_ERR:", String(e).slice(0, 120)); }
