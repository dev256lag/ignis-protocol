// SPDX-License-Identifier: MIT
pragma solidity 0.8.12;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import "@openzeppelin/contracts/security/Pausable.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/**
 * @title IGNStakingPool
 * @notice Stake $IGN tokens to earn $IGN rewards over 12 months.
 *         Withdrawals made within 30 days of the last deposit incur a 5% tax
 *         sent to a designated multisig address.
 */
contract IGNStakingPool is Ownable, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20Metadata;

    // ─── Constants ───────────────────────────────────────────────────────────

    uint256 public constant LOCK_PERIOD        = 30 days;
    uint256 public constant EARLY_WITHDRAW_TAX = 500;   // 5% in basis points
    uint256 public constant BASIS_POINTS       = 10_000;
    // Max emission: 1 million tokens per second (prevents accidental extreme values)
    uint256 public constant MAX_REWARD_PER_SECOND = 1_000_000 * 1e18;

    // ─── Immutables ──────────────────────────────────────────────────────────

    IERC20Metadata public immutable ignToken;
    uint256 public immutable PRECISION_FACTOR;

    // ─── Pool state ──────────────────────────────────────────────────────────

    uint256 public accTokenPerShare;
    uint256 public startTimestamp;
    uint256 public endTimestamp;
    uint256 public lastRewardTimestamp;
    uint256 public rewardPerSecond;

    // Tracked separately because staked token == reward token
    uint256 public totalStaked;

    // ─── Tax ─────────────────────────────────────────────────────────────────

    address public taxReceiver;

    // ─── User data ───────────────────────────────────────────────────────────

    struct UserInfo {
        uint256 amount;               // IGN currently staked
        uint256 rewardDebt;           // Reward debt (MasterChef accumulator)
        uint256 lastDepositTimestamp; // Resets on every deposit
    }

    mapping(address => UserInfo) public userInfo;

    // ─── Events ──────────────────────────────────────────────────────────────

    event Deposit(address indexed user, uint256 amount);
    event Harvest(address indexed user, uint256 amount);
    event Withdraw(address indexed user, uint256 amount, uint256 taxAmount);
    event EmergencyWithdraw(address indexed user, uint256 amount, uint256 taxAmount);
    event RewardsStop(uint256 timestamp);
    event NewStartAndEndTimestamp(uint256 startTimestamp, uint256 endTimestamp);
    event RewardPerSecondUpdated(uint256 rewardPerSecond);
    event TaxReceiverUpdated(address indexed taxReceiver);
    event TokenRecovery(address indexed token, uint256 amount);
    event EmergencyRewardWithdraw(address indexed to, uint256 amount);

    // ─── Constructor ─────────────────────────────────────────────────────────

    /**
     * @param _ignToken        Address of the $IGN ERC20 token
     * @param _rewardPerSecond Emission rate: total rewards / (365 * 24 * 3600)
     * @param _startTimestamp  Unix timestamp when the pool opens
     * @param _endTimestamp    Unix timestamp when rewards end (~start + 365 days)
     * @param _taxReceiver     Multisig address that receives early-exit taxes
     * @param _admin           Address that will own the contract after deployment
     */
    constructor(
        IERC20Metadata _ignToken,
        uint256 _rewardPerSecond,
        uint256 _startTimestamp,
        uint256 _endTimestamp,
        address _taxReceiver,
        address _admin
    ) {
        require(address(_ignToken) != address(0), "Invalid token");
        require(_startTimestamp < _endTimestamp, "Start must be before end");
        require(block.timestamp < _startTimestamp, "Start must be in the future");
        require(_taxReceiver != address(0), "Invalid tax receiver");
        require(_admin != address(0), "Invalid admin");

        require(_rewardPerSecond <= MAX_REWARD_PER_SECOND, "Exceeds max reward rate");

        uint256 decimals = uint256(_ignToken.decimals());
        require(decimals < 30, "Token decimals must be < 30");

        ignToken       = _ignToken;
        rewardPerSecond = _rewardPerSecond;
        startTimestamp  = _startTimestamp;
        endTimestamp    = _endTimestamp;
        taxReceiver     = _taxReceiver;

        lastRewardTimestamp = _startTimestamp;
        PRECISION_FACTOR    = 10 ** (30 - decimals);

        transferOwnership(_admin);
    }

    // ─── User functions ──────────────────────────────────────────────────────

    /**
     * @notice Deposit $IGN tokens into the pool.
     *         Automatically harvests any pending rewards.
     *         Resets the 30-day lock period on each call.
     * @param _amount Amount of $IGN to deposit (must be > 0)
     */
    function deposit(uint256 _amount) external nonReentrant whenNotPaused {
        require(_amount > 0, "Amount must be > 0");

        UserInfo storage user = userInfo[msg.sender];

        _updatePool();

        // Capture pending before state changes
        uint256 pending = user.amount > 0 ? _pendingOf(user) : 0;

        // Effects
        ignToken.safeTransferFrom(msg.sender, address(this), _amount);
        user.amount              += _amount;
        totalStaked              += _amount;
        user.lastDepositTimestamp = block.timestamp;
        user.rewardDebt           = _rewardDebtOf(user);

        // Interactions
        if (pending > 0) {
            uint256 transferred = _safeRewardTransfer(msg.sender, pending);
            emit Harvest(msg.sender, transferred);
        }

        emit Deposit(msg.sender, _amount);
    }

    /**
     * @notice Claim pending $IGN rewards without touching the staked principal.
     *         No tax applies — only principal withdrawals are taxed.
     */
    function harvest() external nonReentrant whenNotPaused {
        UserInfo storage user = userInfo[msg.sender];
        require(user.amount > 0, "Nothing staked");

        _updatePool();

        uint256 pending = _pendingOf(user);
        require(pending > 0, "No rewards to claim");

        user.rewardDebt = _rewardDebtOf(user);
        uint256 transferred = _safeRewardTransfer(msg.sender, pending);

        emit Harvest(msg.sender, transferred);
    }

    /**
     * @notice Withdraw staked $IGN and collect pending rewards.
     *         A 5% tax is deducted from the principal if withdrawn within 30 days
     *         of the last deposit; the tax is sent to the multisig taxReceiver.
     * @param _amount Amount of $IGN to withdraw
     */
    function withdraw(uint256 _amount) external nonReentrant whenNotPaused {
        UserInfo storage user = userInfo[msg.sender];
        require(_amount > 0, "Amount must be > 0");
        require(user.amount >= _amount, "Withdraw exceeds staked balance");

        _updatePool();

        uint256 pending = _pendingOf(user);

        user.amount  -= _amount;
        totalStaked  -= _amount;
        user.rewardDebt = _rewardDebtOf(user);

        (uint256 amountAfterTax, uint256 taxAmount) = _applyTax(user, _amount);

        if (taxAmount > 0) {
            ignToken.safeTransfer(taxReceiver, taxAmount);
        }
        ignToken.safeTransfer(msg.sender, amountAfterTax);

        if (pending > 0) {
            uint256 transferred = _safeRewardTransfer(msg.sender, pending);
            emit Harvest(msg.sender, transferred);
        }

        emit Withdraw(msg.sender, _amount, taxAmount);
    }

    /**
     * @notice Emergency exit: withdraw all staked tokens without waiting for
     *         rewards. Rewards are forfeited. The 5% early-exit tax still applies
     *         if within the 30-day lock period, to prevent tax avoidance.
     */
    function emergencyWithdraw() external nonReentrant {
        UserInfo storage user = userInfo[msg.sender];
        uint256 amount = user.amount;
        require(amount > 0, "Nothing to withdraw");

        (uint256 amountAfterTax, uint256 taxAmount) = _applyTax(user, amount);

        totalStaked              -= amount;
        user.amount               = 0;
        user.rewardDebt           = 0;
        user.lastDepositTimestamp = 0;

        if (taxAmount > 0) {
            ignToken.safeTransfer(taxReceiver, taxAmount);
        }
        ignToken.safeTransfer(msg.sender, amountAfterTax);

        emit EmergencyWithdraw(msg.sender, amount, taxAmount);
    }

    // ─── View functions ──────────────────────────────────────────────────────

    /**
     * @notice Returns the pending $IGN reward for a given user.
     */
    function pendingReward(address _user) external view returns (uint256) {
        UserInfo storage user = userInfo[_user];
        uint256 adjustedAcc = accTokenPerShare;

        if (block.timestamp > lastRewardTimestamp && totalStaked != 0) {
            uint256 elapsed = _getMultiplier(lastRewardTimestamp, block.timestamp);
            adjustedAcc += (elapsed * rewardPerSecond * PRECISION_FACTOR) / totalStaked;
        }

        return (user.amount * adjustedAcc) / PRECISION_FACTOR - user.rewardDebt;
    }

    /**
     * @notice Returns true if the user is still within their 30-day lock period
     *         and would be taxed on withdrawal.
     */
    function isLocked(address _user) external view returns (bool) {
        UserInfo storage user = userInfo[_user];
        return user.lastDepositTimestamp != 0
            && block.timestamp < user.lastDepositTimestamp + LOCK_PERIOD;
    }

    /**
     * @notice Returns the amount of $IGN available to pay out as rewards.
     *         (total contract balance minus staked principal)
     */
    function rewardBalance() external view returns (uint256) {
        return ignToken.balanceOf(address(this)) - totalStaked;
    }

    /**
     * @notice Returns seconds remaining in the user's lock period (0 if unlocked).
     */
    function lockTimeRemaining(address _user) external view returns (uint256) {
        UserInfo storage user = userInfo[_user];
        if (user.lastDepositTimestamp == 0) return 0;
        uint256 unlockTime = user.lastDepositTimestamp + LOCK_PERIOD;
        if (block.timestamp >= unlockTime) return 0;
        return unlockTime - block.timestamp;
    }

    // ─── Owner functions ─────────────────────────────────────────────────────

    /**
     * @notice Stop reward emissions immediately.
     */
    function stopReward() external onlyOwner {
        endTimestamp = block.timestamp;
        emit RewardsStop(endTimestamp);
    }

    /**
     * @notice Reschedule the pool start and end timestamps.
     *         Can only be called before the pool has started.
     */
    function updateStartAndEndTimestamp(
        uint256 _startTimestamp,
        uint256 _endTimestamp
    ) external onlyOwner {
        require(block.timestamp < startTimestamp, "Pool already started");
        require(_startTimestamp < _endTimestamp, "Start must be before end");
        require(block.timestamp < _startTimestamp, "Start must be in the future");

        startTimestamp      = _startTimestamp;
        endTimestamp        = _endTimestamp;
        lastRewardTimestamp = _startTimestamp;

        emit NewStartAndEndTimestamp(_startTimestamp, _endTimestamp);
    }

    /**
     * @notice Update the reward emission rate.
     *         Calls _updatePool first so existing stakers are settled at the old rate.
     */
    function updateRewardPerSecond(uint256 _rewardPerSecond) external onlyOwner {
        require(_rewardPerSecond <= MAX_REWARD_PER_SECOND, "Exceeds max reward rate");
        _updatePool();
        rewardPerSecond = _rewardPerSecond;
        emit RewardPerSecondUpdated(_rewardPerSecond);
    }

    /**
     * @notice Update the multisig address that receives early-exit taxes.
     */
    function updateTaxReceiver(address _taxReceiver) external onlyOwner {
        require(_taxReceiver != address(0), "Invalid address");
        taxReceiver = _taxReceiver;
        emit TaxReceiverUpdated(_taxReceiver);
    }

    /**
     * @notice Withdraw unclaimed reward tokens from the contract.
     *         Cannot touch tokens that belong to stakers.
     *         WARNING: this can remove rewards already earned but not yet claimed by users.
     */
    function emergencyRewardWithdraw(uint256 _amount) external onlyOwner {
        uint256 rewardBalance = ignToken.balanceOf(address(this)) - totalStaked;
        require(_amount <= rewardBalance, "Amount exceeds reward balance");
        ignToken.safeTransfer(msg.sender, _amount);
        emit EmergencyRewardWithdraw(msg.sender, _amount);
    }

    /**
     * @notice Recover any ERC20 accidentally sent to this contract.
     *         Cannot recover $IGN (staked + reward token).
     */
    function recoverToken(address _token) external onlyOwner {
        require(_token != address(ignToken), "Cannot recover IGN");
        uint256 balance = IERC20Metadata(_token).balanceOf(address(this));
        require(balance > 0, "Nothing to recover");
        IERC20Metadata(_token).safeTransfer(msg.sender, balance);
        emit TokenRecovery(_token, balance);
    }

    function pause()   external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    // ─── Internal helpers ────────────────────────────────────────────────────

    function _updatePool() internal {
        if (block.timestamp <= lastRewardTimestamp) return;

        if (totalStaked == 0) {
            lastRewardTimestamp = block.timestamp;
            return;
        }

        uint256 elapsed = _getMultiplier(lastRewardTimestamp, block.timestamp);
        accTokenPerShare    += (elapsed * rewardPerSecond * PRECISION_FACTOR) / totalStaked;
        lastRewardTimestamp  = block.timestamp;
    }

    function _getMultiplier(uint256 _from, uint256 _to) internal view returns (uint256) {
        if (_to <= endTimestamp)   return _to - _from;
        if (_from >= endTimestamp) return 0;
        return endTimestamp - _from;
    }

    function _pendingOf(UserInfo storage user) internal view returns (uint256) {
        return (user.amount * accTokenPerShare) / PRECISION_FACTOR - user.rewardDebt;
    }

    function _rewardDebtOf(UserInfo storage user) internal view returns (uint256) {
        return (user.amount * accTokenPerShare) / PRECISION_FACTOR;
    }

    /**
     * @dev Computes the tax and net amount for a withdrawal.
     *      Tax only applies if the user is still within their 30-day lock period.
     */
    function _applyTax(UserInfo storage user, uint256 _amount)
        internal
        view
        returns (uint256 amountAfterTax, uint256 taxAmount)
    {
        if (
            user.lastDepositTimestamp != 0 &&
            block.timestamp < user.lastDepositTimestamp + LOCK_PERIOD
        ) {
            taxAmount    = (_amount * EARLY_WITHDRAW_TAX) / BASIS_POINTS;
            amountAfterTax = _amount - taxAmount;
        } else {
            taxAmount    = 0;
            amountAfterTax = _amount;
        }
    }

    /**
     * @dev Transfers rewards, capped at the available reward balance so staked
     *      principal is never accidentally paid out as rewards.
     */
    function _safeRewardTransfer(address _to, uint256 _amount) internal returns (uint256 transferred) {
        uint256 rewardBalance = ignToken.balanceOf(address(this)) - totalStaked;
        transferred = _amount > rewardBalance ? rewardBalance : _amount;
        if (transferred > 0) {
            ignToken.safeTransfer(_to, transferred);
        }
    }
}
