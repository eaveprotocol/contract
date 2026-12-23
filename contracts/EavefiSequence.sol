// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {TriggerRoyalties} from "./TriggerRoyalties.sol";
import {IEavefiBoundary} from "./IEavefiBoundary.sol";
import {IEaveRead, ReadFields} from "./IEaveRead.sol";

/// @notice Registers signed strategies and submits one verified THEN at a time.
/// @dev The reader supplies markets, the boundary supplies account and final-order evidence.
/// See docs/CONTRACTS.md for state transitions, release rules and integration status.
contract EavefiSequence is EIP712, TriggerRoyalties {
    enum State { None, Active, Submitted, Filled, Partial, Failed, Cancelled, Expired, OverLimit }

    struct Condition {
        uint8 join; // 0 IF at the start of a stage, 1 AND everywhere else
        uint8 asset;
        uint8 field; // 0 mark, 1 bid, 2 funding, 3 maximum spread (AND only)
        bool above;
        int64 value;
    }

    struct Action {
        uint8 asset;
        uint8 ratio;
        uint64 maxSize;
        uint64 maxUsd;
        uint64 floor;
        uint16 slippageBps;
        address hedge;
        uint8 leverage;
        uint64 budgetUsd; // optional margin + royalty cap; zero keeps the notional-only limit
    }

    struct HedgeAccount {
        address hedge;
        uint8 asset;
        uint8 leverage;
    }

    struct Stage {
        Condition[] conditions;
        Action[] actions;
    }

    struct Strategy {
        address owner;
        address source;
        uint64 expiry;
        uint256 nonce;
        address initialTrigger;
        Stage[] stages;
    }

    struct Progress {
        State state;
        uint8 stage;
        uint8 action;
        uint64 sequence;
        uint64 lastFill; // EVM block timestamp of the most recent nonzero settlement
        address owner;
        address source;
        uint64 expiry;
    }

    struct Receipt {
        bytes32 strategy;
        uint64 size;
        uint64 price;
        uint64 maxUsd;
        uint64 actual;
        uint64 notionalUsd;
        uint8 asset;
        bool settled;
    }

    // The canonical EIP-712 types must match backend/policy.mjs.
    bytes32 private constant CONDITION = keccak256("Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)");
    bytes32 private constant ACTION = keccak256("Action(uint8 asset,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)");
    bytes32 private constant STAGE = keccak256("Stage(Condition[] conditions,Action[] actions)Action(uint8 asset,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)");
    bytes32 private constant STRATEGY = keccak256("Strategy(address owner,address source,uint64 expiry,uint256 nonce,address initialTrigger,Stage[] stages)Action(uint8 asset,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)Stage(Condition[] conditions,Action[] actions)");

    uint64 public constant MIN_ORDER_USD = 10 * 1e8;
    uint256 private constant MAX_ACTIONS = 8;
    uint256 private constant MAX_CONDITIONS = 12;
    uint256 private constant MAX_SNAPSHOT_AGE = 5 seconds;
    uint8 private constant SPREAD_FIELD = 3;
    uint8 private constant TRADE_FIELDS = ReadFields.MARK | ReadFields.BID | ReadFields.SPOT;

    IEaveRead public immutable reader;
    IEavefiBoundary public immutable boundary;
    mapping(address => mapping(uint256 => bool)) public used;
    mapping(address => bytes32) public reserved;
    // A change of signer or a revoked and reissued grant needs a new strategy.
    mapping(address => bytes32) public registeredBinding;
    mapping(bytes32 => Progress) public progress;
    // A zero address allows any direct caller. Changes never mutate the signed policy.
    mapping(bytes32 => address) public allowedTrigger;
    mapping(bytes32 => Receipt) public receipts;
    mapping(bytes32 => uint64[4]) public filled;
    mapping(bytes32 => bytes32) public pending;
    mapping(bytes32 => bool) public stopAfterPending;
    event StopRequested(bytes32 indexed id, bytes32 indexed intent);
    mapping(bytes32 => HedgeAccount[]) private accounts;
    mapping(bytes32 => uint8[]) private counts;
    // Sequential orders and a halt on any partial fill make this an exact prefix.
    mapping(bytes32 => uint8) private filledAccounts;

    event StrategyRegistered(bytes32 indexed id, address indexed owner, bytes encodedStrategy);
    event StrategyCancelled(bytes32 indexed id, address indexed owner);
    event StrategyUpdated(bytes32 indexed previousId, bytes32 indexed newId, address indexed owner);
    event TriggerChanged(bytes32 indexed id, address indexed previous, address indexed current);
    event Changed(bytes32 indexed id, address indexed owner, State state, uint8 stage, uint8 action);
    event Requested(bytes32 indexed id, bytes32 indexed intent, uint8 asset, uint64 size, uint64 limit);
    event Settled(bytes32 indexed intent, uint64 actual, uint64 notionalUsd);
    event LimitExceeded(bytes32 indexed id, bytes32 indexed intent, uint64 cap, uint64 actualUsd);
    event Released(bytes32 indexed id);
    error UnexpectedIntent();
    error Blocked();
    error UnauthorizedTrigger();

    constructor(IEaveRead marketReader, IEavefiBoundary adapter, address protocolTreasury, IERC20Metadata feeToken_)
        EIP712("Eave Sequence", "3") TriggerRoyalties(protocolTreasury, feeToken_, address(adapter)) {
        if (address(adapter).code.length == 0 || address(marketReader).code.length == 0) revert Blocked();
        // Reject a settlement token so coarse that a full minimum order would
        // reserve zero for either recipient. Partial fills still round down.
        (uint256 protocolFee, uint256 triggerFee) = royaltyAmounts(MIN_ORDER_USD);
        if (protocolFee == 0 || triggerFee == 0) revert InvalidRoyalty();
        reader = marketReader;
        boundary = adapter;
    }

    /// @notice EIP-712 v3 identifier for the full policy, including each ordered condition and action.
    function _typeHashes() internal pure virtual returns (bytes32, bytes32, bytes32) {
        return (ACTION, STAGE, STRATEGY);
    }

    function digest(Strategy calldata s) public view returns (bytes32) {
        (bytes32 actionType, bytes32 stageType, bytes32 strategyType) = _typeHashes();
        bytes32[] memory groups = new bytes32[](s.stages.length);
        for (uint i; i < groups.length; ++i) {
            Stage calldata g = s.stages[i];
            bytes32[] memory conditions = new bytes32[](g.conditions.length);
            bytes32[] memory actions = new bytes32[](g.actions.length);
            for (uint j; j < conditions.length; ++j) conditions[j] = keccak256(abi.encode(CONDITION, g.conditions[j]));
            for (uint j; j < actions.length; ++j) actions[j] = keccak256(abi.encode(actionType, g.actions[j]));
            groups[i] = keccak256(abi.encode(
                stageType, keccak256(abi.encodePacked(conditions)), keccak256(abi.encodePacked(actions))
            ));
        }
        return _hashTypedDataV4(keccak256(abi.encode(
            strategyType, s.owner, s.source, s.expiry, s.nonce, s.initialTrigger, keccak256(abi.encodePacked(groups))
        )));
    }

    // Market and account snapshots

    function decimals(uint8 asset) private pure returns (uint8) {
        if (asset > 3) revert Blocked();
        return asset == 0 ? 5 : asset == 1 ? 4 : 2;
    }

    function lot(uint8 asset) private pure returns (uint256) {
        return 10 ** uint256(8 - decimals(asset));
    }

    function checkFreshness(uint64 sequence, uint64 observed) private view {
        if (sequence == 0 || observed > block.timestamp || block.timestamp - observed > MAX_SNAPSHOT_AGE)
            revert Blocked();
    }

    function snapshot(address owner, address source, HedgeAccount memory account, bool trading)
        private view returns (IEavefiBoundary.Snapshot memory f)
    {
        f = boundary.inspect(owner, source, account.hedge, account.asset);
        if (!f.complete || !f.isolatedAndEmpty) revert Blocked();
        checkFreshness(f.sequence, f.observed);
        if (trading && (!f.ownedAndLinked || !f.restrictedSignerApproved || f.bindingId == 0 ||
            f.leverage != account.leverage || f.maxNotionalAtLeverage == 0)) revert Blocked();
    }

    function marketSnapshot(address source, uint8[4] memory fields)
        private view returns (IEaveRead.MarketSnapshot memory f)
    {
        f = reader.readFor(source, fields);
        checkFreshness(f.sequence, f.observed);
        for (uint8 i; i < 4; ++i) {
            uint8 mask = fields[i];
            if (mask == 0) continue;
            IEaveRead.Book memory b = f.markets[i];
            if (b.sizeDecimals != decimals(i) ||
                ((mask & ReadFields.MARK) != 0 && b.mark == 0) ||
                ((mask & ReadFields.BID) != 0 && b.bid == 0) ||
                ((mask & ReadFields.SPREAD) != 0 && (b.bid == 0 || b.ask <= b.bid)) ||
                ((mask & ReadFields.SPOT) != 0 && !b.spotAvailable) ||
                ((mask & ReadFields.FUNDING) != 0 &&
                    (!b.fundingAvailable || b.funding < -1e10 || b.funding > 1e10))) revert Blocked();
        }
    }

    // Stage predicates

    function validateCondition(Condition calldata b, uint index) private pure {
        // Preserve the signed encoding, but never reinterpret a legacy OR as an AND.
        if (b.join != (index == 0 ? 0 : 1) || b.asset > 3 || b.field > SPREAD_FIELD) revert Blocked();
        if (b.field == SPREAD_FIELD) {
            if (index == 0 || b.above || b.value <= 0 || b.value > 200e8) revert Blocked();
        } else if (b.field == 2 ? b.value < -1e10 || b.value > 1e10 : b.value <= 0 || b.value > 1e16) {
            revert Blocked();
        }
    }

    function includeConditions(Stage calldata g, uint8[4] memory fields) private pure {
        for (uint j; j < g.conditions.length; ++j) {
            Condition calldata b = g.conditions[j];
            // Bit 3 is already reserved for the action's spot balance.
            fields[b.asset] |= b.field == SPREAD_FIELD ? ReadFields.SPREAD : uint8(1 << b.field);
        }
    }

    function checkConditions(Stage calldata g, IEaveRead.MarketSnapshot memory f) internal pure {
        // Providers may index the IF alone. The same snapshot must satisfy every condition.
        if (g.conditions.length == 0) revert Blocked();
        for (uint i; i < g.conditions.length; ++i) {
            Condition calldata b = g.conditions[i];
            validateCondition(b, i);
            IEaveRead.Book memory m = f.markets[b.asset];
            if (b.field == SPREAD_FIELD) {
                // Compare (ask - bid) / midpoint in E8 percentage points without rounding.
                uint256 bid = m.bid;
                uint256 ask = m.ask;
                if (bid == 0 || ask <= bid || (ask - bid) * 200e8 > (ask + bid) * uint64(b.value))
                    revert Blocked();
                continue;
            }
            if (b.field == 2 && !m.fundingAvailable) revert Blocked();
            int256 v = b.field == 2 ? int256(m.funding) : int256(uint256(b.field == 0 ? m.mark : m.bid));
            if (b.above ? v < b.value : v > b.value) revert Blocked();
        }
    }

    // Registration and trigger permissions

    /// @notice The signing owner reserves the source and all hedge accounts through this strategy.
    function register(Strategy calldata s, bytes calldata signature) external nonReentrant returns (bytes32 id) {
        return _register(s, signature);
    }

    /// @notice Replace an untouched strategy in one transaction. Keep the current caller policy.
    /// @dev A new signed nonce changes the ID and every order intent. A failed registration rolls back release.
    function updateStrategy(bytes32 id, Strategy calldata next, bytes calldata signature)
        external nonReentrant returns (bytes32 newId)
    {
        Progress storage p = progress[id];
        if (p.lastFill != 0 || next.source != p.source || next.initialTrigger != allowedTrigger[id]) revert Blocked();
        _cancel(id);
        newId = _register(next, signature);
        emit StrategyUpdated(id, newId, msg.sender);
    }

    function _register(Strategy calldata s, bytes calldata signature) private returns (bytes32 id) {
        if (msg.sender != s.owner || s.source == address(0) || s.initialTrigger == address(this) ||
            used[s.owner][s.nonce] ||
            reserved[s.source] != 0 || s.expiry <= block.timestamp ||
            s.stages.length == 0 || s.stages.length > MAX_ACTIONS) revert Blocked();
        id = digest(s);
        if (id == 0 || ECDSA.recover(id, signature) != s.owner) revert Blocked();
        used[s.owner][s.nonce] = true;
        reserved[s.source] = id;
        uint8[4] memory fields = reserveStages(id, s.stages);
        pinBindings(id, s, fields);

        progress[id] = Progress(State.Active, 0, 0, 0, 0, s.owner, s.source, s.expiry);
        allowedTrigger[id] = s.initialTrigger;
        // A bot can recover s from logs and pin the exact order using orderIntent.
        _recordRegistration(id, s);
        emit StrategyRegistered(id, s.owner, abi.encode(s));
        emit Changed(id, s.owner, State.Active, 0, 0);
    }

    function _recordRegistration(bytes32, Strategy calldata) internal virtual {}

    // Validate the full signed plan before consulting either external data source.
    function _tradeFields() internal pure virtual returns (uint8) { return TRADE_FIELDS; }

    function _checkSizing(Action calldata a, uint256[4] memory ratios) internal pure virtual {
        if (a.ratio != 25 && a.ratio != 50 && a.ratio != 100) revert Blocked();
        ratios[a.asset] += a.ratio;
        if (ratios[a.asset] > 100) revert Blocked();
    }

    function reserveStages(bytes32 id, Stage[] calldata stages) private returns (uint8[4] memory fields) {
        uint256[4] memory ratios;
        uint256 conditionCount;
        for (uint i; i < stages.length; ++i) {
            Stage calldata g = stages[i];
            conditionCount += g.conditions.length;
            if (g.conditions.length == 0 || conditionCount > MAX_CONDITIONS || g.actions.length == 0 ||
                accounts[id].length + g.actions.length > MAX_ACTIONS) revert Blocked();
            counts[id].push(uint8(g.actions.length));
            for (uint j; j < g.conditions.length; ++j) validateCondition(g.conditions[j], j);
            includeConditions(g, fields);
            for (uint j; j < g.actions.length; ++j) {
                Action calldata a = g.actions[j];
                if (a.asset > 3 || a.leverage == 0 ||
                    a.maxSize == 0 || a.maxSize % lot(a.asset) != 0 || orderCap(a) < MIN_ORDER_USD ||
                    a.floor == 0 || a.slippageBps > 100 || a.hedge == address(0) ||
                    reserved[a.hedge] != 0) revert Blocked();
                _checkSizing(a, ratios);
                reserved[a.hedge] = id;
                accounts[id].push(HedgeAccount(a.hedge, a.asset, a.leverage));
                fields[a.asset] |= _tradeFields();
            }
        }
    }

    function pinBindings(bytes32 id, Strategy calldata s, uint8[4] memory fields) private {
        IEaveRead.MarketSnapshot memory market = marketSnapshot(s.source, fields);
        for (uint i; i < accounts[id].length; ++i) {
            HedgeAccount memory account = accounts[id][i];
            IEavefiBoundary.Snapshot memory f = snapshot(s.owner, s.source, account, true);
            if (account.leverage > market.markets[account.asset].maxLeverage ||
                f.sequence != market.sequence) revert Blocked();
            registeredBinding[account.hedge] = f.bindingId;
        }
    }

    /// @notice Changes the next caller only. A pending order retains its original reward recipient.
    function setTrigger(bytes32 id, address next) external nonReentrant {
        Progress storage p = progress[id];
        if (msg.sender != p.owner || block.timestamp >= p.expiry || next == address(this) ||
            (p.state != State.Active && p.state != State.Submitted)) revert Blocked();
        address previous = allowedTrigger[id];
        allowedTrigger[id] = next;
        emit TriggerChanged(id, previous, next);
    }

    // Sizing and execution

    // For N notional and L leverage, budget covers N/L + N * (350+150) ppm.
    // Round the margin component down in 1e-8 USD before converting to notional.
    function orderCap(Action calldata a) internal pure returns (uint64) {
        uint256 cap = a.maxUsd;
        if (a.budgetUsd != 0) {
            uint256 multiple = a.leverage;
            uint256 affordable = uint256(a.budgetUsd) * 1_000_000 /
                (1_000_000 + (PROTOCOL_PPM + TRIGGER_PPM) * multiple) * multiple;
            if (affordable < cap) cap = affordable;
        }
        return uint64(cap);
    }

    // Round upward after applying slippage and the signed price floor.
    function sellLimit(Action calldata a, uint64 bid) internal pure returns (uint256 limit) {
        limit = (uint256(bid) * (10_000 - a.slippageBps) + 9_999) / 10_000;
        if (limit < a.floor) limit = a.floor;
        uint256 tick = 10 ** uint256(2 + decimals(a.asset));
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        return (limit + tick - 1) / tick * tick;
    }

    function venueCap(uint256 amount, uint256 referencePrice, uint64 maxFillPrice)
        internal pure virtual returns (uint256)
    {
        if (maxFillPrice < referencePrice) revert Blocked();
        return (amount * maxFillPrice + 1e8 - 1) / 1e8;
    }

    function quote(Action calldata a, IEaveRead.Book memory m, IEavefiBoundary.Snapshot memory f, uint64 prior)
        internal pure virtual returns (uint64 size, uint64 price, uint64 cap)
    {
        if (!m.spotAvailable || a.leverage == 0 || a.leverage > m.maxLeverage) revert Blocked();
        cap = orderCap(a);
        uint256 step = lot(a.asset);
        uint256 amount = uint256(m.availableSpot) * a.ratio / 100;
        if (amount > a.maxSize) amount = a.maxSize;
        uint256 referencePrice = m.mark > m.bid ? m.mark : m.bid;
        if (a.budgetUsd != 0) {
            uint256 affordable = uint256(cap) * 1e8 / referencePrice;
            if (affordable < amount) amount = affordable;
        }
        amount = amount / step * step;
        if (amount == 0 || amount + prior > m.availableSpot) revert Blocked();
        uint256 limit = sellLimit(a, m.bid);
        if (limit > m.bid || amount * limit < uint256(MIN_ORDER_USD) * 1e8) revert Blocked();
        // Never reserve against a loose strategy-wide ceiling alone. The adapter
        // commits to the hard order cap, including any favorable price movement.
        // These checks may reject, but cannot silently resize, the signed hedge.
        uint256 venueLimit = venueCap(amount, referencePrice, f.maxFillPrice);
        uint256 collateralCap = uint256(f.margin) * a.leverage;
        if (venueLimit < cap) cap = uint64(venueLimit);
        if (collateralCap < cap) cap = uint64(collateralCap);
        if (cap > f.maxNotionalAtLeverage) cap = f.maxNotionalAtLeverage;
        if (amount * referencePrice > uint256(cap) * 1e8) revert Blocked();
        return (uint64(amount), uint64(limit), cap);
    }

    function orderIntent(bytes32 id, uint8 stage, uint8 action) public pure returns (bytes32) {
        return keccak256(abi.encode(id, stage, action));
    }

    /// @notice Rechecks the current IF and all ANDs, then reserves royalties before dispatch.
    /// @param expectedIntent Pins the simulated stage and action even if another trigger wins first.
    function execute(Strategy calldata s, bytes32 expectedIntent) external nonReentrant returns (bytes32 intent) {
        bytes32 id = digest(s);
        Progress storage p = progress[id];
        if (p.state != State.Active || block.timestamp >= p.expiry || reserved[s.source] != id) revert Blocked();
        address trigger = allowedTrigger[id];
        if (trigger != address(0) && msg.sender != trigger) revert UnauthorizedTrigger();
        // A delayed transaction must never follow the cursor to a different THEN.
        intent = orderIntent(id, p.stage, p.action);
        if (intent != expectedIntent || intent == 0) revert UnexpectedIntent();
        uint128 clientId = uint128(uint256(intent));
        if (clientId == 0 || receipts[intent].size != 0 || boundary.submittedIntent(clientId) != 0)
            revert Blocked();

        Stage calldata g = s.stages[p.stage];
        Action calldata a = g.actions[p.action];
        if (reserved[a.hedge] != id) revert Blocked();
        IEavefiBoundary.Snapshot memory f = snapshot(s.owner, s.source, HedgeAccount(a.hedge, a.asset, a.leverage), true);
        if (f.bindingId != registeredBinding[a.hedge] || f.sequence <= p.sequence ||
            (p.lastFill > 0 && f.observed <= p.lastFill)) revert Blocked();
        uint8[4] memory fields;
        includeConditions(g, fields);
        fields[a.asset] |= _tradeFields();
        IEaveRead.MarketSnapshot memory market = marketSnapshot(s.source, fields);
        if (market.sequence != f.sequence || (p.lastFill > 0 && market.observed <= p.lastFill)) revert Blocked();
        checkConditions(g, market);
        (uint64 size, uint64 price, uint64 cap) = quote(a, market.markets[a.asset], f, filled[id][a.asset]);

        _bindTrigger(intent);
        p.sequence = f.sequence;
        pending[id] = intent;
        receipts[intent] = Receipt(id, size, price, cap, 0, 0, a.asset, false);
        change(id, State.Submitted);
        // A shortfall or rejected transfer rolls back the whole request before venue dispatch.
        _reserveRoyalty(intent, cap, f.royaltyBudget);
        emit Requested(id, intent, a.asset, size, price);
        _submit(intent, a, size, price, cap, p.expiry, f);
        if (boundary.submittedIntent(clientId) != intent) revert Blocked();
    }

    function _submit(bytes32 intent, Action calldata a, uint64 size, uint64 price, uint64 cap,
        uint64 expiry, IEavefiBoundary.Snapshot memory f) internal virtual
    {
        boundary.requestIocSell(intent, a.hedge, a.asset, size, price, cap, expiry, a.leverage,
            a.budgetUsd, keccak256(abi.encode(f)));
    }

    // Settlement and recovery

    /// @notice Accepts the boundary's cumulative final totals after independent verification.
    function settle(bytes32 intent, uint64 actual, uint64 notionalUsd) external nonReentrant {
        if (msg.sender != address(boundary)) revert Blocked();
        // A callback is only a notification. Even a zero fill must match the
        // same verified final record as recovery. Replays use the stored totals.
        Receipt storage r = receipts[intent];
        if (!r.settled) {
            (uint64 size, uint64 usd) = _terminal(intent);
            if (size != actual || usd != notionalUsd) revert Blocked();
        }
        _settle(intent, actual, notionalUsd);
    }

    function _terminal(bytes32 intent) private view returns (uint64 actual, uint64 notionalUsd) {
        (bytes32 verified, bool finalized, uint64 size, uint64 usd) = boundary.terminalResult(intent);
        if (!finalized || verified != intent) revert Blocked();
        return (size, usd);
    }

    /// @notice Anyone may recover a missed callback, including after expiry.
    function reconcile(bytes32 intent) external nonReentrant {
        Receipt storage r = receipts[intent];
        if (r.size == 0) revert Blocked();
        if (r.settled) return;
        (uint64 actual, uint64 notionalUsd) = _terminal(intent);
        _settle(intent, actual, notionalUsd);
    }

    function _validFill(bytes32, Receipt storage r, uint64 actual, uint64 usd) internal view virtual returns (bool) {
        return usd >= uint256(actual) * r.price / 1e8;
    }

    function _settle(bytes32 intent, uint64 actual, uint64 notionalUsd) private {
        Receipt storage r = receipts[intent];
        if (r.size == 0 || actual > r.size || actual % lot(r.asset) != 0) revert Blocked();
        // Use the final cumulative fill value, never mark price or the order's requested size.
        if ((actual == 0) != (notionalUsd == 0) ||
            !_validFill(intent, r, actual, notionalUsd)) revert Blocked();
        if (r.settled) {
            if (actual != r.actual || notionalUsd != r.notionalUsd) revert Blocked();
            return;
        }
        bytes32 id = r.strategy;
        Progress storage p = progress[id];
        if (p.state != State.Submitted || pending[id] != intent) revert Blocked();
        delete pending[id];
        r.actual = actual;
        r.notionalUsd = notionalUsd;
        r.settled = true;
        emit Settled(intent, actual, notionalUsd);
        _settleRoyalty(intent, notionalUsd, r.maxUsd);
        if (actual == 0) {
            change(id, State.Failed);
            return;
        }
        ++filledAccounts[id];
        filled[id][r.asset] += actual;
        p.lastFill = uint64(block.timestamp);
        if (notionalUsd > r.maxUsd) {
            // Preserve actual exposure for releaseClosed, never advance the cursor.
            emit LimitExceeded(id, intent, r.maxUsd, notionalUsd);
            change(id, State.OverLimit);
            return;
        }
        if (actual < r.size) {
            change(id, State.Partial);
            return;
        }
        if (++p.action == counts[id][p.stage]) {
            p.action = 0;
            ++p.stage;
        }
        if (p.stage == counts[id].length) change(id, State.Filled);
        else if (stopAfterPending[id]) {
            change(id, State.Cancelled);
            emit StrategyCancelled(id, p.owner);
        } else change(id, block.timestamp >= p.expiry ? State.Expired : State.Active);
    }

    // Termination and account release

    /// Stop subsequent THENs without claiming a submitted Core IOC was cancelled.
    function _cancelRemaining(bytes32 id, bytes32 expectedIntent) internal {
        Progress storage p = progress[id];
        if (msg.sender != p.owner || p.state != State.Submitted || pending[id] != expectedIntent ||
            stopAfterPending[id] || (p.stage + 1 == counts[id].length &&
            p.action + 1 == counts[id][p.stage])) revert Blocked();
        stopAfterPending[id] = true;
        emit StopRequested(id, expectedIntent);
    }

    /// @notice Only the owner can cancel while active and before the deadline.
    function cancel(bytes32 id) external nonReentrant {
        _cancel(id);
        emit StrategyCancelled(id, msg.sender);
    }

    function _cancel(bytes32 id) private {
        Progress storage p = progress[id];
        if (p.state != State.Active || p.owner != msg.sender || block.timestamp >= p.expiry) revert Blocked();
        change(id, State.Cancelled);
    }

    /// @notice Finalize an active strategy once its deadline is reached. Pending orders must settle.
    function expire(bytes32 id) external nonReentrant {
        Progress storage p = progress[id];
        if (p.state != State.Active || block.timestamp < p.expiry) revert Blocked();
        change(id, State.Expired);
    }

    /// @notice Releases a finished strategy only after every filled hedge is proven empty.
    function releaseClosed(bytes32 id) external nonReentrant {
        Progress storage p = progress[id];
        if (p.lastFill == 0 || p.state == State.Active || p.state == State.Submitted ||
            reserved[p.source] != id) revert Blocked();
        // Read the current HyperCore sequence even if no market fields are needed.
        uint8[4] memory fields;
        IEaveRead.MarketSnapshot memory current = marketSnapshot(p.source, fields);
        if (current.sequence <= p.sequence || current.observed <= p.lastFill) revert Blocked();
        for (uint i; i < filledAccounts[id]; ++i) {
            IEavefiBoundary.Snapshot memory f = snapshot(p.owner, p.source, accounts[id][i], false);
            if (current.sequence != f.sequence || f.observed <= p.lastFill) revert Blocked();
        }
        release(id);
    }

    function release(bytes32 id) private {
        delete reserved[progress[id].source];
        for (uint i; i < accounts[id].length; ++i) {
            address hedge = accounts[id][i].hedge;
            delete reserved[hedge];
            delete registeredBinding[hedge];
        }
        emit Released(id);
    }

    function change(bytes32 id, State state) private {
        Progress storage p = progress[id];
        p.state = state;
        if (p.lastFill == 0 && (state == State.Failed || state == State.Cancelled || state == State.Expired)) release(id);
        emit Changed(id, p.owner, state, p.stage, p.action);
    }
}
