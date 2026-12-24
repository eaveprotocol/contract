// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {AccountFunds, IStrategyAccount} from "./AccountFunds.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {HedgePosition, feeAsset} from "../v1/EavefiCoreHedgeV1.sol";
import {TriggerRoyalties} from "../TriggerRoyalties.sol";
import {Action, Outcome, Side, IEaveRead, IRegistry} from "./StrategyTypes.sol";

/// Each intent binds one market on the submitting strategy account.
/// No entry point takes an arbitrary destination, wallet or calldata from a keeper.
contract AccountMargin is TriggerRoyalties {
    struct Receipt {
        address strategy;
        address recipient;
        uint64 height;
        uint64 submitted;
        uint64 size;
        uint64 limit;
        uint64 cap;
        uint64 actual;
        uint64 usd;
        uint32 asset;
        uint64 lot;
        uint64 closeCount;
        uint64 fullEntry;
        bool isLong;
        bool attested;
        bool settled;
    }
    mapping(bytes32 => Receipt) public receipts;
    mapping(address => mapping(uint32 => bytes32)) public latest;
    mapping(address => mapping(uint32 => bool)) private registered;
    event AccountCloseSubmitted(address indexed account, bytes32 indexed intent, uint64 number, uint64 size, uint64 limit);
    mapping(bytes32 => address) public controller;
    mapping(bytes32 => uint8) public votes;
    IRegistry public immutable registry;
    error Blocked();
    event Placed(bytes32 indexed intent, address indexed wallet, bool buy, uint64 size, uint64 price, uint64 cap);
    event Attested(bytes32 indexed intent, address indexed party, uint64 size, uint64 usd);
    event Settled(bytes32 indexed intent, uint64 size, uint64 usd, Outcome outcome);

    constructor(IRegistry root) TriggerRoyalties(root.treasury(), IERC20Metadata(feeAsset()), address(root)) {
        if (feeToken.decimals() != 6) revert Blocked();
        registry = root;
    }

    function provision(bytes32 key, uint32 asset) external nonReentrant returns (address) {
        address user = registry.ownerOf(msg.sender);
        if (user == address(0) || controller[key] != address(0)) revert Blocked();
        controller[key] = msg.sender;
        // A single Core market nets positions. Do not promise separate legs
        // that could offset each other or silently change the previous leg's risk.
        if (registered[msg.sender][asset]) revert Blocked();
        registered[msg.sender][asset] = true;
        return msg.sender;
    }

    function royaltyPayer(bytes32 intent) public view override returns (address) {
        return registry.ownerOf(receipts[intent].strategy);
    }

    function treasury() public view override returns (address) {
        return registry.treasury();
    }

    function _protocolRecipient(bytes32 intent) internal view override returns (address) {
        return receipts[intent].recipient;
    }

    function _quote(
        Action calldata a,
        IEaveRead.Book memory m,
        uint64 margin,
        uint64 prior
    ) private pure returns (uint64 size, uint64 price, uint64 cap) {
        if (
            m.mark == 0 ||
            m.bid == 0 ||
            m.ask <= m.bid ||
            m.sizeDecimals > 6 ||
            a.leverage == 0 ||
            a.leverage > m.maxLeverage ||
            a.maxUsd < 10e8
        ) revert Blocked();
        bool buy = a.side == Side.Long;
        uint256 px = buy
            ? (uint256(m.ask) * (10000 + a.slippageBps)) / 10000
            : (uint256(m.bid) * (10000 - a.slippageBps) + 9999) / 10000;
        if (buy ? px > a.limit : px < a.limit) px = a.limit;
        uint256 tick = 10 ** (2 + uint256(m.sizeDecimals));
        while (tick < 1e8 && px >= tick * 100000) tick *= 10;
        px = buy ? (px / tick) * tick : ((px + tick - 1) / tick) * tick;
        if (px > type(uint64).max || (buy ? px < m.ask : px > m.bid)) revert Blocked();
        price = uint64(px);
        cap = a.maxUsd;
        if (a.budget != 0) {
            uint256 affordable = ((uint256(a.budget) * 1e6) / (1e6 + 500 * uint256(a.leverage))) * a.leverage;
            if (affordable < cap) cap = uint64(affordable);
        }

        uint64 ref = buy ? price : m.bid;
        if (m.mark > ref) ref = m.mark;
        size = a.size;
        if (a.side == Side.Hedge) {
            if (!m.spotAvailable) revert Blocked();
            uint256 target = (uint256(m.availableSpot) * a.ratio) / 100;
            if (target > size) target = size;
            if (a.budget != 0 && target * ref > uint256(cap) * 1e8) target = (uint256(cap) * 1e8) / ref;
            uint256 lot = 10 ** (8 - uint256(m.sizeDecimals));
            size = uint64((target / lot) * lot);
            if (uint256(prior) + size > m.availableSpot) revert Blocked();
        }
        // Insufficient margin must reject the signed size, never silently reduce it.
        uint256 collateral = uint256(margin) * 100 * a.leverage;
        if (collateral < cap) cap = uint64(collateral);
        if (uint256(size) * ref > uint256(cap) * 1e8 || uint256(size) * (buy ? m.ask : price) < 10e16)
            revert Blocked();
    }

    function _funds() private view returns (AccountFunds) {
        return AccountFunds(address(registry.spot().market()));
    }

    function _available(Action calldata a, uint64 height) private view returns (uint64) {
        HedgePosition.Position memory p = CoreMarkets.position(msg.sender, a.asset);
        if (SpotCore.height() != height || !SpotCore.active(msg.sender) || _funds().busy(msg.sender) ||
            p.isolated == a.cross || p.lots != 0 || p.entryE6 != 0 || p.leverage != a.leverage) revert Blocked();
        return _funds().venueBalance(msg.sender, CoreMarkets.perpIndex(a.asset) / 10_000);
    }

    function _positionSize(Receipt storage r, HedgePosition.Position memory p) private view returns (uint64) {
        int256 lots = r.isLong ? int256(p.lots) : -int256(p.lots);
        if (lots <= 0 || uint256(lots) * r.lot > type(uint64).max) revert Blocked();
        return uint64(uint256(lots) * r.lot);
    }

    // The 998 reader exposes the verified equivalences in these slots.
    // Use the strategy's inventory, never the signing EOA's personal balance.
    function _hedge(uint32 asset, IEaveRead.Book memory m, uint64 height) private view {
        uint8 slot;
        if (asset == 4) slot = 1;
        else if (asset == 135) slot = 2;
        else if (asset == 0) slot = 3;
        else revert Blocked();
        uint8[4] memory fields;
        fields[slot] = 8;
        IEaveRead.MarketSnapshot memory snap = registry.reader().readFor(msg.sender, fields);
        if (snap.sequence != height) revert Blocked();
        m.spotAvailable = snap.markets[slot].spotAvailable;
        m.availableSpot = snap.markets[slot].availableSpot;
        // Token IDs follow the pinned 998 reader. Do not hedge inventory
        // already owed to a trigger provider or the protocol.
        uint64 free = _funds().available(msg.sender, slot == 1 ? 1242 : slot == 2 ? 1105 : 1279);
        if (free < m.availableSpot) m.availableSpot = free;
    }

function place(
        bytes32 key,
        bytes32 intent,
        Action calldata a,
        IEaveRead.Book memory m,
        address provider,
        uint64 height,
        uint64 prior
    ) external nonReentrant {
        Receipt storage r = receipts[intent];
        if (controller[key] != msg.sender || r.strategy != address(0) || uint128(uint256(intent)) == 0)
            revert Blocked();
        r.asset = a.asset;
        r.isLong = a.side == Side.Long;
        r.lot = uint64(10 ** (8 - uint256(m.sizeDecimals)));
        latest[msg.sender][a.asset] = intent;
        if (a.side == Side.Hedge) _hedge(a.asset, m, height);
        r.strategy = msg.sender;
        r.height = height;
        r.submitted = uint64(block.timestamp);
        r.recipient = treasury();
        uint64 margin = _available(a, height);
        (r.size, r.limit, r.cap) = _quote(a, m, margin, prior);
        intentTrigger[intent] = provider;
        emit TriggerBound(intent, provider);
        // The owner signs maxUsd. Reserve only the fee on the effective cap,
        // which may be lower after applying the budget and available margin.
        (uint256 protocol, uint256 reward) = royaltyAmounts(a.maxUsd);
        _reserveRoyalty(intent, r.cap, protocol + reward);
        if (_available(a, height) != margin) revert Blocked();
        IStrategyAccount(msg.sender).submit(a.asset, r.isLong, r.limit, r.size, false, true, uint128(uint256(intent)));
        emit Placed(intent, msg.sender, a.side == Side.Long, r.size, r.limit, r.cap);
    }

    // A flat or smaller position cannot prove a miss or distinguish a liquidation.
    // Preserve the V1 three-party fallback, which can never unlock a later order.
    function attestIncomplete(bytes32 intent, uint64 size, uint64 usd) external nonReentrant {
        Receipt storage r = receipts[intent];
        if (
            r.strategy == address(0) ||
            r.settled ||
            r.attested ||
            size >= r.size ||
            size % r.lot != 0 ||
            (size == 0) != (usd == 0) ||
            block.timestamp < r.submitted + 20 minutes ||
            r.fullEntry != 0
        ) revert Blocked();
        HedgePosition.Position memory p = CoreMarkets.position(r.strategy, r.asset);
        uint64 remaining = p.lots == 0 ? 0 : _positionSize(r, p);
        if (remaining > size || (remaining == size && uint256(p.entryE6) * 100 != usd)) revert Blocked();
        uint256 limit = (uint256(size) * r.limit) / 1e8;
        if (r.isLong ? usd > limit : usd < limit) revert Blocked();
        uint8 mask;
        if (msg.sender == registry.ownerOf(r.strategy)) mask |= 1;
        if (msg.sender == intentTrigger[intent]) mask |= 2;
        if (msg.sender == r.recipient) mask |= 4;
        bytes32 key = keccak256(abi.encode(intent, size, usd));
        if (mask == 0 || votes[key] & mask != 0) revert Blocked();
        votes[key] |= mask;
        emit Attested(intent, msg.sender, size, usd);
        if (votes[key] == 7) {
            r.attested = true;
            r.actual = size;
            r.usd = usd;
        }
    }

    function sync(bytes32 intent) external nonReentrant returns (Outcome outcome, uint64 actual) {
        Receipt storage r = receipts[intent];
        if (msg.sender != r.strategy || r.settled || latest[msg.sender][r.asset] != intent) revert Blocked();
        if (!r.attested) {
            uint64 entry;
            if (r.fullEntry != 0) entry = r.fullEntry;
            else {
                uint64 h = SpotCore.height();
                HedgePosition.Position memory p = CoreMarkets.position(r.strategy, r.asset);
                if (h <= r.height || _positionSize(r, p) != r.size)
                    revert Blocked();
                entry = p.entryE6;
            }
            if (entry == 0) revert Blocked();
            r.actual = r.size;
            r.usd = entry * 100;
        }
        uint256 limit = (uint256(r.actual) * r.limit) / 1e8;
        if (r.isLong ? r.usd > limit : r.usd < limit) revert Blocked();
        r.settled = true;
        _settleRoyalty(intent, r.usd, r.cap);
        outcome = r.actual == r.size && r.usd <= r.cap ? Outcome.Full : Outcome.Halt;
        emit Settled(intent, r.actual, r.usd, outcome);
        return (outcome, r.actual);
    }

    /// Closing a live position remains possible after the strategy ends. A
    /// later Core snapshot of a full entry is saved before any reduce-only IOC.
    function close(bytes32 intent, uint64 maxSize, uint64 limit, uint64 expected, uint64 deadline)
        external nonReentrant
    {
        Receipt storage r = receipts[intent];
        if (registry.ownerOf(r.strategy) != msg.sender || latest[r.strategy][r.asset] != intent ||
            r.closeCount != expected || block.timestamp >= deadline || SpotCore.height() <= r.height ||
            _funds().busy(r.strategy)) revert Blocked();
        HedgePosition.Position memory p = CoreMarkets.position(r.strategy, r.asset);
        uint64 current = _positionSize(r, p);
        if (current == r.size && p.entryE6 != 0 && r.fullEntry == 0) r.fullEntry = p.entryE6;
        uint64 size = current < maxSize ? current : maxSize;
        uint256 tick = 1e10 / r.lot;
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        if (size == 0 || size % r.lot != 0 || limit == 0 || limit % tick != 0) revert Blocked();
        ++r.closeCount;
        IStrategyAccount(r.strategy).submit(r.asset, !r.isLong, limit, size, true, true, 0);
        emit AccountCloseSubmitted(r.strategy, intent, r.closeCount, size, limit);
    }
}
