// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead} from "../IEaveRead.sol";

enum Side {
    SpotBuy,
    SpotSell,
    Long,
    Short,
    Hedge
}
enum Outcome {
    Pending,
    Full,
    Halt,
    TakeProfit
}
enum Status {
    None,
    Active,
    Submitted,
    Complete,
    Halted,
    Cancelled,
    Expired
}

// 0..3 retain the V1 field numbers. Spot BBO has a separate namespace.
// Funding stays unavailable until the pinned reader can supply it.
struct Predicate {
    uint8 join; // IF = 0, AND = 1
    uint32 asset; // HyperCore order ID, including the spot or HIP-3 offset
    uint8 field; // mark, bid, funding, spread %, spot bid, spot spread %
    bool above;
    int64 value;
}

struct Action {
    Side side;
    uint64 limit;
    uint64 budget; // spot: quote for buys, base for sells. Perps: optional USD incl. royalties
    uint64 size; // perps: fixed amount, or upper bound for a percentage hedge
    uint64 maxUsd;
    uint8 leverage;
    uint8 ratio;
    uint16 slippageBps;
    bool gtc;
    uint64 cancelBid;
    bool cancelAbove;
    uint16 gainBps;
    uint32 asset; // part of the signed plan, never supplied by an executor
    bool cross; // false requires isolated margin for perps
}

struct Stage {
    Predicate[] conditions;
    Action[] actions;
}
struct Plan {
    uint64 expiry;
    address trigger;
    Stage[] stages;
}

interface IRegistry {
    function reader() external view returns (IEaveRead);
    function treasury() external view returns (address);
    function spot() external view returns (ISpot);
    function margin() external view returns (IMargin);
    function ownerOf(address strategy) external view returns (address);
    function changed(bytes32 id, Status state, uint8 stage, uint8 action, address trigger) external;
    function authorize(
        address user,
        address strategy,
        uint256 nonce,
        bytes32 planHash,
        bytes calldata signature
    ) external view returns (bytes32);
}

interface IStrategy {
    function trigger() external view returns (address);
    function stopped() external view returns (bool);
}

interface IMarket {
    function createMarginAccount(address user, uint32 asset) external returns (address);
    function quote(uint32 asset, bool buy, uint64 price, uint64 budget) external view returns (uint64);
}

interface ISpot {
    function market() external view returns (IMarket);
    function provision(bytes32 key, uint32 asset) external returns (address);
    function place(
        bytes32 key,
        bytes32 intent,
        Action calldata a,
        uint64 expiry,
        address provider,
        bool takeProfit
    ) external;
    function sync(bytes32 key) external returns (Outcome);
}
interface IMargin {
    function provision(bytes32 key, uint32 asset) external returns (address);
    function place(
        bytes32 key,
        bytes32 intent,
        Action calldata a,
        IEaveRead.Book calldata market,
        address provider,
        uint64 height,
        uint64 prior
    ) external;
    function sync(bytes32 intent) external returns (Outcome, uint64);
}
