// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/**
 * @title HSPMandateGateway
 * @notice AP2-inspired HashKey Settlement Platform (HSP) A2A Payment Mandate Gateway.
 *         Enforces principal-signed payment mandates with per-tx caps, rolling 24h
 *         budgets, recipient allowlists, replay protection, EIP-712 verification,
 *         dry-run `wouldAuthorize`, and immutable compliance receipts.
 */
contract HSPMandateGateway {
    bytes32 public immutable DOMAIN_SEPARATOR;
    bytes32 public constant MANDATE_TYPEHASH = keccak256(
        "PaymentMandate(address principal,address agent,address token,uint256 perTxCap,uint256 dailyBudget,uint64 expiry,bytes32 complianceHash,uint256 nonce)"
    );

    struct Mandate {
        address principal;
        address agent;
        address token;
        uint256 perTxCap;
        uint256 dailyBudget;
        uint64 expiry;
        bytes32 complianceHash;
        uint256 spentInWindow;
        uint64 windowStart;
        bool active;
    }

    struct Receipt {
        bytes32 mandateId;
        address principal;
        address agent;
        address recipient;
        address token;
        uint256 amount;
        bytes32 orderRef;
        bytes32 complianceAttestation;
        uint64 settledAt;
    }

    mapping(bytes32 => Mandate) public mandates;
    mapping(bytes32 => mapping(address => bool)) public allowedRecipients;
    mapping(bytes32 => bool) public usedOrderRefs;
    mapping(bytes32 => Receipt) public receipts;
    mapping(address => uint256) public nonces;

    error MandateNotActive();
    error MandateExpired();
    error UnauthorizedAgent();
    error PerTxCapExceeded(uint256 amount, uint256 cap);
    error DailyBudgetExceeded(uint256 requested, uint256 remaining);
    error RecipientNotAllowlisted(address recipient);
    error OrderAlreadySettled(bytes32 orderRef);
    error InvalidSignature();
    error ZeroAmount();
    error TransferFailed();

    event MandateRegistered(
        bytes32 indexed mandateId,
        address indexed principal,
        address indexed agent,
        address token,
        uint256 perTxCap,
        uint256 dailyBudget,
        uint64 expiry,
        bytes32 complianceHash
    );
    event MandateRevoked(bytes32 indexed mandateId, address indexed principal);
    event RecipientAllowlistUpdated(bytes32 indexed mandateId, address indexed recipient, bool allowed);
    event HSPComplianceReceipt(
        bytes32 indexed receiptId,
        bytes32 indexed mandateId,
        address indexed recipient,
        address agent,
        address token,
        uint256 amount,
        bytes32 orderRef,
        bytes32 complianceAttestation
    );

    constructor() {
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("HSK-Sentinel HSP Gateway")),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    function computeMandateId(
        address principal,
        address agent,
        address token,
        uint256 perTxCap,
        uint256 dailyBudget,
        uint64 expiry,
        bytes32 complianceHash,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(MANDATE_TYPEHASH, principal, agent, token, perTxCap, dailyBudget, expiry, complianceHash, nonce)
        );
    }

    function registerMandate(
        address agent,
        address token,
        uint256 perTxCap,
        uint256 dailyBudget,
        uint64 expiry,
        bytes32 complianceHash,
        address[] calldata initialAllowlist
    ) external returns (bytes32 mandateId) {
        require(agent != address(0) && token != address(0), "zero addr");
        require(expiry > block.timestamp, "bad expiry");
        require(perTxCap > 0 && dailyBudget >= perTxCap, "bad caps");

        uint256 nonce = nonces[msg.sender]++;
        mandateId = computeMandateId(
            msg.sender, agent, token, perTxCap, dailyBudget, expiry, complianceHash, nonce
        );
        mandates[mandateId] = Mandate({
            principal: msg.sender,
            agent: agent,
            token: token,
            perTxCap: perTxCap,
            dailyBudget: dailyBudget,
            expiry: expiry,
            complianceHash: complianceHash,
            spentInWindow: 0,
            windowStart: uint64(block.timestamp),
            active: true
        });
        for (uint256 i = 0; i < initialAllowlist.length; i++) {
            allowedRecipients[mandateId][initialAllowlist[i]] = true;
            emit RecipientAllowlistUpdated(mandateId, initialAllowlist[i], true);
        }
        emit MandateRegistered(
            mandateId, msg.sender, agent, token, perTxCap, dailyBudget, expiry, complianceHash
        );
    }

    function registerMandateBySig(
        address principal,
        address agent,
        address token,
        uint256 perTxCap,
        uint256 dailyBudget,
        uint64 expiry,
        bytes32 complianceHash,
        address[] calldata initialAllowlist,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (bytes32 mandateId) {
        require(expiry > block.timestamp, "bad expiry");
        uint256 nonce = nonces[principal]++;
        bytes32 structHash = computeMandateId(
            principal, agent, token, perTxCap, dailyBudget, expiry, complianceHash, nonce
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != principal) revert InvalidSignature();

        mandateId = structHash;
        mandates[mandateId] = Mandate({
            principal: principal,
            agent: agent,
            token: token,
            perTxCap: perTxCap,
            dailyBudget: dailyBudget,
            expiry: expiry,
            complianceHash: complianceHash,
            spentInWindow: 0,
            windowStart: uint64(block.timestamp),
            active: true
        });
        for (uint256 i = 0; i < initialAllowlist.length; i++) {
            allowedRecipients[mandateId][initialAllowlist[i]] = true;
            emit RecipientAllowlistUpdated(mandateId, initialAllowlist[i], true);
        }
        emit MandateRegistered(
            mandateId, principal, agent, token, perTxCap, dailyBudget, expiry, complianceHash
        );
    }

    function setRecipientAllowed(bytes32 mandateId, address recipient, bool allowed) external {
        require(mandates[mandateId].principal == msg.sender, "not principal");
        allowedRecipients[mandateId][recipient] = allowed;
        emit RecipientAllowlistUpdated(mandateId, recipient, allowed);
    }

    function revokeMandate(bytes32 mandateId) external {
        require(mandates[mandateId].principal == msg.sender, "not principal");
        mandates[mandateId].active = false;
        emit MandateRevoked(mandateId, msg.sender);
    }

    function _remainingDaily(Mandate storage m) internal view returns (uint256) {
        if (block.timestamp >= uint256(m.windowStart) + 1 days) {
            return m.dailyBudget;
        }
        if (m.spentInWindow >= m.dailyBudget) return 0;
        return m.dailyBudget - m.spentInWindow;
    }

    function wouldAuthorize(
        bytes32 mandateId,
        address recipient,
        uint256 amount
    ) external view returns (bool ok, string memory reason, uint256 remainingDaily) {
        Mandate storage m = mandates[mandateId];
        if (!m.active) return (false, "MandateNotActive", 0);
        if (block.timestamp > m.expiry) return (false, "MandateExpired", 0);
        if (amount == 0) return (false, "ZeroAmount", _remainingDaily(m));
        if (!allowedRecipients[mandateId][recipient]) {
            return (false, "RecipientNotAllowlisted", _remainingDaily(m));
        }
        if (amount > m.perTxCap) return (false, "PerTxCapExceeded", _remainingDaily(m));
        uint256 rem = _remainingDaily(m);
        if (amount > rem) return (false, "DailyBudgetExceeded", rem);
        return (true, "OK", rem - amount);
    }

    function settleWithMandate(
        bytes32 mandateId,
        address recipient,
        uint256 amount,
        bytes32 orderRef,
        bytes32 complianceAttestation
    ) external returns (bytes32 receiptId) {
        Mandate storage m = mandates[mandateId];
        if (!m.active) revert MandateNotActive();
        if (block.timestamp > m.expiry) revert MandateExpired();
        if (msg.sender != m.agent && msg.sender != m.principal) revert UnauthorizedAgent();
        if (amount == 0) revert ZeroAmount();
        if (usedOrderRefs[orderRef]) revert OrderAlreadySettled(orderRef);
        if (!allowedRecipients[mandateId][recipient]) revert RecipientNotAllowlisted(recipient);
        if (amount > m.perTxCap) revert PerTxCapExceeded(amount, m.perTxCap);

        if (block.timestamp >= uint256(m.windowStart) + 1 days) {
            m.windowStart = uint64(block.timestamp);
            m.spentInWindow = 0;
        }
        uint256 rem = m.dailyBudget - m.spentInWindow;
        if (amount > rem) revert DailyBudgetExceeded(amount, rem);

        m.spentInWindow += amount;
        usedOrderRefs[orderRef] = true;

        bool ok = IERC20Minimal(m.token).transferFrom(m.principal, recipient, amount);
        if (!ok) revert TransferFailed();

        receiptId = keccak256(
            abi.encodePacked(mandateId, recipient, amount, orderRef, block.timestamp, block.chainid)
        );
        receipts[receiptId] = Receipt({
            mandateId: mandateId,
            principal: m.principal,
            agent: msg.sender,
            recipient: recipient,
            token: m.token,
            amount: amount,
            orderRef: orderRef,
            complianceAttestation: complianceAttestation,
            settledAt: uint64(block.timestamp)
        });

        emit HSPComplianceReceipt(
            receiptId, mandateId, recipient, msg.sender, m.token, amount, orderRef, complianceAttestation
        );
    }
}
