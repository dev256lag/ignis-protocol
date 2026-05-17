import { ethers } from "hardhat";

const MON = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
const POSITION_MANAGER = "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364";
const FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";

const POOL_FEE = 10000; // 1%
const MAX_TICK = 887200; // floor(887272 / 200) * 200
const MIN_TICK = -887200;

const LIQUIDITY_AMOUNT = ethers.parseEther("95000000"); // 95M IGN to LP

// Launch price: $15k mcap, 100M supply, MON = $0.034
// IGN price in MON = (15000 / 100_000_000) / 0.034 = 0.004412
// Expressed as fraction: 4412 / 1_000_000
const PRICE_NUM = 4412n;
const PRICE_DEN = 1_000_000n;

// tick = ln(0.004412) / ln(1.0001) ≈ -54,237 → nearest 200 = -54,200
const TARGET_TICK_AS_T0 = -54200; // when IGN is token0 (price = MON/IGN)
const TARGET_TICK_AS_T1 = 54200;  // when IGN is token1 (price = IGN/MON)

function sqrtBigInt(n: bigint): bigint {
  if (n === 0n) return 0n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (y + n / y) / 2n; }
  return x;
}

function encodeSqrtRatioX96(num: bigint, den: bigint): bigint {
  return sqrtBigInt((num << 192n) / den);
}

const PM_ABI = [
  "function mint(tuple(address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function approve(address to, uint256 tokenId) external",
];

const ERC20_ABI = ["function approve(address,uint256) external returns (bool)"];
const VAULT_ABI = ["function lockNFT(uint256) external"];

const INCREASE_LIQUIDITY_IFACE = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`deployer: ${deployer.address}`);

  // Deploy IgnisForge (creates IGN token + IgnisVault internally)
  console.log("\nDeploying IgnisForge...");
  const ignisForge = await ethers.deployContract("IgnisForge");
  await ignisForge.waitForDeployment();
  const ignisAddress = await ignisForge.IGNIS();
  const vaultAddress = await ignisForge.VAULT();
  console.log(`IgnisForge: ${ignisForge.target}`);
  console.log(`IGN:        ${ignisAddress}`);
  console.log(`IgnisVault: ${vaultAddress}`);


  // Determine token ordering (token0 < token1 by address)
  const ignisIsToken0 = ignisAddress.toLowerCase() < MON.toLowerCase();
  const [token0, token1] = ignisIsToken0 ? [ignisAddress, MON] : [MON, ignisAddress];
  console.log(`\nIGN is token${ignisIsToken0 ? 0 : 1}`);

  // sqrtPriceX96 at launch price
  // token0 < token1, so price = token1/token0
  const sqrtPriceX96 = ignisIsToken0
    ? encodeSqrtRatioX96(PRICE_NUM, PRICE_DEN) // price = MON/IGN = 0.004412
    : encodeSqrtRatioX96(PRICE_DEN, PRICE_NUM); // price = IGN/MON = 226.7

  // Single-sided IGN range: position starts at launch tick going outward
  // Current price sits exactly at the boundary → zero MON required
  const tickLower = ignisIsToken0 ? TARGET_TICK_AS_T0 : MIN_TICK;
  const tickUpper = ignisIsToken0 ? MAX_TICK : TARGET_TICK_AS_T1;

  const pm = new ethers.Contract(POSITION_MANAGER, PM_ABI, deployer);

  // Create and initialize pool via PM — this guarantees the pool lives at the
  // exact address the PM computes internally (no CREATE2 salt mismatch).
  const pmInit = new ethers.Contract(POSITION_MANAGER, [
    "function createAndInitializePoolIfNecessary(address,address,uint24,uint160) external payable returns (address)",
  ], deployer);

  console.log("\nCreating and initializing pool...");
  const createTx = await pmInit.createAndInitializePoolIfNecessary(token0, token1, POOL_FEE, sqrtPriceX96);
  await createTx.wait();
  // Read back the pool address the PM recorded
  const factory = new ethers.Contract(FACTORY, [
    "function getPool(address,address,uint24) external view returns (address)",
  ], deployer);
  const poolAddress = await factory.getPool(token0, token1, POOL_FEE);
  console.log(`Pool: ${poolAddress}`);

  // Approve 95M IGN to position manager
  console.log("Approving IGN...");
  const ignis = new ethers.Contract(ignisAddress, ERC20_ABI, deployer);
  await (await ignis.approve(POSITION_MANAGER, LIQUIDITY_AMOUNT)).wait();

  // Mint LP position — single-sided IGN, no MON
  console.log("Adding liquidity...");
  const [amount0Desired, amount1Desired] = ignisIsToken0
    ? [LIQUIDITY_AMOUNT, 0n]
    : [0n, LIQUIDITY_AMOUNT];

  const mintParams = {
    token0, token1,
    fee: POOL_FEE,
    tickLower, tickUpper,
    amount0Desired, amount1Desired,
    amount0Min: 0n, amount1Min: 0n,
    recipient: deployer.address,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  };
  // Simulate first to surface the revert reason cheaply
  try {
    const sim = await pm.mint.staticCall(mintParams, { gasLimit: 15_000_000n });
    console.log(`Simulation OK: tokenId=${sim[0]}, liquidity=${sim[1]}, amount0=${sim[2]}, amount1=${sim[3]}`);
  } catch (simErr: any) {
    console.log(`Simulation failed: ${simErr.message}`);
    if (simErr.data) console.log(`Revert data: ${simErr.data}`);
    process.exit(1);
  }

  const mintTx = await pm.mint(mintParams, { gasLimit: 15_000_000n });
  const receipt = await mintTx.wait();

  // Extract NFT token ID from IncreaseLiquidity event
  let nftId: bigint | undefined;
  for (const log of receipt.logs) {
    try {
      const parsed = INCREASE_LIQUIDITY_IFACE.parseLog(log);
      if (parsed?.name === "IncreaseLiquidity") {
        nftId = parsed.args.tokenId;
        break;
      }
    } catch {}
  }
  if (!nftId) throw new Error("Could not find LP NFT token ID in mint receipt");
  console.log(`LP NFT ID: ${nftId}`);

  // Approve IgnisVault to pull the NFT
  console.log("Approving NFT transfer to IgnisVault...");
  await (await pm.approve(vaultAddress, nftId)).wait();

  // Lock NFT permanently
  console.log("Locking NFT...");
  const vault = new ethers.Contract(vaultAddress, VAULT_ABI, deployer);
  await (await vault.lockNFT(nftId)).wait();

  console.log("\n=== Deployment Complete ===");
  console.log(`IgnisForge: ${ignisForge.target}`);
  console.log(`IGN token:  ${ignisAddress}`);
  console.log(`IgnisVault: ${vaultAddress}`);
  console.log(`LP NFT ID:  ${nftId}`);
}

main().catch(console.error);
