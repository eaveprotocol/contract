// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "./Rules.sol";

// Read-only creation call. Does not change the signed Hedge strategy ABI.
contract BlockPreview {
    constructor(Rules.Plan memory p, Rules.Book memory b, int256[33] memory extra) {
        require(block.chainid == 99801 || block.chainid == 31337);
        require(Rules.valid(p) && !p.useFunding && b.mark > 0 && b.bid > 0);
        bool group = b.mark <= p.trigger;
        bool passed;
        for (uint i; i < extra.length; i += 3) {
            int256 join = extra[i];
            if (join == 0) break;
            require(join == 1 || join == 2);
            if (join == 2) {
                passed = passed || group;
                group = true;
            }
            int256 op = extra[i+1];
            require(op >= 0 && op <= 5);
            int256 value = op < 2 ? int256(uint256(b.mark)) :
                op < 4 ? int256(uint256(b.bid)) : int256(b.funding);
            group = group && (op % 2 == 0 ? value <= extra[i+2] : value >= extra[i+2]);
        }
        uint code = 8;
        uint size;
        uint price;
        if (passed || group) {
            // The expression replaces just the trigger. Keep every order constraint.
            p.trigger = type(uint64).max;
            (code,size,price) = Rules.quote(p,b);
        }
        bytes memory out = abi.encode(block.chainid, block.timestamp, code, size, price);
        assembly ("memory-safe") { return(add(out,32), mload(out)) }
    }
}
