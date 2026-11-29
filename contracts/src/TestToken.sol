// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

/// @title Test token for the xlmflow demo (mock collateral with 18 decimals, mUSD with 6).
/// @notice These tokens have no value. The owner mints freely; any wallet can `claim()` a fixed amount once per hour,
///         so anyone can open their own loan on the testnet deployment.
contract TestToken is ERC20, Ownable {
    uint256 public constant CLAIM_COOLDOWN = 1 hours;

    uint8 private immutable _DECIMALS;
    uint256 public immutable claimAmount;
    mapping(address => uint256) public lastClaim;

    event Claimed(address indexed to, uint256 amount);

    error ClaimTooSoon(uint256 nextClaimAt);
    error ClaimDisabled();

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 claimAmount_, address owner_)
        ERC20(name_, symbol_)
        Ownable(owner_)
    {
        _DECIMALS = decimals_;
        claimAmount = claimAmount_;
    }

    function decimals() public view override returns (uint8) {
        return _DECIMALS;
    }

    function mint(address to_, uint256 amount_) external onlyOwner {
        _mint(to_, amount_);
    }

    /// @notice Faucet: `claimAmount` to the caller, at most once per hour.
    function claim() external {
        if (claimAmount == 0) revert ClaimDisabled();
        uint256 last = lastClaim[msg.sender];
        if (last != 0 && block.timestamp < last + CLAIM_COOLDOWN) revert ClaimTooSoon(last + CLAIM_COOLDOWN);
        lastClaim[msg.sender] = block.timestamp;
        _mint(msg.sender, claimAmount);
        emit Claimed(msg.sender, claimAmount);
    }
}
