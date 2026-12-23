// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import {EavefiSpotSpendV1} from "../contracts/testnet/EavefiSpotSpendV1.sol";
import {IEaveRead} from "../contracts/IEaveRead.sol";

/// Testnet eth_call fixture. Only Core read inputs are simulated. Every order,
/// reservation, beneficiary, floor and withdrawal check runs in the factory.
contract SpendProbe {
    EavefiSpotSpendV1 constant G = EavefiSpotSpendV1(0x249A2eca20bB963740bD75B7844d56f1f5FA0D88);
    uint64 height;
    uint64 bid;
    uint64 hype;
    uint64 usdc;
    uint64 basis;
    uint64 held;
    uint64 holdToken;

    function readFor(address,uint8[4] calldata) external view returns (IEaveRead.MarketSnapshot memory b) {
        b.markets[2].bid = bid;
        b.markets[2].ask = bid + 1e8;
    }

    function core(address endpoint,bytes calldata args) external view returns (bytes memory) {
        if (endpoint == address(0x809)) return abi.encode(height);
        if (endpoint == address(0x810)) return abi.encode(true);
        require(endpoint == address(0x801));
        (,uint64 token) = abi.decode(args,(address,uint64));
        return abi.encode(token == 0 ? usdc : hype,token == holdToken ? held : 0,token == 0 ? 0 : basis);
    }

    function blocked(bytes memory payload) private {
        (bool ok,bytes memory data) = address(G).call(payload);
        require(!ok && bytes4(data) == EavefiSpotSpendV1.Blocked.selector);
    }

    function due(bytes32 id,uint64 token,uint64 protocol,uint64 reward,bool settled) private view {
        (,,uint64 p,uint64 r,bool complete) = G.fees(id,token);
        require(p == protocol && r == reward && settled == complete);
    }

    function run(bool buy,bool partialFill) external returns (bool) {
        height = 1;
        bid = 100e8;
        holdToken = buy ? 0 : 1105;
        // 0.12 HYPE sell or a 0.12 HYPE buy at 90, with inclusive budgets.
        uint64 budget = buy ? 1_080_540_000 : 12_006_000;
        uint64 price = buy ? 90e8 : 160e8;
        bytes32 id = G.register(EavefiSpotSpendV1.Policy(buy,false,price,budget,100e8,true,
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
            G.confirm(id,uint128(uint256(id)),6_000_000,buy?534_000_000:1_020_000_000);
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
        height=1;
        usdc=1_200_600_000;
        hype=10e8;
        bytes32 id=G.register(EavefiSpotSpendV1.Policy(true,true,100e8,usdc,99e8,true,0,false,
            uint64(block.timestamp+600),address(this),100),1);
        uint128 cloid=uint128(uint256(id));
        G.place(id,cloid);
        height++;
        hype+=11_991_600;
        usdc-=1_200_000_000;
        basis=1_200_000_000;
        G.settle(id,cloid);
        due(id,0,420000,180000,true);
        (,,EavefiSpotSpendV1.State state,,,,,,uint64 size,uint64 target,uint128 exitId,,)=G.orders(id);
        require(state==EavefiSpotSpendV1.State.Ready && size==11_000_000 && target==101e8 && exitId!=cloid);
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
}
