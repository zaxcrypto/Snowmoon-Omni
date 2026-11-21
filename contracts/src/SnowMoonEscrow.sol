// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {TaskStatus, AuditTier, Task, ISnowMoonEscrowEvents} from "./SnowMoonTypes.sol";

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IFloatPool {
    function issueAdvance(uint256 taskId, address agent, uint256 budget) external returns (uint256 principal);
    function repayAdvance(uint256 taskId) external returns (uint256 owed);
    function writeOff(uint256 taskId) external;
    function openAdvanceOf(uint256 taskId) external view returns (uint256 principal, uint256 fee, bool open);
}

/// @title SnowMoonEscrow
/// @notice USDC escrow for AI security audits on Base. Failover, auto-release and auto-refund are
///         driven by Reactive Network callbacks, so no keeper is required.
/// @dev All timers use `block.timestamp`. Every mutating function re-checks the task state machine, so a
///      late ("zombie") agent transaction or a late reactive callback can never double-pay or corrupt state.
contract SnowMoonEscrow is AbstractCallback, ISnowMoonEscrowEvents {
    IERC20Minimal public immutable usdc;
    uint256 public immutable standardTierMin;
    uint256 public immutable deepTierMin;
    uint256 public immutable maxTaskBudget;

    uint256 public taskCount;
    uint256 private _lockStatus = 1;
    mapping(uint256 => Task) internal _tasks;
    /// @notice Review window (seconds) applied when work is submitted.
    mapping(uint256 => uint256) public reviewDurationOf;
    /// @notice True once a task has failed over to its backup agent. Stays true after submission so the
    ///         backup agent, not the crashed primary, is the one that gets paid.
    mapping(uint256 => bool) public reassigned;
    /// @notice One escalation (and therefore at most one advance) per task.
    mapping(uint256 => bool) public escalated;
    mapping(address => bool) public quarantined;

    address public admin;
    IFloatPool public floatPool;

    modifier nonReentrant() {
        if (_lockStatus == 2) revert Reentrancy();
        _lockStatus = 2;
        _;
        _lockStatus = 1;
    }

    error NotActiveAgent();
    error NotAdmin();
    error AlreadyWired();
    error AlreadyEscalated();
    error NotClient();
    error InvalidStatus(TaskStatus status);
    error InvalidParams();
    error UnknownTask();
    error TokenTransferFailed();
    error TaskTooLarge();
    error AgentIsQuarantined(address agent);
    error Reentrancy();

    /// @param callbackProxy_ Reactive callback proxy on this chain (the only address allowed to deliver callbacks).
    /// @param reactiveContract_ SnowMoonReactive address on Reactive Network (the only authorized callback origin).
    /// @param usdc_ ERC-20 used for escrowed budgets.
    constructor(
        address callbackProxy_,
        address reactiveContract_,
        address usdc_,
        uint256 standardTierMin_,
        uint256 deepTierMin_,
        uint256 maxTaskBudget_
    )
        payable
        AbstractCallback(IPayable(payable(callbackProxy_)), reactiveContract_)
    {
        if (
            callbackProxy_ == address(0) || reactiveContract_ == address(0) || usdc_ == address(0)
                || standardTierMin_ == 0 || deepTierMin_ <= standardTierMin_ || maxTaskBudget_ == 0
        ) revert InvalidParams();
        usdc = IERC20Minimal(usdc_);
        standardTierMin = standardTierMin_;
        deepTierMin = deepTierMin_;
        maxTaskBudget = maxTaskBudget_;
        admin = msg.sender;
    }

    /// @notice Set-once wiring to the working-capital pool. Rebinding mid-flight could redirect repayments.
    function wireFloatPool(address pool) external {
        if (msg.sender != admin) revert NotAdmin();
        if (address(floatPool) != address(0)) revert AlreadyWired();
        if (pool == address(0)) revert InvalidParams();
        floatPool = IFloatPool(pool);
    }

    /// @notice One-time, before the first task: start ids at `firstId` so a redeploy never reuses old task ids.
    function setFirstTaskId(uint256 firstId) external {
        if (msg.sender != admin) revert NotAdmin();
        if (taskCount != 0 || firstId < 2) revert InvalidParams();
        taskCount = firstId - 1;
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

    function tierForBudget(uint256 budget) public view returns (AuditTier) {
        if (budget >= deepTierMin) return AuditTier.DEEP_REASONING;
        if (budget >= standardTierMin) return AuditTier.STANDARD_AUDIT;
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
        if (budget > maxTaskBudget) revert TaskTooLarge();
        if (quarantined[primaryAgent]) revert AgentIsQuarantined(primaryAgent);
        if (backupAgent != address(0) && quarantined[backupAgent]) revert AgentIsQuarantined(backupAgent);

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

    function approveWork(uint256 taskId) external nonReentrant {
        Task storage t = _existingTask(taskId);
        if (msg.sender != t.client) revert NotClient();
        if (t.status != TaskStatus.SUBMITTED) revert InvalidStatus(t.status);
        t.status = TaskStatus.APPROVED;
        _payout(taskId, t, false);
    }

    /// @notice Ask Reactive Network to approve working capital for a specialist hire. Active agent or client only,
    ///         once per task, while the task is still being worked.
    function requestEscalation(uint256 taskId, string calldata reason) external {
        Task storage t = _existingTask(taskId);
        if (t.status != TaskStatus.OPEN && t.status != TaskStatus.IN_PROGRESS && t.status != TaskStatus.REASSIGNED) {
            revert InvalidStatus(t.status);
        }
        if (msg.sender != getActiveAgent(taskId) && msg.sender != t.client) revert NotActiveAgent();
        if (escalated[taskId]) revert AlreadyEscalated();
        escalated[taskId] = true;
        emit EscalationRequested(taskId, msg.sender, block.timestamp, reason);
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

    function onAgentQuarantined(address sender, address agent, uint256 strikes)
        external
        onlyServiceProvider
        onlyCallbackSender(sender)
    {
        if (agent == address(0) || quarantined[agent]) return;
        quarantined[agent] = true;
        emit AgentQuarantined(agent, strikes);
    }

    function reviveAgent(address agent) external {
        if (msg.sender != admin) revert NotAdmin();
        if (agent == address(0)) revert InvalidParams();
        quarantined[agent] = false;
        emit AgentRevived(agent);
    }

    // ─────────────────────── Reactive callbacks ───────────────────────
    // Callbacks never revert on a stale condition: they emit `CallbackSkipped` and return, so a callback
    // that lost a race with an agent/client transaction is a clean no-op.

    function onAgentOffline(address sender, uint256 taskId) external onlyServiceProvider onlyCallbackSender(sender) nonReentrant {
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

    function onReviewTimeout(address sender, uint256 taskId) external onlyServiceProvider onlyCallbackSender(sender) nonReentrant {
        Task storage t = _tasks[taskId];
        if (t.client == address(0) || t.status != TaskStatus.SUBMITTED || block.timestamp <= t.reviewDeadline) {
            emit CallbackSkipped(taskId, this.onReviewTimeout.selector, t.status);
            return;
        }
        t.status = TaskStatus.AUTO_RELEASED;
        _payout(taskId, t, true);
    }

    /// @notice Reactive approved an escalation: draw a FloatPool advance to the agent active right now.
    /// @dev Never reverts on a stale or declined advance, so a lost race is a clean no-op.
    function onEscalationApproved(address sender, uint256 taskId)
        external
        onlyServiceProvider
        onlyCallbackSender(sender)
        nonReentrant
    {
        Task storage t = _tasks[taskId];
        if (
            t.client == address(0) || !escalated[taskId] || address(floatPool) == address(0)
                || (t.status != TaskStatus.OPEN && t.status != TaskStatus.IN_PROGRESS && t.status != TaskStatus.REASSIGNED)
        ) {
            emit CallbackSkipped(taskId, this.onEscalationApproved.selector, t.status);
            return;
        }
        (,, bool open) = floatPool.openAdvanceOf(taskId);
        if (open) {
            emit CallbackSkipped(taskId, this.onEscalationApproved.selector, t.status);
            return;
        }
        address agent = getActiveAgent(taskId);
        try floatPool.issueAdvance(taskId, agent, t.budget) returns (uint256 principal) {
            emit EscalationApproved(taskId, agent, principal);
        } catch (bytes memory reason) {
            emit EscalationDeclined(taskId, reason);
        }
    }

    function onExecutionExpired(address sender, uint256 taskId)
        external
        onlyServiceProvider
        onlyCallbackSender(sender)
        nonReentrant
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
    /// @dev The waterfall: an open advance is repaid to the pool FIRST, then the agent receives the remainder,
    ///      all in this one call. The ordering is control flow, not convention.
    function _payout(uint256 taskId, Task storage t, bool autoReleased) internal {
        address recipient = getActiveAgent(taskId);
        uint256 amount = t.budget;
        uint256 repaid;
        if (address(floatPool) != address(0)) {
            (uint256 principal, uint256 fee, bool open) = floatPool.openAdvanceOf(taskId);
            if (open) {
                repaid = principal + fee;
                _callToken(abi.encodeCall(IERC20Minimal.approve, (address(floatPool), repaid)));
                floatPool.repayAdvance(taskId);
            }
        }
        uint256 net = amount - repaid;
        if (repaid != 0) emit AdvanceSettled(taskId, repaid, net);
        if (net != 0) _safeTransfer(recipient, net);
        emit TaskCompleted(taskId, recipient, net, autoReleased);
    }

    function _refund(uint256 taskId, Task storage t) internal {
        if (address(floatPool) != address(0)) {
            (,, bool open) = floatPool.openAdvanceOf(taskId);
            if (open) floatPool.writeOff(taskId);
        }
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
