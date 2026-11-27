const { createPublicClient, http } = require("viem");
const mk = (id, rpc) => ({ id, name: "x", nativeCurrency: { name: "x", symbol: "x", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const clients = {
  84532: createPublicClient({ chain: mk(84532, "https://sepolia.base.org"), transport: http("https://sepolia.base.org", { timeout: 12000 }) }),
  1301: createPublicClient({ chain: mk(1301, "https://sepolia.unichain.org"), transport: http("https://sepolia.unichain.org", { timeout: 12000 }) }),
  5318007: createPublicClient({ chain: mk(5318007, "https://lasna-rpc.rnk.dev/"), transport: http("https://lasna-rpc.rnk.dev/", { timeout: 12000 }) }),
};
const CHAIN_OF = {
  createdTx: 84532, submittedTx: 84532, settledTx: 84532, heartbeatTxs: 84532,
  callbackTx: 84532, reactiveTx: 5318007,
};
async function check(chainId, hash) {
  const c = clients[chainId];
  if (!c) return { ok: false, why: `no rpc for chain ${chainId}` };
  try { const r = await c.getTransactionReceipt({ hash }); return { ok: !!r, why: r ? `confirmed (status ${r.status})` : "NOT FOUND on chain" }; }
  catch { return { ok: false, why: "NOT FOUND on chain" }; }
}
(async () => {
  let pass = 0, fail = 0;
  for (const id of process.argv.slice(2)) {
    const res = await fetch(`https://agent-production-3465c7d9.up.railway.app/proof/${id}`);
    const proof = await res.json();
    console.log(`\n=== Task #${id} — live RPC verification of every served hash ===`);
    const rows = [];
    for (const f of ["createdTx", "submittedTx", "settledTx"]) if (proof[f]) rows.push([f, CHAIN_OF[f], proof[f]]);
    for (const h of proof.heartbeatTxs ?? []) rows.push(["heartbeatTx", 84532, h]);
    for (const loop of proof.loops ?? []) {
      if (loop.originTx) rows.push([`${loop.kind}.originTx`, loop.originChainId ?? 84532, loop.originTx]);
      if (loop.reactiveTx) rows.push([`${loop.kind}.reactiveTx`, 5318007, loop.reactiveTx]);
      if (loop.callbackTx) rows.push([`${loop.kind}.callbackTx`, 84532, loop.callbackTx]);
    }
    for (const [label, chainId, hash] of rows) {
      const r = await check(chainId, hash);
      console.log(` ${r.ok ? "PASS" : "FAIL"}  ${label}  chain ${chainId}  ${hash.slice(0, 14)}…  ${r.why}`);
      r.ok ? pass++ : fail++;
    }
    if (!rows.length) console.log("  (no hashes served)");
  }
  console.log(`\nRESULT: ${pass} verified, ${fail} broken/wrong-chain`);
})();
