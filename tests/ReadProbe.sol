// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead} from "../contracts/IEaveRead.sol";
import {HyperEVMRead} from "../contracts/HyperEVMRead.sol";

// Only used as eth_call creation data. Return the samples and their EVM observation context.
contract ReadProbe {
    constructor(address source) {
        // Separate RPC calls may read different HyperCore states even with the same EVM block tag.
        HyperEVMRead reader = new HyperEVMRead();
        IEaveRead.MarketSnapshot memory full = reader.read(source);
        // Compare each venue limit at the same observation without hardcoding mutable caps.
        uint32[4] memory perps = block.chainid == 999 ? [uint32(0), 1, 159, 5] : [uint32(3), 4, 135, 0];
        for (uint256 i; i < 4; ++i) {
            (bool ok, bytes memory raw) = address(0x80a).staticcall(abi.encode(perps[i]));
            require(ok);
            HyperEVMRead.PerpInfo memory info = abi.decode(raw, (HyperEVMRead.PerpInfo));
            require(full.markets[i].maxLeverage == info.maxLeverage);
        }
        // Exercise the ABI using literal masks independently of the reader constants.
        require(keccak256(abi.encode(full)) == keccak256(abi.encode(reader.readFor(source, [uint8(31), 31, 31, 31]))));
        IEaveRead.MarketSnapshot memory scoped = reader.readFor(source, [uint8(9), 2, 4, 16]);
        IEaveRead.MarketSnapshot memory spot = reader.readFor(source, [uint8(0), 0, 0, 8]);
        bytes memory data = abi.encode(full, scoped, spot, block.number, block.timestamp);
        assembly ("memory-safe") {
            return(add(data, 32), mload(data))
        }
    }
}
