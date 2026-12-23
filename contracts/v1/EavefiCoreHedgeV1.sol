// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EavefiCoreWalletV1, IEavefiCoreWriterV1} from "../EavefiCoreWalletV1.sol";
import {EavefiIntentGate} from "../EavefiOrderGate.sol";
import {IEavefiBoundary} from "../IEavefiBoundary.sol";
import {EavefiSequence} from "../EavefiSequence.sol";
import {HyperEVMRead} from "../HyperEVMRead.sol";

// CoreWriter #1 has a price floor for a sell but no
// upper execution price, venue expiry, leverage setter or order receipt.
function feeAsset() view returns (address) {
    return block.chainid==999 ? 0xb88339CB7199b77E23DB6E890353E22632Ba630f : 0x2B3370eE501B4a559b57D449569354196457D8Ab;
}
uint256 constant MAX_V1_DURATION = 30 days;
uint8 constant HYPE_SLOT = 2;
function hypePerp() view returns (uint32) { return block.chainid==999 ? 159 : 135; }
uint64 constant LOT_E8 = 1_000_000; // HYPE szDecimals = 2, checked by HyperEVMRead

library HedgePosition {
    error BadPosition();
    struct Position {
        int64 lots;
        uint64 entryE6;
        int64 isolatedRawUsd;
        uint32 leverage;
        bool isolated;
    }

    function read(address account) internal view returns (Position memory p) {
        (bool ok, bytes memory data) = address(0x800).staticcall{gas: 60_000}(
            abi.encode(account, uint16(hypePerp()))
        );
        if (!ok || data.length != 160) revert BadPosition();
        p = abi.decode(data, (Position));
    }

    function positionSize(Position memory p, bool isLong) internal pure returns (uint64) {
        int256 lots = isLong ? int256(p.lots) : -int256(p.lots);
        if (lots <= 0) revert BadPosition();
        uint256 size = uint256(lots) * LOT_E8;
        if (size > type(uint64).max) revert BadPosition();
        return uint64(size);
    }
}

/// One dedicated Core address per THEN. Existing V1 owner exits remain independent.
/// No agent, arbitrary calls, additional opening orders or resting orders.
contract EavefiHedgeWalletV1 is EavefiCoreWalletV1 {
    IEavefiCoreWriterV1 private constant CORE = IEavefiCoreWriterV1(0x3333333333333333333333333333333333333333);

    bytes32 public openedIntent;
    uint64 public closeCount;
    uint64 public openingSize;
    uint64 public fullEntryBeforeClose;
    uint64 public observedAt;
    bool public isLong;
    event CloseSubmitted(uint64 indexed number, uint64 sizeE8, uint64 limitE8);

    constructor(address user) EavefiCoreWalletV1(user) {
        if ((block.chainid != 998 && block.chainid != 999) || msg.sender.code.length == 0) revert UnsupportedChain();
    }

    function openShort(bytes32 intent, uint64 size, uint64 limit) external {
        _open(intent, size, limit, false);
    }

    function openLong(bytes32 intent, uint64 size, uint64 limit) external {
        _open(intent, size, limit, true);
    }

    function _open(bytes32 intent, uint64 size, uint64 limit, bool buy) private {
        if (msg.sender != factory || openedIntent != 0 || intent == 0 || pending.id != 0) revert Unauthorized();
        openedIntent = intent;
        openingSize = size;
        isLong = buy;
        _ioc(false, size, limit, uint128(uint256(intent)));
    }

    // Each wallet opens at most once. A single instruction covers the remaining
    // position. A replacement, cancellation or manual close invalidates old calls.
    struct ExitOrder {
        uint64 takeProfit;
        uint64 stopLoss;
        uint64 stopLimit;
        uint64 expiry;
        address trigger;
    }
    ExitOrder public exitOrder;
    uint64 public exitRevision;
    event ExitConfigured(uint64 indexed revision, address indexed trigger, uint64 takeProfit,
        uint64 stopLoss, uint64 stopLimit, uint64 expiry);
    event ExitCancelled(uint64 indexed revision);
    event ExitSubmitted(uint64 indexed revision, address indexed caller, bool takeProfit, uint64 markE8);

    /// Prices are USD E8. A zero trigger permits any caller. No funds go to the caller.
    function setExit(uint64 takeProfit, uint64 stopLoss, uint64 stopLimit, uint64 expiry,
        address trigger, uint64 expectedRevision) external onlyOwner
    {
        if (openedIntent == 0 || expiry <= block.timestamp || expiry > block.timestamp + MAX_V1_DURATION ||
            exitRevision != expectedRevision ||
            (takeProfit == 0 && stopLoss == 0) || (stopLoss == 0) != (stopLimit == 0) ||
            (isLong ? stopLimit > stopLoss : stopLimit < stopLoss) || trigger == address(this)) revert WrongRequest();
        HedgePosition.Position memory p = HedgePosition.read(address(this));
        uint64 size = HedgePosition.positionSize(p, isLong);
        // entryE6 * 1e10 / sizeE8 is the average entry price in E8.
        uint256 entry = uint256(p.entryE6) * 1e10;
        uint256 tp = uint256(takeProfit) * size;
        uint256 sl = uint256(stopLoss) * size;
        if (!p.isolated || entry == 0 ||
            (tp != 0 && (isLong ? tp <= entry : tp >= entry)) ||
            (sl != 0 && (isLong ? sl >= entry : sl <= entry))) revert InvalidAmount();
        if (takeProfit != 0) _validateLimit(takeProfit);
        if (stopLimit != 0) _validateLimit(stopLimit);
        exitOrder = ExitOrder(takeProfit, stopLoss, stopLimit, expiry, trigger);
        emit ExitConfigured(++exitRevision, trigger, takeProfit, stopLoss, stopLimit, expiry);
    }

    function cancelExit(uint64 expectedRevision) external onlyOwner {
        if (exitOrder.expiry == 0 || exitRevision != expectedRevision) revert WrongRequest();
        _cancelExit();
    }

    function _cancelExit() private {
        delete exitOrder;
        emit ExitCancelled(exitRevision++);
    }

    /// A successful submission consumes BOTH legs. Core can still reject or partially fill.
    function executeExit(uint64 expectedRevision) external {
        ExitOrder memory o = exitOrder;
        if (o.trigger != address(0) && msg.sender != o.trigger && msg.sender != owner) revert Unauthorized();
        if (expectedRevision != exitRevision || block.timestamp >= o.expiry) revert WrongRequest();
        // HYPE perp has szDecimals=2. Normalize its E4 prices to E8.
        bytes memory arg = abi.encode(hypePerp());
        (bool ok, bytes memory data) = address(0x806).staticcall{gas: 60_000}(arg);
        if (!ok || data.length != 32) revert WrongRequest();
        uint64 mark = abi.decode(data, (uint64)) * 10_000;
        bool profit = o.takeProfit != 0 && (isLong ? mark >= o.takeProfit : mark <= o.takeProfit);
        if (mark == 0 || (!profit && (o.stopLoss == 0 || (isLong ? mark > o.stopLoss : mark < o.stopLoss)))) revert WrongRequest();
        uint64 limit = profit ? o.takeProfit : o.stopLimit;
        (ok, data) = address(0x80e).staticcall{gas: 60_000}(arg);
        if (!ok || data.length != 64) revert WrongRequest();
        (uint64 bid, uint64 ask) = abi.decode(data, (uint64, uint64));
        if (bid == 0 || ask <= bid || (isLong ? bid * 10_000 < limit : ask * 10_000 > limit)) revert WrongRequest();
        delete exitOrder;
        ++exitRevision;
        emit ExitSubmitted(expectedRevision, msg.sender, profit, mark);
        _close(type(uint64).max, limit);
    }

    /// Owner can reduce risk even when an original fill cannot be conclusively reconstructed.
    /// No new short or long can result from this action. Check Core again before retrying.
    // The original owner selector is retained for deployed short-only clients.
    function closeShort(uint64 maxSizeE8, uint64 limitE8, uint64 expectedCloseCount, uint64 deadline)
        external onlyOwner
    {
        if (isLong) revert WrongRequest();
        _manualClose(maxSizeE8, limitE8, expectedCloseCount, deadline);
    }

    function closeLong(uint64 maxSizeE8, uint64 limitE8, uint64 expectedCloseCount, uint64 deadline)
        external onlyOwner
    {
        if (!isLong) revert WrongRequest();
        _manualClose(maxSizeE8, limitE8, expectedCloseCount, deadline);
    }

    function _manualClose(uint64 maxSizeE8, uint64 limitE8, uint64 expectedCloseCount, uint64 deadline) private {
        if (openedIntent == 0 || block.timestamp >= deadline || expectedCloseCount != closeCount)
            revert WrongRequest();
        if (exitOrder.expiry != 0) revert WrongRequest();
        _close(maxSizeE8, limitE8);
    }

    /// Never cancel protection added or edited since the owner reviewed this close.
    function closeWithExit(uint64 maxSizeE8, uint64 limitE8, uint64 expectedCloseCount,
        uint64 deadline, uint64 expectedRevision) external onlyOwner
    {
        if (exitOrder.expiry == 0 || expectedRevision != exitRevision ||
            block.timestamp >= deadline || expectedCloseCount != closeCount) revert WrongRequest();
        _cancelExit();
        _close(maxSizeE8, limitE8);
    }

    function _close(uint64 maxSizeE8, uint64 limitE8) private {
        HedgePosition.Position memory p = HedgePosition.read(address(this));
        uint64 current = HedgePosition.positionSize(p, isLong);
        // Preserve evidence before the first reduce-only fill can erase it.
        if (current == openingSize && p.isolated && p.entryE6 != 0 && fullEntryBeforeClose == 0) {
            (bool ok, bytes memory raw) = address(0x809).staticcall{gas: 60_000}("");
            if (ok && raw.length == 32 && uint256(bytes32(raw)) <= type(uint64).max) {
                observedAt = uint64(uint256(bytes32(raw)));
                fullEntryBeforeClose = p.entryE6;
            }
        }
        uint64 size = current < maxSizeE8 ? current : maxSizeE8;
        ++closeCount;
        _ioc(true, size, limitE8, 0);
        emit CloseSubmitted(closeCount, size, limitE8);
    }

    function _ioc(bool close, uint64 size, uint64 limit, uint128 clientId) private {
        if ((block.chainid != 998 && block.chainid != 999) || address(CORE).code.length == 0) revert WriterUnavailable();
        if (size == 0 || size % LOT_E8 != 0) revert InvalidAmount();
        _validateLimit(limit);
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(hypePerp(), isLong != close, limit, size, close, uint8(3), clientId)));
    }

    function _validateLimit(uint64 limit) private pure {
        // HYPE has at most four price decimals and five significant figures, integer prices excepted.
        uint256 tick = 10_000;
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        if (limit == 0 || limit % tick != 0) revert InvalidAmount();
    }
}

/// Pinned factory and order gateway. A provider indexes this address and its sole sequence.
contract EavefiHedgeFactoryV1 is EavefiIntentGate, Ownable2Step {
    uint64 public deploymentBlock=uint64(block.number);
    mapping(bytes32 => uint64) public submittedTime;
    struct Report { uint64 size; uint64 usd; bool complete; }
    mapping(bytes32 => Report) private reports;
    mapping(bytes32 => uint8) public votes;
    event Confirmed(bytes32 indexed intent,address indexed account,uint64 size,uint64 usd);
    using SafeERC20 for IERC20Metadata;
    EavefiSequence public immutable sequence;
    // Testnet admission ceiling, not a promise about the venue's execution price.
    uint64 public constant MAX_ORDER_USD = 1_000e8;
    mapping(address wallet => uint256) public feeLimitE6;
    mapping(bytes32 intent => address wallet) public orderWallet;
    mapping(address owner => uint256) public created;

    event HedgeWalletCreated(address indexed owner, address indexed wallet, uint256 index, uint256 feeLimitE6);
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
        if ((block.chainid != 998 && block.chainid != 999)) revert InvalidSubmission();
        sequence = EavefiSequence(msg.sender);
        if (initialTreasury == address(0) || _reservedAddress(initialTreasury)) revert InvalidTreasury();
        treasury = initialTreasury;
        emit TreasuryChanged(address(0), initialTreasury);
    }

    function _reservedAddress(address account) private view returns (bool) {
        return account == address(this) || account == address(sequence) || account == feeAsset();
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

    /// Direct caller owns the child. Each action needs a fresh empty wallet.
    /// The limit is the maximum USDC reservation for this wallet, in E6.
    function createHedgeWallet(uint256 maxFeeE6) external returns (address wallet) {
        if (maxFeeE6 == 0 || maxFeeE6 > 500_000) revert InvalidSubmission();
        uint256 index = ++created[msg.sender];
        bytes32 salt = keccak256(abi.encode(block.chainid, msg.sender, index));
        wallet = address(new EavefiHedgeWalletV1{salt: salt}(msg.sender));
        feeLimitE6[wallet] = maxFeeE6;
        emit HedgeWalletCreated(msg.sender, wallet, index, maxFeeE6);
    }

    function inspect(address owner, address source, address hedge, uint8 asset)
        public view override returns (Snapshot memory f)
    {
        EavefiHedgeWalletV1 wallet = EavefiHedgeWalletV1(hedge);
        if ((block.chainid != 998 && block.chainid != 999) || asset != HYPE_SLOT || owner != source || feeLimitE6[hedge] == 0 ||
            wallet.owner() != owner || wallet.factory() != address(this)) revert InvalidSubmission();

        (uint64 height, bool active, bool funded, uint64 perpsE6,) = wallet.balances();
        (uint64 withdrawal,,,) = wallet.pending();
        HedgePosition.Position memory p = HedgePosition.read(hedge);
        f.sequence = height;
        f.observed = uint64(block.timestamp);
        f.complete = active && funded;
        f.ownedAndLinked = true;
        f.isolatedAndEmpty = p.isolated && p.lots == 0 && p.entryE6 == 0;
        if (p.leverage > type(uint8).max) revert InvalidSubmission();
        f.leverage = uint8(p.leverage);
        f.margin = perpsE6 > MAX_ORDER_USD / 100 ? MAX_ORDER_USD : perpsE6 * 100;
        f.maxNotionalAtLeverage = MAX_ORDER_USD;
        // Native V1 authority is the immutable factory, not an API wallet.
        f.restrictedSignerApproved = wallet.openedIntent() == 0 && withdrawal == 0;
        f.royaltyBudget = feeLimitE6[hedge];
        f.bindingId = keccak256(abi.encode(block.chainid, address(this), address(sequence), owner, hedge, asset));
        // maxFillPrice stays zero. The signed cap bounds the reservation, never the actual price of a sell.
    }

    // Both V1 engines dispatch via the same side-aware gate. There is no second order path.
    function requestIocSell(bytes32, address, uint8, uint64, uint64, uint64, uint64, uint8, uint64, bytes32)
        external pure override { revert InvalidSubmission(); }

    function requestPerp(bytes32 intent, address hedge, uint64 size, uint64 limit, uint64 maxUsd,
        uint64 expiry, uint8 leverage, bytes32 accountHash, bool buy) external
    {
        uint128 clientId = _bindOrder(intent, expiry);
        bytes32 id = sequence.reserved(hedge);
        (,,,uint64 height,,address owner,address source,) = sequence.progress(id);
        Snapshot memory f = inspect(owner, source, hedge, HYPE_SLOT);
        if (id == 0 || sequence.pending(id) != intent || sequence.reservedRoyalty(intent) == 0 ||
            keccak256(abi.encode(f)) != accountHash || !f.restrictedSignerApproved ||
            f.bindingId != sequence.registeredBinding(hedge) || f.sequence != height ||
            f.leverage != leverage || maxUsd > MAX_ORDER_USD) revert InvalidSubmission();
        orderWallet[intent] = hedge;
        submittedTime[intent]=uint64(block.timestamp);
        if (buy) {
            EavefiHedgeWalletV1(hedge).openLong(intent, size, limit);
            emit BuySubmitted(intent, hedge, clientId, height);
        } else {
            EavefiHedgeWalletV1(hedge).openShort(intent, size, limit);
            emit SellSubmitted(intent, hedge, clientId, height);
        }
    }

    /// A later flat position alone cannot distinguish an IOC miss from a
    /// liquidation. A partial or zero receipt requires all economic parties.
    /// It can only end this strategy, never enable the next action.
    function attestIncomplete(bytes32 intent,uint64 size,uint64 usd) external {
        (bytes32 id,uint64 ordered,,,,,,)=sequence.receipts(intent);
        if (sequence.pending(id)!=intent || intent==0 || size>=ordered || size%LOT_E8!=0 ||
            (size==0)!=(usd==0) || block.timestamp<submittedTime[intent]+20 minutes)
            revert InvalidSubmission();
        address hedge=orderWallet[intent];
        EavefiHedgeWalletV1 wallet=EavefiHedgeWalletV1(hedge);
        if (wallet.fullEntryBeforeClose()!=0) revert InvalidSubmission();
        HedgePosition.Position memory pos=HedgePosition.read(hedge);
        uint64 remaining=pos.lots==0 ? 0 : HedgePosition.positionSize(pos,wallet.isLong());
        if (remaining>size || (remaining==size && uint256(pos.entryE6)*100!=usd))
            revert InvalidSubmission();
        uint8 mask;
        if (msg.sender==wallet.owner()) mask|=1;
        if (msg.sender==sequence.intentTrigger(intent)) mask|=2;
        if (msg.sender==EavefiCoreHedgeV1(address(sequence)).intentTreasury(intent)) mask|=4;
        bytes32 key=keccak256(abi.encode(intent,size,usd));
        if (mask==0 || votes[key]&mask!=0) revert InvalidSubmission();
        votes[key]|=mask;
        emit Confirmed(intent,msg.sender,size,usd);
        if (votes[key]==7) {
            reports[intent]=Report(size,usd,true);
            sequence.reconcile(intent);
        }
    }

    /// A virgin address can open exactly one position. Only the entire original size
    /// can prove the full fill: zero or smaller may also mean liquidation or ADL.
    function terminalResult(bytes32 intent) external view override returns (bytes32, bool, uint64, uint64) {
        address hedge = orderWallet[intent];
        if (hedge == address(0) || submittedIntent[uint128(uint256(intent))] != intent)
            revert InvalidSubmission();
        EavefiHedgeWalletV1 wallet = EavefiHedgeWalletV1(hedge);
        (bytes32 id, uint64 size,,,,,,) = sequence.receipts(intent);
        (,,,uint64 submittedAt,,,,) = sequence.progress(id);
        if (sequence.pending(id) != intent || wallet.openedIntent() != intent ||
            wallet.openingSize() != size) revert InvalidSubmission();
        Report memory report=reports[intent];
        if (report.complete) return (intent,true,report.size,report.usd);
        uint64 entry;
        if (wallet.observedAt() > submittedAt) {
            entry = wallet.fullEntryBeforeClose();
        } else {
            (uint64 height,,,,) = wallet.balances();
            HedgePosition.Position memory p = HedgePosition.read(hedge);
            if (height <= submittedAt || !p.isolated ||
                HedgePosition.positionSize(p, wallet.isLong()) != size) revert InvalidSubmission();
            entry = p.entryE6;
        }
        if (entry == 0 || entry > type(uint64).max / 100) revert InvalidSubmission();
        return (intent, true, size, entry * 100);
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

/// The signed dollar amount bounds admission and royalty reserves. Core has
/// no upper sell price or expiry after dispatch. Over-limit fills halt here.
contract EavefiCoreHedgeV1 is EavefiSequence {
    mapping(bytes32 intent => address recipient) public intentTreasury;
    event TreasuryBound(bytes32 indexed intent, address indexed recipient);

    bytes32 private constant READER_HASH = 0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a;

    constructor(uint256 expectedChain,address marketReader,address admin,address protocolTreasury)
        EavefiSequence(HyperEVMRead(marketReader), new EavefiHedgeFactoryV1(admin,protocolTreasury),
            protocolTreasury, IERC20Metadata(feeAsset()))
    {
        if (block.chainid!=expectedChain || marketReader.codehash!=READER_HASH ||
            feeToken.decimals()!=6 || address(0x3333333333333333333333333333333333333333).code.length==0)
            revert Blocked();
    }

    function _buySide(bytes32, Action calldata) internal virtual returns (bool) {
        return false;
    }

    function _submit(bytes32 intent, Action calldata a, uint64 size, uint64 price, uint64 cap,
        uint64 expiry, IEavefiBoundary.Snapshot memory f) internal override
    {
        EavefiHedgeFactoryV1(address(boundary)).requestPerp(
            intent, a.hedge, size, price, cap, expiry, a.leverage, keccak256(abi.encode(f)), _buySide(intent, a)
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
        return EavefiHedgeFactoryV1(address(boundary)).treasury();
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

    // Reserve against the entire admission cap, including room for price improvement.
    // An over-limit fill records a shortfall and halts subsequent actions in EavefiSequence.
    function venueCap(uint256, uint256, uint64 maxFillPrice) internal pure override returns (uint256) {
        if (maxFillPrice != 0) revert Blocked();
        return type(uint64).max;
    }
}
