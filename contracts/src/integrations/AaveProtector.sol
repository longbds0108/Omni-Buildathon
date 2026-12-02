// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC20Metadata } from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { PriceOracle, IAggregatorV3 } from "../PriceOracle.sol";

/// @notice The parts of the Aave V3 Pool this adapter uses.
interface IAaveV3Pool {
    function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) external returns (uint256);
    function getUserAccountData(address user)
        external
        view
        returns (
            uint256 totalCollateralBase,
            uint256 totalDebtBase,
            uint256 availableBorrowsBase,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        );
}

interface IAaveOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

/// @title xlmflow protection for a loan on Aave V3.
/// @notice Plays the vault's role for the Reactive loop, so the deployed ReactiveRepay and RepayReceiver contracts are
///         reused unchanged: it emits `RouteUpdated` when a borrower sets a rule, and the receiver calls
///         `autoRepay(borrower, oracleVersion, originTxHash)` after an authenticated Reactive callback. The repay goes
///         to Aave with `Pool.repay(asset, amount, VARIABLE, onBehalfOf = borrower)`, paid from a reserve of the debt
///         asset that the borrower deposited here.
///
///         Policy, mirroring LendingVault: at or under the borrower's trigger, with a fresh price, once per price id,
///         newer than the last rule change, repay min(amount back to the target health factor, reserve, cap,
///         outstanding variable debt). Anything else is skipped with a reason, never reverted.
///         Two price sources, each checked against itself:
///         - `autoRepayFromFeed`: a Chainlink ETH/USD round, re-read from the proxy (`PriceOracle.feed`). On Base Sepolia
///           this is the proxy Aave's own oracle uses for WETH, so the trigger is the price Aave values the loan at.
///         - `autoRepay`: a PriceOracle version (stress price or sync), as before.
contract AaveProtector is Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant PRICE_FRESHNESS = 15 minutes;
    uint256 public constant VARIABLE_RATE = 2;
    uint256 public constant FEED_FRESHNESS = 1 hours;

    enum SkipReason {
        NoDebt,
        ProtectionDisabled,
        StalePrice,
        AboveTrigger,
        NotLatestVersion,
        AlreadyPaid,
        ConfiguredAfterVersion,
        HealthyEnough,
        ReserveEmpty,
        // Chainlink-sourced callbacks only (appended):
        NoFeed,
        InvalidFeedAnswer,
        StaleFeed,
        NotLatestRound,
        ConfiguredAfterRound
    }

    struct Rule {
        uint256 triggerPriceE6;
        uint256 maxRepayAmount;
        uint256 reserve;
        uint256 configVersion;
        bool enabled;
    }

    IAaveV3Pool public immutable pool;
    IERC20 public immutable debtAsset;
    IERC20 public immutable variableDebtToken;
    IAaveOracle public immutable aaveOracle;
    PriceOracle public immutable oracle;
    IAggregatorV3 public immutable feed;
    uint256 public immutable targetHealthFactor; // 1e18 = 1.0

    address public receiver;
    mapping(address => Rule) private _rules;
    mapping(address => mapping(uint256 => bool)) public paid; // oracle versions and Chainlink round ids (>= 2^64)
    mapping(address => uint256) public configuredAt;

    event ReceiverSet(address receiver);
    event RouteUpdated(address indexed borrower, uint256 triggerPriceE6, bool active);
    event ProtectionConfigured(address indexed borrower, uint256 triggerPriceE6, uint256 maxRepayAmount, bool enabled, uint256 configVersion);
    event ReserveFunded(address indexed borrower, uint256 amount, uint256 reserve);
    event ReserveWithdrawn(address indexed borrower, uint256 amount, uint256 reserve);
    event AaveAutoRepaid(
        address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 amount, uint256 debtBefore, uint256 debtAfter
    );
    event HealthFactorUpdated(
        address indexed borrower, uint256 indexed oracleVersion, uint256 healthFactorBefore, uint256 healthFactorAfter, uint256 reserveAfter
    );
    event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, SkipReason reason);

    error ZeroAddress();
    error ZeroAmount();
    error ReceiverAlreadySet();
    error NotReceiver(address caller);
    error InvalidConfiguration();
    error AmountExceedsReserve(uint256 amount, uint256 reserve);

    constructor(
        IAaveV3Pool pool_,
        IERC20 debtAsset_,
        IERC20 variableDebtToken_,
        IAaveOracle aaveOracle_,
        PriceOracle oracle_,
        uint256 targetHealthFactor_,
        address owner_
    ) Ownable(owner_) {
        if (address(pool_) == address(0) || address(debtAsset_) == address(0)) revert ZeroAddress();
        if (targetHealthFactor_ <= 1e18) revert InvalidConfiguration();
        pool = pool_;
        debtAsset = debtAsset_;
        variableDebtToken = variableDebtToken_;
        aaveOracle = aaveOracle_;
        oracle = oracle_;
        feed = oracle_.feed();
        targetHealthFactor = targetHealthFactor_;
    }

    function setReceiver(address receiver_) external onlyOwner {
        if (receiver_ == address(0)) revert ZeroAddress();
        if (receiver != address(0)) revert ReceiverAlreadySet();
        receiver = receiver_;
        emit ReceiverSet(receiver_);
    }

    /* ───────── borrower ───────── */

    function configureProtection(uint256 triggerPriceE6_, uint256 maxRepayAmount_, bool enabled_) external {
        if (triggerPriceE6_ == 0 || (enabled_ && maxRepayAmount_ == 0)) revert InvalidConfiguration();
        Rule storage r = _rules[msg.sender];
        r.triggerPriceE6 = triggerPriceE6_;
        r.maxRepayAmount = maxRepayAmount_;
        r.enabled = enabled_;
        r.configVersion = Math.max(r.configVersion, oracle.version());
        configuredAt[msg.sender] = block.timestamp;
        emit ProtectionConfigured(msg.sender, triggerPriceE6_, maxRepayAmount_, enabled_, r.configVersion);
        emit RouteUpdated(msg.sender, triggerPriceE6_, enabled_);
    }

    function fundReserve(uint256 amount_) external {
        if (amount_ == 0) revert ZeroAmount();
        debtAsset.safeTransferFrom(msg.sender, address(this), amount_);
        Rule storage r = _rules[msg.sender];
        r.reserve += amount_;
        emit ReserveFunded(msg.sender, amount_, r.reserve);
    }

    function withdrawReserve(uint256 amount_) external {
        Rule storage r = _rules[msg.sender];
        if (amount_ == 0) revert ZeroAmount();
        if (amount_ > r.reserve) revert AmountExceedsReserve(amount_, r.reserve);
        r.reserve -= amount_;
        debtAsset.safeTransfer(msg.sender, amount_);
        emit ReserveWithdrawn(msg.sender, amount_, r.reserve);
    }

    /* ───────── callback path ───────── */

    function autoRepay(address borrower_, uint256 oracleVersion_, bytes32 originTxHash_) external returns (bool) {
        if (msg.sender != receiver || receiver == address(0)) revert NotReceiver(msg.sender);
        (uint256 amount, SkipReason reason, bool skip) = _plan(borrower_, oracleVersion_);
        if (skip) {
            emit CallbackSkipped(borrower_, originTxHash_, oracleVersion_, reason);
            return false;
        }
        _execute(borrower_, oracleVersion_, originTxHash_, amount);
        return true;
    }

    /// @notice Same as `autoRepay`, for a callback ReactiveRepay sent on a Chainlink round (proxy round id).
    function autoRepayFromFeed(address borrower_, uint256 roundId_, bytes32 originTxHash_) external returns (bool) {
        if (msg.sender != receiver || receiver == address(0)) revert NotReceiver(msg.sender);
        (uint256 amount, SkipReason reason, bool skip) = _planFeed(borrower_, roundId_);
        if (skip) {
            emit CallbackSkipped(borrower_, originTxHash_, roundId_, reason);
            return false;
        }
        _execute(borrower_, roundId_, originTxHash_, amount);
        return true;
    }

    function _planFeed(address borrower_, uint256 roundId_) internal view returns (uint256 amount_, SkipReason reason_, bool skip_) {
        Rule storage r = _rules[borrower_];
        uint256 debt = variableDebtToken.balanceOf(borrower_);
        if (debt == 0) return (0, SkipReason.NoDebt, true);
        if (!r.enabled) return (0, SkipReason.ProtectionDisabled, true);
        if (address(feed) == address(0)) return (0, SkipReason.NoFeed, true);
        (uint80 roundId, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) return (0, SkipReason.InvalidFeedAnswer, true);
        if (block.timestamp > updatedAt + FEED_FRESHNESS) return (0, SkipReason.StaleFeed, true);
        if (uint256(roundId) != roundId_) return (0, SkipReason.NotLatestRound, true);
        if (Math.mulDiv(uint256(answer), 1e6, 10 ** feed.decimals()) > r.triggerPriceE6) return (0, SkipReason.AboveTrigger, true);
        if (paid[borrower_][roundId_]) return (0, SkipReason.AlreadyPaid, true);
        if (updatedAt <= configuredAt[borrower_]) return (0, SkipReason.ConfiguredAfterRound, true);
        (uint256 gap,) = gapToTarget(borrower_);
        if (gap == 0) return (0, SkipReason.HealthyEnough, true);
        if (r.reserve == 0) return (0, SkipReason.ReserveEmpty, true);
        amount_ = Math.min(Math.min(gap, r.reserve), Math.min(r.maxRepayAmount, debt));
    }

    /// @dev The checks in LendingVault's order, then the amount: min(back to the target health factor, reserve, cap, debt).
    function _plan(address borrower_, uint256 oracleVersion_) internal view returns (uint256 amount_, SkipReason reason_, bool skip_) {
        (uint256 priceE6, uint256 version, uint256 updatedAt) = oracle.latest();
        Rule storage r = _rules[borrower_];
        uint256 debt = variableDebtToken.balanceOf(borrower_);
        if (debt == 0) return (0, SkipReason.NoDebt, true);
        if (!r.enabled) return (0, SkipReason.ProtectionDisabled, true);
        if (block.timestamp > updatedAt + PRICE_FRESHNESS) return (0, SkipReason.StalePrice, true);
        if (priceE6 > r.triggerPriceE6) return (0, SkipReason.AboveTrigger, true);
        if (oracleVersion_ != version) return (0, SkipReason.NotLatestVersion, true);
        if (paid[borrower_][oracleVersion_]) return (0, SkipReason.AlreadyPaid, true);
        if (oracleVersion_ <= r.configVersion) return (0, SkipReason.ConfiguredAfterVersion, true);
        (uint256 gap,) = gapToTarget(borrower_);
        if (gap == 0) return (0, SkipReason.HealthyEnough, true);
        if (r.reserve == 0) return (0, SkipReason.ReserveEmpty, true);
        amount_ = Math.min(Math.min(gap, r.reserve), Math.min(r.maxRepayAmount, debt));
    }

    /// @dev Pays Aave on the borrower's behalf from their reserve; whatever Aave does not take stays in the reserve.
    function _execute(address borrower_, uint256 oracleVersion_, bytes32 originTxHash_, uint256 amount_) internal {
        Rule storage r = _rules[borrower_];
        uint256 debtBefore = variableDebtToken.balanceOf(borrower_);
        (,,,,, uint256 hfBefore) = pool.getUserAccountData(borrower_);
        paid[borrower_][oracleVersion_] = true;
        r.reserve -= amount_;
        debtAsset.forceApprove(address(pool), amount_);
        uint256 repaid = pool.repay(address(debtAsset), amount_, VARIABLE_RATE, borrower_);
        debtAsset.forceApprove(address(pool), 0);
        if (repaid < amount_) r.reserve += amount_ - repaid;
        _emitRepaid(borrower_, originTxHash_, oracleVersion_, repaid, debtBefore, hfBefore);
    }

    function _emitRepaid(address borrower_, bytes32 originTxHash_, uint256 oracleVersion_, uint256 repaid_, uint256 debtBefore_, uint256 hfBefore_)
        internal
    {
        emit AaveAutoRepaid(borrower_, originTxHash_, oracleVersion_, repaid_, debtBefore_, variableDebtToken.balanceOf(borrower_));
        (,,,,, uint256 hfAfter) = pool.getUserAccountData(borrower_);
        emit HealthFactorUpdated(borrower_, oracleVersion_, hfBefore_, hfAfter, _rules[borrower_].reserve);
    }

    /// @notice Debt-asset amount that brings the borrower's Aave health factor back to the target, and the current HF.
    /// @dev HF = collateral × liquidation threshold / debt (Aave base currency). Target debt = collateral × LT / target.
    function gapToTarget(address borrower_) public view returns (uint256 amount_, uint256 healthFactor_) {
        (uint256 collateralBase, uint256 debtBase,, uint256 lt,, uint256 hf) = pool.getUserAccountData(borrower_);
        healthFactor_ = hf;
        uint256 targetDebtBase = Math.mulDiv(collateralBase * lt, 1e18, 10_000 * targetHealthFactor);
        if (debtBase <= targetDebtBase) return (0, hf);
        uint256 price = aaveOracle.getAssetPrice(address(debtAsset)); // base currency per whole token
        uint8 decimals = IERC20Metadata(address(debtAsset)).decimals();
        amount_ = Math.mulDiv(debtBase - targetDebtBase, 10 ** decimals, price, Math.Rounding.Ceil);
    }

    function ruleOf(address borrower_) external view returns (Rule memory) {
        return _rules[borrower_];
    }
}
