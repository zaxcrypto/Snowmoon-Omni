import { chainBalance } from "../dist/circle.js";
import { nativeGasBalance } from "../dist/nativeexec.js";
const W = "0xD26903b2D95Bb86eb1269e937ce3C79148ad3d33";
const [b, u, l] = await Promise.all([
  chainBalance("base-sepolia", W).catch(() => null),
  chainBalance("unichain-sepolia", W).catch(() => null),
  nativeGasBalance("reactive-lasna", W).catch(() => null),
]);
console.log("USER_BAL:" + JSON.stringify({ baseEth: b?.gas, baseUsdc: b?.usdc, uniEth: u?.gas, uniUsdc: u?.usdc, lreact: l }));
