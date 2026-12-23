// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiSequence} from "../contracts/EavefiSequence.sol";
import {IEavefiBoundary} from "../contracts/IEavefiBoundary.sol";
import {KinetiqBoundary} from "../contracts/KinetiqBoundary.sol";

/// Local inputs and simulated receipts. None of these methods represent a provider API.
contract MockKinetiq {
    KinetiqBoundary.Grant private grant;
    mapping(bytes32 => KinetiqBoundary.Result) private records;
    bytes32 public nextRequest;
    address public receiver;
    uint256 public requests;
    bytes32 public lastCommitment;
    KinetiqBoundary.Order private order;
    constructor() { require(block.chainid == 31337); }

    function pinAdapter() external {
        require(receiver == address(0));
        receiver = msg.sender;
    }
    function configure(KinetiqBoundary.Grant calldata g, bytes32 request) external {
        grant = g;
        nextRequest = request;
    }
    function authorization() external view returns (KinetiqBoundary.Grant memory) { return grant; }
    function receiveOrder(uint128 clientId, KinetiqBoundary.Order calldata o, bytes32 commitment)
        external returns (bytes32)
    {
        require(msg.sender == receiver && clientId == uint128(uint256(o.intent)));
        ++requests;
        lastCommitment = commitment;
        order = o;
        return nextRequest;
    }
    function lastOrder() external view returns (KinetiqBoundary.Order memory) { return order; }
    function record(bytes32 request, KinetiqBoundary.Result calldata result) external { records[request] = result; }
    function read(bytes32 request) external view returns (KinetiqBoundary.Result memory) { return records[request]; }
    function notify(KinetiqFixture target, bytes32 request) external { target.notify(request); }
}

contract KinetiqFixture is KinetiqBoundary {
    mapping(address => uint256) public booked;

    constructor(EavefiSequence q, address mock, bytes32 registrar) KinetiqBoundary(q, mock, registrar) {
        require(block.chainid == 31337);
        MockKinetiq(mock).pinAdapter();
    }
    bool public changeDuringSubmission;
    function changeMargin(bool enabled) external { changeDuringSubmission = enabled; }
    function approveFees() external { sequence.feeToken().approve(address(sequence), type(uint256).max); }
    function _readAccount(address owner, address source, address hedge, uint8 asset)
        internal view override returns (Snapshot memory account, Grant memory grant)
    {
        account = IEavefiBoundary(address(sequence.reader())).inspect(owner,source,hedge,asset);
        grant = MockKinetiq(writer).authorization();
        if (changeDuringSubmission && sequence.pending(sequence.reserved(hedge)) != 0) account.margin = 0;
    }
    function _submit(uint128 clientId, Order memory o, bytes32 commitment) internal override returns (bytes32) {
        booked[o.hedge] += o.royalty;
        return MockKinetiq(writer).receiveOrder(clientId,o,commitment);
    }
    function _readResult(bytes32 request) internal view override returns (Result memory) {
        return MockKinetiq(writer).read(request);
    }
    function notify(bytes32 request) external {
        require(msg.sender == writer);
        _notify(request);
    }
}
