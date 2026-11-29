// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Chainlink AggregatorV3 read interface.
interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title Collateral price for the xlmflow vault, sourced from Chainlink ETH/USD on Base Sepolia.
/// @notice Every update bumps `version` and emits `PriceUpdated`, which the reactive contract on Lasna watches.
///         Three ways to update, all public on chain:
///         - `syncFromFeed()`: anyone copies the live Chainlink ETH/USD answer (the market price).
///         - `pushPrice()`: anyone runs a stress test, moving the price by at most 40% per update, so a judge can
///           show a crash on demand without trusting an operator.
///         - `setPrice()`: the owner, without bounds, to reset the demo.
contract PriceOracle is Ownable {
    enum Source {
        Feed,
        Stress,
        Owner
    }

    uint256 public constant MAX_MOVE_BPS = 4_000; // 40% per stress update
    uint256 public constant FEED_MAX_AGE = 1 days; // the testnet feed has a 24h heartbeat

    IAggregatorV3 public immutable feed;

    uint256 public priceE6;
    uint256 public version;
    uint256 public updatedAt;

    /// @dev One indexed topic (version): the log arrives on Lasna as a LOG2 with priceE6 and updatedAt in `data`.
    event PriceUpdated(uint256 indexed version, uint256 priceE6, uint256 updatedAt);
    event PriceSourced(uint256 indexed version, Source source, address indexed by);

    error ZeroPrice();
    error MoveTooLarge(uint256 fromE6, uint256 toE6);
    error NoFeed();
    error FeedStale(uint256 feedUpdatedAt);
    error FeedInvalid(int256 answer);

    constructor(address owner_, IAggregatorV3 feed_) Ownable(owner_) {
        feed = feed_;
    }

    /// @notice Copies the current Chainlink answer. Anyone may call it; it refreshes the price's age too.
    function syncFromFeed() external returns (uint256 priceE6_) {
        if (address(feed) == address(0)) revert NoFeed();
        (, int256 answer,, uint256 feedUpdatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert FeedInvalid(answer);
        if (block.timestamp > feedUpdatedAt + FEED_MAX_AGE) revert FeedStale(feedUpdatedAt);
        priceE6_ = Math.mulDiv(uint256(answer), 1e6, 10 ** feed.decimals());
        _set(priceE6_, Source.Feed);
    }

    /// @notice Public stress test: any wallet may move the price, by at most 40% of the current price per update.
    /// @param priceE6_ Price of one collateral token in USD with 6 decimals, e.g. 1_350_000_000 for $1,350.
    function pushPrice(uint256 priceE6_) external {
        uint256 current = priceE6;
        if (current != 0) {
            uint256 diff = priceE6_ > current ? priceE6_ - current : current - priceE6_;
            if (diff * 10_000 > current * MAX_MOVE_BPS) revert MoveTooLarge(current, priceE6_);
        }
        _set(priceE6_, Source.Stress);
    }

    /// @notice Owner reset, without bounds.
    function setPrice(uint256 priceE6_) external onlyOwner {
        _set(priceE6_, Source.Owner);
    }

    function _set(uint256 priceE6_, Source source_) internal {
        if (priceE6_ == 0) revert ZeroPrice();
        uint256 v = version + 1;
        version = v;
        priceE6 = priceE6_;
        updatedAt = block.timestamp;
        emit PriceUpdated(v, priceE6_, block.timestamp);
        emit PriceSourced(v, source_, msg.sender);
    }

    /// @return priceE6_ Latest price, version_ its version, updatedAt_ its block timestamp.
    function latest() external view returns (uint256 priceE6_, uint256 version_, uint256 updatedAt_) {
        return (priceE6, version, updatedAt);
    }
}
