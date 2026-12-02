// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { TestToken } from "../src/TestToken.sol";
import { PriceOracle, IAggregatorV3 } from "../src/PriceOracle.sol";
import { LendingVault } from "../src/LendingVault.sol";
import { ReactiveRepay } from "../src/ReactiveRepay.sol";
import { RepayReceiver } from "../src/RepayReceiver.sol";
import { MockSystemContract } from "../src/mocks/MockSystemContract.sol";
import { MockCallbackProxy } from "../src/mocks/MockCallbackProxy.sol";
import { MockPriceFeed } from "../src/mocks/MockPriceFeed.sol";

/// @notice The whole loop on one EVM: oracle and vault logs → (mock system) → ReactiveRepay → (mock proxy) → receiver
///         → vault. `_relay` hands every subscribed log to the reactive contract, as Reactive Network does.
contract XlmflowTest is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    uint256 constant BASE_SEPOLIA = 84532;
    uint256 constant E6 = 1e6;
    uint256 constant TRIGGER = 1_350 * E6;
    bytes32 constant PRICE_TOPIC = keccak256("PriceUpdated(uint256,uint256,uint256)");
    bytes32 constant ROUTE_TOPIC = keccak256("RouteUpdated(address,uint256,bool)");

    TestToken col;
    TestToken musd;
    MockPriceFeed feed;
    PriceOracle oracle;
    LendingVault vault;
    ReactiveRepay reactive;
    RepayReceiver receiver;
    MockSystemContract sys;
    MockCallbackProxy proxy;

    address borrower = makeAddr("borrower");
    address other = makeAddr("other");
    address liquidator = makeAddr("liquidator");
    uint256 delivered; // callbacks already handed to the proxy
    uint256 txNonce;

    function setUp() public {
        vm.warp(1_760_000_000);
        feed = new MockPriceFeed();
        feed.set(1_800e8, block.timestamp);
        col = new TestToken("Mock Collateral", "mCOL", 18, 2e18, address(this));
        musd = new TestToken("Mock USD", "mUSD", 6, 2_000 * E6, address(this));
        oracle = new PriceOracle(address(this), IAggregatorV3(address(feed)));
        vault = new LendingVault(col, musd, oracle, address(this));

        vm.etch(SYSTEM, type(MockSystemContract).runtimeCode);
        sys = MockSystemContract(payable(SYSTEM));
        proxy = new MockCallbackProxy();

        reactive = new ReactiveRepay(BASE_SEPOLIA, address(oracle), address(vault), BASE_SEPOLIA, 1_000_000, address(0), 0);
        receiver = new RepayReceiver(address(proxy), address(reactive), vault);
        vault.setReceiver(address(receiver));
        reactive.setRecipient(address(receiver));
        reactive.subscribe();

        musd.mint(address(this), 100_000 * E6);
        musd.approve(address(vault), type(uint256).max);
        vault.seedLiquidity(100_000 * E6);
        _fund(borrower);
        _fund(other);
        _fund(liquidator);
    }

    /* ───────── helpers ───────── */

    function _fund(address who) internal {
        col.mint(who, 5e18);
        musd.mint(who, 1_000 * E6);
        vm.startPrank(who);
        col.approve(address(vault), type(uint256).max);
        musd.approve(address(vault), type(uint256).max);
        vm.stopPrank();
    }

    /// A Base Sepolia log exactly as the system contract hands it to react().
    function _rec(Vm.Log memory l) internal returns (IReactive.LogRecord memory r) {
        r.chainId = BASE_SEPOLIA;
        r.contractAddress = l.emitter;
        r.topic0 = uint256(l.topics[0]);
        if (l.topics.length > 1) r.topic1 = uint256(l.topics[1]);
        if (l.topics.length > 2) r.topic2 = uint256(l.topics[2]);
        if (l.topics.length > 3) r.topic3 = uint256(l.topics[3]);
        r.data = l.data;
        r.blockNumber = block.number;
        r.opCode = l.topics.length;
        r.blockHash = uint256(blockhash(block.number));
        r.txHash = uint256(keccak256(abi.encode("tx", ++txNonce)));
    }

    /// Delivers every subscribed log (oracle PriceUpdated, vault RouteUpdated) from `logs` to ReactiveRepay.
    function _relay(Vm.Log[] memory logs) internal {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            bool priceLog = l.emitter == address(oracle) && l.topics[0] == PRICE_TOPIC;
            bool routeLog = l.emitter == address(vault) && l.topics[0] == ROUTE_TOPIC;
            if (priceLog || routeLog) _react(_rec(l));
        }
    }

    /// Posts a price and returns its log, not yet delivered.
    function _price(uint256 priceE6) internal returns (IReactive.LogRecord memory) {
        vm.recordLogs();
        oracle.setPrice(priceE6);
        return _rec(vm.getRecordedLogs()[0]);
    }

    function _react(IReactive.LogRecord memory log) internal {
        sys.deliver(reactive, log);
    }

    /// Hands the next requested callback to the proxy, which injects ReactiveRepay's address.
    function _deliverNext() internal returns (bool ok) {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(delivered++);
        assertEq(c.chainId, BASE_SEPOLIA);
        assertEq(c.recipient, address(receiver));
        assertGe(c.gasLimit, 100_000);
        (ok,) = proxy.deliver(c.recipient, c.payload, address(reactive));
    }

    function _priceAndRun(uint256 priceE6) internal {
        _react(_price(priceE6));
    }

    function _configure(address who, uint256 trigger, uint256 limit, bool enabled) internal {
        vm.recordLogs();
        vm.prank(who);
        vault.configureProtection(trigger, limit, enabled);
        _relay(vm.getRecordedLogs());
    }

    function _open(address who, uint256 colAmount, uint256 debt, uint256 reserve) internal {
        vm.startPrank(who);
        vault.openPosition(colAmount, debt);
        if (reserve > 0) vault.fundReserve(reserve);
        vm.stopPrank();
    }

    /// Setup of the acceptance scenario: $1,800, 1 mCOL, 1,000 mUSD, 150 reserve, 120 limit, protection on.
    function _setup() internal {
        _priceAndRun(1_800 * E6);
        _open(borrower, 1e18, 1_000 * E6, 150 * E6);
        _configure(borrower, TRIGGER, 120 * E6, true);
    }

    /// Borrowers named in a requested callback.
    function _batchOf(uint256 i) internal view returns (address[] memory borrowers) {
        bytes memory p = sys.callbackAt(i).payload;
        bytes memory args = new bytes(p.length - 4);
        for (uint256 j; j < args.length; ++j) args[j] = p[j + 4];
        (, borrowers,,) = abi.decode(args, (address, address[], uint256, bytes32));
    }

    function _pos() internal view returns (LendingVault.Position memory) {
        return vault.positionOf(borrower);
    }

    function _assertBooks() internal view {
        assertEq(musd.balanceOf(address(vault)), vault.liquidity() + vault.totalReserves(), "vault books");
    }

    /* ───────── acceptance scenario ───────── */

    function test_AcceptanceScenario() public {
        _setup();
        assertEq(vault.ratioBps(borrower), 18_000);
        assertEq(_pos().reserve, 150 * E6);
        assertEq(sys.subscriptionCount(), 2, "vault routes + oracle prices");
        assertEq(reactive.triggerOf(borrower), TRIGGER, "route mirrored from the vault");

        _priceAndRun(1_400 * E6);
        assertEq(vault.ratioBps(borrower), 14_000);
        assertEq(_pos().debt, 1_000 * E6);
        assertEq(sys.callbackCount(), 0, "no request above the trigger");

        IReactive.LogRecord memory log = _price(1_350 * E6);
        vm.expectEmit(true, true, true, true, address(reactive));
        emit ReactiveRepay.RepayRequested(bytes32(log.txHash), 3, borrower, 1_350 * E6, address(receiver));
        _react(log);
        assertEq(sys.callbackCount(), 1);

        vm.expectEmit(true, true, true, true, address(vault));
        emit LendingVault.AutoRepaid(
            borrower, bytes32(log.txHash), 3, 1_350 * E6, 100 * E6, 1_000 * E6, 900 * E6, 150 * E6, 50 * E6
        );
        assertTrue(_deliverNext());
        assertEq(_pos().debt, 900 * E6);
        assertEq(_pos().reserve, 50 * E6);
        assertEq(vault.ratioBps(borrower), 15_000);
        assertTrue(vault.paid(borrower, 3));
        _assertBooks();
    }

    /* ───────── trigger and route validation ───────── */

    function test_TriggerBoundary() public {
        _setup();
        _priceAndRun(TRIGGER + 1);
        assertEq(sys.callbackCount(), 0, "one micro-dollar above: no request");
        _priceAndRun(TRIGGER);
        assertEq(sys.callbackCount(), 1, "at the trigger: request");
        _priceAndRun(TRIGGER - 1);
        assertEq(sys.callbackCount(), 2, "below the trigger: request");
    }

    function test_ReactIgnoresForeignLogs() public {
        _setup();
        IReactive.LogRecord memory log = _price(1_300 * E6);

        IReactive.LogRecord memory wrongChain = log;
        wrongChain.chainId = 11155111;
        _react(wrongChain);
        IReactive.LogRecord memory wrongOracle = _clone(log);
        wrongOracle.contractAddress = other;
        _react(wrongOracle);
        IReactive.LogRecord memory wrongTopic = _clone(log);
        wrongTopic.topic0 = uint256(keccak256("Transfer(address,address,uint256)"));
        _react(wrongTopic);
        IReactive.LogRecord memory wrongShape = _clone(log);
        wrongShape.opCode = 3;
        _react(wrongShape);
        IReactive.LogRecord memory shortData = _clone(log);
        shortData.data = abi.encode(uint256(1_300 * E6));
        _react(shortData);
        assertEq(sys.callbackCount(), 0);

        log.chainId = BASE_SEPOLIA;
        _react(_clone(log));
        assertEq(sys.callbackCount(), 1, "the genuine log still works");
    }

    function _clone(IReactive.LogRecord memory l) internal pure returns (IReactive.LogRecord memory c) {
        c = IReactive.LogRecord(
            BASE_SEPOLIA, l.contractAddress, l.topic0, l.topic1, l.topic2, l.topic3, l.data, l.blockNumber, l.opCode,
            l.blockHash, l.txHash, l.logIndex
        );
    }

    function test_ReactOnlySystem() public {
        IReactive.LogRecord memory log = _price(1_300 * E6);
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, other, SYSTEM));
        reactive.react(log);
    }

    function test_DuplicateRequestIgnored() public {
        _setup();
        IReactive.LogRecord memory log = _price(1_300 * E6);
        _react(log);
        _react(log);
        assertEq(sys.callbackCount(), 1);
    }

    function test_WiringIsOneShot() public {
        vm.expectRevert(ReactiveRepay.RecipientAlreadySet.selector);
        reactive.setRecipient(other);
        vm.expectRevert(ReactiveRepay.AlreadySubscribed.selector);
        reactive.subscribe();
        vm.expectRevert(LendingVault.ReceiverAlreadySet.selector);
        vault.setReceiver(other);
        vm.prank(other);
        vm.expectRevert(ReactiveRepay.NotOwner.selector);
        reactive.withdraw(payable(other), 0);
    }

    /* ───────── callback authentication ───────── */

    function test_ReceiverRejectsWrongProxy() public {
        _setup();
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, other, address(proxy)));
        receiver.executeRepay(address(reactive), new address[](0), 1, bytes32(0));
    }

    function test_ReceiverRejectsWrongInjectedSender() public {
        _setup();
        _priceAndRun(1_300 * E6);
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(0);
        (bool ok, bytes memory ret) = proxy.deliver(c.recipient, c.payload, other);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, other, address(reactive)));
        assertEq(_pos().debt, 1_000 * E6);
    }

    function test_VaultOnlyReceiver() public {
        _setup();
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.NotReceiver.selector, other));
        vault.autoRepay(borrower, 1, bytes32(0));
    }

    /* ───────── vault guards ───────── */

    function _expectSkip(uint256 version, LendingVault.SkipReason reason) internal {
        vm.expectEmit(true, false, true, true, address(vault));
        emit LendingVault.CallbackSkipped(borrower, bytes32(0), version, reason);
    }

    function test_DuplicateCallbackSkipped() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(0);
        proxy.deliver(c.recipient, c.payload, address(reactive));
        uint256 debt = _pos().debt;
        _expectSkip(2, LendingVault.SkipReason.AlreadyPaid);
        proxy.deliver(c.recipient, c.payload, address(reactive));
        assertEq(_pos().debt, debt);
    }

    function test_OutOfOrderCallbackSkipped() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2
        _priceAndRun(1_250 * E6); // v3
        _expectSkip(2, LendingVault.SkipReason.NotLatestVersion);
        _deliverNext();
        assertEq(_pos().debt, 1_000 * E6, "late callback leaves debt alone");
        _deliverNext();
        assertLt(_pos().debt, 1_000 * E6, "latest callback repays");
    }

    function test_StalePriceSkipped() public {
        _setup();
        _priceAndRun(1_300 * E6);
        vm.warp(block.timestamp + 15 minutes + 1);
        _expectSkip(2, LendingVault.SkipReason.StalePrice);
        _deliverNext();
        assertEq(_pos().debt, 1_000 * E6);
    }

    function test_ProtectionDisabledSkipped() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2 requested while protection is on
        vm.prank(borrower);
        vault.configureProtection(TRIGGER, 120 * E6, false);
        _expectSkip(2, LendingVault.SkipReason.ProtectionDisabled);
        _deliverNext();
    }

    /// The route lags the vault (RouteUpdated not delivered yet): the vault's own trigger still decides.
    function test_VaultTriggerHasFinalSay() public {
        _setup();
        vm.prank(borrower);
        vault.configureProtection(1_200 * E6, 120 * E6, true); // not relayed: the route still says $1,350
        _priceAndRun(1_300 * E6);
        assertEq(sys.callbackCount(), 1);
        _expectSkip(2, LendingVault.SkipReason.AboveTrigger);
        _deliverNext();
        assertEq(_pos().debt, 1_000 * E6);
    }

    function test_ReconfigureInvalidatesPendingCallback() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2 requested
        vm.prank(borrower);
        vault.configureProtection(TRIGGER, 100 * E6, true); // configVersion = 2
        _expectSkip(2, LendingVault.SkipReason.ConfiguredAfterVersion);
        _deliverNext();
        assertEq(_pos().debt, 1_000 * E6);
    }

    function test_ReopenedPositionIgnoresOldCallback() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2 requested, not delivered yet
        vm.startPrank(borrower);
        vault.repay(1_000 * E6);
        vault.closePosition();
        musd.approve(address(vault), type(uint256).max);
        vault.openPosition(1e18, 500 * E6); // reopened at v2
        vault.fundReserve(100 * E6);
        vm.stopPrank();
        _configure(borrower, TRIGGER, 120 * E6, true);
        _expectSkip(2, LendingVault.SkipReason.ConfiguredAfterVersion);
        _deliverNext();
        assertEq(_pos().debt, 500 * E6);
    }

    function test_NoPositionSkipped() public {
        _setup();
        _priceAndRun(1_300 * E6);
        vm.startPrank(borrower);
        vault.repay(1_000 * E6);
        vault.closePosition();
        vm.stopPrank();
        _expectSkip(2, LendingVault.SkipReason.NoPosition);
        _deliverNext();
    }

    function test_ZeroDebtNothingToRepay() public {
        _setup();
        vm.prank(borrower);
        vault.repay(1_000 * E6);
        assertEq(vault.ratioBps(borrower), type(uint256).max, "No debt");
        _priceAndRun(1_300 * E6);
        _expectSkip(2, LendingVault.SkipReason.NothingToRepay);
        _deliverNext();
    }

    function test_LimitCapsRepay() public {
        _setup();
        _configure(borrower, TRIGGER, 40 * E6, true);
        _priceAndRun(1_350 * E6);
        _deliverNext();
        assertEq(_pos().debt, 960 * E6, "gap is 100, limit 40");
        assertEq(_pos().reserve, 110 * E6);
    }

    function test_ReserveCapsRepayThenRunsDry() public {
        _setup();
        _priceAndRun(1_200 * E6); // target 800, gap 200, limit 120, reserve 150 -> 120
        _deliverNext();
        assertEq(_pos().debt, 880 * E6);
        assertEq(_pos().reserve, 30 * E6);
        _priceAndRun(1_100 * E6); // gap 880 - 733.333333 -> capped by the 30 left
        _deliverNext();
        assertEq(_pos().debt, 850 * E6);
        assertEq(_pos().reserve, 0);
        _priceAndRun(1_000 * E6);
        _expectSkip(4, LendingVault.SkipReason.ReserveEmpty);
        _deliverNext();
        _assertBooks();
    }

    /* ───────── reserve, decimals, books ───────── */

    function test_ReserveIsolation() public {
        _setup();
        vm.startPrank(other);
        vault.fundReserve(10 * E6);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.AmountExceedsReserve.selector, 20 * E6, 10 * E6));
        vault.withdrawReserve(20 * E6);
        vault.withdrawReserve(10 * E6);
        vm.stopPrank();
        assertEq(_pos().reserve, 150 * E6, "borrower's reserve untouched");
    }

    function test_DecimalsRoundDown() public {
        _priceAndRun(1_433_333_333); // $1,433.333333, above the route trigger so nothing is requested yet
        _open(borrower, 1.5e18, 1_000 * E6, 500 * E6); // value 2,149.9999995 -> 2,149.999999 (floor)
        _configure(borrower, 1_400 * E6, 500 * E6, true);
        assertEq(sys.callbackCount(), 0);
        assertEq(vault.collateralValueE6(1.5e18, 1_433_333_333), 2_149_999_999);
        assertEq(vault.ratioBps(borrower), 21_499);
        _priceAndRun(950_000_001); // value 1,425.0000015 -> 1,425.000001; target floor(1425000001*10000/15000)=950000000
        _deliverNext();
        assertEq(_pos().debt, 950_000_000);
        assertEq(_pos().reserve, 450 * E6);
        _assertBooks();
    }

    function test_DebtDropsByExactlyReserveUsed() public {
        _setup();
        uint256 liquidityBefore = vault.liquidity();
        _priceAndRun(1_250 * E6);
        _deliverNext();
        uint256 used = 150 * E6 - _pos().reserve;
        assertEq(1_000 * E6 - _pos().debt, used);
        assertEq(vault.liquidity() - liquidityBefore, used);
        _assertBooks();
    }

    function test_CloseReturnsCollateralAndReserve() public {
        _setup();
        uint256 colBefore = col.balanceOf(borrower);
        uint256 musdBefore = musd.balanceOf(borrower);
        vm.startPrank(borrower);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.DebtOutstanding.selector, 1_000 * E6));
        vault.closePosition();
        vault.repay(1_000 * E6);
        vault.closePosition();
        vm.stopPrank();
        assertEq(col.balanceOf(borrower), colBefore + 1e18);
        assertEq(musd.balanceOf(borrower), musdBefore - 1_000 * E6 + 150 * E6);
        assertFalse(_pos().open);
        assertFalse(_pos().enabled);
        _assertBooks();
    }

    function test_OpenRequirements() public {
        vm.startPrank(borrower);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.StalePrice.selector, 0));
        vault.openPosition(1e18, 100 * E6);
        vm.stopPrank();

        _priceAndRun(1_800 * E6);
        vm.startPrank(borrower);
        vm.expectRevert(LendingVault.ZeroAmount.selector);
        vault.openPosition(0, 100 * E6);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.RatioTooLow.selector, 15_929));
        vault.openPosition(1e18, 1_130 * E6);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.InsufficientLiquidity.selector, 200_000 * E6, 100_000 * E6));
        vault.openPosition(5e18, 200_000 * E6);
        vault.openPosition(1e18, 1_125 * E6); // exactly 160%
        vm.expectRevert(LendingVault.PositionAlreadyOpen.selector);
        vault.openPosition(1e18, 1 * E6);
        vm.stopPrank();

        vm.warp(block.timestamp + 16 minutes);
        vm.prank(other);
        vm.expectRevert();
        vault.openPosition(1e18, 100 * E6);
    }

    function test_OracleOwnerAndStressBounds() public {
        vm.expectRevert(PriceOracle.ZeroPrice.selector);
        oracle.setPrice(0);
        vm.prank(other);
        vm.expectRevert();
        oracle.setPrice(1);
        oracle.setPrice(1_000 * E6);
        vm.startPrank(other); // any wallet, within 40% per update
        oracle.pushPrice(600 * E6);
        vm.expectRevert(abi.encodeWithSelector(PriceOracle.MoveTooLarge.selector, 600 * E6, 360 * E6 - 1));
        oracle.pushPrice(360 * E6 - 1);
        oracle.pushPrice(840 * E6);
        vm.stopPrank();
        (uint256 p, uint256 v, uint256 t) = oracle.latest();
        assertEq(p, 840 * E6);
        assertEq(v, 3);
        assertEq(t, block.timestamp);
    }

    function test_OracleSyncsChainlink() public {
        vm.prank(other);
        assertEq(oracle.syncFromFeed(), 1_800 * E6, "8-decimal answer to 6 decimals");
        feed.set(1_652.27e8, block.timestamp);
        oracle.syncFromFeed();
        assertEq(oracle.priceE6(), 1_652_270_000);
        assertEq(oracle.version(), 2);
        feed.set(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(PriceOracle.FeedInvalid.selector, int256(0)));
        oracle.syncFromFeed();
        uint256 old = block.timestamp - 1 days - 1;
        feed.set(1_700e8, old);
        vm.expectRevert(abi.encodeWithSelector(PriceOracle.FeedStale.selector, old));
        oracle.syncFromFeed();
        PriceOracle noFeed = new PriceOracle(address(this), IAggregatorV3(address(0)));
        vm.expectRevert(PriceOracle.NoFeed.selector);
        noFeed.syncFromFeed();
    }

    function test_FaucetCooldown() public {
        uint256 before = col.balanceOf(other);
        vm.startPrank(other);
        col.claim();
        assertEq(col.balanceOf(other), before + 2e18);
        vm.expectRevert(abi.encodeWithSelector(TestToken.ClaimTooSoon.selector, block.timestamp + 1 hours));
        col.claim();
        vm.warp(block.timestamp + 1 hours);
        col.claim();
        musd.claim();
        vm.stopPrank();
        assertEq(col.balanceOf(other), before + 4e18);
        assertEq(musd.balanceOf(other), 3_000 * E6);
    }

    /* ───────── many borrowers, each with their own trigger ───────── */

    function test_EachBorrowerHasOwnTrigger() public {
        _setup(); // borrower: $1,350
        _open(other, 1e18, 1_000 * E6, 150 * E6);
        _configure(other, 1_500 * E6, 120 * E6, true);
        assertEq(reactive.routeCount(), 2);
        assertEq(reactive.triggerOf(other), 1_500 * E6);

        _priceAndRun(1_450 * E6); // v2: only other's trigger is hit
        assertEq(sys.callbackCount(), 1);
        address[] memory b = _batchOf(0);
        assertEq(b.length, 1);
        assertEq(b[0], other);
        _deliverNext();
        assertEq(vault.positionOf(other).debt, 966_666_666, "other back to 150%");
        assertEq(_pos().debt, 1_000 * E6, "borrower untouched above their trigger");

        _priceAndRun(1_300 * E6); // v3: both, in one callback
        assertEq(_batchOf(1).length, 2);
        _deliverNext();
        assertEq(_pos().debt, 880 * E6, "gap 133.33, limit 120");
        assertLt(vault.positionOf(other).debt, 966_666_666);
        _assertBooks();
    }

    function test_RouteFollowsVaultConfiguration() public {
        _setup();
        _configure(borrower, 1_200 * E6, 120 * E6, true);
        assertEq(reactive.triggerOf(borrower), 1_200 * E6, "trigger changed without a redeploy");
        _priceAndRun(1_300 * E6);
        assertEq(sys.callbackCount(), 0, "above the new trigger");

        _configure(borrower, 1_200 * E6, 120 * E6, false);
        assertEq(reactive.routeCount(), 0, "off: route removed");
        _priceAndRun(1_100 * E6);
        assertEq(sys.callbackCount(), 0);

        _configure(borrower, TRIGGER, 120 * E6, true);
        assertEq(reactive.routeCount(), 1);
        vm.startPrank(borrower);
        vault.repay(1_000 * E6);
        vm.recordLogs();
        vault.closePosition();
        vm.stopPrank();
        _relay(vm.getRecordedLogs());
        assertEq(reactive.routeCount(), 0, "closed: route removed");
        assertEq(reactive.triggerOf(borrower), 0);
    }

    function test_RouteCapRejectsExtraBorrowers() public {
        for (uint256 i; i < 33; ++i) {
            address b = address(uint160(0x1000 + i));
            IReactive.LogRecord memory r;
            r.chainId = BASE_SEPOLIA;
            r.contractAddress = address(vault);
            r.topic0 = uint256(ROUTE_TOPIC);
            r.topic1 = uint256(uint160(b));
            r.data = abi.encode(TRIGGER, true);
            r.opCode = 2;
            if (i == 32) {
                vm.expectEmit(true, false, false, true, address(reactive));
                emit ReactiveRepay.RouteRejected(b, TRIGGER);
            }
            _react(r);
        }
        assertEq(reactive.routeCount(), 32);
    }

    function test_ForgedRouteLogIgnored() public {
        IReactive.LogRecord memory r;
        r.chainId = BASE_SEPOLIA;
        r.contractAddress = other; // not the vault
        r.topic0 = uint256(ROUTE_TOPIC);
        r.topic1 = uint256(uint160(other));
        r.data = abi.encode(TRIGGER, true);
        r.opCode = 2;
        _react(r);
        assertEq(reactive.routeCount(), 0);
    }

    function test_BatchesSplitAtEightAndFitGasLimit() public {
        _priceAndRun(1_800 * E6);
        address[] memory bs = new address[](10);
        for (uint256 i; i < 10; ++i) {
            bs[i] = makeAddr(string(abi.encodePacked("b", vm.toString(i))));
            _fund(bs[i]);
            _open(bs[i], 1e18, 1_000 * E6, 150 * E6);
            _configure(bs[i], TRIGGER, 120 * E6, true);
        }
        _priceAndRun(1_300 * E6);
        assertEq(sys.callbackCount(), 2);
        assertEq(_batchOf(0).length, 8);
        assertEq(_batchOf(1).length, 2);
        uint256 g = gasleft();
        assertTrue(_deliverNext());
        assertLt(g - gasleft(), 1_000_000, "8 repays fit the callback gas limit");
        assertTrue(_deliverNext());
        for (uint256 i; i < 10; ++i) assertEq(vault.positionOf(bs[i]).debt, 880 * E6);
        _assertBooks();
    }

    /* ───────── liquidation ───────── */

    function test_LiquidationRules() public {
        _priceAndRun(1_800 * E6);
        _open(other, 1e18, 1_000 * E6, 50 * E6); // unprotected
        vm.expectRevert(abi.encodeWithSelector(LendingVault.NotLiquidatable.selector, 18_000));
        vault.liquidate(other);
        _priceAndRun(1_150 * E6); // 115%
        assertTrue(vault.isLiquidatable(other));

        uint256 colBefore = col.balanceOf(other);
        uint256 musdBefore = musd.balanceOf(other);
        uint256 liqColBefore = col.balanceOf(liquidator);
        uint256 liquidityBefore = vault.liquidity();
        uint256 seized = 913_043_478_260_869_565; // 1,000 × 1.05 / 1,150 mCOL, rounded down
        vm.expectEmit(true, true, false, true, address(vault));
        emit LendingVault.Liquidated(other, liquidator, 1_150 * E6, 1_000 * E6, seized, 1e18 - seized, 50 * E6);
        vm.prank(liquidator);
        vault.liquidate(other);

        assertEq(col.balanceOf(liquidator), liqColBefore + seized);
        assertEq(col.balanceOf(other), colBefore + 1e18 - seized, "rest of the collateral back");
        assertEq(musd.balanceOf(other), musdBefore + 50 * E6, "reserve back");
        assertFalse(vault.positionOf(other).open);
        assertEq(vault.liquidity(), liquidityBefore + 1_000 * E6);
        _assertBooks();
        vm.expectRevert(LendingVault.NoOpenPosition.selector);
        vault.liquidate(other);
    }

    function test_LiquidationNeedsFreshPrice() public {
        _priceAndRun(1_800 * E6);
        _open(other, 1e18, 1_000 * E6, 0);
        _priceAndRun(1_100 * E6);
        uint256 at = block.timestamp;
        vm.warp(at + 15 minutes + 1);
        assertFalse(vault.isLiquidatable(other));
        vm.prank(liquidator);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.StalePrice.selector, at));
        vault.liquidate(other);
    }

    /// The point of xlmflow: same loan, same crash. The protected one is repaid back to 150% within the loop; the
    /// unprotected one falls under 120% and is liquidated with a 5% penalty.
    function test_ProtectedSurvivesUnprotectedIsLiquidated() public {
        _priceAndRun(1_800 * E6);
        _open(borrower, 1e18, 1_000 * E6, 300 * E6);
        _configure(borrower, TRIGGER, 300 * E6, true);
        _open(other, 1e18, 1_000 * E6, 0);

        _priceAndRun(1_150 * E6); // crash: both at 115%
        assertTrue(vault.isLiquidatable(borrower), "before the callback lands");
        _deliverNext();
        assertEq(_pos().debt, 766_666_666);
        assertEq(vault.ratioBps(borrower), 15_000);
        assertFalse(vault.isLiquidatable(borrower), "protected: safe");

        assertTrue(vault.isLiquidatable(other), "unprotected: liquidatable");
        vm.prank(liquidator);
        vault.liquidate(other);
        assertFalse(vault.positionOf(other).open);
        vm.prank(liquidator);
        vm.expectRevert(abi.encodeWithSelector(LendingVault.NotLiquidatable.selector, 15_000));
        vault.liquidate(borrower);
        _assertBooks();
    }

    /* ───────── late and repeated callbacks (regression) ───────── */

    /// Bundle of the position fields a late callback must leave consistent.
    function _assertPos(address who, uint256 debt, uint256 reserve, bool open) internal view {
        LendingVault.Position memory p = vault.positionOf(who);
        assertEq(p.debt, debt, "debt");
        assertEq(p.reserve, reserve, "reserve");
        assertEq(p.open, open, "open");
        _assertBooks();
    }

    /// The borrower repays part of the debt by hand while the callback is in flight. The vault recomputes the gap at
    /// callback time, so it repays only what is still needed for 150%, not the 120 it would have repaid before.
    function test_LateCallbackAfterManualPartialRepayUsesCurrentDebt() public {
        _setup(); // 1,000 debt, 150 reserve, 120 limit
        _priceAndRun(1_300 * E6); // v2 requested: at this moment the plan was min(133.33, 150, 120) = 120
        vm.prank(borrower);
        vault.repay(100 * E6); // debt 900 before the callback lands
        _deliverNext();
        // target = floor(1,300 × 10,000 / 15,000) = 866.666666; gap = 900 − 866.666666 = 33.333334
        _assertPos(borrower, 866_666_666, 116_666_666, true);
        assertEq(vault.ratioBps(borrower), 15_000);
        assertTrue(vault.paid(borrower, 2));
    }

    /// The borrower repaid enough by hand to be safe again: the late callback changes nothing.
    function test_LateCallbackAfterManualRepayToSafetySkips() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2 requested
        vm.prank(borrower);
        vault.repay(200 * E6); // debt 800: 162.5%
        _expectSkip(2, LendingVault.SkipReason.NothingToRepay);
        _deliverNext();
        _assertPos(borrower, 800 * E6, 150 * E6, true);
        assertFalse(vault.paid(borrower, 2), "a skip does not consume the version");
    }

    /// The loan was liquidated while the callback was in flight: the callback finds no position and moves nothing.
    function test_LateCallbackAfterLiquidationSkips() public {
        _setup();
        _priceAndRun(1_150 * E6); // v2 requested; 115%, liquidatable before the callback lands
        uint256 musdBefore = musd.balanceOf(borrower);
        vm.prank(liquidator);
        vault.liquidate(borrower);
        assertEq(musd.balanceOf(borrower), musdBefore + 150 * E6, "reserve went back at liquidation");
        uint256 liquidityAfterLiq = vault.liquidity();
        _expectSkip(2, LendingVault.SkipReason.NoPosition);
        _deliverNext();
        _assertPos(borrower, 0, 0, false);
        assertEq(vault.liquidity(), liquidityAfterLiq);
    }

    /// The borrower withdrew the reserve while the callback was in flight: skipped as ReserveEmpty, debt untouched.
    function test_LateCallbackAfterReserveWithdrawnSkips() public {
        _setup();
        _priceAndRun(1_300 * E6);
        vm.prank(borrower);
        vault.withdrawReserve(150 * E6);
        _expectSkip(2, LendingVault.SkipReason.ReserveEmpty);
        _deliverNext();
        _assertPos(borrower, 1_000 * E6, 0, true);
    }

    /// A short reserve is spent once and never overdrawn: the first request takes what is left, the next one skips.
    function test_ShortReserveSharedByTwoRequests() public {
        _priceAndRun(1_800 * E6);
        _open(borrower, 1e18, 1_000 * E6, 50 * E6);
        _configure(borrower, TRIGGER, 120 * E6, true);
        _priceAndRun(1_300 * E6); // v2: gap 133.33, reserve 50, limit 120 -> 50
        vm.expectEmit(true, false, true, true, address(vault));
        emit LendingVault.AutoRepaid(borrower, bytes32(0), 2, 1_300 * E6, 50 * E6, 1_000 * E6, 950 * E6, 50 * E6, 0);
        _deliverNext();
        _priceAndRun(1_250 * E6); // v3
        _expectSkip(3, LendingVault.SkipReason.ReserveEmpty);
        _deliverNext();
        _assertPos(borrower, 950 * E6, 0, true);
        assertLt(vault.ratioBps(borrower), 15_000, "the reserve ran out before 150%");
    }

    /// Two requests close together, delivered newest first: the newest repays, the older one is stale, and the reserve
    /// is debited exactly once.
    function test_TwoCloseRequestsDeliveredInReverseDebitOnce() public {
        _setup();
        _priceAndRun(1_300 * E6); // v2 requested
        _priceAndRun(1_250 * E6); // v3 requested
        ISystemContract.CallbackConfiguration_V_1_0 memory c2 = sys.callbackAt(0);
        ISystemContract.CallbackConfiguration_V_1_0 memory c3 = sys.callbackAt(1);
        proxy.deliver(c3.recipient, c3.payload, address(reactive)); // gap 166.67 -> limit 120
        _assertPos(borrower, 880 * E6, 30 * E6, true);
        _expectSkip(2, LendingVault.SkipReason.NotLatestVersion);
        proxy.deliver(c2.recipient, c2.payload, address(reactive));
        _assertPos(borrower, 880 * E6, 30 * E6, true);
    }

    /// The same callback handed over three times repays once: debt, reserve and liquidity all move once.
    function test_RedeliveredCallbackRepaysOnce() public {
        _setup();
        _priceAndRun(1_300 * E6);
        uint256 liquidityBefore = vault.liquidity();
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(0);
        for (uint256 i; i < 3; ++i) {
            (bool ok,) = proxy.deliver(c.recipient, c.payload, address(reactive));
            assertTrue(ok, "a repeat is skipped, not reverted");
        }
        _assertPos(borrower, 880 * E6, 30 * E6, true);
        assertEq(vault.liquidity(), liquidityBefore + 120 * E6);
    }

    /// A batch that names the same borrower twice repays them once.
    function test_DuplicateBorrowerInOneBatchRepaysOnce() public {
        _setup();
        IReactive.LogRecord memory log = _price(1_300 * E6); // v2, not handed to ReactiveRepay
        address[] memory twice = new address[](2);
        twice[0] = borrower;
        twice[1] = borrower;
        bytes memory payload =
            abi.encodeWithSignature("executeRepay(address,address[],uint256,bytes32)", address(0), twice, 2, bytes32(log.txHash));
        (bool ok,) = proxy.deliver(address(receiver), payload, address(reactive));
        assertTrue(ok);
        _assertPos(borrower, 880 * E6, 30 * E6, true);
    }

    /// One borrower in a batch closed in the meantime: they are skipped, the other borrower is still repaid.
    function test_BatchSurvivesOneClosedBorrower() public {
        _setup();
        _open(other, 1e18, 1_000 * E6, 150 * E6);
        _configure(other, TRIGGER, 120 * E6, true);
        _priceAndRun(1_300 * E6); // one callback for both
        assertEq(_batchOf(0).length, 2);
        vm.startPrank(other);
        vault.repay(1_000 * E6);
        vault.closePosition();
        vm.stopPrank();
        assertTrue(_deliverNext());
        _assertPos(borrower, 880 * E6, 30 * E6, true);
        _assertPos(other, 0, 0, false);
    }

    /// Any price at or under the trigger: the repay never exceeds the gap, the reserve or the limit, and lands at or
    /// above 150% whenever neither cap binds.
    function testFuzz_RepayBounds(uint256 priceE6) public {
        _setup();
        priceE6 = bound(priceE6, 500 * E6, TRIGGER);
        _priceAndRun(priceE6);
        _deliverNext();
        LendingVault.Position memory p = _pos();
        uint256 used = 1_000 * E6 - p.debt;
        uint256 target = vault.collateralValueE6(1e18, priceE6) * 10_000 / 15_000;
        assertLe(used, 120 * E6);
        assertEq(p.reserve, 150 * E6 - used);
        if (1_000 * E6 > target) assertLe(used, 1_000 * E6 - target);
        if (used < 120 * E6) assertEq(p.debt, target);
        _assertBooks();
    }
}
