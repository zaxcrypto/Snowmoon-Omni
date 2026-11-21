// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SnowMoonEscrow} from "../src/SnowMoonEscrow.sol";
import {SnowMoonReactive} from "../src/SnowMoonReactive.sol";
import {SnowMoonFloatPool} from "../src/SnowMoonFloatPool.sol";
import {TaskStatus, AuditTier, Task, ISnowMoonEscrowEvents} from "../src/SnowMoonTypes.sol";

/// @dev Stand-in for both the Reactive system contract (0x8888…) and a destination callback proxy.
contract MockSystem {
    struct Sub {
        uint256 chainId;
        address target;
        uint256 topic0;
    }

    Sub[] public subs;
    uint256 public unsubCount;
    ISystemContract.CallbackConfiguration_V_1_0[] internal _callbacks;
    mapping(address => uint256) public debt;

    receive() external payable {
        uint256 d = debt[msg.sender];
        debt[msg.sender] = d > msg.value ? d - msg.value : 0;
    }

    function setDebt(address who, uint256 amount) external {
        debt[who] = amount;
    }

    function subscribe(uint256 chainId, address target, uint256 topic0, uint256, uint256, uint256) external {
        subs.push(Sub(chainId, target, topic0));
    }

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external {
        unsubCount++;
    }

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory config) external {
        _callbacks.push(config);
    }

    function subCount() external view returns (uint256) {
        return subs.length;
    }

    function callbackCount() external view returns (uint256) {
        return _callbacks.length;
    }

    function callbackAt(uint256 i) external view returns (ISystemContract.CallbackConfiguration_V_1_0 memory) {
        return _callbacks[i];
    }
}

contract SnowMoonOmniTest is Test, ISnowMoonEscrowEvents {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    uint256 constant BASE_SEPOLIA = 84532;
    uint256 constant CRON10 = 0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687;

    uint256 constant HEARTBEAT = 45;
    uint256 constant EXECUTION = 300;
    uint256 constant REVIEW = 90;
    uint256 constant BUDGET = 15e6;

    MockUSDC usdc;
    SnowMoonEscrow escrow;
    SnowMoonReactive reactive;
    SnowMoonFloatPool pool;
    MockSystem system;
    MockSystem proxy;

    address client = makeAddr("client");
    address primary = makeAddr("primary");
    address backup = makeAddr("backup");
    address wakePool = makeAddr("wakePool");

    uint256 deliveredCallbacks;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.etch(SYSTEM, address(new MockSystem()).code);
        system = MockSystem(payable(SYSTEM));
        proxy = new MockSystem();

        usdc = new MockUSDC();
        reactive = new SnowMoonReactive{value: 1 ether}(BASE_SEPOLIA, wakePool, CRON10);
        escrow = new SnowMoonEscrow{value: 0.01 ether}(
            address(proxy), address(reactive), address(usdc), 5e6, 15e6, 1_000e6
        );
        pool = new SnowMoonFloatPool(address(usdc), 500e6, 2_000e6, address(proxy), address(reactive));
        pool.wireEscrow(address(escrow));
        escrow.wireFloatPool(address(pool));
        reactive.wire(address(escrow), address(pool));

        usdc.mint(client, 1_000e6);
        vm.prank(client);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function test_Reactive_CallbackSkippedHealsStaleMirror() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();
        assertEq(reactive.activeTaskCount(), 1);

        // Reactive misses delivery and settlement (e.g. it was in debt).
        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.prank(client);
        escrow.approveWork(id);
        vm.getRecordedLogs();

        vm.warp(block.timestamp + EXECUTION + 1);
        vm.recordLogs();
        escrow.triggerTick();
        _relayLogs();
        assertEq(system.callbackCount(), 1);

        vm.recordLogs();
        _deliverCallbacks();
        _relayLogs();
        assertEq(reactive.activeTaskCount(), 0);
        assertFalse(reactive.wakeUpSubscribed());

        vm.warp(block.timestamp + 60);
        vm.recordLogs();
        escrow.triggerTick();
        _relayLogs();
        assertEq(system.callbackCount(), 1);
    }

    function test_Reactive_MissedSubmitHealsToReviewTimeout() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();
        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.getRecordedLogs();

        vm.warp(block.timestamp + HEARTBEAT + 1);
        vm.recordLogs();
        escrow.triggerTick();
        _relayLogs();
        vm.recordLogs();
        _deliverCallbacks();
        _relayLogs();
        (MirrorStatusView st,,,,,,) = _mirror(id);
        assertEq(uint8(st), 3);
        assertEq(uint8(_status(id)), uint8(TaskStatus.SUBMITTED));

        vm.warp(block.timestamp + REVIEW + reactive.SKIP_BACKOFF());
        vm.recordLogs();
        escrow.triggerTick();
        _relayLogs();
        vm.recordLogs();
        _deliverCallbacks();
        _relayLogs();
        assertEq(uint8(_status(id)), uint8(TaskStatus.AUTO_RELEASED));
        assertEq(reactive.activeTaskCount(), 0);
    }

    function test_Reactive_ForgetTask_OnlyOwner() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();
        vm.prank(client);
        vm.expectRevert(SnowMoonReactive.NotOwner.selector);
        reactive.forgetTask(id);
        reactive.forgetTask(id);
        assertEq(reactive.activeTaskCount(), 0);
        assertFalse(reactive.wakeUpSubscribed());
    }

    function test_Escrow_SetFirstTaskId_Once() public {
        SnowMoonEscrow fresh = new SnowMoonEscrow(address(proxy), address(reactive), address(usdc), 5e6, 15e6, 1_000e6);
        vm.prank(client);
        vm.expectRevert(SnowMoonEscrow.NotAdmin.selector);
        fresh.setFirstTaskId(101);
        fresh.setFirstTaskId(101);
        assertEq(fresh.taskCount(), 100);
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        fresh.setFirstTaskId(201);
    }

    function _mirror(uint256 id) internal view returns (MirrorStatusView, uint64, uint64, uint64, uint64, uint64, bool) {
        (SnowMoonReactive.MirrorStatus st, uint64 a, uint64 b, uint64 c, uint64 d, uint64 e, bool f) = reactive.tasks(id);
        return (MirrorStatusView(uint8(st)), a, b, c, d, e, f);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _create(address backup_) internal returns (uint256) {
        vm.prank(client);
        return escrow.createTask(primary, backup_, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "contract Vault {}");
    }

    function _callback(bytes memory data) internal {
        vm.prank(address(proxy));
        (bool ok,) = address(escrow).call(data);
        assertTrue(ok, "callback reverted");
    }

    function _offline(uint256 id) internal {
        _callback(abi.encodeCall(escrow.onAgentOffline, (address(reactive), id)));
    }

    function _status(uint256 id) internal view returns (TaskStatus) {
        return escrow.getTask(id).status;
    }

    /// @dev Feeds every escrow log recorded since the last call into `react()`, like Reactive Network would.
    function _relayLogs() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(escrow) && logs[i].emitter != address(pool)) continue;
            bytes32[] memory tp = logs[i].topics;
            IReactive.LogRecord memory rec = IReactive.LogRecord({
                chainId: BASE_SEPOLIA,
                contractAddress: logs[i].emitter,
                topic0: uint256(tp[0]),
                topic1: tp.length > 1 ? uint256(tp[1]) : 0,
                topic2: tp.length > 2 ? uint256(tp[2]) : 0,
                topic3: tp.length > 3 ? uint256(tp[3]) : 0,
                data: logs[i].data,
                blockNumber: block.number,
                opCode: tp.length,
                blockHash: 0,
                txHash: uint256(keccak256(abi.encode(i, block.timestamp))),
                logIndex: i
            });
            vm.prank(SYSTEM);
            reactive.react(rec);
        }
    }

    /// @dev Delivers queued callback requests through the proxy, injecting the reactive address as arg 0.
    function _deliverCallbacks() internal {
        uint256 n = system.callbackCount();
        for (; deliveredCallbacks < n; ++deliveredCallbacks) {
            ISystemContract.CallbackConfiguration_V_1_0 memory c = system.callbackAt(deliveredCallbacks);
            assertEq(c.chainId, BASE_SEPOLIA);
            assertTrue(c.recipient == address(escrow) || c.recipient == address(pool));
            bytes memory payload = c.payload;
            address injected = address(reactive);
            assembly {
                mstore(add(payload, 36), injected)
            }
            vm.prank(address(proxy));
            (bool ok,) = c.recipient.call(payload);
            assertTrue(ok, "callback reverted");
        }
    }

    function _tickAndRelay() internal {
        escrow.triggerTick();
        _relayLogs();
        _deliverCallbacks();
        _relayLogs();
    }

    // ─────────────────────── 1. happy path ───────────────────────

    function test_HappyPath() public {
        uint256 id = _create(backup);
        assertEq(usdc.balanceOf(address(escrow)), BUDGET);
        assertEq(uint8(_status(id)), uint8(TaskStatus.OPEN));
        assertEq(uint8(escrow.getTask(id).tier), uint8(AuditTier.DEEP_REASONING));

        vm.warp(block.timestamp + 10);
        vm.prank(primary);
        escrow.sendHeartbeat(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.IN_PROGRESS));
        assertEq(escrow.getTask(id).lastHeartbeat, block.timestamp);

        vm.prank(primary);
        escrow.submitWork(id, "ipfs://report");
        Task memory t = escrow.getTask(id);
        assertEq(uint8(t.status), uint8(TaskStatus.SUBMITTED));
        assertEq(t.reviewDeadline, block.timestamp + REVIEW);
        assertEq(t.auditReportURI, "ipfs://report");

        vm.expectEmit(true, true, false, true);
        emit TaskCompleted(id, primary, BUDGET, false);
        vm.prank(client);
        escrow.approveWork(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.APPROVED));
        assertEq(usdc.balanceOf(primary), BUDGET);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_TierBoundaries() public view {
        assertEq(uint8(escrow.tierForBudget(4_990_000)), uint8(AuditTier.FAST_SCAN));
        assertEq(uint8(escrow.tierForBudget(5e6)), uint8(AuditTier.STANDARD_AUDIT));
        assertEq(uint8(escrow.tierForBudget(14_990_000)), uint8(AuditTier.STANDARD_AUDIT));
        assertEq(uint8(escrow.tierForBudget(15e6)), uint8(AuditTier.DEEP_REASONING));
    }

    function test_MicroBudgetProfileAndTaskCap() public {
        SnowMoonEscrow mainnetProfile =
            new SnowMoonEscrow(address(proxy), address(reactive), address(usdc), 0.50e6, 1e6, 1e6);
        assertEq(uint8(mainnetProfile.tierForBudget(0.10e6)), uint8(AuditTier.FAST_SCAN));
        assertEq(uint8(mainnetProfile.tierForBudget(0.50e6)), uint8(AuditTier.STANDARD_AUDIT));
        assertEq(uint8(mainnetProfile.tierForBudget(1e6)), uint8(AuditTier.DEEP_REASONING));
        vm.expectRevert(SnowMoonEscrow.TaskTooLarge.selector);
        vm.prank(client);
        escrow.createTask(primary, backup, 1_000e6 + 1, HEARTBEAT, EXECUTION, REVIEW, "large");
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        new SnowMoonEscrow(address(proxy), address(reactive), address(usdc), 0, 1, 1);
    }

    function test_Escrow_QuarantineBlocksBothAssignments_AndReviveClears() public {
        vm.prank(address(proxy));
        escrow.onAgentQuarantined(address(reactive), primary, 2);
        assertTrue(escrow.quarantined(primary));
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.AgentIsQuarantined.selector, primary));
        vm.prank(client);
        escrow.createTask(primary, backup, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "primary");
        address other = makeAddr("other");
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.AgentIsQuarantined.selector, primary));
        vm.prank(client);
        escrow.createTask(other, primary, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "backup");

        vm.recordLogs();
        vm.prank(address(proxy));
        escrow.onAgentQuarantined(address(reactive), primary, 3);
        assertEq(vm.getRecordedLogs().length, 0);

        escrow.reviveAgent(primary);
        assertFalse(escrow.quarantined(primary));
        vm.prank(client);
        assertEq(escrow.createTask(primary, backup, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "revived"), 1);
    }

    function test_Reactive_StrikeMemoryAndQuarantineDispatchOnReassignment() public {
        vm.recordLogs();
        uint256 first = _create(backup);
        _relayLogs();
        vm.warp(block.timestamp + HEARTBEAT + 1);
        vm.recordLogs();
        _offline(first);
        _relayLogs();
        assertEq(reactive.agentStrikes(primary), 1);
        assertEq(system.callbackCount(), 0);

        vm.recordLogs();
        uint256 second = _create(backup);
        _relayLogs();
        vm.warp(block.timestamp + HEARTBEAT + 1);
        vm.recordLogs();
        _offline(second);
        _relayLogs();
        assertEq(reactive.agentStrikes(primary), 2);
        assertTrue(reactive.quarantineDispatched(primary));
        assertEq(system.callbackCount(), 1);
        ISystemContract.CallbackConfiguration_V_1_0 memory cb = system.callbackAt(0);
        assertEq(cb.recipient, address(escrow));
        assertEq(bytes4(cb.payload), SnowMoonEscrow.onAgentQuarantined.selector);
        _deliverCallbacks();
        assertTrue(escrow.quarantined(primary));

        vm.recordLogs();
        escrow.reviveAgent(primary);
        _relayLogs();
        assertEq(reactive.agentStrikes(primary), 0);
        assertFalse(reactive.quarantineDispatched(primary));
        assertFalse(escrow.quarantined(primary));
    }

    function test_Reactive_CircuitBreakerTripsOnFourthEscalationAndResets() public {
        for (uint256 i; i < 4; ++i) {
            vm.recordLogs();
            uint256 id = _create(backup);
            vm.prank(primary);
            escrow.requestEscalation(id, "operator");
            _relayLogs();
        }
        assertTrue(reactive.breakerDispatched());
        assertEq(reactive.escalationTimestampCount(), 4);
        assertEq(system.callbackCount(), 4);
        ISystemContract.CallbackConfiguration_V_1_0 memory cb = system.callbackAt(3);
        assertEq(cb.recipient, address(pool));
        assertEq(bytes4(cb.payload), SnowMoonFloatPool.triggerCircuitBreaker.selector);
        _deliverCallbacks();
        assertTrue(pool.circuitBreakerTripped());

        vm.recordLogs();
        pool.resetCircuitBreaker();
        _relayLogs();
        assertFalse(reactive.breakerDispatched());
        assertEq(reactive.escalationTimestampCount(), 0);
        assertFalse(pool.circuitBreakerTripped());
    }

    function test_Reactive_FourEscalationsOutsideWindowDoNotTrip() public {
        for (uint256 i; i < 4; ++i) {
            vm.recordLogs();
            uint256 id = _create(backup);
            vm.prank(primary);
            escrow.requestEscalation(id, "operator");
            _relayLogs();
            if (i < 3) vm.warp(block.timestamp + 601);
        }
        assertFalse(reactive.breakerDispatched());
    }

    function test_Escrow_RejectsReentrantApproveWorkFromTokenCallback() public {
        ReentrantERC20 token = new ReentrantERC20();
        SnowMoonEscrow protectedEscrow = new SnowMoonEscrow(
            address(proxy), address(reactive), address(token), 5e6, 15e6, 1_000e6
        );
        protectedEscrow.wireFloatPool(address(new NoAdvancePool()));
        token.mint(address(token), 2e6);
        vm.prank(address(token));
        token.approve(address(protectedEscrow), type(uint256).max);
        vm.prank(address(token));
        uint256 first = protectedEscrow.createTask(primary, backup, 1e6, HEARTBEAT, EXECUTION, REVIEW, "first");
        vm.prank(address(token));
        uint256 second = protectedEscrow.createTask(primary, backup, 1e6, HEARTBEAT, EXECUTION, REVIEW, "second");
        vm.prank(primary);
        protectedEscrow.submitWork(first, "first");
        vm.prank(primary);
        protectedEscrow.submitWork(second, "second");

        token.setCallback(address(protectedEscrow), abi.encodeCall(protectedEscrow.approveWork, (second)));
        vm.prank(address(token));
        protectedEscrow.approveWork(first);
        assertEq(token.callbackError(), SnowMoonEscrow.Reentrancy.selector);
        assertEq(uint8(protectedEscrow.getTask(first).status), uint8(TaskStatus.APPROVED));
        assertEq(uint8(protectedEscrow.getTask(second).status), uint8(TaskStatus.SUBMITTED));
    }

    function test_CreateTaskValidation() public {
        vm.startPrank(client);
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        escrow.createTask(address(0), backup, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "x");
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        escrow.createTask(primary, primary, BUDGET, HEARTBEAT, EXECUTION, REVIEW, "x");
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        escrow.createTask(primary, backup, 0, HEARTBEAT, EXECUTION, REVIEW, "x");
        vm.expectRevert(SnowMoonEscrow.InvalidParams.selector);
        escrow.createTask(primary, backup, BUDGET, 0, EXECUTION, REVIEW, "x");
        vm.stopPrank();
    }

    function test_OnlyClientApproves_OnlyWhenSubmitted() public {
        uint256 id = _create(backup);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.InvalidStatus.selector, TaskStatus.OPEN));
        escrow.approveWork(id);

        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.prank(primary);
        vm.expectRevert(SnowMoonEscrow.NotClient.selector);
        escrow.approveWork(id);

        vm.prank(client);
        escrow.approveWork(id);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.InvalidStatus.selector, TaskStatus.APPROVED));
        escrow.approveWork(id);
        assertEq(usdc.balanceOf(primary), BUDGET);
    }

    // ─────────────────── 2. primary crash → failover ───────────────────

    function test_PrimaryCrash_ReassignsToBackup() public {
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.sendHeartbeat(id);

        vm.warp(block.timestamp + 46);
        vm.expectEmit(true, true, false, true);
        emit TaskReassigned(id, backup, block.timestamp);
        _offline(id);

        Task memory t = escrow.getTask(id);
        assertEq(uint8(t.status), uint8(TaskStatus.REASSIGNED));
        assertEq(t.lastHeartbeat, block.timestamp);
        assertEq(escrow.getActiveAgent(id), backup);
    }

    function test_AgentOffline_TooEarly_IsNoOp() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 45); // exactly at the limit: not yet breached
        vm.expectEmit(true, true, false, true);
        emit CallbackSkipped(id, escrow.onAgentOffline.selector, TaskStatus.OPEN);
        _offline(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.OPEN));
        assertEq(escrow.getActiveAgent(id), primary);
    }

    function test_AgentOffline_NoBackup_RefundsClient() public {
        uint256 id = _create(address(0));
        uint256 before = usdc.balanceOf(client);
        vm.warp(block.timestamp + 46);
        _offline(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.REFUNDED));
        assertEq(usdc.balanceOf(client), before + BUDGET);
    }

    function test_BackupFinishes_BackupGetsPaid() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);
        _offline(id);

        vm.prank(backup);
        escrow.sendHeartbeat(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.REASSIGNED));
        vm.prank(backup);
        escrow.submitWork(id, "ipfs://backup-report");
        assertEq(escrow.getActiveAgent(id), backup, "backup stays payee after submit");

        vm.prank(client);
        escrow.approveWork(id);
        assertEq(usdc.balanceOf(backup), BUDGET);
        assertEq(usdc.balanceOf(primary), 0);
    }

    // ─────────────── 3. zombie primary race condition ───────────────

    function test_ZombiePrimary_RevertsAfterReassignment() public {
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.sendHeartbeat(id);
        vm.warp(block.timestamp + 46);
        _offline(id);

        vm.startPrank(primary);
        vm.expectRevert(SnowMoonEscrow.NotActiveAgent.selector);
        escrow.submitWork(id, "ipfs://late");
        vm.expectRevert(SnowMoonEscrow.NotActiveAgent.selector);
        escrow.sendHeartbeat(id);
        vm.stopPrank();

        assertEq(uint8(_status(id)), uint8(TaskStatus.REASSIGNED));
        assertEq(bytes(escrow.getTask(id).auditReportURI).length, 0);
    }

    function test_ZombiePrimary_RevertsAfterBackupSubmits() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);
        _offline(id);
        vm.prank(backup);
        escrow.submitWork(id, "r");

        vm.prank(primary);
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.InvalidStatus.selector, TaskStatus.SUBMITTED));
        escrow.submitWork(id, "late");
    }

    /// @dev The reverse race: primary wakes up and submits just before the failover callback lands.
    function test_ReverseRace_PrimarySubmitsBeforeCallbackLands() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);
        vm.prank(primary);
        escrow.submitWork(id, "ipfs://just-in-time");

        _offline(id); // late callback: clean no-op
        assertEq(uint8(_status(id)), uint8(TaskStatus.SUBMITTED));
        assertEq(escrow.getActiveAgent(id), primary);
    }

    function test_ReverseRace_HeartbeatBeforeCallbackLands() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);
        vm.prank(primary);
        escrow.sendHeartbeat(id);
        _offline(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.IN_PROGRESS));
        assertEq(escrow.getActiveAgent(id), primary);
    }

    function test_CallbacksAreNoOpsOnFinalStates_NoDoublePay() public {
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.prank(client);
        escrow.approveWork(id);

        // extra funds in escrow from another task must stay untouched
        uint256 other = _create(backup);
        vm.warp(block.timestamp + 1000);
        _offline(id);
        _callback(abi.encodeCall(escrow.onReviewTimeout, (address(reactive), id)));
        _callback(abi.encodeCall(escrow.onExecutionExpired, (address(reactive), id)));
        _callback(abi.encodeCall(escrow.onExecutionExpired, (address(reactive), 999)));

        assertEq(uint8(_status(id)), uint8(TaskStatus.APPROVED));
        assertEq(usdc.balanceOf(primary), BUDGET);
        assertEq(usdc.balanceOf(address(escrow)), BUDGET);
        assertEq(uint8(_status(other)), uint8(TaskStatus.OPEN));
    }

    function test_DuplicateCallbacksDoNotDoubleRefundOrRelease() public {
        uint256 a = _create(backup);
        uint256 b = _create(backup);
        vm.prank(primary);
        escrow.submitWork(b, "r");
        vm.warp(block.timestamp + EXECUTION + 1);

        uint256 before = usdc.balanceOf(client);
        bytes memory expired = abi.encodeCall(escrow.onExecutionExpired, (address(reactive), a));
        _callback(expired);
        _callback(expired);
        assertEq(usdc.balanceOf(client), before + BUDGET);

        bytes memory timeout = abi.encodeCall(escrow.onReviewTimeout, (address(reactive), b));
        _callback(timeout);
        _callback(timeout);
        assertEq(usdc.balanceOf(primary), BUDGET);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    // ─────────────────── 4. review timeout → auto-release ───────────────────

    function test_ReviewTimeout_AutoReleasesToActiveAgent() public {
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.submitWork(id, "r");

        vm.warp(block.timestamp + REVIEW); // not yet past the deadline
        _callback(abi.encodeCall(escrow.onReviewTimeout, (address(reactive), id)));
        assertEq(uint8(_status(id)), uint8(TaskStatus.SUBMITTED));

        vm.warp(block.timestamp + 1);
        vm.expectEmit(true, true, false, true);
        emit TaskCompleted(id, primary, BUDGET, true);
        _callback(abi.encodeCall(escrow.onReviewTimeout, (address(reactive), id)));
        assertEq(uint8(_status(id)), uint8(TaskStatus.AUTO_RELEASED));
        assertEq(usdc.balanceOf(primary), BUDGET);

        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.InvalidStatus.selector, TaskStatus.AUTO_RELEASED));
        escrow.approveWork(id);
    }

    // ─────────────────── 5. execution expiry → refund ───────────────────

    function test_ExecutionExpired_RefundsClient() public {
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.sendHeartbeat(id);
        uint256 before = usdc.balanceOf(client);

        vm.warp(block.timestamp + EXECUTION);
        _callback(abi.encodeCall(escrow.onExecutionExpired, (address(reactive), id)));
        assertEq(uint8(_status(id)), uint8(TaskStatus.IN_PROGRESS));

        vm.warp(block.timestamp + 1);
        vm.expectEmit(true, true, false, true);
        emit TaskRefunded(id, client, BUDGET);
        _callback(abi.encodeCall(escrow.onExecutionExpired, (address(reactive), id)));
        assertEq(uint8(_status(id)), uint8(TaskStatus.REFUNDED));
        assertEq(usdc.balanceOf(client), before + BUDGET);

        vm.prank(primary);
        vm.expectRevert(abi.encodeWithSelector(SnowMoonEscrow.InvalidStatus.selector, TaskStatus.REFUNDED));
        escrow.submitWork(id, "late");
    }

    function test_ExecutionExpired_AfterReassignment_RefundsClient() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);
        _offline(id);
        uint256 before = usdc.balanceOf(client);
        vm.warp(block.timestamp + EXECUTION);
        _callback(abi.encodeCall(escrow.onExecutionExpired, (address(reactive), id)));
        assertEq(uint8(_status(id)), uint8(TaskStatus.REFUNDED));
        assertEq(usdc.balanceOf(client), before + BUDGET);
    }

    // ─────────────────── callback authentication & gas reserve ───────────────────

    function test_Callbacks_OnlyProxy_OnlyReactiveSender() public {
        uint256 id = _create(backup);
        vm.warp(block.timestamp + 46);

        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), address(proxy)));
        escrow.onAgentOffline(address(reactive), id);

        vm.prank(address(proxy));
        vm.expectRevert(
            abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, address(0xBEEF), address(reactive))
        );
        escrow.onAgentOffline(address(0xBEEF), id);
    }

    function test_GasReserves_PayAndCoverDebt() public {
        assertEq(address(escrow).balance, 0.01 ether);
        assertEq(address(reactive).balance, 1 ether);

        // proxy / system pull payment through pay()
        vm.prank(address(proxy));
        escrow.pay(0.001 ether);
        assertEq(address(proxy).balance, 0.001 ether);
        vm.expectRevert();
        escrow.pay(1);

        // coverDebt() settles outstanding debt on both sides
        proxy.setDebt(address(escrow), 0.002 ether);
        escrow.coverDebt();
        assertEq(proxy.debt(address(escrow)), 0);

        system.setDebt(address(reactive), 0.5 ether);
        reactive.coverDebt();
        assertEq(system.debt(address(reactive)), 0);
        assertEq(address(reactive).balance, 0.5 ether);

        // both accept top-ups
        (bool ok,) = address(escrow).call{value: 1 wei}("");
        assertTrue(ok);
        (ok,) = address(reactive).call{value: 1 wei}("");
        assertTrue(ok);
    }

    // ─────────────────── reactive contract ───────────────────

    function test_Reactive_SubscribesToEscrowEvents() public view {
        assertEq(system.subCount(), 11);
        (uint256 chainId, address target, uint256 topic0) = system.subs(0);
        assertEq(chainId, BASE_SEPOLIA);
        assertEq(target, address(escrow));
        assertEq(bytes32(topic0), TaskCreated.selector);
    }

    function test_Reactive_ReactOnlyFromSystem() public {
        IReactive.LogRecord memory rec;
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), SYSTEM));
        reactive.react(rec);
    }

    function test_Reactive_SetEscrowOnce_OnlyOwner() public {
        vm.expectRevert(SnowMoonReactive.ContractsAlreadyWired.selector);
        reactive.wire(address(1), address(1));
        vm.prank(client);
        vm.expectRevert(SnowMoonReactive.NotOwner.selector);
        reactive.wire(address(1), address(1));
    }

    function test_Reactive_DeadAirSubscriptionsFollowActiveTasks() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();
        // Sync + Swap V2 + Swap V3 on the wake-up pool, plus Cron
        assertEq(system.subCount(), 15);
        assertTrue(reactive.wakeUpSubscribed());
        (uint256 chainId, address target, uint256 topic0) = system.subs(11);
        assertEq(chainId, BASE_SEPOLIA);
        assertEq(target, wakePool);
        assertEq(bytes32(topic0), keccak256("Sync(uint112,uint112)"));
        (chainId, target, topic0) = system.subs(14);
        assertEq(chainId, block.chainid);
        assertEq(topic0, CRON10);

        vm.prank(primary);
        escrow.submitWork(id, "r");
        vm.prank(client);
        escrow.approveWork(id);
        _relayLogs();
        assertEq(reactive.activeTaskCount(), 0);
        assertFalse(reactive.wakeUpSubscribed());
        assertEq(system.unsubCount(), 4);
    }

    /// @dev Dead-air wake-up: the crashed agent emits nothing; an unrelated DEX Sync log wakes react().
    function test_Reactive_DeadAir_SyncLogTriggersFailover() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();

        IReactive.LogRecord memory sync;
        sync.chainId = BASE_SEPOLIA;
        sync.contractAddress = wakePool;
        sync.topic0 = uint256(keccak256("Sync(uint112,uint112)"));
        sync.txHash = 0xabc;

        vm.warp(block.timestamp + 45);
        vm.prank(SYSTEM);
        reactive.react(sync);
        assertEq(system.callbackCount(), 0, "not breached yet");

        vm.warp(block.timestamp + 1);
        vm.prank(SYSTEM);
        reactive.react(sync);
        assertEq(system.callbackCount(), 1);
        ISystemContract.CallbackConfiguration_V_1_0 memory c = system.callbackAt(0);
        assertEq(c.gasLimit, reactive.CALLBACK_GAS_LIMIT());
        assertEq(c.payload, abi.encodeWithSignature("onAgentOffline(address,uint256)", address(0), id));

        // cooldown: consecutive blocks do not spam duplicate callbacks
        vm.warp(block.timestamp + 5);
        vm.prank(SYSTEM);
        reactive.react(sync);
        assertEq(system.callbackCount(), 1);

        // …but if the callback never confirms, it is retried after the cooldown
        vm.warp(block.timestamp + 20);
        vm.prank(SYSTEM);
        reactive.react(sync);
        assertEq(system.callbackCount(), 2);
    }

    /// @dev Full 3-tx loop: Origin (escrow log) → Reactive (react + callback request) → Callback (escrow).
    function test_FullLoop_Failover_ThenAutoRelease() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        vm.prank(primary);
        escrow.sendHeartbeat(id);
        _relayLogs();
        (SnowMoonReactive.MirrorStatus st, uint64 lastHb, uint64 interval,,,,) = reactive.tasks(id);
        assertEq(uint8(st), uint8(SnowMoonReactive.MirrorStatus.ACTIVE));
        assertEq(lastHb, block.timestamp);
        assertEq(interval, HEARTBEAT);

        // primary dies; a wake-up tick after the interval triggers failover
        vm.warp(block.timestamp + 46);
        _tickAndRelay();
        assertEq(uint8(_status(id)), uint8(TaskStatus.REASSIGNED));
        (st,,,,,,) = reactive.tasks(id);
        assertEq(uint8(st), uint8(SnowMoonReactive.MirrorStatus.REASSIGNED));

        // backup submits; nobody reviews; auto-release after the review window
        vm.prank(backup);
        escrow.submitWork(id, "ipfs://backup");
        _relayLogs();
        vm.warp(block.timestamp + REVIEW + 1);
        _tickAndRelay();

        assertEq(uint8(_status(id)), uint8(TaskStatus.AUTO_RELEASED));
        assertEq(usdc.balanceOf(backup), BUDGET);
        assertEq(reactive.activeTaskCount(), 0);
        assertEq(system.callbackCount(), 2);
    }

    function test_FullLoop_ExecutionExpiryRefund() public {
        vm.recordLogs();
        uint256 id = _create(backup);
        _relayLogs();
        uint256 before = usdc.balanceOf(client);

        // keep heartbeating but never submit
        for (uint256 i; i < 10; ++i) {
            vm.warp(block.timestamp + 30);
            vm.prank(primary);
            escrow.sendHeartbeat(id);
            _tickAndRelay();
        }
        assertEq(uint8(_status(id)), uint8(TaskStatus.IN_PROGRESS));
        assertEq(system.callbackCount(), 0);

        vm.warp(block.timestamp + 2);
        _tickAndRelay();
        assertEq(uint8(_status(id)), uint8(TaskStatus.REFUNDED));
        assertEq(usdc.balanceOf(client), before + BUDGET);
        assertEq(reactive.activeTaskCount(), 0);
    }

    function test_Reactive_SweepIsBounded() public {
        vm.recordLogs();
        for (uint256 i; i < 20; ++i) {
            _create(backup);
        }
        _relayLogs();
        assertEq(reactive.activeTaskCount(), 20);

        vm.warp(block.timestamp + 46);
        escrow.triggerTick();
        _relayLogs();
        assertEq(system.callbackCount(), reactive.MAX_CALLBACKS_PER_REACT());

        // subsequent wake-ups work through the rest
        for (uint256 i; i < 10; ++i) {
            _tickAndRelay();
        }
        for (uint256 id = 1; id <= 20; ++id) {
            assertEq(uint8(_status(id)), uint8(TaskStatus.REASSIGNED));
        }
    }

    function test_Reactive_PausedStopsCallbacks() public {
        vm.recordLogs();
        _create(backup);
        _relayLogs();
        reactive.setPaused(true);
        assertFalse(reactive.wakeUpSubscribed());
        vm.warp(block.timestamp + 46);
        _tickAndRelay();
        assertEq(system.callbackCount(), 0);
        reactive.setPaused(false);
        _tickAndRelay();
        assertEq(system.callbackCount(), 1);
    }

    function testFuzz_HeartbeatKeepsPrimaryAlive(uint8 gap) public {
        uint256 id = _create(backup);
        uint256 g = bound(gap, 0, HEARTBEAT);
        vm.warp(block.timestamp + g);
        _offline(id);
        assertEq(uint8(_status(id)), uint8(TaskStatus.OPEN));
    }
}

contract NoAdvancePool {
    function openAdvanceOf(uint256) external pure returns (uint256, uint256, bool) { return (0, 0, false); }
}

contract ReentrantERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address private callbackTarget;
    bytes private callbackData;
    bool private callbackEnabled;
    bytes4 public callbackError;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (callbackEnabled) {
            callbackEnabled = false;
            (bool ok, bytes memory result) = callbackTarget.call(callbackData);
            if (!ok && result.length >= 4) {
                bytes4 selector;
                assembly { selector := mload(add(result, 32)) }
                callbackError = selector;
            }
        }
        return true;
    }
    function setCallback(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
        callbackEnabled = true;
    }
}

enum MirrorStatusView { NONE, ACTIVE, REASSIGNED, SUBMITTED, FINAL }
