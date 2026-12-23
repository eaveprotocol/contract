// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IUsagePool {
    function cash() external view returns (address);
    function quoteExactHype(uint256 outWei) external view returns (uint256 micros);
    function swapExactHype(uint256 outWei, uint256 maxMicros) external;
}

// Local research version. Per-intent HYPE usage credit is distinct from the
// opt-in USDC swap allowance and from the fee held for a submitted intent.
abstract contract EaveUsage is ReentrancyGuard {
    using SafeERC20 for IERC20;
    IERC20 public immutable usdc;
    IUsagePool public immutable pool;
    uint256 public constant DEFAULT_USAGE = 0.0006 ether;
    uint256 public constant MAX_RATE = 2 gwei;
    uint256 internal constant REQUEST_UNITS = 650000;
    uint256 internal constant RECEIPT_UNITS = 350000;
    struct Balance {
        uint128 credit;
        uint64 budget;
        uint64 swapSpent;
        uint64 lockedRate;
        uint16 impactBps;
        uint128 paid;
        uint128 bought;
        uint128 spent;
        uint128 returned;
    }
    mapping(bytes32 => Balance) public usage;
    mapping(address => uint256) public hypeDue;
    mapping(address => uint256) public usdcDue;
    error Invalid();
    error Blocked();
    event CreditAdded(bytes32 indexed key, uint256 amount);
    event AutoRefilled(bytes32 indexed key, uint256 usdcIn, uint256 nativeOut);
    event UsageCharged(bytes32 indexed key, address indexed payee, uint256 amount, bool receipt);
    event Released(bytes32 indexed key, address indexed owner, uint256 unusedHype, uint256 unusedBudget);
    event Claimed(address indexed beneficiary, uint256 hype, uint256 cash);

    constructor(IERC20 token, IUsagePool venue) {
        if (
            block.chainid != 31337 ||
            IERC20Metadata(address(token)).decimals() != 6 ||
            venue.cash() != address(token)
        ) revert Invalid();
        usdc = token;
        pool = venue;
    }
    receive() external payable {
        if (msg.sender != address(pool)) revert Invalid();
    }
    function _liveOwner(bytes32 key) internal view virtual returns (address);
    function _fundingChanged(bytes32 key) internal virtual;
    function _hypePrice() internal view virtual returns (uint64);
    function rateWei() public view returns (uint256) {
        return block.basefee > 0.5 gwei ? block.basefee : 0.5 gwei;
    }
    function usageState(
        bytes32 key
    ) public view returns (uint256 need, uint256 target, bool paused, bool low) {
        uint256 rate = rateWei();
        need = (REQUEST_UNITS + RECEIPT_UNITS) * rate;
        target = (need * 120) / 100;
        uint256 held = usage[key].credit;
        paused = rate > MAX_RATE || held < need;
        low = rate <= MAX_RATE && held < (need * 110) / 100;
    }
    function _fund(bytes32 key, uint64 budget, uint16 impact) internal {
        if (
            msg.value < DEFAULT_USAGE ||
            msg.value > 1 ether ||
            budget > 10e6 ||
            (budget == 0 ? impact != 0 : (budget < 1e4 || impact < 1 || impact > 100))
        ) revert Invalid();
        Balance storage b = usage[key];
        b.paid = b.credit = uint128(msg.value);
        b.budget = budget;
        b.impactBps = impact;
        if (budget > 0) _pull(msg.sender, budget);
        emit CreditAdded(key, msg.value);
    }
    function _pull(address from, uint256 n) internal {
        uint256 beforeValue = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(from, address(this), n);
        if (usdc.balanceOf(address(this)) != beforeValue + n) revert Invalid();
    }
    function addCredit(bytes32 key) external payable nonReentrant {
        if (_liveOwner(key) != msg.sender || msg.value == 0 || msg.value > 1 ether) revert Invalid();
        Balance storage b = usage[key];
        b.paid += uint128(msg.value);
        b.credit += uint128(msg.value);
        _fundingChanged(key);
        emit CreditAdded(key, msg.value);
    }
    function disableRefill(bytes32 key) external nonReentrant {
        if (_liveOwner(key) != msg.sender) revert Invalid();
        Balance storage b = usage[key];
        uint64 refund = b.budget;
        if (b.impactBps == 0) revert Blocked();
        b.budget = 0;
        b.impactBps = 0;
        _fundingChanged(key);
        usdcDue[msg.sender] += refund;
        emit Released(key, msg.sender, 0, refund);
    }
    function refillQuote(bytes32 key) public view returns (uint256 amount, uint256 cost) {
        if (_liveOwner(key) == address(0)) revert Blocked();
        Balance storage b = usage[key];
        (, uint256 target, , bool low) = usageState(key);
        if (!low || b.budget == 0) revert Blocked();
        amount = target - b.credit;
        uint256 price = _hypePrice();
        // amount has 18 decimals, USD mark 8 and USDC 6. Round up one micro at most.
        uint256 ceiling = (amount * price * (10000 + b.impactBps) + 1e24 - 1) / 1e24;
        cost = pool.quoteExactHype(amount);
        if (cost == 0 || cost > b.budget || cost > ceiling) revert Blocked();
    }
    function refill(bytes32 key) external nonReentrant {
        (uint256 amount, uint256 cost) = refillQuote(key);
        Balance storage b = usage[key];
        b.budget -= uint64(cost);
        b.swapSpent += uint64(cost);
        uint256 cashBefore = usdc.balanceOf(address(this));
        uint256 hypeBefore = address(this).balance;
        usdc.forceApprove(address(pool), cost);
        pool.swapExactHype(amount, cost);
        usdc.forceApprove(address(pool), 0);
        if (
            address(this).balance != hypeBefore + amount || usdc.balanceOf(address(this)) + cost != cashBefore
        ) revert Blocked();
        b.credit += uint128(amount);
        b.bought += uint128(amount);
        _fundingChanged(key);
        emit AutoRefilled(key, cost, amount);
    }
    function _reserve(bytes32 key) internal {
        (, , bool paused, ) = usageState(key);
        if (paused) revert Blocked();
        usage[key].lockedRate = uint64(rateWei());
    }
    function _charge(bytes32 key, address payee, uint256 start, bool terminal) internal {
        Balance storage b = usage[key];
        uint256 units = start - gasleft() + (terminal ? 85000 : 110000);
        uint256 cap = terminal ? RECEIPT_UNITS : REQUEST_UNITS;
        uint256 price = tx.gasprice < b.lockedRate ? tx.gasprice : b.lockedRate;
        uint256 cost = (units > cap ? cap : units) * price;
        b.credit -= uint128(cost);
        b.spent += uint128(cost);
        hypeDue[payee] += cost;
        emit UsageCharged(key, payee, cost, terminal);
    }
    function _release(bytes32 key, address owner) internal {
        Balance storage b = usage[key];
        uint128 funds = b.credit;
        uint64 budget = b.budget;
        b.credit = 0;
        b.budget = 0;
        b.returned = funds;
        hypeDue[owner] += funds;
        usdcDue[owner] += budget;
        emit Released(key, owner, funds, budget);
    }
    // Pull settlement prevents a reverting recipient from blocking terminal callbacks.
    function claim() external nonReentrant {
        _payout(hypeDue[msg.sender], usdcDue[msg.sender]);
    }
    function _payout(uint256 native, uint256 cash) internal {
        if ((native | cash) == 0) revert Blocked();
        hypeDue[msg.sender] -= native;
        usdcDue[msg.sender] -= cash;
        if (cash != 0) usdc.safeTransfer(msg.sender, cash);
        if (native != 0) {
            (bool sent, ) = payable(msg.sender).call{value: native}("");
            if (!sent) revert Blocked();
        }
        emit Claimed(msg.sender, native, cash);
    }
}
