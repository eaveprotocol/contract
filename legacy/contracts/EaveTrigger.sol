// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "./Marks.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IRoyalty {
    function onPriceTrigger(bytes32 key, address runner, uint64 sequence, uint64 price) external;
}

// A single fixed callback contract. Neither the registration nor a public
// executor can choose a target, a calldata blob, a price or a reward wallet.
contract EaveTrigger is ReentrancyGuard {
    enum Direction {
        Below,
        Above,
        Any
    }
    struct Gate {
        uint8 asset;
        Direction direction;
        uint64 price;
    }
    struct Slot {
        Gate gate;
        uint64 expires;
        bool active;
    }
    uint64 public revision;
    uint256 public immutable birth;
    IRoyalty public immutable royalty;
    IMarks public immutable source;
    mapping(bytes32 => Slot) public slots;
    event Registered(
        bytes32 indexed key,
        address indexed target,
        address indexed owner,
        uint8 asset,
        Direction direction,
        uint64 price,
        uint64 expires,
        uint128 credit,
        uint64 budget
    );
    event FundingChanged(bytes32 indexed key, uint128 credit, uint64 budget);
    event Removed(bytes32 indexed key);
    event Fired(
        bytes32 indexed key,
        address indexed target,
        address indexed runner,
        uint8 asset,
        uint64 price,
        uint64 sequence
    );
    error Blocked();
    constructor(IMarks feeder) {
        if (block.chainid != 31337 || address(feeder).code.length == 0) revert Blocked();
        birth = block.number;
        source = feeder;
        royalty = IRoyalty(msg.sender);
    }
    modifier onlyTarget() {
        if (msg.sender != address(royalty)) revert Blocked();
        _;
    }
    function register(
        bytes32 key,
        address owner,
        Gate calldata g,
        uint64 expires,
        uint128 credit,
        uint64 budget
    ) external onlyTarget {
        if (
            key == 0 ||
            owner == address(0) ||
            slots[key].expires != 0 ||
            g.asset >= 4 ||
            g.price > 1e16 ||
            expires <= block.timestamp ||
            (g.direction == Direction.Any) != (g.price == 0)
        ) revert Blocked();
        slots[key] = Slot(g, expires, true);
        ++revision;
        emit Registered(key, msg.sender, owner, g.asset, g.direction, g.price, expires, credit, budget);
    }
    function fundingChanged(bytes32 key, uint128 credit, uint64 budget) external onlyTarget {
        if (!slots[key].active) revert Blocked();
        ++revision;
        emit FundingChanged(key, credit, budget);
    }
    function remove(bytes32 key) external onlyTarget {
        if (!slots[key].active) revert Blocked();
        slots[key].active = false;
        ++revision;
        emit Removed(key);
    }
    function snapshot() public view returns (uint64[4] memory p, uint64 observed, uint64 sequence) {
        (p, observed, sequence) = source.marks();
        if (observed > block.timestamp || block.timestamp - observed > 5 || sequence == 0) revert Blocked();
        for (uint i; i < 4; i++) if (p[i] == 0) revert Blocked();
    }
    // One read per line, regardless of the number of registered strategies.
    function frame()
        external
        view
        returns (
            uint64[4] memory p,
            uint64 observed,
            uint64 sequence,
            uint256 height,
            uint64 changes,
            uint256 chainTime,
            uint256 baseFee
        )
    {
        (p, observed, sequence) = snapshot();
        return (p, observed, sequence, block.number, revision, block.timestamp, block.basefee);
    }
    function fire(bytes32 key) external nonReentrant {
        Slot storage s = slots[key];
        if (!s.active || block.timestamp >= s.expires) revert Blocked();
        (uint64[4] memory p, , uint64 sequence) = snapshot();
        Gate memory g = s.gate;
        uint64 mark = p[g.asset];
        if (
            g.direction == Direction.Below
                ? mark > g.price
                : (g.direction == Direction.Above && mark < g.price)
        ) revert Blocked();
        s.active = false;
        ++revision;
        // The call, consumption and logs are atomic. A log cannot invoke a callback on its own.
        royalty.onPriceTrigger(key, msg.sender, sequence, mark);
        emit Fired(key, address(royalty), msg.sender, g.asset, mark, sequence);
    }
}
