// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

/// @title SnowMoonRuleWatcher
/// @notice Minimal additive Reactive watcher for the "Set It & Forget It" rules engine. Lives on Lasna and
///         subscribes to Base Sepolia USDC `Transfer` events filtered per watched recipient wallet (topic2),
///         so `react()` only ever fires for deposits into rule-owning wallets — zero noise, zero cost when idle.
///         Emits `DepositSeen` on Lasna; the SnowMoon backend indexes those logs and autonomously executes the
///         matching automation rule. This contract never touches the escrow, failover or settlement contracts.
contract SnowMoonRuleWatcher is AbstractReactive {
    uint256 public immutable ORIGIN_CHAIN_ID;
    /// @notice USDC contract on the origin chain whose `Transfer` logs are watched.
    address public immutable usdc;

    uint256 internal constant TRANSFER_TOPIC_0 = uint256(keccak256("Transfer(address,address,uint256)"));

    address public owner;

    /// @notice Wallets with at least one active automation rule. Only these can raise `DepositSeen`.
    mapping(address => bool) public watched;
    /// @notice Per-wallet subscription bookkeeping so each wallet is subscribed exactly once.
    mapping(address => bool) public subscribed;

    /// @notice Emitted when the Reactive Network delivers a Base Sepolia USDC deposit into a watched wallet.
    /// @param wallet The watched recipient wallet (rule owner).
    /// @param amount USDC amount of the deposit (raw, 6 decimals).
    /// @param originTxHash The exact Base Sepolia transfer transaction hash (dedupe + proof key).
    /// @param originBlockNumber The Base Sepolia block the deposit landed in.
    event DepositSeen(
        address indexed wallet,
        uint256 amount,
        uint256 originTxHash,
        uint256 originBlockNumber
    );
    event WalletWatched(address indexed wallet);
    event WalletUnwatched(address indexed wallet);

    error NotOwner();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(uint256 originChainId_, address usdc_) payable {
        if (usdc_ == address(0)) revert ZeroAddress();
        owner = msg.sender;
        ORIGIN_CHAIN_ID = originChainId_;
        usdc = usdc_;
    }

    /// @notice Start watching deposits into `wallet`: marks it watched and opens a precise topic2-filtered
    ///         subscription (chain=origin, contract=USDC, topic0=Transfer, topic2=wallet) exactly once.
    function watchWallet(address wallet) external onlyOwner {
        if (wallet == address(0)) revert ZeroAddress();
        watched[wallet] = true;
        if (!subscribed[wallet]) {
            subscribed[wallet] = true;
            SYSTEM.subscribe(
                ORIGIN_CHAIN_ID,
                usdc,
                TRANSFER_TOPIC_0,
                REACTIVE_IGNORE,
                uint256(uint160(wallet)),
                REACTIVE_IGNORE
            );
        }
        emit WalletWatched(wallet);
    }

    /// @notice Stop watching a wallet (no active rules left). The subscription is dropped as well.
    function unwatchWallet(address wallet) external onlyOwner {
        watched[wallet] = false;
        if (subscribed[wallet]) {
            subscribed[wallet] = false;
            SYSTEM.unsubscribe(
                ORIGIN_CHAIN_ID,
                usdc,
                TRANSFER_TOPIC_0,
                REACTIVE_IGNORE,
                uint256(uint160(wallet)),
                REACTIVE_IGNORE
            );
        }
        emit WalletUnwatched(wallet);
    }

    /// @notice Settles any debt owed to the system contract from this contract's native balance.
    function coverDebt() external {
        _coverDebt();
    }

    function withdraw(uint256 amount) external onlyOwner {
        (bool ok,) = payable(owner).call{value: amount}("");
        require(ok, "withdraw failed");
    }

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId != ORIGIN_CHAIN_ID) return;
        if (log_.contractAddress != usdc) return;
        if (log_.topic0 != TRANSFER_TOPIC_0) return;
        address to = address(uint160(log_.topic2));
        if (!watched[to]) return;
        uint256 amount = abi.decode(log_.data, (uint256));
        emit DepositSeen(to, amount, log_.txHash, log_.blockNumber);
    }
}
