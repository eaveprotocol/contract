// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {EavefiStrategy} from "./EavefiStrategyFactory.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SpotCore, CORE} from "../v1/EavefiSpotMarket.sol";
import {feeAsset} from "../v1/EavefiCoreHedgeV1.sol";
import {CoreMarkets} from "./CoreMarkets.sol";
import {IEaveRead, ISpot, IMargin, Plan, Status} from "./StrategyTypes.sol";

interface IAccountModule {
    function registry() external view returns (address);
}
interface IAccountShortfall {
    function royaltyShortfall(bytes32 intent) external view returns (uint256, uint256);
    function coverRoyaltyShortfall(bytes32 intent) external;
}

/// One discovery address. Only clones created and initialized here can reach either executor.
contract AccountFactory is EIP712, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant accountModel = 1;
    bytes32 private constant PLAN =
        keccak256("Strategy(address owner,address strategy,uint256 revision,bytes32 planHash)");
    bytes32 private constant READER_HASH = 0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a;
    uint64 public immutable deploymentBlock = uint64(block.number);
    IEaveRead public immutable reader;
    address public immutable implementation;
    ISpot public spot;
    IMargin public margin;
    address public treasury;
    address public pendingTreasury;
    mapping(address => address) public ownerOf;
    mapping(address => address[]) public strategies;
    mapping(address => address) public hedgeReservation;

    error Blocked();
    event ModulesConnected(address indexed spot, address indexed margin);
    event TreasuryProposed(address indexed recipient);
    event TreasuryChanged(address indexed recipient);
    event StrategyCreated(address indexed owner, address indexed strategy, bytes32 indexed id, uint256 index);
    event StrategyChanged(
        address indexed strategy,
        bytes32 indexed id,
        Status state,
        uint8 stage,
        uint8 action,
        address trigger
    );

    constructor(
        uint256 chain,
        IEaveRead feed,
        address admin,
        address recipient
    ) EIP712("Eave Strategy Account", "1") Ownable(admin) {
        if (
            chain != 998 ||
            block.chainid != chain ||
            address(feed).codehash != READER_HASH ||
            address(CORE).code.length == 0 ||
            recipient == address(0) ||
            !SpotCore.active(recipient)
        ) revert Blocked();
        reader = feed;
        treasury = recipient;
        implementation = address(new StrategyAccount());
    }

    // One-time wiring before any strategy exists. No upgrade or privileged user-wallet route.
    function connect(ISpot s, IMargin m) external onlyOwner {
        if (
            address(spot) != address(0) ||
            address(s) == address(m) ||
            IAccountModule(address(s)).registry() != address(this) ||
            IAccountModule(address(m)).registry() != address(this)
        ) revert Blocked();
        spot = s;
        margin = m;
        emit ModulesConnected(address(s), address(m));
    }

    function proposeTreasury(address next) external onlyOwner {
        if (
            next == treasury ||
            next == address(this) ||
            next == address(spot) ||
            next == address(margin) ||
            next == address(CORE) ||
            next == feeAsset() ||
            (next != address(0) && !SpotCore.active(next))
        ) revert Blocked();
        pendingTreasury = next;
        emit TreasuryProposed(next);
    }

    function acceptTreasury() external {
        if (msg.sender != pendingTreasury || !SpotCore.active(msg.sender)) revert Blocked();
        treasury = msg.sender;
        delete pendingTreasury;
        emit TreasuryChanged(msg.sender);
    }

    function _transferOwnership(address next) internal override {
        delete pendingTreasury;
        super._transferOwnership(next);
    }

    function renounceOwnership() public pure override {
        revert Blocked();
    }

    function count(address user) external view returns (uint256) {
        return strategies[user].length;
    }

    function predict(address user, uint256 index) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(user, index)));
    }

    function authorize(
        address user,
        address strategy,
        uint256 revision,
        bytes32 planHash,
        bytes calldata signature
    ) external view returns (bytes32 id) {
        id = _hashTypedDataV4(keccak256(abi.encode(PLAN, user, strategy, revision, planHash)));
        if (ECDSA.recover(id, signature) != user) revert Blocked();
    }

    /// Caller signs over the predicted address and revision. Cancelled indexes are never reused.
    function create(
        uint256 index,
        Plan calldata plan,
        bytes calldata signature,
        bool provisionAll
    ) external nonReentrant returns (address strategy) {
        if (!provisionAll || address(spot) == address(0) || index != strategies[msg.sender].length || !SpotCore.active(msg.sender))
            revert Blocked();
        strategy = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, index)));
        ownerOf[strategy] = msg.sender;
        strategies[msg.sender].push(strategy);
        EavefiStrategy account = EavefiStrategy(strategy);
        account.initialize(plan, signature, true);
        for (uint8 i; i < account.length(); ++i) if (account.wallet(i) != strategy) revert Blocked();
        emit StrategyCreated(msg.sender, strategy, account.id(), index);
    }

    /// Read all required public prices in one eth_call. Bit 0 = mark, bit 1 = BBO.
    function prices(uint32[] calldata assets, uint8[] calldata masks)
        external view returns (uint64 height, uint64 observed, uint64[3][] memory quotes)
    {
        if (assets.length != masks.length || assets.length == 0 || assets.length > 64) revert Blocked();
        height = SpotCore.height();
        observed = uint64(block.timestamp);
        quotes = new uint64[3][](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            uint8 mask = masks[i];
            if (mask == 0 || mask > 3) revert Blocked();
            IEaveRead.Book memory m = CoreMarkets.quote(assets[i], mask & 1 != 0, mask & 2 != 0);
            quotes[i] = [m.mark, m.bid, m.ask];
        }
        if (height != SpotCore.height()) revert Blocked();
    }

    function changed(bytes32 id, Status state, uint8 stage, uint8 action, address trigger) external {
        if (ownerOf[msg.sender] == address(0)) revert Blocked();
        emit StrategyChanged(msg.sender, id, state, stage, action, trigger);
    }

    function reserveHedge(bool reserve) external {
        // Ratio hedges consume this account's own inventory. Independent
        // strategies owned by one EOA do not compete for the same inventory.
        if (ownerOf[msg.sender] == address(0)) revert Blocked();
        if (reserve) hedgeReservation[msg.sender] = msg.sender;
        else delete hedgeReservation[msg.sender];
    }

    function sponsorShortfall(bytes32 intent) external nonReentrant {
        IAccountShortfall engine = IAccountShortfall(address(margin));
        (uint256 a, uint256 b) = engine.royaltyShortfall(intent);
        if (a + b == 0) revert Blocked();
        IERC20 token = IERC20(feeAsset());
        token.safeTransferFrom(msg.sender, address(this), a + b);
        token.forceApprove(address(margin), a + b);
        engine.coverRoyaltyShortfall(intent);
    }
}

/// This clone is the HyperCore account. Only the registry's fixed modules can
/// issue typed actions. There is no arbitrary calldata or delegatecall entry point.
contract StrategyAccount is EavefiStrategy {
    function submit(
        uint32 asset, bool buy, uint64 price, uint64 size, bool reduceOnly, bool ioc, uint128 cloid
    ) external {
        bool spotOrder = CoreMarkets.spot(asset);
        if (msg.sender != (spotOrder ? address(registry.spot()) : address(registry.margin()))) revert Blocked();
        if (reduceOnly) {
            if (spotOrder || !ioc) revert Blocked();
        } else if (status != Status.Submitted || marketOf[cursor] != asset || cloid == 0) revert Blocked();
        CORE.sendRawAction(abi.encodePacked(hex"01000001",
            abi.encode(asset, buy, price, size, reduceOnly, ioc ? uint8(3) : uint8(2), cloid)));
    }

    function cancelSpot(uint32 asset, uint128 cloid) external {
        // An order retired during recovery may still reach the Core book.
        if (msg.sender != address(registry.spot()) || (status != Status.Submitted && status != Status.Halted) ||
            !isSpot[cursor] || marketOf[cursor] != asset) revert Blocked();
        CORE.sendRawAction(abi.encodePacked(hex"0100000b", abi.encode(asset, cloid)));
    }

    modifier fundsOnly() {
        if (msg.sender != address(registry.spot().market()) || status == Status.Submitted) revert Blocked();
        _;
    }

    function sendSpot(address to, uint64 token, uint64 amount) external fundsOnly {
        CORE.sendRawAction(abi.encodePacked(hex"01000006", abi.encode(to, token, amount)));
    }

    function sendCollateral(uint32 source, uint32 destination, uint64 token, uint64 amount) external fundsOnly {
        // Changing venues is internal only. External sends always return to the original owner.
        address to = source == destination ? owner : address(this);
        CORE.sendRawAction(abi.encodePacked(hex"0100000d",
            abi.encode(to, address(0), source, destination, token, amount)));
    }
}
