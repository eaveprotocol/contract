// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import "../contracts/EaveRoyalty.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

abstract contract TestOnly {
    address internal immutable admin;
    constructor() {
        require(block.chainid == 31337);
        admin = msg.sender;
    }
    modifier onlyAdmin() {
        require(msg.sender == admin);
        _;
    }
}
contract SimUSDC is TestOnly, ERC20 {
    constructor() ERC20("Simulated USD", "sUSD") {}
    function decimals() public pure override returns (uint8) {
        return 6;
    }
    function mint(address to, uint256 n) external onlyAdmin {
        _mint(to, n);
    }
}
contract SimSwap is TestOnly, IUsagePool {
    address public immutable cash;
    uint8 public fault;
    constructor(address token) payable {
        cash = token;
    }
    function mode(uint8 x) external onlyAdmin {
        fault = x;
    }
    function quoteExactHype(uint256 outWei) public view returns (uint256) {
        uint256 cashAmount = IERC20(cash).balanceOf(address(this));
        require(cashAmount != 0 && outWei > 0 && outWei < address(this).balance);
        uint256 den = (address(this).balance - outWei) * 997;
        return (cashAmount * outWei * 1000 + den - 1) / den;
    }
    function swapExactHype(uint256 outWei, uint256 maxMicros) external {
        uint256 cost = quoteExactHype(outWei);
        require(fault != 1 && cost <= maxMicros);
        require(IERC20(cash).transferFrom(msg.sender, address(this), cost));
        (bool ok, ) = payable(msg.sender).call{value: fault == 2 ? outWei - 1 : outWei}("");
        require(ok);
    }
}
contract SimTradeLane is TestOnly, IOrderLane {
    uint64[4] private values;
    uint64 public ts;
    uint64 public seq;
    Account private a;
    address public owner;
    address public spot;
    address public perp;
    address public target;
    bool public reject;
    mapping(bytes32 => bool) public sent;
    struct Record {
        bool ready;
        uint64 actual;
        uint128 gross;
    }
    mapping(bytes32 => Record) public terminal;
    uint256 public total;
    event Ioc(bytes32 indexed key, address indexed hedge, uint256 amount, uint256 limit);
    function configure(address to, address trader, address source, address hedge) external onlyAdmin {
        require(target == address(0));
        target = to;
        owner = trader;
        spot = source;
        perp = hedge;
    }
    uint64 public spotSize = 1000e8;
    function setSpotSize(uint64 size) external onlyAdmin {
        require(size > 0 && size <= 1000000e8 && size % 1e6 == 0);
        spotSize = size;
    }
    function mark(
        uint64[4] calldata prices,
        uint64 bid,
        int64 funding,
        uint64 suppliedTime
    ) external onlyAdmin {
        values = prices;
        ts = suppliedTime == 0 ? uint64(block.timestamp) : suppliedTime;
        ++seq;
        a = Account(Rules.Book(prices[2], funding, bid, spotSize, 50000e8), ts, seq, true, true, true, true);
    }
    function fault(
        bool authorize,
        bool flat,
        bool complete,
        bool rejectOrder,
        bool oldSequence
    ) external onlyAdmin {
        a.authorized = authorize;
        a.flatIsolatedOneX = flat;
        a.complete = complete;
        reject = rejectOrder;
        if (oldSequence) a.sequence = seq - 1;
    }
    function marks() external view returns (uint64[4] memory, uint64, uint64) {
        return (values, ts, seq);
    }
    function inspect(address user, address source, address hedge) external view returns (Account memory) {
        require(user == owner && source == spot && hedge == perp);
        return a;
    }
    function sendIoc(
        bytes32 key,
        address hedge,
        uint256 n,
        uint256 price,
        uint256 cap,
        uint64 expires
    ) external {
        require(
            msg.sender == target &&
                !reject &&
                !sent[key] &&
                hedge == perp &&
                expires > block.timestamp &&
                n * price <= cap * 1e8
        );
        sent[key] = true;
        total++;
        emit Ioc(key, hedge, n, price);
    }
    function record(bytes32 key, uint64 n, uint128 gross) public onlyAdmin {
        require(sent[key]);
        Record memory previous = terminal[key];
        if (previous.ready) require(previous.actual == n && previous.gross == gross);
        else terminal[key] = Record(true, n, gross);
    }
    function result(bytes32 key, uint64 n, uint128 gross) external onlyAdmin {
        record(key, n, gross);
        EaveRoyalty(payable(target)).settle(key, n, gross);
    }
}
