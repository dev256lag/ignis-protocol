import { ethers } from "hardhat";

const MON = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
const POSITION_MANAGER = "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364";
const FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";

const POOL_FEE = 10000;
const MAX_TICK = 887200;
const MIN_TICK = -887200;
const LIQUIDITY_AMOUNT = ethers.parseEther("95000000");
const PRICE_NUM = 4412n;
const PRICE_DEN = 1_000_000n;
const TARGET_TICK_AS_T0 = -54200;
const TARGET_TICK_AS_T1 = 54200;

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
];
const WETH_ABI = [
  ...ERC20_ABI,
  "function deposit() external payable",
];
const FACTORY_ABI = ["function getPool(address,address,uint24) external view returns (address)"];
const VAULT_ABI = ["function lockNFT(uint256) external", "function nftId() external view returns (uint256)"];
const IGNIS_FORGE_ABI = [
  "function igniteBurn() external",
  "function forgeStability() external",
  "function nextBurnTime() external view returns (uint256)",
  "function nextChaosTime() external view returns (uint256)",
];
const INCREASE_LIQUIDITY_IFACE = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);

let errors = 0;
function pass(msg: string) { console.log(`  ✔ ${msg}`); }
function fail(msg: string) { console.log(`  ✘ ${msg}`); errors++; }
function info(msg: string) { console.log(`  → ${msg}`); }

async function tryCall(label: string, fn: () => Promise<any>): Promise<any> {
  try {
    const result = await fn();
    pass(label);
    return result;
  } catch (err: any) {
    fail(`${label}: ${err.message?.split("\n")[0] ?? err}`);
    return null;
  }
}

async function expectRevert(label: string, fn: () => Promise<any>, expectedMsg: string) {
  try {
    await fn();
    fail(`${label}: expected revert but call succeeded`);
  } catch (err: any) {
    const msg = err.message ?? "";
    if (msg.includes(expectedMsg)) {
      pass(`${label} (reverted: "${expectedMsg}")`);
    } else {
      fail(`${label}: wrong revert — ${msg.split("\n")[0]}`);
    }
  }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const provider = ethers.provider;

  // ── Pre-flight ──────────────────────────────────────────────────────────
  console.log("\n=== Pre-flight ===");
  const balance = await provider.getBalance(deployer.address);
  if (balance >= ethers.parseEther("0.1")) pass(`Deployer balance: ${ethers.formatEther(balance)} ETH`);
  else { fail(`Balance too low: ${ethers.formatEther(balance)} ETH`); process.exit(1); }

  for (const [name, addr] of [["WMON", MON], ["PositionManager", POSITION_MANAGER], ["Factory", FACTORY]] as const) {
    const code = await provider.getCode(addr);
    code !== "0x" ? pass(`${name} at ${addr}`) : fail(`${name} has no code`);
  }

  // ── Deploy ───────────────────────────────────────────────────────────────
  console.log("\n=== Deploy ===");
  const ignisForge = await ethers.deployContract("IgnisForge");
  await ignisForge.waitForDeployment();
  const ignisAddress = await ignisForge.IGNIS();
  const vaultAddress = await ignisForge.VAULT();
  pass(`IgnisForge: ${ignisForge.target}`);
  pass(`IGN token:  ${ignisAddress}`);
  pass(`IgnisVault: ${vaultAddress}`);

  const ignisIsToken0 = ignisAddress.toLowerCase() < MON.toLowerCase();
  const [token0, token1] = ignisIsToken0 ? [ignisAddress, MON] : [MON, ignisAddress];
  info(`IGN is token${ignisIsToken0 ? 0 : 1}`);

  const sqrtPriceX96 = ignisIsToken0
    ? encodeSqrtRatioX96(PRICE_NUM, PRICE_DEN)
    : encodeSqrtRatioX96(PRICE_DEN, PRICE_NUM);
  const tickLower = ignisIsToken0 ? TARGET_TICK_AS_T0 : MIN_TICK;
  const tickUpper = ignisIsToken0 ? MAX_TICK : TARGET_TICK_AS_T1;

  // ── Pool ─────────────────────────────────────────────────────────────────
  console.log("\n=== Pool ===");
  const pmContract = new ethers.Contract(POSITION_MANAGER, PM_ABI, deployer);
  const factory    = new ethers.Contract(FACTORY, FACTORY_ABI, deployer);

  await tryCall("Create pool", async () => {
    const tx = await pmContract.createAndInitializePoolIfNecessary(token0, token1, POOL_FEE, sqrtPriceX96);
    await tx.wait();
  });
  const poolAddress = await factory.getPool(token0, token1, POOL_FEE);
  poolAddress !== ethers.ZeroAddress ? pass(`Pool: ${poolAddress}`) : fail("Pool not found after creation");

  // ── Liquidity ────────────────────────────────────────────────────────────
  console.log("\n=== Liquidity ===");
  const ignis = new ethers.Contract(ignisAddress, ERC20_ABI, deployer);
  await tryCall("Approve 95M IGN", async () => {
    await (await ignis.approve(POSITION_MANAGER, LIQUIDITY_AMOUNT)).wait();
  });

  const [amount0Desired, amount1Desired] = ignisIsToken0 ? [LIQUIDITY_AMOUNT, 0n] : [0n, LIQUIDITY_AMOUNT];
  const mintParams = {
    token0, token1, fee: POOL_FEE, tickLower, tickUpper,
    amount0Desired, amount1Desired,
    amount0Min: 0n, amount1Min: 0n,
    recipient: deployer.address,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  };

  // Simulate first
  try {
    const sim = await pmContract.mint.staticCall(mintParams, { gasLimit: 15_000_000n });
    pass(`Mint simulation OK — liquidity=${sim[1]}`);
  } catch (err: any) {
    fail(`Mint simulation failed: ${err.message}`);
    process.exit(1);
  }

  // Real mint
  let nftId: bigint | undefined;
  const mintTx = await pmContract.mint(mintParams, { gasLimit: 15_000_000n });
  const receipt = await mintTx.wait();
  for (const log of receipt.logs) {
    try {
      const parsed = INCREASE_LIQUIDITY_IFACE.parseLog(log);
      if (parsed?.name === "IncreaseLiquidity") { nftId = parsed.args.tokenId; break; }
    } catch {}
  }
  nftId ? pass(`LP NFT minted: ID ${nftId}`) : fail("Could not find NFT ID in mint receipt");
  if (!nftId) process.exit(1);

  // Lock
  await tryCall("Approve NFT to IgnisVault", async () => {
    await (await pmContract.approve(vaultAddress, nftId!)).wait();
  });
  const vault = new ethers.Contract(vaultAddress, VAULT_ABI, deployer);
  await tryCall("Lock NFT", async () => {
    await (await vault.lockNFT(nftId!)).wait();
  });
  const lockedId = await vault.nftId();
  lockedId === nftId ? pass(`NFT ${nftId} confirmed locked`) : fail("NFT ID mismatch after lock");

  const forge = new ethers.Contract(ignisForge.target, IGNIS_FORGE_ABI, deployer);

  // ── forgeStability with no MON (NFT is locked, but contract has 0 WMON) ──
  console.log("\n=== forgeStability() — insufficient MON ===");
  await expectRevert(
    "forgeStability() with 0 MON",
    () => forge.forgeStability.staticCall({ gasLimit: 500_000n }),
    "insufficient MON"
  );

  // ── Fund contract with MON ───────────────────────────────────────────────
  console.log("\n=== Fund Contract ===");
  const fundAmount = ethers.parseEther("5");
  await tryCall("Send 5 ETH → contract (wraps to WMON)", async () => {
    const tx = await deployer.sendTransaction({ to: ignisForge.target, value: fundAmount });
    await tx.wait();
  });
  const weth = new ethers.Contract(MON, WETH_ABI, deployer);
  const wmonBalance = await weth.balanceOf(ignisForge.target);
  info(`Contract WMON balance: ${ethers.formatEther(wmonBalance)}`);

  // ── Test igniteBurn ──────────────────────────────────────────────────────
  console.log("\n=== igniteBurn() ===");
  const ownerWmonBefore = await weth.balanceOf(deployer.address);

  await tryCall("igniteBurn() first call", async () => {
    const tx = await forge.igniteBurn({ gasLimit: 1_000_000n });
    await tx.wait();
  });

  const ownerWmonAfter = await weth.balanceOf(deployer.address);
  ownerWmonAfter > ownerWmonBefore
    ? pass(`Owner received ${ethers.formatEther(ownerWmonAfter - ownerWmonBefore)} WMON`)
    : info("Owner received 0 WMON (LP may have returned mostly IGN at this tick)");

  await expectRevert(
    "igniteBurn() immediate re-call",
    () => forge.igniteBurn.staticCall({ gasLimit: 500_000n }),
    "burn not ready"
  );

  const nextBurn = await forge.nextBurnTime();
  info(`Next burn available: ${new Date(Number(nextBurn) * 1000).toUTCString()}`);

  // ── Test forgeStability ──────────────────────────────────────────────────
  console.log("\n=== forgeStability() ===");
  await tryCall("forgeStability() first call", async () => {
    const tx = await forge.forgeStability({ gasLimit: 2_000_000n });
    await tx.wait();
  });

  await expectRevert(
    "forgeStability() immediate re-call",
    () => forge.forgeStability.staticCall({ gasLimit: 500_000n }),
    "chaos not ready"
  );

  const nextChaos = await forge.nextChaosTime();
  info(`Next stability available: ${new Date(Number(nextChaos) * 1000).toUTCString()}`);


  // ── Summary ──────────────────────────────────────────────────────────────
  console.log("\n=== Summary ===");
  if (errors === 0) {
    console.log("All checks passed. Safe to run deploy.ts");
  } else {
    console.log(`${errors} check(s) failed — review above before deploying`);
  }
  console.log(`  IgnisForge: ${ignisForge.target}`);
  console.log(`  IGN token:  ${ignisAddress}`);
  console.log(`  IgnisVault: ${vaultAddress}`);
  console.log(`  Pool:       ${poolAddress}`);
  console.log(`  LP NFT ID:  ${nftId}`);
  console.log("\nNOTE: These are simulation contracts — run deploy.ts for the real deployment.");
}

main().catch(console.error);
