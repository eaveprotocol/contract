// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

// Bits 0..2 match the condition field IDs in EaveSequence.
library ReadFields {
    uint8 internal constant MARK = 1;
    uint8 internal constant BID = 2;
    uint8 internal constant FUNDING = 4;
    uint8 internal constant SPOT = 8;
    uint8 internal constant SPREAD = 16; // Requires bid and ask from the same BBO.
    uint8 internal constant ALL = MARK | BID | FUNDING | SPOT | SPREAD;
}

/// Swapping chains requires a new deployment and new signatures, never an admin override.
interface IEaveRead {
    // Prices and quantities use 1e8 units. Funding, when available, is in percentage points.
    struct Book {
        uint64 mark;
        uint64 bid;
        int64 funding;
        uint64 availableSpot;
        uint8 sizeDecimals;
        bool fundingAvailable;
        bool spotAvailable;
        uint8 maxLeverage; // Populated on mark, bid or spread reads.
        uint64 ask; // Only populated for SPREAD, together with bid.
    }
    struct MarketSnapshot {
        Book[4] markets; // BTC, ETH, HYPE, SOL (not HyperCore IDs)
        uint64 sequence;
        uint64 observed;
    }
    function read(address source) external view returns (MarketSnapshot memory);
    // One ReadFields mask per market slot. Unrequested values and flags are zero.
    // sizeDecimals is populated for every requested asset, including spot-only reads.
    function readFor(address source, uint8[4] calldata fields) external view returns (MarketSnapshot memory);
}
