// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {IStrategyAccount, AccountFunds} from "./AccountFunds.sol";
import {MarketFees} from "./MarketSpot.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {Action, Side, Outcome, IRegistry, IStrategy} from "./StrategyTypes.sol";

/// Spot spend, fees and balances are in E8 units for the selected base and quote.
/// GTC and single IOC orders have one leg. A paired IOC exit uses only the net buy credit.
contract AccountSpot is ReentrancyGuard {
    error Blocked();
    mapping(bytes32 => CoreMarkets.Pair) private pairs;
    enum State {
        None,
        Ready,
        Submitted,
        CancelRequested,
        Closed,
        Stopped
    }
    struct Policy {
        bool buy;
        bool ioc;
        uint64 price;
        uint64 budget;
        uint64 cancelBid;
        bool cancelAbove;
        uint64 expiry;
        address strategy;
        uint16 gainBps;
    }
    struct Order {
        address owner;
        IStrategyAccount wallet;
        State state;
        uint64 height;
        uint64 retryAfter;
        uint64 beforeBase;
        uint64 beforeQuote;
        uint64 beforeBasis;
        uint64 size;
        uint64 price;
        uint128 cloid;
        bool exit;
        bool stopAfter;
    }
    struct Fees {
        address recipient;
        address provider;
        uint64 protocol;
        uint64 reward;
        bool settled;
    }
    AccountFunds public immutable market;
    mapping(address => mapping(uint64 => uint64)) public reserved;
    IRegistry public immutable registry;
    mapping(bytes32 => bool) public complete;
    uint64 private constant WAIT = 10 minutes;
    mapping(bytes32 => uint64) public zeroCheck;
    event EmptyObserved(bytes32 indexed id, uint128 cloid, uint64 height);
    event NetSale(bytes32 indexed id, uint64 received);
    mapping(bytes32 => Policy) public policies;
    mapping(bytes32 => Order) public orders;
    mapping(bytes32 => mapping(uint64 => Fees)) public fees;

    event Placed(bytes32 indexed id, uint128 cloid, bool buy, uint64 size, uint64 price);
    event CancelRequested(bytes32 indexed id, address caller, uint128 cloid);
    event ExitArmed(bytes32 indexed id, uint64 target, uint64 size);
    event Stopped(bytes32 indexed id);
    event Retired(bytes32 indexed id);
    event Closed(bytes32 indexed id);
    event Reserved(
        bytes32 indexed id,
        uint64 indexed token,
        address treasury,
        address provider,
        uint64 protocol,
        uint64 reward
    );
    event Settled(
        bytes32 indexed id,
        uint64 indexed token,
        uint64 size,
        uint64 usd,
        uint64 protocol,
        uint64 reward,
        uint64 released
    );
    event Debited(bytes32 indexed id, uint64 indexed token, uint8 part, uint64 amount);

    constructor(IRegistry root) {
        registry = root;
        market = new AccountFunds(address(root));
    }

    function provision(bytes32 id, uint32 asset) external nonReentrant returns (address) {
        address user = registry.ownerOf(msg.sender);
        Order storage o = orders[id];
        if (user == address(0) || o.owner != address(0) || !SpotCore.active(user)) revert Blocked();
        o.owner = user;
        o.wallet = IStrategyAccount(msg.sender);
        pairs[id] = CoreMarkets.pair(asset);
        o.state = State.Ready;
        policies[id].strategy = msg.sender;
        return address(o.wallet);
    }

    function sync(bytes32 id) external returns (Outcome) {
        Order storage o = orders[id];
        if (msg.sender != policies[id].strategy) revert Blocked();
        if (o.state == State.Submitted || o.state == State.CancelRequested) this.settle(id, o.cloid);
        if (o.state == State.Closed && complete[id]) return Outcome.Full;
        if (o.state == State.Ready && o.exit) return Outcome.TakeProfit;
        if (o.state == State.Closed || o.state == State.Stopped) return Outcome.Halt;
        return Outcome.Pending;
    }

    function _met(uint64 b, uint64 limit, bool above) private pure returns (bool) {
        return above ? b >= limit : b <= limit;
    }

    function place(
        bytes32 id,
        bytes32 intent,
        Action calldata action,
        uint64 expiry,
        address provider,
        bool takeProfit
    ) external nonReentrant {
        Order storage o = orders[id];
        if (
            msg.sender != policies[id].strategy ||
            o.state != State.Ready ||
            takeProfit != o.exit ||
            market.busy(msg.sender) ||
            block.timestamp >= expiry ||
            !SpotCore.active(address(o.wallet))
        ) revert Blocked();
        if (!takeProfit) {
            policies[id] = Policy(
                action.side == Side.SpotBuy,
                !action.gtc,
                action.limit,
                action.budget,
                action.cancelBid,
                action.cancelAbove,
                expiry,
                msg.sender,
                action.gainBps
            );
            o.size = market.quote(pairs[id].asset, action.side == Side.SpotBuy, action.limit, action.budget);
            o.price = action.limit;
            o.cloid = uint128(uint256(intent));
            if (o.cloid == 0) revert Blocked();
        }
        Policy memory p = policies[id];
        (uint64 b, uint64 a) = market.book(pairs[id].asset);
        bool buy = !o.exit && p.buy;
        if (o.exit && b < o.price) revert Blocked();
        if (p.ioc ? (buy ? a > o.price : b < o.price) : _met(b, p.cancelBid, p.cancelAbove)) revert Blocked();
        if (o.exit) o.price = b;
        (uint64 base, uint64 heldBase, uint64 basis) = market.inventory(address(o.wallet), pairs[id].base);
        (uint64 quoteBalance, uint64 heldQuote, ) = market.inventory(address(o.wallet), pairs[id].quote);
        uint256 value = (uint256(o.size) * o.price) / 1e8;
        if (
            heldBase != 0 ||
            heldQuote != 0 ||
            value > type(uint64).max ||
            value < 10e8 ||
            (p.ioc && buy && uint256(o.size) * a < 10e16)
        ) revert Blocked();
        uint64 spend = buy ? uint64(value) : o.size;
        (uint64 protocol, uint64 reward) = MarketFees.split(buy ? 8 : pairs[id].weiDecimals, spend);
        uint64 token = buy ? pairs[id].quote : pairs[id].base;
        address recipient = registry.treasury();
        if (
            !SpotCore.active(provider) ||
            !SpotCore.active(recipient) ||
            (buy ? quoteBalance : base) < uint256(spend) + protocol + reward + reserved[msg.sender][token] ||
            recipient == address(o.wallet) ||
            provider == address(o.wallet) ||
            fees[id][token].recipient != address(0)
        ) revert Blocked();
        fees[id][token] = Fees(recipient, provider, protocol, reward, false);
        reserved[msg.sender][token] += protocol + reward;
        o.beforeBase = base;
        o.beforeQuote = quoteBalance;
        o.beforeBasis = basis;
        o.height = SpotCore.height();
        o.retryAfter = uint64(block.timestamp) + (p.ioc ? WAIT : 0);
        o.state = State.Submitted;
        emit Reserved(id, token, recipient, provider, protocol, reward);
        o.wallet.submit(pairs[id].asset, buy, o.price, o.size, false, p.ioc, o.cloid);
        emit Placed(id, o.cloid, buy, o.size, o.price);
    }

    function stop(bytes32 id) external nonReentrant {
        Order storage o = orders[id];
        // Only stop an unused action when the strategy itself cannot submit again.
        if (msg.sender != o.owner || o.state != State.Ready || !IStrategy(policies[id].strategy).stopped())
            revert Blocked();
        o.state = State.Stopped;
        emit Stopped(id);
    }

    // From here the frozen V1 accounting and recovery rules apply. The controller
    // supplies only the caller policy and consumes the terminal full-fill flag.
    function cancelOrder(bytes32 id, bool manual) external nonReentrant {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        // A delayed GTC can reach Core after an emergency retirement. The owner
        // must still be able to cancel it without re-enabling settlement or entry.
        bool retired = manual && o.state == State.Stopped && o.height != 0;
        if (
            p.ioc ||
            (!retired && o.state != State.Submitted && o.state != State.CancelRequested) ||
            block.timestamp < o.retryAfter
        ) revert Blocked();
        if (manual) {
            if (msg.sender != o.owner) revert Blocked();
        } else {
            address allowed = IStrategy(p.strategy).trigger();
            if (allowed != address(0) && allowed != msg.sender) revert Blocked();
            if (o.state == State.Submitted && block.timestamp < p.expiry) {
                (uint64 b, ) = market.book(pairs[id].asset);
                if (!_met(b, p.cancelBid, p.cancelAbove)) revert Blocked();
            }
        }
        uint64 h = SpotCore.height();
        (, uint64 hold, ) = market.inventory(address(o.wallet), p.buy ? pairs[id].quote : pairs[id].base);
        if (h <= o.height || hold == 0) revert Blocked();
        if (!retired) o.state = State.CancelRequested;
        o.height = h;
        o.retryAfter = uint64(block.timestamp + 30);
        o.wallet.cancelSpot(pairs[id].asset, o.cloid);
        emit CancelRequested(id, msg.sender, o.cloid);
    }

    /// Core reports net proceeds. For a sell the royalty base is the base
    /// debit, so the exact pre-fee quote proceeds need never be guessed.
    function settle(bytes32 id, uint128 expected) external nonReentrant {
        Order storage o = orders[id];
        (uint64 amount, , ) = market.inventory(address(o.wallet), pairs[id].base);
        bool buy = policies[id].buy && !o.exit;
        uint64 filled;
        if (buy && amount > o.beforeBase) {
            uint256 received = amount - o.beforeBase;
            uint256 lots = (received + pairs[id].lot - 1) / pairs[id].lot;
            // At most 10bp withheld. Multiple possible gross lot counts
            // require the owner's fill evidence, especially for paired exits.
            if (lots * pairs[id].lot > o.size || (lots * pairs[id].lot != o.size && (lots + 1) * pairs[id].lot * 999 <= received * 1000))
                revert Blocked();
            filled = uint64(lots * pairs[id].lot);
        } else if (!buy && amount < o.beforeBase) {
            filled = o.beforeBase - amount;
        }
        _confirm(id, expected, filled, 0, true);
    }

    function confirm(bytes32 id, uint128 expected, uint64 filled, uint64 usd) external nonReentrant {
        if (msg.sender != orders[id].owner) revert Blocked();
        _confirm(id, expected, filled, usd, false);
    }

    function _confirm(bytes32 id, uint128 expected, uint64 filled, uint64 usd, bool relay) private {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if (
            o.cloid != expected ||
            (o.state != State.Submitted && o.state != State.CancelRequested) ||
            SpotCore.height() <= o.height ||
            filled > o.size ||
            filled % pairs[id].lot != 0 ||
            (filled < o.size && !p.ioc && o.state != State.CancelRequested)
        ) revert Blocked();
        bool buy = !o.exit && p.buy;
        uint64 net;
        if (filled == 0) {
            if (!_empty(id, usd)) return;
        } else {
            (usd, net) = _verifyFill(id, filled, usd, relay, buy);
        }
        _record(id, filled, usd, net, buy);
    }

    function _empty(bytes32 id, uint64 usd) private returns (bool) {
        Order storage o = orders[id];
        (uint64 base, uint64 holdBase, uint64 basis) = market.inventory(address(o.wallet), pairs[id].base);
        (uint64 quoteBalance, uint64 holdQuote, ) = market.inventory(address(o.wallet), pairs[id].quote);
        if (holdBase != 0 || holdQuote != 0) revert Blocked();
        if (usd != 0 || base != o.beforeBase || quoteBalance != o.beforeQuote || basis != o.beforeBasis)
            revert Blocked();
        // An unchanged balance in one later block is not a rejection.
        // Take two spaced observations, invalidated by any fill or hold.
        if (policies[id].ioc) {
            if (block.timestamp < o.retryAfter) revert Blocked();
            if (zeroCheck[id] == 0) {
                zeroCheck[id] = SpotCore.height();
                o.retryAfter = uint64(block.timestamp) + WAIT;
                o.height = zeroCheck[id];
                emit EmptyObserved(id, o.cloid, zeroCheck[id]);
                return false;
            }
            if (SpotCore.height() <= zeroCheck[id]) revert Blocked();
        } else if (o.state != State.CancelRequested) revert Blocked();
        return true;
    }

    function _verifyFill(bytes32 id, uint64 filled, uint64 usd, bool relay, bool buy)
        private returns (uint64, uint64 net)
    {
        Order storage o = orders[id];
        (uint64 base, uint64 holdBase, uint64 basis) = market.inventory(address(o.wallet), pairs[id].base);
        (uint64 quoteBalance, uint64 holdQuote, ) = market.inventory(address(o.wallet), pairs[id].quote);
        if (holdBase != 0 || holdQuote != 0) revert Blocked();
        uint64 limit = uint64((uint256(filled) * o.price) / 1e8);
        if (buy) {
            if (quoteBalance >= o.beforeQuote || base <= o.beforeBase) revert Blocked();
            if (relay) {
                usd = o.beforeQuote - quoteBalance;
                if (uint256(o.beforeBasis) + usd != basis) revert Blocked();
            }
            if (usd > limit || usd != o.beforeQuote - quoteBalance) revert Blocked();
            net = base - o.beforeBase;
        } else {
            if (base >= o.beforeBase || quoteBalance <= o.beforeQuote || filled != o.beforeBase - base) revert Blocked();
            net = quoteBalance - o.beforeQuote;
            if (relay) {
                if (uint256(net) * 1000 < uint256(limit) * 999) revert Blocked();
                emit NetSale(id, net);
                // Zero signals unknown gross. Never report an inferred gross fill.
            } else if (usd < limit) revert Blocked();
        }
        uint64 gross = buy ? filled : usd;
        if ((buy || !relay) && (usd == 0 || net > gross || uint256(net) * 1000 < uint256(gross) * 999))
            revert Blocked();
        return (usd, net);
    }

    function _record(bytes32 id, uint64 filled, uint64 usd, uint64 net, bool buy) private {
        Order storage o = orders[id];
        Policy storage p = policies[id];
        uint128 expected = o.cloid;
        uint64 token = buy ? pairs[id].quote : pairs[id].base;
        Fees storage f = fees[id][token];
        (uint64 protocol, uint64 reward) = MarketFees.split(buy ? 8 : pairs[id].weiDecimals, buy ? usd : filled);
        uint64 released = f.protocol + f.reward - protocol - reward;
        reserved[address(o.wallet)][token] -= released;
        f.protocol = protocol;
        f.reward = reward;
        f.settled = true;
        delete zeroCheck[id];
        emit Settled(id, token, filled, usd, protocol, reward, released);
        if (buy && p.gainBps != 0 && filled == o.size && !o.stopAfter && block.timestamp < p.expiry) {
            try market.exitQuote(pairs[id].asset, usd, filled, p.gainBps, net) returns (uint64 target, uint64 size) {
                o.size = size;
                o.price = target;
                o.cloid = expected ^ (uint128(1) << 127);
                if (o.cloid == 0) o.cloid = 1;
                o.exit = true;
                o.state = State.Ready;
                emit ExitArmed(id, target, size);
                return;
            } catch {}
        }
        complete[id] = filled == o.size && (p.gainBps == 0 || o.exit);
        o.state = State.Closed;
        emit Closed(id);
    }

    /// Last resort for an order with no provable terminal result. The owner can
    /// recover free inventory without treating an unknown fill as zero. No replay.
    function retire(bytes32 id, uint128 expected) external {
        // Only static reads and a call back into the guarded settlement path.
        if (_reentrancyGuardEntered()) revert Blocked();
        Order storage o = orders[id];
        if (
            o.owner != msg.sender ||
            o.cloid != expected ||
            SpotCore.height() <= o.height ||
            block.timestamp < o.retryAfter ||
            (o.state == State.Submitted && !policies[id].ioc && block.timestamp < policies[id].expiry) ||
            (o.state != State.Submitted && o.state != State.CancelRequested)
        ) revert Blocked();
        (, uint64 heldBase, ) = market.inventory(address(o.wallet), pairs[id].base);
        (, uint64 heldQuote, ) = market.inventory(address(o.wallet), pairs[id].quote);
        if (heldBase != 0 || heldQuote != 0) revert Blocked();
        // Never retire a provable no-fill or a filled order to skip fees.
        (uint64 h, , uint64 basis) = market.inventory(address(o.wallet), pairs[id].base);
        (uint64 u, , ) = market.inventory(address(o.wallet), pairs[id].quote);
        if (
            h == o.beforeBase &&
            u == o.beforeQuote &&
            basis == o.beforeBasis &&
            (policies[id].ioc || o.state == State.CancelRequested)
        ) revert Blocked();
        o.stopAfter = true;
        try this.settle(id, expected) {
            return;
        } catch {}
        o.state = State.Stopped;
        emit Retired(id);
        emit Stopped(id);
    }

    mapping(bytes32 => uint8) private agreement;
    event RetiredSpend(bytes32 indexed id, address indexed party, uint64 spent, uint8 votes);

    /// If unrelated deposits prevent reconciliation, only unanimous consent
    /// can convert a quarantined reserve into fees. No new orders or recipients.
    function resolveRetired(bytes32 id, uint64 spent) external nonReentrant {
        Order storage o = orders[id];
        uint64 token = policies[id].buy && !o.exit ? pairs[id].quote : pairs[id].base;
        Fees storage f = fees[id][token];
        if (o.state != State.Stopped || f.settled || f.recipient == address(0)) revert Blocked();
        uint8 mask;
        if (msg.sender == o.owner) mask |= 1;
        if (msg.sender == f.recipient) mask |= 2;
        if (msg.sender == f.provider) mask |= 4;
        bytes32 key = keccak256(abi.encode(id, spent));
        if (mask == 0 || agreement[key] & mask != 0) revert Blocked();
        (uint64 protocol, uint64 reward) = MarketFees.split(token == pairs[id].quote ? 8 : pairs[id].weiDecimals, spent);
        if (protocol > f.protocol || reward > f.reward) revert Blocked();
        agreement[key] |= mask;
        emit RetiredSpend(id, msg.sender, spent, agreement[key]);
        if (agreement[key] == 7) {
            reserved[address(o.wallet)][token] -= f.protocol + f.reward - protocol - reward;
            f.protocol = protocol;
            f.reward = reward;
            f.settled = true;
        }
    }

    /// Anyone may relay a settled payout. Transfers never take a destination or
    /// amount from the caller. A pending send cannot be retried or withdrawn twice.
    function pay(bytes32 id, uint64 token, uint8 part) external nonReentrant {
        Order storage o = orders[id];
        Fees storage f = fees[id][token];
        if ((o.state != State.Closed && o.state != State.Stopped) || !f.settled || (part != 1 && part != 2))
            revert Blocked();
        market.pay(address(o.wallet), id, token, part, part == 1 ? f.recipient : f.provider, part == 1 ? f.protocol : f.reward);
    }

    function debited(bytes32 id, uint64 token, uint8 part, uint64 amount) external nonReentrant {
        Fees storage f = fees[id][token];
        if (msg.sender != address(market) || !f.settled || (part == 1 ? f.protocol : f.reward) != amount)
            revert Blocked();
        if (part == 1) f.protocol = 0;
        else f.reward = 0;
        reserved[address(orders[id].wallet)][token] -= amount;
        emit Debited(id, token, part, amount);
    }
}
