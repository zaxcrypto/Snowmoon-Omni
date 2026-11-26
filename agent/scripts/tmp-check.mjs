import { chainBalance } from "../dist/circle.js";
const NATIVE = "0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9";
for (const id of ["base-sepolia", "unichain-sepolia"]) {
  const b = await chainBalance(id, NATIVE);
  console.log("native", id, "usdc:", b.usdc, "eth:", b.gas);
}
