// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEavefiBoundary} from "./IEavefiBoundary.sol";

/// Adapter entry point. A concrete implementation must pin its sequence and
/// submit with the supplied client ID. Hooks must not expose a second order path.
abstract contract EavefiIntentGate is IEavefiBoundary {
    mapping(uint128 => bytes32) public submittedIntent;
    error InvalidSubmission();

    function _sequence() internal view virtual returns (address);
    function _bindOrder(bytes32 intent, uint64 expiry) internal returns (uint128 clientId) {
        clientId = uint128(uint256(intent));
        if (msg.sender != _sequence() || clientId == 0 || submittedIntent[clientId] != 0 ||
            block.timestamp >= expiry) revert InvalidSubmission();
        // This binding must survive settlement, cancellation and any later retry.
        submittedIntent[clientId] = intent;
    }
}

abstract contract EavefiOrderGate is EavefiIntentGate {
    function _queueIocSell(uint128 clientId, address hedge, uint8 asset, uint64 size,
        uint64 limit, uint64 maxUsd, uint64 expiry, uint8 leverage, uint64 budgetUsd,
        bytes32 accountHash) internal virtual;

    function requestIocSell(bytes32 intent, address hedge, uint8 asset, uint64 size,
        uint64 limit, uint64 maxUsd, uint64 expiry, uint8 leverage, uint64 budgetUsd,
        bytes32 accountHash) external {
        uint128 clientId = _bindOrder(intent, expiry);
        _queueIocSell(clientId, hedge, asset, size, limit, maxUsd, expiry, leverage, budgetUsd, accountHash);
    }
}
