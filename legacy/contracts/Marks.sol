// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

// Executed as a contract-creation eth_call on HyperEVM testnet. No deployment.
// Index & precision bindings are checked against testnet metadata by the client.
contract MajorMarks {
    function read(address target, bytes memory data) private view returns (uint64 v) {
        (bool ok, bytes memory out) = target.staticcall{gas: 65000}(data);
        require(ok && out.length == 32, "missing feed");
        v = abi.decode(out, (uint64));
        require(v > 0, "zero mark");
    }
    constructor() {
        require(block.chainid == 998, "HyperEVM testnet only");
        uint32[4] memory ids = [uint32(3), 4, 135, 0]; // BTC ETH HYPE SOL
        uint64[4] memory scale = [uint64(1e7), 1e6, 1e4, 1e4];
        uint64[4] memory v;
        for (uint256 i; i < 4; ++i) v[i] = read(address(0x0806), abi.encode(ids[i])) * scale[i];
        uint64 core = read(address(0x0809), "");
        bytes memory out = abi.encode(block.chainid, block.number, block.timestamp, core, v);
        assembly ("memory-safe") {
            return(add(out, 32), mload(out))
        }
    }
}

interface IMarks {
    // Ordered BTC, ETH, HYPE, SOL. USD per token x 1e8. Never supplied by the keeper.
    function marks() external view returns (uint64[4] memory prices, uint64 observed, uint64 sequence);
}
