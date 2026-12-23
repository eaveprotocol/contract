// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SpotCore, SpendMath, EavefiSpotMarket, EavefiSpotAccount, hypeToken} from "../v1/EavefiSpotMarket.sol";
import {Action, Side, Outcome, IRegistry, IStrategy} from "./StrategyTypes.sol";

/// Spot spend, fees and balances are in native Core E8 units for both supported tokens.
/// GTC and single IOC orders have one leg. A paired IOC exit uses only the net buy credit.
contract UnifiedSpot is ReentrancyGuard, SpendMath {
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
        EavefiSpotAccount wallet;
        State state;
        uint64 height;
        uint64 retryAfter;
        uint64 beforeHype;
        uint64 beforeUsdc;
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
    struct Transfer {
        uint64 height;
        uint64 balance;
        uint64 amount;
        uint8 part; // 1 protocol, 2 provider, 3 owner
        bool includesReturn;
    }

    EavefiSpotMarket public market;
    IRegistry public immutable registry;
    mapping(bytes32 => bool) public complete;
    uint64 private constant WAIT = 10 minutes;
    mapping(bytes32 => uint64) public zeroCheck;
    mapping(bytes32 => mapping(uint64 => uint64)) public failedHeight;
    event FailureReported(bytes32 indexed id, uint64 token, uint64 height);
    event FeeReopened(bytes32 indexed id, uint64 token, uint64 height);
    mapping(bytes32 => mapping(uint64 => uint64)) public sentAt;
    event EmptyObserved(bytes32 indexed id, uint128 cloid, uint64 height);
    event NetSale(bytes32 indexed id, uint64 received);
    event ReleasedByRecipient(bytes32 indexed id, uint64 token, uint8 part);
    event ReturnReset(bytes32 indexed id, uint64 token, uint64 height);
    mapping(bytes32 => Policy) public policies;
    mapping(bytes32 => Order) public orders;
    mapping(bytes32 => mapping(uint64 => Fees)) public fees;
    mapping(bytes32 => mapping(uint64 => Transfer)) public pending;
    mapping(bytes32 => mapping(uint64 => uint64)) public withdrawalId;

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
    event Sent(bytes32 indexed id, uint64 indexed token, uint8 part, address to, uint64 amount);
    event Debited(bytes32 indexed id, uint64 indexed token, uint8 part, uint64 amount);

    constructor(IRegistry root) {
        registry = root;
        market = new EavefiSpotMarket(address(root), root.treasury());
    }

    function validate(Action calldata a) external view {
        if (
            a.side > Side.SpotSell ||
            a.size != 0 ||
            a.maxUsd != 0 ||
            a.ratio != 0 ||
            a.leverage != 0 ||
            a.slippageBps != 0 ||
            a.gainBps > 10_000 ||
            (a.gainBps != 0 && (a.gtc || a.side != Side.SpotBuy)) ||
            (a.gtc ? a.cancelBid == 0 : a.cancelBid != 0 || a.cancelAbove)
        ) revert Blocked();
        if (a.gtc && a.side == Side.SpotBuy && (a.cancelAbove ? a.cancelBid <= a.limit : a.cancelBid < a.limit))
            revert Blocked();
        market.quote(a.side == Side.SpotBuy, a.limit, a.budget);
    }

    function provision(bytes32 id) external nonReentrant returns (address) {
        address user = registry.ownerOf(msg.sender);
        Order storage o = orders[id];
        if (user == address(0) || o.owner != address(0) || !SpotCore.active(user)) revert Blocked();
        o.owner = user;
        o.wallet = market.createAccount(user);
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

    function quote(
        bool buy,
        uint64 price,
        uint64 budget
    ) public view returns (uint64 size, uint64 spend, uint64 protocol, uint64 reward) {
        return market.quote(buy, price, budget);
    }

    function book() public view returns (uint64 bid, uint64 ask) {
        return market.book();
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
            (o.size, , , ) = market.quote(action.side == Side.SpotBuy, action.limit, action.budget);
            o.price = action.limit;
            o.cloid = uint128(uint256(intent));
            if (o.cloid == 0) revert Blocked();
        }
        Policy memory p = policies[id];
        (uint64 b, uint64 a) = book();
        bool buy = !o.exit && p.buy;
        if (o.exit && b < o.price) revert Blocked();
        if (p.ioc ? (buy ? a > o.price : b < o.price) : _met(b, p.cancelBid, p.cancelAbove)) revert Blocked();
        if (o.exit) o.price = b;
        (uint64 hype, uint64 heldHype, uint64 basis) = o.wallet.inventory(hypeToken());
        (uint64 usdc, uint64 heldUsdc, ) = o.wallet.inventory(0);
        uint256 value = (uint256(o.size) * o.price) / 1e8;
        if (
            heldHype != 0 ||
            heldUsdc != 0 ||
            value > 1000e8 ||
            value < 10e8 ||
            (p.ioc && buy && uint256(o.size) * a < 10e16)
        ) revert Blocked();
        uint64 spend = buy ? uint64(value) : o.size;
        (uint64 protocol, uint64 reward) = split(spend);
        uint64 token = buy ? 0 : hypeToken();
        address recipient = registry.treasury();
        if (
            !SpotCore.active(provider) ||
            !SpotCore.active(recipient) ||
            (buy ? usdc : hype) < spend + protocol + reward ||
            recipient == address(o.wallet) ||
            provider == address(o.wallet) ||
            fees[id][token].recipient != address(0)
        ) revert Blocked();
        fees[id][token] = Fees(recipient, provider, protocol, reward, false);
        o.beforeHype = hype;
        o.beforeUsdc = usdc;
        o.beforeBasis = basis;
        o.height = SpotCore.height();
        o.retryAfter = uint64(block.timestamp) + (p.ioc ? WAIT : 0);
        o.state = State.Submitted;
        emit Reserved(id, token, recipient, provider, protocol, reward);
        o.wallet.place(buy, o.price, o.size, p.ioc, o.cloid);
        emit Placed(id, o.cloid, buy, o.size, o.price);
    }

    function stop(bytes32 id) external nonReentrant {
        Order storage o = orders[id];
        // Only release an unused wallet when the strategy itself cannot submit again.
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
                (uint64 b, ) = book();
                if (!_met(b, p.cancelBid, p.cancelAbove)) revert Blocked();
            }
        }
        uint64 h = SpotCore.height();
        (, uint64 hold, ) = o.wallet.inventory(p.buy ? 0 : hypeToken());
        if (h <= o.height || hold == 0) revert Blocked();
        if (!retired) o.state = State.CancelRequested;
        o.height = h;
        o.retryAfter = uint64(block.timestamp + 30);
        o.wallet.cancel(o.cloid);
        emit CancelRequested(id, msg.sender, o.cloid);
    }

    /// Core reports net proceeds. For a sell the royalty base is the HYPE
    /// debit, so the exact pre-fee USDC proceeds need never be guessed.
    function settle(bytes32 id, uint128 expected) external nonReentrant {
        Order storage o = orders[id];
        (uint64 amount, , ) = o.wallet.inventory(hypeToken());
        bool buy = policies[id].buy && !o.exit;
        uint64 filled;
        if (buy && amount > o.beforeHype) {
            uint256 received = amount - o.beforeHype;
            uint256 lots = (received + LOT - 1) / LOT;
            // At most 10bp withheld. Multiple possible gross lot counts
            // require the owner's fill evidence, especially for paired exits.
            if (lots * LOT > o.size || (lots * LOT != o.size && (lots + 1) * LOT * 999 <= received * 1000))
                revert Blocked();
            filled = uint64(lots * LOT);
        } else if (!buy && amount < o.beforeHype) {
            filled = o.beforeHype - amount;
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
            filled % LOT != 0 ||
            (filled < o.size && !p.ioc && o.state != State.CancelRequested)
        ) revert Blocked();
        (uint64 hype, uint64 holdHype, uint64 basis) = o.wallet.inventory(hypeToken());
        (uint64 usdc, uint64 holdUsd, ) = o.wallet.inventory(0);
        if (holdHype != 0 || holdUsd != 0) revert Blocked();
        bool buy = !o.exit && p.buy;
        uint64 net;
        if (filled == 0) {
            if (usd != 0 || hype != o.beforeHype || usdc != o.beforeUsdc || basis != o.beforeBasis)
                revert Blocked();
            // An unchanged balance in one later block is not a rejection.
            // Take two spaced observations, invalidated by any fill or hold.
            if (p.ioc) {
                if (block.timestamp < o.retryAfter) revert Blocked();
                if (zeroCheck[id] == 0) {
                    zeroCheck[id] = SpotCore.height();
                    o.retryAfter = uint64(block.timestamp) + WAIT;
                    o.height = zeroCheck[id];
                    emit EmptyObserved(id, expected, zeroCheck[id]);
                    return;
                }
                if (SpotCore.height() <= zeroCheck[id]) revert Blocked();
            } else if (o.state != State.CancelRequested) revert Blocked();
        } else {
            uint64 limit = uint64((uint256(filled) * o.price) / 1e8);
            if (buy) {
                if (usdc >= o.beforeUsdc || hype <= o.beforeHype) revert Blocked();
                if (relay) {
                    usd = o.beforeUsdc - usdc;
                    if (uint256(o.beforeBasis) + usd != basis) revert Blocked();
                }
                if (usd > limit || usd != o.beforeUsdc - usdc) revert Blocked();
                net = hype - o.beforeHype;
            } else {
                if (hype >= o.beforeHype || usdc <= o.beforeUsdc || filled != o.beforeHype - hype) revert Blocked();
                net = usdc - o.beforeUsdc;
                if (relay) {
                    if (uint256(net) * 1000 < uint256(limit) * 999) revert Blocked();
                    emit NetSale(id, net);
                    // Zero signals unknown gross. Never report an inferred gross fill.
                } else if (usd < limit) revert Blocked();
            }
            uint64 gross = buy ? filled : usd;
            if ((buy || !relay) && (usd == 0 || net > gross || uint256(net) * 1000 < uint256(gross) * 999))
                revert Blocked();
        }
        uint64 token = buy ? 0 : hypeToken();
        Fees storage f = fees[id][token];
        (uint64 protocol, uint64 reward) = split(buy ? usd : filled);
        uint64 released = f.protocol + f.reward - protocol - reward;
        f.protocol = protocol;
        f.reward = reward;
        f.settled = true;
        delete zeroCheck[id];
        emit Settled(id, token, filled, usd, protocol, reward, released);
        if (buy && p.gainBps != 0 && filled == o.size && !o.stopAfter && block.timestamp < p.expiry) {
            uint64 target = market.takeProfitPrice(usd, filled, p.gainBps);
            // A small net buy may not support a minimum-size exit. Never strand the buy settlement.
            try this.quote(false, target, net) returns (uint64 size, uint64, uint64, uint64) {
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
        (, uint64 heldHype, ) = o.wallet.inventory(hypeToken());
        (, uint64 heldUsdc, ) = o.wallet.inventory(0);
        if (heldHype != 0 || heldUsdc != 0) revert Blocked();
        // Never retire a provable no-fill or a filled order to skip fees.
        (uint64 h, , uint64 basis) = o.wallet.inventory(hypeToken());
        (uint64 u, , ) = o.wallet.inventory(0);
        if (
            h == o.beforeHype &&
            u == o.beforeUsdc &&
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
        uint64 token = policies[id].buy && !o.exit ? 0 : hypeToken();
        Fees storage f = fees[id][token];
        if (o.state != State.Stopped || f.settled || f.recipient == address(0)) revert Blocked();
        uint8 mask;
        if (msg.sender == o.owner) mask |= 1;
        if (msg.sender == f.recipient) mask |= 2;
        if (msg.sender == f.provider) mask |= 4;
        bytes32 key = keccak256(abi.encode(id, spent));
        if (mask == 0 || agreement[key] & mask != 0) revert Blocked();
        (uint64 protocol, uint64 reward) = split(spent);
        if (protocol > f.protocol || reward > f.reward) revert Blocked();
        agreement[key] |= mask;
        emit RetiredSpend(id, msg.sender, spent, agreement[key]);
        if (agreement[key] == 7) {
            f.protocol = protocol;
            f.reward = reward;
            f.settled = true;
        }
    }

    /// Unreleased reservations remain inside the child and cannot be withdrawn.
    function available(bytes32 id, uint64 token) public view returns (uint64 amount) {
        if (token != 0 && token != hypeToken()) revert Blocked();
        (uint64 total, uint64 held, ) = orders[id].wallet.inventory(token);
        Fees storage f = fees[id][token];
        uint256 locked = uint256(held) + f.protocol + f.reward;
        return total > locked ? uint64(total - locked) : 0;
    }

    /// Anyone may relay a settled payout. Transfers never take a destination or
    /// amount from the caller. A pending send cannot be retried or withdrawn twice.
    function pay(bytes32 id, uint64 token, uint8 part) external nonReentrant {
        Order storage o = orders[id];
        Fees storage f = fees[id][token];
        if ((o.state != State.Closed && o.state != State.Stopped) || !f.settled || (part != 1 && part != 2))
            revert Blocked();
        _send(id, token, part, part == 1 ? f.recipient : f.provider, part == 1 ? f.protocol : f.reward);
    }

    function withdraw(bytes32 id, uint64 token, uint64 next) external nonReentrant {
        Order storage o = orders[id];
        if (
            msg.sender != o.owner ||
            (o.state != State.Closed && o.state != State.Stopped) ||
            next != withdrawalId[id][token] + 1
        ) revert Blocked();
        withdrawalId[id][token] = next;
        uint64 amount = available(id, token);
        Transfer storage t = pending[id][token];
        if (t.height == 0) {
            _send(id, token, 3, o.owner, amount);
        } else {
            uint64 height = SpotCore.height();
            if (t.includesReturn || height <= t.height || amount == 0) revert Blocked();
            sentAt[id][token] = uint64(block.timestamp);
            t.includesReturn = true;
            t.height = height;
            t.amount += amount;
            o.wallet.send(o.owner, token, amount);
            emit Sent(id, token, 3, o.owner, amount);
        }
    }

    function _send(bytes32 id, uint64 token, uint8 part, address to, uint64 amount) private {
        EavefiSpotAccount wallet = orders[id].wallet;
        (uint64 balance, uint64 held, ) = wallet.inventory(token);
        if (amount == 0 || pending[id][token].height != 0 || balance - held < amount || !SpotCore.active(to))
            revert Blocked();
        sentAt[id][token] = uint64(block.timestamp);
        pending[id][token] = Transfer(SpotCore.height(), balance, amount, part, part == 3);
        wallet.send(to, token, amount);
        emit Sent(id, token, part, to, amount);
    }

    /// A CoreWriter receipt alone never counts as payment. The wallet is single-use,
    /// closed to trading. If an owner return overlaps a fee, both debits must match.
    function acknowledge(bytes32 id, uint64 token, uint64 height) external nonReentrant {
        Transfer memory t = pending[id][token];
        if (t.height == 0 || t.height != height || SpotCore.height() <= height) revert Blocked();
        (uint64 balance, uint64 held, ) = orders[id].wallet.inventory(token);
        if (held != 0 || uint256(balance) + t.amount != t.balance) revert Blocked();
        delete pending[id][token];
        delete failedHeight[id][token];
        delete sentAt[id][token];
        if (t.part == 1) fees[id][token].protocol = 0;
        if (t.part == 2) fees[id][token].reward = 0;
        emit Debited(id, token, t.part, t.amount);
    }

    /// A recipient can acknowledge an external credit or explicitly waive
    /// its own share. No administrator can clear another address's claim.
    /// With an overlapping return the remaining pending amount is owner-only.
    function releaseShare(bytes32 id, uint64 token, uint8 part, uint64 expectedHeight) external nonReentrant {
        Fees storage f = fees[id][token];
        Transfer storage t = pending[id][token];
        if (
            (orders[id].state != State.Closed && orders[id].state != State.Stopped) ||
            (part != 1 && part != 2) ||
            msg.sender != (part == 1 ? f.recipient : f.provider) ||
            expectedHeight != t.height ||
            (t.height != 0 && t.part != part)
        ) revert Blocked();
        uint64 amount = part == 1 ? f.protocol : f.reward;
        if (amount == 0) revert Blocked();
        if (t.height != 0) {
            if (SpotCore.height() <= t.height) revert Blocked();
            if (t.includesReturn) {
                t.amount -= amount;
                t.balance -= amount;
                t.part = 3;
            } else {
                delete pending[id][token];
                delete sentAt[id][token];
            }
        }
        if (part == 1) f.protocol = 0;
        else f.reward = 0;
        emit ReleasedByRecipient(id, token, part);
    }

    /// No automatic resend on an unchanged balance. The recipient and the
    /// owner must independently check Core history and agree that it failed.
    /// An overlapping owner return may already have been debited.
    function reportFailure(bytes32 id, uint64 token, uint64 height) external nonReentrant {
        Transfer memory t = pending[id][token];
        Fees storage f = fees[id][token];
        if (
            height == 0 ||
            t.height != height ||
            t.part == 3 ||
            block.timestamp < sentAt[id][token] + WAIT ||
            msg.sender != (t.part == 1 ? f.recipient : f.provider)
        ) revert Blocked();
        failedHeight[id][token] = height;
        emit FailureReported(id, token, height);
    }

    function reopenFee(bytes32 id, uint64 token, uint64 height) external nonReentrant {
        Transfer memory t = pending[id][token];
        Order storage o = orders[id];
        if (
            height == 0 ||
            height != t.height ||
            t.part == 3 ||
            failedHeight[id][token] != height ||
            msg.sender != o.owner ||
            SpotCore.height() <= height
        ) revert Blocked();
        (uint64 balance, uint64 hold, ) = o.wallet.inventory(token);
        uint64 fee = t.part == 1 ? fees[id][token].protocol : fees[id][token].reward;
        if (
            hold != 0 ||
            (balance != t.balance && (!t.includesReturn || uint256(balance) + t.amount != uint256(t.balance) + fee))
        ) revert Blocked();
        delete pending[id][token];
        delete failedHeight[id][token];
        delete sentAt[id][token];
        emit FeeReopened(id, token, height);
    }

    /// Manual recovery after checking Core history. Owner-only transfers
    /// cannot redirect funds. This never retries a fee or marks one paid.
    function resetReturn(bytes32 id, uint64 token, uint64 height) external nonReentrant {
        Transfer memory t = pending[id][token];
        if (
            msg.sender != orders[id].owner ||
            height == 0 ||
            height != t.height ||
            t.part != 3 ||
            block.timestamp < sentAt[id][token] + WAIT ||
            SpotCore.height() <= height
        ) revert Blocked();
        delete pending[id][token];
        delete failedHeight[id][token];
        delete sentAt[id][token];
        emit ReturnReset(id, token, height);
    }
}
