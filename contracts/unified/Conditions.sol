// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead} from "../IEaveRead.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {Predicate} from "./StrategyTypes.sol";

library Conditions {
    error InvalidCondition();
    error NotMatched(uint256 index);

    function validate(Predicate memory c, uint256 index) internal pure {
        bool spread = c.field == 3 || c.field == 5;
        if (
            c.join != (index == 0 ? 0 : 1) ||
            CoreMarkets.spot(c.asset) != (c.field >= 4) ||
            c.field == 2 ||
            c.field > 5 ||
            c.value <= 0 ||
            (spread ? index == 0 || c.above || c.value > 200e8 : c.value > 1e16)
        ) revert InvalidCondition();
    }

    // One snapshot for IF and every AND, independent of which executor runs next.
    function check(
        Predicate[] memory conditions
    ) internal view {
        for (uint256 i; i < conditions.length; ++i) {
            Predicate memory c = conditions[i];
            IEaveRead.Book memory m = CoreMarkets.quote(c.asset, c.field == 0, c.field != 0);
            uint256 bid = m.bid;
            uint256 ask = m.ask;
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
