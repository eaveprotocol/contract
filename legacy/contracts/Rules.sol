// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

// Testnet HYPE perp only. Prices, sizes, USD amounts and funding percentage points all use 1e8.
library Rules {
    uint256 constant ONE = 1e8;
    uint256 constant LOT = 1e6; // 2 size decimals. A market precision change must block reads.
    struct Plan {
        uint64 trigger;
        bool useFunding;
        int64 minFunding;
        uint8 ratio;
        uint64 maxSize;
        uint64 maxUsd;
        uint64 floor;
        uint16 slippageBps;
    }
    struct Book {
        uint64 mark;
        int64 funding;
        uint64 bid;
        uint64 spot;
        uint64 margin;
    }
    function valid(Plan memory p) internal pure returns (bool) {
        return p.trigger > 0 && p.floor > 0 && p.floor <= p.trigger
            && (p.ratio == 25 || p.ratio == 50 || p.ratio == 100)
            && p.maxSize >= LOT && p.maxSize % LOT == 0 && p.maxUsd > 0
            && p.slippageBps <= 100 && (p.useFunding || p.minFunding == 0);
    }
    // Status 0 = eligible, 1 price, 2 funding, 3 amount, 4 limit, 5 cap, 6 margin, 7 invalid.
    function quote(Plan memory p, Book memory b) internal pure returns (uint256, uint256, uint256) {
        if (!valid(p) || b.bid == 0 || b.mark == 0) return (7,0,0);
        if (b.mark > p.trigger) return (1,0,0);
        if (p.useFunding && b.funding < p.minFunding) return (2,0,0);
        uint256 size = uint256(b.spot) * p.ratio / 100;
        if (size > p.maxSize) size = p.maxSize;
        size = size / LOT * LOT;
        if (size == 0) return (3,0,0);
        uint256 price = (uint256(b.bid) * (10000-p.slippageBps) + 9999) / 10000;
        if (price < p.floor) price = p.floor;
        uint256 tick = 10000;
        while (tick < ONE && price >= tick * 100000) tick *= 10;
        price = (price+tick-1) / tick * tick;
        if (price > b.bid) return (4,0,0);
        uint256 exposure = size * (b.mark > b.bid ? b.mark : b.bid);
        if (exposure > uint256(p.maxUsd) * ONE) return (5,0,0);
        if (exposure > uint256(b.margin) * ONE) return (6,0,0);
        return (0,size,price);
    }
}

// Executed via creation eth_call with no 'to'. Inputs come from the caller, not EL1Read.
// No deployment, wallet, account permission, state changes or signed transaction.
contract Preview {
    constructor(Rules.Plan memory p, Rules.Book memory b) {
        require(block.chainid == 99801 || block.chainid == 31337);
        (uint256 code, uint256 size, uint256 price) = Rules.quote(p,b);
        bytes memory out = abi.encode(block.chainid, block.timestamp, code, size, price);
        assembly ("memory-safe") { return(add(out,32), mload(out)) }
    }
}
