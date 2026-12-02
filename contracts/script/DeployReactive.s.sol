// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { ReactiveRepay } from "../src/ReactiveRepay.sol";

/// @notice Step 2, Reactive Lasna: one reactive contract for every borrower of the vault, subscribed to the vault's rules,
///         the PriceOracle and (when DeployBase found one) the Chainlink ETH/USD aggregator.
contract DeployReactive is DeployStep {
    function run() external {
        _requireChain(vm.envOr("LASNA_CHAIN_ID", LASNA));
        _requireCode(SYSTEM_CONTRACT, "system contract");
        string memory base = _read("base");
        address oracle = vm.parseJsonAddress(base, ".oracle");
        address vault = vm.parseJsonAddress(base, ".vault");
        uint256 originChainId = vm.parseJsonUint(base, ".chainId");
        uint64 gasLimit = uint64(vm.envOr("CALLBACK_GAS_LIMIT", uint256(1_000_000)));
        // Chainlink ETH/USD aggregator and the proxy's phase id, read on Base Sepolia by DeployBase (zero: no feed).
        address aggregator = vm.parseJsonAddress(base, ".feedAggregator");
        uint16 phaseId = uint16(vm.parseJsonUint(base, ".feedPhaseId"));
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        ReactiveRepay reactive = new ReactiveRepay(originChainId, oracle, vault, originChainId, gasLimit, aggregator, phaseId);
        vm.stopBroadcast();

        string memory k = "lasna";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeUint(k, "callbackGasLimit", gasLimit);
        vm.serializeAddress(k, "feedAggregator", aggregator);
        string memory out = vm.serializeAddress(k, "reactiveRepay", address(reactive));
        vm.writeJson(out, _path("lasna"));
    }
}
