// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SpotCore, CORE} from "../v1/EavefiSpotMarket.sol";
import {HedgePosition, feeAsset} from "../v1/EavefiCoreHedgeV1.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {HyperEVMRead} from "../HyperEVMRead.sol";
import {Conditions} from "./Conditions.sol";
import {
    IEaveRead,
    IRegistry,
    ISpot,
    IMargin,
    Plan,
    Action,
    Stage,
    Status,
    Outcome,
    Side
} from "./StrategyTypes.sol";

interface IModule {
    function registry() external view returns (address);
}
interface IShortfall {
    function royaltyShortfall(bytes32 intent) external view returns (uint256, uint256);
    function coverRoyaltyShortfall(bytes32 intent) external;
}

/// One discovery address. Only clones created and initialized here can reach either executor.
contract EavefiStrategyFactory is EIP712, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;
    bytes32 private constant PLAN =
        keccak256("Strategy(address owner,address strategy,uint256 revision,bytes32 planHash)");
    bytes32 private constant READER_HASH = 0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a;
    uint64 public immutable deploymentBlock = uint64(block.number);
    IEaveRead public immutable reader;
    address public immutable implementation;
    ISpot public spot;
    IMargin public margin;
    address public treasury;
    address public pendingTreasury;
    mapping(address => address) public ownerOf;
    mapping(address => address[]) public strategies;
    mapping(address => address) public hedgeReservation;

    error Blocked();
    event ModulesConnected(address indexed spot, address indexed margin);
    event TreasuryProposed(address indexed recipient);
    event TreasuryChanged(address indexed recipient);
    event StrategyCreated(address indexed owner, address indexed strategy, bytes32 indexed id, uint256 index);
    event StrategyChanged(
        address indexed strategy,
        bytes32 indexed id,
        Status state,
        uint8 stage,
        uint8 action,
        address trigger
    );

    constructor(
        uint256 chain,
        IEaveRead feed,
        address admin,
        address recipient
    ) EIP712("Eave Unified", "1") Ownable(admin) {
        if (
            (chain != 998 && chain != 999) ||
            block.chainid != chain ||
            address(feed).codehash != READER_HASH ||
            address(CORE).code.length == 0 ||
            recipient == address(0) ||
            !SpotCore.active(recipient)
        ) revert Blocked();
        reader = feed;
        treasury = recipient;
        implementation = address(new EavefiStrategy());
    }

    // One-time wiring before any strategy exists. No upgrade or privileged user-wallet route.
    function connect(ISpot s, IMargin m) external onlyOwner {
        if (
            address(spot) != address(0) ||
            address(s) == address(m) ||
            IModule(address(s)).registry() != address(this) ||
            IModule(address(m)).registry() != address(this)
        ) revert Blocked();
        spot = s;
        margin = m;
        emit ModulesConnected(address(s), address(m));
    }

    function proposeTreasury(address next) external onlyOwner {
        if (
            next == treasury ||
            next == address(this) ||
            next == address(spot) ||
            next == address(margin) ||
            next == address(CORE) ||
            next == feeAsset() ||
            (next != address(0) && !SpotCore.active(next))
        ) revert Blocked();
        pendingTreasury = next;
        emit TreasuryProposed(next);
    }

    function acceptTreasury() external {
        if (msg.sender != pendingTreasury || !SpotCore.active(msg.sender)) revert Blocked();
        treasury = msg.sender;
        delete pendingTreasury;
        emit TreasuryChanged(msg.sender);
    }

    function _transferOwnership(address next) internal override {
        delete pendingTreasury;
        super._transferOwnership(next);
    }

    function renounceOwnership() public pure override {
        revert Blocked();
    }

    function count(address user) external view returns (uint256) {
        return strategies[user].length;
    }

    function predict(address user, uint256 index) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(user, index)));
    }

    function authorize(
        address user,
        address strategy,
        uint256 revision,
        bytes32 planHash,
        bytes calldata signature
    ) external view returns (bytes32 id) {
        id = _hashTypedDataV4(keccak256(abi.encode(PLAN, user, strategy, revision, planHash)));
        if (ECDSA.recover(id, signature) != user) revert Blocked();
    }

    /// Caller signs over the predicted address and revision. Cancelled indexes are never reused.
    function create(
        uint256 index,
        Plan calldata plan,
        bytes calldata signature,
        bool provisionAll
    ) external nonReentrant returns (address strategy) {
        if (address(spot) == address(0) || index != strategies[msg.sender].length || !SpotCore.active(msg.sender))
            revert Blocked();
        strategy = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, index)));
        ownerOf[strategy] = msg.sender;
        strategies[msg.sender].push(strategy);
        EavefiStrategy account = EavefiStrategy(strategy);
        account.initialize(plan, signature, provisionAll);
        emit StrategyCreated(msg.sender, strategy, account.id(), index);
    }

    /// Read all required public prices in one eth_call. Bit 0 = mark, bit 1 = BBO.
    function prices(uint32[] calldata assets, uint8[] calldata masks)
        external view returns (uint64 height, uint64 observed, uint64[3][] memory quotes)
    {
        if (assets.length != masks.length || assets.length == 0 || assets.length > 64) revert Blocked();
        height = SpotCore.height();
        observed = uint64(block.timestamp);
        quotes = new uint64[3][](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            uint8 mask = masks[i];
            if (mask == 0 || mask > 3) revert Blocked();
            IEaveRead.Book memory m = CoreMarkets.quote(assets[i], mask & 1 != 0, mask & 2 != 0);
            quotes[i] = [m.mark, m.bid, m.ask];
        }
        if (height != SpotCore.height()) revert Blocked();
    }

    function changed(bytes32 id, Status state, uint8 stage, uint8 action, address trigger) external {
        if (ownerOf[msg.sender] == address(0)) revert Blocked();
        emit StrategyChanged(msg.sender, id, state, stage, action, trigger);
    }

    function reserveHedge(bool reserve) external {
        address user = ownerOf[msg.sender];
        if (user == address(0)) revert Blocked();
        if (reserve) {
            if (hedgeReservation[user] != address(0) && hedgeReservation[user] != msg.sender) revert Blocked();
            hedgeReservation[user] = msg.sender;
        } else if (hedgeReservation[user] == msg.sender) delete hedgeReservation[user];
    }

    function sponsorShortfall(bytes32 intent) external nonReentrant {
        IShortfall engine = IShortfall(address(margin));
        (uint256 a, uint256 b) = engine.royaltyShortfall(intent);
        if (a + b == 0) revert Blocked();
        IERC20 token = IERC20(feeAsset());
        token.safeTransferFrom(msg.sender, address(this), a + b);
        token.forceApprove(address(margin), a + b);
        engine.coverRoyaltyShortfall(intent);
    }
}

contract EavefiStrategy is ReentrancyGuard {
    IRegistry public immutable registry;
    address public owner;
    bytes32 public id;
    uint256 public revision;
    bytes private policy;
    address public trigger;
    uint64 public expiry;
    uint64 public lastHeight;
    uint64 public hedged;
    uint8 public stage;
    uint8 public action;
    uint8 public cursor;
    uint8 public length;
    uint8 public provisioned;
    Status public status;
    bytes32 public pending;
    bool public stopAfterPending;
    bool public takeProfit;
    bool public hasHedge;
    mapping(uint8 => address) public wallet;
    mapping(uint8 => bool) public isSpot;
    mapping(uint8 => bool) public ratioHedge;
    mapping(uint8 => uint32) public marketOf;

    error Blocked();
    event Registered(bytes32 indexed id, bytes32 indexed previous, bytes encodedPlan);
    event Provisioned(uint8 indexed index, bytes32 indexed key, address indexed wallet);
    event Submitted(bytes32 indexed intent, address indexed provider, address indexed account);
    event StopRequested(bytes32 indexed id, bytes32 indexed intent);
    event TriggerChanged(bytes32 indexed id, address previous, address next);
    event Reconciled(bytes32 indexed intent, Outcome result);

    constructor() {
        registry = IRegistry(msg.sender);
    }
    modifier onlyOwner() {
        if (msg.sender != owner) revert Blocked();
        _;
    }

    function initialize(Plan calldata p, bytes calldata signature, bool provisionAll) external nonReentrant {
        if (msg.sender != address(registry) || owner != address(0)) revert Blocked();
        owner = registry.ownerOf(address(this));
        if (owner == address(0)) revert Blocked();
        _install(p, signature);
        if (provisionAll) for (uint8 i; i < length; ++i) _provision(i);
    }

    function plan() public view returns (Plan memory) {
        return abi.decode(policy, (Plan));
    }

    function _validateSpot(Action calldata a) private view {
        if (a.cross || a.side > Side.SpotSell || a.size != 0 || a.maxUsd != 0 || a.ratio != 0 || a.leverage != 0 ||
            a.slippageBps != 0 || a.gainBps > 10_000 || (a.gainBps != 0 && (a.gtc || a.side != Side.SpotBuy)) ||
            (a.gtc ? a.cancelBid == 0 : a.cancelBid != 0 || a.cancelAbove)) revert Blocked();
        if (a.gtc && a.side == Side.SpotBuy && (a.cancelAbove ? a.cancelBid <= a.limit : a.cancelBid < a.limit))
            revert Blocked();
        registry.spot().market().quote(a.asset, a.side == Side.SpotBuy, a.limit, a.budget);
    }

    // Only the pinned reader's verified one-to-one token mappings are eligible.
    function _hedgeSlot(uint32 asset) private view returns (uint8) {
        bool main = block.chainid == 999;
        if (main && asset == 0) return 0;
        if (asset == (main ? 1 : 4)) return 1;
        if (asset == (main ? 159 : 135)) return 2;
        if (asset == (main ? 5 : 0)) return 3;
        revert Blocked();
    }

    function _install(Plan calldata p, bytes calldata signature) private {
        if (
            p.expiry <= block.timestamp ||
            p.expiry > block.timestamp + 30 days ||
            p.trigger == address(this) ||
            p.stages.length == 0 ||
            p.stages.length > 8
        ) revert Blocked();
        bytes memory data = abi.encode(p);
        bytes32 previous = id;
        id = registry.authorize(owner, address(this), ++revision, keccak256(data), signature);
        uint256 nConditions;
        uint256 ratio;
        uint32 underlying;
        uint8 n;
        for (uint256 i; i < p.stages.length; ++i) {
            Stage calldata g = p.stages[i];
            nConditions += g.conditions.length;
            if (g.conditions.length == 0 || nConditions > 12 || g.actions.length == 0 || n + g.actions.length > 8)
                revert Blocked();
            for (uint256 j; j < g.conditions.length; ++j) {
                Conditions.validate(g.conditions[j], j);
                uint32 asset = g.conditions[j].asset;
                if (CoreMarkets.spot(asset)) CoreMarkets.pair(asset);
                else CoreMarkets.perp(asset);
            }
            for (uint256 j; j < g.actions.length; ++j) {
                Action calldata a = g.actions[j];
                bool spotOrder = a.side <= Side.SpotSell;
                if (wallet[n] != address(0) && (isSpot[n] != spotOrder || marketOf[n] != a.asset)) revert Blocked();
                marketOf[n] = a.asset;
                isSpot[n] = spotOrder;
                ratioHedge[n] = a.side == Side.Hedge;
                if (spotOrder) _validateSpot(a);
                else {
                    HyperEVMRead.PerpInfo memory info = CoreMarkets.perp(a.asset);
                    if (
                        a.limit == 0 ||
                        a.size == 0 ||
                        a.size % (10 ** (8 - uint256(info.szDecimals))) != 0 ||
                        a.leverage > info.maxLeverage ||
                        (a.cross && info.onlyIsolated) ||
                        a.maxUsd < 10e8 ||
                        a.slippageBps > 100 ||
                        a.leverage == 0 ||
                        a.gtc ||
                        a.cancelBid != 0 ||
                        a.cancelAbove ||
                        a.gainBps != 0 ||
                        (ratioHedge[n] ? a.ratio != 25 && a.ratio != 50 && a.ratio != 100 : a.ratio != 0)
                    ) revert Blocked();
                    if (ratioHedge[n]) {
                        _hedgeSlot(a.asset);
                        if (ratio != 0 && underlying != a.asset) revert Blocked();
                        underlying = a.asset;
                        ratio += a.ratio;
                    }
                }
                ++n;
            }
        }
        if (ratio > 100 || (previous != 0 && length != n)) revert Blocked();
        length = n;
        hasHedge = ratio != 0;
        EavefiStrategyFactory(address(registry)).reserveHedge(hasHedge);
        policy = data;
        expiry = p.expiry;
        trigger = p.trigger;
        status = Status.Active;
        emit Registered(id, previous, data);
        _publish();
    }

    function update(bytes32 expected, Plan calldata p, bytes calldata signature) external onlyOwner nonReentrant {
        if (
            expected != id ||
            status != Status.Active ||
            lastHeight != 0 ||
            block.timestamp >= expiry ||
            p.trigger != trigger
        ) revert Blocked();
        _install(p, signature);
    }

    function key(uint8 index) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), index));
    }

    function provision(uint8 index) external onlyOwner nonReentrant {
        if (status != Status.Active || block.timestamp >= expiry) revert Blocked();
        _provision(index);
    }

    function _provision(uint8 index) private {
        if (index >= length || wallet[index] != address(0)) revert Blocked();
        bytes32 k = key(index);
        wallet[index] = isSpot[index] ? registry.spot().provision(k, marketOf[index]) : registry.margin().provision(k, marketOf[index]);
        ++provisioned;
        emit Provisioned(index, k, wallet[index]);
    }

    function setTrigger(bytes32 expected, address next) external onlyOwner nonReentrant {
        if (id != expected || next == address(this) || block.timestamp >= expiry || stopped()) revert Blocked();
        emit TriggerChanged(id, trigger, next);
        trigger = next;
        _publish();
    }

    function stopped() public view returns (bool) {
        return status != Status.Active && status != Status.Submitted;
    }

    function nextIntent() public view returns (bytes32) {
        return keccak256(abi.encode(id, stage, action, takeProfit));
    }

    function execute(bytes32 expected) external nonReentrant {
        if (
            status != Status.Active ||
            expected != nextIntent() ||
            block.timestamp >= expiry ||
            (trigger != address(0) && trigger != msg.sender) ||
            provisioned != length ||
            wallet[cursor] == address(0)
        ) revert Blocked();
        Stage memory g = plan().stages[stage];
        Action memory a = g.actions[action];
        // A paired exit is already armed by a verified fill. Its own target price
        // replaces the entry conditions, and the spot executor checks it on-chain.
        uint64 height = SpotCore.height();
        if (height <= lastHeight) revert Blocked();
        if (!takeProfit) Conditions.check(g.conditions);
        lastHeight = height;
        pending = expected;
        status = Status.Submitted;
        if (isSpot[cursor]) registry.spot().place(key(cursor), expected, a, expiry, msg.sender, takeProfit);
        else {
            IEaveRead.Book memory m = CoreMarkets.quote(a.asset, true, true);
            if (a.side == Side.Hedge) {
                // Percentage hedges require a verified spot/perp equivalence.
                uint8[4] memory fields;
                uint8 slot = _hedgeSlot(a.asset);
                fields[slot] = 8;
                IEaveRead.MarketSnapshot memory snap = registry.reader().readFor(owner, fields);
                if (snap.sequence != height) revert Blocked();
                m.spotAvailable = snap.markets[slot].spotAvailable;
                m.availableSpot = snap.markets[slot].availableSpot;
            }
            registry.margin().place(key(cursor), expected, a, m, msg.sender, height, hedged);
        }
        if (SpotCore.height() != lastHeight) revert Blocked();
        emit Submitted(expected, msg.sender, wallet[cursor]);
        _publish();
    }

    function reconcile(bytes32 expected) external nonReentrant returns (Outcome result) {
        if (status != Status.Submitted || pending != expected) revert Blocked();
        if (isSpot[cursor]) result = registry.spot().sync(key(cursor));
        else {
            uint64 actual;
            (result, actual) = registry.margin().sync(expected);
            if (ratioHedge[cursor]) hedged += actual;
        }
        emit Reconciled(expected, result);
        if (result == Outcome.Pending) return result;
        delete pending;
        lastHeight = SpotCore.height();
        if (result == Outcome.Halt) status = Status.Halted;
        else if (stopAfterPending) status = Status.Cancelled;
        else if (result == Outcome.TakeProfit) {
            takeProfit = true;
            status = Status.Active;
        } else {
            takeProfit = false;
            Stage[] memory stages = plan().stages;
            ++cursor;
            if (++action == stages[stage].actions.length) {
                action = 0;
                ++stage;
            }
            status = cursor == length ? Status.Complete : Status.Active;
        }
        if (status == Status.Active && block.timestamp >= expiry) status = Status.Expired;
        _publish();
    }

    function cancel(bytes32 expected) external onlyOwner nonReentrant {
        if (id != expected || stopped() || stopAfterPending) revert Blocked();
        if (status == Status.Submitted) {
            stopAfterPending = true;
            emit StopRequested(id, pending);
        } else status = Status.Cancelled;
        _publish();
    }

    function expire() external nonReentrant {
        if (block.timestamp < expiry || status != Status.Active) revert Blocked();
        status = Status.Expired;
        _publish();
    }

    function releaseHedge() external nonReentrant {
        if (!hasHedge || !stopped() || SpotCore.height() <= lastHeight) revert Blocked();
        for (uint8 i; i < length; ++i) {
            if (ratioHedge[i] && wallet[i] != address(0)) {
                HedgePosition.Position memory position = CoreMarkets.position(wallet[i], marketOf[i]);
                if (position.lots != 0 || position.entryE6 != 0) revert Blocked();
            }
        }
        EavefiStrategyFactory(address(registry)).reserveHedge(false);
    }

    function _publish() private {
        if (stopped() && hasHedge && hedged == 0) EavefiStrategyFactory(address(registry)).reserveHedge(false);
        registry.changed(id, status, stage, action, trigger);
    }
}
