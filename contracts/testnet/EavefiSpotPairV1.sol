// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {EavefiIntentGate} from "../EavefiOrderGate.sol";
import {IEavefiBoundary} from "../IEavefiBoundary.sol";
import {EavefiSequence} from "../EavefiSequence.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";
import {SpotCore, TEST_USDC, HYPE_SLOT, HYPE_TOKEN, MAX_V1_DURATION, SPOT_ASSET, CORE} from "./EavefiSpotV1.sol";

/// One HYPE/USDC account for a single buy followed by its take-profit sell.
/// Each order refreshes the balance baseline. Only the factory may advance the pair.
contract EavefiSpotPairWalletV1 {
    address public immutable owner;
    address public immutable factory;
    bytes32 public openedIntent;
    bytes32 public strategy;
    uint64 public exitSize;
    uint64 public targetPrice;
    uint64 public beforeHype;
    uint64 public beforeUsdc;
    uint64 public beforeBasis;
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

    /// HYPE cost basis in spot USDC E8. A quote deposit changes cash but
    /// cannot independently change the HYPE cost basis by the same amount.
    function basis() public view returns (uint64 entry) {
        (,,entry) = abi.decode(SpotCore.read(address(0x801), abi.encode(address(this), HYPE_TOKEN), 96),
            (uint64, uint64, uint64));
    }

    function submit(bytes32 id, bytes32 intent, bool buy, uint64 size, uint64 limit) external {
        if (msg.sender != factory || intent == 0 || nextId != 1 ||
            address(CORE).code.length == 0) revert Denied();
        if (buy) {
            if (strategy != 0) revert Denied();
            strategy = id;
            beforeBasis = basis();
        } else {
            if (strategy != id || targetPrice == 0 || limit < targetPrice || size != exitSize) revert Denied();
            delete exitSize;
        }
        (beforeHype, beforeUsdc) = inventory();
        if (buy ? uint256(beforeUsdc) * 1e8 < uint256(size) * limit : beforeHype < size) revert Denied();
        openedIntent = intent;
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(SPOT_ASSET, buy, limit, size, false, uint8(3), uint128(uint256(intent)))));
    }

    function armExit(uint64 size, uint64 target) external {
        if (msg.sender != factory || strategy == 0 || targetPrice != 0 || nextId != 1) revert Denied();
        exitSize = size;
        targetPrice = target;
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
contract EavefiSpotPairFactoryV1 is EavefiIntentGate, Ownable2Step {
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

    // EavefiSequence reserves a unique key for every THEN. The exit key has no
    // funds or signing authority. Both keys resolve to the one real child.
    mapping(address key => address wallet) public walletFor;
    mapping(bytes32 strategy => uint16 bps) public gainBps;
    event ExitArmed(bytes32 indexed id, address indexed wallet, uint64 targetPrice, uint64 size);

    function exitKey(address wallet) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("Eave spot exit", wallet)))));
    }

    /// Per-order test USDC ceiling, in E6. Both orders reserve fees independently.
    function createSpotWallet(uint256 maxFeeE6) external returns (address wallet) {
        if (maxFeeE6 == 0 || maxFeeE6 > 500_000) revert InvalidSubmission();
        uint256 index = ++created[msg.sender];
        bytes32 salt = keccak256(abi.encode(block.chainid, msg.sender, index));
        wallet = address(new EavefiSpotPairWalletV1{salt: salt}(msg.sender));
        address key = exitKey(wallet);
        if (wallet == key || key == address(0) || walletFor[wallet] != address(0) ||
            walletFor[key] != address(0)) revert InvalidSubmission();
        walletFor[wallet] = wallet;
        walletFor[key] = wallet;
        feeLimitE6[wallet] = maxFeeE6;
        emit SpotWalletCreated(msg.sender, wallet, index, maxFeeE6);
    }

    function bindPair(bytes32 id, EavefiSequence.Stage[] calldata stages) external {
        if (msg.sender != address(sequence) || stages.length != 2 ||
            stages[0].actions.length != 1 || stages[1].actions.length != 1) revert InvalidSubmission();
        EavefiSequence.Action calldata buy = stages[0].actions[0];
        EavefiSequence.Action calldata sell = stages[1].actions[0];
        if (buy.ratio != 1 || sell.ratio != 0 || walletFor[buy.hedge] != buy.hedge ||
            sell.hedge != exitKey(buy.hedge) || sell.maxSize != buy.maxSize ||
            sell.floor == 0 || sell.floor > 10_000 || sell.slippageBps != 0) revert InvalidSubmission();
        gainBps[id] = uint16(sell.floor);
    }

    function inspect(address owner, address source, address hedge, uint8 asset)
        public view override returns (Snapshot memory f)
    {
        address child = walletFor[hedge];
        EavefiSpotPairWalletV1 wallet = EavefiSpotPairWalletV1(child);
        if (block.chainid != 998 || asset != HYPE_SLOT || owner != source || feeLimitE6[child] == 0 ||
            wallet.owner() != owner || wallet.factory() != address(this)) revert InvalidSubmission();

        f.sequence = SpotCore.height();
        f.observed = uint64(block.timestamp);
        f.complete = SpotCore.active(child);
        f.ownedAndLinked = true;
        // There is no leveraged position to close after the IOC settles.
        f.isolatedAndEmpty = true;
        f.leverage = 1;
        f.maxNotionalAtLeverage = MAX_TEST_USD;
        // During registration the child is unused. Later, only its own reserved
        // exit can spend the confirmed net inventory, even if someone deposits more.
        bytes32 id = wallet.strategy();
        f.margin = wallet.exitSize();
        f.restrictedSignerApproved = wallet.nextId() == 1 && (id == 0 ||
            (hedge != child && id == sequence.reserved(hedge) && f.margin != 0));
        f.royaltyBudget = feeLimitE6[child];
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
        address child = walletFor[hedge];
        if (buy != (child == hedge)) revert InvalidSubmission();
        orderWallet[intent] = child;
        EavefiSpotPairWalletV1(child).submit(id, intent, buy, size, limit);
        if (buy) emit BuySubmitted(intent, child, clientId, height);
        else emit SellSubmitted(intent, child, clientId, height);
    }

    /// Gross VWAP times the signed multiplier. Divide once, rounding upward,
    /// then round upward again to a legal spot price. Never round a target down.
    function takeProfitPrice(uint64 usd, uint64 size, uint16 bps) public pure returns (uint64) {
        if (usd == 0 || size == 0 || bps == 0 || bps > 10_000) revert InvalidSubmission();
        uint256 amount = uint256(usd) * 1e8 * (10_000 + bps);
        uint256 divisor = uint256(size) * 10_000;
        uint256 target = (amount + divisor - 1) / divisor;
        uint256 tick = 100;
        while (tick < 1e8 && target >= tick * 100_000) tick *= 10;
        target = (target + tick - 1) / tick * tick;
        if (target > type(uint64).max) revert InvalidSubmission();
        return uint64(target);
    }

    struct Confirmation { uint64 size; uint64 usd; }
    mapping(bytes32 => Confirmation) private confirmed;

    event CoreSettled(bytes32 indexed intent, address indexed caller, uint64 size, uint64 usd);

    /// Anyone can relay the evidence. Only the immutable child can debit either
    /// asset. No price, size, recipient or fee amount comes from the relayer.
    /// The automatic path is deliberately limited to the tested 7 bp taker tier.
    function settleFromCore(bytes32 intent) external returns (bytes32) {
        // One validation path for both calls. The external self-call also
        // keeps the factory within the testnet deployment gas budget.
        this.confirmFill(intent, 0, 0);
        emit CoreSettled(intent, msg.sender, confirmed[intent].size, confirmed[intent].usd);
        return intent;
    }

    /// Owner fallback for a different fee tier or an improved sell price.
    /// As before, require a matching two-sided balance change and a full fill.
    function confirmFill(bytes32 intent, uint64 size, uint64 usd) external {
        bool fromCore = msg.sender == address(this);
        EavefiSpotPairWalletV1 wallet = EavefiSpotPairWalletV1(orderWallet[intent]);
        (bytes32 id, uint64 expected, uint64 limit,,,,,) = sequence.receipts(intent);
        (,,,uint64 height,,,,) = sequence.progress(id);
        if (expected == 0 || sequence.pending(id) != intent || wallet.nextId() != 1 ||
            wallet.strategy() != id || wallet.openedIntent() != intent ||
            SpotCore.height() <= height) revert InvalidSubmission();
        if (fromCore) size = expected;
        else if (size != expected || usd == 0 || msg.sender != wallet.owner()) revert InvalidSubmission();

        (uint64 hype, uint64 usdc) = wallet.inventory();
        uint64 gross;
        uint64 net;
        bool buy = EavefiSpotPairV1(address(sequence)).isBuy(intent);
        if (buy) {
            if (usdc >= wallet.beforeUsdc() || hype <= wallet.beforeHype()) revert InvalidSubmission();
            uint64 spent = wallet.beforeUsdc() - usdc;
            if (fromCore) {
                if (uint256(wallet.beforeBasis()) + spent != wallet.basis()) revert InvalidSubmission();
                usd = spent;
            }
            if (spent != usd) revert InvalidSubmission();
            gross = size;
            net = hype - wallet.beforeHype();
        } else {
            if (uint256(hype) + size != wallet.beforeHype() || usdc <= wallet.beforeUsdc())
                revert InvalidSubmission();
            // Require exact proceeds at the IOC bid. Guessing a better execution
            // price from inbound USDC could charge excessive royalties.
            if (fromCore) {
                uint256 value = uint256(size) * limit;
                if (value % 1e8 != 0 || value / 1e8 > type(uint64).max) revert InvalidSubmission();
                usd = uint64(value / 1e8);
            }
            gross = usd;
            net = usdc - wallet.beforeUsdc();
        }
        if (fromCore) {
            if (net != gross - uint256(gross) * 7 / 10_000) revert InvalidSubmission();
        } else if (net > gross || uint256(net) * 1000 < uint256(gross) * 999) revert InvalidSubmission();
        confirmed[intent] = Confirmation(size, usd);
        sequence.settle(intent, size, usd);
        if (buy) {
            (EavefiSequence.State state,,,,,,,) = sequence.progress(id);
            if (state == EavefiSequence.State.Active) {
                uint64 target = takeProfitPrice(usd, size, gainBps[id]);
                uint64 lots = net / 1_000_000 * 1_000_000;
                wallet.armExit(lots, target);
                emit ExitArmed(id, address(wallet), target, lots);
            }
        }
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

/// Paired strategy only. The EIP-712 action binds the entry limit or exit
/// gain in basis points. V3 calldata selectors match the provider kit.
contract EavefiSpotPairV1 is EavefiSequence {
    mapping(bytes32 intent => address recipient) public intentTreasury;
    event TreasuryBound(bytes32 indexed intent, address indexed recipient);
    address private constant READER = 0xDA8c32A3AC2f6Cc02F671f7fE13aa4Bb7cc0243d;
    constructor(address protocolTreasury)
        EavefiSequence(IEaveRead(READER), new EavefiSpotPairFactoryV1(msg.sender, protocolTreasury),
            protocolTreasury, IERC20Metadata(TEST_USDC))
    {
        if (block.chainid != 998 || feeToken.decimals() != 6 ||
            READER.codehash != 0x134723d07ee42070873f48b9a51e5db3884d8bfd4c633ee1580eca944308f212) revert Blocked();
    }

    function _submit(bytes32 intent, Action calldata a, uint64 size, uint64 price, uint64 cap,
        uint64 expiry, IEavefiBoundary.Snapshot memory f) internal override
    {
        if (a.ratio == 1) isBuy[intent] = true;
        EavefiSpotPairFactoryV1(address(boundary)).requestSpot(
            intent, a.hedge, size, price, cap, expiry, a.leverage, keccak256(abi.encode(f)), a.ratio == 1
        );
    }

    function _recordRegistration(bytes32 id, Strategy calldata s) internal override {
        if (s.expiry > block.timestamp + MAX_V1_DURATION) revert Blocked();
        EavefiSpotPairFactoryV1(address(boundary)).bindPair(id, s.stages);
    }

    function cancelRemaining(bytes32 id, bytes32 expectedIntent) external nonReentrant {
        _cancelRemaining(id, expectedIntent);
    }

    function treasury() public view override returns (address) {
        return EavefiSpotPairFactoryV1(address(boundary)).treasury();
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
            keccak256("Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 buyLimitE8OrGainBps,uint16 slippageBps,address reservationKey,uint8 leverage,uint64 budgetUsd)"),
            keccak256("Stage(Condition[] conditions,Action[] actions)Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 buyLimitE8OrGainBps,uint16 slippageBps,address reservationKey,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)"),
            keccak256("Strategy(address owner,address source,uint64 expiry,uint256 nonce,address initialTrigger,Stage[] stages)Action(uint8 asset,bool buySpot,uint64 size,uint64 maxUsd,uint64 buyLimitE8OrGainBps,uint16 slippageBps,address reservationKey,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)Stage(Condition[] conditions,Action[] actions)")
        );
    }

    function _checkSizing(Action calldata a, uint256[4] memory) internal pure override {
        if (a.asset != HYPE_SLOT || a.ratio > 1 || a.leverage != 1 || a.budgetUsd != 0 || a.maxUsd > 1_000e8) revert Blocked();
    }

    function _tradeFields() internal pure override returns (uint8) {
        return ReadFields.MARK | ReadFields.SPREAD;
    }

    function quote(Action calldata a, IEaveRead.Book memory m, IEavefiBoundary.Snapshot memory f, uint64)
        internal pure override returns (uint64 size, uint64 price, uint64 cap)
    {
        cap = a.maxUsd;
        if (a.ratio == 1) {
            uint256 limit = uint256(m.ask) * (10_000 + a.slippageBps) / 10_000;
            if (limit > a.floor) limit = a.floor;
            uint256 tick = 100;
            while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
            price = uint64(limit / tick * tick);
            if (price < m.ask) revert Blocked();
            size = a.maxSize;
        } else {
            // The signed exit accepts no negative slippage. The wallet checks
            // this same bid against the fill-relative target before CoreWriter.
            price = m.bid;
            size = f.margin;
            if (size > a.maxSize) revert Blocked();
        }
        if (uint256(size) * price > uint256(cap) * 1e8 ||
            uint256(size) * (a.ratio == 1 ? m.ask : price) < uint256(MIN_ORDER_USD) * 1e8) revert Blocked();
    }

    function _validFill(bytes32 intent, Receipt storage r, uint64 actual, uint64 usd)
        internal view override returns (bool)
    {
        if (!isBuy[intent]) return super._validFill(intent, r, actual, usd);
        return uint256(usd) * 1e8 <= uint256(actual) * r.price;
    }
}
