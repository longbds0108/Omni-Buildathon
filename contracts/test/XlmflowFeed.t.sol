// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { TestToken } from "../src/TestToken.sol";
import { PriceOracle, IAggregatorV3 } from "../src/PriceOracle.sol";
import { LendingVault } from "../src/LendingVault.sol";
import { ReactiveRepay } from "../src/ReactiveRepay.sol";
import { RepayReceiver } from "../src/RepayReceiver.sol";
import { AaveProtector, IAaveV3Pool, IAaveOracle } from "../src/integrations/AaveProtector.sol";
import { MockSystemContract } from "../src/mocks/MockSystemContract.sol";
import { MockCallbackProxy } from "../src/mocks/MockCallbackProxy.sol";
import { MockChainlinkAggregator } from "../src/mocks/MockChainlinkAggregator.sol";
import { MockAavePool, MockVariableDebtToken } from "../src/mocks/MockAave.sol";

/// @notice ReactiveRepay's third source: Chainlink AnswerUpdated rounds, with no transaction from xlmflow. The vault
///         re-checks every Chainlink-sourced callback against the same proxy.
contract XlmflowFeedTest is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    uint256 constant BASE_SEPOLIA = 84532;
    uint256 constant E6 = 1e6;
    uint256 constant TRIGGER = 1_350 * E6;
    bytes32 constant PRICE_TOPIC = keccak256("PriceUpdated(uint256,uint256,uint256)");
    bytes32 constant ROUTE_TOPIC = keccak256("RouteUpdated(address,uint256,bool)");
    bytes32 constant ANSWER_TOPIC = keccak256("AnswerUpdated(int256,uint256,uint256)");
    bytes4 constant FEED_SELECTOR = bytes4(keccak256("executeRepayFromFeed(address,address[],uint256,bytes32)"));
    bytes4 constant ORACLE_SELECTOR = bytes4(keccak256("executeRepay(address,address[],uint256,bytes32)"));

    TestToken col;
    TestToken musd;
    MockChainlinkAggregator agg;
    PriceOracle oracle;
    LendingVault vault;
    ReactiveRepay reactive;
    RepayReceiver receiver;
    MockSystemContract sys;
    MockCallbackProxy proxy;
    address borrower = makeAddr("borrower");
    address other = makeAddr("other");
    uint256 delivered;
    uint256 nonce;

    function setUp() public {
        vm.warp(1_760_000_000);
        col = new TestToken("Mock Collateral", "mCOL", 18, 0, address(this));
        musd = new TestToken("Mock USD", "mUSD", 6, 0, address(this));
        agg = new MockChainlinkAggregator(1);
        oracle = new PriceOracle(address(this), IAggregatorV3(address(agg)));
        vault = new LendingVault(col, musd, oracle, address(this));
        vm.etch(SYSTEM, type(MockSystemContract).runtimeCode);
        sys = MockSystemContract(payable(SYSTEM));
        proxy = new MockCallbackProxy();
        reactive = new ReactiveRepay(BASE_SEPOLIA, address(oracle), address(vault), BASE_SEPOLIA, 1_000_000, address(agg), 1);
        receiver = new RepayReceiver(address(proxy), address(reactive), vault);
        vault.setReceiver(address(receiver));
        reactive.setRecipient(address(receiver));
        reactive.subscribe();
        musd.mint(address(this), 100_000 * E6);
        musd.approve(address(vault), type(uint256).max);
        vault.seedLiquidity(100_000 * E6);
        _fund(borrower);
        _fund(other);
        _oracle(1_800 * E6);
        _open(borrower, 1e18, 1_000 * E6, 150 * E6);
        _configure(borrower, TRIGGER, 120 * E6, true);
        vm.warp(block.timestamp + 1); // Chainlink rounds below come after the rule
    }

    /* ───────── helpers ───────── */

    function _fund(address who) internal {
        col.mint(who, 5e18);
        musd.mint(who, 2_000 * E6);
        vm.startPrank(who);
        col.approve(address(vault), type(uint256).max);
        musd.approve(address(vault), type(uint256).max);
        vm.stopPrank();
    }

    function _rec(Vm.Log memory l) internal returns (IReactive.LogRecord memory r) {
        r.chainId = BASE_SEPOLIA;
        r.contractAddress = l.emitter;
        r.topic0 = uint256(l.topics[0]);
        if (l.topics.length > 1) r.topic1 = uint256(l.topics[1]);
        if (l.topics.length > 2) r.topic2 = uint256(l.topics[2]);
        r.data = l.data;
        r.opCode = l.topics.length;
        r.txHash = uint256(keccak256(abi.encode("feed-tx", ++nonce)));
    }

    function _relay(Vm.Log[] memory logs) internal {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            bool route = l.emitter == address(vault) && l.topics[0] == ROUTE_TOPIC;
            bool price = l.emitter == address(oracle) && l.topics[0] == PRICE_TOPIC;
            bool answer = l.emitter == address(agg) && l.topics[0] == ANSWER_TOPIC;
            if (route || price || answer) sys.deliver(reactive, _rec(l));
        }
    }

    /// A Chainlink round, as the aggregator emits it; returns the log record without delivering it.
    function _roundLog(int256 answer) internal returns (IReactive.LogRecord memory) {
        vm.recordLogs();
        agg.transmit(answer);
        return _rec(vm.getRecordedLogs()[0]);
    }

    function _round(int256 answer) internal {
        sys.deliver(reactive, _roundLog(answer));
    }

    function _oracle(uint256 priceE6) internal {
        vm.recordLogs();
        oracle.setPrice(priceE6);
        _relay(vm.getRecordedLogs());
    }

    function _open(address who, uint256 c, uint256 d, uint256 r) internal {
        vm.startPrank(who);
        vault.openPosition(c, d);
        if (r > 0) vault.fundReserve(r);
        vm.stopPrank();
    }

    function _configure(address who, uint256 trigger, uint256 limit, bool enabled) internal {
        vm.recordLogs();
        vm.prank(who);
        vault.configureProtection(trigger, limit, enabled);
        _relay(vm.getRecordedLogs());
    }

    function _deliverNext() internal returns (bool ok) {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(delivered++);
        (ok,) = proxy.deliver(c.recipient, c.payload, address(reactive));
    }

    function _selector(uint256 i) internal view returns (bytes4 s) {
        bytes memory p = sys.callbackAt(i).payload;
        assembly {
            s := mload(add(p, 32))
        }
    }

    function _expectSkip(uint256 id, LendingVault.SkipReason reason) internal {
        vm.expectEmit(true, false, true, true, address(vault));
        emit LendingVault.CallbackSkipped(borrower, bytes32(0), id, reason);
    }

    function _debt(address who) internal view returns (uint256) {
        return vault.positionOf(who).debt;
    }

    /* ───────── ReactiveRepay: the Chainlink log ───────── */

    function test_ThreeSubscriptions() public view {
        assertEq(sys.subscriptionCount(), 3, "vault routes, oracle prices, Chainlink rounds");
        (address subscriber, uint256 chainId, address emitter, uint256 topic0) = sys.subscriptions(2);
        assertEq(subscriber, address(reactive));
        assertEq(chainId, BASE_SEPOLIA);
        assertEq(emitter, address(agg));
        assertEq(topic0, uint256(ANSWER_TOPIC));
    }

    function test_ChainlinkRoundRepaysWithNoTxFromUs() public {
        uint256 id = agg.proxyRoundId(1);
        IReactive.LogRecord memory log = _roundLog(1_300e8);
        vm.expectEmit(true, true, true, true, address(reactive));
        emit ReactiveRepay.RepayRequested(bytes32(log.txHash), id, borrower, 1_300 * E6, address(receiver));
        sys.deliver(reactive, log);
        assertEq(sys.callbackCount(), 1);
        assertEq(_selector(0), FEED_SELECTOR, "the payload names the Chainlink source");
        vm.expectEmit(true, true, true, true, address(vault));
        emit LendingVault.AutoRepaid(borrower, bytes32(log.txHash), id, 1_300 * E6, 120 * E6, 1_000 * E6, 880 * E6, 150 * E6, 30 * E6);
        assertTrue(_deliverNext());
        assertEq(_debt(borrower), 880 * E6);
        assertTrue(vault.paid(borrower, id));
        assertTrue(reactive.handledRound(id));
    }

    function test_ForeignFeedLogsIgnored() public {
        IReactive.LogRecord memory log = _roundLog(1_300e8);
        IReactive.LogRecord memory r = _copy(log);

        r.contractAddress = other; // wrong emitter
        sys.deliver(reactive, r);
        r = _copy(log);
        r.topic0 = uint256(PRICE_TOPIC); // wrong topic from the aggregator
        sys.deliver(reactive, r);
        r = _copy(log);
        r.opCode = 2; // wrong shape: AnswerUpdated is LOG3
        sys.deliver(reactive, r);
        r = _copy(log);
        r.data = abi.encode(uint256(1), uint256(2)); // wrong shape: 64 bytes instead of 32
        sys.deliver(reactive, r);
        r = _copy(log);
        r.chainId = 1; // wrong chain
        sys.deliver(reactive, r);
        r = _copy(log);
        r.topic2 = 1 << 64; // a round id that cannot be an aggregator round
        sys.deliver(reactive, r);
        assertEq(sys.callbackCount(), 0);

        sys.deliver(reactive, _copy(log));
        assertEq(sys.callbackCount(), 1, "the genuine log still works");
    }

    function _copy(IReactive.LogRecord memory l) internal pure returns (IReactive.LogRecord memory c) {
        c = IReactive.LogRecord(l.chainId, l.contractAddress, l.topic0, l.topic1, l.topic2, l.topic3, l.data, l.blockNumber, l.opCode, l.blockHash, l.txHash, l.logIndex);
    }

    function test_NonPositiveAnswerIgnored() public {
        _round(0);
        _round(-1);
        assertEq(sys.callbackCount(), 0);
        assertFalse(reactive.handledRound(agg.proxyRoundId(1)));
    }

    function test_DuplicateRoundIgnored() public {
        IReactive.LogRecord memory log = _roundLog(1_300e8);
        sys.deliver(reactive, log);
        sys.deliver(reactive, log);
        assertEq(sys.callbackCount(), 1);
    }

    function test_RoundAboveTriggerRequestsNothing() public {
        _round(1_400e8);
        assertEq(sys.callbackCount(), 0);
    }

    /* ───────── the vault re-checks the same source ───────── */

    function test_StaleFeedSkipped() public {
        _round(1_300e8);
        vm.warp(block.timestamp + 1 hours + 1);
        _expectSkip(agg.proxyRoundId(1), LendingVault.SkipReason.StaleFeed);
        _deliverNext();
        assertEq(_debt(borrower), 1_000 * E6);
    }

    function test_NotLatestRoundSkippedNewerRoundRepays() public {
        _round(1_300e8);
        _round(1_290e8);
        _expectSkip(agg.proxyRoundId(1), LendingVault.SkipReason.NotLatestRound);
        _deliverNext();
        assertEq(_debt(borrower), 1_000 * E6);
        _deliverNext();
        assertEq(_debt(borrower), 880 * E6);
    }

    function test_InvalidFeedAnswerSkipped() public {
        _round(1_300e8); // requested
        agg.transmit(0); // the feed then reports a non-positive answer (ignored by ReactiveRepay, seen by the vault)
        _expectSkip(agg.proxyRoundId(1), LendingVault.SkipReason.InvalidFeedAnswer);
        _deliverNext();
        assertEq(_debt(borrower), 1_000 * E6);
    }

    function test_RuleChangedAfterRoundSkipped() public {
        _round(1_300e8);
        vm.prank(borrower);
        vault.configureProtection(TRIGGER, 100 * E6, true); // same second as the round
        _expectSkip(agg.proxyRoundId(1), LendingVault.SkipReason.ConfiguredAfterRound);
        _deliverNext();
        assertEq(_debt(borrower), 1_000 * E6);
    }

    function test_NoFeedSkipped() public {
        PriceOracle bare = new PriceOracle(address(this), IAggregatorV3(address(0)));
        LendingVault v = new LendingVault(col, musd, bare, address(this));
        v.setReceiver(address(this));
        musd.mint(address(this), 10_000 * E6);
        musd.approve(address(v), type(uint256).max);
        v.seedLiquidity(10_000 * E6);
        bare.setPrice(1_800 * E6);
        vm.startPrank(other);
        col.approve(address(v), type(uint256).max);
        musd.approve(address(v), type(uint256).max);
        v.openPosition(1e18, 1_000 * E6);
        v.fundReserve(100 * E6);
        v.configureProtection(TRIGGER, 100 * E6, true);
        vm.stopPrank();
        vm.expectEmit(true, false, true, true, address(v));
        emit LendingVault.CallbackSkipped(other, bytes32(0), 1, LendingVault.SkipReason.NoFeed);
        assertFalse(v.autoRepayFromFeed(other, 1, bytes32(0)));
        assertEq(v.positionOf(other).debt, 1_000 * E6);
    }

    /// The same drop seen by Chainlink and by a stress push in the same window: the loan is repaid once, to 150%.
    function test_ChainlinkAndStressPushDoNotDoublePay() public {
        _configure(borrower, TRIGGER, 300 * E6, true); // limit above the gap
        vm.warp(block.timestamp + 1);
        _round(1_300e8); // callback 0, Chainlink source
        _oracle(1_300 * E6); // callback 1, oracle source
        assertEq(_selector(0), FEED_SELECTOR);
        assertEq(_selector(1), ORACLE_SELECTOR);
        _deliverNext();
        _deliverNext();
        // gap at $1,300: 1,000 − 866.666666 = 133.333334, repaid once
        assertEq(_debt(borrower), 866_666_666);
        assertEq(vault.positionOf(borrower).reserve, 150 * E6 - 133_333_334);
        assertEq(vault.ratioBps(borrower), 15_000);
    }

    function test_StressPushAndChainlinkReversedDoNotDoublePay() public {
        _configure(borrower, TRIGGER, 300 * E6, true);
        vm.warp(block.timestamp + 1);
        _oracle(1_300 * E6);
        _round(1_300e8);
        _deliverNext();
        _deliverNext();
        assertEq(_debt(borrower), 866_666_666);
    }

    function test_FeedBatchesSplitAtEightAndFitGasLimit() public {
        address[] memory bs = new address[](10);
        for (uint256 i; i < 10; ++i) {
            bs[i] = makeAddr(string(abi.encodePacked("feed-b", vm.toString(i))));
            _fund(bs[i]);
            _open(bs[i], 1e18, 1_000 * E6, 150 * E6);
            _configure(bs[i], TRIGGER, 120 * E6, true);
        }
        vm.warp(block.timestamp + 1);
        _round(1_300e8);
        assertEq(sys.callbackCount(), 2, "11 borrowers: 8 + 3");
        assertEq(_selector(0), FEED_SELECTOR);
        assertEq(_selector(1), FEED_SELECTOR);
        uint256 g = gasleft();
        assertTrue(_deliverNext());
        assertLt(g - gasleft(), 1_000_000, "8 Chainlink-sourced repays fit the callback gas limit");
        assertTrue(_deliverNext());
        for (uint256 i; i < 10; ++i) assertEq(_debt(bs[i]), 880 * E6);
        assertEq(_debt(borrower), 880 * E6);
    }

    function test_FeedPathRequiresReceiver() public {
        vm.expectRevert(abi.encodeWithSelector(LendingVault.NotReceiver.selector, address(this)));
        vault.autoRepayFromFeed(borrower, 1, bytes32(0));
    }

    /* ───────── Aave: the trigger is the price Aave uses ───────── */

    function test_AaveProtectorRepaysOnChainlinkRound() public {
        MockAavePool pool = new MockAavePool(IERC20(address(musd)));
        MockVariableDebtToken vdt = new MockVariableDebtToken(pool);
        AaveProtector prot =
            new AaveProtector(IAaveV3Pool(address(pool)), IERC20(address(musd)), IERC20(address(vdt)), IAaveOracle(address(pool)), oracle, 1.5e18, address(this));
        ReactiveRepay r2 = new ReactiveRepay(BASE_SEPOLIA, address(oracle), address(prot), BASE_SEPOLIA, 1_000_000, address(agg), 1);
        RepayReceiver rc2 = new RepayReceiver(address(proxy), address(r2), LendingVault(address(prot)));
        prot.setReceiver(address(rc2));
        r2.setRecipient(address(rc2));
        r2.subscribe();
        address aaveBorrower = makeAddr("aaveBorrower");
        pool.setPosition(aaveBorrower, 5_000e8, 3_269_230_769); // HF 1.30
        musd.mint(aaveBorrower, 1_000 * E6);
        vm.startPrank(aaveBorrower);
        musd.approve(address(prot), type(uint256).max);
        prot.fundReserve(1_000 * E6);
        vm.recordLogs();
        prot.configureProtection(1_700 * E6, 1_000 * E6, true);
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) if (logs[i].topics[0] == ROUTE_TOPIC) sys.deliver(r2, _rec(logs[i]));
        vm.warp(block.timestamp + 1);
        IReactive.LogRecord memory log = _roundLog(1_680e8);
        sys.deliver(r2, log);
        uint256 n = sys.callbackCount();
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(n - 1);
        assertEq(c.recipient, address(rc2));
        (bool ok,) = proxy.deliver(c.recipient, c.payload, address(r2));
        assertTrue(ok);
        assertEq(pool.debt(aaveBorrower), 3_269_230_769 - 435_897_436, "back to HF 1.5 on the round Aave prices with");
        assertTrue(prot.paid(aaveBorrower, agg.proxyRoundId(1)));
    }
}
