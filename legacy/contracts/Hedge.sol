// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "./Rules.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// Internal application boundary. These are NOT Kinetiq interfaces or known deployment addresses.
interface ITestLane {
    struct Snapshot {
        Rules.Book book;
        uint64 observed;
        bool linkedOwner;
        bool authorized;
        bool isolatedAndEmpty;
        bool complete;
        bool oneX;
    }
    function readHype(address owner,address source,address hedge) external view returns (Snapshot memory);
    function requestHypeIocSell(bytes32 id,address hedge,uint256 size,uint256 price,uint256 cap,uint256 expiry) external;
}

contract Hedge is EIP712, ReentrancyGuard {
    enum State { None, Active, Submitted, Filled, Partial, Failed, Cancelled, Expired }
    struct Strategy {
        address owner;
        address source;
        address hedge;
        bytes32 market;
        Rules.Plan plan;
        uint64 expiry;
        uint256 nonce;
    }
    bytes32 constant PLAN_HASH = keccak256("Plan(uint64 trigger,bool useFunding,int64 minFunding,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps)");
    bytes32 constant TYPE_HASH = keccak256("Strategy(address owner,address source,address hedge,bytes32 market,Plan plan,uint64 expiry,uint256 nonce)Plan(uint64 trigger,bool useFunding,int64 minFunding,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps)");
    ITestLane public immutable lane;
    mapping(address=>mapping(uint256=>bool)) public used;
    mapping(address=>bytes32) public reserved;
    mapping(bytes32=>State) public state;
    mapping(bytes32=>Strategy) private plans;
    mapping(bytes32=>uint256) public requested;
    mapping(bytes32=>uint256) public filled;
    // A positive fill remains reserved until a later, verified flat account snapshot.
    mapping(bytes32=>uint256) public fillConfirmedAt;
    event ReservationReleased(bytes32 indexed id);
    event Changed(bytes32 indexed id, address indexed owner, State status, uint256 size);
    constructor(ITestLane l) EIP712("Eave Hedge","1") {
        require((block.chainid == 31337 || block.chainid == 99801) && address(l).code.length > 0);
        lane = l;
    }
    function digest(Strategy calldata s) public view returns(bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(TYPE_HASH,s.owner,s.source,s.hedge,s.market,
            keccak256(abi.encode(PLAN_HASH,s.plan)),s.expiry,s.nonce)));
    }
    function checked(Strategy memory s) private view returns(Rules.Book memory) {
        ITestLane.Snapshot memory r = lane.readHype(s.owner,s.source,s.hedge);
        require(r.linkedOwner && r.authorized && r.isolatedAndEmpty && r.complete && r.oneX, "account");
        require(r.observed <= block.timestamp && block.timestamp-r.observed <= 5, "stale");
        return r.book;
    }
    function register(Strategy calldata s,bytes calldata signature) external nonReentrant returns(bytes32 id) {
        id = digest(s);
        require(s.source != address(0) && s.hedge != address(0) && s.source != s.hedge && s.market == bytes32("HYPE"));
        require(s.owner == msg.sender && ECDSA.recover(id,signature) == s.owner, "owner");
        require(Rules.valid(s.plan) && block.timestamp < s.expiry && !used[s.owner][s.nonce]);
        require(reserved[s.source] == 0 && reserved[s.hedge] == 0 && state[id] == State.None, "reserved");
        checked(s);
        used[s.owner][s.nonce] = true;
        reserved[s.source] = id;
        reserved[s.hedge] = id;
        plans[id] = s;
        change(id,State.Active,0);
    }
    function execute(bytes32 id) external nonReentrant {
        Strategy memory s = plans[id];
        require(state[id] == State.Active && reserved[s.source] == id && reserved[s.hedge] == id && block.timestamp < s.expiry);
        (uint256 code, uint256 size, uint256 price) = Rules.quote(s.plan,checked(s));
        require(code == 0, "blocked");
        requested[id] = size;
        change(id,State.Submitted,size);
        lane.requestHypeIocSell(id,s.hedge,size,price,s.plan.maxUsd,s.expiry);
    }
    function cancel(bytes32 id) external nonReentrant {
        require(state[id] == State.Active && msg.sender == plans[id].owner && block.timestamp < plans[id].expiry);
        change(id,State.Cancelled,0);
    }
    function expire(bytes32 id) external nonReentrant {
        require(state[id] == State.Active && block.timestamp >= plans[id].expiry);
        change(id,State.Expired,0);
    }
    // Only an authenticated, terminal, cumulative result for this intent. No timeout resend.
    function settle(bytes32 id,uint256 actual) external nonReentrant {
        require(msg.sender == address(lane) && requested[id] > 0 && actual <= requested[id] && actual % 1e6 == 0);
        if (state[id] != State.Submitted) {
            require(filled[id] == actual);
            return;
        }
        filled[id] = actual;
        if (actual != 0) fillConfirmedAt[id] = block.timestamp;
        change(id, actual == 0 ? State.Failed : actual == requested[id] ? State.Filled : State.Partial,actual);
    }
    // This only releases local reservations. It never closes an external position.
    // Revocation must not prevent reconciliation when account ownership and data are verifiable.
    function releaseClosed(bytes32 id) external nonReentrant {
        Strategy storage s = plans[id];
        require(state[id] == State.Partial || state[id] == State.Filled, "not filled");
        require(reserved[s.source] == id && reserved[s.hedge] == id, "not reserved");
        ITestLane.Snapshot memory r = lane.readHype(s.owner, s.source, s.hedge);
        require(r.linkedOwner && r.complete && r.isolatedAndEmpty, "not flat");
        require(r.observed > fillConfirmedAt[id] && r.observed <= block.timestamp
                && block.timestamp - r.observed <= 5, "stale");
        release(id);
    }
    function release(bytes32 id) private {
        Strategy storage s = plans[id];
        require(reserved[s.source] == id && reserved[s.hedge] == id);
        delete reserved[s.source];
        delete reserved[s.hedge];
        emit ReservationReleased(id);
    }
    function change(bytes32 id,State status,uint256 size) private {
        state[id] = status;
        if(status == State.Cancelled || status == State.Expired || status == State.Failed) release(id);
        emit Changed(id,plans[id].owner,status,size);
    }
}
