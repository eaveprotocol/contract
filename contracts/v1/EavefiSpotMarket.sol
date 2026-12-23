// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {HyperEVMRead} from "../HyperEVMRead.sol";
import {IEavefiCoreWriterV1} from "../EavefiCoreWalletV1.sol";

uint256 constant MAX_V1_DURATION = 30 days;
function hypeToken() view returns (uint64) { return block.chainid == 999 ? 150 : 1105; }
function spotPair() view returns (uint32) { return block.chainid == 999 ? 107 : 1035; }
function spotAsset() view returns (uint32) { return 10_000 + spotPair(); }
IEavefiCoreWriterV1 constant CORE = IEavefiCoreWriterV1(0x3333333333333333333333333333333333333333);

library SpotCore {
    error InvalidRead(address endpoint);

    function read(address endpoint, bytes memory args, uint256 length) internal view returns (bytes memory raw) {
        bool ok;
        (ok, raw) = endpoint.staticcall{gas: 300_000}(args);
        if ((block.chainid != 998 && block.chainid != 999) || !ok || raw.length == 0 || (length != 0 && raw.length != length))
            revert InvalidRead(endpoint);
    }

    function height() internal view returns (uint64 h) {
        h = abi.decode(read(address(0x809), "", 32), (uint64));
        if (h == 0) revert InvalidRead(address(0x809));
    }

    function active(address account) internal view returns (bool) {
        return abi.decode(read(address(0x810), abi.encode(account), 32), (bool));
    }

}

/// One immutable Core account per strategy. The factory has no generic execution path.
contract EavefiSpotAccount {
    address public immutable owner;
    address public immutable factory;
    error Denied();

    constructor(address account,address controller) {
        owner = account;
        factory = controller;
    }

    function inventory(uint64 token) public view returns (uint64 total, uint64 held, uint64 basis) {
        (total,held,basis) = abi.decode(SpotCore.read(address(0x801),abi.encode(address(this),token),96),
            (uint64,uint64,uint64));
        if (held > total) revert Denied();
    }

    function place(bool buy, uint64 price, uint64 size, bool ioc, uint128 cloid) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(spotAsset(),buy,price,size,false,ioc ? uint8(3) : uint8(2),cloid)));
    }

    function cancel(uint128 cloid) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"0100000b",abi.encode(spotAsset(),cloid)));
    }

    function send(address recipient, uint64 token, uint64 amount) external {
        if (msg.sender != factory || address(CORE).code.length == 0) revert Denied();
        CORE.sendRawAction(abi.encodePacked(hex"01000006",abi.encode(recipient,token,amount)));
    }
}

/// The market has no authority over customer funds or orders. A change in
/// treasury applies only to new orders and requires recipient acceptance.
abstract contract SpendMath {
    uint64 internal constant LOT=1e6;
    error Blocked();
    function split(uint64 spent) public pure returns (uint64 protocol, uint64 reward) {
        protocol = uint64(uint256(spent) * 350 / 1_000_000);
        reward = uint64(uint256(spent) * 150 / 1_000_000);
    }

}

contract EavefiSpotMarket is Ownable2Step, SpendMath {
    /// Max executable lots under an inclusive spend budget. Both shares round down
    /// independently. Check the next lot too, in case those floors make it affordable.
    function quote(bool buy,uint64 price,uint64 budget)
        public pure returns (uint64 size,uint64 spend,uint64 protocol,uint64 reward)
    {
        if (price == 0 || budget == 0) revert Blocked();
        uint256 tick = 100;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        if (price % tick != 0) revert Blocked();
        uint256 unit = buy ? price / 100 : LOT;
        uint256 lots = uint256(budget)*2000 / (unit*2001);
        uint256 next = (lots+1)*unit;
        if (next + next*350/1e6 + next*150/1e6 <= budget) lots++;
        uint256 notional = lots * (price/100);
        if (notional < 10e8 || notional > 1000e8 || lots*LOT > type(uint64).max) revert Blocked();
        size = uint64(lots*LOT);
        spend = uint64(lots*unit);
        (protocol,reward) = split(spend);
        if (uint256(spend)+protocol+reward > budget || reward == 0) revert Blocked();
    }


    address private immutable controller = msg.sender;
    address public treasury;
    address public pendingTreasury;
    event Proposed(address indexed candidate);
    event Updated(address indexed recipient);
    struct PairInfo { string name; uint64[2] tokens; }
    error MarketMismatch();

    constructor(address admin,address recipient) Ownable(admin) {
        _checkMarket();
        _validate(recipient);
        treasury=recipient;
        emit Updated(recipient);
    }

    function _validate(address recipient) private view {
        if(recipient==address(0) || recipient==address(this) || recipient==address(CORE) ||
           !SpotCore.active(recipient)) revert MarketMismatch();
    }

    function createAccount(address user) external returns(EavefiSpotAccount) {
        if(msg.sender!=controller) revert MarketMismatch();
        return new EavefiSpotAccount(user,controller);
    }

    function proposeTreasury(address candidate) external onlyOwner {
        if(candidate!=address(0)) _validate(candidate);
        pendingTreasury=candidate;
        emit Proposed(candidate);
    }

    function acceptTreasury() external {
        if(msg.sender!=pendingTreasury) revert MarketMismatch();
        _validate(msg.sender);
        treasury=msg.sender;
        delete pendingTreasury;
        emit Updated(msg.sender);
    }

    function _transferOwnership(address next) internal override {
        delete pendingTreasury;
        super._transferOwnership(next);
    }

    function renounceOwnership() public pure override { revert MarketMismatch(); }

    function book() external view returns(uint64 bid,uint64 ask) {
        _checkMarket();
        (bid,ask)=abi.decode(SpotCore.read(address(0x80e),abi.encode(spotAsset()),64),(uint64,uint64));
        if(bid==0 || ask<=bid) revert MarketMismatch();
        return (bid*100,ask*100);
    }

    function _checkToken(uint64 token, string memory name, uint8 size) private view {
        HyperEVMRead.TokenInfo memory t = abi.decode(
            SpotCore.read(address(0x80c), abi.encode(token), 0), (HyperEVMRead.TokenInfo));
        if (keccak256(bytes(t.name)) != keccak256(bytes(name)) || t.szDecimals != size || t.weiDecimals != 8)
            revert MarketMismatch();
    }

    function _checkMarket() private view {
        PairInfo memory pair = abi.decode(SpotCore.read(address(0x80b), abi.encode(spotPair()), 0), (PairInfo));
        if (pair.tokens[0] != hypeToken() || pair.tokens[1] != 0) revert MarketMismatch();
        _checkToken(hypeToken(), "HYPE", 2);
        _checkToken(0, "USDC", 8);
    }

    function takeProfitPrice(uint64 usd, uint64 size, uint16 bps) public pure returns (uint64) {
        if (usd == 0 || size == 0 || bps == 0 || bps > 10_000) revert MarketMismatch();
        uint256 amount = uint256(usd) * 1e8 * (10_000 + bps);
        uint256 divisor = uint256(size) * 10_000;
        uint256 target = (amount + divisor - 1) / divisor;
        uint256 tick = 100;
        while (tick < 1e8 && target >= tick * 100_000) tick *= 10;
        target = (target + tick - 1) / tick * tick;
        if (target > type(uint64).max) revert MarketMismatch();
        return uint64(target);
    }

}
