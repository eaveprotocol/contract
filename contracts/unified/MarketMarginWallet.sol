// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiCoreWalletV1, IEavefiCoreWriterV1} from "../EavefiCoreWalletV1.sol";
import {HedgePosition, MAX_V1_DURATION} from "../v1/EavefiCoreHedgeV1.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {CoreMarkets} from "./CoreMarkets.sol";

/// One dedicated Core address per THEN. Existing V1 owner exits remain independent.
/// No agent, arbitrary calls, additional opening orders or resting orders.
contract MarketMarginWallet is EavefiCoreWalletV1 {
    IEavefiCoreWriterV1 private constant CORE = IEavefiCoreWriterV1(0x3333333333333333333333333333333333333333);

    bytes32 public openedIntent;
    uint64 public closeCount;
    uint64 public openingSize;
    uint64 public fullEntryBeforeClose;
    uint64 public observedAt;
    bool public isLong;
    event CloseSubmitted(uint64 indexed number, uint64 sizeE8, uint64 limitE8);

    address public immutable controller;
    uint32 public immutable asset;
    uint32 public immutable dex;
    uint64 public immutable lot;
    uint64 private immutable scale;

    constructor(address user, uint32 market, address executor) EavefiCoreWalletV1(user) {
        controller = executor;
        asset = market;
        dex = CoreMarkets.perpIndex(market) / 10_000;
        uint8 sz = CoreMarkets.perp(market).szDecimals;
        lot = uint64(10 ** (8 - sz));
        scale = uint64(10 ** (2 + sz));
        if ((block.chainid != 998 && block.chainid != 999) || msg.sender.code.length == 0) revert UnsupportedChain();
    }

    function positionSize(HedgePosition.Position memory p) public view returns (uint64) {
        int256 lots = isLong ? int256(p.lots) : -int256(p.lots);
        if (lots <= 0 || uint256(lots) * lot > type(uint64).max) revert InvalidAmount();
        return uint64(uint256(lots) * lot);
    }

    /// Only this venue's collateral is available to the dedicated order.
    function venueBalance() public view returns (uint64) {
        if (dex == 0) return abi.decode(SpotCore.read(address(0x803), abi.encode(address(this)), 32), (uint64));
        (int64 value, uint64 used,, int64 raw) = abi.decode(
            SpotCore.read(address(0x80f), abi.encode(dex, address(this)), 128), (int64, uint64, uint64, int64));
        int64 available = value < raw ? value : raw;
        return available > 0 && uint64(available) > used ? uint64(available) - used : 0;
    }

    // The collateral token varies by HIP-3 venue. The destination and both DEX
    // indices are immutable. Core rejects a token not used by this DEX.
    function withdrawVenue(uint64 token, uint64 amountE6, uint64 expectedId) external onlyOwner {
        if (dex == 0 || pending.id != 0 || expectedId != nextId || amountE6 == 0 || amountE6 > venueBalance() ||
            !SpotCore.active(owner) || address(CORE).code.length == 0) revert WrongRequest();
        uint8 decimals = CoreMarkets.token(token).weiDecimals;
        if (decimals < 6 || decimals > 18) revert InvalidAmount();
        uint64 amount = amountE6 * uint64(10 ** uint256(decimals - 6));
        uint64 height = SpotCore.height();
        pending = Withdrawal(nextId++, height, amountE6, false);
        CORE.sendRawAction(abi.encodePacked(hex"0100000d", abi.encode(owner, address(0), dex, dex, token, amount)));
        emit WithdrawalSubmitted(expectedId, height, amountE6, false);
    }

    function openShort(bytes32 intent, uint64 size, uint64 limit) external {
        _open(intent, size, limit, false);
    }

    function openLong(bytes32 intent, uint64 size, uint64 limit) external {
        _open(intent, size, limit, true);
    }

    function _open(bytes32 intent, uint64 size, uint64 limit, bool buy) private {
        if (msg.sender != controller || openedIntent != 0 || intent == 0 || pending.id != 0) revert Unauthorized();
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
        HedgePosition.Position memory p = CoreMarkets.position(address(this), asset);
        uint64 size = positionSize(p);
        // entryE6 * 1e10 / sizeE8 is the average entry price in E8.
        uint256 entry = uint256(p.entryE6) * 1e10;
        uint256 tp = uint256(takeProfit) * size;
        uint256 sl = uint256(stopLoss) * size;
        if (entry == 0 ||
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
        bytes memory arg = abi.encode(CoreMarkets.perpIndex(asset));
        (bool ok, bytes memory data) = address(0x806).staticcall{gas: 60_000}(arg);
        if (!ok || data.length != 32) revert WrongRequest();
        uint64 mark = abi.decode(data, (uint64)) * scale;
        bool profit = o.takeProfit != 0 && (isLong ? mark >= o.takeProfit : mark <= o.takeProfit);
        if (mark == 0 || (!profit && (o.stopLoss == 0 || (isLong ? mark > o.stopLoss : mark < o.stopLoss)))) revert WrongRequest();
        uint64 limit = profit ? o.takeProfit : o.stopLimit;
        (ok, data) = address(0x80e).staticcall{gas: 60_000}(abi.encode(asset));
        if (!ok || data.length != 64) revert WrongRequest();
        (uint64 bid, uint64 ask) = abi.decode(data, (uint64, uint64));
        if (bid == 0 || ask <= bid || (isLong ? bid * scale < limit : ask * scale > limit)) revert WrongRequest();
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
        HedgePosition.Position memory p = CoreMarkets.position(address(this), asset);
        uint64 current = positionSize(p);
        // Preserve evidence before the first reduce-only fill can erase it.
        if (current == openingSize && p.entryE6 != 0 && fullEntryBeforeClose == 0) {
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
        if (size == 0 || size % lot != 0) revert InvalidAmount();
        _validateLimit(limit);
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(asset, isLong != close, limit, size, close, uint8(3), clientId)));
    }

    function _validateLimit(uint64 limit) private view {
        uint256 tick = scale;
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        if (limit == 0 || limit % tick != 0) revert InvalidAmount();
    }
}
