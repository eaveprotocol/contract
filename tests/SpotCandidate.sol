// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import {EavefiSpotFactory} from "../contracts/v1/EavefiSpotFactory.sol";
import {IEaveRead} from "../contracts/IEaveRead.sol";

/// Testnet eth_call fixture. Only Core read inputs are simulated. Every order,
/// reservation, beneficiary, floor and withdrawal check runs in the factory.
contract SpendProbe {
    EavefiSpotFactory G;
    uint256 public nowTime;
    function start() private {
        nowTime=block.timestamp;
        G=EavefiSpotFactory(address(0xE001));
    }
    uint64 height;
    uint64 bid;
    uint64 hype;
    uint64 usdc;
    uint64 basis;
    uint64 held;
    uint64 holdToken;

    function core(address endpoint,bytes calldata args) external view returns (bytes memory) {
        if (endpoint == address(0x809)) return abi.encode(height);
        if (endpoint == address(0x810)) return abi.encode(true);
        if(endpoint==address(0x80e)) return abi.encode(bid/100,bid/100+1e6);
        require(endpoint == address(0x801));
        (,uint64 token) = abi.decode(args,(address,uint64));
        return abi.encode(token == 0 ? usdc : hype,token == holdToken ? held : 0,token == 0 ? 0 : basis);
    }

    function blocked(bytes memory payload) private {
        (bool ok,bytes memory data) = address(G).call(payload);
        require(!ok && bytes4(data) == bytes4(keccak256("Blocked()")));
    }

    function due(bytes32 id,uint64 token,uint64 protocol,uint64 reward,bool settled) private view {
        (,,uint64 p,uint64 r,bool complete) = G.fees(id,token);
        require(p == protocol && r == reward && settled == complete);
    }

    function run(bool buy,bool partialFill) external returns (bool) {
        start();
        height = 1;
        bid = 100e8;
        holdToken = buy ? 0 : 1105;
        // 0.12 HYPE sell or a 0.12 HYPE buy at 90, with inclusive budgets.
        uint64 budget = buy ? 1_080_540_000 : 12_006_000;
        uint64 price = buy ? 90e8 : 160e8;
        bytes32 id = G.register(EavefiSpotFactory.Policy(buy,false,price,budget,100e8,true,
            buy ? uint64(110e8) : uint64(80e8),buy,uint64(block.timestamp+600),address(this),0),1);
        hype = buy ? 0 : budget-1;
        usdc = buy ? budget-1 : 0;
        blocked(abi.encodeCall(G.place,(id,uint128(uint256(id)))));
        if (buy) usdc++; else hype++;
        G.place(id,uint128(uint256(id)));
        blocked(abi.encodeCall(G.place,(id,uint128(uint256(id)))));
        due(id,holdToken,buy?378000:4200,buy?162000:1800,false);
        height++;
        held = buy ? 1_080_000_000 : 12_000_000;
        bid = buy ? 110e8 : 80e8;
        G.cancelOrder(id,false);
        blocked(abi.encodeCall(G.withdraw,(id,holdToken,1)));
        blocked(abi.encodeCall(G.pay,(id,holdToken,1)));
        height++;
        held = 0;
        if (partialFill) {
            // 0.06 HYPE at a better price than the order limit on each side.
            if (buy) { usdc -= 534_000_000; hype = 5_997_600; }
            else { hype -= 6_000_000; usdc = 1_019_592_000; }
            blocked(abi.encodeCall(G.confirm,(id,uint128(uint256(id)),0,0)));
            if (buy) basis=534_000_000;
            G.settle(id,uint128(uint256(id)));
            due(id,holdToken,buy?186900:2100,buy?80100:900,true);
            require(G.available(id,holdToken) == (buy ? usdc-267000 : hype-3000));
            G.pay(id,holdToken,1);
            blocked(abi.encodeCall(G.pay,(id,holdToken,1)));
            uint64 request = height++;
            blocked(abi.encodeCall(G.acknowledge,(id,holdToken,request)));
            if (buy) usdc -= 186900; else hype -= 2100;
            G.acknowledge(id,holdToken,request);
            blocked(abi.encodeCall(G.acknowledge,(id,holdToken,request)));
            blocked(abi.encodeCall(G.pay,(id,holdToken,1)));
            G.pay(id,holdToken,2);
            uint64 free = G.available(id,holdToken);
            // A delayed fee must not prevent a single return of free principal.
            height++;
            G.withdraw(id,holdToken,1);
            blocked(abi.encodeCall(G.withdraw,(id,holdToken,2)));
            if (buy) usdc -= free; else hype -= free;
            request = height++;
            blocked(abi.encodeCall(G.acknowledge,(id,holdToken,request)));
            if (buy) usdc -= 80100; else hype -= 900;
            G.acknowledge(id,holdToken,request);
        } else {
            G.confirm(id,uint128(uint256(id)),0,0);
            require(G.available(id,holdToken)==budget);
            blocked(abi.encodeCall(G.pay,(id,holdToken,1)));
        }
        due(id,holdToken,0,0,true);
        return true;
    }

    function pair() external returns (bool) {
        bid=99e8;
        start();
        height=1;
        usdc=1_200_600_000;
        hype=10e8;
        bytes32 id=G.register(EavefiSpotFactory.Policy(true,true,100e8,usdc,99e8,true,0,false,
            uint64(block.timestamp+600),address(this),100),1);
        uint128 cloid=uint128(uint256(id));
        G.place(id,cloid);
        height++;
        hype+=11_991_600;
        usdc-=1_200_000_000;
        basis=1_200_000_000;
        G.settle(id,cloid);
        due(id,0,420000,180000,true);
        (,,EavefiSpotFactory.State state,,,,,,uint64 size,uint64 target,uint128 exitId,,)=G.orders(id);
        require(state==EavefiSpotFactory.State.Ready && size==11_000_000 && target==101e8 && exitId!=cloid);
        blocked(abi.encodeCall(G.place,(id,exitId)));
        bid=target;
        blocked(abi.encodeCall(G.place,(id,cloid)));
        G.place(id,exitId);
        due(id,1105,3850,1650,false);
        hype-=size;
        usdc+=1_110_222_300;
        height++;
        G.settle(id,exitId);
        due(id,0,420000,180000,true);
        due(id,1105,3850,1650,true);
        require(G.available(id,1105)==10e8+986100);
        return true;
    }

    function recovery(bool provable) external returns(bool) {
        start();
        height=1;
        bid=99e8;
        hype=12_006_000;
        bytes32 id=G.register(EavefiSpotFactory.Policy(false,true,90e8,hype,99e8,true,0,false,
            uint64(block.timestamp+7200),address(this),0),1);
        uint128 cloid=uint128(uint256(id));
        G.place(id,cloid);
        height++;
        nowTime+=600;
        hype-=12_000_000;
        usdc=1_198_800_000;
        if(!provable) hype++;
        G.retire(id,cloid);
        if(!provable) {
            due(id,1105,4200,1800,false);
            blocked(abi.encodeCall(G.resolveRetired,(id,13_000_000)));
            G.resolveRetired(id,12_000_000);
        }
        due(id,1105,4200,1800,true);
        blocked(abi.encodeCall(G.resolveRetired,(id,0)));
        return true;
    }

    function emptyIoc(bool late) external returns(bool) {
        start();
        height=1;
        bid=99e8;
        hype=12_006_000;
        bytes32 id=G.register(EavefiSpotFactory.Policy(false,true,90e8,hype,99e8,true,0,false,
            uint64(block.timestamp+7200),address(this),0),1);
        uint128 cloid=uint128(uint256(id));
        G.place(id,cloid);
        height++;
        blocked(abi.encodeCall(G.settle,(id,cloid)));
        blocked(abi.encodeCall(G.retire,(id,cloid)));
        nowTime+=600;
        G.settle(id,cloid);
        due(id,1105,4200,1800,false);
        blocked(abi.encodeCall(G.settle,(id,cloid)));
        nowTime+=600;
        blocked(abi.encodeCall(G.settle,(id,cloid)));
        height++;
        if(late) {
            hype-=12_000_000;
            usdc=1_198_800_000;
            G.settle(id,cloid);
            due(id,1105,4200,1800,true);
            G.pay(id,1105,2);
            uint64 request=height++;
            blocked(abi.encodeCall(G.reportFailure,(id,1105,request)));
            nowTime+=600;
            blocked(abi.encodeCall(G.reopenFee,(id,1105,request)));
            G.reportFailure(id,1105,request);
            hype-=1800;
            blocked(abi.encodeCall(G.reopenFee,(id,1105,request)));
            hype+=1800;
            G.reopenFee(id,1105,request);
            blocked(abi.encodeCall(G.reopenFee,(id,1105,request)));
            due(id,1105,4200,1800,true);
            G.pay(id,1105,2);
            request=height++;
            blocked(abi.encodeCall(G.acknowledge,(id,1105,request)));
            require(G.available(id,1105)==0);
            hype-=1800;
            G.acknowledge(id,1105,request);
            due(id,1105,4200,0,true);
            blocked(abi.encodeCall(G.pay,(id,1105,2)));
            G.pay(id,1105,1);
            request=height++;
            hype-=4200;
            G.acknowledge(id,1105,request);
            due(id,1105,0,0,true);
            blocked(abi.encodeCall(G.pay,(id,1105,1)));
        } else {
            G.settle(id,cloid);
            due(id,1105,0,0,true);
            require(G.available(id,1105)==hype);
            G.withdraw(id,1105,1);
            uint64 request=height++;
            blocked(abi.encodeCall(G.resetReturn,(id,1105,request)));
            nowTime+=600;
            G.resetReturn(id,1105,request);
            G.withdraw(id,1105,2);
            blocked(abi.encodeCall(G.resetReturn,(id,1105,request)));
        }
        blocked(abi.encodeCall(G.place,(id,cloid)));
        return true;
    }
}
