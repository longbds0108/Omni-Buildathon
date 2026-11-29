// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @title Reactive contract on Reactive Lasna: protection for every borrower of one vault.
/// @notice Two subscriptions on Base Sepolia:
///         - `RouteUpdated` from the LendingVault: it mirrors each borrower's trigger as they set it, change it, switch
///           it off, close or get liquidated. No redeploy is needed for a new borrower or a new trigger.
///         - `PriceUpdated` from the PriceOracle: for each new oracle version, every borrower whose trigger is at or
///           above the price gets an auto-repay, batched into callbacks of up to 8 borrowers.
/// @dev The vault re-checks everything before it moves funds, so this contract only decides who to call and when.
contract ReactiveRepay is AbstractReactive {
    uint256 public constant PRICE_UPDATED_TOPIC = uint256(keccak256("PriceUpdated(uint256,uint256,uint256)"));
    uint256 public constant ROUTE_UPDATED_TOPIC = uint256(keccak256("RouteUpdated(address,uint256,bool)"));
    uint256 public constant MAX_ROUTES = 32;
    uint256 public constant MAX_PER_CALLBACK = 8;

    address public immutable owner;
    uint256 public immutable originChainId;
    address public immutable oracle;
    address public immutable vault;
    uint256 public immutable destinationChainId;
    uint64 public immutable callbackGasLimit;

    address public recipient;
    bool public subscribed;
    /// @notice Oracle versions already handled: one decision per price update.
    mapping(uint256 => bool) public handled;
    /// @notice Mirrored trigger per active borrower (0 when inactive).
    mapping(address => uint256) public triggerOf;
    address[] internal _borrowers;
    mapping(address => uint256) internal _slot; // index + 1 in _borrowers

    event RecipientSet(address recipient);
    event Subscribed(uint256 originChainId, address emitter, uint256 topic0);
    event RouteSynced(address indexed borrower, uint256 triggerPriceE6, bool active);
    event RouteRejected(address indexed borrower, uint256 triggerPriceE6);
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
        uint64 callbackGasLimit_
    ) payable {
        if (oracle_ == address(0) || vault_ == address(0)) revert ZeroAddress();
        if (callbackGasLimit_ < 100_000) revert GasLimitTooLow(); // the network ignores callbacks under 100,000 gas
        owner = msg.sender;
        originChainId = originChainId_;
        oracle = oracle_;
        vault = vault_;
        destinationChainId = destinationChainId_;
        callbackGasLimit = callbackGasLimit_;
    }

    /// @notice Wires the RepayReceiver on Base Sepolia, once.
    function setRecipient(address recipient_) external onlyOwner {
        if (recipient_ == address(0)) revert ZeroAddress();
        if (recipient != address(0)) revert RecipientAlreadySet();
        recipient = recipient_;
        emit RecipientSet(recipient_);
    }

    /// @notice Registers both subscriptions, once, after wiring and funding.
    function subscribe() external onlyOwner {
        if (recipient == address(0)) revert RecipientNotSet();
        if (subscribed) revert AlreadySubscribed();
        subscribed = true;
        SYSTEM.subscribe(originChainId, vault, ROUTE_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit Subscribed(originChainId, vault, ROUTE_UPDATED_TOPIC);
        SYSTEM.subscribe(originChainId, oracle, PRICE_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit Subscribed(originChainId, oracle, PRICE_UPDATED_TOPIC);
    }

    /// @notice Called by the system contract for every subscribed log.
    /// @dev Logs that don't match are ignored rather than reverted: a reverted react() is still charged.
    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId != originChainId || log_.opCode != 2 || log_.data.length != 64) return;
        if (log_.contractAddress == vault && log_.topic0 == ROUTE_UPDATED_TOPIC) {
            (uint256 trigger, bool active) = abi.decode(log_.data, (uint256, bool));
            _syncRoute(address(uint160(log_.topic1)), trigger, active);
        } else if (log_.contractAddress == oracle && log_.topic0 == PRICE_UPDATED_TOPIC) {
            (uint256 priceE6,) = abi.decode(log_.data, (uint256, uint256));
            _onPrice(log_.topic1, priceE6, bytes32(log_.txHash));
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

    function _onPrice(uint256 version_, uint256 priceE6_, bytes32 originTxHash_) internal {
        address to = recipient;
        if (to == address(0) || priceE6_ == 0 || handled[version_]) return;
        handled[version_] = true; // one decision per oracle version

        uint256 n = _borrowers.length;
        address[] memory batch = new address[](MAX_PER_CALLBACK);
        uint256 k;
        for (uint256 i; i < n; ++i) {
            address b = _borrowers[i];
            if (priceE6_ > triggerOf[b]) continue; // above this borrower's trigger
            batch[k++] = b;
            emit RepayRequested(originTxHash_, version_, b, priceE6_, to);
            if (k == MAX_PER_CALLBACK) {
                _request(to, batch, k, version_, originTxHash_);
                k = 0;
            }
        }
        if (k > 0) _request(to, batch, k, version_, originTxHash_);
    }

    function _request(address to_, address[] memory batch_, uint256 k_, uint256 version_, bytes32 originTxHash_)
        internal
    {
        address[] memory borrowers = new address[](k_);
        for (uint256 i; i < k_; ++i) borrowers[i] = batch_[i];
        // The first argument is a placeholder: the callback proxy overwrites it with this contract's address.
        bytes memory payload = abi.encodeWithSignature(
            "executeRepay(address,address[],uint256,bytes32)", address(0), borrowers, version_, originTxHash_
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
