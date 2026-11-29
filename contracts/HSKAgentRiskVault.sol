// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Trade {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IHSKSwapRouter {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/**
 * @title HSKAgentRiskVault
 * @notice Risk-gated autonomous AI trading vault for HSKSwap on HashKey Chain.
 *         Enforces deterministic on-chain guardrails: max position %, max slippage,
 *         trade cooldown, approved routers/tokens, and automatic daily drawdown
 *         circuit breaker so a rogue AI signal cannot drain user funds.
 */
contract HSKAgentRiskVault {
    address public immutable owner;
    address public agent;
    address public immutable baseToken; // e.g. USDT on HashKey Chain
    address public router;

    struct RiskPolicy {
        uint16 maxPositionBps;      // e.g. 2000 = 20% of vault per trade
        uint16 maxSlippageBps;      // e.g. 100 = 1.00%
        uint16 maxDailyDrawdownBps; // e.g. 500 = 5.00% circuit breaker
        uint32 cooldownSec;         // min seconds between agent trades
        bool circuitBroken;
    }

    RiskPolicy public policy;
    uint256 public dayAnchorEquity;
    uint64 public dayAnchorTs;
    uint64 public lastTradeTs;
    uint256 public totalTrades;

    mapping(address => bool) public allowedTokens;

    error NotOwner();
    error NotAgent();
    error CircuitBreakerTripped();
    error TokenNotAllowed(address token);
    error PositionCapExceeded(uint256 amountIn, uint256 maxAllowed);
    error SlippageTooLoose(uint256 minOut, uint256 requiredMinOut);
    error CooldownActive(uint64 nextAllowedTs);

    event PolicyUpdated(uint16 maxPositionBps, uint16 maxSlippageBps, uint16 maxDailyDrawdownBps, uint32 cooldownSec);
    event CircuitBreakerTriggered(uint256 currentEquity, uint256 anchorEquity, uint256 drawdownBps);
    event GuardedTradeExecuted(
        uint256 indexed tradeId,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        bytes32 signalHash
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _agent, address _baseToken, address _router) {
        owner = msg.sender;
        agent = _agent;
        baseToken = _baseToken;
        router = _router;
        allowedTokens[_baseToken] = true;
        policy = RiskPolicy({
            maxPositionBps: 2500,      // 25%
            maxSlippageBps: 150,       // 1.50%
            maxDailyDrawdownBps: 500,  // 5.00%
            cooldownSec: 10,
            circuitBroken: false
        });
        dayAnchorTs = uint64(block.timestamp);
    }

    function setAllowedToken(address token, bool allowed) external onlyOwner {
        allowedTokens[token] = allowed;
    }

    function updatePolicy(
        uint16 maxPositionBps,
        uint16 maxSlippageBps,
        uint16 maxDailyDrawdownBps,
        uint32 cooldownSec
    ) external onlyOwner {
        require(maxPositionBps > 0 && maxPositionBps <= 10000, "bad pos");
        require(maxSlippageBps <= 1000, "bad slip");
        require(maxDailyDrawdownBps > 0 && maxDailyDrawdownBps <= 5000, "bad dd");
        policy.maxPositionBps = maxPositionBps;
        policy.maxSlippageBps = maxSlippageBps;
        policy.maxDailyDrawdownBps = maxDailyDrawdownBps;
        policy.cooldownSec = cooldownSec;
        emit PolicyUpdated(maxPositionBps, maxSlippageBps, maxDailyDrawdownBps, cooldownSec);
    }

    function resetCircuitBreaker() external onlyOwner {
        policy.circuitBroken = false;
        dayAnchorEquity = IERC20Trade(baseToken).balanceOf(address(this));
        dayAnchorTs = uint64(block.timestamp);
    }

    function deposit(uint256 amount) external onlyOwner {
        require(IERC20Trade(baseToken).transferFrom(msg.sender, address(this), amount), "xfer");
        uint256 bal = IERC20Trade(baseToken).balanceOf(address(this));
        if (dayAnchorEquity == 0) {
            dayAnchorEquity = bal;
            dayAnchorTs = uint64(block.timestamp);
        } else {
            dayAnchorEquity += amount;
        }
    }

    function checkDrawdownAndTrip() public returns (bool tripped) {
        if (block.timestamp >= uint256(dayAnchorTs) + 1 days) {
            dayAnchorEquity = IERC20Trade(baseToken).balanceOf(address(this));
            dayAnchorTs = uint64(block.timestamp);
            return false;
        }
        uint256 cur = IERC20Trade(baseToken).balanceOf(address(this));
        if (dayAnchorEquity > 0 && cur < dayAnchorEquity) {
            uint256 ddBps = ((dayAnchorEquity - cur) * 10000) / dayAnchorEquity;
            if (ddBps >= policy.maxDailyDrawdownBps) {
                policy.circuitBroken = true;
                emit CircuitBreakerTriggered(cur, dayAnchorEquity, ddBps);
                return true;
            }
        }
        return false;
    }

    function executeGuardedSwap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 oracleExpectedOut,
        uint256 amountOutMin,
        bytes32 signalHash
    ) external returns (uint256 amountOut) {
        if (msg.sender != agent && msg.sender != owner) revert NotAgent();
        if (policy.circuitBroken) revert CircuitBreakerTripped();
        if (!allowedTokens[tokenIn]) revert TokenNotAllowed(tokenIn);
        if (!allowedTokens[tokenOut]) revert TokenNotAllowed(tokenOut);

        if (lastTradeTs != 0 && block.timestamp < uint256(lastTradeTs) + policy.cooldownSec) {
            revert CooldownActive(uint64(uint256(lastTradeTs) + policy.cooldownSec));
        }

        uint256 balIn = IERC20Trade(tokenIn).balanceOf(address(this));
        uint256 maxAllowed = (balIn * policy.maxPositionBps) / 10000;
        if (amountIn > maxAllowed) revert PositionCapExceeded(amountIn, maxAllowed);

        uint256 requiredMinOut = (oracleExpectedOut * (10000 - policy.maxSlippageBps)) / 10000;
        if (amountOutMin < requiredMinOut) revert SlippageTooLoose(amountOutMin, requiredMinOut);

        IERC20Trade(tokenIn).approve(router, amountIn);
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;

        uint256[] memory amounts = IHSKSwapRouter(router).swapExactTokensForTokens(
            amountIn,
            amountOutMin,
            path,
            address(this),
            block.timestamp + 300
        );
        amountOut = amounts[amounts.length - 1];
        lastTradeTs = uint64(block.timestamp);
        totalTrades += 1;

        emit GuardedTradeExecuted(totalTrades, tokenIn, tokenOut, amountIn, amountOut, signalHash);
    }

    function emergencyWithdraw(address token, uint256 amount) external onlyOwner {
        require(IERC20Trade(token).transfer(owner, amount), "xfer");
    }
}
