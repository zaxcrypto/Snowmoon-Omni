import { parseAbi } from "viem";

export const usdcAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

export const escrowAbi = parseAbi([
  "struct Task { uint256 id; address client; address primaryAgent; address backupAgent; uint256 budget; uint8 tier; uint256 createdAt; uint256 heartbeatInterval; uint256 lastHeartbeat; uint256 executionDeadline; uint256 reviewDeadline; string targetCodeOrSpec; string auditReportURI; uint8 status; }",
  "function taskCount() view returns (uint256)",
  "function getTask(uint256 taskId) view returns (Task)",
  "function getActiveAgent(uint256 taskId) view returns (address)",
  "function reviewDurationOf(uint256 taskId) view returns (uint256)",
  "function createTask(address primaryAgent, address backupAgent, uint256 budget, uint256 heartbeatInterval, uint256 executionDuration, uint256 reviewDuration, string targetCodeOrSpec) returns (uint256)",
  "function approveWork(uint256 taskId)",
  "function triggerTick()",
  "function reviveAgent(address agent)",
  "function coverDebt()",
  "event TaskCreated(uint256 indexed taskId, address indexed client, address indexed primaryAgent, address backupAgent, uint256 budget, uint8 tier, uint256 heartbeatInterval, uint256 executionDeadline, uint256 reviewDuration, uint256 createdAt)",
  "event AgentHeartbeat(uint256 indexed taskId, address indexed agent, uint256 timestamp)",
  "event TaskReassigned(uint256 indexed taskId, address indexed backupAgent, uint256 timestamp)",
  "event WorkSubmitted(uint256 indexed taskId, address indexed agent, uint256 reviewDeadline, string auditReportURI)",
  "event TaskCompleted(uint256 indexed taskId, address indexed recipient, uint256 amount, bool autoReleased)",
  "event TaskRefunded(uint256 indexed taskId, address indexed client, uint256 amount)",
  "event HeartbeatTick(uint256 timestamp)",
  "error NotActiveAgent()",
  "error NotClient()",
  "error InvalidStatus(uint8 status)",
  "error InvalidParams()",
  "error UnknownTask()",
  "error TokenTransferFailed()",
]);

export const reactiveAbi = parseAbi([
  "event CallbackDispatched(uint256 indexed taskId, uint8 indexed kind, uint256 originChainId, uint256 originTxHash)",
]);

export interface Task {
  id: bigint;
  client: `0x${string}`;
  primaryAgent: `0x${string}`;
  backupAgent: `0x${string}`;
  budget: bigint;
  tier: number;
  createdAt: bigint;
  heartbeatInterval: bigint;
  lastHeartbeat: bigint;
  executionDeadline: bigint;
  reviewDeadline: bigint;
  targetCodeOrSpec: string;
  auditReportURI: string;
  status: number;
}
