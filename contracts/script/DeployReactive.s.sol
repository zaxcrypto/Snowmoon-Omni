// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {SnowMoonReactive} from "../src/SnowMoonReactive.sol";

/// @notice Deploys SnowMoonReactive for the matching Base profile.
contract DeployReactive is Script {
    function run() external returns (SnowMoonReactive reactive) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        require(block.chainid == 5318007 || block.chainid == 1597, "DeployReactive: unsupported Reactive chain");
        uint256 defaultOrigin = block.chainid == 1597 ? 8453 : 84532;
        uint256 originChainId = vm.envOr("ORIGIN_CHAIN_ID", defaultOrigin);
        require(originChainId == defaultOrigin, "DeployReactive: ORIGIN_CHAIN_ID does not match profile");
        // Reactive legacy system contract and its documented Cron10 topic (~10 s): https://dev.reactive.network/economy
        address wakeUpContract = vm.envOr("WAKE_UP_CONTRACT", address(0x0000000000000000000000000000000000fffFfF));
        uint256 cronTopic = vm.envOr("CRON_TOPIC", uint256(0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687));
        uint256 reserve = vm.envOr("REACTIVE_GAS_RESERVE", uint256(1 ether));

        vm.startBroadcast(pk);
        reactive = new SnowMoonReactive{value: reserve}(originChainId, wakeUpContract, cronTopic);
        vm.stopBroadcast();

        console2.log("SnowMoonReactive:", address(reactive));
        console2.log("Deployment block:", block.number);
        console2.log("Gas reserve (wei):", reserve);
        console2.log("Next: set REACTIVE_ADDRESS and deploy the matching Base profile");
    }
}

/// @notice One-time subscription wiring to the Base escrow and FloatPool.
contract WireReactive is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        SnowMoonReactive reactive = SnowMoonReactive(payable(vm.envAddress("REACTIVE_ADDRESS")));
        address escrow = vm.envAddress("ESCROW_ADDRESS");
        address pool = vm.envAddress("FLOAT_POOL_ADDRESS");

        vm.startBroadcast(pk);
        reactive.wire(escrow, pool);
        vm.stopBroadcast();

        console2.log("SnowMoonReactive wired to escrow:", escrow);
        console2.log("SnowMoonReactive wired to FloatPool:", pool);
    }
}
