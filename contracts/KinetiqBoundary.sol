// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiSequence} from "./EavefiSequence.sol";
import {EavefiOrderGate} from "./EavefiOrderGate.sol";

/// eavefi's internal requirements for the Elysium route, NOT a Kinetiq ABI.
/// Only the local test harness implements the hooks. A production implementation
/// must verify official binding, submission and final-fill proofs on the same chain.
abstract contract KinetiqBoundary is EavefiOrderGate {
    EavefiSequence public immutable sequence;
    address public immutable writer;
    bytes32 public immutable registrarId;

    struct Grant {
        bytes32 registrar;
        address agent;
        bytes32 approvalId; // unique across revocation and reauthorization
        uint64 validUntil;
    }
    struct Order {
        bytes32 strategy;
        bytes32 intent;
        bytes32 binding;
        address agent;
        bytes32 approvalId;
        address owner;
        address source;
        address hedge;
        uint64 coreBlock;
        uint8 asset;
        uint64 size;
        uint64 limit;
        uint64 maxUsd;
        uint64 expiry;
        uint8 leverage;
        uint64 budgetUsd;
        uint256 royalty; // token base units already reserved by EavefiSequence
    }
    struct Submission {
        bytes32 requestId;
        bytes32 commitment;
    }
    struct Result {
        bytes32 requestId;
        bytes32 commitment;
        bool finalized;
        uint64 filledSize;
        uint64 filledUsd;
    }

    mapping(bytes32 intent => Submission) public submissions;
    mapping(bytes32 requestId => bytes32 intent) public requestIntent;
    event OrderAccepted(bytes32 indexed intent, bytes32 indexed requestId, bytes32 commitment);

    // The sequence address must be precomputed: its constructor checks this adapter's code.
    constructor(EavefiSequence target, address coreWriter, bytes32 managedRegistrar) {
        // Elysium mainnet / testnet and the local integration harness.
        if (block.chainid != 99901 && block.chainid != 99801 && block.chainid != 31337)
            revert InvalidSubmission();
        if (address(target) == address(0) || coreWriter == address(0) || managedRegistrar == 0)
            revert InvalidSubmission();
        sequence = target;
        writer = coreWriter;
        registrarId = managedRegistrar;
    }

    function _sequence() internal view override returns (address) { return address(sequence); }

    // Verify account ownership, isolation, strategy limits, live delegation and
    // revocation using authoritative evidence. Never infer them from a user event.
    function _readAccount(address owner, address source, address hedge, uint8 asset)
        internal view virtual returns (Snapshot memory account, Grant memory grant);

    function inspect(address owner, address source, address hedge, uint8 asset)
        external view override returns (Snapshot memory account)
    {
        (account,) = _inspectGrant(owner, source, hedge, asset);
    }

    function _inspectGrant(address owner, address source, address hedge, uint8 asset)
        private view returns (Snapshot memory account, Grant memory grant)
    {
        (account, grant) = _readAccount(owner, source, hedge, asset);
        // A revoked grant must not prevent reading positions for releaseClosed.
        account.restrictedSignerApproved = account.restrictedSignerApproved &&
            grant.registrar == registrarId && grant.agent != address(0) &&
            grant.approvalId != 0 && grant.validUntil > block.timestamp;
        account.bindingId = account.restrictedSignerApproved
            ? keccak256(abi.encode(block.chainid, address(this), writer, owner, source, hedge, asset, grant))
            : bytes32(0);
    }

    function _queueIocSell(uint128 clientId, address hedge, uint8 asset, uint64 size,
        uint64 limit, uint64 maxUsd, uint64 expiry, uint8 leverage, uint64 budgetUsd,
        bytes32 accountHash) internal override
    {
        bytes32 intent = submittedIntent[clientId];
        bytes32 strategy = sequence.reserved(hedge);
        if (strategy == 0 || sequence.pending(strategy) != intent) revert InvalidSubmission();
        (,,,uint64 coreBlock,,address owner,address source,) = sequence.progress(strategy);
        // Require the full validated snapshot after the external fee token call.
        // A change of margin, limits, freshness, grant or authorization aborts the order.
        (Snapshot memory f, Grant memory g) = _inspectGrant(owner, source, hedge, asset);
        uint256 royalty = sequence.reservedRoyalty(intent);
        if (keccak256(abi.encode(f)) != accountHash || f.bindingId == 0 ||
            f.bindingId != sequence.registeredBinding(hedge) || royalty == 0 || royalty > f.royaltyBudget)
            revert InvalidSubmission();
        // Even queued work must not outlive the original authorization.
        if (g.validUntil < expiry) expiry = g.validUntil;
        Order memory order = Order(strategy, intent, f.bindingId, g.agent, g.approvalId, owner, source, hedge, coreBlock,
            asset, size, limit, maxUsd, expiry, leverage, budgetUsd, royalty);
        bytes32 commitment = keccak256(abi.encode(block.chainid, address(this), address(sequence),
            writer, registrarId, clientId, order));
        bytes32 requestId = _submit(clientId, order, commitment);
        if (requestId == 0 || requestIntent[requestId] != 0) revert InvalidSubmission();
        submissions[intent] = Submission(requestId, commitment);
        requestIntent[requestId] = intent;
        emit OrderAccepted(intent, requestId, commitment);
    }

    // Book this hedge's fee budget, enforce caps and expiry at the venue and
    // return a unique authenticated acknowledgement from the pinned writer.
    // An EVM log or a successful low-level call alone is not an acknowledgement.
    function _submit(uint128 clientId, Order memory order, bytes32 commitment)
        internal virtual returns (bytes32 requestId);

    // Prove cumulative final totals against the ORIGINAL order even if the user
    // has since revoked the grant. Do not accept a keeper-supplied hash as proof.
    function _readResult(bytes32 requestId) internal view virtual returns (Result memory);

    function terminalResult(bytes32 intent) external view override returns (bytes32, bool, uint64, uint64) {
        Submission memory sub = submissions[intent];
        if (sub.requestId == 0) revert InvalidSubmission();
        Result memory r = _readResult(sub.requestId);
        if (!r.finalized || r.requestId != sub.requestId || r.commitment != sub.commitment)
            revert InvalidSubmission();
        return (intent, true, r.filledSize, r.filledUsd);
    }

    // The concrete receiver authenticates the official callback before invoking
    // this hook. It carries no amounts and cannot bypass permissionless recovery.
    function _notify(bytes32 requestId) internal {
        bytes32 intent = requestIntent[requestId];
        if (intent == 0) revert InvalidSubmission();
        sequence.reconcile(intent);
    }
}
