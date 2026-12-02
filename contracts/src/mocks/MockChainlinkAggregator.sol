// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

/// @title Stand-in for a Chainlink OCR aggregator and its proxy, for tests only.
/// @dev `transmit` emits AnswerUpdated exactly as the Base Sepolia ETH/USD aggregator does (LOG3: answer and aggregator
///      round id indexed, updatedAt in data). `latestRoundData` answers like the proxy: round id = (phaseId << 64) | round.
contract MockChainlinkAggregator {
    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);

    uint8 public constant decimals = 8;
    uint16 public immutable phaseId;
    uint256 public round;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint16 phaseId_) {
        phaseId = phaseId_;
    }

    function transmit(int256 answer_) external {
        round++;
        answer = answer_;
        updatedAt = block.timestamp;
        emit AnswerUpdated(answer_, round, block.timestamp);
    }

    function proxyRoundId(uint256 round_) public view returns (uint256) {
        return (uint256(phaseId) << 64) | round_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        uint80 id = uint80(proxyRoundId(round));
        return (id, answer, updatedAt, updatedAt, id);
    }
}
