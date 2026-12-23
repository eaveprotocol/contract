// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface IEavefiCoreWriterV1 {
    function sendRawAction(bytes calldata data) external;
}

/// @notice Creates one permanent HyperCore wallet per caller in this factory.
contract EavefiCoreWalletFactoryV1 {
    mapping(address => address) public walletOf;

    event WalletCreated(address indexed owner, address indexed wallet);

    error WalletExists();

    constructor() {
        if (block.chainid != 998 && block.chainid != 999) revert EavefiCoreWalletV1.UnsupportedChain();
    }

    /// @dev The direct caller becomes the owner, including when a router calls this function.
    function create() external returns (address wallet) {
        if (walletOf[msg.sender] != address(0)) revert WalletExists();

        // Bind the address to this chain and caller, independent of other users' creation order.
        // Only the confirmed walletOf entry is a funding destination.
        bytes32 salt = keccak256(abi.encode(block.chainid, msg.sender));
        wallet = address(new EavefiCoreWalletV1{salt: salt}(msg.sender));
        walletOf[msg.sender] = wallet;
        emit WalletCreated(msg.sender, wallet);
    }
}

/// @notice Holds USDC on HyperCore and returns it only to the owner's default perps account.
/// @dev The owner funds this address with a signed HyperCore transfer. HyperCore is the
///      source of balances. The wallet tracks only the outstanding withdrawal request.
contract EavefiCoreWalletV1 {
    // Wallet amounts use 6 decimals. Core spot balances and SendAsset use 8.
    uint64 private constant E8_PER_E6 = 100;
    uint64 public constant ACTIVATION_ESTIMATE_E6 = 1_000_000;
    uint64 public constant MAX_AMOUNT_E6 = type(uint64).max / E8_PER_E6;

    // HyperCore read precompiles
    address private constant SPOT_BALANCE = address(0x801);
    address private constant WITHDRAWABLE = address(0x803);
    address private constant CORE_BLOCK_NUMBER = address(0x809);
    address private constant CORE_USER_EXISTS = address(0x810);

    // CoreWriter v1, action 13 (SendAsset)
    IEavefiCoreWriterV1 private constant WRITER = IEavefiCoreWriterV1(0x3333333333333333333333333333333333333333);
    bytes4 private constant SEND_ASSET = 0x0100000d;
    uint32 private constant SPOT_DEX = type(uint32).max;
    uint32 private constant PERPS_DEX = 0;
    uint64 private constant USDC_TOKEN = 0;

    struct Withdrawal {
        uint64 id;
        uint64 coreBlock;
        uint64 amountE6;
        bool fromSpot;
    }

    address public immutable owner;
    address public immutable factory;

    uint64 public nextId = 1;
    Withdrawal public pending; // An id of zero means the wallet is unlocked.

    event WithdrawalSubmitted(uint64 indexed id, uint64 coreBlock, uint64 amountE6, bool fromSpot);
    event WithdrawalAcknowledged(uint64 indexed id, uint64 coreBlock);

    error UnsupportedChain();
    error Unauthorized();
    error InactiveAccount();
    error InvalidRead(address endpoint);
    error InvalidAmount();
    error InsufficientAvailable();
    error WriterUnavailable();
    error WithdrawalPending();
    error WrongRequest();
    error SameCoreBlock();

    constructor(address user) {
        if (block.chainid != 998 && block.chainid != 999) revert UnsupportedChain();
        if (user == address(0) || user == address(this)) revert Unauthorized();
        if (address(WRITER).code.length == 0) revert WriterUnavailable();
        if (!_isActive(user)) revert InactiveAccount();

        owner = user;
        factory = msg.sender;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    // Balances and funding

    /// @notice Returns withdrawal limits by source. Shared collateral makes the limits non-additive.
    function balances()
        external
        view
        returns (uint64 coreBlock, bool ownerActive, bool walletActive, uint64 perpsE6, uint64 spotE6)
    {
        coreBlock = _coreBlockNumber();
        ownerActive = _isActive(owner);
        walletActive = _isActive(address(this));

        if (walletActive) {
            perpsE6 = _perpsWithdrawableE6(address(this));
            spotE6 = _spotAvailableE6();
        }
    }

    /// @notice Estimates the net credit for an owner-signed usdSend from perps.
    /// @dev Another transfer can activate this wallet before the quoted transfer arrives.
    function quoteDeposit(uint64 grossE6)
        external
        view
        returns (address destination, uint64 activationE6, uint64 estimatedCreditE6)
    {
        if (pending.id != 0) revert WithdrawalPending();
        // Do not recommend new funding while the only exit route is unavailable.
        if (address(WRITER).code.length == 0) revert WriterUnavailable();
        if (!_isActive(owner)) revert InactiveAccount();

        destination = address(this);
        activationE6 = _isActive(destination) ? 0 : ACTIVATION_ESTIMATE_E6;
        if (grossE6 <= activationE6 || grossE6 > MAX_AMOUNT_E6) revert InvalidAmount();
        if (grossE6 > _perpsWithdrawableE6(owner)) revert InsufficientAvailable();

        estimatedCreditE6 = grossE6 - activationE6;
    }

    // Owner withdrawals

    /// @notice Requests a transfer from wallet spot or perps to the owner's perps account.
    /// @param expectedId The nextId observed when preparing this request.
    function withdrawUSDC(bool fromSpot, uint64 amountE6, uint64 expectedId) external onlyOwner {
        if (pending.id != 0) revert WithdrawalPending();
        if (expectedId != nextId) revert WrongRequest();
        if (amountE6 == 0 || amountE6 > MAX_AMOUNT_E6) revert InvalidAmount();
        if (address(WRITER).code.length == 0) revert WriterUnavailable();
        if (!_isActive(owner) || !_isActive(address(this))) revert InactiveAccount();

        uint64 availableE6 = fromSpot ? _spotAvailableE6() : _perpsWithdrawableE6(address(this));
        if (amountE6 > availableE6) revert InsufficientAvailable();

        // Lock before calling the writer. A synchronous revert rolls back both changes.
        uint64 coreBlock = _coreBlockNumber();
        ++nextId;
        pending = Withdrawal(expectedId, coreBlock, amountE6, fromSpot);

        _sendUSDCToOwner(fromSpot, amountE6);
        emit WithdrawalSubmitted(expectedId, coreBlock, amountE6, fromSpot);
    }

    /// @notice Unlocks the wallet after the owner checks the outcome on HyperCore.
    /// @dev Both success and failure require acknowledgement. A later block alone cannot prove settlement.
    function acknowledgeWithdrawal(uint64 id) external onlyOwner {
        Withdrawal memory request = pending;
        if (id == 0 || id != request.id) revert WrongRequest();

        uint64 coreBlock = _coreBlockNumber();
        if (coreBlock <= request.coreBlock) revert SameCoreBlock();

        delete pending;
        emit WithdrawalAcknowledged(id, coreBlock);
    }

    // HyperCore protocol encoding

    function _sendUSDCToOwner(bool fromSpot, uint64 amountE6) private {
        uint32 sourceDex = fromSpot ? SPOT_DEX : PERPS_DEX;
        uint64 amountE8 = amountE6 * E8_PER_E6;

        // A zero subaccount selects this wallet's own Core balance.
        bytes memory payload = abi.encode(owner, address(0), sourceDex, PERPS_DEX, USDC_TOKEN, amountE8);
        WRITER.sendRawAction(abi.encodePacked(SEND_ASSET, payload));
    }

    function _isActive(address user) private view returns (bool) {
        return abi.decode(_read(CORE_USER_EXISTS, abi.encode(user), 32), (bool));
    }

    function _coreBlockNumber() private view returns (uint64 blockNumber) {
        blockNumber = abi.decode(_read(CORE_BLOCK_NUMBER, "", 32), (uint64));
        if (blockNumber == 0) revert InvalidRead(CORE_BLOCK_NUMBER);
    }

    function _perpsWithdrawableE6(address user) private view returns (uint64) {
        return abi.decode(_read(WITHDRAWABLE, abi.encode(user), 32), (uint64));
    }

    function _spotAvailableE6() private view returns (uint64) {
        bytes memory result = _read(SPOT_BALANCE, abi.encode(address(this), USDC_TOKEN), 96);
        (uint64 totalE8, uint64 holdE8,) = abi.decode(result, (uint64, uint64, uint64));
        if (holdE8 > totalE8) revert InvalidRead(SPOT_BALANCE);

        // Round down so the request never exceeds the unlocked balance.
        return (totalE8 - holdE8) / E8_PER_E6;
    }

    // L1Read accepts ABI arguments without a function selector.
    function _read(address endpoint, bytes memory args, uint256 expectedSize) private view returns (bytes memory data) {
        bool ok;
        (ok, data) = endpoint.staticcall{gas: 60_000}(args);
        if (!ok || data.length != expectedSize) revert InvalidRead(endpoint);
    }
}
