import { loadFixture, time, reset } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { ethers } from "hardhat";
import { expect } from "chai";
import { ZeroAddress } from "ethers";

// ── Monad mainnet constants ───────────────────────────────────────────────────
const MON_ADDR = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
const PM_ADDR  = "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364";
const POOL_FEE = 10_000;

// Launch price: $15k mcap / 100M supply / MON ~$0.034 → IGN/MON = 4412 / 1_000_000
// tick = ln(0.004412) / ln(1.0001) ≈ -54,237 → -54,200 (nearest tick-spacing multiple)
const PRICE_NUM  = 4412n;
const PRICE_DEN  = 1_000_000n;
const MAX_TICK   =  887200;
const MIN_TICK   = -887200;
const TICK_FOR_T0 = -54200; // tickLower when IGN is token0
const TICK_FOR_T1 =  54200; // tickUpper when IGN is token1

const LP_AMOUNT    = ethers.parseEther("95000000");
const TOTAL_SUPPLY = ethers.parseEther("100000000");
const BENCHMARK    = TOTAL_SUPPLY / 100n; // 1% of supply = 1M tokens

// PancakeSwap V3 Swap event topic (same as Uniswap V3)
const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

// ── Math helpers ─────────────────────────────────────────────────────────────
function sqrtBigInt(n: bigint): bigint {
  if (n === 0n) return 0n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (y + n / y) / 2n; }
  return x;
}
function encodeSqrtRatioX96(num: bigint, den: bigint): bigint {
  return sqrtBigInt((num << 192n) / den);
}

const IL_IFACE = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);

async function parseMintNftId(txHash: string): Promise<bigint> {
  const receipt = await ethers.provider.getTransactionReceipt(txHash);
  for (const log of receipt!.logs) {
    try {
      const p = IL_IFACE.parseLog(log);
      if (p?.name === "IncreaseLiquidity") return p.args.tokenId as bigint;
    } catch {}
  }
  throw new Error("IncreaseLiquidity log not found");
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** Bare IgnisForge deploy — no pool, no NFT, no funds. */
async function deployOnly() {
  const [deployer, user] = await ethers.getSigners();
  const ignisForge = await ethers.deployContract("IgnisForge");
  const token = await ethers.getContractAt("Ignis", await ignisForge.IGNIS());
  const vault = await ethers.getContractAt("IgnisVault", await ignisForge.VAULT());
  const wmon  = await ethers.getContractAt("IWETH", MON_ADDR);
  return { deployer, user, ignisForge, token, vault, wmon };
}

/**
 * Full setup: deploy + create pool + mint LP + lock NFT.
 * The forge is pre-funded with 5 MON via receive() so forgeStability can run.
 */
async function deployFull() {
  const [deployer, user] = await ethers.getSigners();
  const ignisForge = await ethers.deployContract("IgnisForge");
  const token = await ethers.getContractAt("Ignis", await ignisForge.IGNIS());
  const vault = await ethers.getContractAt("IgnisVault", await ignisForge.VAULT());
  const wmon  = await ethers.getContractAt("IWETH", MON_ADDR);
  const pm    = await ethers.getContractAt("INonfungiblePositionManager", PM_ADDR);

  const ignAddr = await token.getAddress();
  const ignIsT0 = ignAddr.toLowerCase() < MON_ADDR.toLowerCase();
  const [tok0, tok1] = ignIsT0 ? [ignAddr, MON_ADDR] : [MON_ADDR, ignAddr];

  const sqrtP    = ignIsT0 ? encodeSqrtRatioX96(PRICE_NUM, PRICE_DEN)
                            : encodeSqrtRatioX96(PRICE_DEN, PRICE_NUM);
  const tickLo   = ignIsT0 ? TICK_FOR_T0  : MIN_TICK;
  const tickHi   = ignIsT0 ? MAX_TICK     : TICK_FOR_T1;
  const [a0, a1] = ignIsT0 ? [LP_AMOUNT, 0n] : [0n, LP_AMOUNT];

  // Create pool at launch price
  await (await pm.createAndInitializePoolIfNecessary(tok0, tok1, POOL_FEE, sqrtP)).wait();

  // Mint single-sided LP position
  await token.approve(PM_ADDR, LP_AMOUNT);
  const mintTx = await pm.mint({
    token0: tok0, token1: tok1, fee: POOL_FEE,
    tickLower: tickLo, tickUpper: tickHi,
    amount0Desired: a0, amount1Desired: a1,
    amount0Min: 0n, amount1Min: 0n,
    recipient: deployer.address,
    deadline: BigInt(await time.latest()) + 600n,
  }, { gasLimit: 15_000_000n });
  const nftId = await parseMintNftId(mintTx.hash);

  // Lock NFT in vault
  await (await pm.approve(await vault.getAddress(), nftId)).wait();
  await (await vault.lockNFT(nftId)).wait();

  // Fund forge so forgeStability passes the ≥1 WMON check
  await (await deployer.sendTransaction({ to: await ignisForge.getAddress(), value: ethers.parseEther("5") })).wait();

  // SwapHelper lets tests execute swaps to generate pool fees
  const poolAddr = await (await ethers.getContractAt("IUniswapV3Factory", await ignisForge.FACTORY()))
    .getPool(tok0, tok1, POOL_FEE);
  const swapHelper = await ethers.deployContract("SwapHelper", [poolAddr, tok0, tok1]);

  return { deployer, user, ignisForge, token, vault, wmon, pm, nftId, poolAddr, swapHelper, ignIsT0, tok0, tok1 };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("IgnisForge", function () {
  this.timeout(120_000);

  before(async () => {
    await reset(process.env.MONAD_RPC_URL || "https://rpc.monad.xyz");
  });

  // ── Deployment ─────────────────────────────────────────────────────────────

  describe("deployment", () => {
    it("mints total supply to deployer and renounces token ownership", async () => {
      const { deployer, token } = await loadFixture(deployOnly);
      expect(await token.totalSupply()).eq(TOTAL_SUPPLY);
      expect(await token.balanceOf(deployer.address)).eq(TOTAL_SUPPLY);
      expect(await token.owner()).eq(ZeroAddress);
    });

    it("sets up ownership chain correctly", async () => {
      const { deployer, ignisForge, vault } = await loadFixture(deployOnly);
      expect(await vault.owner()).eq(await ignisForge.getAddress());
      expect(await ignisForge.owner()).eq(deployer.address);
    });

    it("initializes nextBurnTime and nextChaosTime to zero", async () => {
      const { ignisForge } = await loadFixture(deployOnly);
      expect(await ignisForge.nextBurnTime()).eq(0n);
      expect(await ignisForge.nextChaosTime()).eq(0n);
    });
  });

  // ── Access control ─────────────────────────────────────────────────────────

  describe("access control", () => {
    it("vault.claimBurn() reverts for non-owner callers", async () => {
      const { user, deployer, vault } = await loadFixture(deployOnly);
      // user is not vault owner
      await expect(vault.connect(user).claimBurn()).revertedWith("UNAUTHORIZED");
      // deployer is not vault owner (vault.owner == ignisForge)
      await expect(vault.connect(deployer).claimBurn()).revertedWith("UNAUTHORIZED");
    });

    it("vault.lockNFT() reverts for non-deployer caller", async () => {
      const { user, vault } = await loadFixture(deployOnly);
      await expect(vault.connect(user).lockNFT(1n)).revertedWith("!deployer");
    });

    it("pancakeV3SwapCallback() reverts for non-pool caller", async () => {
      const { user, ignisForge } = await loadFixture(deployOnly);
      await expect(
        ignisForge.connect(user).pancakeV3SwapCallback(0n, 0n, "0x")
      ).revertedWith("unauthorized");
    });
  });

  // ── receive() ──────────────────────────────────────────────────────────────

  describe("receive()", () => {
    it("wraps incoming ETH as WMON and credits the forge", async () => {
      const { deployer, ignisForge, wmon } = await loadFixture(deployOnly);
      const before = await wmon.balanceOf(await ignisForge.getAddress());
      await deployer.sendTransaction({ to: await ignisForge.getAddress(), value: ethers.parseEther("2") });
      expect(await wmon.balanceOf(await ignisForge.getAddress())).eq(before + ethers.parseEther("2"));
    });
  });

  // ── forgeStability() ───────────────────────────────────────────────────────

  describe("forgeStability()", () => {
    it("returns without reverting when no NFT is locked (nftId == 0)", async () => {
      const { ignisForge } = await loadFixture(deployOnly);
      // Should not revert — returns early before nextChaosTime is updated
      await ignisForge.forgeStability();
      // nextChaosTime stays 0 because the early-return fires before that line
      expect(await ignisForge.nextChaosTime()).eq(0n);
    });

    it("reverts with 'insufficient MON' when NFT is locked but forge has no WMON", async () => {
      // deployFull sends 5 ETH — remove that by creating our own setup with no funding
      const [deployer] = await ethers.getSigners();
      const ignisForge = await ethers.deployContract("IgnisForge");
      const token      = await ethers.getContractAt("Ignis", await ignisForge.IGNIS());
      const vault      = await ethers.getContractAt("IgnisVault", await ignisForge.VAULT());
      const pm         = await ethers.getContractAt("INonfungiblePositionManager", PM_ADDR);

      const ignAddr = await token.getAddress();
      const ignIsT0 = ignAddr.toLowerCase() < MON_ADDR.toLowerCase();
      const [tok0, tok1] = ignIsT0 ? [ignAddr, MON_ADDR] : [MON_ADDR, ignAddr];
      const sqrtP  = ignIsT0 ? encodeSqrtRatioX96(PRICE_NUM, PRICE_DEN)
                              : encodeSqrtRatioX96(PRICE_DEN, PRICE_NUM);
      const tickLo = ignIsT0 ? TICK_FOR_T0 : MIN_TICK;
      const tickHi = ignIsT0 ? MAX_TICK    : TICK_FOR_T1;
      const [a0, a1] = ignIsT0 ? [LP_AMOUNT, 0n] : [0n, LP_AMOUNT];

      await (await pm.createAndInitializePoolIfNecessary(tok0, tok1, POOL_FEE, sqrtP)).wait();
      await token.approve(PM_ADDR, LP_AMOUNT);
      const mintTx = await pm.mint({
        token0: tok0, token1: tok1, fee: POOL_FEE,
        tickLower: tickLo, tickUpper: tickHi,
        amount0Desired: a0, amount1Desired: a1,
        amount0Min: 0n, amount1Min: 0n,
        recipient: deployer.address,
        deadline: BigInt(await time.latest()) + 600n,
      }, { gasLimit: 15_000_000n });
      const nftId = await parseMintNftId(mintTx.hash);
      await (await pm.approve(await vault.getAddress(), nftId)).wait();
      await (await vault.lockNFT(nftId)).wait();

      // Forge has 0 WMON — should revert
      await expect(ignisForge.forgeStability({ gasLimit: 500_000n })).revertedWith("insufficient MON");
    });

    it("executes 3 buy-sell rounds (6 pool swaps) and sets pool address", async () => {
      const { ignisForge, poolAddr } = await loadFixture(deployFull);

      const tx = await ignisForge.forgeStability({ gasLimit: 2_000_000n });
      const receipt = await tx.wait();

      const swapLogs = receipt!.logs.filter(
        (log) =>
          log.address.toLowerCase() === poolAddr.toLowerCase() &&
          log.topics[0] === SWAP_TOPIC
      );
      expect(swapLogs.length).eq(6);
      expect(await ignisForge.pool()).not.eq(ZeroAddress);
    });

    it("sets nextChaosTime to ~1 hour in the future", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      const before = BigInt(await time.latest());
      await ignisForge.forgeStability({ gasLimit: 2_000_000n });
      const nextChaos = await ignisForge.nextChaosTime();
      expect(nextChaos).gte(before + 3595n).lte(before + 3605n);
    });

    it("enforces 1-hour cooldown on subsequent calls", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      await ignisForge.forgeStability({ gasLimit: 2_000_000n });
      await expect(ignisForge.forgeStability({ gasLimit: 500_000n })).revertedWith("chaos not ready");

      await time.increase(3601);
      await ignisForge.forgeStability({ gasLimit: 2_000_000n }); // should succeed
    });
  });

  // ── igniteBurn() ───────────────────────────────────────────────────────────

  describe("igniteBurn()", () => {
    it("reverts with 'burns complete' when ≥90% of supply is burned", async () => {
      const { deployer, ignisForge, token } = await loadFixture(deployOnly);
      // Deployer holds 100M; burn 90M to address(0) to hit the 90% threshold
      await token.transfer(ZeroAddress, ethers.parseEther("90000000"));
      await expect(ignisForge.igniteBurn({ gasLimit: 500_000n })).revertedWith("burns complete");
    });

    it("succeeds on first call and sets nextBurnTime", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      await expect(ignisForge.igniteBurn({ gasLimit: 1_500_000n })).not.reverted;
      expect(await ignisForge.nextBurnTime()).gt(0n);
    });

    it("base cooldown is 4 hours at 0% burned", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      const before = BigInt(await time.latest());
      await ignisForge.igniteBurn({ gasLimit: 1_500_000n });
      const nextBurn = await ignisForge.nextBurnTime();
      // Allow ±5 seconds for block timestamp variance
      expect(nextBurn).gte(before + BigInt(4 * 3600) - 5n)
                      .lte(before + BigInt(4 * 3600) + 5n);
    });

    it("cooldown grows by 2 hours per 5% milestone (5% burned → 6h)", async () => {
      const { deployer, ignisForge, token } = await loadFixture(deployFull);
      // Deployer still has 5M IGN after 95M LP deposit; burn 5M to hit the 5% milestone
      await token.transfer(ZeroAddress, ethers.parseEther("5000000"));

      const before = BigInt(await time.latest());
      await ignisForge.igniteBurn({ gasLimit: 1_500_000n });
      const nextBurn = await ignisForge.nextBurnTime();
      expect(nextBurn).gte(before + BigInt(6 * 3600) - 5n)
                      .lte(before + BigInt(6 * 3600) + 5n);
    });

    it("enforces cooldown — immediate re-call reverts", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      await ignisForge.igniteBurn({ gasLimit: 1_500_000n });
      await expect(ignisForge.igniteBurn.staticCall({ gasLimit: 500_000n })).revertedWith("burn not ready");
    });

    it("early game: pool stays address(0) (no buyback branch)", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      // 0% burned → early game → owner receives WMON, _ensurePool() not called
      await ignisForge.igniteBurn({ gasLimit: 1_500_000n });
      expect(await ignisForge.pool()).eq(ZeroAddress);
    });

    it("allows another burn after cooldown expires", async () => {
      const { ignisForge } = await loadFixture(deployFull);
      await ignisForge.igniteBurn({ gasLimit: 1_500_000n });
      const nextBurn = await ignisForge.nextBurnTime();
      await time.setNextBlockTimestamp(nextBurn);
      await expect(ignisForge.igniteBurn({ gasLimit: 1_500_000n })).not.reverted;
    });
  });
});
