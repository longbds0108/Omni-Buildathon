// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { LendingVault } from "../src/LendingVault.sol";

/// @notice Opens a demo loan for the broadcasting wallet (the oracle must be under 15 minutes old). Defaults: 1 mCOL
///         against 1,000 mUSD, 300 mUSD reserve, 300 mUSD per repay, protection on at $1,350. PROTECT=false opens the
///         same loan with no reserve and no protection, for the side-by-side comparison.
contract DemoPosition is DeployStep {
    function run() external {
        string memory base = _read("base");
        LendingVault vault = LendingVault(vm.parseJsonAddress(base, ".vault"));
        IERC20 col = IERC20(vm.parseJsonAddress(base, ".collateral"));
        IERC20 musd = IERC20(vm.parseJsonAddress(base, ".musd"));
        bool protect = vm.envOr("PROTECT", true);

        vm.startBroadcast();
        col.approve(address(vault), type(uint256).max);
        musd.approve(address(vault), type(uint256).max);
        vault.openPosition(vm.envOr("COLLATERAL", uint256(1e18)), vm.envOr("DEBT", uint256(1_000e6)));
        if (protect) {
            vault.fundReserve(vm.envOr("RESERVE", uint256(300e6)));
            vault.configureProtection(vm.envOr("TRIGGER", uint256(1_350e6)), vm.envOr("LIMIT", uint256(300e6)), true);
        }
        vm.stopBroadcast();
    }
}
