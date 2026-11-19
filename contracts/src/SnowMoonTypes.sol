// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

enum TaskStatus {
    OPEN,
    IN_PROGRESS,
    REASSIGNED,
    SUBMITTED,
    APPROVED,
    AUTO_RELEASED,
    REFUNDED
}

enum AuditTier {
    FAST_SCAN, // < 5 USDC
    STANDARD_AUDIT, // 5 to 14.99 USDC
    DEEP_REASONING // >= 15 USDC
}

struct Task {
    uint256 id;
    address client;
    address primaryAgent;
    address backupAgent;
    uint256 budget;
    AuditTier tier;
    uint256 createdAt;
    uint256 heartbeatInterval;
    uint256 lastHeartbeat;
    uint256 executionDeadline;
    uint256 reviewDeadline;
    string targetCodeOrSpec;
    string auditReportURI;
    TaskStatus status;
}

/// @notice Events emitted by SnowMoonEscrow on Base Sepolia and mirrored by SnowMoonReactive on Reactive Lasna.
/// @dev Every timestamp is `block.timestamp` of the origin chain. `block.number` is never used:
///      Base Sepolia produces a block roughly every 200ms, so block counts are meaningless as timers.
interface ISnowMoonEscrowEvents {
    event TaskCreated(
        uint256 indexed taskId,
        address indexed client,
        address indexed primaryAgent,
        address backupAgent,
        uint256 budget,
        AuditTier tier,
        uint256 heartbeatInterval,
        uint256 executionDeadline,
        uint256 reviewDuration,
        uint256 createdAt
    );
    event AgentHeartbeat(uint256 indexed taskId, address indexed agent, uint256 timestamp);
    event TaskReassigned(uint256 indexed taskId, address indexed backupAgent, uint256 timestamp);
    event WorkSubmitted(uint256 indexed taskId, address indexed agent, uint256 reviewDeadline, string auditReportURI);
    event TaskCompleted(uint256 indexed taskId, address indexed recipient, uint256 amount, bool autoReleased);
    event TaskRefunded(uint256 indexed taskId, address indexed client, uint256 amount);
    event HeartbeatTick(uint256 timestamp);
    /// @notice A reactive callback arrived after the task had already moved on; nothing was changed.
    event CallbackSkipped(uint256 indexed taskId, bytes4 indexed callback, TaskStatus status);
    /// @notice The active agent (or client) asks for working capital to hire a specialist. Reactive Network
    ///         picks this up on Lasna and calls back `onEscalationApproved`.
    event EscalationRequested(uint256 indexed taskId, address indexed requester, string reason);
    /// @notice Reactive callback landed: FloatPool advanced `principal` USDC to the active agent.
    event EscalationApproved(uint256 indexed taskId, address indexed agent, uint256 principal);
    /// @notice Reactive callback landed but the pool declined (liquidity, cap, allowlist); the task continues.
    event EscalationDeclined(uint256 indexed taskId, bytes reason);
    /// @notice Settlement waterfall: pool repaid first (`advanceRepaid`), then `agentNet` to the agent.
    event AdvanceSettled(uint256 indexed taskId, uint256 advanceRepaid, uint256 agentNet);
}
