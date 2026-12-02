// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title Minimal stand-in for an Aave V3 market, for tests only.
/// @dev Tracks one variable debt in the debt asset and a collateral value in base currency (8 decimals, like Aave) per
///      user. Health factor = collateral × liquidation threshold / debt, as Aave computes it.
contract MockAavePool {
    IERC20 public immutable debtAsset;
    uint256 public constant LT = 8_500; // 85%
    uint256 public constant PRICE = 1e8; // debt asset at $1, 8 decimals
    mapping(address => uint256) public collateralBase;
    mapping(address => uint256) public debt; // debt-asset units

    constructor(IERC20 debtAsset_) {
        debtAsset = debtAsset_;
    }

    function setPosition(address user, uint256 collateralBase_, uint256 debt_) external {
        collateralBase[user] = collateralBase_;
        debt[user] = debt_;
    }

    function repay(address asset, uint256 amount, uint256, address onBehalfOf) external returns (uint256 paid) {
        require(asset == address(debtAsset), "asset");
        paid = amount < debt[onBehalfOf] ? amount : debt[onBehalfOf];
        debtAsset.transferFrom(msg.sender, address(this), paid);
        debt[onBehalfOf] -= paid;
    }

    function getUserAccountData(address user) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        uint256 debtBase = debt[user] * PRICE / 1e6;
        uint256 hf = debtBase == 0 ? type(uint256).max : collateralBase[user] * LT * 1e18 / (10_000 * debtBase);
        return (collateralBase[user], debtBase, 0, LT, 8_000, hf);
    }

    function getAssetPrice(address) external pure returns (uint256) {
        return PRICE;
    }
}

/// @dev The variable debt token view the adapter reads.
contract MockVariableDebtToken {
    MockAavePool public immutable pool;

    constructor(MockAavePool pool_) {
        pool = pool_;
    }

    function balanceOf(address user) external view returns (uint256) {
        return pool.debt(user);
    }
}
