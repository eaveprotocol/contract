// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {HyperEVMRead} from "../HyperEVMRead.sol";
import {IEaveRead, ReadFields} from "../IEaveRead.sol";

interface ITestnetCoreWriter {
    function sendRawAction(bytes calldata data) external;
}

/// A testnet-only experiment. No production order boundary or custody permissions.
contract EavefiConditionFactory {
    HyperEVMRead public immutable reader;
    event Created(address indexed owner, address indexed instance);

    constructor() {
        require(block.chainid == 998);
        reader = new HyperEVMRead();
    }

    function create(uint64 minMark, uint64 minBid, address trigger) external returns (address instance) {
        instance = address(new EavefiCoreCondition(reader, msg.sender, minMark, minBid, trigger));
        emit Created(msg.sender, instance);
    }
}

/// Per-user, single-use test of a 1 USDC perps-to-spot transfer on HyperCore.
/// signUp is the EVM owner's opt-in. Any external HyperCore agent approval is separate.
/// A successful writer call proves submission only. Reconcile against both Core accounts.
contract EavefiCoreCondition {
    ITestnetCoreWriter private constant WRITER = ITestnetCoreWriter(0x3333333333333333333333333333333333333333);
    IEaveRead public immutable reader;
    address public immutable owner;
    address public immutable trigger;
    uint64 public immutable minMark;
    uint64 public immutable minBid;
    uint256 public immutable deadline;
    enum State { Created, SignedUp, Submitted, Cancelled }
    State public state;

    event SignedUp(address indexed owner);
    event Submitted(address indexed caller, uint64 mark, uint64 bid, uint64 coreBlock);
    event Cancelled();
    event ReturnSubmitted(bool fromSpot, uint64 amountE8);

    error Blocked();

    constructor(IEaveRead feed, address user, uint64 mark, uint64 bid, address caller) {
        if (block.chainid != 998 || user == address(0) || mark == 0 || bid == 0 ||
            address(WRITER).code.length == 0 || address(feed).code.length == 0) revert Blocked();
        reader = feed;
        owner = user;
        minMark = mark;
        minBid = bid;
        trigger = caller;
        deadline = block.timestamp + 30 minutes;
    }

    modifier onlyOwner() {
        if (msg.sender != owner || block.chainid != 998) revert Blocked();
        _;
    }

    function activeOnCore(address user) private view returns (bool) {
        (bool ok, bytes memory data) = address(0x810).staticcall{gas: 60_000}(abi.encode(user));
        return ok && data.length == 32 && abi.decode(data, (bool));
    }

    function signUp() external onlyOwner {
        if (state != State.Created || block.timestamp >= deadline ||
            !activeOnCore(owner) || !activeOnCore(address(this))) revert Blocked();
        state = State.SignedUp;
        emit SignedUp(owner);
    }

    function preview() public view returns (uint64 mark, uint64 bid, uint64 sequence, bool matched) {
        uint8[4] memory fields;
        fields[0] = ReadFields.MARK | ReadFields.BID;
        IEaveRead.MarketSnapshot memory snap = reader.readFor(owner, fields);
        mark = snap.markets[0].mark;
        bid = snap.markets[0].bid;
        sequence = snap.sequence;
        matched = mark >= minMark && bid >= minBid && sequence != 0;
    }

    function execute() external {
        if (block.chainid != 998 || state != State.SignedUp || block.timestamp >= deadline ||
            (trigger != address(0) && trigger != msg.sender)) revert Blocked();
        (uint64 mark, uint64 bid, uint64 sequence, bool matched) = preview();
        if (!matched) revert Blocked();
        state = State.Submitted;
        // CoreWriter #7 uses 6 decimals. The action has no user/source address field.
        WRITER.sendRawAction(abi.encodePacked(hex"01000007", abi.encode(uint64(1_000_000), false)));
        emit Submitted(msg.sender, mark, bid, sequence);
    }

    function cancel() external onlyOwner {
        if (state != State.Created && state != State.SignedUp) revert Blocked();
        state = State.Cancelled;
        emit Cancelled();
    }

    /// Sweep only to the immutable owner's Core perps account, even after expiry or cancellation.
    /// #13 uses 8 decimals for USDC. Never allow an arbitrary destination, token or subaccount.
    function returnUSDC(bool fromSpot, uint64 amountE8) external onlyOwner {
        if (amountE8 == 0 || amountE8 % 100 != 0) revert Blocked();
        if (state == State.Created || state == State.SignedUp) {
            state = State.Cancelled;
            emit Cancelled();
        }
        uint32 src = fromSpot ? type(uint32).max : 0;
        WRITER.sendRawAction(abi.encodePacked(hex"0100000d",
            abi.encode(owner, address(0), src, uint32(0), uint64(0), amountE8)));
        emit ReturnSubmitted(fromSpot, amountE8);
    }
}
