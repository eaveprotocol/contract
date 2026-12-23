// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Account, order and settlement checks required by EavefiSequence.
/// @dev Keep collateral and withdrawal control in the user's own HyperCore account.
/// Contract-owned HyperCore accounts that would hold user margin remain out of scope.
/// Before enabling live orders, verify Kinetiq Managed Signer supports revocable,
/// trade-only delegation and enforces the user's signed strategy limits.
/// The execution adapter must independently prove account permissions and settle orders.
/// Account checks and market data must refer to the same HyperCore block.
/// Price, size and USD values use 1e8. Funding is in percentage points.
interface IEavefiBoundary {
    struct Snapshot {
        uint64 sequence;
        uint64 observed;
        uint64 margin;
        bool complete;
        bool ownedAndLinked;
        bool isolatedAndEmpty;
        // Actual isolated leverage and the currently permitted notional at its tier.
        uint8 leverage;
        uint64 maxNotionalAtLeverage;
        // Firm venue upper bound per unit for this asset, in 1e8 USD. Zero if unavailable.
        // The adapter must be able to enforce the resulting order cap at matching time.
        uint64 maxFillPrice;
        bool restrictedSignerApproved;
        // Maximum adapter funds authorized for this hedge, in fee token base units.
        uint256 royaltyBudget;
        // Stable identity of the verified delegation, not a mutable snapshot hash.
        bytes32 bindingId;
    }

    // Complete + isolatedAndEmpty must prove no position or open order on the exact
    // hedge even after unlinking. Unavailable data must always set complete=false.
    function inspect(address owner, address source, address hedge, uint8 asset) external view returns (Snapshot memory);

    // A missed callback can be recovered only from a verified, final order record.
    // No timeout or empty response can establish a zero fill.
    function terminalResult(bytes32 intent) external view returns (
        bytes32 verifiedIntent, bool finalized, uint64 actual, uint64 notionalUsd
    );

    // The adapter must permanently bind the low 128 bits of the intent to that full
    // intent before dispatch, reject reuse/collisions and reconcile by this venue ID.
    function submittedIntent(uint128 clientId) external view returns (bytes32);

    // The adapter MUST enforce isolated leverage, price, expiry and maximum notional at the venue,
    // and book the authorized hedge budget for this intent when accepting the order.
    // accountHash commits to the complete validated pre-reservation Snapshot.
    function requestIocSell(bytes32 intent, address hedge, uint8 asset, uint64 size,
        uint64 limit, uint64 maxUsd, uint64 expiry, uint8 leverage, uint64 budgetUsd,
        bytes32 accountHash) external;
}
