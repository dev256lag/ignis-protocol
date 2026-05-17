# Ignis Contracts

Smart contracts for the **IGN** token on [Monad](https://monad.xyz) mainnet.

IGN is a deflationary ERC20 with permanently locked PancakeSwap V3 liquidity. Two permissionless functions — `igniteBurn` and `forgeStability` — allow anyone to trigger LP liquidity removal, buybacks, and burns according to on-chain rules with no owner override.

---

## Deployed Addresses (Monad mainnet, chainId 143)

| Contract | Address |
|---|---|
| IGN Token | [`0x11ed3B12D99D508F926c870Fb44F472001842c96`](https://monadscan.com/address/0x11ed3B12D99D508F926c870Fb44F472001842c96) |
| IgnisForge | [`0x2274C38dbBCFe85883cB28DEb8c9ee47905Dd2bb`](https://monadscan.com/address/0x2274C38dbBCFe85883cB28DEb8c9ee47905Dd2bb) |
| IgnisVault | [`0xFAe72fE7B901329a00C83501b4675b8271c27aa3`](https://monadscan.com/address/0xFAe72fE7B901329a00C83501b4675b8271c27aa3) |
| IGNStakingPool | [`0x9dfc3eB1C703B48E158D8Bc189CA37d8c77F80b1`](https://monadscan.com/address/0x9dfc3eB1C703B48E158D8Bc189CA37d8c77F80b1) |

---

## Architecture

### IgnisToken
ERC20 (Solmate), 100M supply minted to the deployer at construction. Ownership is renounced immediately after setup — no mint, pause, or blacklist functions exist.

### IgnisForge
Central orchestrator. Owns `IgnisVault`. Exposes two permissionless functions:

#### `igniteBurn()`
Removes 0.5% of the locked LP liquidity position and routes the recovered WMON based on how much of the total supply has been burned (`emberRate = burned / 1M IGN`):

| Burn phase | WMON routing |
|---|---|
| 0–24% burned | 100% → owner |
| 25–49% burned | 50% → owner, 50% → buyback → burn |
| 50–89% burned | 100% → buyback → burn |
| ≥90% burned | Disabled permanently |

Any IGN held by the contract is burned to `address(0)` at the end of every call regardless of phase.

**Cooldown:** 4 hours base, +2 hours per 5% burn milestone (5, 10, 15 … 85%), maximum 38 hours.

#### `forgeStability()`
1-hour cooldown. Collects accumulated LP swap fees into IgnisForge, then executes 3 rounds of buy IGN → sell IGN using the full WMON balance. Burns any leftover IGN.

### IgnisVault
Immutable custodian for the PancakeSwap V3 LP NFT. Once `lockNFT()` is called the NFT can never be released. Exposes `claimFees()` (permissionless) and `claimBurn()` (IgnisForge only).

### IGNStakingPool
Stake IGN to earn IGN rewards distributed over 12 months (1.5M IGN total). Rewards accrue per second proportional to each user's share of the pool.

- **5% early withdrawal tax** on principal if withdrawn within 30 days of last deposit
- Tax applies to both `withdraw()` and `emergencyWithdraw()` to prevent avoidance
- `harvest()` claims rewards only — no tax, lock timer unchanged
- Every new deposit resets the 30-day lock timer

---

## Setup

```bash
npm install
```

Required environment variables (`.env`):
```
KEY_MONAD=<deployer private key>
MONAD_SCAN_KEY=<MonadScan API key>
MONAD_RPC_URL=<optional, defaults to https://rpc.monad.xyz>
```

```bash
npx hardhat compile                          # compile contracts
npx hardhat test                             # run test suite
npx solhint 'contracts/**/*.sol'             # lint

npx hardhat run scripts/deploy.ts --network monad        # deploy core contracts
npx hardhat run scripts/simulate.ts --network monad      # end-to-end simulation
npx hardhat run scripts/test-milestones.ts --network monad  # burn phase tests

# verify on MonadScan
npx hardhat verify --network monad <address> [constructorArgs...]
```

### Staking pool

```bash
cd staking
npm install
npx hardhat run scripts/deploy.ts --network monad
```

---

## Audit Findings (internal review, 2025-05)

### Medium

**1. Single-key owner, no timelock.**
`transferOwnership()` redirects all future WMON payouts from `igniteBurn()` with no delay. A compromised deployer key means permanent loss of burn revenue. Recommend a 2-step transfer or a multisig as owner.

**2. `claimBurn()` sweeps fees and LP removal together.**
`collect(type(uint128).max)` grabs both the removed liquidity tokens and all accumulated swap fees in one call. `forgeStability`'s `claimFees()` returns zero if called shortly after `igniteBurn()`. The two functions compete for the same fee pool — behavior depends on call order.

### Low

**3. `forgeStability` calls `claimFees()` before the `nftId == 0` guard.**
If the NFT is not yet locked, `claimFees()` operates on tokenId 0. The early-return guard should be the first line of `forgeStability()`. *Noted; the vault is already locked in production.*

**4. Silent swap failures leave untracked WMON.**
`swap()` uses `try {} catch {}`. If a buyback fails, the WMON stays in IgnisForge silently and is swept into the next `forgeStability()` cycle.

### Informational

**5. No events emitted.**
`igniteBurn` and `forgeStability` emit `BurnExecuted` and `StabilityForged` events. `lockNFT` emits `NFTLocked`. All routing decisions are indexed on-chain.

**6. `igniteBurn` disabled at 90%, not 100%.**
Once ≥90% of supply is burned the function is permanently disabled. The remaining ≤10M tokens stay in the LP forever with no further burn path. `forgeStability` continues to run.


---

## License

MIT
