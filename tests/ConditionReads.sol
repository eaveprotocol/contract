// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IEaveRead, ReadFields} from "../contracts/IEaveRead.sol";
import {HyperEVMRead} from "../contracts/HyperEVMRead.sol";
import {EavefiSequence} from "../contracts/EavefiSequence.sol";
import {IEavefiBoundary} from "../contracts/IEavefiBoundary.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

// Expose the production predicate evaluator only on this test harness.
contract ConditionHarness is EavefiSequence {
    constructor(IEaveRead marketReader, IERC20Metadata token)
        EavefiSequence(marketReader, IEavefiBoundary(address(marketReader)), address(marketReader), token) {}

    function evaluate(Stage calldata stage, IEaveRead.MarketSnapshot calldata frame) external pure {
        checkConditions(stage, frame);
    }
}

// A creation eth_call returns the prices and results from a single L1Read observation.
contract ConditionReads {
    constructor() {
        require(block.chainid == 998);
        HyperEVMRead reader = new HyperEVMRead();
        uint8 mask = ReadFields.MARK | ReadFields.BID | ReadFields.FUNDING | ReadFields.SPREAD;
        IEaveRead.MarketSnapshot memory frame = reader.readFor(address(0), [mask, mask, mask, mask]);

        // The reader has no order methods. Only the fee token's decimals are queried.
        ConditionHarness sequence = new ConditionHarness(
            reader,
            IERC20Metadata(0x2B3370eE501B4a559b57D449569354196457D8Ab)
        );
        bytes memory outcomes = new bytes(170 + 16 + 4 + 8);
        uint256 index;
        EavefiSequence.Stage memory stage;
        stage.actions = new EavefiSequence.Action[](0);

        // All truth assignments for lengths 1..4. Every legacy OR encoding must fail.
        for (uint8 length = 1; length <= 4; ++length) {
            stage.conditions = new EavefiSequence.Condition[](length);
            for (uint256 joins; joins < 1 << (length - 1); ++joins) {
                for (uint256 values; values < 1 << length; ++values) {
                    for (uint8 i; i < length; ++i) {
                        uint8 op = i == 0 ? 0 : 1 + uint8((joins >> (i - 1)) & 1);
                        bool above = i % 2 == 0;
                        int64 price = int64(above ? frame.markets[i].mark : frame.markets[i].bid);
                        bool hit = (values >> i) & 1 == 1;
                        int64 threshold = hit == above ? price - 1 : price + 1;
                        stage.conditions[i] = EavefiSequence.Condition(op, i, i % 2, above, threshold);
                    }
                    outcomes[index++] = evaluate(sequence, stage, frame);
                }
            }
        }

        // Exact equality for both comparators on every mark and bid.
        stage.conditions = new EavefiSequence.Condition[](1);
        for (uint8 i; i < 4; ++i) {
            for (uint8 field; field < 2; ++field) {
                int64 price = int64(field == 0 ? frame.markets[i].mark : frame.markets[i].bid);
                stage.conditions[0] = EavefiSequence.Condition(0, i, field, true, price);
                outcomes[index++] = evaluate(sequence, stage, frame);
                stage.conditions[0].above = false;
                outcomes[index++] = evaluate(sequence, stage, frame);
            }
        }

        // Missing funding would pass >= 0 if treated as zero. Test both IF and AND.
        EavefiSequence.Condition memory missing = EavefiSequence.Condition(0, 2, 2, true, 0);
        EavefiSequence.Condition memory hitBtc = EavefiSequence.Condition(0, 0, 0, true, int64(frame.markets[0].mark));
        stage.conditions[0] = missing;
        outcomes[index++] = evaluate(sequence, stage, frame);
        stage.conditions = new EavefiSequence.Condition[](2);
        stage.conditions[0] = hitBtc;
        stage.conditions[1] = missing;
        stage.conditions[1].join = 1;
        outcomes[index++] = evaluate(sequence, stage, frame);
        stage.conditions[0] = missing;
        stage.conditions[0].join = 0;
        stage.conditions[1] = hitBtc;
        stage.conditions[1].join = 1;
        outcomes[index++] = evaluate(sequence, stage, frame);
        stage.conditions = new EavefiSequence.Condition[](0);
        outcomes[index++] = evaluate(sequence, stage, frame);

        // For each live book the smallest passing E8 maximum must pass, one unit less must fail.
        stage.conditions = new EavefiSequence.Condition[](2);
        stage.conditions[0] = EavefiSequence.Condition(0, 0, 0, true, int64(frame.markets[0].mark));
        for (uint8 i; i < 4; ++i) {
            uint256 bid = frame.markets[i].bid;
            uint256 ask = frame.markets[i].ask;
            uint256 limit = ((ask - bid) * 200e8 + ask + bid - 1) / (ask + bid);
            stage.conditions[1] = EavefiSequence.Condition(1, i, 3, false, int64(uint64(limit)));
            outcomes[index++] = evaluate(sequence, stage, frame);
            stage.conditions[1].value--;
            outcomes[index++] = evaluate(sequence, stage, frame);
        }

        require(index == outcomes.length);
        bytes memory result = abi.encode(block.number, block.timestamp, frame, outcomes);
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }

    function evaluate(ConditionHarness sequence, EavefiSequence.Stage memory stage,
        IEaveRead.MarketSnapshot memory frame) private pure returns (bytes1)
    {
        try sequence.evaluate(stage, frame) {
            return 0x01;
        } catch (bytes memory reason) {
            require(reason.length == 4 && bytes4(reason) == EavefiSequence.Blocked.selector);
            return 0x00;
        }
    }
}

// Testnet creation eth_call only. Read the deployed engine's reader, minimum and fee token.
// A set bit means the stage's predicates hold in this frame, not that an order was submitted.
contract StageReads {
    constructor(EavefiSequence engine, address source, EavefiSequence.Stage[] memory stages) {
        require(block.chainid == 998 && stages.length == 3);
        IEaveRead reader = engine.reader();
        uint8 mask = ReadFields.MARK | ReadFields.BID | ReadFields.SPOT | ReadFields.SPREAD;
        IEaveRead.MarketSnapshot memory frame = reader.readFor(source, [uint8(0), 0, mask, 0]);
        ConditionHarness evaluator = new ConditionHarness(reader, engine.feeToken());
        uint8 hits;
        for (uint8 i; i < 3; ++i) {
            try evaluator.evaluate(stages[i], frame) {
                hits |= uint8(1 << i);
            } catch (bytes memory reason) {
                require(reason.length == 4 && bytes4(reason) == EavefiSequence.Blocked.selector);
            }
        }
        bytes memory result = abi.encode(block.number, frame, engine.MIN_ORDER_USD(), hits);
        assembly ("memory-safe") {
            return(add(result, 32), mload(result))
        }
    }
}
