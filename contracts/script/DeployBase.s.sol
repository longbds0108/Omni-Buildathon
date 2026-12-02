// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { DeployStep } from "./Base.s.sol";
import { TestToken } from "../src/TestToken.sol";
import { PriceOracle, IAggregatorV3 } from "../src/PriceOracle.sol";
import { LendingVault } from "../src/LendingVault.sol";

interface IChainlinkProxy {
    function aggregator() external view returns (address);
    function phaseId() external view returns (uint16);
    function decimals() external view returns (uint8);
}

/// @notice Step 1, Base Sepolia: faucet tokens, the oracle on Chainlink ETH/USD, the vault with 100,000 mUSD of
///         liquidity, and two funded demo wallets (one will be protected, one not).
contract DeployBase is DeployStep {
    /// Chainlink ETH/USD on Base Sepolia.
    address internal constant ETH_USD_FEED = 0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1;

    function run() external {
        _requireChain(vm.envOr("BASE_CHAIN_ID", BASE_SEPOLIA));
        address deployer = msg.sender;
        address protectedDemo = vm.envOr("DEMO_BORROWER", deployer);
        address unprotectedDemo = vm.envOr("DEMO_UNPROTECTED", address(0));
        address feed = vm.envOr("PRICE_FEED", block.chainid == BASE_SEPOLIA ? ETH_USD_FEED : address(0));
        address aggregator;
        uint16 phaseId;
        if (feed != address(0)) {
            _requireCode(feed, "price feed");
            // ReactiveRepay subscribes to the aggregator's AnswerUpdated and converts its round id with the proxy's phase.
            require(IChainlinkProxy(feed).decimals() == 8, "feed must have 8 decimals");
            aggregator = IChainlinkProxy(feed).aggregator();
            phaseId = IChainlinkProxy(feed).phaseId();
            _requireCode(aggregator, "feed aggregator");
        }
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        TestToken col = new TestToken("xlmflow Mock Collateral", "mCOL", 18, 2e18, deployer);
        TestToken musd = new TestToken("xlmflow Mock USD", "mUSD", 6, 2_000e6, deployer);
        PriceOracle oracle = new PriceOracle(deployer, IAggregatorV3(feed));
        LendingVault vault = new LendingVault(col, musd, oracle, deployer);

        musd.mint(deployer, 100_000e6);
        musd.approve(address(vault), 100_000e6);
        vault.seedLiquidity(100_000e6);
        col.mint(protectedDemo, 5e18);
        musd.mint(protectedDemo, 3_000e6);
        if (unprotectedDemo != address(0)) {
            col.mint(unprotectedDemo, 5e18);
            musd.mint(unprotectedDemo, 1_000e6);
        }
        if (feed != address(0)) oracle.syncFromFeed();
        else oracle.setPrice(1_800e6);
        vm.stopBroadcast();

        string memory k = "base";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "operator", deployer);
        vm.serializeAddress(k, "borrower", protectedDemo);
        vm.serializeAddress(k, "unprotected", unprotectedDemo);
        vm.serializeAddress(k, "priceFeed", feed);
        vm.serializeAddress(k, "feedAggregator", aggregator);
        vm.serializeUint(k, "feedPhaseId", phaseId);
        vm.serializeAddress(k, "collateral", address(col));
        vm.serializeAddress(k, "musd", address(musd));
        vm.serializeAddress(k, "oracle", address(oracle));
        string memory out = vm.serializeAddress(k, "vault", address(vault));
        vm.writeJson(out, _path("base"));
    }
}
