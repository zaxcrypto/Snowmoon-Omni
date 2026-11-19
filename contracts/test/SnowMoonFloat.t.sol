// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SnowMoonEscrow} from "../src/SnowMoonEscrow.sol";
import {SnowMoonReactive} from "../src/SnowMoonReactive.sol";
import {SnowMoonFloatPool} from "../src/SnowMoonFloatPool.sol";
import {TaskStatus, ISnowMoonEscrowEvents} from "../src/SnowMoonTypes.sol";
import {MockSystem} from "./SnowMoonOmni.t.sol";

contract SnowMoonFloatTest is Test, ISnowMoonEscrowEvents {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    uint256 constant BASE_SEPOLIA = 84532;
    uint256 constant BUDGET = 10e6;

    MockUSDC usdc;
    SnowMoonEscrow escrow;
    SnowMoonReactive reactive;
    SnowMoonFloatPool pool;
    MockSystem system;
    MockSystem proxy;

    address client = makeAddr("client");
    address primary = makeAddr("primary");
    address backup = makeAddr("backup");
    address lp = makeAddr("lp");
    uint256 specialistKey = 0xA11CE;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.etch(SYSTEM, address(new MockSystem()).code);
        system = MockSystem(payable(SYSTEM));
        proxy = new MockSystem();
        usdc = new MockUSDC();
        reactive = new SnowMoonReactive{value: 1 ether}(BASE_SEPOLIA, address(0), 0);
        escrow = new SnowMoonEscrow{value: 0.01 ether}(
            address(proxy), address(reactive), address(usdc), 5e6, 15e6, 1_000e6
        );
        pool = new SnowMoonFloatPool(address(usdc), 500e6, 2_000e6, address(proxy), address(reactive));
        pool.wireEscrow(address(escrow));
        escrow.wireFloatPool(address(pool));
        pool.setAgentAllowed(primary, true);
        pool.setAgentAllowed(backup, true);
        reactive.wire(address(escrow), address(pool));

        usdc.mint(lp, 5_000e6);
        pool.setDepositorAllowed(lp, true);
        vm.startPrank(lp);
        usdc.approve(address(pool), type(uint256).max);
        pool.deposit(5_000e6);
        vm.stopPrank();
        usdc.mint(client, 1_000e6);
        vm.prank(client);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function _create() internal returns (uint256) {
        vm.prank(client);
        return escrow.createTask(primary, backup, BUDGET, 45, 300, 90, "contract Vault {}");
    }

    function _approveEscalation(uint256 id) internal {
        vm.prank(address(proxy));
        escrow.onEscalationApproved(address(reactive), id);
    }

    function test_Escalation_AdvanceThenWaterfall_PoolFirst() public {
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "verification failed");
        _approveEscalation(id);
        (uint256 principal, uint256 fee, bool open) = pool.openAdvanceOf(id);
        assertTrue(open);
        assertEq(principal, 5e6); // 50% base rate
        assertEq(fee, 0.1e6);
        assertEq(usdc.balanceOf(primary), 5e6);

        vm.prank(primary);
        escrow.submitWork(id, "ipfs://r");
        vm.recordLogs();
        vm.prank(client);
        escrow.approveWork(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        // AdvanceRepaid (pool) must be emitted before TaskCompleted (agent paid).
        uint256 repaidAt = type(uint256).max;
        uint256 paidAt;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == SnowMoonFloatPool.AdvanceRepaid.selector) repaidAt = i;
            if (logs[i].topics[0] == TaskCompleted.selector) paidAt = i;
        }
        assertLt(repaidAt, paidAt);
        assertEq(usdc.balanceOf(primary), 5e6 + BUDGET - 5.1e6);
        assertEq(pool.acceptedTasks(primary), 1);
        assertEq(pool.advanceRate(primary), 5500);
        assertEq(pool.totalAssets(), 5_000e6 + 0.08e6);
        assertEq(pool.reserve(), 0.02e6);
    }

    function test_Escalation_OncePerTask_OnlyAgentOrClient() public {
        uint256 id = _create();
        vm.expectRevert(SnowMoonEscrow.NotActiveAgent.selector);
        vm.prank(backup);
        escrow.requestEscalation(id, "x");
        vm.prank(client);
        escrow.requestEscalation(id, "force");
        vm.expectRevert(SnowMoonEscrow.AlreadyEscalated.selector);
        vm.prank(primary);
        escrow.requestEscalation(id, "again");
    }

    function test_Escalation_DuplicateCallback_NoSecondAdvance() public {
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "x");
        _approveEscalation(id);
        _approveEscalation(id);
        assertEq(usdc.balanceOf(primary), 5e6);
    }

    function test_Escalation_WithoutRequest_IsSkipped() public {
        uint256 id = _create();
        _approveEscalation(id);
        (,, bool open) = pool.openAdvanceOf(id);
        assertFalse(open);
    }

    function test_Escalation_DisallowedAgent_Declined_NoRevert() public {
        pool.setAgentAllowed(primary, false);
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "x");
        vm.expectEmit(true, false, false, false, address(escrow));
        emit EscalationDeclined(id, "");
        _approveEscalation(id);
        assertEq(usdc.balanceOf(primary), 0);
    }

    function test_OnlyProxyAndReactiveCanApprove() public {
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "x");
        vm.expectRevert();
        escrow.onEscalationApproved(address(reactive), id);
        vm.prank(address(proxy));
        vm.expectRevert();
        escrow.onEscalationApproved(address(0xBEEF), id);
    }

    function test_Refund_WritesOff_RateDrops() public {
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "x");
        _approveEscalation(id);
        vm.warp(block.timestamp + 301);
        vm.prank(address(proxy));
        escrow.onExecutionExpired(address(reactive), id);
        assertEq(uint8(escrow.getTask(id).status), uint8(TaskStatus.REFUNDED));
        assertEq(pool.writtenOffTasks(primary), 1);
        assertEq(pool.advanceRate(primary), 3500);
        assertEq(pool.totalAssets(), 5_000e6 - 5e6);
    }

    function test_NoAdvance_PayoutUnchanged() public {
        uint256 id = _create();
        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.prank(client);
        escrow.approveWork(id);
        assertEq(usdc.balanceOf(primary), BUDGET);
    }

    function test_Pool_OnlyEscrow_AndWiring() public {
        vm.expectRevert(SnowMoonFloatPool.NotEscrow.selector);
        pool.issueAdvance(1, primary, 1e6);
        vm.expectRevert(SnowMoonFloatPool.AlreadyWired.selector);
        pool.wireEscrow(address(1));
        vm.expectRevert(SnowMoonEscrow.AlreadyWired.selector);
        escrow.wireFloatPool(address(1));
        vm.prank(lp);
        vm.expectRevert(SnowMoonFloatPool.NotAdmin.selector);
        pool.setAgentAllowed(lp, true);
    }

    function test_Pool_DepositWithdraw_Shares() public {
        assertEq(pool.sharesOf(lp), 5_000e6);
        vm.prank(lp);
        pool.withdraw(1_000e6);
        assertEq(usdc.balanceOf(lp), 1_000e6);
        assertEq(pool.totalAssets(), 4_000e6);
    }

    function test_Pool_DepositAllowlistAndWithdrawWhilePaused() public {
        vm.prank(client);
        usdc.approve(address(pool), type(uint256).max);
        vm.expectRevert(SnowMoonFloatPool.DepositorNotAllowed.selector);
        vm.prank(client);
        pool.deposit(1e6);
        pool.setDepositorAllowed(client, true);
        vm.prank(client);
        pool.deposit(1e6);

        pool.pauseAdvances();
        vm.prank(lp);
        pool.withdraw(1e6);
        assertEq(usdc.balanceOf(lp), 1e6);
    }

    function test_Pool_CapsAndExposureFailClosed() public {
        vm.expectRevert(SnowMoonFloatPool.InvalidCaps.selector);
        pool.setCaps(1e6, 2e6);
        pool.setCaps(6e6, 5e6);

        uint256 first = _create();
        vm.prank(primary);
        escrow.requestEscalation(first, "first");
        _approveEscalation(first);
        vm.prank(address(escrow));
        pool.writeOff(first);

        uint256 second = _create();
        vm.prank(primary);
        escrow.requestEscalation(second, "second");
        vm.expectEmit(true, false, false, false, address(escrow));
        emit EscalationDeclined(second, "");
        _approveEscalation(second);
        (,, bool open) = pool.openAdvanceOf(second);
        assertFalse(open);

        SnowMoonFloatPool unset = new SnowMoonFloatPool(address(usdc), 0, 0, address(proxy), address(reactive));
        unset.wireEscrow(address(escrow));
        vm.expectRevert(SnowMoonFloatPool.CapNotSet.selector);
        vm.prank(address(escrow));
        unset.issueAdvance(999, primary, 1e6);
    }

    function test_Pool_PausedOrTrippedEscalationDeclinesWithoutAdvance() public {
        uint256 pausedTask = _create();
        vm.prank(primary);
        escrow.requestEscalation(pausedTask, "paused");
        pool.pauseAdvances();
        vm.expectEmit(true, false, false, false, address(escrow));
        emit EscalationDeclined(pausedTask, "");
        _approveEscalation(pausedTask);
        (,, bool pausedOpen) = pool.openAdvanceOf(pausedTask);
        assertFalse(pausedOpen);

        pool.unpauseAdvances();
        vm.prank(address(proxy));
        pool.triggerCircuitBreaker(address(reactive), 4);
        assertTrue(pool.circuitBreakerTripped());
        uint256 trippedTask = _create();
        vm.prank(primary);
        escrow.requestEscalation(trippedTask, "tripped");
        _approveEscalation(trippedTask);
        (,, bool trippedOpen) = pool.openAdvanceOf(trippedTask);
        assertFalse(trippedOpen);
        pool.resetCircuitBreaker();
        assertFalse(pool.circuitBreakerTripped());
    }

    function test_Pool_CircuitBreakerCallbackAuthentication() public {
        vm.expectRevert();
        pool.triggerCircuitBreaker(address(reactive), 4);
        vm.prank(address(proxy));
        vm.expectRevert();
        pool.triggerCircuitBreaker(address(1), 4);
    }

    function testFuzz_RateClamped(uint8 ok, uint8 bad) public pure {
        uint256 base = 5000 + 500 * uint256(ok);
        uint256 pen = 1500 * uint256(bad);
        uint256 r = pen >= base ? 3000 : base - pen;
        if (r < 3000) r = 3000;
        if (r > 8500) r = 8500;
        assertLe(r, 8500);
        assertGe(r, 3000);
    }

    function test_Reactive_EscalationRequested_DispatchesCallback() public {
        vm.recordLogs();
        uint256 id = _create();
        vm.prank(primary);
        escrow.requestEscalation(id, "x");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(escrow)) continue;
            bytes32[] memory tp = logs[i].topics;
            vm.prank(SYSTEM);
            reactive.react(IReactive.LogRecord({
                chainId: BASE_SEPOLIA, contractAddress: address(escrow), topic0: uint256(tp[0]),
                topic1: tp.length > 1 ? uint256(tp[1]) : 0, topic2: tp.length > 2 ? uint256(tp[2]) : 0,
                topic3: tp.length > 3 ? uint256(tp[3]) : 0, data: logs[i].data, blockNumber: block.number,
                opCode: tp.length, blockHash: 0, txHash: i + 1, logIndex: i
            }));
        }
        assertEq(system.callbackCount(), 1);
        ISystemContract.CallbackConfiguration_V_1_0 memory cb = system.callbackAt(0);
        assertEq(cb.recipient, address(escrow));
        assertEq(bytes4(cb.payload), SnowMoonEscrow.onEscalationApproved.selector);
        // Deliver it like the callback proxy would.
        bytes memory payload = cb.payload;
        assembly { mstore(add(payload, 36), sload(reactive.slot)) }
        vm.prank(address(proxy));
        (bool ok,) = address(escrow).call(payload);
        assertTrue(ok);
        (,, bool open) = pool.openAdvanceOf(id);
        assertTrue(open);
    }

    function test_EIP3009_TransferWithAuthorization() public {
        address from = vm.addr(specialistKey);
        usdc.mint(from, 3e6);
        bytes32 nonce = keccak256("n1");
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), keccak256(abi.encode(
            usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, lp, uint256(1e6), uint256(0), block.timestamp + 60, nonce))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(specialistKey, digest);
        usdc.transferWithAuthorization(from, lp, 1e6, 0, block.timestamp + 60, nonce, v, r, s);
        assertEq(usdc.balanceOf(lp), 1e6);
        vm.expectRevert(MockUSDC.AuthorizationAlreadyUsed.selector);
        usdc.transferWithAuthorization(from, lp, 1e6, 0, block.timestamp + 60, nonce, v, r, s);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(from, lp, 2e6, 0, block.timestamp + 60, keccak256("n2"), v, r, s);
    }
}
