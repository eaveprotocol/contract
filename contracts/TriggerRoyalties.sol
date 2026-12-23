// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// The adapter (or the signed owner for native V1) pre-funds each order in a non-rebasing USD token.
/// All reserves, reusable adapter credit and claimable balances are in token base units.
abstract contract TriggerRoyalties is ReentrancyGuard {
    using SafeERC20 for IERC20Metadata;

    address private immutable fixedTreasury;
    IERC20Metadata public immutable feeToken;
    address public immutable feePayer;
    uint256 private immutable tokenUnit;
    uint256 private constant FEE_DIVISOR = 1e8 * 1_000_000; // USD scale times parts per million
    uint256 public constant PROTOCOL_PPM = 350; // 0.035%
    uint256 public constant TRIGGER_PPM = 150;  // 0.015%

    mapping(bytes32 => address) public intentTrigger;
    mapping(bytes32 => uint256) public reservedRoyalty;
    uint256 public availableRoyalty;
    mapping(address => uint256) public claimable;
    // An exceptional above-limit fill cannot create a claim against other orders.
    struct Shortfall { uint256 protocol; uint256 reward; }
    mapping(bytes32 => Shortfall) public royaltyShortfall;

    error InvalidRoyalty();
    event TriggerBound(bytes32 indexed intent, address indexed trigger);
    event RoyaltyReserved(bytes32 indexed intent, uint256 amount, uint256 pulled);
    event RoyaltyReleased(bytes32 indexed intent, uint256 amount);
    event AvailableWithdrawn(address indexed payer, uint256 amount);
    event RevenueSplit(bytes32 indexed intent, address indexed trigger, uint256 protocol, uint256 reward);
    event RoyaltyClaimed(address indexed recipient, uint256 amount);
    event RoyaltyShortfall(bytes32 indexed intent, uint256 protocol, uint256 reward);
    event ShortfallCovered(bytes32 indexed intent, uint256 protocol, uint256 reward);

    constructor(address protocolTreasury, IERC20Metadata token, address payer) {
        if (protocolTreasury == address(0) || protocolTreasury == address(this) ||
            address(token).code.length == 0 || payer.code.length == 0) revert InvalidRoyalty();
        uint8 digits = token.decimals();
        if (digits > 18) revert InvalidRoyalty();
        fixedTreasury = protocolTreasury;
        feeToken = token;
        feePayer = payer;
        tokenUnit = 10 ** uint256(digits);
    }

    // Notional uses the same 1e8 scale as maxUsd. Round each fee down independently.
    function royaltyAmounts(uint64 notionalUsd) public view returns (uint256 protocol, uint256 trigger) {
        uint256 scaled = uint256(notionalUsd) * tokenUnit;
        return (scaled * PROTOCOL_PPM / FEE_DIVISOR, scaled * TRIGGER_PPM / FEE_DIVISOR);
    }

    /// Current recipient for new orders. The standard engine has a fixed treasury.
    function treasury() public view virtual returns (address) { return fixedTreasury; }

    // Engines with a rotating treasury must resolve historical orders at submission time.
    function _protocolRecipient(bytes32) internal view virtual returns (address) { return fixedTreasury; }

    function _bindTrigger(bytes32 intent) internal virtual {
        intentTrigger[intent] = msg.sender;
        emit TriggerBound(intent, msg.sender);
    }

    // Only the adapter can share reusable credit. Owner-paid orders have individual refunds.
    function royaltyPayer(bytes32) public view virtual returns (address) { return feePayer; }

    // Called from nonReentrant execute before the venue request. An unfunded order must not leave.
    function _reserveRoyalty(bytes32 intent, uint64 maxUsd, uint256 budget) internal {
        if (reservedRoyalty[intent] != 0) revert InvalidRoyalty();
        (uint256 protocol, uint256 reward) = royaltyAmounts(maxUsd);
        uint256 total = protocol + reward;
        // The adapter's hedge-specific budget limits even orders covered by reusable credit.
        if (total > budget) revert InvalidRoyalty();
        address payer = royaltyPayer(intent);
        uint256 reused = payer == feePayer && availableRoyalty != 0
            ? (availableRoyalty < total ? availableRoyalty : total) : 0;
        uint256 pulled = total - reused;
        availableRoyalty -= reused;
        reservedRoyalty[intent] = total;
        if (pulled != 0) _pull(payer, pulled);
        emit RoyaltyReserved(intent, total, pulled);
    }

    function _pull(address payer, uint256 amount) private {
        uint256 beforePayer = feeToken.balanceOf(payer);
        uint256 beforeBalance = feeToken.balanceOf(address(this));
        feeToken.safeTransferFrom(payer, address(this), amount);
        if (feeToken.balanceOf(payer) + amount != beforePayer ||
            feeToken.balanceOf(address(this)) != beforeBalance + amount) revert InvalidRoyalty();
    }

    // No token calls during settlement. The authorized cap is fully funded.
    function _settleRoyalty(bytes32 intent, uint64 notionalUsd, uint64 cap) internal {
        (uint256 protocol, uint256 reward) = royaltyAmounts(notionalUsd > cap ? cap : notionalUsd);
        if (notionalUsd > cap) {
            // Compute each delta AFTER rounding, not the fee on (notional - cap).
            (uint256 fullProtocol, uint256 fullReward) = royaltyAmounts(notionalUsd);
            if (fullProtocol != protocol || fullReward != reward) {
                royaltyShortfall[intent] = Shortfall(fullProtocol - protocol, fullReward - reward);
                emit RoyaltyShortfall(intent, fullProtocol - protocol, fullReward - reward);
            }
        }
        uint256 surplus = reservedRoyalty[intent] - (protocol + reward);
        delete reservedRoyalty[intent];
        if (surplus != 0) {
            address payer = royaltyPayer(intent);
            if (payer == feePayer) availableRoyalty += surplus;
            else claimable[payer] += surplus;
            emit RoyaltyReleased(intent, surplus);
        }
        address trigger = intentTrigger[intent];
        claimable[_protocolRecipient(intent)] += protocol;
        claimable[trigger] += reward;
        emit RevenueSplit(intent, trigger, protocol, reward);
    }

    // The adapter covers this from its own funds, outside any user's signed budget.
    // Never spend another order's reserve or turn unfunded debt into a claim.
    function coverRoyaltyShortfall(bytes32 intent) external nonReentrant {
        Shortfall memory due = royaltyShortfall[intent];
        uint256 amount = due.protocol + due.reward;
        if (msg.sender != feePayer || amount == 0) revert InvalidRoyalty();
        delete royaltyShortfall[intent];
        _pull(msg.sender, amount);
        claimable[_protocolRecipient(intent)] += due.protocol;
        claimable[intentTrigger[intent]] += due.reward;
        emit ShortfallCovered(intent, due.protocol, due.reward);
    }

    function withdrawAvailable(uint256 amount) external nonReentrant {
        if (msg.sender != feePayer || amount == 0 || amount > availableRoyalty) revert InvalidRoyalty();
        availableRoyalty -= amount;
        _pay(feePayer, amount);
        emit AvailableWithdrawn(feePayer, amount);
    }

    function claimRoyalty() external nonReentrant {
        uint256 amount = claimable[msg.sender];
        if (amount == 0) revert InvalidRoyalty();
        delete claimable[msg.sender];
        _pay(msg.sender, amount);
        emit RoyaltyClaimed(msg.sender, amount);
    }

    function _pay(address recipient, uint256 amount) private {
        uint256 beforeBalance = feeToken.balanceOf(address(this));
        uint256 beforeRecipient = feeToken.balanceOf(recipient);
        feeToken.safeTransfer(recipient, amount);
        if (feeToken.balanceOf(address(this)) + amount != beforeBalance ||
            feeToken.balanceOf(recipient) != beforeRecipient + amount) revert InvalidRoyalty();
    }
}
