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
import { MockAavePool, MockVariableDebtToken } from "../src/mocks/MockAave.sol";

/// @notice The unchanged ReactiveRepay and RepayReceiver protecting a loan on an Aave V3-style pool through
///         AaveProtector: route mirrored from RouteUpdated, price log → callback → Pool.repay(onBehalfOf).
contract AaveProtectorTest is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    uint256 constant BASE_SEPOLIA = 84532;
    uint256 constant E6 = 1e6;
    bytes32 constant PRICE_TOPIC = keccak256("PriceUpdated(uint256,uint256,uint256)");
    bytes32 constant ROUTE_TOPIC = keccak256("RouteUpdated(address,uint256,bool)");

    TestToken usdc;
    PriceOracle oracle;
    MockAavePool pool;
    MockVariableDebtToken vdt;
    AaveProtector protector;
    ReactiveRepay reactive;
    RepayReceiver receiver;
    MockSystemContract sys;
    MockCallbackProxy proxy;
    address borrower = makeAddr("aaveBorrower");
    uint256 delivered;
    uint256 nonce;

    // $5,000 of collateral (8-decimal base), LT 85%, 3,269.230769 USDC debt: health factor 1.30.
    uint256 constant COLLATERAL_BASE = 5_000e8;
    uint256 constant DEBT = 3_269_230_769;

    function setUp() public {
        vm.warp(1_760_000_000);
        usdc = new TestToken("Test USDC", "USDC", 6, 0, address(this));
        oracle = new PriceOracle(address(this), IAggregatorV3(address(0)));
        pool = new MockAavePool(usdc);
        vdt = new MockVariableDebtToken(pool);
        protector = new AaveProtector(IAaveV3Pool(address(pool)), usdc, IERC20(address(vdt)), IAaveOracle(address(pool)), oracle, 1.5e18, address(this));

        vm.etch(SYSTEM, type(MockSystemContract).runtimeCode);
        sys = MockSystemContract(payable(SYSTEM));
        proxy = new MockCallbackProxy();
        reactive = new ReactiveRepay(BASE_SEPOLIA, address(oracle), address(protector), BASE_SEPOLIA, 1_000_000, address(0), 0);
        receiver = new RepayReceiver(address(proxy), address(reactive), LendingVault(address(protector)));
        protector.setReceiver(address(receiver));
        reactive.setRecipient(address(receiver));
        reactive.subscribe();

        pool.setPosition(borrower, COLLATERAL_BASE, DEBT);
        usdc.mint(borrower, 2_000 * E6);
        vm.prank(borrower);
        usdc.approve(address(protector), type(uint256).max);
        _price(1_800 * E6);
    }

    /* ───────── helpers ───────── */

    function _rec(Vm.Log memory l) internal returns (IReactive.LogRecord memory r) {
        r.chainId = BASE_SEPOLIA;
        r.contractAddress = l.emitter;
        r.topic0 = uint256(l.topics[0]);
        if (l.topics.length > 1) r.topic1 = uint256(l.topics[1]);
        r.data = l.data;
        r.opCode = l.topics.length;
        r.txHash = uint256(keccak256(abi.encode("aave-tx", ++nonce)));
    }

    function _relay(Vm.Log[] memory logs) internal {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if ((l.emitter == address(oracle) && l.topics[0] == PRICE_TOPIC) || (l.emitter == address(protector) && l.topics[0] == ROUTE_TOPIC))
                sys.deliver(reactive, _rec(l));
        }
    }

    function _price(uint256 p) internal {
        vm.recordLogs();
        oracle.setPrice(p);
        _relay(vm.getRecordedLogs());
    }

    function _protect(uint256 trigger, uint256 cap, uint256 reserve) internal {
        vm.startPrank(borrower);
        vm.recordLogs();
        protector.configureProtection(trigger, cap, true);
        _relay(vm.getRecordedLogs());
        if (reserve > 0) protector.fundReserve(reserve);
        vm.stopPrank();
    }

    function _deliverNext() internal returns (bool ok) {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(delivered++);
        (ok,) = proxy.deliver(c.recipient, c.payload, address(reactive));
    }

    function _hf() internal view returns (uint256 hf) {
        (,,,,, hf) = pool.getUserAccountData(borrower);
    }

    /* ───────── tests ───────── */

    function test_RouteMirroredFromProtector() public {
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        assertEq(reactive.triggerOf(borrower), 1_350 * E6);
        assertEq(reactive.routeCount(), 1);
    }

    function test_RepayRestoresTargetHealthFactor() public {
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        assertApproxEqAbs(_hf(), 1.3e18, 1e9);
        _price(1_300 * E6);
        assertEq(sys.callbackCount(), 1);
        assertTrue(_deliverNext());
        // gap to HF 1.5: 3,269.230769 − 2,833.333333 (base, floored) → 435.897436 USDC, rounded up
        assertEq(pool.debt(borrower), DEBT - 435_897_436);
        assertGe(_hf(), 1.5e18);
        assertApproxEqAbs(_hf(), 1.5e18, 1e12);
        assertEq(protector.ruleOf(borrower).reserve, 1_000 * E6 - 435_897_436);
        assertEq(usdc.balanceOf(address(pool)), 435_897_436, "the USDC went to the pool");
    }

    function test_ReserveAndCapLimitTheRepay() public {
        _protect(1_350 * E6, 1_000 * E6, 100 * E6);
        _price(1_300 * E6);
        _deliverNext();
        assertEq(pool.debt(borrower), DEBT - 100 * E6, "reserve-limited");
        assertEq(protector.ruleOf(borrower).reserve, 0);

        vm.prank(borrower);
        protector.configureProtection(1_350 * E6, 50 * E6, true);
        vm.prank(borrower);
        protector.fundReserve(500 * E6);
        _price(1_250 * E6);
        _deliverNext();
        assertEq(pool.debt(borrower), DEBT - 150 * E6, "cap-limited");
        assertEq(protector.ruleOf(borrower).reserve, 450 * E6);
    }

    function test_AboveTriggerRequestsNothing() public {
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        _price(1_400 * E6);
        assertEq(sys.callbackCount(), 0);
        assertEq(pool.debt(borrower), DEBT);
    }

    function test_HealthyLoanSkipped() public {
        pool.setPosition(borrower, COLLATERAL_BASE, 2_000 * E6); // HF 2.125
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        _price(1_300 * E6);
        vm.expectEmit(true, false, true, true, address(protector));
        emit AaveProtector.CallbackSkipped(borrower, bytes32(0), 2, AaveProtector.SkipReason.HealthyEnough);
        _deliverNext();
        assertEq(pool.debt(borrower), 2_000 * E6);
        assertEq(protector.ruleOf(borrower).reserve, 1_000 * E6);
    }

    function test_RedeliveredCallbackRepaysOnce() public {
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        _price(1_300 * E6);
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(0);
        proxy.deliver(c.recipient, c.payload, address(reactive));
        uint256 debtAfter = pool.debt(borrower);
        proxy.deliver(c.recipient, c.payload, address(reactive));
        assertEq(pool.debt(borrower), debtAfter);
    }

    function test_OnlyReceiverCanRepay() public {
        _protect(1_350 * E6, 1_000 * E6, 1_000 * E6);
        vm.expectRevert(abi.encodeWithSelector(AaveProtector.NotReceiver.selector, address(this)));
        protector.autoRepay(borrower, 2, bytes32(0));
    }

    function test_ReserveWithdrawable() public {
        _protect(1_350 * E6, 1_000 * E6, 300 * E6);
        vm.prank(borrower);
        protector.withdrawReserve(300 * E6);
        assertEq(usdc.balanceOf(borrower), 2_000 * E6);
    }
}
