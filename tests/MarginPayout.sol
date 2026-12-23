// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

// Only used as nonpersistent 998 eth_call overrides. The deployed engines
// retain their original runtime. No call can submit a Core order.
interface Fees {
    function reconcile(bytes32 intent) external;
    function claimable(address recipient) external view returns(uint256);
    function reservedRoyalty(bytes32 intent) external view returns(uint256);
    function royaltyShortfall(bytes32 intent) external view returns(uint256,uint256);
    function claimRoyalty() external;
    function feeToken() external view returns(PayoutProbe);
    function boundary() external view returns(PayoutProbe);
    function pending(bytes32 id) external view returns(bytes32);
    function progress(bytes32 id) external view returns(uint8,uint8,uint8,uint64,uint64,address,address,uint64);
}

contract PayoutProbe {
    mapping(address => uint256) public balanceOf;
    uint64 private size;
    uint64 private usd;
    function credit(address account) external { balanceOf[account] = 15000; }
    function transfer(address to,uint256 amount) external returns(bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function fill(uint64 lots,uint64 value) external { size=lots; usd=value; }
    function terminalResult(bytes32 intent) external view returns(bytes32,bool,uint64,uint64) {
        return (intent,true,size,usd);
    }
    function collect(Fees engine,uint256 amount) external {
        require(engine.claimable(address(this))==amount);
        if (amount>0) engine.claimRoyalty();
        require(engine.claimable(address(this))==0 && engine.feeToken().balanceOf(address(this))==amount);
        try engine.claimRoyalty() { revert(); } catch {}
    }
    function run(Fees engine,uint64 lots,uint64 value,uint8 state) external returns(bool) {
        bytes32 intent=bytes32(uint256(7));
        bytes32 id=bytes32(uint256(9));
        engine.feeToken().credit(address(engine));
        engine.boundary().fill(lots,value);
        engine.reconcile(intent);
        engine.reconcile(intent);
        require(engine.pending(id)==0 && engine.reservedRoyalty(intent)==0);
        (uint8 actual,,,,,,,)=engine.progress(id);
        require(actual==state);
        uint256 cap=value>30e8?30e8:value;
        uint256 protocol=cap*350/1e8;
        uint256 reward=cap*150/1e8;
        (uint256 debt,uint256 bonus)=engine.royaltyShortfall(intent);
        require(debt==uint256(value)*350/1e8-protocol && bonus==uint256(value)*150/1e8-reward);
        PayoutProbe(address(0xE021)).collect(engine,protocol);
        PayoutProbe(address(0xE022)).collect(engine,reward);
        PayoutProbe(address(0xE023)).collect(engine,15000-protocol-reward);
        return engine.feeToken().balanceOf(address(engine))==0;
    }
}
