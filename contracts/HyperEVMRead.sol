// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead, ReadFields} from "./IEaveRead.sol";

/// Hyperliquid L1Read precompiles take ABI-encoded arguments without a selector.
/// https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore
contract HyperEVMRead is IEaveRead {
    struct PerpInfo {
        string name;
        uint32 marginTableId;
        uint8 szDecimals;
        uint8 maxLeverage;
        bool onlyIsolated;
    }
    struct TokenInfo {
        string name;
        uint64[] spots;
        uint64 feeShare;
        address deployer;
        address evmContract;
        uint8 szDecimals;
        uint8 weiDecimals;
        int8 extraWeiDecimals;
    }
    error UnsupportedChain();
    error InvalidFields();
    error InvalidRead(address endpoint);

    function _read(address endpoint, bytes memory args, uint256 size) private view returns (bytes memory result) {
        // Invalid inputs can burn all forwarded gas. TokenInfo contains a variable-length list of pairs.
        bool ok;
        (ok, result) = endpoint.staticcall{gas: 300_000}(args);
        if (!ok || result.length == 0 || (size != 0 && result.length != size)) revert InvalidRead(endpoint);
    }

    function _price(uint64 raw, uint8 digits, address endpoint) private pure returns (uint64) {
        // HyperCore perp prices are in units of 10^-(6 - szDecimals).
        uint256 scaled = uint256(raw) * 10 ** uint256(2 + digits);
        if (scaled == 0 || scaled > type(uint64).max) revert InvalidRead(endpoint);
        return uint64(scaled);
    }

    function _spot(address source, uint32 token, string memory name, uint8 decimals) private view returns (uint64) {
        TokenInfo memory info = abi.decode(_read(address(0x80c), abi.encode(token), 0), (TokenInfo));
        if (keccak256(bytes(info.name)) != keccak256(bytes(name)) || info.weiDecimals != decimals)
            revert InvalidRead(address(0x80c));
        (uint64 total, uint64 hold,) = abi.decode(
            _read(address(0x801), abi.encode(source, uint64(token)), 96), (uint64, uint64, uint64)
        );
        if (hold > total) revert InvalidRead(address(0x801));
        return (total - hold) / uint64(10 ** uint256(decimals - 8));
    }

    function read(address source) external view returns (MarketSnapshot memory) {
        return _snapshot(source, [ReadFields.ALL, ReadFields.ALL, ReadFields.ALL, ReadFields.ALL]);
    }

    function readFor(address source, uint8[4] calldata fields) external view returns (MarketSnapshot memory) {
        return _snapshot(source, fields);
    }

    function _snapshot(address source, uint8[4] memory fields) private view returns (MarketSnapshot memory f) {
        if (block.chainid != 999 && block.chainid != 998) revert UnsupportedChain();
        bool main = block.chainid == 999;
        uint32[4] memory perps = main ? [uint32(0), 1, 159, 5] : [uint32(3), 4, 135, 0];
        // There is no verified UBTC equivalent on testnet. Zero here is a sentinel, never query USDC.
        uint32[4] memory tokens = main ? [uint32(197), 221, 150, 254] : [uint32(0), 1242, 1105, 1279];
        string[4] memory names = [string("BTC"), "ETH", "HYPE", "SOL"];
        string[4] memory spotNames = [string("UBTC"), "UETH", "HYPE", "USOL"];
        uint8[4] memory sizes = [uint8(5), 4, 2, 2];
        uint8[4] memory units = [uint8(10), 9, 8, 8];
        f.sequence = abi.decode(_read(address(0x809), "", 32), (uint64));
        if (f.sequence == 0) revert InvalidRead(address(0x809));
        // This timestamps the EVM observation, not the last change to the order book.
        f.observed = uint64(block.timestamp);
        for (uint256 i; i < 4; ++i) {
            uint8 mask = fields[i];
            if (mask == 0) continue;
            if ((mask & ~ReadFields.ALL) != 0) revert InvalidFields();
            Book memory b;
            b.sizeDecimals = sizes[i];
            bool needsBbo = (mask & (ReadFields.BID | ReadFields.SPREAD)) != 0;
            if ((mask & ReadFields.MARK) != 0 || needsBbo) {
                bytes memory arg = abi.encode(perps[i]);
                PerpInfo memory info = abi.decode(_read(address(0x80a), arg, 256), (PerpInfo));
                if (keccak256(bytes(info.name)) != keccak256(bytes(names[i])) || info.szDecimals != sizes[i]
                    || info.maxLeverage == 0) revert InvalidRead(address(0x80a));
                b.maxLeverage = info.maxLeverage;
                if ((mask & ReadFields.MARK) != 0)
                    b.mark = _price(abi.decode(_read(address(0x806), arg, 32), (uint64)), sizes[i], address(0x806));
                if (needsBbo) {
                    (uint64 bid, uint64 ask) = abi.decode(_read(address(0x80e), arg, 64), (uint64, uint64));
                    if (ask <= bid) revert InvalidRead(address(0x80e));
                    b.bid = _price(bid, sizes[i], address(0x80e));
                    if ((mask & ReadFields.SPREAD) != 0) b.ask = _price(ask, sizes[i], address(0x80e));
                }
            }
            if ((mask & ReadFields.SPOT) != 0 && tokens[i] != 0) {
                b.availableSpot = _spot(source, tokens[i], spotNames[i], units[i]);
                b.spotAvailable = true;
            }
            // No funding-rate read in the current L1Read ABI. Leave fundingAvailable false.
            f.markets[i] = b;
        }
        if (abi.decode(_read(address(0x809), "", 32), (uint64)) != f.sequence)
            revert InvalidRead(address(0x809));
    }
}
