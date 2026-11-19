// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {SnowMoonReactive} from "../src/SnowMoonReactive.sol";

/// @notice Step 1 of 3. Deploys SnowMoonReactive on Reactive Lasna, funded with lREACT so it can pay for
///         its own reactive transactions.
/// forge script script/DeployReactiveLasna.s.sol --rpc-url reactive_lasna --broadcast
contract DeployReactiveLasna is Script {
    function run() external returns (SnowMoonReactive reactive) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        uint256 originChainId = vm.envOr("ORIGIN_CHAIN_ID", uint256(84532));
        // Reactive legacy system contract and its documented Cron10 topic (~10 s): https://dev.reactive.network/economy
        address wakeUpContract = vm.envOr("WAKE_UP_CONTRACT", address(0x0000000000000000000000000000000000fffFfF));
        uint256 cronTopic = vm.envOr("CRON_TOPIC", uint256(0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687));
        uint256 reserve = vm.envOr("REACTIVE_GAS_RESERVE", uint256(1 ether));

        vm.startBroadcast(pk);
        reactive = new SnowMoonReactive{value: reserve}(originChainId, wakeUpContract, cronTopic);
        vm.stopBroadcast();

        console2.log("SnowMoonReactive:", address(reactive));
        console2.log("Gas reserve (wei):", reserve);
        console2.log("Next: set REACTIVE_ADDRESS and run DeployBaseSepolia");
    }
}

/// @notice Step 3 of 3. Points the reactive contract at the escrow, which creates its event subscriptions.
/// forge script script/DeployReactiveLasna.s.sol:WireReactiveLasna --rpc-url reactive_lasna --broadcast
contract WireReactiveLasna is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        SnowMoonReactive reactive = SnowMoonReactive(payable(vm.envAddress("REACTIVE_ADDRESS")));
        address escrow = vm.envAddress("ESCROW_ADDRESS");

        vm.startBroadcast(pk);
        reactive.setEscrow(escrow);
        vm.stopBroadcast();

        console2.log("SnowMoonReactive wired to escrow:", escrow);
    }
}
