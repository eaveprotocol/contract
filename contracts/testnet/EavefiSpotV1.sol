// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IEavefiCoreWriterV1} from "../EavefiCoreWalletV1.sol";
import {EavefiIntentGate} from "../EavefiOrderGate.sol";
import {IEavefiBoundary} from "../IEavefiBoundary.sol";
import {EavefiSequence} from "../EavefiSequence.sol";
import {HyperEVMRead} from "../HyperEVMRead.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";

address constant TEST_USDC = 0x2B3370eE501B4a559b57D449569354196457D8Ab;
uint256 constant MAX_V1_DURATION = 30 days;
uint8 constant HYPE_SLOT = 2;
uint64 constant HYPE_TOKEN = 1105;
uint32 constant PAIR = 1035;
uint32 constant SPOT_ASSET = 10_000 + PAIR;
IEavefiCoreWriterV1 constant CORE = IEavefiCoreWriterV1(0x3333333333333333333333333333333333333333);

library SpotCore {
    error InvalidRead(address endpoint);

    function read(address endpoint, bytes memory args, uint256 length) internal view returns (bytes memory raw) {
        bool ok;
        (ok, raw) = endpoint.staticcall{gas: 300_000}(args);
        if (block.chainid != 998 || !ok || raw.length == 0 || (length != 0 && raw.length != length))
            revert InvalidRead(endpoint);
    }

    function height() internal view returns (uint64 h) {
        h = abi.decode(read(address(0x809), "", 32), (uint64));
        if (h == 0) revert InvalidRead(address(0x809));
    }

    function active(address account) internal view returns (bool) {
        return abi.decode(read(address(0x810), abi.encode(account), 32), (bool));
    }

    function available(address account, uint64 token, bool requireNoHold) internal view returns (uint64) {
        (uint64 total, uint64 hold,) = abi.decode(read(address(0x801), abi.encode(account, token), 96),
            (uint64, uint64, uint64));
        if (hold > total || (requireNoHold && hold != 0)) revert InvalidRead(address(0x801));
        return total - hold;
    }
}

/// On this engine HYPE conditions use spot prices. Other markets retain their V1 semantics.
contract EavefiSpotReadV1 is IEaveRead {
    address private constant READER = 0x958013415f2f9b53a7794D1be25693978287d26e;
    struct PairInfo { string name; uint64[2] tokens; }
    error MarketMismatch();

    constructor() {
        if (block.chainid != 998 ||
            READER.codehash != 0x63b1937b5ac12cd38f00265fb1c09d4c5e14aff602523e254a99cd4f54b5c360)
            revert MarketMismatch();
        _checkMarket();
    }

    function _checkToken(uint64 token, string memory name, uint8 size) private view {
        HyperEVMRead.TokenInfo memory t = abi.decode(
            SpotCore.read(address(0x80c), abi.encode(token), 0), (HyperEVMRead.TokenInfo));
        if (keccak256(bytes(t.name)) != keccak256(bytes(name)) || t.szDecimals != size || t.weiDecimals != 8)
            revert MarketMismatch();
    }

    function _checkMarket() private view {
        PairInfo memory pair = abi.decode(SpotCore.read(address(0x80b), abi.encode(PAIR), 0), (PairInfo));
        if (pair.tokens[0] != HYPE_TOKEN || pair.tokens[1] != 0) revert MarketMismatch();
        _checkToken(HYPE_TOKEN, "HYPE", 2);
        _checkToken(0, "USDC", 8);
    }

    function read(address source) external view returns (MarketSnapshot memory) {
        return _snapshot(source, [ReadFields.ALL, ReadFields.ALL, ReadFields.ALL, ReadFields.ALL]);
    }

    function readFor(address source, uint8[4] calldata fields) external view returns (MarketSnapshot memory) {
        return _snapshot(source, fields);
    }

    function _snapshot(address source, uint8[4] memory fields) private view returns (MarketSnapshot memory f) {
        uint8 mask = fields[HYPE_SLOT];
        if (mask & ~ReadFields.ALL != 0) revert MarketMismatch();
        fields[HYPE_SLOT] = 0;
        f = IEaveRead(READER).readFor(source, fields);
        if (mask == 0) return f;
        _checkMarket();
        Book memory b;
        b.sizeDecimals = 2;
        b.maxLeverage = 1;
        if (mask & ReadFields.MARK != 0)
            b.mark = abi.decode(SpotCore.read(address(0x808), abi.encode(PAIR), 32), (uint64)) * 100;
        if (mask & (ReadFields.BID | ReadFields.SPREAD) != 0) {
            (uint64 bid, uint64 ask) = abi.decode(SpotCore.read(address(0x80e), abi.encode(SPOT_ASSET), 64),
                (uint64, uint64));
            b.bid = bid * 100;
            if (mask & ReadFields.SPREAD != 0) b.ask = ask * 100;
        }
        if (mask & ReadFields.SPOT != 0) {
            b.availableSpot = SpotCore.available(source, HYPE_TOKEN, false);
            b.spotAvailable = true;
        }
        f.markets[HYPE_SLOT] = b;
    }
}

/// Exactly one IOC. The two spot assets can always be returned to the immutable caller.
contract EavefiSpotWalletV1 {
    address public immutable owner;
    address public immutable factory;
    bytes32 public openedIntent;
    uint64 public beforeHype;
    uint64 public beforeUsdc;
    uint64 public nextId = 1;
    uint64 public withdrawalBlock;

    error Denied();
    event WithdrawalSubmitted(uint64 indexed id, uint64 token, uint64 amountE8);
    event WithdrawalAcknowledged(uint64 indexed id);

    constructor(address account) {
        if (!SpotCore.active(account)) revert Denied();
        owner = account;
        factory = msg.sender;
    }

    function balances() public view returns (uint64 height, bool active, uint64 hypeE8, uint64 usdcE8) {
        return (SpotCore.height(), SpotCore.active(address(this)), SpotCore.available(address(this), HYPE_TOKEN, false),
            SpotCore.available(address(this), 0, false));
    }

    function inventory() public view returns (uint64 hypeE8, uint64 usdcE8) {
        return (SpotCore.available(address(this), HYPE_TOKEN, true), SpotCore.available(address(this), 0, true));
    }

    function submit(bytes32 intent, bool buy, uint64 size, uint64 limit) external {
        if (msg.sender != factory || openedIntent != 0 || intent == 0 || nextId != 1 ||
            address(CORE).code.length == 0) revert Denied();
        (beforeHype, beforeUsdc) = inventory();
        if (buy ? uint256(beforeUsdc) * 1e8 < uint256(size) * limit : beforeHype < size) revert Denied();
        openedIntent = intent;
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(SPOT_ASSET, buy, limit, size, false, uint8(3), uint128(uint256(intent)))));
    }

    /// Withdrawing retires the wallet for trading and invalidates any unconfirmed evidence.
    function withdrawSpot(uint64 token, uint64 amountE8, uint64 expectedId) external {
        if (msg.sender != owner || (token != 0 && token != HYPE_TOKEN) || amountE8 == 0 ||
            expectedId != nextId || withdrawalBlock != 0 || address(CORE).code.length == 0 ||
            amountE8 > SpotCore.available(address(this), token, false)) revert Denied();
        withdrawalBlock = SpotCore.height();
        ++nextId;
        CORE.sendRawAction(abi.encodePacked(hex"01000006", abi.encode(owner, token, amountE8)));
        emit WithdrawalSubmitted(expectedId, token, amountE8);
    }

    /// CoreWriter is asynchronous. The owner checks the transfer ledger before acknowledging.
    function acknowledgeWithdrawal(uint64 id) external {
        if (msg.sender != owner || id + 1 != nextId || withdrawalBlock == 0 ||
            SpotCore.height() <= withdrawalBlock) revert Denied();
        delete withdrawalBlock;
        emit WithdrawalAcknowledged(id);
    }
}

/// Pinned factory and order gateway. A provider indexes this address and its sole sequence.
contract EavefiSpotFactoryV1 is EavefiIntentGate, Ownable2Step {
    using SafeERC20 for IERC20Metadata;
    EavefiSequence public immutable sequence;
    // Testnet admission ceiling, not a promise about the venue's execution price.
    uint64 public constant MAX_TEST_USD = 1_000e8;
    mapping(address wallet => uint256) public feeLimitE6;
    mapping(bytes32 intent => address wallet) public orderWallet;
    mapping(address owner => uint256) public created;

    event SpotWalletCreated(address indexed owner, address indexed wallet, uint256 index, uint256 feeLimitE6);
    event BuySubmitted(bytes32 indexed intent, address indexed wallet, uint128 indexed clientId, uint64 coreBlock);
    event SellSubmitted(bytes32 indexed intent, address indexed wallet, uint128 indexed clientId, uint64 coreBlock);

    address public treasury;
    address public pendingTreasury;

    error InvalidTreasury();
    error OwnershipRequired();
    event TreasuryProposed(address indexed current, address indexed candidate);
    event TreasuryProposalCancelled(address indexed candidate);
    event TreasuryChanged(address indexed previous, address indexed current);

    constructor(address initialOwner, address initialTreasury) Ownable(initialOwner) {
        if (block.chainid != 998) revert InvalidSubmission();
        sequence = EavefiSequence(msg.sender);
        if (initialTreasury == address(0) || _reservedAddress(initialTreasury)) revert InvalidTreasury();
        treasury = initialTreasury;
        emit TreasuryChanged(address(0), initialTreasury);
    }

    function _reservedAddress(address account) private view returns (bool) {
        return account == address(this) || account == address(sequence) || account == TEST_USDC;
    }

    /// The owner controls future protocol revenue only. The candidate must be able to call us.
    function proposeTreasury(address candidate) external onlyOwner {
        if (candidate == address(0) || candidate == treasury || _reservedAddress(candidate) ||
            pendingTreasury != address(0)) revert InvalidTreasury();
        pendingTreasury = candidate;
        emit TreasuryProposed(treasury, candidate);
    }

    function cancelTreasuryProposal() public onlyOwner {
        address candidate = pendingTreasury;
        if (candidate == address(0)) revert InvalidTreasury();
        delete pendingTreasury;
        emit TreasuryProposalCancelled(candidate);
    }

    function acceptTreasury() external {
        if (msg.sender != pendingTreasury || msg.sender == address(0)) revert InvalidTreasury();
        address previous = treasury;
        delete pendingTreasury;
        treasury = msg.sender;
        emit TreasuryChanged(previous, msg.sender);
    }

    function transferOwnership(address candidate) public override onlyOwner {
        // Zero cancels a pending ownership transfer under Ownable2Step.
        if (_reservedAddress(candidate) || candidate == owner()) revert OwnableInvalidOwner(candidate);
        super.transferOwnership(candidate);
    }

    function acceptOwnership() public override {
        super.acceptOwnership();
        if (pendingTreasury != address(0)) cancelTreasuryProposal();
    }

    function renounceOwnership() public pure override { revert OwnershipRequired(); }

    function _sequence() internal view override returns (address) { return address(sequence); }

    /// Direct caller owns the child. Each action needs a fresh spot wallet.
    /// The limit is the maximum test-USDC reservation for this wallet, in E6.
    function createSpotWallet(uint256 maxFeeE6) external returns (address wallet) {
        if (maxFeeE6 == 0 || maxFeeE6 > 500_000) revert InvalidSubmission();
        uint256 index = ++created[msg.sender];
        bytes32 salt = keccak256(abi.encode(block.chainid, msg.sender, index));
        wallet = address(new EavefiSpotWalletV1{salt: salt}(msg.sender));
        feeLimitE6[wallet] = maxFeeE6;
        emit SpotWalletCreated(msg.sender, wallet, index, maxFeeE6);
    }

    function inspect(address owner, address source, address hedge, uint8 asset)
        public view override returns (Snapshot memory f)
    {
        EavefiSpotWalletV1 wallet = EavefiSpotWalletV1(hedge);
        if (block.chainid != 998 || asset != HYPE_SLOT || owner != source || feeLimitE6[hedge] == 0 ||
            wallet.owner() != owner || wallet.factory() != address(this)) revert InvalidSubmission();

        f.sequence = SpotCore.height();
        f.observed = uint64(block.timestamp);
        f.complete = SpotCore.active(hedge);
        f.ownedAndLinked = true;
        // There is no leveraged position to close after the IOC settles.
        f.isolatedAndEmpty = true;
        f.leverage = 1;
        f.maxNotionalAtLeverage = MAX_TEST_USD;
        f.restrictedSignerApproved = wallet.openedIntent() == 0 && wallet.nextId() == 1;
        f.royaltyBudget = feeLimitE6[hedge];
        f.bindingId = keccak256(abi.encode(block.chainid, address(this), address(sequence), owner, hedge, asset));
    }
    function requestIocSell(bytes32, address, uint8, uint64, uint64, uint64, uint64, uint8, uint64, bytes32)
        external pure override { revert InvalidSubmission(); }

    function requestSpot(bytes32 intent, address hedge, uint64 size, uint64 limit, uint64 maxUsd,
        uint64 expiry, uint8 leverage, bytes32 accountHash, bool buy) external
    {
        uint128 clientId = _bindOrder(intent, expiry);
        bytes32 id = sequence.reserved(hedge);
        (,,,uint64 height,,address owner,address source,) = sequence.progress(id);
        Snapshot memory f = inspect(owner, source, hedge, HYPE_SLOT);
        if (id == 0 || sequence.pending(id) != intent || sequence.reservedRoyalty(intent) == 0 ||
            keccak256(abi.encode(f)) != accountHash || !f.restrictedSignerApproved ||
            f.bindingId != sequence.registeredBinding(hedge) || f.sequence != height ||
            f.leverage != leverage || maxUsd > MAX_TEST_USD) revert InvalidSubmission();
        orderWallet[intent] = hedge;
        EavefiSpotWalletV1(hedge).submit(intent, buy, size, limit);
        if (buy) emit BuySubmitted(intent, hedge, clientId, height);
        else emit SellSubmitted(intent, hedge, clientId, height);
    }

    struct Confirmation { uint64 size; uint64 usd; }
    mapping(bytes32 => Confirmation) private confirmed;

    /// No spot fill receipt is exposed by L1Read. Require owner attestation and a later
    /// two-sided inventory change. Incoming transfers alone cannot debit the input.
    /// Only full fills advance. Gross amounts come from the owner's matching userFills.
    function confirmFill(bytes32 intent, uint64 size, uint64 usd) external {
        EavefiSpotWalletV1 wallet = EavefiSpotWalletV1(orderWallet[intent]);
        (bytes32 id, uint64 expected,,,,,,) = sequence.receipts(intent);
        (,,,uint64 height,,,,) = sequence.progress(id);
        if (expected == 0 || size != expected || usd == 0 || sequence.pending(id) != intent ||
            msg.sender != wallet.owner() || wallet.nextId() != 1 || wallet.openedIntent() != intent ||
            SpotCore.height() <= height) revert InvalidSubmission();
        (uint64 hype, uint64 usdc) = wallet.inventory();
        uint64 gross;
        uint64 net;
        if (EavefiSpotV1(address(sequence)).isBuy(intent)) {
            if (wallet.beforeUsdc() - usdc != usd) revert InvalidSubmission();
            gross = size;
            net = hype - wallet.beforeHype();
        } else {
            if (wallet.beforeHype() - hype != size) revert InvalidSubmission();
            gross = usd;
            net = usdc - wallet.beforeUsdc();
        }
        // The exchange charges the received token. Bound the difference to 10 bps.
        if (net > gross || uint256(net) * 1000 < uint256(gross) * 999) revert InvalidSubmission();
        confirmed[intent] = Confirmation(size, usd);
        sequence.settle(intent, size, usd);
    }

    function terminalResult(bytes32 intent) external view override returns (bytes32, bool, uint64, uint64) {
        Confirmation memory c = confirmed[intent];
        if (c.size == 0) revert InvalidSubmission();
        return (intent, true, c.size, c.usd);
    }

    /// A volunteer may fund a price-improvement shortfall, never debit a user's allowance again.
    function sponsorShortfall(bytes32 intent) external {
        (uint256 protocol, uint256 reward) = sequence.royaltyShortfall(intent);
        uint256 due = protocol + reward;
        if (due == 0) revert InvalidSubmission();
        IERC20Metadata token = sequence.feeToken();
        token.safeTransferFrom(msg.sender, address(this), due);
        token.forceApprove(address(sequence), due);
        sequence.coverRoyaltyShortfall(intent);
    }
}

/// Spot-only EIP-712 type. The v3 ABI slots ratio/maxSize/floor carry buySpot/size/limitPrice.
contract EavefiSpotV1 is EavefiSequence {
    mapping(bytes32 intent => address recipient) public intentTreasury;
    event TreasuryBound(bytes32 indexed intent, address indexed recipient);
    constructor(address protocolTreasury)
        EavefiSequence(new EavefiSpotReadV1(), new EavefiSpotFactoryV1(msg.sender, protocolTreasury),
            protocolTreasury, IERC20Metadata(TEST_USDC))
    {
        if (block.chainid != 998 || feeToken.decimals() != 6) revert Blocked();
    }
    function _submit(bytes32 intent, Action calldata a, uint64 size, uint64 price, uint64 cap,
        uint64 expiry, IEavefiBoundary.Snapshot memory f) internal override
    {
        if (a.ratio == 1) isBuy[intent] = true;
        EavefiSpotFactoryV1(address(boundary)).requestSpot(
            intent, a.hedge, size, price, cap, expiry, a.leverage, keccak256(abi.encode(f)), a.ratio == 1
        );
    }
    // Preserve the last policy link even after release clears the reservation.
    // These discovery hints never authorize trading or change the account binding.
    mapping(address => bytes32) public latestStrategy;
    mapping(bytes32 => uint64) public registrationBlock;

    function _recordRegistration(bytes32 id, Strategy calldata s) internal override {
        if (s.expiry > block.timestamp + MAX_V1_DURATION) revert Blocked();
        registrationBlock[id] = uint64(block.number);
        for (uint i; i < s.stages.length; ++i) {
            Action[] calldata actions = s.stages[i].actions;
            for (uint j; j < actions.length; ++j) latestStrategy[actions[j].hedge] = id;
        }
    }

    function cancelRemaining(bytes32 id, bytes32 expectedIntent) external nonReentrant {
        _cancelRemaining(id, expectedIntent);
    }

    function treasury() public view override returns (address) {
        return EavefiSpotFactoryV1(address(boundary)).treasury();
    }

    // Bind both recipients before the token transfer or any CoreWriter call.
    function _bindTrigger(bytes32 intent) internal override {
        super._bindTrigger(intent);
        address recipient = treasury();
        intentTreasury[intent] = recipient;
        emit TreasuryBound(intent, recipient);
    }

    function _protocolRecipient(bytes32 intent) internal view override returns (address) {
        address recipient = intentTreasury[intent];
        if (recipient == address(0)) revert InvalidRoyalty();
        return recipient;
    }

    function royaltyPayer(bytes32 intent) public view override returns (address) {
        return progress[receipts[intent].strategy].owner;
    }

    mapping(bytes32 intent => bool) public isBuy;
    function _typeHashes() internal pure override returns (bytes32, bytes32, bytes32) {
        return (
            keccak256("Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)"),
            keccak256("Stage(Condition[] conditions,Action[] actions)Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)"),
            keccak256("Strategy(address owner,address source,uint64 expiry,uint256 nonce,address initialTrigger,Stage[] stages)Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)Stage(Condition[] conditions,Action[] actions)")
        );
    }

    function _checkSizing(Action calldata a, uint256[4] memory) internal pure override {
        if (a.asset != HYPE_SLOT || a.ratio > 1 || a.leverage != 1 || a.budgetUsd != 0 || a.maxUsd > 1_000e8) revert Blocked();
    }

    function _tradeFields() internal pure override returns (uint8) {
        return ReadFields.MARK | ReadFields.SPREAD;
    }

    function quote(Action calldata a, IEaveRead.Book memory m, IEavefiBoundary.Snapshot memory, uint64)
        internal pure override returns (uint64 size, uint64 price, uint64 cap)
    {
        bool buy = a.ratio == 1;
        uint256 limit = buy ? uint256(m.ask) * (10_000 + a.slippageBps) / 10_000
            : (uint256(m.bid) * (10_000 - a.slippageBps) + 9999) / 10_000;
        if (buy ? limit > a.floor : limit < a.floor) limit = a.floor;
        // Spot HYPE has six price decimals and at most five significant figures.
        uint256 tick = 100;
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        limit = buy ? limit / tick * tick : (limit + tick - 1) / tick * tick;
        if (limit > type(uint64).max || (buy ? limit < m.ask : limit > m.bid)) revert Blocked();
        size = a.maxSize;
        price = uint64(limit);
        cap = a.maxUsd;
        if (uint256(size) * (buy ? limit : m.bid) > uint256(cap) * 1e8 ||
            uint256(size) * (buy ? m.ask : limit) < uint256(MIN_ORDER_USD) * 1e8) revert Blocked();
    }

    function _validFill(bytes32 intent, Receipt storage r, uint64 actual, uint64 usd)
        internal view override returns (bool)
    {
        if (!isBuy[intent]) return super._validFill(intent, r, actual, usd);
        return uint256(usd) * 1e8 <= uint256(actual) * r.price;
    }
}
