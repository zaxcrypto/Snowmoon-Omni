import { initDb, kvKeys, kvGet } from "../dist/db.js";
await initDb();
const keys = await kvKeys("mcp:key:").catch(() => []);
console.log("mcp keys in db:", keys.length);
if (keys.length) {
  const rec = JSON.parse(await kvGet(keys[0]));
  console.log("sample: id", rec.id, "| owner", rec.owner?.slice(0, 12), "| perTx", rec.perTxUsdc, "| daily", rec.dailyUsdc, "| revoked:", !!rec.revoked);
}
const confirms = await kvKeys("mcp:confirm:").catch(() => []);
console.log("confirm tokens in db:", confirms.length);
const used = await kvKeys("mcp:used:").catch(() => []);
console.log("used tokens in db:", used.length);
