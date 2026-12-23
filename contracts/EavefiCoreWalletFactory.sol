// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {EavefiCoreWalletV1} from "./EavefiCoreWalletV1.sol";

/// @notice Deploy this once. Its address remains the factory and CREATE2 deployer across upgrades.
contract EavefiCoreWalletFactoryProxy is ERC1967Proxy {
    constructor(address initialOwner)
        ERC1967Proxy(address(new EavefiCoreWalletFactory()), abi.encodeCall(EavefiCoreWalletFactory.initialize, (initialOwner)))
    {}
}

/// @notice UUPS implementation. The factory owner controls factory code, never the V1 wallet code.
/// @dev Keep this implementation and the proxy source stable. Extend in separate files for releases.
contract EavefiCoreWalletFactory is Ownable2StepUpgradeable, UUPSUpgradeable {
    bytes32 public constant FACTORY_ID = keccak256("Eave.CoreWalletFactory");

    // Slot 0 belongs to the proxy. Append fields in future releases. Never reorder or retype.
    mapping(address => address) public walletOf;

    event WalletCreated(address indexed owner, address indexed wallet);

    error WalletExists();
    error OwnershipRequired();
    error IncompatibleFactory();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address initialOwner) external onlyProxy initializer {
        if (block.chainid != 998 && block.chainid != 999) revert EavefiCoreWalletV1.UnsupportedChain();
        if (initialOwner == address(this)) revert OwnableInvalidOwner(initialOwner);
        __Ownable_init(initialOwner);
        __Ownable2Step_init();
    }

    function factoryVersion() public pure virtual returns (uint64) {
        return 1;
    }

    /// @dev CREATE2 during delegatecall uses the proxy as deployer. The caller owns the wallet.
    function create() public virtual onlyProxy returns (address wallet) {
        if (walletOf[msg.sender] != address(0)) revert WalletExists();
        bytes32 salt = keccak256(abi.encode(block.chainid, msg.sender));
        wallet = address(new EavefiCoreWalletV1{salt: salt}(msg.sender));
        walletOf[msg.sender] = wallet;
        emit WalletCreated(msg.sender, wallet);
    }

    // The zero address cancels a pending nomination in Ownable2Step.
    function transferOwnership(address candidate) public override onlyOwner {
        if (candidate == address(this) || candidate == owner()) revert OwnableInvalidOwner(candidate);
        super.transferOwnership(candidate);
    }

    function renounceOwnership() public pure override {
        revert OwnershipRequired();
    }

    /// @dev UUPS also verifies the ERC-1822 UUID. A family tag and version are sanity checks,
    ///      not proof of storage compatibility or honest behavior. Review every implementation.
    function _authorizeUpgrade(address candidate) internal view override onlyOwner {
        if (candidate.code.length == 0 || candidate == address(this)) revert IncompatibleFactory();
        EavefiCoreWalletFactory next = EavefiCoreWalletFactory(candidate);
        if (next.FACTORY_ID() != FACTORY_ID || next.factoryVersion() <= factoryVersion())
            revert IncompatibleFactory();
    }
}
