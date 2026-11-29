// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { PriceOracle } from "../src/PriceOracle.sol";

/// @notice PRICE_E6=1350000000 forge script script/PushPrice.s.sol --broadcast ...  (owner: any price; others: ±40%)
///         SYNC=1 forge script script/PushPrice.s.sol --broadcast ...                (anyone: copy Chainlink ETH/USD)
contract PushPrice is DeployStep {
    function run() external {
        PriceOracle oracle = PriceOracle(vm.parseJsonAddress(_read("base"), ".oracle"));
        vm.startBroadcast();
        if (vm.envOr("SYNC", false)) oracle.syncFromFeed();
        else if (msg.sender == oracle.owner()) oracle.setPrice(vm.envUint("PRICE_E6"));
        else oracle.pushPrice(vm.envUint("PRICE_E6"));
        vm.stopBroadcast();
    }
}
