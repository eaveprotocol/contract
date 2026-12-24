// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {MarketFees} from "./MarketSpot.sol";
import {SpotCore} from "../v1/EavefiSpotMarket.sol";
import {IRegistry, IEaveRead, Status} from "./StrategyTypes.sol";

interface IStrategyAccount {
    function status() external view returns (Status);
    function submit(uint32 asset, bool buy, uint64 price, uint64 size, bool reduceOnly, bool ioc, uint128 cloid) external;
    function cancelSpot(uint32 asset, uint128 cloid) external;
    function sendSpot(address to, uint64 token, uint64 amount) external;
    function sendCollateral(uint32 source, uint32 destination, uint64 token, uint64 amount) external;
}

interface IAccountFees {
    function reserved(address account, uint64 token) external view returns (uint64);
    function fees(bytes32 key, uint64 token) external view returns (address, address, uint64, uint64, bool);
    function debited(bytes32 key, uint64 token, uint8 part, uint64 amount) external;
}

/// One coordinator for all strategies. It never receives funds. Only a strategy
/// can issue CoreWriter actions for its address. All pending operations are keyed
/// by strategy, including transfers between its own Spot and Perps balances.
contract AccountFunds is ReentrancyGuard {
    uint32 private constant SPOT = type(uint32).max;
    IAccountFees private immutable controller = IAccountFees(msg.sender);
    // The SDK verifies all immutable offsets against the Spot controller and
    // checks the factory separately through owner(). No setter exists.
    address public owner;
    error Blocked();

    struct Transfer {
        uint64 id;
        uint64 height;
        uint64 submitted;
        uint64 token;
        uint64 balance;
        uint64 amount;
        uint8 part; // 0 owner transfer, 1 protocol, 2 trigger
        bytes32 key;
    }

    mapping(address => Transfer) public pending;
    mapping(address => uint64) public nonce;
    struct Dispute {
        address account;
        address recipient;
        uint64 id;
        uint64 amount;
    }
    mapping(bytes32 => Dispute) public disputed;
    mapping(bytes32 => uint8) private votes;
    event TransferSubmitted(address indexed account, uint64 indexed id, address indexed to,
        uint32 source, uint32 destination, uint64 token, uint64 rawAmount, uint8 part, bytes32 key);
    event TransferAcknowledged(address indexed account, uint64 indexed id, uint64 height);
    event FeeQuarantined(address indexed account, uint64 indexed id, bytes32 claim);
    event FeeResolution(address indexed account, uint64 indexed id, bool paid, uint8 approvals);

    constructor(address root) { owner = root; }

    function busy(address account) public view returns (bool) {
        return pending[account].id != 0;
    }

    function _scale(uint64 token) private view returns (uint64 mul, uint64 div) {
        uint8 decimals = CoreMarkets.token(token).weiDecimals;
        if (decimals > 18) revert Blocked();
        mul = decimals > 8 ? uint64(10 ** (decimals - 8)) : 1;
        div = decimals < 8 ? uint64(10 ** (8 - decimals)) : 1;
    }

    function _raw(address account, uint64 token) private view returns (uint64, uint64, uint64) {
        return abi.decode(SpotCore.read(address(0x801), abi.encode(account, token), 96), (uint64, uint64, uint64));
    }

    function inventory(address account, uint64 token) public view returns (uint64 total, uint64 held, uint64 basis) {
        (uint64 mul, uint64 div) = _scale(token);
        (total, held, basis) = _raw(account, token);
        total = total / mul * div;
        held = held == 0 ? 0 : ((held - 1) / mul + 1) * div;
        if (held > total) revert Blocked();
    }

    function available(address account, uint64 token) public view returns (uint64) {
        (uint64 total, uint64 held,) = inventory(account, token);
        uint256 locked = uint256(held) + controller.reserved(account, token);
        return total > locked ? uint64(total - locked) : 0;
    }

    function venueBalance(address account, uint32 dex) public view returns (uint64) {
        if (dex == 0) return abi.decode(SpotCore.read(address(0x803), abi.encode(account), 32), (uint64));
        (int64 value, uint64 used,, int64 raw) = abi.decode(
            SpotCore.read(address(0x80f), abi.encode(dex, account), 128), (int64, uint64, uint64, int64));
        int64 free = value < raw ? value : raw;
        return free > 0 && uint64(free) > used ? uint64(free) - used : 0;
    }

    function _begin(address account, uint64 next, uint64 token) private returns (Transfer storage t) {
        if (busy(account) || next != nonce[account] + 1 || !SpotCore.active(account) ||
            IStrategyAccount(account).status() == Status.Submitted) revert Blocked();
        nonce[account] = next;
        t = pending[account];
        t.id = next;
        t.token = token;
        t.height = SpotCore.height();
        t.submitted = uint64(block.timestamp);
    }

    modifier onlyOwner(address account) {
        if (IRegistry(owner).ownerOf(account) != msg.sender || !SpotCore.active(msg.sender)) revert Blocked();
        _;
    }

    /// Return free inventory to the registered owner. Preserve other orders'
    /// fee reserves in native units, including any fractional E8 remainder.
    function withdrawSpot(address account, uint64 token, uint64 next) external onlyOwner(account) nonReentrant {
        _begin(account, next, token);
        (uint64 total, uint64 held,) = _raw(account, token);
        (uint64 mul, uint64 div) = _scale(token);
        uint64 reserve = controller.reserved(account, token);
        if (reserve % div != 0 || total <= held + reserve / div * mul) revert Blocked();
        uint64 raw = total - held - reserve / div * mul;
        IStrategyAccount(account).sendSpot(msg.sender, token, raw);
        emit TransferSubmitted(account, next, msg.sender, SPOT, SPOT, token, raw, 0, 0);
    }

    /// Native USDC or the venue's collateral, to the same venue on the owner's account.
    function withdrawPerp(address account, uint32 dex, uint64 token, uint64 amountE6, uint64 next)
        external onlyOwner(account) nonReentrant
    {
        if (dex >= 10_000 || (dex == 0 && token != 0) || amountE6 == 0 ||
            amountE6 > venueBalance(account, dex)) revert Blocked();
        uint8 decimals = CoreMarkets.token(token).weiDecimals;
        if (decimals < 6 || decimals > 18) revert Blocked();
        uint64 raw = amountE6 * uint64(10 ** (decimals - 6));
        _begin(account, next, token);
        IStrategyAccount(account).sendCollateral(dex, dex, token, raw);
        emit TransferSubmitted(account, next, msg.sender, dex, dex, token, raw, 0, 0);
    }

    function moveUSDC(address account, bool toPerps, uint64 amountE6, uint64 next)
        external onlyOwner(account) nonReentrant
    {
        uint64 raw = amountE6 * 100;
        if (amountE6 == 0 || (toPerps ? raw > available(account, 0) : amountE6 > venueBalance(account, 0)))
            revert Blocked();
        _begin(account, next, 0);
        uint32 source = toPerps ? SPOT : 0;
        uint32 destination = toPerps ? 0 : SPOT;
        IStrategyAccount(account).sendCollateral(source, destination, 0, raw);
        emit TransferSubmitted(account, next, account, source, destination, 0, raw, 0, 0);
    }

    function pay(address account, bytes32 key, uint64 token, uint8 part, address to, uint64 amount)
        external nonReentrant
    {
        if (msg.sender != address(controller) || !SpotCore.active(to) || amount == 0 ||
            disputed[keccak256(abi.encode(key, token, part))].id != 0) revert Blocked();
        (uint64 total, uint64 held,) = inventory(account, token);
        (uint64 mul, uint64 div) = _scale(token);
        if (held != 0 || total < controller.reserved(account, token) || amount % div != 0) revert Blocked();
        Transfer storage t = _begin(account, nonce[account] + 1, token);
        t.key = key;
        t.part = part;
        t.balance = total;
        t.amount = amount;
        uint64 raw = amount / div * mul;
        IStrategyAccount(account).sendSpot(to, token, raw);
        emit TransferSubmitted(account, t.id, to, SPOT, SPOT, token, raw, part, key);
    }

    /// Owner acknowledgement confirms external review, not delivery. Relayed
    /// fees require an exact later balance change. Ambiguous sends are never retried automatically.
    function acknowledge(address account, uint64 id) external nonReentrant {
        Transfer memory t = pending[account];
        uint64 height = SpotCore.height();
        if (id == 0 || id != t.id || height <= t.height) revert Blocked();
        if (t.part == 0) {
            if (IRegistry(owner).ownerOf(account) != msg.sender) revert Blocked();
        } else {
            (uint64 total, uint64 held,) = inventory(account, t.token);
            if (held != 0 || uint256(total) + t.amount != t.balance) revert Blocked();
            controller.debited(t.key, t.token, t.part, t.amount);
        }
        delete pending[account];
        emit TransferAcknowledged(account, id, height);
    }

    /// A deposit can obscure a Core debit. Preserve its reserve and block
    /// duplicate payouts while allowing the owner to recover unrelated funds.
    function quarantine(address account, uint64 id) external onlyOwner(account) nonReentrant {
        Transfer memory t = pending[account];
        if (t.part == 0 || id != t.id || SpotCore.height() <= t.height ||
            block.timestamp < t.submitted + 20 minutes) revert Blocked();
        (uint64 total,,) = inventory(account, t.token);
        if (uint256(total) + t.amount == t.balance) revert Blocked();
        bytes32 claim = keccak256(abi.encode(t.key, t.token, t.part));
        (address treasury, address provider,,,) = controller.fees(t.key, t.token);
        disputed[claim] = Dispute(account, t.part == 1 ? treasury : provider, id, t.amount);
        delete pending[account];
        emit FeeQuarantined(account, id, claim);
    }

    /// Neither party can unilaterally release a disputed fee or request a
    /// duplicate payment. Different outcomes and transfer IDs never share votes.
    function resolveFee(bytes32 key, uint64 token, uint8 part, uint64 id, bool paid) external nonReentrant {
        bytes32 claim = keccak256(abi.encode(key, token, part));
        Dispute memory d = disputed[claim];
        if (id == 0 || d.id != id) revert Blocked();
        uint8 mask;
        if (msg.sender == IRegistry(owner).ownerOf(d.account)) mask |= 1;
        if (msg.sender == d.recipient) mask |= 2;
        bytes32 decision = keccak256(abi.encode(claim, id, paid));
        if (mask == 0 || votes[decision] & mask != 0) revert Blocked();
        votes[decision] |= mask;
        emit FeeResolution(d.account, id, paid, votes[decision]);
        if (votes[decision] == 3) {
            delete disputed[claim];
            if (paid) controller.debited(key, token, part, d.amount);
        }
    }

    function book(uint32 asset) external view returns (uint64, uint64) {
        IEaveRead.Book memory b = CoreMarkets.quote(asset, false, true);
        return (b.bid, b.ask);
    }

    function quote(uint32 asset, bool buy, uint64 price, uint64 budget) public view returns (uint64) {
        CoreMarkets.Pair memory p = CoreMarkets.pair(asset);
        uint256 scale = 10 ** p.szDecimals;
        uint256 tick = scale;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        if (price == 0 || price % tick != 0 || budget == 0) revert Blocked();
        uint256 unit = buy ? price / scale : p.lot;
        uint256 lots = uint256(budget) * 2000 / (unit * 2001);
        // Both fee shares round down to transferable token wei.
        for (uint256 i; i < 2; ++i) {
            uint256 next = (lots + 1) * unit;
            if (next > budget) break;
            (uint64 protocol, uint64 reward) = MarketFees.split(buy ? 8 : p.weiDecimals, uint64(next));
            if (next + protocol + reward > budget) break;
            ++lots;
        }
        uint256 notional = lots * (price / scale);
        // Settlement records both the size and the quote amount as E8 uint64.
        if (notional < 10e8 || notional > type(uint64).max || lots * p.lot > type(uint64).max) revert Blocked();
        return uint64(lots * p.lot);
    }

    function exitQuote(uint32 asset, uint64 usd, uint64 filled, uint16 bps, uint64 net)
        external view returns (uint64 target, uint64 size)
    {
        uint256 divisor = uint256(filled) * 10_000;
        uint256 price = (uint256(usd) * 1e8 * (10_000 + bps) + divisor - 1) / divisor;
        uint256 tick = 10 ** CoreMarkets.pair(asset).szDecimals;
        while (tick < 1e8 && price >= tick * 100_000) tick *= 10;
        price = (price + tick - 1) / tick * tick;
        if (price > type(uint64).max) revert Blocked();
        target = uint64(price);
        size = quote(asset, false, target, net);
    }
}
