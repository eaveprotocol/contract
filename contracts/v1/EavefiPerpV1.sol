// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiCoreHedgeV1, HYPE_SLOT} from "./EavefiCoreHedgeV1.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";
import {IEavefiBoundary} from "../IEavefiBoundary.sol";

/// Fixed-size HYPE perpetual orders, one empty isolated wallet per THEN.
/// Preserve the provider's v3 calldata layout. The order slots (ratio, maxSize, floor)
/// encode (isBuy, size, limitPrice) here. The EIP-712 types below deliberately differ:
/// a percentage strategy can never authorize a directional trade or vice versa.
contract EavefiPerpV1 is EavefiCoreHedgeV1 {
    mapping(bytes32 intent => bool) public isBuy;

    constructor(uint256 chain,address reader_,address admin,address recipient) EavefiCoreHedgeV1(chain,reader_,admin,recipient) {}

    function _typeHashes() internal pure override returns (bytes32, bytes32, bytes32) {
        return (
            keccak256("Action(uint8 asset,bool isBuy,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)"),
            keccak256("Stage(Condition[] conditions,Action[] actions)Action(uint8 asset,bool isBuy,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)"),
            keccak256("Strategy(address owner,address source,uint64 expiry,uint256 nonce,address initialTrigger,Stage[] stages)Action(uint8 asset,bool isBuy,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd)Condition(uint8 join,uint8 asset,uint8 field,bool above,int64 value)Stage(Condition[] conditions,Action[] actions)")
        );
    }

    function _checkSizing(Action calldata a, uint256[4] memory) internal pure override {
        if (a.asset != HYPE_SLOT || a.ratio > 1 || a.maxUsd > 1_000e8) revert Blocked();
    }

    function _tradeFields() internal pure override returns (uint8) {
        return ReadFields.MARK | ReadFields.SPREAD;
    }

    // A buy cannot pay above either signed limit. Round down to a legal price.
    function buyLimit(Action calldata a, uint64 ask) private pure returns (uint256 limit) {
        limit = uint256(ask) * (10_000 + a.slippageBps) / 10_000;
        if (limit > a.floor) limit = a.floor;
        uint256 tick = 10_000;
        while (tick < 1e8 && limit >= tick * 100_000) tick *= 10;
        return limit / tick * tick;
    }

    function quote(Action calldata a, IEaveRead.Book memory m, IEavefiBoundary.Snapshot memory f, uint64)
        internal pure override returns (uint64 size, uint64 price, uint64 cap)
    {
        bool buy = a.ratio == 1;
        uint256 limit = buy ? buyLimit(a, m.ask) : sellLimit(a, m.bid);
        if ((buy ? limit < m.ask : limit > m.bid) || a.leverage > m.maxLeverage) revert Blocked();
        size = a.maxSize;
        price = uint64(limit);
        cap = orderCap(a);
        uint256 marginCap = uint256(f.margin) * a.leverage;
        if (marginCap < cap) cap = uint64(marginCap);
        uint256 refPrice = buy ? limit : m.bid;
        if (m.mark > refPrice) refPrice = m.mark;
        if (cap > f.maxNotionalAtLeverage || uint256(size) * refPrice > uint256(cap) * 1e8 ||
            uint256(size) * (buy ? m.ask : limit) < uint256(MIN_ORDER_USD) * 1e8) revert Blocked();
    }

    function _buySide(bytes32 intent, Action calldata a) internal override returns (bool) {
        if (a.ratio == 0) return false;
        isBuy[intent] = true;
        return true;
    }

    function _validFill(bytes32 intent, Receipt storage r, uint64 actual, uint64 usd)
        internal view override returns (bool)
    {
        if (!isBuy[intent]) return super._validFill(intent, r, actual, usd);
        return uint256(usd) * 1e8 <= uint256(actual) * r.price;
    }
}
