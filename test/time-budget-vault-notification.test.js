const assert = require('assert');
const { TimeBudget } = require('../src/main/timeBudget');
const { shouldNotifyComputerUnlocked } = require('../src/main/watcherNotifications');

function createBudget({ usedSeconds, budgetSeconds, vaultSeconds }) {
  const state = { usedSeconds, budgetSeconds, vaultSeconds };
  const unlocked = [];
  const alerts = [];
  const budget = new TimeBudget({
    isDev: false,
    getSettings: () => ({
      tracking: true,
      studyMode: false,
      notMe: false,
      timeBudget: { enabled: true },
    }),
    store: {
      getTimeBudgetStatus: () => ({
        usedSeconds: state.usedSeconds,
        budgetSeconds: state.budgetSeconds,
        startMinutes: state.budgetSeconds / 60,
        earnedSeconds: 0,
      }),
      getHabits: () => [],
      getVaultStatus: () => ({ seconds: state.vaultSeconds }),
      withdrawFromVault: (seconds) => {
        const amount = Math.min(Math.max(0, Number(seconds) || 0), state.vaultSeconds);
        state.vaultSeconds -= amount;
        state.budgetSeconds += amount;
        return { seconds: state.vaultSeconds };
      },
    },
    showLock: () => {},
    updateLock: () => {},
    hideLock: () => {},
    notify: () => {},
    onUnlock: (reason) => {
      unlocked.push(reason);
      if (shouldNotifyComputerUnlocked(reason)) alerts.push(reason);
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { budget, state, unlocked, alerts };
}

// A vault withdrawal can clear the budget lock, but it is not newly earned
// time and must not create the ordinary "computer unlocked" Telegram alert.
{
  const test = createBudget({ usedSeconds: 650, budgetSeconds: 600, vaultSeconds: 120 });
  test.budget._locked = true;
  const result = test.budget.withdrawFromVaultAndCheck(100);
  assert.deepStrictEqual(result, { locked: false });
  assert.strictEqual(test.state.budgetSeconds, 700);
  assert.strictEqual(test.state.vaultSeconds, 20);
  assert.deepStrictEqual(test.unlocked, ['vault_withdrawal']);
  assert.deepStrictEqual(test.alerts, []);
}

// If the withdrawal is not enough, the lock remains active and no unlock
// callback or Telegram notification is emitted.
{
  const test = createBudget({ usedSeconds: 650, budgetSeconds: 600, vaultSeconds: 20 });
  test.budget._locked = true;
  const result = test.budget.withdrawFromVaultAndCheck(20);
  assert.strictEqual(result.locked, true);
  assert.deepStrictEqual(test.unlocked, []);
  assert.deepStrictEqual(test.alerts, []);
}

// Ordinary budget-cleared unlocks still produce the normal notification.
{
  const test = createBudget({ usedSeconds: 550, budgetSeconds: 600, vaultSeconds: 0 });
  test.budget._locked = true;
  test.budget.check();
  assert.deepStrictEqual(test.unlocked, ['budget_cleared']);
  assert.deepStrictEqual(test.alerts, ['budget_cleared']);
}

console.log('time-budget-vault-notification: OK');
