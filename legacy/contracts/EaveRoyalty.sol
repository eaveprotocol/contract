// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "./EaveTrigger.sol";
import "./EaveUsage.sol";
import "./Rules.sol";

// Local, authenticated test boundary, not a claim about a Kinetiq deployment.
interface IOrderLane is IMarks {
    struct Account {
        Rules.Book book;
        uint64 observed;
        uint64 sequence;
        bool linkedOwner;
        bool authorized;
        bool flatIsolatedOneX;
        bool complete;
    }
    function inspect(address owner, address source, address hedge) external view returns (Account memory);
    function terminal(bytes32 key) external view returns (bool ready, uint64 actual, uint128 gross);
    function sendIoc(
        bytes32 key,
        address hedge,
        uint256 size,
        uint256 limit,
        uint256 cap,
        uint64 expiry
    ) external;
}

contract EaveRoyalty is EaveUsage, IRoyalty {
    // Integer parts per million preserve fractional basis points (3.5 + 1.5 bp).
    uint256 public constant EAVE_PPM = 350;
    uint256 public constant RUNNER_PPM = 150;
    uint256 public constant TOTAL_PPM = EAVE_PPM + RUNNER_PPM;
    enum State {
        None,
        Active,
        Submitted,
        Filled,
        Partial,
        Failed,
        Cancelled,
        Expired
    }
    struct Rule {
        uint8 join;
        uint8 op;
        int64 value;
    }
    struct Plan {
        address source;
        address hedge;
        Rules.Plan order;
        uint64 expires;
        uint64 nonce;
        EaveTrigger.Gate gate;
        uint64 refillMicros;
        uint16 maxImpactBps;
    }
    struct ContractRow {
        address owner;
        address runner;
        State state;
        uint64 requested;
        uint64 limit;
        uint64 filled;
        uint64 confirmed;
        uint128 gross;
        uint128 withheld;
    }
    address public immutable treasury;
    address public immutable confirmationPayee;
    IOrderLane public immutable lane;
    EaveTrigger public immutable trigger;
    mapping(bytes32 => Plan) public plans;
    mapping(bytes32 => ContractRow) public rows;
    mapping(bytes32 => Rule[]) private extra;
    mapping(address => mapping(uint64 => bool)) public spentNonce;
    mapping(address => bytes32) public reservation;
    event Created(bytes32 indexed key, address indexed owner, address indexed trigger, bytes32 config);
    event Submitted(
        bytes32 indexed key,
        address indexed runner,
        uint256 size,
        uint256 limit,
        uint256 withheld
    );
    event Settled(
        bytes32 indexed key,
        address indexed runner,
        uint256 actual,
        uint256 gross,
        uint256 eaveMicros,
        uint256 runnerMicros
    );
    event Ended(bytes32 indexed key, State state);
    event Closed(bytes32 indexed key);
    constructor(
        IOrderLane l,
        address company,
        address callbackPayee,
        IERC20 cashToken,
        IUsagePool venue
    ) EaveUsage(cashToken, venue) {
        if (company == address(0) || callbackPayee == address(0)) revert Invalid();
        treasury = company;
        confirmationPayee = callbackPayee;
        lane = l;
        trigger = new EaveTrigger(l);
    }
    function _liveOwner(bytes32 key) internal view override returns (address) {
        if (rows[key].state != State.Active || block.timestamp >= plans[key].expires) return address(0);
        return rows[key].owner;
    }
    function _fundingChanged(bytes32 key) internal override {
        trigger.fundingChanged(key, usage[key].credit, usage[key].budget);
    }
    function _hypePrice() internal view override returns (uint64) {
        (uint64[4] memory p, , ) = trigger.snapshot();
        return p[2];
    }
    function _account(
        address owner,
        Plan memory p,
        bool open
    ) private view returns (IOrderLane.Account memory a) {
        a = lane.inspect(owner, p.source, p.hedge);
        if (
            !a.complete ||
            !a.flatIsolatedOneX ||
            !a.linkedOwner ||
            (open && !a.authorized) ||
            a.observed > block.timestamp ||
            block.timestamp - a.observed > 5 ||
            a.sequence == 0 ||
            (open && (a.book.bid == 0 || a.book.mark == 0))
        ) revert Blocked();
    }
    function ruleSet(bytes32 key) external view returns (Rule[] memory) {
        return extra[key];
    }
    // Direct user call is the authorization. Scope, callback, expiry and swap limit are immutable.
    function create(
        Plan memory p,
        Rule[] calldata rules
    ) external payable nonReentrant returns (bytes32 key) {
        if (
            p.source == address(0) ||
            p.hedge == address(0) ||
            p.source == p.hedge ||
            reservation[p.source] != 0 ||
            reservation[p.hedge] != 0 ||
            spentNonce[msg.sender][p.nonce] ||
            p.expires <= block.timestamp ||
            p.expires > block.timestamp + 7 days ||
            !Rules.valid(p.order) ||
            rules.length > 11 ||
            (rules.length > 0 && p.order.useFunding)
        ) revert Invalid();
        _account(msg.sender, p, true);
        bytes32 hash = keccak256(abi.encode(p, rules, msg.value));
        key = keccak256(abi.encode(block.chainid, address(this), msg.sender, hash));
        if (rows[key].state != State.None) revert Invalid();
        _registerRules(key, p, rules);
        spentNonce[msg.sender][p.nonce] = true;
        reservation[p.source] = key;
        reservation[p.hedge] = key;
        plans[key] = p;
        ContractRow storage r = rows[key];
        r.owner = msg.sender;
        r.state = State.Active;
        _fund(key, p.refillMicros, p.maxImpactBps);
        trigger.register(key, msg.sender, p.gate, p.expires, uint128(msg.value), p.refillMicros);
        emit Created(key, msg.sender, address(trigger), hash);
    }
    function _registerRules(bytes32 key, Plan memory p, Rule[] calldata rules) private {
        bool hasOr;
        for (uint i; i < rules.length; ++i) {
            Rule calldata x = rules[i];
            if (x.join != 1 && x.join != 2) revert Invalid();
            if (
                x.op > 5 ||
                (
                    x.op < 4
                        ? (x.value <= 0 || x.value > 1e13 || x.value % 10000 != 0)
                        : (x.value < -1e10 || x.value > 1e10)
                )
            ) revert Invalid();
            if (x.join == 2) hasOr = true;
            extra[key].push(x);
        }
        // Any is the conservative index for OR groups that can pass without the first price.
        // An explicit additional cross-market gate is always conjunctive.
        if (p.gate.asset == 2) {
            if (hasOr) {
                if (p.gate.direction != EaveTrigger.Direction.Any) revert Invalid();
            } else if (p.gate.direction != EaveTrigger.Direction.Below || p.gate.price != p.order.trigger)
                revert Invalid();
        } else if (p.gate.direction == EaveTrigger.Direction.Any) revert Invalid();
    }
    function _quote(
        bytes32 key,
        uint64 sequence,
        uint64 feedPrice
    ) private view returns (uint256 size, uint256 limit) {
        Plan memory p = plans[key];
        address owner = _liveOwner(key);
        if (owner == address(0) || reservation[p.source] != key || reservation[p.hedge] != key)
            revert Blocked();
        IOrderLane.Account memory a = _account(owner, p, true);
        (uint64[4] memory prices, , uint64 current) = trigger.snapshot();
        if (
            a.sequence != sequence ||
            current != sequence ||
            prices[p.gate.asset] != feedPrice ||
            a.book.mark != prices[2]
        ) revert Blocked();
        bool group = a.book.mark <= p.order.trigger;
        bool passed;
        Rule[] storage rs = extra[key];
        for (uint256 i; i < rs.length; i++) {
            Rule memory x = rs[i];
            if (x.join == 2) {
                passed = passed || group;
                group = true;
            }
            int256 value = x.op < 2
                ? int256(uint256(a.book.mark))
                : x.op < 4
                    ? int256(uint256(a.book.bid))
                    : int256(a.book.funding);
            group = group && (x.op % 2 == 0 ? value <= x.value : value >= x.value);
        }
        if (!(group || passed)) revert Blocked();
        p.order.trigger = type(uint64).max;
        uint256 code;
        (code, size, limit) = Rules.quote(p.order, a.book);
        if (code != 0) revert Blocked();
    }
    function onPriceTrigger(bytes32 key, address runner, uint64 seq, uint64 mark) external nonReentrant {
        uint256 start = gasleft();
        if (start < REQUEST_UNITS || msg.sender != address(trigger) || runner == address(0)) revert Blocked();
        (uint256 size, uint256 limit) = _quote(key, seq, mark);
        _reserve(key);
        ContractRow storage r = rows[key];
        Plan storage p = plans[key];
        r.runner = runner;
        r.state = State.Submitted;
        r.requested = uint64(size);
        r.limit = uint64(limit);
        // Only reserve on submission, up to the order's 5 bp ceiling.
        uint256 hold = feeCeiling(p.order.maxUsd);
        r.withheld = uint128(hold);
        _pull(r.owner, hold);
        lane.sendIoc(key, p.hedge, size, limit, p.order.maxUsd, p.expires);
        emit Submitted(key, runner, size, limit, hold);
        _charge(key, runner, start, false);
    }
    // maxUsd has 8 decimals. ppm and USDC both use 6. Round the hold up.
    function feeCeiling(uint64 maxUsd) public pure returns (uint256) {
        return (uint256(maxUsd) * TOTAL_PPM + 1e8 - 1) / 1e8;
    }
    function split(uint256 gross) public pure returns (uint256 eave, uint256 runner) {
        // Gross is the sum of executed size(1e8) * price(1e8). Round only at micro-USDC.
        uint256 total = (gross * TOTAL_PPM + 5e15) / 1e16;
        runner = (gross * RUNNER_PPM + 5e15) / 1e16;
        eave = total - runner;
    }
    function settle(bytes32 key, uint64 actual, uint128 gross) external nonReentrant {
        if (msg.sender != address(lane)) revert Blocked();
        _settle(key, actual, gross, confirmationPayee, gasleft());
    }
    // If callback delivery fails, any address may relay the authenticated
    // terminal record. No timeout can convert an unknown result into a zero fill.
    function reconcile(bytes32 key) external nonReentrant {
        uint256 start = gasleft();
        if (rows[key].state != State.Submitted) revert Blocked();
        (bool ready, uint64 actual, uint128 gross) = lane.terminal(key);
        if (!ready) revert Blocked();
        _settle(key, actual, gross, msg.sender, start);
    }
    function _settle(bytes32 key, uint64 actual, uint128 gross, address gasPayee, uint256 start) private {
        ContractRow storage r = rows[key];
        if (r.requested == 0) revert Blocked();
        if (r.state != State.Submitted) {
            if (r.filled != actual || r.gross != gross) revert Blocked();
            return;
        }
        // Avoid an estimate with zero effective gas price understating the
        // cold storage writes of a reimbursed callback. Unused gas is returned.
        if (start < RECEIPT_UNITS) revert Blocked();
        if (
            actual > r.requested ||
            actual % 1e6 != 0 ||
            (actual == 0) != (gross == 0) ||
            uint256(actual) * r.limit > gross ||
            uint256(gross) * r.requested > uint256(plans[key].order.maxUsd) * 1e8 * actual
        ) revert Invalid();
        (uint256 q, uint256 k) = split(gross);
        r.state = actual == 0
            ? State.Failed
            : actual == r.requested
                ? State.Filled
                : State.Partial;
        r.confirmed = uint64(block.timestamp);
        r.filled = actual;
        r.gross = gross;
        usdcDue[treasury] += q;
        usdcDue[r.runner] += k;
        usdcDue[r.owner] += r.withheld - q - k;
        r.withheld = 0;
        if (actual == 0) _unlock(key);
        emit Settled(key, r.runner, actual, gross, q, k);
        _charge(key, gasPayee, start, true);
        _release(key, r.owner);
    }
    function _unlock(bytes32 key) private {
        Plan storage p = plans[key];
        if (reservation[p.source] != key || reservation[p.hedge] != key) revert Blocked();
        delete reservation[p.source];
        delete reservation[p.hedge];
    }
    function releaseClosed(bytes32 key) external nonReentrant {
        ContractRow storage r = rows[key];
        if (r.filled == 0 || _account(r.owner, plans[key], false).observed <= r.confirmed) revert Blocked();
        _unlock(key);
        emit Closed(key);
    }
    function cancel(bytes32 key) external nonReentrant {
        _cancel(key);
    }
    // Optional single-call owner refund. The ordinary cancel path remains
    // available if the receiving contract cannot accept a native transfer.
    function cancelAndClaim(bytes32 key) external nonReentrant {
        if (rows[key].owner != msg.sender) revert Blocked();
        uint256 native = usage[key].credit;
        uint256 cash = usage[key].budget;
        _cancel(key);
        _payout(native, cash);
    }
    function _cancel(bytes32 key) private {
        ContractRow storage r = rows[key];
        bool expired = plans[key].expires <= block.timestamp;
        if (r.state != State.Active || (!expired && msg.sender != r.owner)) revert Blocked();
        r.state = expired ? State.Expired : State.Cancelled;
        trigger.remove(key);
        _unlock(key);
        _release(key, r.owner);
        emit Ended(key, r.state);
    }
}
