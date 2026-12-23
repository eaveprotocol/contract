// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";
import {SpotCore, HYPE_SLOT, HYPE_TOKEN, MAX_V1_DURATION, SPOT_ASSET, CORE} from "./EavefiSpotV1.sol";

interface ISpotTreasuryV1 {
    function treasury() external view returns (address);
    function takeProfitPrice(uint64 usd, uint64 size, uint16 bps) external pure returns (uint64);
}

/// One immutable Core account per strategy. The factory has no generic execution path.
contract EavefiSpendWalletV1 {
    address public immutable owner;
    address public immutable factory;
    error Denied();

    constructor(address account) {
        owner = account;
        factory = msg.sender;
    }

    function inventory(uint64 token) public view returns (uint64 total, uint64 held, uint64 basis) {
        (total,held,basis) = abi.decode(SpotCore.read(address(0x801),abi.encode(address(this),token),96),
            (uint64,uint64,uint64));
        if (held > total) revert Denied();
    }

    function place(bool buy, uint64 price, uint64 size, bool ioc, uint128 cloid) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(SPOT_ASSET,buy,price,size,false,ioc ? uint8(3) : uint8(2),cloid)));
    }

    function cancel(uint128 cloid) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"0100000b",abi.encode(SPOT_ASSET,cloid)));
    }

    function send(address recipient, uint64 token, uint64 amount) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000006",abi.encode(recipient,token,amount)));
    }
}

/// Spot spend, fees and balances are in native Core E8 units for both supported tokens.
/// GTC and single IOC orders have one leg. A paired IOC exit uses only the net buy credit.
contract EavefiSpotSpendV1 is ReentrancyGuard {
    enum State { None, Ready, Submitted, CancelRequested, Closed, Stopped }
    struct Policy {
        bool buy;
        bool ioc;
        uint64 price;
        uint64 budget;
        uint64 entryBid;
        bool entryAbove;
        uint64 cancelBid;
        bool cancelAbove;
        uint64 expiry;
        address trigger;
        uint16 gainBps;
    }
    struct Order {
        address owner;
        EavefiSpendWalletV1 wallet;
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

    ISpotTreasuryV1 private constant SOURCE = ISpotTreasuryV1(0x095B542EcfE4aE55616FA37777378Bb143590f73);
    IEaveRead private constant READER = IEaveRead(0xDA8c32A3AC2f6Cc02F671f7fE13aa4Bb7cc0243d);
    uint64 private constant LOT = 1e6;
    mapping(address => uint256) public count;
    mapping(address => mapping(uint256 => bytes32)) public ids;
    mapping(bytes32 => Policy) public policies;
    mapping(bytes32 => Order) public orders;
    mapping(bytes32 => mapping(uint64 => Fees)) public fees;
    mapping(bytes32 => mapping(uint64 => Transfer)) public pending;
    mapping(bytes32 => mapping(uint64 => uint64)) public withdrawalId;

    event Registered(bytes32 indexed id,address indexed owner,address indexed wallet,Policy policy);
    event Placed(bytes32 indexed id,uint128 cloid,bool buy,uint64 size,uint64 price);
    event CancelRequested(bytes32 indexed id,address caller,uint128 cloid);
    event ExitArmed(bytes32 indexed id,uint64 target,uint64 size);
    event Stopped(bytes32 indexed id);
    event Retired(bytes32 indexed id);
    event ExitStopped(bytes32 indexed id);
    event Closed(bytes32 indexed id);
    event Reserved(bytes32 indexed id,uint64 indexed token,address treasury,address provider,uint64 protocol,uint64 reward);
    event Settled(bytes32 indexed id,uint64 indexed token,uint64 size,uint64 usd,uint64 protocol,uint64 reward,uint64 released);
    event Sent(bytes32 indexed id,uint64 indexed token,uint8 part,address to,uint64 amount);
    event Debited(bytes32 indexed id,uint64 indexed token,uint8 part,uint64 amount);
    error Blocked();

    constructor() {
        if (block.chainid != 998 || address(SOURCE).code.length == 0 ||
            address(READER).codehash != 0x134723d07ee42070873f48b9a51e5db3884d8bfd4c633ee1580eca944308f212)
            revert Blocked();
    }

    function split(uint64 spent) public pure returns (uint64 protocol, uint64 reward) {
        protocol = uint64(uint256(spent) * 350 / 1_000_000);
        reward = uint64(uint256(spent) * 150 / 1_000_000);
    }

    /// Max executable lots under an inclusive spend budget. Both shares round down
    /// independently. Check the next lot too, in case those floors make it affordable.
    function quote(bool buy,uint64 price,uint64 budget)
        public pure returns (uint64 size,uint64 spend,uint64 protocol,uint64 reward)
    {
        if (price == 0 || budget == 0) revert Blocked();
        uint256 tick = 100;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        if (price % tick != 0) revert Blocked();
        uint256 unit = buy ? price / 100 : LOT;
        uint256 lots = uint256(budget)*2000 / (unit*2001);
        uint256 next = (lots+1)*unit;
        if (next + next*350/1e6 + next*150/1e6 <= budget) lots++;
        uint256 notional = lots * (price/100);
        if (notional < 10e8 || notional > 1000e8 || lots*LOT > type(uint64).max) revert Blocked();
        size = uint64(lots*LOT);
        spend = uint64(lots*unit);
        (protocol,reward) = split(spend);
        if (uint256(spend)+protocol+reward > budget || reward == 0) revert Blocked();
    }

    function register(Policy calldata p,uint256 next) external nonReentrant returns (bytes32 id) {
        if (next != count[msg.sender]+1 || !SpotCore.active(msg.sender) || p.entryBid == 0 ||
            p.expiry <= block.timestamp || p.expiry > block.timestamp+MAX_V1_DURATION ||
            p.trigger == address(this) || p.gainBps > 10_000 || (p.gainBps != 0 && (!p.buy || !p.ioc)))
            revert Blocked();
        if (p.ioc) {
            if (p.cancelBid != 0 || p.cancelAbove) revert Blocked();
        } else {
            if (p.cancelBid == 0 || (p.entryAbove == p.cancelAbove &&
                (p.entryAbove ? p.entryBid >= p.cancelBid : p.entryBid <= p.cancelBid))) revert Blocked();
            // A resting bid sets a lower bound on the public best bid.
            if (p.buy && (p.cancelAbove ? p.cancelBid <= p.price : p.cancelBid < p.price)) revert Blocked();
        }
        (uint64 size,,,) = quote(p.buy,p.price,p.budget);
        id = keccak256(abi.encode(block.chainid,address(this),msg.sender,next,p));
        Order storage o = orders[id];
        if (o.state != State.None || uint128(uint256(id)) == 0) revert Blocked();
        o.owner = msg.sender;
        o.wallet = new EavefiSpendWalletV1(msg.sender);
        o.state = State.Ready;
        o.size = size;
        o.price = p.price;
        o.cloid = uint128(uint256(id));
        count[msg.sender] = next;
        ids[msg.sender][next] = id;
        policies[id] = p;
        emit Registered(id,msg.sender,address(o.wallet),p);
    }

    function book() public view returns (uint64 bid,uint64 ask) {
        uint8[4] memory masks;
        masks[HYPE_SLOT] = ReadFields.SPREAD;
        IEaveRead.Book memory b = READER.readFor(address(this),masks).markets[HYPE_SLOT];
        if (b.bid == 0 || b.ask <= b.bid) revert Blocked();
        return (b.bid,b.ask);
    }

    function _met(uint64 b,uint64 limit,bool above) private pure returns (bool) {
        return above ? b >= limit : b <= limit;
    }

    function place(bytes32 id,uint128 expected) external nonReentrant {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if (o.state != State.Ready || expected != o.cloid || block.timestamp >= p.expiry ||
            (p.trigger != address(0) && msg.sender != p.trigger) || !SpotCore.active(address(o.wallet))) revert Blocked();
        (uint64 b,uint64 a) = book();
        bool buy = !o.exit && p.buy;
        if (o.exit ? b < o.price : !_met(b,p.entryBid,p.entryAbove)) revert Blocked();
        if (p.ioc ? (buy ? a > o.price : b < o.price) : _met(b,p.cancelBid,p.cancelAbove)) revert Blocked();
        if (o.exit) o.price = b;
        (uint64 hype,uint64 heldHype,uint64 basis) = o.wallet.inventory(HYPE_TOKEN);
        (uint64 usdc,uint64 heldUsdc,) = o.wallet.inventory(0);
        uint256 value = uint256(o.size) * o.price / 1e8;
        if (heldHype != 0 || heldUsdc != 0 || value > 1000e8 || value < 10e8 ||
            (p.ioc && buy && uint256(o.size)*a < 10e16)) revert Blocked();
        uint64 spend = buy ? uint64(value) : o.size;
        (uint64 protocol,uint64 reward) = split(spend);
        uint64 token = buy ? 0 : HYPE_TOKEN;
        address recipient = SOURCE.treasury();
        if ((buy ? usdc : hype) < spend+protocol+reward || recipient == address(o.wallet) ||
            msg.sender == address(o.wallet) || fees[id][token].recipient != address(0)) revert Blocked();
        fees[id][token] = Fees(recipient,msg.sender,protocol,reward,false);
        o.beforeHype = hype;
        o.beforeUsdc = usdc;
        o.beforeBasis = basis;
        o.height = SpotCore.height();
        o.state = State.Submitted;
        emit Reserved(id,token,recipient,msg.sender,protocol,reward);
        o.wallet.place(buy,o.price,o.size,p.ioc,o.cloid);
        emit Placed(id,o.cloid,buy,o.size,o.price);
    }

    function stop(bytes32 id) external nonReentrant {
        Order storage o = orders[id];
        if (msg.sender != o.owner && block.timestamp < policies[id].expiry) revert Blocked();
        if (o.state == State.Submitted && policies[id].gainBps != 0 && !o.exit && !o.stopAfter) {
            o.stopAfter = true;
            emit ExitStopped(id);
            return;
        }
        if (o.state != State.Ready) revert Blocked();
        o.state = State.Stopped;
        emit Stopped(id);
    }

    function cancelOrder(bytes32 id,bool manual) external nonReentrant {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        // A delayed GTC can reach Core after an emergency retirement. The owner
        // must still be able to cancel it without re-enabling settlement or entry.
        bool retired = manual && o.state == State.Stopped && o.height != 0;
        if (p.ioc || (!retired && o.state != State.Submitted && o.state != State.CancelRequested) ||
            block.timestamp < o.retryAfter) revert Blocked();
        if (manual) {
            if (msg.sender != o.owner) revert Blocked();
        } else {
            if (p.trigger != address(0) && p.trigger != msg.sender) revert Blocked();
            if (o.state == State.Submitted && block.timestamp < p.expiry) {
                (uint64 b,) = book();
                if (!_met(b,p.cancelBid,p.cancelAbove)) revert Blocked();
            }
        }
        uint64 h = SpotCore.height();
        (,uint64 hold,) = o.wallet.inventory(p.buy ? 0 : HYPE_TOKEN);
        if (h <= o.height || hold == 0) revert Blocked();
        if (!retired) o.state = State.CancelRequested;
        o.height = h;
        o.retryAfter = uint64(block.timestamp+30);
        o.wallet.cancel(o.cloid);
        emit CancelRequested(id,msg.sender,o.cloid);
    }

    /// Anyone may attest a full 7 bp fill from the two Core balances. Other
    /// fee tiers, partial trades and improved sell prices use owner confirmation.
    function settle(bytes32 id,uint128 expected) external nonReentrant {
        _confirm(id,expected,orders[id].size,0,true);
    }

    function confirm(bytes32 id,uint128 expected,uint64 filled,uint64 usd) external nonReentrant {
        if (msg.sender != orders[id].owner) revert Blocked();
        _confirm(id,expected,filled,usd,false);
    }

    function _confirm(bytes32 id,uint128 expected,uint64 filled,uint64 usd,bool relay) private {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if (o.cloid != expected || (o.state != State.Submitted && o.state != State.CancelRequested) ||
            SpotCore.height() <= o.height || filled > o.size || filled % LOT != 0 ||
            (filled < o.size && !p.ioc && o.state != State.CancelRequested)) revert Blocked();
        (uint64 hype,uint64 holdHype,uint64 basis) = o.wallet.inventory(HYPE_TOKEN);
        (uint64 usdc,uint64 holdUsd,) = o.wallet.inventory(0);
        if (holdHype != 0 || holdUsd != 0) revert Blocked();
        bool buy = !o.exit && p.buy;
        uint64 net;
        if (filled == 0) {
            if (o.state != State.CancelRequested || usd != 0 || hype != o.beforeHype || usdc != o.beforeUsdc)
                revert Blocked();
        } else {
            uint64 limit = uint64(uint256(filled)*o.price/1e8);
            if (buy) {
                if (usdc >= o.beforeUsdc || hype <= o.beforeHype) revert Blocked();
                if (relay) {
                    usd = o.beforeUsdc-usdc;
                    if (uint256(o.beforeBasis)+usd != basis) revert Blocked();
                }
                if (usd > limit || usd != o.beforeUsdc-usdc) revert Blocked();
                net = hype-o.beforeHype;
            } else {
                if (hype >= o.beforeHype || usdc <= o.beforeUsdc || filled != o.beforeHype-hype) revert Blocked();
                if (relay) usd = limit;
                if (usd < limit) revert Blocked();
                net = usdc-o.beforeUsdc;
            }
            uint64 gross = buy ? filled : usd;
            if (usd == 0 || (relay ? net != gross-uint256(gross)*7/10_000 :
                (net > gross || uint256(net)*1000 < uint256(gross)*999))) revert Blocked();
        }
        uint64 token = buy ? 0 : HYPE_TOKEN;
        Fees storage f = fees[id][token];
        (uint64 protocol,uint64 reward) = split(buy ? usd : filled);
        uint64 released = f.protocol+f.reward-protocol-reward;
        f.protocol = protocol;
        f.reward = reward;
        f.settled = true;
        emit Settled(id,token,filled,usd,protocol,reward,released);
        if (buy && p.gainBps != 0 && filled == o.size && !o.stopAfter && block.timestamp < p.expiry) {
            uint64 target = SOURCE.takeProfitPrice(usd,filled,p.gainBps);
            // A small net buy may not support a minimum-size exit. Never strand the buy settlement.
            try this.quote(false,target,net) returns (uint64 size,uint64,uint64,uint64) {
                o.size = size;
                o.price = target;
                o.cloid = expected ^ (uint128(1)<<127);
                if (o.cloid == 0) o.cloid = 1;
                o.exit = true;
                o.state = State.Ready;
                emit ExitArmed(id,target,size);
                return;
            } catch {}
        }
        o.state = State.Closed;
        emit Closed(id);
    }

    /// Last resort for an order with no provable terminal result. The owner can
    /// recover free inventory without treating an unknown fill as zero. No replay.
    function retire(bytes32 id,uint128 expected) external nonReentrant {
        Order storage o = orders[id];
        if (o.owner != msg.sender || o.cloid != expected || SpotCore.height() <= o.height ||
            (o.state == State.Submitted && !policies[id].ioc && block.timestamp < policies[id].expiry) ||
            (o.state != State.Submitted && o.state != State.CancelRequested)) revert Blocked();
        (,uint64 heldHype,) = o.wallet.inventory(HYPE_TOKEN);
        (,uint64 heldUsdc,) = o.wallet.inventory(0);
        if (heldHype != 0 || heldUsdc != 0) revert Blocked();
        o.state = State.Stopped;
        emit Retired(id);
        emit Stopped(id);
    }

    /// Unreleased reservations remain inside the child and cannot be withdrawn.
    function available(bytes32 id,uint64 token) public view returns (uint64 amount) {
        if (token != 0 && token != HYPE_TOKEN) revert Blocked();
        (uint64 total,uint64 held,) = orders[id].wallet.inventory(token);
        Fees storage f = fees[id][token];
        uint256 locked = uint256(held)+f.protocol+f.reward;
        return total > locked ? uint64(total-locked) : 0;
    }

    /// Anyone may relay a settled payout. Transfers never take a destination or
    /// amount from the caller. A pending send cannot be retried or withdrawn twice.
    function pay(bytes32 id,uint64 token,uint8 part) external nonReentrant {
        Order storage o = orders[id];
        Fees storage f = fees[id][token];
        if ((o.state != State.Closed && o.state != State.Stopped) || !f.settled ||
            (part != 1 && part != 2)) revert Blocked();
        _send(id,token,part,part == 1 ? f.recipient : f.provider,part == 1 ? f.protocol : f.reward);
    }

    function withdraw(bytes32 id,uint64 token,uint64 next) external nonReentrant {
        Order storage o = orders[id];
        if (msg.sender != o.owner || (o.state != State.Closed && o.state != State.Stopped) ||
            next != withdrawalId[id][token]+1) revert Blocked();
        withdrawalId[id][token] = next;
        uint64 amount = available(id,token);
        Transfer storage t = pending[id][token];
        if (t.height == 0) {
            _send(id,token,3,o.owner,amount);
        } else {
            uint64 height = SpotCore.height();
            if (t.includesReturn || height <= t.height || amount == 0) revert Blocked();
            t.includesReturn = true;
            t.height = height;
            t.amount += amount;
            o.wallet.send(o.owner,token,amount);
            emit Sent(id,token,3,o.owner,amount);
        }
    }

    function _send(bytes32 id,uint64 token,uint8 part,address to,uint64 amount) private {
        EavefiSpendWalletV1 wallet = orders[id].wallet;
        (uint64 balance,uint64 held,) = wallet.inventory(token);
        if (amount == 0 || pending[id][token].height != 0 || balance-held < amount ||
            !SpotCore.active(to)) revert Blocked();
        pending[id][token] = Transfer(SpotCore.height(),balance,amount,part,part == 3);
        wallet.send(to,token,amount);
        emit Sent(id,token,part,to,amount);
    }

    /// A CoreWriter receipt alone never counts as payment. The wallet is single-use,
    /// closed to trading. If an owner return overlaps a fee, both debits must match.
    function acknowledge(bytes32 id,uint64 token,uint64 height) external nonReentrant {
        Transfer memory t = pending[id][token];
        if (t.height == 0 || t.height != height || SpotCore.height() <= height) revert Blocked();
        (uint64 balance,uint64 held,) = orders[id].wallet.inventory(token);
        if (held != 0 || uint256(balance)+t.amount != t.balance) revert Blocked();
        delete pending[id][token];
        if (t.part == 1) fees[id][token].protocol = 0;
        if (t.part == 2) fees[id][token].reward = 0;
        emit Debited(id,token,t.part,t.amount);
    }
}
