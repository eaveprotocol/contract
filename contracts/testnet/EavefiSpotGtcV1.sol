// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {TriggerRoyalties, IERC20Metadata} from "../TriggerRoyalties.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";
import {SpotCore, TEST_USDC, HYPE_SLOT, HYPE_TOKEN, MAX_V1_DURATION, SPOT_ASSET, CORE} from "./EavefiSpotV1.sol";

interface IGtcTreasury {
    function treasury() external view returns (address);
}

/// A fresh HyperCore identity for exactly one GTC. No arbitrary Core actions.
contract EavefiGtcWalletV1 {
    address public immutable owner;
    address public immutable factory;
    uint128 public immutable cloid;
    uint64 public withdrawalId;
    uint64 public withdrawalBlock;
    error Denied();
    event ReturnRequested(uint64 indexed id, uint64 token, uint64 amount);

    constructor(address account, uint128 clientId) {
        owner = account;
        factory = msg.sender;
        cloid = clientId;
    }

    function balances() public view returns (uint64 hype, uint64 usdc, uint64 heldHype, uint64 heldUsdc) {
        (hype,heldHype,) = abi.decode(SpotCore.read(address(0x801),abi.encode(address(this),HYPE_TOKEN),96),
            (uint64,uint64,uint64));
        (usdc,heldUsdc,) = abi.decode(SpotCore.read(address(0x801),abi.encode(address(this),uint64(0)),96),
            (uint64,uint64,uint64));
        if (heldHype > hype || heldUsdc > usdc) revert Denied();
    }

    function place(bool buy, uint64 price, uint64 size) external {
        if (msg.sender != factory || withdrawalId != 0 || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(SPOT_ASSET, buy, price, size, false, uint8(2), cloid)));
    }

    function cancel() external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"0100000b",abi.encode(SPOT_ASSET,cloid)));
    }

    /// Owner retains access to available funds even if settlement is disputed.
    function withdraw(uint64 token, uint64 amount, uint64 next) external {
        if (msg.sender != owner || (token != HYPE_TOKEN && token != 0) || amount == 0 ||
            next != withdrawalId + 1 || withdrawalBlock != 0 || address(CORE).code.length == 0 ||
            amount > SpotCore.available(address(this),token,false)) revert Denied();
        withdrawalBlock = SpotCore.height();
        withdrawalId = next;
        CORE.sendRawAction(abi.encodePacked(hex"01000006",abi.encode(owner,token,amount)));
        emit ReturnRequested(next,token,amount);
    }

    function acknowledge(uint64 id) external {
        if (msg.sender != owner || withdrawalBlock == 0 || id != withdrawalId ||
            SpotCore.height() <= withdrawalBlock) revert Denied();
        delete withdrawalBlock;
    }
}

/// Chain 998 only. Owner registration signs both IFs and THENs in the transaction.
/// The second IF watches a live order independently of fill settlement.
contract EavefiSpotGtcV1 is TriggerRoyalties {
    enum State { None, Ready, Submitted, CancelRequested, Closed, Stopped }
    struct Policy {
        bool buy;
        uint64 price;
        uint64 size;
        uint64 entryBid;
        bool entryAbove;
        uint64 cancelBid;
        bool cancelAbove;
        uint64 expiry;
        address trigger;
    }
    struct Order {
        address owner;
        EavefiGtcWalletV1 wallet;
        State state;
        uint64 height;
        uint64 retryAfter;
        uint64 beforeHype;
        uint64 beforeUsdc;
        uint64 cap;
        address recipient;
    }
    IGtcTreasury private constant SOURCE = IGtcTreasury(0x095B542EcfE4aE55616FA37777378Bb143590f73);
    IEaveRead private constant READER = IEaveRead(0xDA8c32A3AC2f6Cc02F671f7fE13aa4Bb7cc0243d);
    mapping(address => uint256) public count;
    mapping(address => mapping(uint256 => bytes32)) public ids;
    mapping(bytes32 => Policy) public policies;
    mapping(bytes32 => Order) public orders;

    error Blocked();
    event Registered(bytes32 indexed id, address indexed owner, address indexed wallet, uint128 cloid, Policy policy);
    event Placed(bytes32 indexed id, uint128 cloid);
    event CancelRequested(bytes32 indexed id, address indexed caller, uint128 cloid);
    event Closed(bytes32 indexed id, uint64 filledE8, uint64 grossUsdE8);
    event Stopped(bytes32 indexed id);

    constructor() TriggerRoyalties(SOURCE.treasury(),IERC20Metadata(TEST_USDC),address(SOURCE)) {
        if (block.chainid != 998 || feeToken.decimals() != 6 ||
            address(READER).codehash != 0x134723d07ee42070873f48b9a51e5db3884d8bfd4c633ee1580eca944308f212)
            revert Blocked();
    }

    function treasury() public view override returns (address) { return SOURCE.treasury(); }
    function royaltyPayer(bytes32 id) public view override returns (address) { return orders[id].owner; }
    function _protocolRecipient(bytes32 id) internal view override returns (address) { return orders[id].recipient; }

    function register(Policy calldata p, uint256 next) external nonReentrant returns (bytes32 id) {
        if (next != count[msg.sender] + 1 || msg.sender == address(SOURCE) || !SpotCore.active(msg.sender) ||
            p.expiry <= block.timestamp || p.expiry > block.timestamp + MAX_V1_DURATION ||
            p.size % 1e6 != 0 || p.entryBid == 0 || p.cancelBid == 0 || p.trigger == address(this)) revert Blocked();
        uint256 tick = 100;
        while (tick < 1e8 && p.price >= tick * 100_000) tick *= 10;
        uint256 amount = uint256(p.price) * p.size;
        if (p.price % tick != 0 || amount < 10e16 || amount > 1000e16) revert Blocked();
        // Do not register predicates for which every eligible entry is already cancelled.
        if (p.entryAbove == p.cancelAbove && (p.entryAbove ? p.entryBid >= p.cancelBid : p.entryBid <= p.cancelBid))
            revert Blocked();
        id = keccak256(abi.encode(block.chainid,address(this),msg.sender,next,p));
        uint128 cloid = uint128(uint256(id));
        if (cloid == 0 || orders[id].state != State.None) revert Blocked();
        EavefiGtcWalletV1 wallet = new EavefiGtcWalletV1(msg.sender,cloid);
        count[msg.sender] = next;
        ids[msg.sender][next] = id;
        policies[id] = p;
        orders[id] = Order(msg.sender,wallet,State.Ready,0,0,0,0,uint64(amount / 1e8),address(0));
        emit Registered(id,msg.sender,address(wallet),cloid,p);
    }

    function bid() public view returns (uint64 price) {
        uint8[4] memory masks;
        masks[HYPE_SLOT] = ReadFields.BID;
        price = READER.readFor(address(this),masks).markets[HYPE_SLOT].bid;
        if (price == 0) revert Blocked();
    }

    function _met(uint64 value, uint64 threshold, bool above) private pure returns (bool) {
        return above ? value >= threshold : value <= threshold;
    }

    function place(bytes32 id) external nonReentrant {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if (o.state != State.Ready || block.timestamp >= p.expiry ||
            (p.trigger != address(0) && p.trigger != msg.sender)) revert Blocked();
        uint64 b = bid();
        if (!_met(b,p.entryBid,p.entryAbove) || _met(b,p.cancelBid,p.cancelAbove)) revert Blocked();
        (uint64 hype,uint64 usdc,uint64 heldHype,uint64 heldUsdc) = o.wallet.balances();
        if (heldHype != 0 || heldUsdc != 0 || !SpotCore.active(address(o.wallet)) ||
            (p.buy ? usdc < o.cap : hype < p.size)) revert Blocked();
        o.beforeHype = hype;
        o.beforeUsdc = usdc;
        o.height = SpotCore.height();
        o.state = State.Submitted;
        o.recipient = treasury();
        _bindTrigger(id);
        _reserveRoyalty(id,o.cap,500_000);
        o.wallet.place(p.buy,p.price,p.size);
        emit Placed(id,o.wallet.cloid());
    }

    /// Owner may stop an unsent strategy. Never send a Core cancel for an unsent order.
    function stop(bytes32 id) external {
        Order storage o = orders[id];
        if (o.state != State.Ready || (msg.sender != o.owner && block.timestamp < policies[id].expiry))
            revert Blocked();
        o.state = State.Stopped;
        emit Stopped(id);
    }

    /// Providers can only request cancellation of the bound order. No caller-supplied target.
    function cancelOrder(bytes32 id) external nonReentrant {
        _cancel(id, false);
    }

    function cancelNow(bytes32 id) external nonReentrant {
        if (orders[id].owner != msg.sender) revert Blocked();
        _cancel(id, true);
    }

    function _cancel(bytes32 id, bool manual) private {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if ((o.state != State.Submitted && o.state != State.CancelRequested) ||
            block.timestamp < o.retryAfter) revert Blocked();
        if (!manual) {
            if (p.trigger != address(0) && p.trigger != msg.sender) revert Blocked();
            if (o.state == State.Submitted && block.timestamp < p.expiry &&
                !_met(bid(),p.cancelBid,p.cancelAbove)) revert Blocked();
        }
        uint64 height = SpotCore.height();
        (,,uint64 heldHype,uint64 heldUsdc) = o.wallet.balances();
        if (height <= o.height || (p.buy ? heldUsdc : heldHype) == 0) revert Blocked();
        o.state = State.CancelRequested;
        o.height = height;
        o.retryAfter = uint64(block.timestamp + 30);
        o.wallet.cancel();
        emit CancelRequested(id,msg.sender,o.wallet.cloid());
    }

    /// Owner attests terminal status after inspecting Core. A request or a timeout alone
    /// never releases fees. The original order cannot be retried, including after close.
    function confirm(bytes32 id, uint64 filled, uint64 usd) external nonReentrant {
        Order storage o = orders[id];
        Policy memory p = policies[id];
        if (msg.sender != o.owner || (o.state != State.Submitted && o.state != State.CancelRequested) ||
            SpotCore.height() <= o.height || o.wallet.withdrawalId() != 0 || filled > p.size ||
            filled % 1e6 != 0 || (filled < p.size && o.state != State.CancelRequested)) revert Blocked();
        (uint64 hype,uint64 usdc,uint64 heldHype,uint64 heldUsdc) = o.wallet.balances();
        if (heldHype != 0 || heldUsdc != 0) revert Blocked();
        if (filled == 0) {
            if (usd != 0 || hype != o.beforeHype || usdc != o.beforeUsdc) revert Blocked();
        } else {
            uint256 value = uint256(filled) * p.price;
            if (usd == 0 || (p.buy ? uint256(usd)*1e8 > value : uint256(usd)*1e8 < value)) revert Blocked();
            uint64 gross = p.buy ? filled : usd;
            uint64 net;
            if (p.buy) {
                if (uint256(usdc) + usd != o.beforeUsdc || hype <= o.beforeHype) revert Blocked();
                net = hype - o.beforeHype;
            } else {
                if (uint256(hype) + filled != o.beforeHype || usdc <= o.beforeUsdc) revert Blocked();
                net = usdc - o.beforeUsdc;
            }
            if (net > gross || uint256(net)*1000 < uint256(gross)*999) revert Blocked();
        }
        o.state = State.Closed;
        _settleRoyalty(id,usd,o.cap);
        emit Closed(id,filled,usd);
    }
}
