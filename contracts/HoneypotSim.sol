// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * HoneypotSim — atomic buy -> transfer -> sell round trip, executed inside a single
 * eth_call with state overrides. Never deployed on-chain; its runtime bytecode is
 * injected at SIM_ADDRESS and the caller's ETH balance is fabricated.
 *
 * Why round-trip and not static analysis: a honeypot is defined by what happens when
 * you try to LEAVE. Bytecode scanners miss delayed arming, balance-gated blacklists,
 * and hooks. Actually attempting the sell against real pool state cannot be fooled by
 * source-level obfuscation, because we are not reading the source — we are exiting.
 *
 * We swap DIRECTLY against the pool, not through a router. Two reasons: routers add
 * failure modes that aren't the token's fault, and it means we don't depend on knowing
 * a router address (which differs per chain deployment).
 *
 * Taxes are measured exactly, not inferred from price:
 *   buyTax  = 1 - (tokens we received / tokens the pool sent us)
 *   sellTax = 1 - (tokens the pair received / tokens we sent it)
 * A price-based estimate would fold in pool fees and slippage and be wrong.
 */

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IWETH is IERC20 {
    function deposit() external payable;
}

interface IV2Pair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256, uint256, address, bytes calldata) external;
}

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address, bool, int256, uint160, bytes calldata)
        external returns (int256, int256);
}

contract HoneypotSim {
    // Uniswap V3 sqrt price bounds, +/- 1 so the swap is unbounded in practice.
    uint160 private constant MIN_SQRT = 4295128740;
    uint160 private constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;

    struct Result {
        bool buyOk;
        bool sellOk;
        bool transferOk;        // can we move the token at all? catches blacklist / paused transfer
        uint256 poolSentTokens; // what the pool was instructed to send us on the buy
        uint256 weGotTokens;    // what actually landed  -> difference is the buy tax
        uint256 weSentTokens;   // what we handed the pair on the sell
        uint256 pairGotTokens;  // what actually arrived -> difference is the sell tax
        uint256 wethIn;
        uint256 wethOut;        // round-trip recovery; the number that matters
        uint256 buyGas;
        uint256 sellGas;
    }

    address private pool;
    address private token;
    address private weth;
    bool private isV3;

    function run(address _pool, address _token, address _weth, bool _isV3, uint256 amountIn)
        external
        payable
        returns (Result memory r)
    {
        pool = _pool;
        token = _token;
        weth = _weth;
        isV3 = _isV3;

        r.wethIn = amountIn;
        IWETH(_weth).deposit{value: amountIn}();

        uint256 g = gasleft();
        try this.doBuy(amountIn) returns (uint256 sent) {
            r.buyOk = true;
            r.poolSentTokens = sent;
        } catch {
            r.buyOk = false;
        }
        r.buyGas = g - gasleft();
        if (!r.buyOk) return r;

        r.weGotTokens = IERC20(_token).balanceOf(address(this));
        // Pool "sold" us tokens but none arrived: a total-capture honeypot.
        if (r.weGotTokens == 0) {
            r.buyOk = false;
            return r;
        }

        // Can we move the token at all, to an address that is not the pool? A token that
        // permits pool-bound transfers but blocks wallet-bound ones is still a trap for
        // anyone who wants to move funds, and it's a strong rug tell.
        (bool ok, bytes memory ret) =
            _token.call(abi.encodeWithSelector(IERC20.transfer.selector, address(0xdead), 1));
        r.transferOk = ok && (ret.length == 0 || abi.decode(ret, (bool)));

        uint256 sellAmt = IERC20(_token).balanceOf(address(this));
        g = gasleft();
        try this.doSell(sellAmt) returns (uint256 sentT, uint256 gotT) {
            r.sellOk = true;
            r.weSentTokens = sentT;
            r.pairGotTokens = gotT;
        } catch {
            r.sellOk = false;
        }
        r.sellGas = g - gasleft();

        r.wethOut = IERC20(_weth).balanceOf(address(this));
    }

    /// @dev external only so the caller can try/catch it and get a clean revert boundary.
    function doBuy(uint256 amountIn) external returns (uint256 poolSent) {
        require(msg.sender == address(this));

        if (isV3) {
            bool zeroForOne = IV3Pool(pool).token0() == weth;
            (int256 a0, int256 a1) = IV3Pool(pool).swap(
                address(this),
                zeroForOne,
                int256(amountIn),
                zeroForOne ? MIN_SQRT : MAX_SQRT,
                abi.encode(uint8(0))
            );
            int256 out = zeroForOne ? a1 : a0; // negative = leaving the pool, toward us
            require(out < 0, "no output");
            return uint256(-out);
        }

        address t0 = IV2Pair(pool).token0();
        (uint112 r0, uint112 r1,) = IV2Pair(pool).getReserves();
        (uint256 rIn, uint256 rOut) =
            t0 == weth ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        require(rIn > 0 && rOut > 0, "no reserves");

        IWETH(weth).transfer(pool, amountIn);
        poolSent = _amountOut(amountIn, rIn, rOut);
        require(poolSent > 0, "zero out");

        (uint256 a0, uint256 a1) = t0 == weth ? (uint256(0), poolSent) : (poolSent, uint256(0));
        IV2Pair(pool).swap(a0, a1, address(this), "");
    }

    function doSell(uint256 amt) external returns (uint256 weSent, uint256 pairGot) {
        require(msg.sender == address(this));
        weSent = amt;

        if (isV3) {
            // V3 pools verify their own balance after the callback, so a fee-on-transfer
            // token simply cannot settle here — it reverts, and we correctly call it a
            // failed sell. pairGot == weSent whenever the swap succeeds at all.
            bool zeroForOne = IV3Pool(pool).token0() == token;
            IV3Pool(pool).swap(
                address(this),
                zeroForOne,
                int256(amt),
                zeroForOne ? MIN_SQRT : MAX_SQRT,
                abi.encode(uint8(1))
            );
            return (amt, amt);
        }

        address t0 = IV2Pair(pool).token0();
        (uint112 r0, uint112 r1,) = IV2Pair(pool).getReserves();
        (uint256 rTok, uint256 rW) =
            t0 == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));

        uint256 before = IERC20(token).balanceOf(pool);
        _safeTransfer(token, pool, amt);
        pairGot = IERC20(token).balanceOf(pool) - before; // fee-on-transfer safe
        require(pairGot > 0, "nothing reached pair");

        uint256 out = _amountOut(pairGot, rTok, rW);
        require(out > 0, "zero weth out");

        (uint256 a0, uint256 a1) = t0 == token ? (uint256(0), out) : (out, uint256(0));
        IV2Pair(pool).swap(a0, a1, address(this), "");
    }

    /// V3 settlement. If the token blocks OUR transfer here, the whole sell reverts — correct.
    function uniswapV3SwapCallback(int256 a0d, int256 a1d, bytes calldata) external {
        require(msg.sender == pool, "bad callback");
        if (a0d > 0) _safeTransfer(IV3Pool(pool).token0(), pool, uint256(a0d));
        if (a1d > 0) _safeTransfer(IV3Pool(pool).token1(), pool, uint256(a1d));
    }

    function _safeTransfer(address t, address to, uint256 v) private {
        (bool ok, bytes memory ret) =
            t.call(abi.encodeWithSelector(IERC20.transfer.selector, to, v));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer blocked");
    }

    function _amountOut(uint256 amountIn, uint256 rIn, uint256 rOut)
        private pure returns (uint256)
    {
        uint256 inWithFee = amountIn * 997;
        return (inWithFee * rOut) / (rIn * 1000 + inWithFee);
    }

    receive() external payable {}
}
