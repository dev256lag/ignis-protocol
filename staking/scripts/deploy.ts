import { ethers } from "hardhat";

// ── Pool parameters ──────────────────────────────────────────────────────────

const IGN_TOKEN    = "0x11ed3B12D99D508F926c870Fb44F472001842c96";
const TAX_RECEIVER = "0x4c0a43Bfe7e168C9537fFB1B60D79d2CD86A5625";
const ADMIN        = "0x4c0a43Bfe7e168C9537fFB1B60D79d2CD86A5625"; // multisig

// 1,500,000 IGN ÷ 31,536,000 seconds = 47,564,687,975,646,879 wei/sec
const REWARD_PER_SECOND = 47_564_687_975_646_879n;

const START_TIMESTAMP = 1779278400n; // May 20 2026 12:00:00 UTC
const END_TIMESTAMP   = START_TIMESTAMP + 31_536_000n; // +365 days exactly

// ── Sanity check ─────────────────────────────────────────────────────────────

const ERC20_ABI = [
  "function balanceOf(address) external view returns (uint256)",
];

async function main() {
  const [deployer] = await ethers.getSigners();
  const provider   = ethers.provider;

  console.log(`\nDeployer:    ${deployer.address}`);
  console.log(`Network:     Monad mainnet (chainId 143)`);

  // ── Pre-flight checks ─────────────────────────────────────────────────────
  console.log("\n=== Pre-flight ===");

  const balance = await provider.getBalance(deployer.address);
  console.log(`MON balance: ${ethers.formatEther(balance)} MON`);
  if (balance < ethers.parseEther("0.05")) {
    console.error("  ✘ Balance too low — need at least 0.05 MON for gas");
    process.exit(1);
  }
  console.log("  ✔ Balance OK");

  const now = BigInt(Math.floor(Date.now() / 1000));
  if (now >= START_TIMESTAMP) {
    console.error("  ✘ startTimestamp is already in the past — update START_TIMESTAMP");
    process.exit(1);
  }
  const secsUntilStart = START_TIMESTAMP - now;
  const daysUntilStart = Number(secsUntilStart) / 86400;
  console.log(`  ✔ startTimestamp in ${daysUntilStart.toFixed(2)} days (May 20 2026 12:00 UTC)`);


  // ── Deploy ────────────────────────────────────────────────────────────────
  console.log("\n=== Deploy ===");
  console.log("Deploying IGNStakingPool...");

  const stakingPool = await ethers.deployContract("IGNStakingPool", [
    IGN_TOKEN,
    REWARD_PER_SECOND,
    START_TIMESTAMP,
    END_TIMESTAMP,
    TAX_RECEIVER,
    ADMIN,
  ]);
  await stakingPool.waitForDeployment();

  const contractAddress = await stakingPool.getAddress();
  console.log(`  ✔ IGNStakingPool deployed: ${contractAddress}`);

  // ── Verify deployment state ───────────────────────────────────────────────
  console.log("\n=== Verification ===");

  const deployedToken  = await stakingPool.ignToken();
  const deployedStart  = await stakingPool.startTimestamp();
  const deployedEnd    = await stakingPool.endTimestamp();
  const deployedRate   = await stakingPool.rewardPerSecond();
  const deployedTax    = await stakingPool.taxReceiver();
  const deployedOwner  = await stakingPool.owner();

  console.log(`  token:           ${deployedToken}`);
  console.log(`  rewardPerSecond: ${deployedRate} wei`);
  console.log(`  startTimestamp:  ${deployedStart} (${new Date(Number(deployedStart) * 1000).toUTCString()})`);
  console.log(`  endTimestamp:    ${deployedEnd}   (${new Date(Number(deployedEnd)   * 1000).toUTCString()})`);
  console.log(`  taxReceiver:     ${deployedTax}`);
  console.log(`  owner:           ${deployedOwner}`);

  const checks = [
    deployedToken.toLowerCase()  === IGN_TOKEN.toLowerCase(),
    deployedStart                === START_TIMESTAMP,
    deployedEnd                  === END_TIMESTAMP,
    deployedRate                 === REWARD_PER_SECOND,
    deployedTax.toLowerCase()    === TAX_RECEIVER.toLowerCase(),
    deployedOwner.toLowerCase()  === ADMIN.toLowerCase(),
  ];

  if (checks.some(c => !c)) {
    console.error("  ✘ One or more deployment values do not match expected — do NOT fund");
    process.exit(1);
  }
  console.log("  ✔ All values match");

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log("\n=== Deployment Complete ===");
  console.log(`  Contract:   ${contractAddress}`);
  console.log(`  IGN token:  ${IGN_TOKEN}`);
  console.log(`  Starts:     May 20 2026 12:00:00 UTC`);
  console.log(`  Ends:       May 20 2027 12:00:00 UTC`);
  console.log(`  Owner:      ${ADMIN} (multisig)`);
  console.log("");
  console.log("⚠  ACTION REQUIRED — send 1,500,000 IGN from the multisig to:");
  console.log(`   ${contractAddress}`);
  console.log("   Do this BEFORE May 20 2026 12:00 UTC or early stakers earn nothing.");
  console.log("");
  console.log("Next step — verify on MonadScan:");
  console.log(
    `  npx hardhat verify --network monad ${contractAddress} \\`
  );
  console.log(`    "${IGN_TOKEN}" \\`);
  console.log(`    "${REWARD_PER_SECOND}" \\`);
  console.log(`    "${START_TIMESTAMP}" \\`);
  console.log(`    "${END_TIMESTAMP}" \\`);
  console.log(`    "${TAX_RECEIVER}" \\`);
  console.log(`    "${ADMIN}"`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
