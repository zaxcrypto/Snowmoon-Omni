// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {TaskStatus, AuditTier, Task, ISnowMoonEscrowEvents} from "./SnowMoonTypes.sol";

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title SnowMoonEscrow
/// @notice USDC escrow for AI security audits on Base Sepolia. Failover, auto-release and auto-refund are
///         driven by Reactive Network callbacks, so no keeper is required.
/// @dev All timers use `block.timestamp`. Every mutating function re-checks the task state machine, so a
///      late ("zombie") agent transaction or a late reactive callback can never double-pay or corrupt state.
contract SnowMoonEscrow is AbstractCallback, ISnowMoonEscrowEvents {
    uint256 public constant STANDARD_TIER_MIN = 5e6;
    uint256 public constant DEEP_TIER_MIN = 15e6;

    IERC20Minimal public immutable usdc;

    uint256 public taskCount;
    mapping(uint256 => Task) internal _tasks;
    /// @notice Review window (seconds) applied when work is submitted.
    mapping(uint256 => uint256) public reviewDurationOf;
    /// @notice True once a task has failed over to its backup agent. Stays true after submission so the
    ///         backup agent, not the crashed primary, is the one that gets paid.
    mapping(uint256 => bool) public reassigned;

    error NotActiveAgent();
    error NotClient();
    error InvalidStatus(TaskStatus status);
    error InvalidParams();
    error UnknownTask();
    error TokenTransferFailed();

    /// @param callbackProxy_ Reactive callback proxy on this chain (the only address allowed to deliver callbacks).
    /// @param reactiveContract_ SnowMoonReactive address on Reactive Lasna (the only authorized callback origin).
    /// @param usdc_ ERC-20 used for escrowed budgets.
    constructor(address callbackProxy_, address reactiveContract_, address usdc_)
        payable
        AbstractCallback(IPayable(payable(callbackProxy_)), reactiveContract_)
    {
        if (callbackProxy_ == address(0) || usdc_ == address(0)) revert InvalidParams();
        usdc = IERC20Minimal(usdc_);
    }

    // ───────────────────────────── Views ─────────────────────────────

    function getTask(uint256 taskId) external view returns (Task memory) {
        return _tasks[taskId];
    }

    /// @notice The agent currently allowed to heartbeat, submit and get paid.
    function getActiveAgent(uint256 taskId) public view returns (address) {
        Task storage t = _tasks[taskId];
        return (t.status == TaskStatus.REASSIGNED || reassigned[taskId]) ? t.backupAgent : t.primaryAgent;
    }

    function tierForBudget(uint256 budget) public pure returns (AuditTier) {
        if (budget >= DEEP_TIER_MIN) return AuditTier.DEEP_REASONING;
        if (budget >= STANDARD_TIER_MIN) return AuditTier.STANDARD_AUDIT;
        return AuditTier.FAST_SCAN;
    }

    // ───────────────────────── Client / agent ─────────────────────────

    function createTask(
        address primaryAgent,
        address backupAgent,
        uint256 budget,
        uint256 heartbeatInterval,
        uint256 executionDuration,
        uint256 reviewDuration,
        string calldata targetCodeOrSpec
    ) external returns (uint256 taskId) {
        if (
            primaryAgent == address(0) || primaryAgent == backupAgent || budget == 0 || heartbeatInterval == 0
                || executionDuration == 0 || reviewDuration == 0
        ) revert InvalidParams();

        taskId = ++taskCount;
        Task storage t = _tasks[taskId];
        t.id = taskId;
        t.client = msg.sender;
        t.primaryAgent = primaryAgent;
        t.backupAgent = backupAgent;
        t.budget = budget;
        t.tier = tierForBudget(budget);
        t.createdAt = block.timestamp;
        t.heartbeatInterval = heartbeatInterval;
        t.lastHeartbeat = block.timestamp;
        t.executionDeadline = block.timestamp + executionDuration;
        t.targetCodeOrSpec = targetCodeOrSpec;
        t.status = TaskStatus.OPEN;
        reviewDurationOf[taskId] = reviewDuration;

        _safeTransferFrom(msg.sender, address(this), budget);

        emit TaskCreated(
            taskId,
            msg.sender,
            primaryAgent,
            backupAgent,
            budget,
            t.tier,
            heartbeatInterval,
            t.executionDeadline,
            reviewDuration,
            block.timestamp
        );
    }

    function sendHeartbeat(uint256 taskId) external {
        Task storage t = _workableTask(taskId);
        if (t.status == TaskStatus.OPEN) t.status = TaskStatus.IN_PROGRESS;
        t.lastHeartbeat = block.timestamp;
        emit AgentHeartbeat(taskId, msg.sender, block.timestamp);
    }

    function submitWork(uint256 taskId, string calldata auditReportURI) external {
        Task storage t = _workableTask(taskId);
        t.auditReportURI = auditReportURI;
        t.reviewDeadline = block.timestamp + reviewDurationOf[taskId];
        t.status = TaskStatus.SUBMITTED;
        emit WorkSubmitted(taskId, msg.sender, t.reviewDeadline, auditReportURI);
    }

    function approveWork(uint256 taskId) external {
        Task storage t = _existingTask(taskId);
        if (msg.sender != t.client) revert NotClient();
        if (t.status != TaskStatus.SUBMITTED) revert InvalidStatus(t.status);
        t.status = TaskStatus.APPROVED;
        _payout(taskId, t, false);
    }

    /// @notice Emits a log so demos/keepers can deterministically wake the reactive contract when
    ///         there is no other on-chain traffic.
    function triggerTick() external {
        emit HeartbeatTick(block.timestamp);
    }

    /// @notice Settles any debt owed to the callback proxy from this contract's native balance.
    function coverDebt() external {
        _coverDebt();
    }

    // ─────────────────────── Reactive callbacks ───────────────────────
    // Callbacks never revert on a stale condition: they emit `CallbackSkipped` and return, so a callback
    // that lost a race with an agent/client transaction is a clean no-op.

    function onAgentOffline(address sender, uint256 taskId) external onlyServiceProvider onlyCallbackSender(sender) {
        Task storage t = _tasks[taskId];
        if (
            t.client == address(0) || (t.status != TaskStatus.OPEN && t.status != TaskStatus.IN_PROGRESS)
                || block.timestamp <= t.lastHeartbeat + t.heartbeatInterval
        ) {
            emit CallbackSkipped(taskId, this.onAgentOffline.selector, t.status);
            return;
        }
        if (t.backupAgent != address(0)) {
            t.status = TaskStatus.REASSIGNED;
            reassigned[taskId] = true;
            t.lastHeartbeat = block.timestamp;
            emit TaskReassigned(taskId, t.backupAgent, block.timestamp);
        } else {
            _refund(taskId, t);
        }
    }

    function onReviewTimeout(address sender, uint256 taskId) external onlyServiceProvider onlyCallbackSender(sender) {
        Task storage t = _tasks[taskId];
        if (t.client == address(0) || t.status != TaskStatus.SUBMITTED || block.timestamp <= t.reviewDeadline) {
            emit CallbackSkipped(taskId, this.onReviewTimeout.selector, t.status);
            return;
        }
        t.status = TaskStatus.AUTO_RELEASED;
        _payout(taskId, t, true);
    }

    function onExecutionExpired(address sender, uint256 taskId)
        external
        onlyServiceProvider
        onlyCallbackSender(sender)
    {
        Task storage t = _tasks[taskId];
        if (
            t.client == address(0)
                || (t.status != TaskStatus.OPEN && t.status != TaskStatus.IN_PROGRESS
                    && t.status != TaskStatus.REASSIGNED) || block.timestamp <= t.executionDeadline
        ) {
            emit CallbackSkipped(taskId, this.onExecutionExpired.selector, t.status);
            return;
        }
        _refund(taskId, t);
    }

    // ──────────────────────────── Internals ────────────────────────────

    function _existingTask(uint256 taskId) internal view returns (Task storage t) {
        t = _tasks[taskId];
        if (t.client == address(0)) revert UnknownTask();
    }

    /// @dev Zombie-agent guard: only the *currently* active agent may act, and only while the task is live.
    function _workableTask(uint256 taskId) internal view returns (Task storage t) {
        t = _existingTask(taskId);
        if (t.status != TaskStatus.OPEN && t.status != TaskStatus.IN_PROGRESS && t.status != TaskStatus.REASSIGNED) {
            revert InvalidStatus(t.status);
        }
        if (msg.sender != getActiveAgent(taskId)) revert NotActiveAgent();
    }

    /// @dev Status must already be final before calling (checks-effects-interactions).
    function _payout(uint256 taskId, Task storage t, bool autoReleased) internal {
        address recipient = getActiveAgent(taskId);
        uint256 amount = t.budget;
        _safeTransfer(recipient, amount);
        emit TaskCompleted(taskId, recipient, amount, autoReleased);
    }

    function _refund(uint256 taskId, Task storage t) internal {
        t.status = TaskStatus.REFUNDED;
        uint256 amount = t.budget;
        _safeTransfer(t.client, amount);
        emit TaskRefunded(taskId, t.client, amount);
    }

    function _safeTransfer(address to, uint256 amount) internal {
        _callToken(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        _callToken(abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
    }

    function _callToken(bytes memory data) private {
        (bool ok, bytes memory ret) = address(usdc).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TokenTransferFailed();
    }
}
