// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {HyperEVMRead, IEaveRead} from "../HyperEVMRead.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {HedgePosition} from "../v1/EavefiCoreHedgeV1.sol";

/// Market identifiers in a signed plan are always CoreWriter exchange IDs.
/// The perp-only reads (metadata, mark and position2) use a separate namespace.
library CoreMarkets {
    error InvalidMarket(uint32 asset);
    struct PairInfo { string name; uint64[2] tokens; }
    struct Pair {
        uint64 base;
        uint64 quote;
        uint64 lot;
        uint32 asset;
        uint8 weiDecimals;
        uint8 szDecimals;
    }

    function spot(uint32 asset) internal pure returns (bool) {
        return asset >= 10_000 && asset < 100_000;
    }

    function perpIndex(uint32 asset) internal pure returns (uint32) {
        if (asset < 10_000) return asset;
        if (asset < 110_000 || asset >= 100_000_000) revert InvalidMarket(asset);
        return asset - 100_000;
    }

    function perp(uint32 asset) internal view returns (HyperEVMRead.PerpInfo memory m) {
        m = abi.decode(SpotCore.read(address(0x80a), abi.encode(perpIndex(asset)), 0), (HyperEVMRead.PerpInfo));
        if (bytes(m.name).length == 0 || m.szDecimals > 6 || m.maxLeverage == 0) revert InvalidMarket(asset);
    }

    function position(address wallet, uint32 asset) internal view returns (HedgePosition.Position memory) {
        return abi.decode(SpotCore.read(address(0x813), abi.encode(wallet, perpIndex(asset)), 160),
            (HedgePosition.Position));
    }

    function token(uint64 id) internal view returns (HyperEVMRead.TokenInfo memory) {
        return abi.decode(SpotCore.read(address(0x80c), abi.encode(id), 0), (HyperEVMRead.TokenInfo));
    }

    function pair(uint32 asset) internal view returns (Pair memory p) {
        if (!spot(asset)) revert InvalidMarket(asset);
        PairInfo memory info = abi.decode(SpotCore.read(address(0x80b), abi.encode(asset - 10_000), 0), (PairInfo));
        p.base = info.tokens[0];
        p.quote = info.tokens[1];
        HyperEVMRead.TokenInfo memory base = token(p.base);
        if (p.base == p.quote || bytes(info.name).length == 0 || base.szDecimals > 8 ||
            base.weiDecimals < base.szDecimals || base.weiDecimals > 18 || token(p.quote).weiDecimals != 8)
            revert InvalidMarket(asset);
        p.asset = asset;
        p.szDecimals = base.szDecimals;
        p.weiDecimals = base.weiDecimals;
        p.lot = uint64(10 ** (8 - uint256(base.szDecimals)));
    }

    function quote(uint32 asset, bool mark, bool bbo) internal view returns (IEaveRead.Book memory b) {
        uint64 scale;
        if (spot(asset)) {
            if (mark) revert InvalidMarket(asset);
            b.sizeDecimals = pair(asset).szDecimals;
            scale = uint64(10 ** b.sizeDecimals);
        } else {
            HyperEVMRead.PerpInfo memory m = perp(asset);
            b.sizeDecimals = m.szDecimals;
            b.maxLeverage = m.maxLeverage;
            scale = uint64(10 ** (2 + m.szDecimals));
            if (mark) {
                b.mark = abi.decode(SpotCore.read(address(0x806), abi.encode(perpIndex(asset)), 32), (uint64)) * scale;
                if (b.mark == 0) revert InvalidMarket(asset);
            }
        }
        if (bbo) {
            (uint64 bid, uint64 ask) = abi.decode(SpotCore.read(address(0x80e), abi.encode(asset), 64), (uint64, uint64));
            if (bid == 0 || ask <= bid) revert InvalidMarket(asset);
            b.bid = bid * scale;
            b.ask = ask * scale;
        }
    }
}
