// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

// The production factory runs as-is, with these parties and a simulated
// sequence/wallet installed using nonpersistent RPC overrides.
interface Gateway {
    function attestIncomplete(bytes32 intent,uint64 size,uint64 usd) external;
    function terminalResult(bytes32 intent) external view returns(bytes32,bool,uint64,uint64);
}
contract Party {
    function vote(Gateway gate,uint64 size,uint64 usd) external {
        gate.attestIncomplete(bytes32(uint256(7)),size,usd);
    }
}
contract MarginProbe {
    bytes32 constant INTENT=bytes32(uint256(7));
    Gateway constant G=Gateway(address(0xE011));
    address public intentOwner;
    address public provider;
    address public treasury;
    bool complete;
    uint64 actual;
    uint64 notional;

    function receipts(bytes32) external pure returns(bytes32,uint64,uint64,uint64,uint64,uint64,uint8,bool) {
        return (bytes32(uint256(1)),12_000_000,90e8,20e8,0,0,2,false);
    }
    function progress(bytes32) external view returns(uint8,uint8,uint8,uint64,uint64,address,address,uint64) {
        return (2,0,0,1,0,intentOwner,intentOwner,0);
    }
    function pending(bytes32) external view returns(bytes32) { return complete?bytes32(0):INTENT; }
    function owner() external view returns(address){return intentOwner;}
    function isLong() external pure returns(bool){return false;}
    function fullEntryBeforeClose() external pure returns(uint64){return 0;}
    function openedIntent() external pure returns(bytes32){return INTENT;}
    function openingSize() external pure returns(uint64){return 12_000_000;}
    function intentTreasury(bytes32) external view returns(address){return treasury;}
    function intentTrigger(bytes32) external view returns(address){return provider;}
    function reconcile(bytes32 intent) external {
        require(msg.sender==address(G) && intent==INTENT && !complete);
        (bytes32 returned,bool done,uint64 size,uint64 usd)=G.terminalResult(intent);
        require(returned==INTENT && done && size==actual && usd==notional);
        complete=true;
    }

    function run(bool some) external returns(bool){
        actual=some?6_000_000:0;
        notional=some?6e8:0;
        intentOwner=address(new Party());
        provider=address(new Party());
        treasury=address(new Party());
        try G.attestIncomplete(INTENT,actual,notional){revert();} catch {}
        try Party(provider).vote(G,12_000_000,12e8){revert();} catch {}
        Party(provider).vote(G,actual,notional);
        try Party(provider).vote(G,actual,notional){revert();} catch {}
        Party(intentOwner).vote(G,actual,notional);
        Party(treasury).vote(G,1_000_000,1e8);
        require(!complete);
        Party(treasury).vote(G,actual,notional);
        require(complete);
        try Party(treasury).vote(G,actual,notional){revert();} catch {}
        return true;
    }
}
