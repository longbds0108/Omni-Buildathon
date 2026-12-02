// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { PriceOracle, IAggregatorV3 } from "./PriceOracle.sol";

/// @title Collateralized loan with a borrower-funded repay reserve and real liquidation.
/// @notice Zero interest, one collateral token, one stablecoin (mUSD). Under 120% anyone may liquidate a position:
///         they repay the whole debt and take collateral worth the debt plus a 5% bonus. A registered receiver may
///         call `autoRepay`, which pays debt from the borrower's reserve first, back to 150%, before that happens.
///         Every change to a borrower's protection emits `RouteUpdated`, which the reactive contract on Lasna mirrors,
///         so each borrower picks their own trigger without a new deployment.
/// @dev Lendable liquidity and borrower reserves are booked separately. The vault's mUSD balance always equals
///      `liquidity + totalReserves` (outstanding debt is mUSD that left the vault).
contract LendingVault is Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant OPEN_MIN_BPS = 16_000; // 160% to open
    uint256 public constant TARGET_BPS = 15_000; // a repay restores 150%
    uint256 public constant LIQUIDATION_BPS = 12_000; // under 120% anyone may liquidate
    uint256 public constant LIQUIDATION_BONUS_BPS = 500; // liquidator receives debt value + 5% in collateral
    uint256 public constant PRICE_FRESHNESS = 15 minutes;
    /// @notice A Chainlink round older than this is stale. The testnet feed's longest gap measured was 1,231 s.
    uint256 public constant FEED_FRESHNESS = 1 hours;

    enum SkipReason {
        NoPosition,
        ProtectionDisabled,
        StalePrice,
        AboveTrigger,
        NotLatestVersion,
        AlreadyPaid,
        ConfiguredAfterVersion,
        NothingToRepay,
        ReserveEmpty,
        // Chainlink-sourced callbacks only (appended, so the reasons above keep their values):
        NoFeed,
        InvalidFeedAnswer,
        StaleFeed,
        NotLatestRound,
        ConfiguredAfterRound
    }

    struct Position {
        uint256 collateral; // 18 decimals
        uint256 debt; // 6 decimals
        uint256 reserve; // 6 decimals
        uint256 triggerPriceE6;
        uint256 maxRepayAmount;
        uint256 configVersion; // oracle version at the last open or configuration
        bool open;
        bool enabled;
    }

    IERC20 public immutable collateralToken;
    IERC20 public immutable musd;
    PriceOracle public immutable oracle;
    /// @notice Chainlink ETH/USD proxy, the same one the PriceOracle syncs from (address(0) when there is none).
    IAggregatorV3 public immutable feed;

    address public receiver;
    uint256 public liquidity;
    uint256 public totalReserves;

    mapping(address => Position) private _positions;
    /// @notice Repaid ids per borrower: oracle versions and Chainlink proxy round ids (always >= 2^64), never colliding.
    mapping(address => mapping(uint256 => bool)) public paid;
    /// @notice Block timestamp of the borrower's last open, rule change, close or liquidation: a Chainlink round must be
    ///         newer than it, as an oracle version must be newer than `configVersion`.
    mapping(address => uint256) public configuredAt;

    event ReceiverSet(address receiver);
    event LiquiditySeeded(address indexed from, uint256 amount, uint256 liquidity);
    event PositionOpened(address indexed borrower, uint256 collateral, uint256 debt, uint256 configVersion);
    event PositionClosed(address indexed borrower, uint256 collateralReturned, uint256 reserveReturned);
    event ReserveFunded(address indexed borrower, uint256 amount, uint256 reserve);
    event ReserveWithdrawn(address indexed borrower, uint256 amount, uint256 reserve);
    event ProtectionConfigured(
        address indexed borrower, uint256 triggerPriceE6, uint256 maxRepayAmount, bool enabled, uint256 configVersion
    );
    /// @notice What the reactive contract mirrors: `active` with a trigger, or inactive (off, closed, liquidated).
    event RouteUpdated(address indexed borrower, uint256 triggerPriceE6, bool active);
    event Repaid(address indexed borrower, uint256 amount, uint256 debt);
    event Liquidated(
        address indexed borrower,
        address indexed liquidator,
        uint256 priceE6,
        uint256 debtRepaid,
        uint256 collateralSeized,
        uint256 collateralReturned,
        uint256 reserveReturned
    );
    event AutoRepaid(
        address indexed borrower,
        bytes32 indexed originTxHash,
        uint256 indexed oracleVersion,
        uint256 priceE6,
        uint256 amount,
        uint256 debtBefore,
        uint256 debtAfter,
        uint256 reserveBefore,
        uint256 reserveAfter
    );
    event CallbackSkipped(
        address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, SkipReason reason
    );

    error ZeroAmount();
    error ZeroAddress();
    error ReceiverAlreadySet();
    error NotReceiver(address caller);
    error PositionAlreadyOpen();
    error NoOpenPosition();
    error InsufficientLiquidity(uint256 requested, uint256 available);
    error StalePrice(uint256 updatedAt);
    error RatioTooLow(uint256 ratioBps);
    error AmountExceedsReserve(uint256 amount, uint256 reserve);
    error AmountExceedsDebt(uint256 amount, uint256 debt);
    error DebtOutstanding(uint256 debt);
    error InvalidConfiguration();
    error NotLiquidatable(uint256 ratioBps);

    constructor(IERC20 collateralToken_, IERC20 musd_, PriceOracle oracle_, address owner_) Ownable(owner_) {
        collateralToken = collateralToken_;
        musd = musd_;
        oracle = oracle_;
        feed = oracle_.feed();
    }

    /* ───────── Operator ───────── */

    /// @notice Registers the callback receiver once.
    function setReceiver(address receiver_) external onlyOwner {
        if (receiver_ == address(0)) revert ZeroAddress();
        if (receiver != address(0)) revert ReceiverAlreadySet();
        receiver = receiver_;
        emit ReceiverSet(receiver_);
    }

    /// @notice Moves real mUSD into the vault as lendable liquidity.
    function seedLiquidity(uint256 amount_) external onlyOwner {
        if (amount_ == 0) revert ZeroAmount();
        musd.safeTransferFrom(msg.sender, address(this), amount_);
        liquidity += amount_;
        emit LiquiditySeeded(msg.sender, amount_, liquidity);
    }

    /* ───────── Borrower ───────── */

    function openPosition(uint256 collateralAmount_, uint256 borrowAmount_) external {
        Position storage p = _positions[msg.sender];
        if (p.open) revert PositionAlreadyOpen();
        if (collateralAmount_ == 0 || borrowAmount_ == 0) revert ZeroAmount();
        if (borrowAmount_ > liquidity) revert InsufficientLiquidity(borrowAmount_, liquidity);
        (uint256 priceE6, uint256 version, uint256 updatedAt) = oracle.latest();
        if (version == 0 || block.timestamp > updatedAt + PRICE_FRESHNESS) revert StalePrice(updatedAt);
        uint256 ratio = Math.mulDiv(collateralValueE6(collateralAmount_, priceE6), BPS, borrowAmount_);
        if (ratio < OPEN_MIN_BPS) revert RatioTooLow(ratio);

        p.collateral = collateralAmount_;
        p.debt = borrowAmount_;
        p.open = true;
        p.configVersion = Math.max(p.configVersion, version);
        configuredAt[msg.sender] = block.timestamp;
        liquidity -= borrowAmount_;

        collateralToken.safeTransferFrom(msg.sender, address(this), collateralAmount_);
        musd.safeTransfer(msg.sender, borrowAmount_);
        emit PositionOpened(msg.sender, collateralAmount_, borrowAmount_, p.configVersion);
    }

    function fundReserve(uint256 amount_) external {
        if (amount_ == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        musd.safeTransferFrom(msg.sender, address(this), amount_);
        p.reserve += amount_;
        totalReserves += amount_;
        emit ReserveFunded(msg.sender, amount_, p.reserve);
    }

    /// @notice Only the borrower can take out their own reserve.
    function withdrawReserve(uint256 amount_) external {
        if (amount_ == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        if (amount_ > p.reserve) revert AmountExceedsReserve(amount_, p.reserve);
        p.reserve -= amount_;
        totalReserves -= amount_;
        musd.safeTransfer(msg.sender, amount_);
        emit ReserveWithdrawn(msg.sender, amount_, p.reserve);
    }

    /// @notice Sets the repay rule. Records the current oracle version so older callbacks can't act on the new rule.
    function configureProtection(uint256 triggerPriceE6_, uint256 maxRepayAmount_, bool enabled_) external {
        Position storage p = _positions[msg.sender];
        if (!p.open) revert NoOpenPosition();
        if (triggerPriceE6_ == 0 || (enabled_ && maxRepayAmount_ == 0)) revert InvalidConfiguration();
        p.triggerPriceE6 = triggerPriceE6_;
        p.maxRepayAmount = maxRepayAmount_;
        p.enabled = enabled_;
        p.configVersion = Math.max(p.configVersion, oracle.version());
        configuredAt[msg.sender] = block.timestamp;
        emit ProtectionConfigured(msg.sender, triggerPriceE6_, maxRepayAmount_, enabled_, p.configVersion);
        emit RouteUpdated(msg.sender, triggerPriceE6_, enabled_);
    }

    function repay(uint256 amount_) external {
        if (amount_ == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        if (!p.open) revert NoOpenPosition();
        if (amount_ > p.debt) revert AmountExceedsDebt(amount_, p.debt);
        musd.safeTransferFrom(msg.sender, address(this), amount_);
        p.debt -= amount_;
        liquidity += amount_;
        emit Repaid(msg.sender, amount_, p.debt);
    }

    /// @notice With zero debt: returns collateral and leftover reserve and switches protection off.
    function closePosition() external {
        Position storage p = _positions[msg.sender];
        if (!p.open) revert NoOpenPosition();
        if (p.debt != 0) revert DebtOutstanding(p.debt);
        uint256 collateral = p.collateral;
        uint256 reserve = p.reserve;
        uint256 configVersion = Math.max(p.configVersion, oracle.version());
        delete _positions[msg.sender];
        _positions[msg.sender].configVersion = configVersion;
        configuredAt[msg.sender] = block.timestamp;
        totalReserves -= reserve;
        collateralToken.safeTransfer(msg.sender, collateral);
        if (reserve > 0) musd.safeTransfer(msg.sender, reserve);
        emit PositionClosed(msg.sender, collateral, reserve);
        emit RouteUpdated(msg.sender, 0, false);
    }

    /* ───────── Liquidation ───────── */

    /// @notice Under 120% at a fresh price, anyone may repay the whole debt and take collateral worth the debt plus
    ///         5%, capped at all of it. The rest of the collateral and the whole reserve go back to the borrower.
    function liquidate(address borrower_) external {
        Position storage p = _positions[borrower_];
        if (!p.open || p.debt == 0) revert NoOpenPosition();
        (uint256 priceE6, uint256 version, uint256 updatedAt) = oracle.latest();
        if (block.timestamp > updatedAt + PRICE_FRESHNESS) revert StalePrice(updatedAt);
        uint256 ratio = Math.mulDiv(collateralValueE6(p.collateral, priceE6), BPS, p.debt);
        if (ratio >= LIQUIDATION_BPS) revert NotLiquidatable(ratio);

        uint256 debt = p.debt;
        uint256 collateral = p.collateral;
        uint256 reserve = p.reserve;
        uint256 seized = Math.min(collateral, Math.mulDiv(debt * (BPS + LIQUIDATION_BONUS_BPS), 1e18, priceE6 * BPS));
        uint256 returned = collateral - seized;
        uint256 configVersion = Math.max(p.configVersion, version);
        delete _positions[borrower_];
        _positions[borrower_].configVersion = configVersion;
        configuredAt[borrower_] = block.timestamp;
        totalReserves -= reserve;
        liquidity += debt;

        musd.safeTransferFrom(msg.sender, address(this), debt);
        collateralToken.safeTransfer(msg.sender, seized);
        if (returned > 0) collateralToken.safeTransfer(borrower_, returned);
        if (reserve > 0) musd.safeTransfer(borrower_, reserve);
        emit Liquidated(borrower_, msg.sender, priceE6, debt, seized, returned, reserve);
        emit RouteUpdated(borrower_, 0, false);
    }

    /* ───────── Callback path ───────── */

    /// @notice Pays part of `borrower_`'s debt from their reserve. Valid but inapplicable callbacks are skipped with a
    ///         reason, never reverted, so the dashboard can tell a landed callback from a repaid debt.
    /// @return repaid_ True when debt was reduced.
    function autoRepay(address borrower_, uint256 oracleVersion_, bytes32 originTxHash_) external returns (bool repaid_) {
        if (msg.sender != receiver || receiver == address(0)) revert NotReceiver(msg.sender);
        (bool skip, SkipReason reason, uint256 priceE6, uint256 targetDebt) = _check(borrower_, oracleVersion_);
        if (skip) {
            emit CallbackSkipped(borrower_, originTxHash_, oracleVersion_, reason);
            return false;
        }
        _applyRepay(borrower_, oracleVersion_, originTxHash_, priceE6, targetDebt);
        return true;
    }

    /// @notice Same as `autoRepay`, for a callback that ReactiveRepay sent on a Chainlink round. The vault re-reads the
    ///         same Chainlink proxy: the round must still be the latest, the answer positive and under an hour old, the
    ///         price at or under the borrower's trigger, and the round newer than the borrower's last rule change.
    /// @param roundId_ The proxy round id, (phaseId << 64) | aggregator round id.
    function autoRepayFromFeed(address borrower_, uint256 roundId_, bytes32 originTxHash_) external returns (bool repaid_) {
        if (msg.sender != receiver || receiver == address(0)) revert NotReceiver(msg.sender);
        (bool skip, SkipReason reason, uint256 priceE6, uint256 targetDebt) = _checkFeed(borrower_, roundId_);
        if (skip) {
            emit CallbackSkipped(borrower_, originTxHash_, roundId_, reason);
            return false;
        }
        _applyRepay(borrower_, roundId_, originTxHash_, priceE6, targetDebt);
        return true;
    }

    /// @dev Chainlink checks, in the same spirit and order as `_check`; the first that fails is the skip reason.
    function _checkFeed(address borrower_, uint256 roundId_)
        internal
        view
        returns (bool skip_, SkipReason reason_, uint256 priceE6_, uint256 targetDebt_)
    {
        Position storage p = _positions[borrower_];
        skip_ = true;
        if (!p.open) return (true, SkipReason.NoPosition, 0, 0);
        if (!p.enabled) return (true, SkipReason.ProtectionDisabled, 0, 0);
        bool fresh;
        uint256 updatedAt;
        (fresh, reason_, priceE6_, updatedAt) = _feedRead(roundId_);
        if (!fresh) return (true, reason_, 0, 0);
        if (priceE6_ > p.triggerPriceE6) return (true, SkipReason.AboveTrigger, priceE6_, 0);
        if (paid[borrower_][roundId_]) return (true, SkipReason.AlreadyPaid, priceE6_, 0);
        if (updatedAt <= configuredAt[borrower_]) return (true, SkipReason.ConfiguredAfterRound, priceE6_, 0);
        targetDebt_ = Math.mulDiv(collateralValueE6(p.collateral, priceE6_), BPS, TARGET_BPS);
        if (p.debt <= targetDebt_) return (true, SkipReason.NothingToRepay, priceE6_, targetDebt_);
        if (p.reserve == 0) return (true, SkipReason.ReserveEmpty, priceE6_, targetDebt_);
        skip_ = false;
    }

    /// @dev Reads the Chainlink proxy: ok with the price, or the reason the round cannot be used.
    function _feedRead(uint256 roundId_) internal view returns (bool ok_, SkipReason reason_, uint256 priceE6_, uint256 updatedAt_) {
        if (address(feed) == address(0)) return (false, SkipReason.NoFeed, 0, 0);
        (uint80 roundId, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) return (false, SkipReason.InvalidFeedAnswer, 0, updatedAt);
        if (block.timestamp > updatedAt + FEED_FRESHNESS) return (false, SkipReason.StaleFeed, 0, updatedAt);
        if (uint256(roundId) != roundId_) return (false, SkipReason.NotLatestRound, 0, updatedAt);
        return (true, reason_, Math.mulDiv(uint256(answer), 1e6, 10 ** feed.decimals()), updatedAt);
    }

    /// @dev The vault's checks, in order. The first that fails is the skip reason.
    function _check(address borrower_, uint256 oracleVersion_)
        internal
        view
        returns (bool skip_, SkipReason reason_, uint256 priceE6_, uint256 targetDebt_)
    {
        Position storage p = _positions[borrower_];
        uint256 version;
        uint256 updatedAt;
        (priceE6_, version, updatedAt) = oracle.latest();
        skip_ = true;
        if (!p.open) reason_ = SkipReason.NoPosition;
        else if (!p.enabled) reason_ = SkipReason.ProtectionDisabled;
        else if (block.timestamp > updatedAt + PRICE_FRESHNESS) reason_ = SkipReason.StalePrice;
        else if (priceE6_ > p.triggerPriceE6) reason_ = SkipReason.AboveTrigger;
        else if (oracleVersion_ != version) reason_ = SkipReason.NotLatestVersion;
        else if (paid[borrower_][oracleVersion_]) reason_ = SkipReason.AlreadyPaid;
        else if (oracleVersion_ <= p.configVersion) reason_ = SkipReason.ConfiguredAfterVersion;
        else {
            targetDebt_ = Math.mulDiv(collateralValueE6(p.collateral, priceE6_), BPS, TARGET_BPS);
            if (p.debt <= targetDebt_) reason_ = SkipReason.NothingToRepay;
            else if (p.reserve == 0) reason_ = SkipReason.ReserveEmpty;
            else skip_ = false;
        }
    }

    /// @dev amount = min(debt − targetDebt, reserve, maxRepayAmount). Reserve moves back into lendable liquidity.
    function _applyRepay(
        address borrower_,
        uint256 oracleVersion_,
        bytes32 originTxHash_,
        uint256 priceE6_,
        uint256 targetDebt_
    ) internal {
        Position storage p = _positions[borrower_];
        uint256 debtBefore = p.debt;
        uint256 reserveBefore = p.reserve;
        uint256 amount = Math.min(Math.min(debtBefore - targetDebt_, reserveBefore), p.maxRepayAmount);
        p.debt = debtBefore - amount;
        p.reserve = reserveBefore - amount;
        totalReserves -= amount;
        liquidity += amount;
        paid[borrower_][oracleVersion_] = true;
        emit AutoRepaid(
            borrower_, originTxHash_, oracleVersion_, priceE6_, amount, debtBefore, p.debt, reserveBefore, p.reserve
        );
    }

    /* ───────── Views ───────── */

    function positionOf(address borrower_) external view returns (Position memory) {
        return _positions[borrower_];
    }

    function collateralValueE6(uint256 collateralAmount_, uint256 priceE6_) public pure returns (uint256) {
        return Math.mulDiv(collateralAmount_, priceE6_, 1e18);
    }

    /// @notice True when `liquidate` would succeed now.
    function isLiquidatable(address borrower_) external view returns (bool) {
        Position storage p = _positions[borrower_];
        if (!p.open || p.debt == 0) return false;
        (uint256 priceE6, , uint256 updatedAt) = oracle.latest();
        if (block.timestamp > updatedAt + PRICE_FRESHNESS) return false;
        return Math.mulDiv(collateralValueE6(p.collateral, priceE6), BPS, p.debt) < LIQUIDATION_BPS;
    }

    /// @return ratioBps_ Collateral ratio in basis points at the latest price, or type(uint256).max with no debt.
    function ratioBps(address borrower_) external view returns (uint256 ratioBps_) {
        Position storage p = _positions[borrower_];
        if (p.debt == 0) return type(uint256).max;
        return Math.mulDiv(collateralValueE6(p.collateral, oracle.priceE6()), BPS, p.debt);
    }
}
