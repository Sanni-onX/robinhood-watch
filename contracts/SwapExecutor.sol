// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * SwapExecutor — a minimal, self-owned router for buying/selling memecoins against Uniswap
 * v2/v3 pools directly. The chain's Uniswap uses a custom router we can't safely call, so we
 * deploy this instead. The swap logic is identical to the honeypot simulator that's already
 * been validated against dozens of live pools — the only additions are min-out (slippage)
 * enforcement and sending the proceeds to the caller.
 *
 * buy():  caller sends ETH -> wrapped to WETH -> swapped to token -> token delivered to caller.
 * sell(): caller approves token, we pull it -> swap to WETH -> unwrap -> ETH sent to caller.
 * Stateless and ownerless: it never custodies funds between calls, so there's nothing to steal.
 */
interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}
interface IWETH is IERC20 {
    function deposit() external payable;
    function withdraw(uint256) external;
}
interface IV2Pair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256, uint256, address, bytes calldata) external;
}
interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address, bool, int256, uint160, bytes calldata) external returns (int256, int256);
}

contract SwapExecutor {
    address public constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    uint160 private constant MIN_SQRT = 4295128740;
    uint160 private constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;

    receive() external payable {}

    /// Buy `token` from `pool` with msg.value ETH. Tokens go to msg.sender. Reverts if out < minOut.
    function buy(address pool, address token, bool isV3, uint256 minOut) external payable returns (uint256 out) {
        IWETH(WETH).deposit{value: msg.value}();
        uint256 before = IERC20(token).balanceOf(msg.sender);

        if (isV3) {
            bool zeroForOne = IV3Pool(pool).token0() == WETH;
            IV3Pool(pool).swap(msg.sender, zeroForOne, int256(msg.value), zeroForOne ? MIN_SQRT : MAX_SQRT, abi.encode(pool));
        } else {
            address t0 = IV2Pair(pool).token0();
            (uint112 r0, uint112 r1,) = IV2Pair(pool).getReserves();
            (uint256 rIn, uint256 rOut) = t0 == WETH ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
            uint256 amtOut = _amountOut(msg.value, rIn, rOut);
            IWETH(WETH).transfer(pool, msg.value);
            (uint256 a0, uint256 a1) = t0 == WETH ? (uint256(0), amtOut) : (amtOut, uint256(0));
            IV2Pair(pool).swap(a0, a1, msg.sender, "");
        }
        out = IERC20(token).balanceOf(msg.sender) - before;
        require(out >= minOut, "slippage");
    }

    /// Sell `amountIn` of `token` into `pool` for ETH, sent to msg.sender. Approve this contract first.
    function sell(address pool, address token, bool isV3, uint256 amountIn, uint256 minOut) external returns (uint256 ethOut) {
        require(IERC20(token).transferFrom(msg.sender, address(this), amountIn), "pull fail");

        if (isV3) {
            bool zeroForOne = IV3Pool(pool).token0() == token;
            IV3Pool(pool).swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT, abi.encode(pool));
        } else {
            address t0 = IV2Pair(pool).token0();
            (uint112 r0, uint112 r1,) = IV2Pair(pool).getReserves();
            (uint256 rTok, uint256 rW) = t0 == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
            uint256 poolBefore = IERC20(token).balanceOf(pool);
            _safeTransfer(token, pool, amountIn);
            uint256 got = IERC20(token).balanceOf(pool) - poolBefore; // fee-on-transfer safe
            uint256 wOut = _amountOut(got, rTok, rW);
            (uint256 a0, uint256 a1) = t0 == token ? (uint256(0), wOut) : (wOut, uint256(0));
            IV2Pair(pool).swap(a0, a1, address(this), "");
        }
        ethOut = IERC20(WETH).balanceOf(address(this));
        require(ethOut >= minOut, "slippage");
        IWETH(WETH).withdraw(ethOut);
        (bool ok,) = msg.sender.call{value: ethOut}("");
        require(ok, "eth send fail");
    }

    /// V3 pays for its swap here — send whichever token the pool is owed, from our balance.
    function uniswapV3SwapCallback(int256 a0d, int256 a1d, bytes calldata data) external {
        address pool = abi.decode(data, (address));
        require(msg.sender == pool, "bad callback");
        if (a0d > 0) _safeTransfer(IV3Pool(pool).token0(), pool, uint256(a0d));
        if (a1d > 0) _safeTransfer(IV3Pool(pool).token1(), pool, uint256(a1d));
    }

    function _safeTransfer(address t, address to, uint256 v) private {
        (bool ok, bytes memory ret) = t.call(abi.encodeWithSelector(IERC20.transfer.selector, to, v));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer fail");
    }
    function _amountOut(uint256 aIn, uint256 rIn, uint256 rOut) private pure returns (uint256) {
        uint256 inFee = aIn * 997;
        return (inFee * rOut) / (rIn * 1000 + inFee);
    }
}
