const assert = require('assert');
const { TimeBudget } = require('../src/main/timeBudget');

let unlockReason = null;
let vaultSeconds = 600;
let locked = true;
const store = {
  withdrawFromVault(seconds) { const amount = Math.min(seconds, vaultSeconds); vaultSeconds -= amount; },
  getTimeBudgetStatus() { return { usedSeconds: 900, budgetSeconds: 900 }; },
  getHabits() { return []; },
  getVaultStatus() { return { seconds: vaultSeconds }; },
};
const budget = new TimeBudget({
  isDev: false,
  getSettings: () => ({ tracking: true, timeBudget: { enabled: true } }),
  store,
  showLock() {},
  updateLock() {},
  hideLock() { locked = false; },
  notify() {},
  onUnlock(reason) { unlockReason = reason; },
});
budget._locked = true;
budget.withdrawFromVaultAndCheck(300);
assert.strictEqual(vaultSeconds, 300);
assert.strictEqual(locked, false);
assert.strictEqual(unlockReason, 'vault_withdrawal');

console.log('time-budget-vault-notification: OK');
