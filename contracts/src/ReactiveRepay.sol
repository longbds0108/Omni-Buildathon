// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @title Reactive contract on Reactive Lasna: protection for every borrower of one vault.
/// @notice Up to three subscriptions on Base Sepolia:
///         - `RouteUpdated` from the vault: it mirrors each borrower's trigger as they set it, change it, switch it off,
///           close or get liquidated. No redeploy is needed for a new borrower or a new trigger.
///         - `AnswerUpdated` from the Chainlink ETH/USD aggregator: every round the network publishes, with no
///           transaction from xlmflow. Callbacks go to `executeRepayFromFeed` with the proxy round id.
///         - `PriceUpdated` from the PriceOracle: stress prices pushed on demand (and syncs), as before. Callbacks go to
///           `executeRepay` with the oracle version.
///         For each new price, every borrower whose trigger is at or above it gets an auto-repay, batched into callbacks
///         of up to 8 borrowers. Each source is deduplicated on its own id: oracle version or Chainlink round.
/// @dev The vault re-checks everything against the same source before it moves funds, so this contract only decides who
///      to call and when. A Chainlink round id is converted to the proxy's id, (phaseId << 64) | aggregatorRoundId, so
///      every Chainlink id is at least 2^64 and can never collide with an oracle version.
contract ReactiveRepay is AbstractReactive {
    uint256 public constant PRICE_UPDATED_TOPIC = uint256(keccak256("PriceUpdated(uint256,uint256,uint256)"));
    uint256 public constant ROUTE_UPDATED_TOPIC = uint256(keccak256("RouteUpdated(address,uint256,bool)"));
    uint256 public constant ANSWER_UPDATED_TOPIC = uint256(keccak256("AnswerUpdated(int256,uint256,uint256)"));
    uint256 public constant FEED_DECIMALS = 8;
    uint256 public constant MAX_ROUTES = 32;
    uint256 public constant MAX_PER_CALLBACK = 8;

    address public immutable owner;
    uint256 public immutable originChainId;
    address public immutable oracle;
    address public immutable vault;
    uint256 public immutable destinationChainId;
    uint64 public immutable callbackGasLimit;
    /// @notice Chainlink aggregator behind the ETH/USD proxy (address(0): no Chainlink subscription).
    address public immutable feedAggregator;
    /// @notice The proxy's phase id for that aggregator: proxy round id = (phase << 64) | aggregator round id.
    uint16 public immutable feedPhaseId;

    address public recipient;
    bool public subscribed;
    /// @notice Oracle versions already handled: one decision per price update.
    mapping(uint256 => bool) public handled;
    /// @notice Chainlink proxy round ids already handled: one decision per round.
    mapping(uint256 => bool) public handledRound;
    /// @notice Mirrored trigger per active borrower (0 when inactive).
    mapping(address => uint256) public triggerOf;
    address[] internal _borrowers;
    mapping(address => uint256) internal _slot; // index + 1 in _borrowers

    event RecipientSet(address recipient);
    event Subscribed(uint256 originChainId, address emitter, uint256 topic0);
    event RouteSynced(address indexed borrower, uint256 triggerPriceE6, bool active);
    event RouteRejected(address indexed borrower, uint256 triggerPriceE6);
    /// @dev `oracleVersion` is the source's id: an oracle version, or a Chainlink proxy round id (always >= 2^64).
    event RepayRequested(
        bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient
    );

    error NotOwner();
    error ZeroAddress();
    error RecipientAlreadySet();
    error RecipientNotSet();
    error AlreadySubscribed();
    error GasLimitTooLow();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        uint256 originChainId_,
        address oracle_,
        address vault_,
        uint256 destinationChainId_,
        uint64 callbackGasLimit_,
        address feedAggregator_,
        uint16 feedPhaseId_
    ) payable {
        if (oracle_ == address(0) || vault_ == address(0)) revert ZeroAddress();
        if (callbackGasLimit_ < 100_000) revert GasLimitTooLow(); // the network ignores callbacks under 100,000 gas
        owner = msg.sender;
        originChainId = originChainId_;
        oracle = oracle_;
        vault = vault_;
        destinationChainId = destinationChainId_;
        callbackGasLimit = callbackGasLimit_;
        feedAggregator = feedAggregator_;
        feedPhaseId = feedPhaseId_;
    }

    /// @notice Wires the RepayReceiver on Base Sepolia, once.
    function setRecipient(address recipient_) external onlyOwner {
        if (recipient_ == address(0)) revert ZeroAddress();
        if (recipient != address(0)) revert RecipientAlreadySet();
        recipient = recipient_;
        emit RecipientSet(recipient_);
    }

    /// @notice Registers the subscriptions, once, after wiring and funding.
    function subscribe() external onlyOwner {
        if (recipient == address(0)) revert RecipientNotSet();
        if (subscribed) revert AlreadySubscribed();
        subscribed = true;
        SYSTEM.subscribe(originChainId, vault, ROUTE_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit Subscribed(originChainId, vault, ROUTE_UPDATED_TOPIC);
        SYSTEM.subscribe(originChainId, oracle, PRICE_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit Subscribed(originChainId, oracle, PRICE_UPDATED_TOPIC);
        if (feedAggregator != address(0)) {
            SYSTEM.subscribe(originChainId, feedAggregator, ANSWER_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
            emit Subscribed(originChainId, feedAggregator, ANSWER_UPDATED_TOPIC);
        }
    }

    /// @notice Called by the system contract for every subscribed log.
    /// @dev Logs that don't match are ignored rather than reverted: a reverted react() is still charged. Each emitter's
    ///      log is checked against its own shape: RouteUpdated and PriceUpdated are LOG2 with 64 bytes of data,
    ///      AnswerUpdated is LOG3 (answer, round id) with 32 bytes of data (updatedAt).
    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId != originChainId) return;
        address emitter = log_.contractAddress;
        if (emitter == vault) {
            if (log_.topic0 != ROUTE_UPDATED_TOPIC || log_.opCode != 2 || log_.data.length != 64) return;
            (uint256 trigger, bool active) = abi.decode(log_.data, (uint256, bool));
            _syncRoute(address(uint160(log_.topic1)), trigger, active);
        } else if (emitter == oracle) {
            if (log_.topic0 != PRICE_UPDATED_TOPIC || log_.opCode != 2 || log_.data.length != 64) return;
            if (handled[log_.topic1]) return; // one decision per oracle version
            handled[log_.topic1] = true;
            (uint256 priceE6,) = abi.decode(log_.data, (uint256, uint256));
            _onPrice(false, log_.topic1, priceE6, bytes32(log_.txHash));
        } else if (emitter == feedAggregator && emitter != address(0)) {
            if (log_.topic0 != ANSWER_UPDATED_TOPIC || log_.opCode != 3 || log_.data.length != 32) return;
            int256 answer = int256(log_.topic1);
            uint256 aggregatorRound = log_.topic2;
            if (answer <= 0 || aggregatorRound == 0 || aggregatorRound >= 1 << 64) return;
            uint256 roundId = (uint256(feedPhaseId) << 64) | aggregatorRound;
            if (handledRound[roundId]) return; // one decision per Chainlink round
            handledRound[roundId] = true;
            _onPrice(true, roundId, uint256(answer) / 10 ** (FEED_DECIMALS - 6), bytes32(log_.txHash));
        }
    }

    function _syncRoute(address borrower_, uint256 trigger_, bool active_) internal {
        uint256 slot = _slot[borrower_];
        if (active_ && trigger_ > 0) {
            if (slot == 0) {
                if (_borrowers.length >= MAX_ROUTES) {
                    emit RouteRejected(borrower_, trigger_);
                    return;
                }
                _borrowers.push(borrower_);
                _slot[borrower_] = _borrowers.length;
            }
            triggerOf[borrower_] = trigger_;
        } else {
            if (slot != 0) {
                address last = _borrowers[_borrowers.length - 1];
                _borrowers[slot - 1] = last;
                _slot[last] = slot;
                _borrowers.pop();
                delete _slot[borrower_];
            }
            delete triggerOf[borrower_];
            trigger_ = 0;
            active_ = false;
        }
        emit RouteSynced(borrower_, trigger_, active_);
    }

    /// @param fromFeed_ True for a Chainlink round (id = proxy round id), false for an oracle version.
    function _onPrice(bool fromFeed_, uint256 id_, uint256 priceE6_, bytes32 originTxHash_) internal {
        address to = recipient;
        if (to == address(0) || priceE6_ == 0) return;
        uint256 n = _borrowers.length;
        address[] memory batch = new address[](MAX_PER_CALLBACK);
        uint256 k;
        for (uint256 i; i < n; ++i) {
            address b = _borrowers[i];
            if (priceE6_ > triggerOf[b]) continue; // above this borrower's trigger
            batch[k++] = b;
            emit RepayRequested(originTxHash_, id_, b, priceE6_, to);
            if (k == MAX_PER_CALLBACK) {
                _request(fromFeed_, to, batch, k, id_, originTxHash_);
                k = 0;
            }
        }
        if (k > 0) _request(fromFeed_, to, batch, k, id_, originTxHash_);
    }

    function _request(bool fromFeed_, address to_, address[] memory batch_, uint256 k_, uint256 id_, bytes32 originTxHash_)
        internal
    {
        address[] memory borrowers = new address[](k_);
        for (uint256 i; i < k_; ++i) borrowers[i] = batch_[i];
        // The first argument is a placeholder: the callback proxy overwrites it with this contract's address. The function
        // names the source: executeRepay(…, oracleVersion, …) or executeRepayFromFeed(…, chainlinkRoundId, …).
        bytes memory payload = abi.encodeWithSignature(
            fromFeed_ ? "executeRepayFromFeed(address,address[],uint256,bytes32)" : "executeRepay(address,address[],uint256,bytes32)",
            address(0),
            borrowers,
            id_,
            originTxHash_
        );
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: destinationChainId, recipient: to_, gasLimit: callbackGasLimit, payload: payload
            })
        );
    }

    /// @notice Every borrower currently protected, with their mirrored trigger.
    function routes() external view returns (address[] memory borrowers_, uint256[] memory triggers_) {
        borrowers_ = _borrowers;
        triggers_ = new uint256[](borrowers_.length);
        for (uint256 i; i < borrowers_.length; ++i) triggers_[i] = triggerOf[borrowers_[i]];
    }

    function routeCount() external view returns (uint256) {
        return _borrowers.length;
    }

    /// @notice Pays any outstanding debt to the system contract from this contract's balance.
    function coverDebt() external {
        _coverDebt();
    }

    function withdraw(address payable to_, uint256 amount_) external onlyOwner {
        _pay(to_, amount_);
    }
}
