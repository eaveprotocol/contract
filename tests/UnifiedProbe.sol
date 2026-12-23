// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
import {EavefiStrategyFactory, EavefiStrategy} from "../contracts/unified/EavefiStrategyFactory.sol";
import {Plan, Status, Outcome, IEaveRead, IMargin, ISpot} from "../contracts/unified/StrategyTypes.sol";

interface SpotControls {
    function stop(bytes32 id) external;
    function cancelOrder(bytes32 id, bool manual) external;
}

contract Calls {
    function attempt(address target, bytes calldata data) external returns (bool) {
        (bool ok, ) = target.call(data);
        return ok;
    }
}

contract Ledger {
    address constant ACTOR = PROBE_ADDRESS;
    fallback(bytes calldata data) external returns (bytes memory) {
        return Probe(ACTOR).read(address(this), data);
    }
    function readFor(address, uint8[4] calldata) external view returns (IEaveRead.MarketSnapshot memory f) {
        Probe p = Probe(ACTOR);
        f.observed = uint64(block.timestamp);
        f.sequence = p.height();
        f.markets[0].mark = p.btc();
        f.markets[2] = IEaveRead.Book(100e8, 9999e6, 0, 1e8, 2, false, true, 10, p.ask());
    }
}

contract Writer {
    uint256 public count;
    address public last;
    function sendRawAction(bytes calldata) external {
        ++count;
        last = msg.sender;
    }
}

contract Token {
    mapping(address => uint256) public balanceOf;
    bool enabled;
    function decimals() external pure returns (uint8) {
        return 6;
    }
    function fund() external {
        balanceOf[msg.sender] = 1e6;
        enabled = true;
    }
    function transferFrom(address from, address to, uint256 n) external returns (bool) {
        require(enabled);
        balanceOf[from] -= n;
        balanceOf[to] += n;
        return true;
    }
}

contract Probe {
    uint64 public height;
    uint64 public btc;
    uint64 public ask;
    uint64 private hype;
    uint64 private usd;
    uint64 private basis;
    uint64 private hold;
    uint64 private spotBid = 99990000;
    int64 private position;
    uint32 private leverage;
    Writer constant writer = Writer(0x3333333333333333333333333333333333333333);
    Token constant token = Token(0x2B3370eE501B4a559b57D449569354196457D8Ab);
    function read(address endpoint, bytes calldata data) external view returns (bytes memory) {
        if (endpoint == address(0xe810)) return abi.encode(true);
        if (endpoint == address(0xe809)) return abi.encode(height);
        if (endpoint == address(0xe803)) return abi.encode(uint64(100e6));
        if (endpoint == address(0xe80e)) return abi.encode(spotBid, spotBid + 10000);
        if (endpoint == address(0xe800))
            return abi.encode(position, position == 0 ? 0 : uint64(12e6), int64(0), leverage, true);
        require(endpoint == address(0xe801));
        (, uint64 asset) = abi.decode(data, (address, uint64));
        return abi.encode(asset == 0 ? usd : hype, asset == 0 ? hold : uint64(0), asset == 0 ? 0 : basis);
    }

    function run(
        EavefiStrategyFactory factory,
        ISpot spot,
        IMargin margin,
        Plan calldata p,
        bytes calldata sig,
        bytes calldata replacement,
        uint8 mode
    ) external returns (bool) {
        height = 40;
        spotBid = 99990000;
        if (mode == 10) hype = 13e6;
        btc = 50000e8;
        ask = 100e8;
        usd = 20e8;
        factory.connect(spot, margin);
        Calls other = new Calls();
        address user = address(this);
        address predicted = factory.predict(user, 0);
        bytes memory request = abi.encodeCall(factory.create, (0, p, sig, true));
        require(!other.attempt(address(factory), request), "wrong owner");
        if (mode == 9 || mode == 11) {
            (bool success, ) = address(factory).call(request);
            require(!success && factory.count(user) == 0, "invalid plan");
            return true;
        }
        EavefiStrategy q = EavefiStrategy(factory.create(0, p, sig, mode != 6));
        if (mode == 6) {
            q.provision(0);
            require(!other.attempt(predicted, abi.encodeCall(q.execute, (q.nextIntent()))), "missing wallet");
            q.provision(1);
        }
        SpotControls controls = SpotControls(address(spot));
        (bool stopped, ) = address(spot).call(abi.encodeCall(controls.stop, (q.key(0))));
        require(!stopped, "live stop");
        if (mode == 5) {
            q.cancel(q.id());
            controls.stop(q.key(0));
            require(!other.attempt(predicted, abi.encodeCall(q.execute, (q.nextIntent()))), "cancelled");
            return true;
        }
        require(
            address(q) == predicted && factory.ownerOf(predicted) == user && factory.count(user) == 1,
            "discovery"
        );
        require(q.wallet(0) != q.wallet(1) && q.wallet(1) != address(0), "wallet");
        require(!other.attempt(predicted, abi.encodeCall(q.cancel, (q.id()))), "cancel");
        bytes32 intent = q.nextIntent();
        if (mode == 1) {
            address first = q.wallet(0);
            q.update(q.id(), p, replacement);
            require(first == q.wallet(0) && intent != q.nextIntent(), "amendment");
            require(!other.attempt(predicted, abi.encodeCall(q.execute, (intent))), "stale");
            intent = q.nextIntent();
        }
        bytes memory entry = abi.encodeCall(q.execute, (intent));
        btc = 49999e8;
        require(!other.attempt(predicted, entry), "IF");
        btc = 50000e8;
        ask = 110e8;
        require(!other.attempt(predicted, entry), "AND");
        ask = 100e8;
        q.setTrigger(q.id(), user);
        require(!other.attempt(predicted, entry), "trigger");
        q.setTrigger(q.id(), address(0));
        q.execute(intent);
        require(
            !other.attempt(predicted, entry) && writer.count() == 1 && writer.last() == q.wallet(0),
            "duplicate"
        );
        require(!other.attempt(predicted, abi.encodeCall(q.reconcile, (intent))), "same height");
        if (mode == 3) q.cancel(q.id());
        height++;
        if (mode == 8) {
            hold = 12e8;
            require(!other.attempt(predicted, abi.encodeCall(q.reconcile, (intent))), "open order");
            require(
                !other.attempt(address(spot), abi.encodeCall(controls.cancelOrder, (q.key(0), false))),
                "early cancel"
            );
            controls.cancelOrder(q.key(0), true);
            height++;
            require(!other.attempt(predicted, abi.encodeCall(q.reconcile, (intent))), "hold");
            hold = 0;
            require(q.reconcile(intent) == Outcome.Halt && q.status() == Status.Halted, "cancelled GTC");
            return true;
        }
        hype = mode == 2 ? 6e6 : 12e6;
        basis = mode == 2 ? 6e8 : 12e8;
        usd -= basis;
        if (mode == 10) {
            hype = 1e6;
            usd = 32e8;
            basis = 0;
        }
        q.reconcile(intent);
        if (mode == 7) {
            require(q.takeProfit() && q.cursor() == 0, "paired");
            bytes32 exit = q.nextIntent();
            height++;
            require(!other.attempt(predicted, abi.encodeCall(q.execute, (exit))), "premature exit");
            spotBid = 101000000;
            q.execute(exit);
            height++;
            hype = 1e6;
            usd += 1111e6;
            require(q.reconcile(exit) == Outcome.Full && q.cursor() == 1, "paired fill");
            return true;
        }
        if (mode == 2 || mode == 3) {
            require(q.status() == (mode == 2 ? Status.Halted : Status.Cancelled) && writer.count() == 1, "halt");
            return true;
        }
        require(q.status() == Status.Active && q.cursor() == 1 && q.wallet(1) != address(0), "progress");
        require(!other.attempt(predicted, entry), "delayed replay");
        intent = q.nextIntent();
        entry = abi.encodeCall(q.execute, (intent));
        height++;
        btc = 49999e8;
        leverage = 3;
        require(!other.attempt(predicted, entry), "second IF");
        btc = 50000e8;
        ask = 110e8;
        require(!other.attempt(predicted, entry), "second AND");
        ask = 100e8;
        require(!other.attempt(predicted, entry), "unfunded royalty");
        token.fund();
        leverage = 2;
        require(!other.attempt(predicted, entry), "leverage");
        leverage = 3;
        q.execute(intent);
        require(writer.count() == 2 && writer.last() == q.wallet(1), "perp");
        require(token.balanceOf(address(margin)) == 10000, "reserve");
        height++;
        position = -6;
        require(!other.attempt(predicted, abi.encodeCall(q.reconcile, (intent))), "partial perp");
        position = mode == 4 ? int64(12) : int64(-12);
        require(q.reconcile(intent) == Outcome.Full && q.status() == Status.Complete, "full");
        require(!other.attempt(predicted, entry) && writer.count() == 2, "finished");
        return true;
    }
}
