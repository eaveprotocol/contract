// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiSpotPairV1, EavefiSpotPairFactoryV1, EavefiSpotPairWalletV1} from "../contracts/testnet/EavefiSpotPairV1.sol";
import {EavefiSequence} from "../contracts/EavefiSequence.sol";
import {IEaveRead} from "../contracts/IEaveRead.sol";

/// Only installed by eth_call. Simulates the book, Core balances and next block.
/// The spot engine, factory and wallet still handle orders and confirmations.
contract SpotRoundTrip {
    EavefiSpotPairV1 constant ENGINE = EavefiSpotPairV1(0xea7Ea7f8363A8Dad0A5f7cfD0cc635e442397C77);
    EavefiSpotPairFactoryV1 constant FACTORY = EavefiSpotPairFactoryV1(0x095B542EcfE4aE55616FA37777378Bb143590f73);
    uint64 height;
    uint64 bid;
    uint64 ask;
    address buyer;
    uint64 existing;
    uint64 sold;
    uint64 proceeds;
    uint64 netBuy;
    uint64 spent;
    uint64 basis;
    function mustWait(bytes32 intent) private {
        (bool ok,) = address(FACTORY).call(abi.encodeCall(FACTORY.settleFromCore,(intent)));
        require(!ok, "unverified settlement");
    }

    function readFor(address, uint8[4] calldata) external view returns (IEaveRead.MarketSnapshot memory f) {
        f.sequence = height;
        f.observed = uint64(block.timestamp);
        IEaveRead.Book memory b;
        b.sizeDecimals = 2;
        b.maxLeverage = 1;
        b.mark = 150e8; // A high mark alone must never trigger a bid-based exit.
        b.bid = bid;
        b.ask = ask;
        f.markets[2] = b;
    }

    function core(address endpoint, bytes calldata args) external view returns (bytes memory) {
        if (endpoint == address(0x810)) return abi.encode(true);
        if (endpoint == address(0x809)) return abi.encode(height);
        require(endpoint == address(0x801));
        (address account, uint64 token) = abi.decode(args, (address,uint64));
        require(account == buyer);
        uint64 balance = token == 0 ? 18e8 - spent + proceeds : existing + netBuy - sold;
        return abi.encode(balance, uint64(0), token == 0 ? 0 : basis);
    }

    function rejected(EavefiSequence.Strategy calldata s, bytes32 intent, bytes4 reason) private {
        try ENGINE.execute(s,intent) { revert("unexpected dispatch"); }
        catch (bytes memory err) { require(bytes4(err) == reason, "unexpected revert"); }
    }

    function run(EavefiSequence.Strategy calldata s, bytes calldata sig, uint64 paid, uint64 net,
        uint64 testBid, uint64 expectedTarget, uint64 previous, bool withdraw)
        external returns (bool dispatched, uint64 sellSize, uint64 sellPrice)
    {
        require(block.chainid == 998);
        height = 1;
        existing = previous;
        buyer = FACTORY.createSpotWallet(9000);
        EavefiSpotPairWalletV1 wallet = EavefiSpotPairWalletV1(buyer);
        require(s.stages[0].actions[0].hedge == buyer);
        require(FACTORY.walletFor(s.stages[1].actions[0].hedge) == buyer);
        bid = 90.003e8;
        ask = 133.99e8;
        bytes32 id = ENGINE.register(s, sig);
        bytes32 buy = ENGINE.orderIntent(id,0,0);
        bytes32 sell = ENGINE.orderIntent(id,1,0);
        rejected(s,sell,EavefiSequence.UnexpectedIntent.selector);
        require(ENGINE.execute(s,buy) == buy && ENGINE.isBuy(buy));
        require(FACTORY.orderWallet(buy) == buyer);
        rejected(s,sell,EavefiSequence.Blocked.selector);
        mustWait(buy);
        height++;
        netBuy = net;
        mustWait(buy); // HYPE donation without a USDC debit
        spent = paid;
        mustWait(buy); // debit without matching basis
        basis = paid;
        netBuy -= 1;
        mustWait(buy); // unexpected fee or partial credit
        netBuy = net;
        SpotRelay relay = new SpotRelay();
        relay.settle(FACTORY, buy);
        mustWait(buy);
        require(ENGINE.pending(id) == 0 && ENGINE.reservedRoyalty(buy) == 0);
        require(wallet.targetPrice() == expectedTarget && wallet.exitSize() == 11_000_000);
        bid = testBid;
        ask = bid + 1e6;
        if (withdraw) wallet.withdrawSpot(1105,1,1);
        bool tooSmall = uint256(bid) * wallet.exitSize() < 10e16;
        if (withdraw || tooSmall || bid < expectedTarget) {
            rejected(s,sell,(withdraw || tooSmall) ? EavefiSequence.Blocked.selector : EavefiSpotPairWalletV1.Denied.selector);
            require(ENGINE.pending(id) == 0 && ENGINE.reservedRoyalty(sell) == 0);
            require(wallet.openedIntent() == buy && FACTORY.orderWallet(sell) == address(0));
            return (false,0,0);
        }
        require(ENGINE.execute(s,sell) == sell && !ENGINE.isBuy(sell));
        require(FACTORY.orderWallet(sell) == buyer && wallet.openedIntent() == sell);
        require(ENGINE.pending(id) == sell && ENGINE.reservedRoyalty(sell) == 9000);
        rejected(s,sell,EavefiSequence.Blocked.selector);
        (,sellSize,sellPrice,,,,,) = ENGINE.receipts(sell);
        require(sellSize == 11_000_000 && sellPrice == testBid && wallet.exitSize() == 0);
        height++;
        sold = sellSize;
        uint64 gross = uint64(uint256(sellSize) * sellPrice / 1e8);
        mustWait(sell);
        proceeds = gross - uint64(uint256(gross) * 7 / 10000);
        proceeds++;
        mustWait(sell);
        proceeds--;
        relay.settle(FACTORY,sell);
        mustWait(sell);
        (EavefiSequence.State state,,,,,,,) = ENGINE.progress(id);
        require(state == EavefiSequence.State.Filled && ENGINE.reservedRoyalty(sell) == 0);
        require(ENGINE.pending(id) == 0 && wallet.beforeHype() == previous + net);
        (uint64 left,) = wallet.inventory();
        require(left == previous + net - sellSize);
        rejected(s,sell,EavefiSequence.Blocked.selector);
        return (true,sellSize,sellPrice);
    }
}

contract SpotTestToken {
    mapping(address => uint256) private spent;
    function decimals() external pure returns (uint8) { return 6; }
    function balanceOf(address a) external view returns (uint256) {
        return a == 0xea7Ea7f8363A8Dad0A5f7cfD0cc635e442397C77 ? spent[a] : 18000 - spent[a];
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        spent[from] += amount;
        spent[to] += amount;
        return true;
    }
}


contract SpotRelay {
    function settle(EavefiSpotPairFactoryV1 factory, bytes32 intent) external {
        require(factory.settleFromCore(intent) == intent);
    }
}
