// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { LendingVault } from "./LendingVault.sol";

/// @title Callback receiver on Base Sepolia.
/// @notice Accepts `executeRepay` only from the Base Sepolia callback proxy and only when the injected first argument
///         is the ReactiveRepay contract on Lasna. It asks the vault to auto-repay each borrower in the batch; one
///         borrower can never block the others.
contract RepayReceiver is AbstractCallback {
    uint256 public constant MAX_BATCH = 8;

    LendingVault public immutable vault;
    address public immutable owner;

    event RepayCallback(
        address indexed reactiveSender, uint256 indexed oracleVersion, bytes32 indexed originTxHash, address borrower, bool repaid
    );
    event RepayCallbackFailed(uint256 indexed oracleVersion, address indexed borrower);

    error NotOwner();
    error BatchTooLarge(uint256 size);

    constructor(address callbackProxy_, address reactiveRepay_, LendingVault vault_)
        payable
        AbstractCallback(IPayable(payable(callbackProxy_)), reactiveRepay_)
    {
        vault = vault_;
        owner = msg.sender;
    }

    /// @param reactiveSender_ Injected by the callback proxy: the reactive contract that requested this callback.
    function executeRepay(address reactiveSender_, address[] calldata borrowers_, uint256 oracleVersion_, bytes32 originTxHash_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactiveSender_)
    {
        if (borrowers_.length > MAX_BATCH) revert BatchTooLarge(borrowers_.length);
        for (uint256 i; i < borrowers_.length; ++i) {
            try vault.autoRepay(borrowers_[i], oracleVersion_, originTxHash_) returns (bool repaid) {
                emit RepayCallback(reactiveSender_, oracleVersion_, originTxHash_, borrowers_[i], repaid);
            } catch {
                emit RepayCallbackFailed(oracleVersion_, borrowers_[i]);
            }
        }
    }

    /// @notice Same as `executeRepay`, for a callback ReactiveRepay sent on a Chainlink round: `roundId_` is the proxy
    ///         round id, and the vault re-checks it against the Chainlink proxy.
    function executeRepayFromFeed(address reactiveSender_, address[] calldata borrowers_, uint256 roundId_, bytes32 originTxHash_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactiveSender_)
    {
        if (borrowers_.length > MAX_BATCH) revert BatchTooLarge(borrowers_.length);
        for (uint256 i; i < borrowers_.length; ++i) {
            try vault.autoRepayFromFeed(borrowers_[i], roundId_, originTxHash_) returns (bool repaid) {
                emit RepayCallback(reactiveSender_, roundId_, originTxHash_, borrowers_[i], repaid);
            } catch {
                emit RepayCallbackFailed(roundId_, borrowers_[i]);
            }
        }
    }

    /// @notice Pays any outstanding debt to the callback proxy from this contract's balance.
    function coverDebt() external {
        _coverDebt();
    }

    function withdraw(address payable to_, uint256 amount_) external {
        if (msg.sender != owner) revert NotOwner();
        _pay(to_, amount_);
    }
}
