// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiCoreWalletFactory} from "../contracts/EavefiCoreWalletFactory.sol";

// Anvil only. Exercise an append-only upgrade, including atomic migration and rollback.
contract FactoryNextFixture is EavefiCoreWalletFactory {
    uint256 public marker;

    function factoryVersion() public pure override returns (uint64) { return 2; }

    function initializeV2(uint256 value) external onlyProxy onlyOwner reinitializer(2) {
        require(value != 0);
        marker = value;
    }
}

contract WrongFactoryFixture {
    function FACTORY_ID() external pure returns (bytes32) { return keccak256("Eave.CoreWalletFactory"); }
    function factoryVersion() external pure returns (uint64) { return 2; }
    function proxiableUUID() external pure returns (bytes32) { return bytes32(0); }
}

// Simulates an owner-controlled smart account making a direct call to the factory or wallet.
contract WalletCallerFixture {
    address private immutable controller = msg.sender;

    function forward(address target, bytes calldata data) external {
        require(msg.sender == controller);
        (bool ok,) = target.call(data);
        require(ok);
    }
}

// Local Anvil only. Install this runtime at the Writer and the four read endpoints.
// Only advance() changes the observed Core height, independently of EVM blocks.
contract CoreWalletFixture {
    address private constant WRITER = 0x3333333333333333333333333333333333333333;
    mapping(address => bool) public active;
    mapping(address => uint64) public perpsE6;
    mapping(address => uint64) public spotE8;
    mapping(address => uint64) public holdE8;
    uint64 public sequence;
    uint256 public submitted;
    address public fault;
    bool private blocked;

    struct Request {
        address source;
        address destination;
        bool fromSpot;
        uint64 amountE8;
    }
    Request private pending;

    event RawAction(address indexed user, bytes data);
    event Processed(bool success);

    function advance() external { ++sequence; }
    function setFault(address endpoint) external { fault = endpoint; }
    function blockWriter(bool status) external { blocked = status; }

    function seed(address user, bool exists, uint64 perps, uint64 spot, uint64 hold) external {
        active[user] = exists;
        perpsE6[user] = perps;
        spotE8[user] = spot;
        holdE8[user] = hold;
    }

    // Simulate an independent user-signed transfer on Core, including first activation.
    function funding(address user, address wallet, uint64 grossE6, bool toSpot) external {
        require(active[user] && wallet != address(0) && user != wallet && grossE6 != 0);
        uint64 netE6 = active[wallet] ? grossE6 : grossE6 - 1_000_000;
        perpsE6[user] -= grossE6;
        active[wallet] = true;
        if (toSpot) spotE8[wallet] += netE6 * 100;
        else perpsE6[wallet] += netE6;
    }

    function sendRawAction(bytes calldata data) external {
        require(address(this) == WRITER && !blocked && pending.source == address(0));
        require(data.length == 196 && bytes4(data[:4]) == 0x0100000d);
        (address dest, address sub, uint32 src, uint32 dst, uint64 token, uint64 amountE8) =
            abi.decode(data[4:], (address, address, uint32, uint32, uint64, uint64));
        require(dest != address(0) && sub == address(0) && (src == 0 || src == type(uint32).max));
        require(dst == 0 && token == 0 && amountE8 != 0 && amountE8 % 100 == 0);
        pending = Request(msg.sender, dest, src != 0, amountE8);
        ++submitted;
        emit RawAction(msg.sender, data);
    }

    // Failure consumes the request without changing balances or reverting submission.
    function process(bool success) external {
        Request memory r = pending;
        require(r.source != address(0));
        delete pending;
        uint64 amountE6 = r.amountE8 / 100;
        success = success && active[r.source] && active[r.destination]
            && (r.fromSpot
                ? spotE8[r.source] >= uint256(holdE8[r.source]) + r.amountE8
                : perpsE6[r.source] >= amountE6);
        if (success) {
            if (r.fromSpot) spotE8[r.source] -= r.amountE8;
            else perpsE6[r.source] -= amountE6;
            perpsE6[r.destination] += amountE6;
        }
        emit Processed(success);
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        CoreWalletFixture mock = CoreWalletFixture(WRITER);
        require(address(this) != mock.fault());
        if (address(this) == address(0x809)) {
            require(input.length == 0);
            return abi.encode(mock.sequence());
        }
        if (address(this) == address(0x801)) {
            (address user, uint64 token) = abi.decode(input, (address, uint64));
            require(input.length == 64 && token == 0);
            return abi.encode(mock.spotE8(user), mock.holdE8(user), uint64(0));
        }
        require(input.length == 32);
        address account = abi.decode(input, (address));
        if (address(this) == address(0x803)) return abi.encode(mock.perpsE6(account));
        if (address(this) == address(0x810)) return abi.encode(mock.active(account));
        revert();
    }
}
