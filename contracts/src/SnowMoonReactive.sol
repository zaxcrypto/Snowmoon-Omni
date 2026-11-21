// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";
import {ISnowMoonEscrowEvents, TaskStatus} from "./SnowMoonTypes.sol";

interface ISnowMoonPoolEvents {
    event CircuitBreakerReset();
}

/// @title SnowMoonReactive
/// @notice Lives on Reactive Lasna. Mirrors SnowMoonEscrow task timers from Base Sepolia events and requests
///         callbacks (`onAgentOffline`, `onReviewTimeout`, `onExecutionExpired`) when a timer is breached.
/// @dev A crashed agent emits nothing, so `react()` must be woken by something else ("dead-air" wake-up).
///      Three wake-up sources are supported, all of which only trigger a sweep of the active task list:
///        1. `HeartbeatTick` from `SnowMoonEscrow.triggerTick()` (deterministic, demo friendly),
///        2. DEX `Sync` / `Swap` logs from a configurable high-traffic `wakeUpContract` on the origin chain,
///        3. Reactive Network's own `Cron` events (optional).
///      Sources 2 and 3 are only subscribed while at least one task is active, so an idle contract costs nothing.
///      Timers are compared against `block.timestamp` only, never `block.number`.
contract SnowMoonReactive is AbstractReactive {
    enum MirrorStatus {
        NONE,
        ACTIVE, // OPEN or IN_PROGRESS on the escrow
        REASSIGNED,
        SUBMITTED,
        FINAL
    }

    enum CallbackKind {
        AGENT_OFFLINE,
        REVIEW_TIMEOUT,
        EXECUTION_EXPIRED,
        ESCALATION,
        QUARANTINE,
        CIRCUIT_BREAKER
    }

    struct MirroredTask {
        MirrorStatus status;
        uint64 lastHeartbeat;
        uint64 heartbeatInterval;
        uint64 executionDeadline;
        uint64 reviewDeadline;
        uint64 pendingCallbackUntil;
        bool escalationDispatched;
    }

    uint64 public constant CALLBACK_GAS_LIMIT = 1_000_000;
    /// @notice Seconds to wait for a requested callback to confirm before requesting it again.
    uint64 public constant CALLBACK_COOLDOWN = 20;
    /// @notice Back-off after the escrow skips a timer callback, so a stale mirror cannot spam callbacks.
    uint64 public constant SKIP_BACKOFF = 120;
    uint64 public constant CB_WINDOW = 600;
    uint256 public constant CB_THRESHOLD = 3;
    uint256 public constant QUARANTINE_STRIKES = 2;
    /// @notice Upper bounds per `react()` so a sweep always fits the 900k reactive gas cap.
    uint256 public constant MAX_SCAN_PER_REACT = 12;
    uint256 public constant MAX_CALLBACKS_PER_REACT = 3;

    bytes4 internal constant ESCALATION_SELECTOR = bytes4(keccak256("onEscalationApproved(address,uint256)"));
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant SYNC_TOPIC_0 = uint256(keccak256("Sync(uint112,uint112)"));
    uint256 internal constant SWAP_V2_TOPIC_0 =
        uint256(keccak256("Swap(address,uint256,uint256,uint256,uint256,address)"));
    uint256 internal constant SWAP_V3_TOPIC_0 =
        uint256(keccak256("Swap(address,address,int256,int256,uint160,uint128,int24)"));

    uint256 public immutable ORIGIN_CHAIN_ID;
    /// @notice High-traffic origin-chain contract (e.g. a Uniswap pool) whose Sync/Swap logs wake `react()`.
    address public immutable wakeUpContract;
    /// @notice Reactive `Cron` topic used as an additional wake-up source (0 disables it).
    uint256 public immutable cronTopic;

    address public owner;
    address public escrow;
    address public floatPool;
    bool public paused;
    bool public wakeUpSubscribed;
    bool public breakerDispatched;

    mapping(uint256 => MirroredTask) public tasks;
    mapping(uint256 => address) public primaryAgent;
    mapping(uint256 => bool) public strikeRecorded;
    mapping(address => uint256) public agentStrikes;
    mapping(address => bool) public quarantineDispatched;
    uint64[4] public escalationTimestamps;
    uint8 public escalationTimestampCount;
    uint8 public escalationTimestampCursor;
    uint256[] public activeTaskIds;
    mapping(uint256 => uint256) internal _activeIndexPlusOne;
    uint256 public sweepCursor;

    /// @notice Reactive Tx proof: an origin event was ingested and the task state persisted here.
    event TaskMirrored(uint256 indexed taskId, MirrorStatus status, uint256 originChainId, uint256 originTxHash);
    /// @notice Reactive Tx proof: a timer breach was detected and a callback requested.
    event CallbackDispatched(
        uint256 indexed taskId, CallbackKind indexed kind, uint256 originChainId, uint256 originTxHash
    );
    event EscrowSet(address escrow);
    event Wired(address escrow, address floatPool);
    event StrikeRecorded(address indexed agent, uint256 strikes, uint256 indexed taskId);
    event AgentQuarantined(address indexed agent, uint256 strikes);
    event CircuitBreakerDispatched(uint256 escalationsInWindow);
    event EscalationSuppressed(uint256 indexed taskId);
    event WakeUpSubscription(bool subscribed);

    error NotOwner();
    error ContractsAlreadyWired();
    error ZeroAddress();
    error WithdrawFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param originChainId_ Chain the escrow lives on.
    /// @param wakeUpContract_ High-traffic origin contract for dead-air wake-ups (address(0) disables).
    /// @param cronTopic_ Reactive Cron topic for scheduled wake-ups (0 disables).
    constructor(uint256 originChainId_, address wakeUpContract_, uint256 cronTopic_) payable {
        owner = msg.sender;
        ORIGIN_CHAIN_ID = originChainId_;
        wakeUpContract = wakeUpContract_;
        cronTopic = cronTopic_;
    }

    // ───────────────────────────── Admin ─────────────────────────────

    /// @notice One-time wiring to the origin escrow and FloatPool.
    function wire(address escrow_, address floatPool_) external onlyOwner {
        if (escrow != address(0) || floatPool != address(0)) revert ContractsAlreadyWired();
        if (escrow_ == address(0) || floatPool_ == address(0)) revert ZeroAddress();
        escrow = escrow_;
        floatPool = floatPool_;
        _escrowSubscription(ISnowMoonEscrowEvents.TaskCreated.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.AgentHeartbeat.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.TaskReassigned.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.WorkSubmitted.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.TaskCompleted.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.TaskRefunded.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.HeartbeatTick.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.EscalationRequested.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.AgentRevived.selector);
        _escrowSubscription(ISnowMoonEscrowEvents.CallbackSkipped.selector);
        SYSTEM.subscribe(
            ORIGIN_CHAIN_ID,
            floatPool,
            uint256(ISnowMoonPoolEvents.CircuitBreakerReset.selector),
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
        emit EscrowSet(escrow_);
        emit Wired(escrow_, floatPool_);
    }

    /// @notice Escape hatch: stop watching a task whose escrow events were missed (e.g. while in debt).
    function forgetTask(uint256 taskId) external onlyOwner {
        MirroredTask storage t = tasks[taskId];
        if (t.status == MirrorStatus.NONE || t.status == MirrorStatus.FINAL) return;
        t.status = MirrorStatus.FINAL;
        _removeActive(taskId);
        _syncWakeUp();
        emit TaskMirrored(taskId, MirrorStatus.FINAL, 0, 0);
    }

    /// @notice Pausing drops the paid wake-up subscriptions and stops callback requests; mirroring continues.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        _syncWakeUp();
    }

    /// @notice Settles any debt owed to the system contract from this contract's native balance.
    function coverDebt() external {
        _coverDebt();
    }

    function withdraw(uint256 amount) external onlyOwner {
        (bool ok,) = payable(owner).call{value: amount}("");
        if (!ok) revert WithdrawFailed();
    }

    function activeTaskCount() external view returns (uint256) {
        return activeTaskIds.length;
    }

    // ───────────────────────────── React ─────────────────────────────

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId == ORIGIN_CHAIN_ID && log_.contractAddress == escrow && escrow != address(0)) {
            _mirror(log_);
        } else if (log_.chainId == ORIGIN_CHAIN_ID && log_.contractAddress == floatPool && floatPool != address(0)) {
            _mirrorPool(log_);
        }
        if (!paused) _sweep(log_);
        _syncWakeUp();
    }

    function _mirror(LogRecord calldata log_) internal {
        bytes32 topic0 = bytes32(log_.topic0);
        if (topic0 == ISnowMoonEscrowEvents.HeartbeatTick.selector) return;
        if (topic0 == ISnowMoonEscrowEvents.AgentRevived.selector) {
            address revived = address(uint160(log_.topic1));
            agentStrikes[revived] = 0;
            quarantineDispatched[revived] = false;
            return;
        }

        uint256 taskId = log_.topic1;
        MirroredTask storage t = tasks[taskId];

        if (topic0 == ISnowMoonEscrowEvents.TaskCreated.selector) {
            if (t.status != MirrorStatus.NONE) return;
            (,,, uint256 heartbeatInterval, uint256 executionDeadline,, uint256 createdAt) =
                abi.decode(log_.data, (address, uint256, uint8, uint256, uint256, uint256, uint256));
            t.status = MirrorStatus.ACTIVE;
            primaryAgent[taskId] = address(uint160(log_.topic3));
            t.lastHeartbeat = uint64(createdAt);
            t.heartbeatInterval = uint64(heartbeatInterval);
            t.executionDeadline = uint64(executionDeadline);
            activeTaskIds.push(taskId);
            _activeIndexPlusOne[taskId] = activeTaskIds.length;
        } else if (t.status == MirrorStatus.NONE || t.status == MirrorStatus.FINAL) {
            return;
        } else if (topic0 == ISnowMoonEscrowEvents.AgentHeartbeat.selector) {
            uint64 ts = uint64(abi.decode(log_.data, (uint256)));
            if (ts > t.lastHeartbeat) t.lastHeartbeat = ts;
            t.pendingCallbackUntil = 0;
        } else if (topic0 == ISnowMoonEscrowEvents.TaskReassigned.selector) {
            if (t.status == MirrorStatus.ACTIVE) t.status = MirrorStatus.REASSIGNED;
            t.lastHeartbeat = uint64(abi.decode(log_.data, (uint256)));
            t.pendingCallbackUntil = 0;
            if (!strikeRecorded[taskId]) {
                strikeRecorded[taskId] = true;
                address agent = primaryAgent[taskId];
                if (agent != address(0)) {
                    uint256 strikes = ++agentStrikes[agent];
                    emit StrikeRecorded(agent, strikes, taskId);
                    if (strikes >= QUARANTINE_STRIKES && !quarantineDispatched[agent]) {
                        quarantineDispatched[agent] = true;
                        emit AgentQuarantined(agent, strikes);
                        _requestCallback(
                            escrow,
                            CallbackKind.QUARANTINE,
                            taskId,
                            log_.chainId,
                            log_.txHash,
                            _quarantinePayload(agent, strikes)
                        );
                    }
                }
            }
        } else if (topic0 == ISnowMoonEscrowEvents.WorkSubmitted.selector) {
            // First word of the data is `reviewDeadline`; the trailing string is not needed here.
            t.status = MirrorStatus.SUBMITTED;
            t.reviewDeadline = uint64(uint256(bytes32(log_.data[0:32])));
            t.pendingCallbackUntil = 0;
        } else if (topic0 == ISnowMoonEscrowEvents.EscalationRequested.selector) {
            // Escalation is event-driven, not a timer: approve it immediately with a callback to the escrow.
            if (t.status != MirrorStatus.ACTIVE && t.status != MirrorStatus.REASSIGNED) return;
            if (paused || t.escalationDispatched) return;
            t.escalationDispatched = true;
            (uint256 originTimestamp,) = abi.decode(log_.data, (uint256, string));
            _recordEscalation(uint64(originTimestamp));
            uint256 count = _countEscalations(uint64(originTimestamp));
            if (breakerDispatched) {
                emit EscalationSuppressed(taskId);
                return;
            }
            if (count > CB_THRESHOLD) {
                breakerDispatched = true;
                emit CircuitBreakerDispatched(count);
                _requestCallback(
                    floatPool,
                    CallbackKind.CIRCUIT_BREAKER,
                    taskId,
                    log_.chainId,
                    log_.txHash,
                    _breakerPayload(count)
                );
                emit EscalationSuppressed(taskId);
                return;
            }
            _requestCallback(
                escrow,
                CallbackKind.ESCALATION,
                taskId,
                log_.chainId,
                log_.txHash,
                _payload(CallbackKind.ESCALATION, taskId)
            );
            return;
        } else if (
            topic0 == ISnowMoonEscrowEvents.TaskCompleted.selector
                || topic0 == ISnowMoonEscrowEvents.TaskRefunded.selector
        ) {
            t.status = MirrorStatus.FINAL;
            _removeActive(taskId);
        } else if (topic0 == ISnowMoonEscrowEvents.CallbackSkipped.selector) {
            // The escrow refused a callback: its state is the source of truth, so heal the mirror from it.
            TaskStatus escrowStatus = TaskStatus(uint8(uint256(bytes32(log_.data[0:32]))));
            if (escrowStatus >= TaskStatus.APPROVED) {
                t.status = MirrorStatus.FINAL;
                _removeActive(taskId);
            } else if (bytes4(bytes32(log_.topic2)) == ESCALATION_SELECTOR) {
                return;
            } else {
                if (escrowStatus == TaskStatus.SUBMITTED && t.status != MirrorStatus.SUBMITTED) {
                    // WorkSubmitted was missed; the escrow re-checks the real review deadline on every timeout.
                    t.status = MirrorStatus.SUBMITTED;
                    t.reviewDeadline = 0;
                }
                t.pendingCallbackUntil = uint64(block.timestamp) + SKIP_BACKOFF;
            }
        } else {
            return;
        }
        emit TaskMirrored(taskId, t.status, log_.chainId, log_.txHash);
    }

    function _mirrorPool(LogRecord calldata log_) internal {
        if (bytes32(log_.topic0) != ISnowMoonPoolEvents.CircuitBreakerReset.selector) return;
        breakerDispatched = false;
        delete escalationTimestamps;
        escalationTimestampCount = 0;
        escalationTimestampCursor = 0;
    }

    function _recordEscalation(uint64 timestamp) internal {
        escalationTimestamps[escalationTimestampCursor] = timestamp;
        escalationTimestampCursor = uint8((uint256(escalationTimestampCursor) + 1) % 4);
        if (escalationTimestampCount < 4) escalationTimestampCount++;
    }

    function _countEscalations(uint64 originTimestamp) internal view returns (uint256 count) {
        uint64 cutoff = originTimestamp > CB_WINDOW ? originTimestamp - CB_WINDOW : 0;
        for (uint256 i; i < 4; ++i) {
            uint64 timestamp = escalationTimestamps[i];
            if (timestamp != 0 && timestamp > cutoff) count++;
        }
    }

    function _requestCallback(
        address recipient,
        CallbackKind kind,
        uint256 taskId,
        uint256 originChainId,
        uint256 originTxHash,
        bytes memory payload
    ) internal {
        emit CallbackDispatched(taskId, kind, originChainId, originTxHash);
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: ORIGIN_CHAIN_ID,
                recipient: recipient,
                gasLimit: CALLBACK_GAS_LIMIT,
                payload: payload
            })
        );
    }

    function _quarantinePayload(address agent, uint256 strikes) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("onAgentQuarantined(address,address,uint256)", address(0), agent, strikes);
    }

    function _breakerPayload(uint256 count) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("triggerCircuitBreaker(address,uint256)", address(0), count);
    }

    /// @dev Bounded round-robin scan of active tasks; requests a callback for every breached timer.
    function _sweep(LogRecord calldata log_) internal {
        uint256 len = activeTaskIds.length;
        if (len == 0) return;
        uint256 scans = len < MAX_SCAN_PER_REACT ? len : MAX_SCAN_PER_REACT;
        uint256 cursor = sweepCursor;
        uint256 sent;
        uint64 nowTs = uint64(block.timestamp);

        for (uint256 i; i < scans && sent < MAX_CALLBACKS_PER_REACT; ++i) {
            if (cursor >= len) cursor = 0;
            uint256 taskId = activeTaskIds[cursor++];
            MirroredTask storage t = tasks[taskId];
            if (nowTs < t.pendingCallbackUntil) continue;

            (bool due, CallbackKind kind) = _breach(t, nowTs);
            if (!due) continue;

            t.pendingCallbackUntil = nowTs + CALLBACK_COOLDOWN;
            ++sent;
            _requestCallback(escrow, kind, taskId, log_.chainId, log_.txHash, _payload(kind, taskId));
        }
        sweepCursor = cursor;
    }

    function _breach(MirroredTask storage t, uint64 nowTs) internal view returns (bool, CallbackKind) {
        if (t.status == MirrorStatus.SUBMITTED) {
            return (nowTs > t.reviewDeadline, CallbackKind.REVIEW_TIMEOUT);
        }
        if (t.status == MirrorStatus.ACTIVE || t.status == MirrorStatus.REASSIGNED) {
            if (nowTs > t.executionDeadline) return (true, CallbackKind.EXECUTION_EXPIRED);
            if (t.status == MirrorStatus.ACTIVE && nowTs > t.lastHeartbeat + t.heartbeatInterval) {
                return (true, CallbackKind.AGENT_OFFLINE);
            }
        }
        return (false, CallbackKind.AGENT_OFFLINE);
    }

    /// @dev The first argument is a placeholder: Reactive Network overwrites it with this contract's address.
    function _payload(CallbackKind kind, uint256 taskId) internal pure returns (bytes memory) {
        if (kind == CallbackKind.AGENT_OFFLINE) {
            return abi.encodeWithSignature("onAgentOffline(address,uint256)", address(0), taskId);
        }
        if (kind == CallbackKind.REVIEW_TIMEOUT) {
            return abi.encodeWithSignature("onReviewTimeout(address,uint256)", address(0), taskId);
        }
        if (kind == CallbackKind.ESCALATION) {
            return abi.encodeWithSignature("onEscalationApproved(address,uint256)", address(0), taskId);
        }
        if (kind == CallbackKind.QUARANTINE) return bytes("");
        if (kind == CallbackKind.CIRCUIT_BREAKER) return bytes("");
        return abi.encodeWithSignature("onExecutionExpired(address,uint256)", address(0), taskId);
    }

    function _removeActive(uint256 taskId) internal {
        uint256 idxPlusOne = _activeIndexPlusOne[taskId];
        if (idxPlusOne == 0) return;
        uint256 lastId = activeTaskIds[activeTaskIds.length - 1];
        activeTaskIds[idxPlusOne - 1] = lastId;
        _activeIndexPlusOne[lastId] = idxPlusOne;
        activeTaskIds.pop();
        delete _activeIndexPlusOne[taskId];
    }

    // ─────────────────────────── Subscriptions ───────────────────────────

    function _escrowSubscription(bytes32 topic0) internal {
        SYSTEM.subscribe(ORIGIN_CHAIN_ID, escrow, uint256(topic0), REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    /// @dev Dead-air wake-up streams are only paid for while there is something to watch.
    function _syncWakeUp() internal {
        bool want = !paused && activeTaskIds.length > 0;
        if (want == wakeUpSubscribed) return;
        wakeUpSubscribed = want;
        if (wakeUpContract != address(0)) {
            _wake(want, ORIGIN_CHAIN_ID, wakeUpContract, SYNC_TOPIC_0);
            _wake(want, ORIGIN_CHAIN_ID, wakeUpContract, SWAP_V2_TOPIC_0);
            _wake(want, ORIGIN_CHAIN_ID, wakeUpContract, SWAP_V3_TOPIC_0);
        }
        if (cronTopic != 0) _wake(want, block.chainid, LEGACY_SYSTEM_ADDR, cronTopic);
        emit WakeUpSubscription(want);
    }

    function _wake(bool on, uint256 chainId, address target, uint256 topic0) internal {
        if (on) {
            SYSTEM.subscribe(chainId, target, topic0, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        } else {
            SYSTEM.unsubscribe(chainId, target, topic0, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
    }
}
