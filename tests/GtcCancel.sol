// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import {EavefiSpotGtcV1, EavefiGtcWalletV1} from "../contracts/testnet/EavefiSpotGtcV1.sol";
import {IEaveRead} from "../contracts/IEaveRead.sol";

// Testnet eth_call only. Drive price and Core balances independently of the EVM transactions.
contract GtcProbe {
    EavefiSpotGtcV1 constant G = EavefiSpotGtcV1(0x6381B4Ce775601D69D2E00Ea4913C34540f16317);
    uint64 height;
    uint64 price;
    uint64 held;
    uint64 total;
    uint64 proceeds;
    address wallet;

    function readFor(address, uint8[4] calldata) external view returns (IEaveRead.MarketSnapshot memory book) {
        book.markets[2].bid = price;
    }

    function core(address endpoint, bytes calldata args) external view returns (bytes memory) {
        if (endpoint == address(0x809)) return abi.encode(height);
        if (endpoint == address(0x810)) return abi.encode(true);
        require(endpoint == address(0x801));
        (address account, uint64 token) = abi.decode(args,(address,uint64));
        require(account == wallet);
        return abi.encode(token == 0 ? proceeds : total, token == 0 ? 0 : held, uint64(0));
    }

    function run() external returns (bool) {
        require(block.chainid == 998);
        height = 1;
        total = 8_000_000;
        GtcProvider provider = new GtcProvider();
        EavefiSpotGtcV1.Policy memory policy = EavefiSpotGtcV1.Policy(
            false,160e8,total,90e8,true,80e8,false,uint64(block.timestamp+600),address(provider));
        bytes32 id = G.register(policy,1);
        (,EavefiGtcWalletV1 child,,,,,,,) = G.orders(id);
        wallet = address(child);
        price = 90e8;
        provider.place(G,id);
        require(G.reservedRoyalty(id)==6400);
        height++;
        held = total;
        price = 80e8+1;
        require(!provider.cancel(G,id));
        price = 80e8;
        (bool bypass,) = address(G).call(abi.encodeCall(G.cancelOrder,(id)));
        require(!bypass && !provider.manual(G,id));
        require(provider.cancel(G,id));
        require(!provider.cancel(G,id));
        height++;
        (bool early,) = address(G).call(abi.encodeCall(G.confirm,(id,0,0)));
        require(!early && G.reservedRoyalty(id)==6400);
        held = 0;
        total = 4_000_000;
        proceeds = 639_744_000; // 0.04 at 160, less 4 bp
        (bool noFill,) = address(G).call(abi.encodeCall(G.confirm,(id,0,0)));
        require(!noFill);
        G.confirm(id,4_000_000,640_000_000);
        require(G.reservedRoyalty(id)==0 && G.claimable(address(this))==3200);
        require(G.claimable(address(provider))==960 && !provider.cancel(G,id));
        return true;
    }
}

contract GtcProvider {
    function place(EavefiSpotGtcV1 g, bytes32 id) external { g.place(id); }
    function cancel(EavefiSpotGtcV1 g, bytes32 id) external returns (bool ok) {
        (ok,) = address(g).call(abi.encodeCall(g.cancelOrder,(id)));
    }
    function manual(EavefiSpotGtcV1 g, bytes32 id) external returns (bool ok) {
        (ok,) = address(g).call(abi.encodeCall(g.cancelNow,(id)));
    }
}

contract GtcFeeFixture {
    mapping(address => uint256) private spent;
    function balanceOf(address a) external view returns (uint256) {
        return a == 0x6381B4Ce775601D69D2E00Ea4913C34540f16317 ? spent[a] : 6400-spent[a];
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        spent[from]+=amount;
        spent[to]+=amount;
        return true;
    }
}
