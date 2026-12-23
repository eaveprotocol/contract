// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiSequence, IEavefiBoundary, IEaveRead, IERC20Metadata} from "../contracts/EavefiSequence.sol";

// Constructor-only testnet eth_call. The test compiler exposes counts and _settle
// to this subclass to seed a pending IOC and feed it a synthetic terminal result.
contract StopProbe is EavefiSequence {
    constructor(address readerAddress, address adapter, address token)
        EavefiSequence(IEaveRead(readerAddress), IEavefiBoundary(adapter), address(2), IERC20Metadata(token))
    {
        require(block.chainid == 998);
        check(1, false, true, 1e8, State.Cancelled);
        check(2, true, true, 1e8, State.Cancelled);
        check(3, true, true, 5e7, State.Partial);
        check(4, false, true, 0, State.Failed);
        check(5, false, false, 1e8, State.Active);
    }

    function check(uint256 number, bool separateStage, bool stop, uint64 actual, State expected) private {
        bytes32 id = bytes32(number);
        bytes32 intent = keccak256(abi.encode(number));
        Progress storage p = progress[id];
        p.owner = msg.sender;
        p.source = msg.sender;
        p.state = State.Submitted;
        p.expiry = uint64(block.timestamp + 120);
        counts[id].push(separateStage ? 1 : 2);
        if (separateStage) counts[id].push(1);
        pending[id] = intent;
        receipts[intent] = Receipt(id,1e8,10e8,10e8,0,0,2,false);
        intentTrigger[intent] = address(3);
        reservedRoyalty[intent] = 5000;
        if (stop) _cancelRemaining(id,intent);
        require(p.state == State.Submitted && pending[id] == intent);
        _settle(intent,actual,actual * 10);
        require(p.state == expected && pending[id] == 0 && receipts[intent].settled);
        require(reservedRoyalty[intent] == 0 && receipts[intent].actual == actual);
    }
}
