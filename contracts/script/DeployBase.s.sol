// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SnowMoonEscrow} from "../src/SnowMoonEscrow.sol";
import {SnowMoonFloatPool} from "../src/SnowMoonFloatPool.sol";

/// @notice Deploys the Base profile's escrow and FloatPool.
contract DeployBase is Script {
    address internal constant BASE_SEPOLIA_CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;
    address internal constant BASE_CALLBACK_PROXY = 0xCc780DdE33f56f55dE778D42c930959374a4a068;
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external returns (address usdc, SnowMoonFloatPool pool, SnowMoonEscrow escrow) {
        bool mainnet = block.chainid == 8453;
        require(mainnet || block.chainid == 84532, "DeployBase: unsupported chain; use Base or Base Sepolia");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address callbackProxy = vm.envOr(
            "CALLBACK_PROXY_ADDRESS", mainnet ? BASE_CALLBACK_PROXY : BASE_SEPOLIA_CALLBACK_PROXY
        );
        address reactive = vm.envAddress("REACTIVE_ADDRESS");
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        uint256 reserve = vm.envOr("CALLBACK_GAS_RESERVE", uint256(0.01 ether));
        uint256 seed = vm.envOr("POOL_SEED_USDC", mainnet ? uint256(0) : uint256(5_000e6));
        uint256 maxAdvance = vm.envOr("POOL_MAX_ADVANCE", mainnet ? uint256(0) : uint256(50e6));
        uint256 maxExposure = vm.envOr("MAX_TOTAL_EXPOSURE", mainnet ? uint256(0) : uint256(50_000e6));
        address primary = vm.envAddress("PRIMARY_AGENT");
        address backup = vm.envAddress("BACKUP_AGENT");
        uint256 standardTierMin = mainnet ? 0.50e6 : 5e6;
        uint256 deepTierMin = mainnet ? 1e6 : 15e6;
        uint256 maxTaskBudget = mainnet ? 1e6 : 1_000e6;
        if (mainnet) {
            require(usdcAddr == BASE_USDC, "DeployBase: USDC_ADDRESS must be Base USDC");
            require(maxExposure != 0 && maxAdvance != 0, "DeployBase: set MAX_TOTAL_EXPOSURE and POOL_MAX_ADVANCE");
        }

        vm.startBroadcast(pk);
        usdc = usdcAddr == address(0) ? address(new MockUSDC()) : usdcAddr;
        pool = new SnowMoonFloatPool(usdc, maxAdvance, maxExposure, callbackProxy, reactive);
        escrow = new SnowMoonEscrow{value: reserve}(
            callbackProxy, reactive, usdc, standardTierMin, deepTierMin, maxTaskBudget
        );
        pool.wireEscrow(address(escrow));
        escrow.wireFloatPool(address(pool));
        uint256 firstTaskId = vm.envOr("FIRST_TASK_ID", uint256(0));
        if (firstTaskId > 1) escrow.setFirstTaskId(firstTaskId);
        pool.setAgentAllowed(primary, true);
        pool.setAgentAllowed(backup, true);
        if (seed != 0) {
            if (!mainnet && usdcAddr == address(0)) MockUSDC(usdc).mint(vm.addr(pk), seed);
            IERC20Deploy(usdc).approve(address(pool), seed);
            pool.deposit(seed);
        }
        vm.stopBroadcast();

        console2.log("USDC:", usdc);
        console2.log("SnowMoonFloatPool:", address(pool));
        console2.log("SnowMoonEscrow:", address(escrow));
        console2.log("Deployment block:", block.number);
        console2.log("Pool seeded (USDC base units):", seed);
        console2.log("Next: set ESCROW_ADDRESS and FLOAT_POOL_ADDRESS, then wire DeployReactive");
    }
}

interface IERC20Deploy {
    function approve(address spender, uint256 amount) external returns (bool);
}
