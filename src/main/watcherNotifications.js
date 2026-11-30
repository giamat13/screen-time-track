// Small, pure English message builders for watcher notifications.
// Keeping the wording here makes alerts consistent across the app.
function settingChangeMessages(before = {}, after = {}) {
  const labels = [
    ['studyMode', 'Study Mode'],
    ['notMe', 'Not Me mode'],
    ['tracking', 'Screen time tracking'],
  ];
  const messages = [];
  for (const [key, label] of labels) {
    const oldValue = !!before[key];
    const newValue = !!after[key];
    if (oldValue === newValue) continue;
    messages.push(newValue
      ? '🟢 ' + label + ' enabled.'
      : '🔴 ' + label + ' disabled.');
  }
  const oldBudgetLock = !!(before.timeBudget && before.timeBudget.enabled);
  const newBudgetLock = !!(after.timeBudget && after.timeBudget.enabled);
  if (oldBudgetLock !== newBudgetLock) {
    messages.push(newBudgetLock
      ? '🟢 Screen time limit lock enabled.'
      : '🔴 Screen time limit lock disabled.');
  }
  return messages;
}

function formatMinutes(minutes) {
  const value = Math.round(Number(minutes) * 100) / 100;
  if (!Number.isFinite(value) || value <= 0) return '';
  const amount = String(value);
  return amount + ' ' + (value === 1 ? 'minute' : 'minutes');
}

function timeAddedMessage(subject, minutes, target = 'budget') {
  const amount = formatMinutes(minutes);
  if (!amount) return null;
  return target === 'break'
    ? '⏱ ' + (subject || 'A reward') + ' reduced the break lock by ' + amount + '.'
    : '⏱ ' + (subject || 'A reward') + ' added ' + amount + ' to the screen time budget.';
}

// Habit alerts name the habit and the reward only. The amount logged toward the
// habit is deliberately not accepted by this formatter, so it cannot leak.
function habitRewardMessage(habit, minutes, target = 'budget') {
  const amount = formatMinutes(minutes);
  if (!amount) return null;
  const name = String((habit && habit.name) || 'Habit').trim() || 'Habit';
  const emoji = String((habit && habit.emoji) || '').trim();
  const subject = [emoji, name].filter(Boolean).join(' ');
  return target === 'break'
    ? '⏱ ' + subject + ' earned ' + amount + ' off the break lock.'
    : '⏱ ' + subject + ' earned ' + amount + ' of extra screen time.';
}

// Urgent releases are announced by their dedicated emergency alert. A vault
// withdrawal moves back time that was already earned, so it is not a new unlock.
function shouldNotifyComputerUnlocked(reason) {
  return reason !== 'urgent_release' && reason !== 'vault_withdrawal';
}

function computerUnlockedMessage(system, reason) {
  const labels = {
    break: 'The break lock',
    budget: 'The screen time limit lock',
  };
  const reasons = {
    timer: 'the timer expired',
    approved: 'the unlock was approved',
    urgent_release: 'an emergency unlock was used',
    habit_reward: 'a habit reward unlocked the computer',
    study_mode_enabled: 'Study Mode was enabled',
    not_me_enabled: 'Not Me mode was enabled',
    tracking_disabled: 'screen time tracking was disabled',
    budget_cleared: 'the budget is no longer exceeded',
    budget_disabled: 'the screen time limit was disabled',
    dev_release: 'a test release was triggered',
  };
  return '🔓 The computer is now unlocked. ' + (labels[system] || 'The lock') +
    ' ended because ' + (reasons[reason] || 'the lock was removed') + '.';
}

module.exports = {
  settingChangeMessages,
  timeAddedMessage,
  habitRewardMessage,
  shouldNotifyComputerUnlocked,
  computerUnlockedMessage,
};
