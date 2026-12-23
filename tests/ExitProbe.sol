// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiHedgeWalletV1, EavefiCoreHedgeV1} from "../contracts/testnet/EavefiCoreHedgeV1.sol";

contract OtherCaller {
    function invoke(address wallet, bytes calldata data) external returns (bool ok) {
        (ok,) = wallet.call(data);
    }
}

// Used ONLY as a temporary eth_call code override on the project's active 998 test wallet.
// The probe compiler redirects only the position read to the caller below. Real mark,
// BBO, user activation, block height and CoreWriter calls stay on HyperEVM testnet.
contract ExitProbe {
    uint64 private entry;
    bool private long;

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(long ? int64(100) : int64(-100), entry, int64(0), uint32(10), true);
    }

    function runLong() external returns (uint64 closes, uint64 revision) {
        require(block.chainid == 998);
        long = true;
        EavefiHedgeWalletV1 w = new EavefiHedgeWalletV1(address(this));
        OtherCaller other = new OtherCaller();
        w.openLong(bytes32(uint256(2)), 1e8, 1_000e8);
        require(w.isLong());
        uint64 expiry = uint64(block.timestamp + 90);
        (bool ok, bytes memory data) = address(0x806).staticcall(abi.encode(uint32(135)));
        require(ok);
        uint64 mark = abi.decode(data, (uint64)) * 10000;
        (ok, data) = address(0x80e).staticcall(abi.encode(uint32(135)));
        require(ok);
        (uint64 bid,) = abi.decode(data, (uint64,uint64));
        bid *= 10000;
        uint64 low = ((bid < mark ? bid : mark) / 2e8) * 1e8;
        uint64 high = (mark / 1e8 + 1) * 1e8;
        require(low > 1e8);
        entry = mark / 100;
        require(!other.invoke(address(w),abi.encodeCall(w.closeLong,(1e8,low,0,expiry))));
        (ok,) = address(w).call(abi.encodeCall(w.closeShort,(1e8,low,0,expiry)));
        require(!ok);
        (ok,) = address(w).call(abi.encodeCall(w.setExit,(low,high,high,expiry,address(0),0)));
        require(!ok);
        (ok,) = address(w).call(abi.encodeCall(w.setExit,(high,low,low+1e8,expiry,address(0),0)));
        require(!ok);
        entry = (low-1e8)/100;
        w.setExit(low,0,0,expiry,address(0),0);
        require(other.invoke(address(w),abi.encodeCall(w.executeExit,(1))));
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(1))));
        entry = (high+1e8)/100;
        w.setExit(0,high,low,expiry,address(this),2);
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(3))));
        w.executeExit(3);
        w.closeLong(5e7,low,2,expiry);
        return (w.closeCount(),w.exitRevision());
    }

    function run() external returns (uint64 mark, uint64 ask, uint64 closes, uint64 revision) {
        require(block.chainid == 998);
        EavefiHedgeWalletV1 w = new EavefiHedgeWalletV1(address(this));
        OtherCaller other = new OtherCaller();
        w.openShort(bytes32(uint256(1)), 1e8, 1e8);
        uint64 expiry = uint64(block.timestamp + 90);
        (bool ok, bytes memory data) = address(0x806).staticcall(abi.encode(uint32(135)));
        require(ok);
        mark = abi.decode(data, (uint64)) * 10000;
        (ok, data) = address(0x80e).staticcall(abi.encode(uint32(135)));
        require(ok);
        (,ask) = abi.decode(data, (uint64,uint64));
        ask *= 10000;
        uint64 high = ((ask > mark ? ask : mark) / 1e8 + 1) * 1e8;
        uint64 low = (mark / 2e8) * 1e8;
        require(low > 1e8);

        entry = mark / 100;
        uint64 end = uint64(block.timestamp + 30 days);
        (ok,) = address(w).call(abi.encodeCall(w.setExit,(low,high,high,end+1,address(0),0)));
        require(!ok && w.exitRevision()==0);
        w.setExit(low, high, high, end, address(0), 0);
        require(!other.invoke(address(w),abi.encodeCall(w.cancelExit,(1))));
        require(!other.invoke(address(w),abi.encodeCall(w.setExit,(low,high,high,expiry,address(0),1))));
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(1))));
        w.cancelExit(1);
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(1))));

        entry = (high + 1e8) / 100;
        w.setExit(high,0,0,expiry,address(1),2);
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(3))));
        w.setExit(high,high+2e8,high+2e8,expiry,address(0),3);
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(3))));
        require(other.invoke(address(w),abi.encodeCall(w.executeExit,(4))));
        require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(4))));
        (,,,uint64 cleared,) = w.exitOrder();
        require(cleared == 0 && w.closeCount() == 1);

        entry = (low - 1e8) / 100;
        w.setExit(0,low,low,expiry,address(0),5);
        if (ask > low) require(!other.invoke(address(w),abi.encodeCall(w.executeExit,(6))));
        w.setExit(0,low,high,expiry,address(other),6);
        require(other.invoke(address(w),abi.encodeCall(w.executeExit,(7))));
        w.setExit(0,low,high,expiry,address(0),8);
        (ok,) = address(w).call(abi.encodeCall(w.closeShort,(1e8,high,2,expiry)));
        require(!ok);
        (ok,) = address(w).call(abi.encodeCall(w.closeWithExit,(1e8,high,2,expiry,8)));
        require(!ok);
        w.closeWithExit(5e7,high,2,expiry,9);
        (,,,cleared,) = w.exitOrder();
        require(cleared == 0 && w.closeCount() == 3 && w.exitRevision() == 10);
        return (mark,ask,w.closeCount(),w.exitRevision());
    }
}

// Exercise the exact hook shared by registration and replacement without
// signing a policy or creating live orders. Runtime used only by eth_call.
contract RegistrationExpiryProbe is EavefiCoreHedgeV1 {
    constructor() EavefiCoreHedgeV1(address(1)) {}

    function record(Strategy calldata strategy) external {
        require(msg.sender == address(this));
        _recordRegistration(bytes32(uint256(1)), strategy);
    }

    function checkExpiry() external returns (bool) {
        Strategy memory s;
        s.expiry = uint64(block.timestamp + 30 days);
        s.stages = new Stage[](0);
        this.record(s);
        ++s.expiry;
        try this.record(s) { return false; }
        catch (bytes memory reason) { return bytes4(reason)==Blocked.selector; }
    }
}
