// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { PriceOracle } from "../src/PriceOracle.sol";
import { LendingVault } from "../src/LendingVault.sol";
import { ReactiveRepay } from "../src/ReactiveRepay.sol";
import { RepayReceiver } from "../src/RepayReceiver.sol";
import { AaveProtector, IAaveV3Pool, IAaveOracle } from "../src/integrations/AaveProtector.sol";

/// @notice Aave V3 fixture on Base Sepolia + Lasna, in four steps like the main deploy (STEP=1..4):
///   1. Base:  AaveProtector on the official Aave V3 Base Sepolia market (USDC debt), trigger = xlmflow PriceOracle.
///   2. Lasna: a second ReactiveRepay (same code) whose "vault" is the AaveProtector.
///   3. Base:  a RepayReceiver (same code) pointed at the AaveProtector; registered; callback gas funded.
///   4. Lasna: set the recipient, fund reactive gas, subscribe.
/// Addresses come from bgd-labs/aave-address-book, src/AaveV3BaseSepolia.sol.
contract DeployAave is DeployStep {
    address internal constant POOL = 0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27;
    address internal constant AAVE_ORACLE = 0x943b0dE18d4abf4eF02A85912F8fc07684C141dF;
    address internal constant USDC = 0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f;
    address internal constant USDC_VARIABLE_DEBT = 0xFB3e85601b7fEb3691bbb8779Ef0E1069E347204;

    function run() external {
        uint256 step = vm.envUint("STEP");
        if (step == 1) _protector();
        else if (step == 2) _reactive();
        else if (step == 3) _receiver();
        else if (step == 4) _wire();
        else revert("STEP must be 1..4");
    }

    function _protector() internal {
        _requireChain(BASE_SEPOLIA);
        _requireCode(POOL, "Aave V3 pool");
        PriceOracle oracle = PriceOracle(vm.parseJsonAddress(_read("base"), ".oracle"));
        uint256 deployBlock = block.number;
        vm.startBroadcast();
        AaveProtector p = new AaveProtector(
            IAaveV3Pool(POOL), IERC20(USDC), IERC20(USDC_VARIABLE_DEBT), IAaveOracle(AAVE_ORACLE), oracle, vm.envOr("TARGET_HF", uint256(1.5e18)), msg.sender
        );
        vm.stopBroadcast();
        string memory k = "aave";
        vm.serializeUint(k, "baseDeployBlock", deployBlock);
        vm.serializeAddress(k, "pool", POOL);
        vm.serializeAddress(k, "aaveOracle", AAVE_ORACLE);
        vm.serializeAddress(k, "usdc", USDC);
        vm.serializeAddress(k, "usdcVariableDebt", USDC_VARIABLE_DEBT);
        vm.serializeAddress(k, "oracle", address(oracle));
        vm.serializeAddress(k, "reactiveRepay", address(0)); // filled by step 2
        vm.serializeAddress(k, "receiver", address(0)); // filled by step 3
        vm.serializeUint(k, "lasnaDeployBlock", 0);
        vm.writeJson(vm.serializeAddress(k, "protector", address(p)), _path("aave"));
    }

    function _reactive() internal {
        _requireChain(LASNA);
        string memory a = _read("aave");
        uint256 deployBlock = block.number;
        vm.startBroadcast();
        string memory b = _read("base");
        ReactiveRepay r = new ReactiveRepay(
            BASE_SEPOLIA,
            vm.parseJsonAddress(a, ".oracle"),
            vm.parseJsonAddress(a, ".protector"),
            BASE_SEPOLIA,
            1_000_000,
            vm.parseJsonAddress(b, ".feedAggregator"),
            uint16(vm.parseJsonUint(b, ".feedPhaseId"))
        );
        vm.stopBroadcast();
        vm.writeJson(_q(address(r)), _path("aave"), ".reactiveRepay");
        vm.writeJson(vm.toString(deployBlock), _path("aave"), ".lasnaDeployBlock");
    }

    function _receiver() internal {
        _requireChain(BASE_SEPOLIA);
        string memory a = _read("aave");
        AaveProtector p = AaveProtector(vm.parseJsonAddress(a, ".protector"));
        vm.startBroadcast();
        RepayReceiver rc = new RepayReceiver(BASE_SEPOLIA_CALLBACK_PROXY, vm.parseJsonAddress(a, ".reactiveRepay"), LendingVault(address(p)));
        p.setReceiver(address(rc));
        (bool ok,) = BASE_SEPOLIA_CALLBACK_PROXY.call{ value: vm.envOr("RECEIVER_FUNDING_WEI", uint256(0.0005 ether)) }(
            abi.encodeWithSignature("depositTo(address)", address(rc))
        );
        require(ok, "depositTo on the callback proxy failed");
        vm.stopBroadcast();
        vm.writeJson(_q(address(rc)), _path("aave"), ".receiver");
    }

    function _q(address a) internal pure returns (string memory) {
        return string.concat("\"", vm.toString(a), "\"");
    }

    function _wire() internal {
        _requireChain(LASNA);
        string memory a = _read("aave");
        ReactiveRepay r = ReactiveRepay(payable(vm.parseJsonAddress(a, ".reactiveRepay")));
        vm.startBroadcast();
        r.setRecipient(vm.parseJsonAddress(a, ".receiver"));
        (bool ok,) = SYSTEM_CONTRACT.call{ value: vm.envOr("REACTIVE_FUNDING_WEI", uint256(0.2 ether)) }(
            abi.encodeWithSignature("depositTo(address)", address(r))
        );
        require(ok, "depositTo on the system contract failed");
        r.subscribe();
        vm.stopBroadcast();
    }
}
