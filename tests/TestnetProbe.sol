// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {HyperEVMRead} from "../contracts/HyperEVMRead.sol";
import {IEaveRead} from "../contracts/IEaveRead.sol";
import {EavefiSequence} from "../contracts/EavefiSequence.sol";
import {IEavefiBoundary} from "../contracts/IEavefiBoundary.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

// No account data, approvals, funding or orders. Any attempt to use an adapter fails.
contract NoExecution {
    fallback() external { revert(); }
}

// Creation eth_call only. Exercise the real constructors and code in one transient state.
contract TestnetProbe {
    constructor(address source, IERC20Metadata usdc) {
        require(block.chainid == 998 && usdc.decimals() == 6);
        HyperEVMRead reader = new HyperEVMRead();
        IEavefiBoundary disabled = IEavefiBoundary(address(new NoExecution()));
        EavefiSequence sequence = new EavefiSequence(reader, disabled, address(disabled), usdc);
        require(address(sequence.reader()) == address(reader) && address(sequence.feeToken()) == address(usdc));
        (uint256 protocol, uint256 trigger) = sequence.royaltyAmounts(10e8);
        require(protocol == 3500 && trigger == 1500);
        // BTC mark condition and HYPE market, bid and available spot for a THEN.
        uint256 start = gasleft();
        IEaveRead.MarketSnapshot memory sample = reader.readFor(source, [uint8(1), 0, 11, 0]);
        uint256 readGas = start - gasleft();
        bytes memory result = abi.encode(
            block.number, block.timestamp, sample, readGas, protocol, trigger,
            address(reader).codehash, address(sequence).code.length
        );
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }
}
