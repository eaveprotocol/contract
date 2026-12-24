// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// Local Anvil only. Reject incorrect request namespaces, even if another
/// instrument exists at the same numeric index.
contract UnifiedMarketsFixture {
    struct Perp { string name; uint32 margin; uint8 sz; uint8 leverage; bool isolated; }
    struct Pair { string name; uint64[2] tokens; }
    struct Token { string name; uint64[] pairs; uint64 fee; address deployer; address evm; uint8 sz; uint8 units; int8 extra; }
    bytes public last;
    address public lastSender;
    uint64 public nativeSpot;
    mapping(address => uint64) public hype;
    function setHype(address account, uint64 amount) external { hype[account] = amount; }
    function setNativeSpot(uint64 amount) external { nativeSpot = amount; }
    mapping(address => uint256) public balanceOf;
    uint64 public fill;
    uint64 public held;
    uint64 public quoteDebit;
    function setQuoteDebit(uint64 n) external { quoteDebit = n; }
    function setHeld(uint64 n) external { held = n; }
    function setFill(uint64 n) external { fill = n; }
    function sendRawAction(bytes calldata payload) external { last = payload; lastSender = msg.sender; }
    function mint(address to) external { balanceOf[to] = 1e9; }
    function decimals() external pure returns (uint8) { return 6; }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    fallback(bytes calldata args) external returns (bytes memory) {
        uint160 endpoint = uint160(address(this));
        if (endpoint == 0x809) return abi.encode(block.number);
        if (endpoint == 0x810) return abi.encode(true);
        if (endpoint == 0x803) return abi.encode(500e6);
        if (endpoint == 0x80f) {
            (uint32 dex,) = abi.decode(args,(uint32,address));
            require(dex == 2);
            return abi.encode(int64(300e6),0,0,int64(300e6));
        }
        if (endpoint == 0x813) {
            (,uint32 index) = abi.decode(args,(address,uint32));
            require(index == 20007 || index == 3 || index == 135);
            return abi.encode(int64(fill),fill == 0 ? 0 : 20e6,int64(0),3,false);
        }
        if (endpoint == 0x801) {
            (address account,uint64 token) = abi.decode(args,(address,uint64));
            if (token == 1105) return abi.encode(hype[account],0,0);
            if (token == 45) return abi.encode(2e9 + fill*100,held,fill*10);
            if (token == 360) return abi.encode(100e8 - fill*10 - quoteDebit,0,0);
            require(token == 0);
            return abi.encode(nativeSpot,0,0);
        }
        uint32 id = abi.decode(args,(uint32));
        if (endpoint == 0x80a) {
            if (id == 135) return abi.encode(Perp("HYPE",1,2,10,false));
            if (id == 3) return abi.encode(Perp("BTC",1,5,40,false));
            require(id == 20007);
            return abi.encode(Perp("dex:XYZ",1,3,10,false));
        }
        if (endpoint == 0x806) {
            if (id == 135) return abi.encode(1000000);
            if (id == 3) return abi.encode(1000000);
            require(id == 20007);
            return abi.encode(20000);
        }
        if (endpoint == 0x80b) {
            require(id == 712);
            return abi.encode(Pair("@712",[uint64(45),360]));
        }
        if (endpoint == 0x80c) {
            if (id == 1105) return abi.encode(Token("HYPE",new uint64[](0),0,address(0),address(0),2,8,0));
            require(id == 45 || id == 360 || id == 0);
            return abi.encode(Token(id == 45 ? "AAA" : "USDH",new uint64[](0),0,address(0),address(0),
                id == 45 ? 4 : 8,id == 45 ? 10 : 8,0));
        }
        if (endpoint == 0x80e) {
            if (id == 135) return abi.encode(990000,1000000);
            if (id == 10712) return abi.encode(99999,100000);
            if (id == 3) return abi.encode(999990,1000000);
            require(id == 120007);
            return abi.encode(19999,20000);
        }
        revert();
    }
}
