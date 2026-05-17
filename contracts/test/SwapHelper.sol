// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IUniswapV3Pool} from "../interfaces/IUniswapV3Pool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Test-only helper to execute a one-way swap on a PancakeSwap V3 pool
contract SwapHelper {
    uint160 private constant MIN_SQRT_RATIO = 4295128739;
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    IUniswapV3Pool public pool;
    address public token0;
    address public token1;

    constructor(address _pool, address _token0, address _token1) {
        pool   = IUniswapV3Pool(_pool);
        token0 = _token0;
        token1 = _token1;
    }

    function buy(address tokenIn, uint256 amount) external {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amount);
        bool zeroForOne = tokenIn == token0;
        uint160 sqrt = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        pool.swap(msg.sender, zeroForOne, int256(amount), sqrt, zeroForOne ? bytes("1") : bytes(""));
    }

    function pancakeV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        require(msg.sender == address(pool));
        bool zeroForOne = data.length > 0;
        address token = zeroForOne ? token0 : token1;
        uint256 amount = zeroForOne ? uint256(amount0) : uint256(amount1);
        IERC20(token).transfer(address(pool), amount);
    }
}
