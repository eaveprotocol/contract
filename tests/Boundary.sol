// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {EavefiSequence} from "../contracts/EavefiSequence.sol";
import {EavefiOrderGate} from "../contracts/EavefiOrderGate.sol";
import {IEaveRead, ReadFields} from "../contracts/IEaveRead.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract QuoteToken is ERC20 {
    uint8 private immutable digits;
    constructor(address adapter, uint8 tokenDecimals) ERC20("Test USD", "TUSD") {
        digits = tokenDecimals;
        require(block.chainid == 31337);
        _mint(adapter, 1_000_000 * 10 ** uint256(digits));
    }
    bool private paused;
    bool private taxed;
    function configureTransfers(bool pause, bool tax) external { paused = pause; taxed = tax; }
    function _update(address from, address to, uint256 value) internal override {
        require(!paused);
        if (taxed && value != 0) {
            super._update(from, address(0), 1);
            --value;
        }
        super._update(from, to, value);
    }
    function decimals() public view override returns (uint8) { return digits; }
}

contract TriggerRelay {
    address private immutable operator;
    constructor() {
        require(block.chainid == 31337);
        operator = msg.sender;
    }
    function execute(EavefiSequence target, EavefiSequence.Strategy calldata strategy, bytes32 intent) external {
        require(msg.sender == operator);
        target.execute(strategy, intent);
    }
    function claim(EavefiSequence target) external {
        require(msg.sender == operator);
        target.claimRoyalty();
    }
}

contract Boundary is EavefiOrderGate, IEaveRead {
    MarketSnapshot private market;
    Snapshot private data;
    uint public requests;
    address public target;
    bytes32 public last;
    uint public size;
    uint public price;
    uint8 public asset;
    uint8 public leverage;
    uint64 public orderLimit;
    uint64 public budgetUsd;
    mapping(address => mapping(uint8 => uint8)) private leverageFor;
    address public hedge;
    bool public failing;
    address public unavailable;
    bool public skipRecording;
    function setSkipRecording(bool value) external { skipRecording = value; }
    function setCollision(uint128 clientId, bytes32 other) external { submittedIntent[clientId] = other; }
    bytes32 private terminal;
    bool private finalized;
    uint64 private finalSize;
    uint64 private finalUsd;
    constructor() {require(block.chainid==31337);}
    function configure(address destination,Snapshot calldata s,MarketSnapshot calldata prices,bool fail) external {
        market = prices;
        data = s;
        target = destination;
        failing = fail;
    }
    function read(address) external view returns(MarketSnapshot memory) {return market;}
    function readFor(address, uint8[4] calldata fields) external view returns (MarketSnapshot memory result) {
        result.sequence = market.sequence;
        result.observed = market.observed;
        for (uint256 i; i < fields.length; ++i) {
            if (fields[i] == 0) continue;
            result.markets[i] = market.markets[i];
            if ((fields[i] & ReadFields.SPREAD) == 0) result.markets[i].ask = 0;
        }
    }
    function blockInspection(address account) external { unavailable = account; }
    function setLeverage(address account, uint8 symbol, uint8 multiple) external {
        leverageFor[account][symbol] = multiple;
    }
    function inspect(address,address,address account,uint8 symbol) external view returns(Snapshot memory result) {
        require(account != unavailable);
        result = data;
        // Fixture only. A live adapter must return a genuine enforceable bound.
        if (result.maxFillPrice == type(uint64).max) {
            Book memory b = market.markets[symbol];
            uint64 higher = b.mark > b.bid ? b.mark : b.bid;
            result.maxFillPrice = uint64(uint256(higher) * 101 / 100);
        }
        uint8 multiple = leverageFor[account][symbol];
        if (multiple != 0) result.leverage = multiple;
    }
    function recordResult(bytes32 intent, bool confirmed, uint64 actual, uint64 usd) public {
        terminal = intent;
        finalized = confirmed;
        finalSize = actual;
        finalUsd = usd;
    }
    function terminalResult(bytes32) external view returns(bytes32, bool, uint64, uint64) {
        return (terminal,finalized,finalSize,finalUsd);
    }
    function cover(bytes32 id) external { EavefiSequence(target).coverRoyaltyShortfall(id); }
    function reclaim(uint256 amount) external { EavefiSequence(target).withdrawAvailable(amount); }
    function _sequence() internal view override returns (address) { return target; }
    function _queueIocSell(uint128 clientId,address account,uint8 symbol,uint64 amount,uint64 limit,uint64 maxUsd,uint64,
        uint8 multiple,uint64 budget,bytes32) internal override {
        require(!failing);
        bytes32 id = submittedIntent[clientId];
        // Simulate a broken adapter that loses the required acknowledgement.
        if (skipRecording) delete submittedIntent[clientId];
        (uint256 protocol, uint256 reward) = EavefiSequence(target).royaltyAmounts(maxUsd);
        require(EavefiSequence(target).reservedRoyalty(id) == protocol + reward);
        leverage=multiple;
        orderLimit=maxUsd;
        budgetUsd=budget;
        requests++;
        last=id;
        size=amount;
        price=limit;
        asset=symbol;
        hedge=account;
    }
    function approveFees(QuoteToken token, address spender, uint256 amount) external {
        token.approve(spender, amount);
    }
    function deliver(bytes32 id, uint64 actual, uint64 notionalUsd) external {
        EavefiSequence(target).settle(id, actual, notionalUsd);
    }
    function finalizeAndDeliver(bytes32 id, uint64 actual, uint64 notionalUsd) external {
        recordResult(id, true, actual, notionalUsd);
        EavefiSequence(target).settle(id, actual, notionalUsd);
    }
}
