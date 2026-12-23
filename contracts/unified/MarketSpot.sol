// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {CoreMarkets} from "./CoreMarkets.sol";
import {SpotCore, CORE} from "../v1/EavefiSpotMarket.sol";
import {MarketMarginWallet} from "./MarketMarginWallet.sol";
import {IRegistry, IEaveRead} from "./StrategyTypes.sol";

/// The controller uses E8 throughout. Conversion to token wei is confined to this account.
contract MarketSpotAccount {
    address public immutable owner;
    address public immutable factory;
    uint32 private immutable asset;
    uint64 public immutable base;
    uint64 public immutable quote;
    uint64 private immutable multiple;
    uint64 private immutable divisor;
    error Denied();

    constructor(address user, address controller, CoreMarkets.Pair memory p) {
        owner = user;
        factory = controller;
        asset = p.asset;
        base = p.base;
        quote = p.quote;
        multiple = p.weiDecimals > 8 ? uint64(10 ** (p.weiDecimals - 8)) : 1;
        divisor = p.weiDecimals < 8 ? uint64(10 ** (8 - p.weiDecimals)) : 1;
    }

    modifier controlled() {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        _;
    }

    function inventory(uint64 token) public view returns (uint64 total, uint64 held, uint64 basis) {
        if (token != base && token != quote) revert Denied();
        (total, held, basis) = abi.decode(SpotCore.read(address(0x801), abi.encode(address(this), token), 96),
            (uint64, uint64, uint64));
        if (held > total) revert Denied();
        if (token == base) {
            total = total / multiple * divisor;
            // Never expose held sub-E8 dust as free inventory.
            held = held == 0 ? 0 : ((held - 1) / multiple + 1) * divisor;
            if (held > total) revert Denied();
        }
    }

    function place(bool buy, uint64 price, uint64 size, bool ioc, uint128 cloid) external controlled {
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(asset, buy, price, size, false, ioc ? uint8(3) : uint8(2), cloid)));
    }

    function cancel(uint128 cloid) external controlled {
        CORE.sendRawAction(abi.encodePacked(hex"0100000b", abi.encode(asset, cloid)));
    }

    function send(address recipient, uint64 token, uint64 amount) external controlled {
        if (token == base) {
            if (amount % divisor != 0) revert Denied();
            amount = amount / divisor * multiple;
            if (recipient == owner && multiple > 1) {
                (uint64 raw, uint64 hold,) = abi.decode(SpotCore.read(address(0x801), abi.encode(address(this), token), 96),
                    (uint64, uint64, uint64));
                if (hold == 0 && raw / multiple == amount / multiple) amount = raw;
            }
        } else if (token != quote) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000006", abi.encode(recipient, token, amount)));
    }
}

library MarketFees {
    function split(uint8 decimals, uint64 spent) internal pure returns (uint64 protocol, uint64 reward) {
        uint256 step = decimals < 8 ? 10 ** (8 - decimals) : 1;
        protocol = uint64(uint256(spent) * 350 / 1e6 / step * step);
        reward = uint64(uint256(spent) * 150 / 1e6 / step * step);
    }
}

contract UnifiedMarket {
    address private immutable controller = msg.sender;
    address public owner;
    error Blocked();

    constructor(address root) { owner = root; }

    function createMarginAccount(address user, uint32 asset) external returns (address) {
        if (msg.sender != address(IRegistry(owner).margin())) revert Blocked();
        return address(new MarketMarginWallet(user, asset, msg.sender));
    }

    function createAccount(address user, uint32 asset) external returns (MarketSpotAccount wallet, CoreMarkets.Pair memory p) {
        if (msg.sender != controller) revert Blocked();
        p = CoreMarkets.pair(asset);
        wallet = new MarketSpotAccount(user, controller, p);
    }

    function book(uint32 asset) external view returns (uint64, uint64) {
        IEaveRead.Book memory b = CoreMarkets.quote(asset, false, true);
        return (b.bid, b.ask);
    }




    function quote(uint32 asset, bool buy, uint64 price, uint64 budget) public view returns (uint64) {
        CoreMarkets.Pair memory p = CoreMarkets.pair(asset);
        uint256 scale = 10 ** p.szDecimals;
        uint256 tick = scale;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        if (price == 0 || price % tick != 0 || budget == 0) revert Blocked();
        uint256 unit = buy ? price / scale : p.lot;
        uint256 lots = uint256(budget) * 2000 / (unit * 2001);
        // Both fee shares round down to transferable token wei.
        for (uint256 i; i < 2; ++i) {
            uint256 next = (lots + 1) * unit;
            if (next > budget) break;
            (uint64 protocol, uint64 reward) = MarketFees.split(buy ? 8 : p.weiDecimals, uint64(next));
            if (next + protocol + reward > budget) break;
            ++lots;
        }
        uint256 notional = lots * (price / scale);
        // Settlement records both the size and the quote amount as E8 uint64.
        if (notional < 10e8 || notional > type(uint64).max || lots * p.lot > type(uint64).max) revert Blocked();
        return uint64(lots * p.lot);
    }

    function exitQuote(uint32 asset, uint64 usd, uint64 filled, uint16 bps, uint64 net)
        external view returns (uint64 target, uint64 size)
    {
        uint256 divisor = uint256(filled) * 10_000;
        uint256 price = (uint256(usd) * 1e8 * (10_000 + bps) + divisor - 1) / divisor;
        uint256 tick = 10 ** CoreMarkets.pair(asset).szDecimals;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        price = (price + tick - 1) / tick * tick;
        if (price > type(uint64).max) revert Blocked();
        target = uint64(price);
        size = quote(asset, false, target, net);
    }
}
