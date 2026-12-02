// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { TestToken } from "../src/TestToken.sol";
import { PriceOracle } from "../src/PriceOracle.sol";
import { LendingVault } from "../src/LendingVault.sol";

/// @notice Comparison fixture, Base Sepolia only: a second LendingVault with the same code, the same tokens and the
///         same PriceOracle as production, whose receiver is a polling keeper's wallet instead of the Reactive
///         callback receiver. Both arms of the comparison therefore run the exact same `autoRepay` policy on chain;
///         only the trigger path differs. The production vault and its callback permissions are not touched.
contract DeployKeeperFixture is DeployStep {
    function run() external {
        _requireChain(vm.envOr("BASE_CHAIN_ID", BASE_SEPOLIA));
        string memory base = _read("base");
        TestToken col = TestToken(vm.parseJsonAddress(base, ".collateral"));
        TestToken musd = TestToken(vm.parseJsonAddress(base, ".musd"));
        PriceOracle oracle = PriceOracle(vm.parseJsonAddress(base, ".oracle"));
        address keeper = vm.envOr("KEEPER", msg.sender);
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        LendingVault vault = new LendingVault(col, musd, oracle, msg.sender);
        musd.mint(msg.sender, 100_000e6);
        musd.approve(address(vault), 100_000e6);
        vault.seedLiquidity(100_000e6);
        vault.setReceiver(keeper);
        vm.stopBroadcast();

        string memory k = "keeper";
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "keeper", keeper);
        string memory out = vm.serializeAddress(k, "vault", address(vault));
        vm.writeJson(out, _path("keeper"));
    }
}
