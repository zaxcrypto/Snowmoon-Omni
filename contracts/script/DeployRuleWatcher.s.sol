// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {SnowMoonRuleWatcher} from "../src/SnowMoonRuleWatcher.sol";

/// @notice Deploys the additive SnowMoonRuleWatcher on Reactive Lasna (never touches existing contracts).
contract DeployRuleWatcher is Script {
    function run() external returns (SnowMoonRuleWatcher watcher) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        require(block.chainid == 5318007, "DeployRuleWatcher: lasna only");
        uint256 originChainId = vm.envOr("ORIGIN_CHAIN_ID", uint256(84532));
        address usdc = vm.envOr("USDC_ADDRESS", address(0x036CbD53842c5426634e7929541eC2318f3dCF7e));
        uint256 reserve = vm.envOr("REACTIVE_GAS_RESERVE", uint256(0.5 ether));

        vm.startBroadcast(pk);
        watcher = new SnowMoonRuleWatcher{value: reserve}(originChainId, usdc);
        vm.stopBroadcast();

        console2.log("SnowMoonRuleWatcher:", address(watcher));
        console2.log("Deployment block:", block.number);
        console2.log("Gas reserve (wei):", reserve);
    }
}
