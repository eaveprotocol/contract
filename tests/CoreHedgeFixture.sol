// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {HyperEVMRead} from "../contracts/HyperEVMRead.sol";

contract HedgeDollarFixture is ERC20 {
    constructor() ERC20("Test USD", "TUSD") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address user, uint256 amount) external { _mint(user, amount); }
}

// Only the external system addresses and the ERC20 are replaced in Anvil.
contract CoreHedgeFixture {
    address private constant WRITER = 0x3333333333333333333333333333333333333333;
    mapping(address => uint64) public free;
    mapping(address => int64) public lots;
    mapping(address => uint64) public entry;
    uint64 public height;
    uint64 public bid;
    uint64 public ask;
    uint32 public leverage;
    bool public isolated;
    bool public blocked;
    uint256 public requests;
    event RawAction(address indexed user, bytes data);

    function seed(address account, uint64 perpsE6) external { free[account] = perpsE6; }
    function book(uint64 b, uint64 a) external { bid = b; ask = a; }
    function margin(uint32 l, bool i) external { leverage = l; isolated = i; }
    function next() external { ++height; }
    function position(address account, int64 szi, uint64 entryE6) external {
        lots[account] = szi;
        entry[account] = entryE6;
    }
    function pause(bool pause_) external { blocked = pause_; }
    function sendRawAction(bytes calldata data) external {
        require(address(this) == WRITER && !blocked);
        ++requests;
        emit RawAction(msg.sender, data);
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        CoreHedgeFixture m = CoreHedgeFixture(WRITER);
        if (address(this) == address(0x809)) return abi.encode(m.height());
        if (address(this) == address(0x810)) return abi.encode(true);
        if (address(this) == address(0x803)) return abi.encode(m.free(abi.decode(input, (address))));
        if (address(this) == address(0x800)) {
            (address user, uint16 asset) = abi.decode(input, (address, uint16));
            require(asset == 135);
            return abi.encode(m.lots(user), m.entry(user), int64(0), m.leverage(), m.isolated());
        }
        if (address(this) == address(0x801)) {
            (, uint64 token) = abi.decode(input, (address, uint64));
            require(token == 1105 || token == 0);
            return abi.encode(uint64(token == 1105 ? 4e8 : 0), uint64(0), uint64(0));
        }
        uint32 index = abi.decode(input, (uint32));
        if (address(this) == address(0x80c)) {
            require(index == 1105);
            return abi.encode(HyperEVMRead.TokenInfo("HYPE",new uint64[](0),0,address(0),address(0),2,8,0));
        }
        require(index == 135);
        if (address(this) == address(0x80a)) return abi.encode(HyperEVMRead.PerpInfo("HYPE", 0, 2, 10, true));
        if (address(this) == address(0x806)) return abi.encode(uint64(500_000));
        if (address(this) == address(0x80e)) return abi.encode(m.bid(), m.ask());
        revert();
    }
}
