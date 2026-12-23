// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {MarketMarginWallet} from "./MarketMarginWallet.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {HedgePosition, feeAsset} from "../v1/EavefiCoreHedgeV1.sol";
import {TriggerRoyalties} from "../TriggerRoyalties.sol";
import {Action, Outcome, Side, IEaveRead, IRegistry} from "./StrategyTypes.sol";

/// Reuses V1's immutable owner-only withdrawal and reduce-only exit wallet.
/// No entry point takes an arbitrary destination, wallet or calldata from a keeper.
contract UnifiedMargin is TriggerRoyalties {
    struct Receipt {
        MarketMarginWallet wallet;
        address strategy;
        address recipient;
        uint64 height;
        uint64 submitted;
        uint64 size;
        uint64 limit;
        uint64 cap;
        uint64 actual;
        uint64 usd;
        bool attested;
        bool settled;
    }
    mapping(bytes32 => Receipt) public receipts;
    mapping(bytes32 => MarketMarginWallet) public wallets;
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
        wallets[key] = MarketMarginWallet(registry.spot().market().createMarginAccount(user, asset));
        return address(wallets[key]);
    }

    function royaltyPayer(bytes32 intent) public view override returns (address) {
        return receipts[intent].wallet.owner();
    }

    function treasury() public view override returns (address) {
        return registry.treasury();
    }

    function _protocolRecipient(bytes32 intent) internal view override returns (address) {
        return receipts[intent].recipient;
    }

    function _quote(
        Action calldata a,
        IEaveRead.Book calldata m,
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

    function _available(MarketMarginWallet wallet, uint64 height, uint8 leverage, bool cross) private view returns (uint64) {
        (uint64 h, bool active, bool funded, , ) = wallet.balances();
        (uint64 withdrawal, , , ) = wallet.pending();
        HedgePosition.Position memory p = CoreMarkets.position(address(wallet), wallet.asset());
        if (
            h != height ||
            !active ||
            !funded ||
            withdrawal != 0 ||
            p.isolated == cross ||
            p.lots != 0 ||
            p.entryE6 != 0 ||
            p.leverage != leverage ||
            wallet.openedIntent() != 0
        ) revert Blocked();
        return wallet.venueBalance();
    }

    function place(
        bytes32 key,
        bytes32 intent,
        Action calldata a,
        IEaveRead.Book calldata m,
        address provider,
        uint64 height,
        uint64 prior
    ) external nonReentrant {
        Receipt storage r = receipts[intent];
        if (controller[key] != msg.sender || r.strategy != address(0) || uint128(uint256(intent)) == 0)
            revert Blocked();
        r.wallet = wallets[key];
        r.strategy = msg.sender;
        r.height = height;
        r.submitted = uint64(block.timestamp);
        r.recipient = treasury();
        uint64 margin = _available(r.wallet, height, a.leverage, a.cross);
        (r.size, r.limit, r.cap) = _quote(a, m, margin, prior);
        intentTrigger[intent] = provider;
        emit TriggerBound(intent, provider);
        // The owner signs maxUsd. Reserve only the fee on the effective cap,
        // which may be lower after applying the budget and available margin.
        (uint256 protocol, uint256 reward) = royaltyAmounts(a.maxUsd);
        _reserveRoyalty(intent, r.cap, protocol + reward);
        if (_available(r.wallet, height, a.leverage, a.cross) != margin) revert Blocked();
        if (a.side == Side.Long) r.wallet.openLong(intent, r.size, r.limit);
        else r.wallet.openShort(intent, r.size, r.limit);
        emit Placed(intent, address(r.wallet), a.side == Side.Long, r.size, r.limit, r.cap);
    }

    // A flat or smaller position cannot prove a miss or distinguish a liquidation.
    // Preserve the V1 three-party fallback, which can never unlock a later order.
    function attestIncomplete(bytes32 intent, uint64 size, uint64 usd) external nonReentrant {
        Receipt storage r = receipts[intent];
        if (
            r.settled ||
            r.attested ||
            size >= r.size ||
            size % r.wallet.lot() != 0 ||
            (size == 0) != (usd == 0) ||
            block.timestamp < r.submitted + 20 minutes ||
            r.wallet.fullEntryBeforeClose() != 0
        ) revert Blocked();
        HedgePosition.Position memory p = CoreMarkets.position(address(r.wallet), r.wallet.asset());
        uint64 remaining = p.lots == 0 ? 0 : r.wallet.positionSize(p);
        if (remaining > size || (remaining == size && uint256(p.entryE6) * 100 != usd)) revert Blocked();
        uint256 limit = (uint256(size) * r.limit) / 1e8;
        if (r.wallet.isLong() ? usd > limit : usd < limit) revert Blocked();
        uint8 mask;
        if (msg.sender == r.wallet.owner()) mask |= 1;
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
        if (msg.sender != r.strategy || r.settled || r.wallet.openedIntent() != intent) revert Blocked();
        if (!r.attested) {
            uint64 entry;
            if (r.wallet.observedAt() > r.height) entry = r.wallet.fullEntryBeforeClose();
            else {
                (uint64 h, , , , ) = r.wallet.balances();
                HedgePosition.Position memory p = CoreMarkets.position(address(r.wallet), r.wallet.asset());
                if (h <= r.height || r.wallet.positionSize(p) != r.size)
                    revert Blocked();
                entry = p.entryE6;
            }
            if (entry == 0) revert Blocked();
            r.actual = r.size;
            r.usd = entry * 100;
        }
        uint256 limit = (uint256(r.actual) * r.limit) / 1e8;
        if (r.wallet.isLong() ? r.usd > limit : r.usd < limit) revert Blocked();
        r.settled = true;
        _settleRoyalty(intent, r.usd, r.cap);
        outcome = r.actual == r.size && r.usd <= r.cap ? Outcome.Full : Outcome.Halt;
        emit Settled(intent, r.actual, r.usd, outcome);
        return (outcome, r.actual);
    }
}
