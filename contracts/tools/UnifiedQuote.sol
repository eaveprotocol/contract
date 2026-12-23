// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead, ReadFields} from "../IEaveRead.sol";

interface ISpotBook {
    function book() external view returns (uint64 bid, uint64 ask);
}

/// Constructor-only eth_call. The kit never deploys this helper or sends its
/// bytecode to a signer. Public quotes only, with one HyperCore height.
contract UnifiedQuote {
    error InvalidQuote();

    constructor(IEaveRead reader, ISpotBook spot, uint8[4] memory masks, bool includeSpot) {
        if (block.chainid != 998 && block.chainid != 999) revert InvalidQuote();
        uint8 allowed = ReadFields.MARK | ReadFields.BID | ReadFields.SPREAD;
        for (uint256 i; i < 4; ++i) {
            if (masks[i] & ~allowed != 0) revert InvalidQuote();
        }
        IEaveRead.MarketSnapshot memory frame = reader.readFor(address(0), masks);
        uint64 bid;
        uint64 ask;
        if (includeSpot) (bid, ask) = spot.book();
        (bool ok, bytes memory raw) = address(0x809).staticcall{gas: 60000}("");
        if (!ok || raw.length != 32 || frame.sequence == 0 ||
            abi.decode(raw, (uint64)) != frame.sequence || frame.observed != block.timestamp) revert InvalidQuote();
        bytes memory result = abi.encode(frame, bid, ask);
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }
}
