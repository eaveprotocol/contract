// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReadFields, IEaveRead} from "../IEaveRead.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {Action, Predicate, Stage, Side, IRegistry} from "./StrategyTypes.sol";

library Conditions {
    error InvalidCondition();
    error NotMatched(uint256 index);
    error InvalidSnapshot();

    function validate(Predicate memory c, uint256 index) internal pure {
        bool spread = c.field == 3 || c.field == 5;
        if (
            c.join != (index == 0 ? 0 : 1) ||
            c.asset > 3 ||
            c.field == 2 ||
            c.field > 5 ||
            (c.field >= 4 && c.asset != 2) ||
            c.value <= 0 ||
            (spread ? index == 0 || c.above || c.value > 200e8 : c.value > 1e16)
        ) revert InvalidCondition();
    }

    // One snapshot for IF and every AND, independent of which executor runs next.
    function check(
        IRegistry registry,
        address owner,
        Predicate[] memory conditions,
        Side side
    ) internal view returns (IEaveRead.MarketSnapshot memory snapshot) {
        uint8[4] memory fields;
        bool spot;
        for (uint256 i; i < conditions.length; ++i) {
            Predicate memory c = conditions[i];
            if (c.field >= 4) spot = true;
            else fields[c.asset] |= c.field == 3 ? ReadFields.SPREAD : uint8(1 << c.field);
        }
        if (side >= Side.Long) fields[2] |= ReadFields.MARK | ReadFields.SPREAD;
        if (side == Side.Hedge) fields[2] |= ReadFields.SPOT;
        snapshot = registry.reader().readFor(owner, fields);
        if (
            snapshot.sequence == 0 || snapshot.observed > block.timestamp || block.timestamp - snapshot.observed > 5
        ) revert InvalidSnapshot();
        uint64 spotBid;
        uint64 spotAsk;
        if (spot) (spotBid, spotAsk) = registry.spot().book();
        if (SpotCore.height() != snapshot.sequence) revert InvalidSnapshot();
        for (uint256 i; i < conditions.length; ++i) {
            Predicate memory c = conditions[i];
            IEaveRead.Book memory m = snapshot.markets[c.asset];
            uint256 bid = c.field >= 4 ? spotBid : m.bid;
            uint256 ask = c.field >= 4 ? spotAsk : m.ask;
            uint256 threshold = uint64(c.value);
            if (c.field == 3 || c.field == 5) {
                if (bid == 0 || ask <= bid || (ask - bid) * 200e8 > (ask + bid) * threshold) revert NotMatched(i);
            } else {
                uint256 price = c.field == 0 ? m.mark : bid;
                if (price == 0 || (c.above ? price < threshold : price > threshold)) revert NotMatched(i);
            }
        }
    }
}
