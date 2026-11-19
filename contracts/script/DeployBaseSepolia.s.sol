// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SnowMoonEscrow} from "../src/SnowMoonEscrow.sol";

/// @notice Step 2 of 3. Deploys MockUSDC (unless USDC_ADDRESS is set) and SnowMoonEscrow on Base Sepolia.
///         The escrow is funded with native ETH so it can pay the callback proxy for reactive callbacks.
/// forge script script/DeployBaseSepolia.s.sol --rpc-url base_sepolia --broadcast
contract DeployBaseSepolia is Script {
    address internal constant BASE_SEPOLIA_CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;

    function run() external returns (MockUSDC usdc, SnowMoonEscrow escrow) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address callbackProxy = vm.envOr("CALLBACK_PROXY_ADDRESS", BASE_SEPOLIA_CALLBACK_PROXY);
        address reactive = vm.envAddress("REACTIVE_ADDRESS");
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        uint256 reserve = vm.envOr("CALLBACK_GAS_RESERVE", uint256(0.01 ether));

        vm.startBroadcast(pk);
        usdc = usdcAddr == address(0) ? new MockUSDC() : MockUSDC(usdcAddr);
        escrow = new SnowMoonEscrow{value: reserve}(callbackProxy, reactive, address(usdc));
        vm.stopBroadcast();

        console2.log("MockUSDC:", address(usdc));
        console2.log("SnowMoonEscrow:", address(escrow));
        console2.log("Callback proxy:", callbackProxy);
        console2.log("Gas reserve (wei):", reserve);
        console2.log("Next: set ESCROW_ADDRESS and run WireReactiveLasna");
    }
}
