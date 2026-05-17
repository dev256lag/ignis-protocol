// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Owned} from "solmate/src/auth/Owned.sol";
import {Ignis} from "./IgnisToken.sol";
import {IgnisVault} from "./IgnisVault.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IWETH} from "./interfaces/IWETH.sol";
import {IUniswapV3Factory} from "./interfaces/IUniswapV3Factory.sol";
import {IUniswapV3Pool} from "./interfaces/IUniswapV3Pool.sol";

contract IgnisForge is Owned {
    /// @dev monad network
    IWETH public constant WETH = IWETH(0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A);
    address public constant POSITION_MANAGER = 0x46A15B0b27311cedF172AB29E4f4766fbE7F4364;
    IUniswapV3Factory public constant FACTORY = IUniswapV3Factory(0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865);

    /// @dev create when deploying this contract
    Ignis public immutable IGNIS;
    IgnisVault public immutable VAULT;

    IUniswapV3Pool public pool;
    uint256 public nextBurnTime;
    uint256 public nextChaosTime;

    /// @dev token info
    uint256 private constant TOKEN_SUPPLY = 100_000_000e18;
    uint256 private constant BENCHMARK_SUPPLY = TOKEN_SUPPLY / 100;

    /// @dev fee of the pool which nft locked in IgnisVault contract is created
    uint24 private constant POOL_FEE = 10_000;

    /// @dev uniswap v3 constants
    uint160 private constant MIN_SQRT_RATIO = 4295128739;
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// @dev token0 in liquidity pool
    address private token0;

    event BurnExecuted(uint256 indexed emberRate, uint256 wethToOwner, uint256 wethBuyback, uint256 ignBurned);
    event StabilityForged(uint256 wethIn, uint256 ignBurned);

    constructor() Owned(msg.sender) {
        IGNIS = new Ignis(msg.sender, TOKEN_SUPPLY);
        VAULT = new IgnisVault(msg.sender, POSITION_MANAGER);
        IGNIS.renounceOwnership();
    }

    receive() external payable {
        WETH.deposit{value: msg.value}();
    }

    function igniteBurn() external {
        uint256 burnedSupply = IGNIS.balanceOf(address(0));
        uint256 emberRate = burnedSupply / BENCHMARK_SUPPLY;

        require(emberRate < 90, "burns complete");

        uint256 interval = 4 hours;
        if (emberRate >= 5)  interval += 2 hours;
        if (emberRate >= 10) interval += 2 hours;
        if (emberRate >= 15) interval += 2 hours;
        if (emberRate >= 20) interval += 2 hours;
        if (emberRate >= 25) interval += 2 hours;
        if (emberRate >= 30) interval += 2 hours;
        if (emberRate >= 35) interval += 2 hours;
        if (emberRate >= 40) interval += 2 hours;
        if (emberRate >= 45) interval += 2 hours;
        if (emberRate >= 50) interval += 2 hours;
        if (emberRate >= 55) interval += 2 hours;
        if (emberRate >= 60) interval += 2 hours;
        if (emberRate >= 65) interval += 2 hours;
        if (emberRate >= 70) interval += 2 hours;
        if (emberRate >= 75) interval += 2 hours;
        if (emberRate >= 80) interval += 2 hours;
        if (emberRate >= 85) interval += 2 hours;

        require(block.timestamp >= nextBurnTime, "burn not ready");
        nextBurnTime = block.timestamp + interval;

        uint256 wethGain = WETH.balanceOf(address(this));
        VAULT.claimBurn();

        wethGain = WETH.balanceOf(address(this)) - wethGain;
        uint256 wethToOwner;
        uint256 wethBuyback;
        if (wethGain > 0) {
            if (emberRate < 25) {
                wethToOwner = wethGain;
                WETH.transfer(owner, wethGain);
            } else if (emberRate < 50) {
                uint256 ownerShare = wethGain / 2;
                wethToOwner = ownerShare;
                wethBuyback = wethGain - ownerShare;
                WETH.transfer(owner, ownerShare);
                _ensurePool();
                swap(address(WETH), address(IGNIS), wethGain - ownerShare);
            } else {
                wethBuyback = wethGain;
                _ensurePool();
                swap(address(WETH), address(IGNIS), wethGain);
            }
        }

        uint256 ignisBalance = IGNIS.balanceOf(address(this));
        if (ignisBalance > 0) IGNIS.transfer(address(0), ignisBalance);
        emit BurnExecuted(emberRate, wethToOwner, wethBuyback, ignisBalance);
    }

    function forgeStability() external {
        require(block.timestamp >= nextChaosTime, "chaos not ready");
        if (VAULT.nftId() == 0) return;
        VAULT.claimFees();
        require(WETH.balanceOf(address(this)) >= 1e18, "insufficient MON");
        nextChaosTime = block.timestamp + 1 hours;
        if (address(pool) == address(0)) {
            pool = IUniswapV3Pool(FACTORY.getPool(address(WETH), address(IGNIS), POOL_FEE));
            require(address(pool) != address(0), "pool not found");
            token0 = pool.token0();
        }

        uint256 ignBurned = IGNIS.balanceOf(address(this));
        if (ignBurned > 0) IGNIS.transfer(address(0), ignBurned);

        uint256 wethIn = WETH.balanceOf(address(this));
        uint256 balance;
        for (uint256 i; i < 3; i++) {
            balance = WETH.balanceOf(address(this));
            if (balance > 0) swap(address(WETH), address(IGNIS), balance);
            balance = IGNIS.balanceOf(address(this));
            if (balance > 0) swap(address(IGNIS), address(WETH), balance);
        }
        emit StabilityForged(wethIn, ignBurned);
    }

    function pancakeV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        require(msg.sender == address(pool), "unauthorized");
        bool zeroForOne = data.length > 0;
        address token = zeroForOne ? token0 : token0 == address(WETH) ? address(IGNIS) : address(WETH);
        uint256 amount = zeroForOne ? uint256(amount0) : uint256(amount1);
        IERC20(token).transfer(address(pool), amount);
    }

    function _ensurePool() private {
        if (address(pool) == address(0)) {
            pool = IUniswapV3Pool(FACTORY.getPool(address(WETH), address(IGNIS), POOL_FEE));
            require(address(pool) != address(0), "pool not found");
            token0 = pool.token0();
        }
    }

    function swap(address tokenIn, address tokenOut, uint256 amount) private {
        if (amount == 0) return;
        bool zeroForOne = tokenIn < tokenOut;
        uint160 sqrt = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        // solhint-disable-next-line no-empty-blocks
        try pool.swap(address(this), zeroForOne, int256(amount), sqrt, zeroForOne ? bytes("1") : bytes("")) {} catch {}
    }
}
