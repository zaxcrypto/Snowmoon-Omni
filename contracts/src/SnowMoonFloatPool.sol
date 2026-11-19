// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";

interface IERC20Pool {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title SnowMoonFloatPool
/// @notice Receivables-secured working capital for SnowMoon agents, ported from Snapfall's FloatPool.
///         LPs deposit USDC for shares. When Reactive Network approves a task escalation, the escrow draws an
///         advance against that task's escrowed budget and the pool pays it to the active agent. On settlement the
///         escrow repays principal + fee FIRST, in the same transaction that pays the agent its net.
/// @dev advanceRate(agent) = clamp(50% + 5%·accepted − 15%·writtenOff, 30%, 85%), a pure function of on-chain history.
///      Solvency: the most a task can owe is 85% × 1.02 = 86.7% of its escrowed budget, so the waterfall never runs short.
contract SnowMoonFloatPool is AbstractCallback {
    enum AdvanceStatus {
        None,
        Issued,
        Repaid,
        WrittenOff
    }

    struct Advance {
        address agent;
        uint256 principal;
        uint256 fee;
        uint64 openedAt;
        AdvanceStatus status;
    }

    uint16 public constant BASE_BPS = 5000;
    uint16 public constant GROWTH_BPS = 500;
    uint16 public constant PENALTY_BPS = 1500;
    uint16 public constant FLOOR_BPS = 3000;
    uint16 public constant CAP_BPS = 8500;
    uint16 public constant FEE_BPS = 200;
    uint16 public constant RESERVE_CUT_BPS = 2000;
    uint16 public constant AGENT_EXPOSURE_CAP_BPS = 2500;
    uint16 public constant UTILIZATION_CAP_BPS = 8000;

    IERC20Pool public immutable usdc;
    address public admin;
    address public escrow;
    uint256 public maxAdvance;
    uint256 public maxTotalExposure;
    bool public depositAllowlistEnabled = true;
    mapping(address => bool) public allowedDepositor;
    bool public paused;
    bool public circuitBreakerTripped;

    mapping(address => bool) public allowedAgent;
    mapping(uint256 => Advance) public advances;
    mapping(address => uint32) public acceptedTasks;
    mapping(address => uint32) public writtenOffTasks;
    mapping(address => uint256) public agentOutstanding;
    mapping(address => uint256) public sharesOf;
    uint256 public totalShares;
    /// @notice LP-owned capital: idle cash + outstanding principal. Excludes the reserve.
    uint256 public totalAssets;
    uint256 public totalOutstanding;
    uint256 public reserve;
    uint256 public totalWrittenOff;
    uint256 private _lockStatus = 1;

    event Deposited(address indexed lp, uint256 assets, uint256 shares);
    event Withdrawn(address indexed lp, uint256 assets, uint256 shares);
    event AdvanceIssued(uint256 indexed taskId, address indexed agent, uint256 principal, uint256 fee, uint16 rateBps);
    event AdvanceRepaid(uint256 indexed taskId, uint256 principal, uint256 fee, uint256 toReserve);
    event AdvanceWrittenOff(uint256 indexed taskId, uint256 reserveUsed, uint256 socialized);
    event RateChanged(address indexed agent, uint16 newRateBps);
    event AgentAllowed(address indexed agent, bool allowed);
    event MaxAdvanceSet(uint256 maxAdvance);
    event CapsSet(uint256 maxTotalExposure, uint256 maxAdvance);
    event DepositorAllowed(address indexed depositor, bool allowed);
    event DepositAllowlistEnabled(bool enabled);
    event AdvancePauseChanged(bool paused);
    event CircuitBreakerTripped(uint256 escalationsInWindow);
    event CircuitBreakerReset();
    event EscrowWired(address indexed escrow);

    error NotAdmin();
    error NotEscrow();
    error AlreadyWired();
    error ZeroAddress();
    error ZeroAmount();
    error AgentNotAllowed();
    error DuplicateAdvance();
    error NoOpenAdvance();
    error AdvanceTooLarge();
    error CapExceeded();
    error InsufficientLiquidity();
    error PoolWipedOut();
    error TokenTransferFailed();
    error ExposureCapExceeded();
    error CapNotSet();
    error InvalidCaps();
    error DepositorNotAllowed();
    error AdvancesPaused();
    error Reentrancy();

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier onlyEscrow() {
        if (escrow == address(0) || msg.sender != escrow) revert NotEscrow();
        _;
    }

    modifier nonReentrant() {
        if (_lockStatus == 2) revert Reentrancy();
        _lockStatus = 2;
        _;
        _lockStatus = 1;
    }

    /// @dev No delayed cap-raise queue: the burner-key hackathon explicitly favors immediate admin controls.
    constructor(
        address usdc_,
        uint256 maxAdvance_,
        uint256 maxTotalExposure_,
        address callbackProxy_,
        address reactive_
    ) payable AbstractCallback(IPayable(payable(callbackProxy_)), reactive_) {
        if (usdc_ == address(0) || callbackProxy_ == address(0) || reactive_ == address(0)) revert ZeroAddress();
        if (maxAdvance_ > maxTotalExposure_) revert InvalidCaps();
        usdc = IERC20Pool(usdc_);
        admin = msg.sender;
        maxAdvance = maxAdvance_;
        maxTotalExposure = maxTotalExposure_;
        allowedDepositor[msg.sender] = true;
    }

    // ───────────────────────────── Admin ─────────────────────────────

    /// @notice Set-once: rebinding would let an admin redirect repayments mid-flight.
    function wireEscrow(address escrow_) external onlyAdmin {
        if (escrow != address(0)) revert AlreadyWired();
        if (escrow_ == address(0)) revert ZeroAddress();
        escrow = escrow_;
        emit EscrowWired(escrow_);
    }

    /// @notice Only allowlisted worker wallets may receive advances. Without it a client could name itself as the
    ///         agent, draw an advance and then let the task refund, leaving LPs with the loss.
    function setAgentAllowed(address agent, bool allowed) external onlyAdmin {
        if (agent == address(0)) revert ZeroAddress();
        allowedAgent[agent] = allowed;
        emit AgentAllowed(agent, allowed);
    }

    function setCaps(uint256 maxTotalExposure_, uint256 maxAdvance_) external onlyAdmin {
        if (maxAdvance_ > maxTotalExposure_) revert InvalidCaps();
        maxTotalExposure = maxTotalExposure_;
        maxAdvance = maxAdvance_;
        emit MaxAdvanceSet(maxAdvance_);
        emit CapsSet(maxTotalExposure_, maxAdvance_);
    }

    function setDepositorAllowed(address depositor, bool allowed) external onlyAdmin {
        if (depositor == address(0)) revert ZeroAddress();
        allowedDepositor[depositor] = allowed;
        emit DepositorAllowed(depositor, allowed);
    }

    function setDepositAllowlistEnabled(bool enabled) external onlyAdmin {
        depositAllowlistEnabled = enabled;
        emit DepositAllowlistEnabled(enabled);
    }

    function pauseAdvances() external onlyAdmin {
        paused = true;
        emit AdvancePauseChanged(true);
    }

    function unpauseAdvances() external onlyAdmin {
        paused = false;
        emit AdvancePauseChanged(false);
    }

    function triggerCircuitBreaker(address sender, uint256 escalationsInWindow)
        external
        onlyServiceProvider
        onlyCallbackSender(sender)
    {
        if (circuitBreakerTripped) return;
        circuitBreakerTripped = true;
        emit CircuitBreakerTripped(escalationsInWindow);
    }

    function resetCircuitBreaker() external onlyAdmin {
        circuitBreakerTripped = false;
        emit CircuitBreakerReset();
    }

    function coverDebt() external {
        _coverDebt();
    }

    // ───────────────────────────── Views ─────────────────────────────

    function advanceRate(address agent) public view returns (uint16) {
        uint256 base = uint256(BASE_BPS) + uint256(GROWTH_BPS) * acceptedTasks[agent];
        uint256 penalty = uint256(PENALTY_BPS) * writtenOffTasks[agent];
        uint256 r = penalty >= base ? FLOOR_BPS : base - penalty;
        if (r < FLOOR_BPS) r = FLOOR_BPS;
        if (r > CAP_BPS) r = CAP_BPS;
        return uint16(r);
    }

    function idle() public view returns (uint256) {
        return totalAssets - totalOutstanding;
    }

    /// @notice What an advance against `budget` would be for `agent` right now.
    function quoteAdvance(address agent, uint256 budget) external view returns (uint256 principal, uint256 fee, uint16 rateBps) {
        rateBps = advanceRate(agent);
        principal = (budget * rateBps) / 10_000;
        fee = (principal * FEE_BPS) / 10_000;
    }

    function openAdvanceOf(uint256 taskId) external view returns (uint256 principal, uint256 fee, bool open) {
        Advance storage a = advances[taskId];
        return (a.principal, a.fee, a.status == AdvanceStatus.Issued);
    }

    // ───────────────────────────── LP side ─────────────────────────────

    function deposit(uint256 assets) external nonReentrant returns (uint256 shares) {
        if (depositAllowlistEnabled && !allowedDepositor[msg.sender]) revert DepositorNotAllowed();
        if (assets == 0) revert ZeroAmount();
        if (totalShares != 0 && totalAssets == 0) revert PoolWipedOut();
        shares = totalShares == 0 ? assets : (assets * totalShares) / totalAssets;
        if (shares == 0) revert ZeroAmount();
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        totalAssets += assets;
        emit Deposited(msg.sender, assets, shares);
        _pull(msg.sender, assets);
    }

    function withdraw(uint256 assets) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        if (assets > idle()) revert InsufficientLiquidity();
        shares = (assets * totalShares + totalAssets - 1) / totalAssets;
        if (shares > sharesOf[msg.sender]) revert InsufficientLiquidity();
        totalShares -= shares;
        sharesOf[msg.sender] -= shares;
        totalAssets -= assets;
        emit Withdrawn(msg.sender, assets, shares);
        _push(msg.sender, assets);
    }

    // ───────────────────────────── Escrow side ─────────────────────────────

    /// @notice Draw an advance against task `taskId`'s escrowed `budget`, paid to `agent`. Escrow only.
    function issueAdvance(uint256 taskId, address agent, uint256 budget) external onlyEscrow nonReentrant returns (uint256 principal) {
        if (paused || circuitBreakerTripped) revert AdvancesPaused();
        if (maxAdvance == 0 || maxTotalExposure == 0) revert CapNotSet();
        if (!allowedAgent[agent]) revert AgentNotAllowed();
        if (advances[taskId].status != AdvanceStatus.None) revert DuplicateAdvance();
        uint16 rateBps = advanceRate(agent);
        principal = (budget * rateBps) / 10_000;
        if (principal == 0) revert ZeroAmount();
        if (principal > maxAdvance) revert AdvanceTooLarge();
        if (totalOutstanding + totalWrittenOff + principal > maxTotalExposure) revert ExposureCapExceeded();
        if (principal > idle()) revert InsufficientLiquidity();
        uint256 fee = (principal * FEE_BPS) / 10_000;

        advances[taskId] = Advance(agent, principal, fee, uint64(block.timestamp), AdvanceStatus.Issued);
        agentOutstanding[agent] += principal;
        totalOutstanding += principal;
        if (agentOutstanding[agent] * 10_000 > uint256(AGENT_EXPOSURE_CAP_BPS) * totalAssets) revert CapExceeded();
        if (totalOutstanding * 10_000 > uint256(UTILIZATION_CAP_BPS) * totalAssets) revert CapExceeded();

        emit AdvanceIssued(taskId, agent, principal, fee, rateBps);
        _push(agent, principal);
    }

    /// @notice Repay principal + fee in full; the pool pulls from the escrow. Escrow only.
    function repayAdvance(uint256 taskId) external onlyEscrow nonReentrant returns (uint256 owed) {
        Advance storage a = advances[taskId];
        if (a.status != AdvanceStatus.Issued) revert NoOpenAdvance();
        uint256 principal = a.principal;
        uint256 fee = a.fee;
        owed = principal + fee;
        uint256 toReserve = (fee * RESERVE_CUT_BPS) / 10_000;

        a.status = AdvanceStatus.Repaid;
        agentOutstanding[a.agent] -= principal;
        totalOutstanding -= principal;
        reserve += toReserve;
        totalAssets += fee - toReserve;
        acceptedTasks[a.agent] += 1;

        emit AdvanceRepaid(taskId, principal, fee, toReserve);
        emit RateChanged(a.agent, advanceRate(a.agent));
        _pull(msg.sender, owed);
    }

    /// @notice A refunded task never repays: the loss falls on the reserve first, then LP shares. Escrow only.
    function writeOff(uint256 taskId) external onlyEscrow nonReentrant {
        Advance storage a = advances[taskId];
        if (a.status != AdvanceStatus.Issued) revert NoOpenAdvance();
        uint256 loss = a.principal;
        a.status = AdvanceStatus.WrittenOff;
        agentOutstanding[a.agent] -= loss;
        totalOutstanding -= loss;
        totalWrittenOff += loss;
        writtenOffTasks[a.agent] += 1;

        uint256 reserveUsed = loss < reserve ? loss : reserve;
        reserve -= reserveUsed;
        uint256 socialized = loss - reserveUsed;
        totalAssets -= socialized;
        emit AdvanceWrittenOff(taskId, reserveUsed, socialized);
        emit RateChanged(a.agent, advanceRate(a.agent));
    }

    function _push(address to, uint256 amount) private {
        _call(abi.encodeCall(IERC20Pool.transfer, (to, amount)));
    }

    function _pull(address from, uint256 amount) private {
        _call(abi.encodeCall(IERC20Pool.transferFrom, (from, address(this), amount)));
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = address(usdc).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TokenTransferFailed();
    }
}
