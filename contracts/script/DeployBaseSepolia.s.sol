// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SnowMoonEscrow} from "../src/SnowMoonEscrow.sol";
import {SnowMoonFloatPool} from "../src/SnowMoonFloatPool.sol";

/// @notice Step 2 of 3. Deploys MockUSDC (EIP-3009), SnowMoonFloatPool and SnowMoonEscrow on Base Sepolia, wires
///         the pool to the escrow, allowlists the worker wallets and seeds the pool with test USDC.
///         The escrow is funded with native ETH so it can pay the callback proxy for reactive callbacks.
/// forge script script/DeployBaseSepolia.s.sol --rpc-url base_sepolia --broadcast
contract DeployBaseSepolia is Script {
    address internal constant BASE_SEPOLIA_CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;

    function run() external returns (MockUSDC usdc, SnowMoonFloatPool pool, SnowMoonEscrow escrow) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address callbackProxy = vm.envOr("CALLBACK_PROXY_ADDRESS", BASE_SEPOLIA_CALLBACK_PROXY);
        address reactive = vm.envAddress("REACTIVE_ADDRESS");
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        uint256 reserve = vm.envOr("CALLBACK_GAS_RESERVE", uint256(0.01 ether));
        uint256 seed = vm.envOr("POOL_SEED_USDC", uint256(5_000e6));
        uint256 maxAdvance = vm.envOr("POOL_MAX_ADVANCE", uint256(50e6));
        address primary = vm.envAddress("PRIMARY_AGENT");
        address backup = vm.envAddress("BACKUP_AGENT");

        vm.startBroadcast(pk);
        usdc = usdcAddr == address(0) ? new MockUSDC() : MockUSDC(usdcAddr);
        pool = new SnowMoonFloatPool(address(usdc), maxAdvance);
        escrow = new SnowMoonEscrow{value: reserve}(callbackProxy, reactive, address(usdc));
        pool.wireEscrow(address(escrow));
        escrow.wireFloatPool(address(pool));
        pool.setAgentAllowed(primary, true);
        pool.setAgentAllowed(backup, true);
        if (seed != 0) {
            usdc.mint(vm.addr(pk), seed);
            usdc.approve(address(pool), seed);
            pool.deposit(seed);
        }
        vm.stopBroadcast();

        console2.log("MockUSDC:", address(usdc));
        console2.log("SnowMoonFloatPool:", address(pool));
        console2.log("SnowMoonEscrow:", address(escrow));
        console2.log("Pool seeded (USDC base units):", seed);
        console2.log("Next: set ESCROW_ADDRESS and run WireReactiveLasna");
    }
}
