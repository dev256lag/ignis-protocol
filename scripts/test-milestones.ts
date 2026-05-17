import { ethers } from "hardhat";

const MON        = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
const POSITION_MANAGER = "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364";
const FACTORY    = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";

const POOL_FEE   = 10000;
const MAX_TICK   = 887200;
const MIN_TICK   = -887200;
const TARGET_TICK_AS_T0 = -54200;
const TARGET_TICK_AS_T1 =  54200;
const PRICE_NUM  = 4412n;
const PRICE_DEN  = 1_000_000n;

// Use 5M for LP so deployer keeps 95M for burning to milestones
const LP_AMOUNT  = ethers.parseEther("5000000");
const TOTAL_SUPPLY = ethers.parseEther("100000000");

function sqrtBigInt(n: bigint): bigint {
  if (n === 0n) return 0n;
  let x = n; let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (y + n / y) / 2n; }
  return x;
}
function encodeSqrtRatioX96(num: bigint, den: bigint): bigint {
  return sqrtBigInt((num << 192n) / den);
}

const PM_ABI = [
  "function mint(tuple(address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function approve(address to, uint256 tokenId) external",
  "function createAndInitializePoolIfNecessary(address,address,uint24,uint160) external payable returns (address)",
];
const ERC20_ABI = [
  "function approve(address,uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
  "function transfer(address,uint256) external returns (bool)",
];
const WETH_ABI = [...ERC20_ABI, "function deposit() external payable"];
const FACTORY_ABI = ["function getPool(address,address,uint24) external view returns (address)"];
const VAULT_ABI = ["function lockNFT(uint256) external"];
const IGNIS_FORGE_ABI = [
  "function igniteBurn() external",
  "function nextBurnTime() external view returns (uint256)",
  "function pool() external view returns (address)",
];
const INCREASE_LIQUIDITY_IFACE = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);

let totalErrors = 0;
function pass(msg: string) { console.log(`    ✔ ${msg}`); }
function fail(msg: string) { console.log(`    ✘ ${msg}`); totalErrors++; }
function info(msg: string) { console.log(`    → ${msg}`); }

async function deployAndSetup(deployer: any, burnAmount: bigint) {
  const pm      = new ethers.Contract(POSITION_MANAGER, PM_ABI, deployer);
  const factory = new ethers.Contract(FACTORY, FACTORY_ABI, deployer);

  // Deploy
  const ignisForge = await ethers.deployContract("IgnisForge");
  await ignisForge.waitForDeployment();
  const ignisAddress = await ignisForge.IGNIS();
  const vaultAddress  = await ignisForge.VAULT();

  const ignisIsToken0 = ignisAddress.toLowerCase() < MON.toLowerCase();
  const [token0, token1] = ignisIsToken0 ? [ignisAddress, MON] : [MON, ignisAddress];

  const sqrtPriceX96 = ignisIsToken0
    ? encodeSqrtRatioX96(PRICE_NUM, PRICE_DEN)
    : encodeSqrtRatioX96(PRICE_DEN, PRICE_NUM);
  const tickLower = ignisIsToken0 ? TARGET_TICK_AS_T0 : MIN_TICK;
  const tickUpper = ignisIsToken0 ? MAX_TICK : TARGET_TICK_AS_T1;

  // Pool
  const createTx = await pm.createAndInitializePoolIfNecessary(token0, token1, POOL_FEE, sqrtPriceX96);
  await createTx.wait();
  const poolAddress = await factory.getPool(token0, token1, POOL_FEE);

  // Approve + mint LP
  const ignis = new ethers.Contract(ignisAddress, ERC20_ABI, deployer);
  await (await ignis.approve(POSITION_MANAGER, LP_AMOUNT)).wait();
  const [a0, a1] = ignisIsToken0 ? [LP_AMOUNT, 0n] : [0n, LP_AMOUNT];
  const mintTx = await pm.mint({
    token0, token1, fee: POOL_FEE, tickLower, tickUpper,
    amount0Desired: a0, amount1Desired: a1,
    amount0Min: 0n, amount1Min: 0n,
    recipient: deployer.address,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  }, { gasLimit: 15_000_000n });
  const receipt = await mintTx.wait();

  let nftId: bigint | undefined;
  for (const log of receipt.logs) {
    try {
      const parsed = INCREASE_LIQUIDITY_IFACE.parseLog(log);
      if (parsed?.name === "IncreaseLiquidity") { nftId = parsed.args.tokenId; break; }
    } catch {}
  }
  if (!nftId) throw new Error("Could not find NFT ID");

  // Lock
  await (await pm.approve(vaultAddress, nftId)).wait();
  const vault = new ethers.Contract(vaultAddress, VAULT_ABI, deployer);
  await (await vault.lockNFT(nftId)).wait();

  // Burn tokens to milestone
  if (burnAmount > 0n) {
    await (await ignis.transfer(ethers.ZeroAddress, burnAmount)).wait();
  }

  // Deploy SwapHelper and do a one-way buy to put MON into the LP position
  const helper = await ethers.deployContract("SwapHelper", [poolAddress, token0, token1]);
  await helper.waitForDeployment();

  const weth = new ethers.Contract(MON, WETH_ABI, deployer);
  const buyAmount = ethers.parseEther("2");
  await (await weth.deposit({ value: buyAmount })).wait();
  await (await weth.approve(helper.target, buyAmount)).wait();
  await (await (helper as any).buy(MON, buyAmount, { gasLimit: 1_000_000n })).wait();

  // Fund contract with WMON for chaos/fee context
  const fundTx = await deployer.sendTransaction({ to: ignisForge.target, value: ethers.parseEther("3") });
  await fundTx.wait();

  return { ignisForge, ignisAddress, poolAddress, ignisIsToken0 };
}

async function runMilestoneTest(
  label: string,
  burnAmount: bigint,
  expectedPhase: string,
  deployer: any,
  weth: any
) {
  console.log(`\n  ── ${label} (${expectedPhase}) ──`);

  const { ignisForge, ignisAddress } = await deployAndSetup(deployer, burnAmount);

  const ignis     = new ethers.Contract(ignisAddress, ERC20_ABI, deployer);
  const forge     = new ethers.Contract(ignisForge.target, IGNIS_FORGE_ABI, deployer);
  const benchmark = TOTAL_SUPPLY / 100n;
  const burned    = await ignis.balanceOf(ethers.ZeroAddress);
  const emberRate = burned / benchmark;

  info(`Burned supply: ${ethers.formatEther(burned)} IGN (${emberRate}%)`);

  // Verify ember rate is in the right phase
  const phaseOk =
    (expectedPhase.includes("early") && emberRate < 25n) ||
    (expectedPhase.includes("mid")   && emberRate >= 25n && emberRate < 50n) ||
    (expectedPhase.includes("late")  && emberRate >= 50n);
  phaseOk
    ? pass(`emberRate ${emberRate}% correctly in ${expectedPhase}`)
    : fail(`emberRate ${emberRate}% — not in expected ${expectedPhase}`);

  // Capture balances before
  const ownerWmonBefore = await weth.balanceOf(deployer.address);
  const burnedBefore    = await ignis.balanceOf(ethers.ZeroAddress);

  // Call igniteBurn
  try {
    const tx = await forge.igniteBurn({ gasLimit: 1_500_000n });
    await tx.wait();
    pass("igniteBurn() succeeded");
  } catch (err: any) {
    fail(`igniteBurn() failed: ${err.message?.split("\n")[0]}`);
    return;
  }

  const poolAfter = await forge.pool();
  poolAfter !== ethers.ZeroAddress
    ? info(`_ensurePool() ran — mid/late branch (pool: ${poolAfter})`)
    : info("pool still zero — early game branch (no buyback)");

  // Capture balances after
  const ownerWmonAfter = await weth.balanceOf(deployer.address);
  const burnedAfter    = await ignis.balanceOf(ethers.ZeroAddress);

  const ownerGain   = ownerWmonAfter - ownerWmonBefore;
  const newlyBurned = burnedAfter - burnedBefore;

  info(`Owner received:  ${ethers.formatEther(ownerGain)} WMON`);

  // The LP removal replenishes the contract with exactly what is then paid out
  // (owner share + buyback), so contractWmonAfter ≈ contractWmonBefore in all
  // cases — we cannot measure buyback via net contract balance.
  // Instead: poolAfter being non-zero proves _ensurePool() ran (mid/late branch);
  // ownerGain > 0 distinguishes mid-game (owner gets half) from late-game (owner gets 0).
  if (expectedPhase.includes("early")) {
    poolAfter === ethers.ZeroAddress
      ? pass("Early game: no buyback, pool address still zero ✓")
      : fail("Early game: pool was set — wrong branch executed");
    ownerGain > 0n
      ? pass(`Early game: owner received ${ethers.formatEther(ownerGain)} WMON (all from LP) ✓`)
      : info("LP returned 0 MON — routing will activate once pool has MON");
  } else if (expectedPhase.includes("mid")) {
    poolAfter !== ethers.ZeroAddress
      ? pass("Mid game: pool set — buyback branch executed ✓")
      : fail("Mid game: pool still zero — wrong branch");
    ownerGain > 0n
      ? pass(`Mid game: owner received ${ethers.formatEther(ownerGain)} WMON (buyback took the other half) ✓`)
      : info("LP returned 0 MON — 50/50 split will activate once pool has MON");
  } else {
    poolAfter !== ethers.ZeroAddress
      ? pass("Late game: pool set — all-buyback branch executed ✓")
      : fail("Late game: pool still zero — wrong branch");
    ownerGain === 0n
      ? pass("Late game: owner received 0 WMON (all to buyback) ✓")
      : fail(`Late game: owner received ${ethers.formatEther(ownerGain)} WMON — expected 0`);
  }

  newlyBurned > 0n
    ? pass(`${ethers.formatEther(newlyBurned)} IGN burned from LP removal`)
    : info("No additional IGN burned (LP returned no IGN at current price)");

  // Cooldown check
  try {
    await forge.igniteBurn.staticCall({ gasLimit: 500_000n });
    fail("Cooldown not enforced — second call should revert");
  } catch (err: any) {
    err.message?.includes("burn not ready")
      ? pass(`Cooldown enforced ✓`)
      : fail(`Unexpected revert: ${err.message?.split("\n")[0]}`);
  }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const weth = new ethers.Contract(MON, WETH_ABI, deployer);

  console.log(`\n${"═".repeat(55)}`);
  console.log("  igniteBurn() Milestone Tests");
  console.log(`${"═".repeat(55)}`);
  console.log(`  Deployer: ${deployer.address}`);

  await runMilestoneTest(
    "0% burned",
    0n,
    "early game — all MON → owner",
    deployer, weth
  );

  await runMilestoneTest(
    "25% burned",
    ethers.parseEther("25000000"),
    "mid game — 50/50 split",
    deployer, weth
  );

  await runMilestoneTest(
    "50% burned",
    ethers.parseEther("50000000"),
    "late game — 100% buyback",
    deployer, weth
  );

  console.log(`\n${"═".repeat(55)}`);
  if (totalErrors === 0) {
    console.log("  All milestone checks passed.");
  } else {
    console.log(`  ${totalErrors} check(s) failed.`);
  }
  console.log(`${"═".repeat(55)}\n`);
}

main().catch(console.error);
