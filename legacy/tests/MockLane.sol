// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "../contracts/Hedge.sol";
contract MockLane is ITestLane {
    Snapshot private data;
    uint256 public count;
    uint256 public limit;
    bool public reverting;
    function set(Snapshot calldata next) external {data = next;}
    function fail(bool value) external {reverting = value;}
    function readHype(address,address,address) external view returns (Snapshot memory){return data;}
    function requestHypeIocSell(bytes32,address,uint256,uint256 price,uint256,uint256) external {
        require(!reverting);
        count++;
        limit=price;
    }
    function receipt(Hedge h,bytes32 id,uint256 size) external {h.settle(id,size);}
}
