// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {HyperEVMRead} from "../contracts/HyperEVMRead.sol";

// Installed only by anvil_setCode. The writer models a delayed local USDC
// ledger for the two transfer payloads used by EavefiCoreCondition.
contract CoreFactoryFixture {
    address private constant WRITER = 0x3333333333333333333333333333333333333333;
    mapping(address => bool) public active;
    uint64 public mark;
    uint64 public bid;
    bool public blocked;

    struct Balances { uint64 perps; uint64 spot; }
    struct Request {
        address source;
        address destination;
        bool fromSpot;
        bool toSpot;
        uint64 amountE8;
    }
    mapping(address => Balances) public balances;
    mapping(uint256 => Request) private pending;
    uint256 public submitted;

    event RawAction(address indexed user, bytes data);
    event Processed(uint256 indexed id, bool success);

    function activate(address user) external { active[user] = true; }
    function prices(uint64 mark_, uint64 bid_) external { mark = mark_; bid = bid_; }
    function blockWriter(bool status) external { blocked = status; }
    function seed(address user, uint64 perps, uint64 spot) external {
        balances[user] = Balances(perps, spot);
    }

    function sendRawAction(bytes calldata data) external {
        require(address(this) == WRITER && !blocked);
        bytes4 action = bytes4(data[:4]);
        if (action == 0x01000007) {
            (uint64 amountE6, bool toPerps) = abi.decode(data[4:], (uint64, bool));
            require(!toPerps);
            pending[++submitted] = Request(msg.sender, msg.sender, false, true, amountE6 * 100);
        } else {
            require(action == 0x0100000d);
            (address dest, address sub, uint32 src, uint32 dst, uint64 token, uint64 amountE8) =
                abi.decode(data[4:], (address, address, uint32, uint32, uint64, uint64));
            require(sub == address(0) && (src == 0 || src == type(uint32).max) && dst == 0 && token == 0);
            pending[++submitted] = Request(msg.sender, dest, src != 0, false, amountE8);
        }
        emit RawAction(msg.sender, data);
    }

    // Submission succeeds independently of available funds. A later failure
    // consumes the request without undoing the EVM caller's Submitted state.
    function processRequest(uint256 id) external {
        Request memory r = pending[id];
        require(r.source != address(0));
        delete pending[id];
        Balances storage source = balances[r.source];
        bool success = (r.fromSpot ? source.spot : source.perps) >= r.amountE8;
        if (success) {
            if (r.fromSpot) source.spot -= r.amountE8;
            else source.perps -= r.amountE8;
            if (r.toSpot) balances[r.destination].spot += r.amountE8;
            else balances[r.destination].perps += r.amountE8;
        }
        emit Processed(id, success);
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        CoreFactoryFixture mock = CoreFactoryFixture(WRITER);
        if (address(this) == address(0x810)) {
            require(input.length == 32);
            return abi.encode(mock.active(abi.decode(input, (address))));
        }
        if (address(this) == address(0x809)) {
            require(input.length == 0);
            return abi.encode(uint64(12345));
        }
        require(input.length == 32 && abi.decode(input, (uint32)) == 3);
        if (address(this) == address(0x80a)) return abi.encode(HyperEVMRead.PerpInfo("BTC", 0, 5, 25, false));
        if (address(this) == address(0x806)) return abi.encode(mock.mark());
        if (address(this) == address(0x80e)) return abi.encode(mock.bid(), mock.bid() + 1);
        revert();
    }
}
