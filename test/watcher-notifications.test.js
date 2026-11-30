const assert = require('assert');
const {
  settingChangeMessages,
  timeAddedMessage,
  habitRewardMessage,
  shouldNotifyComputerUnlocked,
  computerUnlockedMessage,
} = require('../src/main/watcherNotifications');

const englishOnly = (messages) => {
  for (const message of messages) assert.doesNotMatch(message, /[א-ת]/);
};

const studyAndNotMeEnabled = settingChangeMessages(
  { studyMode: false, notMe: false, tracking: true },
  { studyMode: true, notMe: true, tracking: true }
);
assert.deepStrictEqual(studyAndNotMeEnabled, [
  '🟢 Study Mode enabled.',
  '🟢 Not Me mode enabled.',
]);
englishOnly(studyAndNotMeEnabled);

const settingsDisabled = settingChangeMessages(
  { studyMode: true, notMe: true, tracking: true },
  { studyMode: false, notMe: false, tracking: false }
);
assert.deepStrictEqual(settingsDisabled, [
  '🔴 Study Mode disabled.',
  '🔴 Not Me mode disabled.',
  '🔴 Screen time tracking disabled.',
]);
englishOnly(settingsDisabled);

assert.deepStrictEqual(settingChangeMessages({ studyMode: false }, { studyMode: false }), []);
assert.deepStrictEqual(
  settingChangeMessages({ timeBudget: { enabled: false } }, { timeBudget: { enabled: true } }),
  ['🟢 Screen time limit lock enabled.']
);
assert.deepStrictEqual(
  settingChangeMessages({ timeBudget: { enabled: true } }, { timeBudget: { enabled: false } }),
  ['🔴 Screen time limit lock disabled.']
);
const durationMessages = [
  timeAddedMessage('Reading habit reward', 15),
  timeAddedMessage('Reading habit reward', 1),
  timeAddedMessage('Vault withdrawal', 5, 'break'),
];
assert.deepStrictEqual(durationMessages, [
  '⏱ Reading habit reward added 15 minutes to the screen time budget.',
  '⏱ Reading habit reward added 1 minute to the screen time budget.',
  '⏱ Vault withdrawal reduced the break lock by 5 minutes.',
]);
englishOnly(durationMessages);
assert.strictEqual(timeAddedMessage('Vault withdrawal', 0), null);


const habitRewardMessages = [
  habitRewardMessage({ name: 'Reading', emoji: '📚' }, 15),
  habitRewardMessage({ name: 'Stretching', emoji: '🧘' }, 2, 'break'),
];
assert.deepStrictEqual(habitRewardMessages, [
  '⏱ 📚 Reading earned 15 minutes of extra screen time.',
  '⏱ 🧘 Stretching earned 2 minutes off the break lock.',
]);
assert.strictEqual(habitRewardMessage({ name: 'No reward' }, 0), null);
assert.strictEqual(habitRewardMessage({ name: 'No reward' }, -3), null);
englishOnly(habitRewardMessages);

// Only emergency releases are covered by their own alert. Vault withdrawals
// transfer previously earned time and must not send an unlock alert.
assert.strictEqual(shouldNotifyComputerUnlocked('vault_withdrawal'), false);
assert.strictEqual(shouldNotifyComputerUnlocked('urgent_release'), false);
assert.strictEqual(shouldNotifyComputerUnlocked('budget_cleared'), true);

const unlockMessages = [
  computerUnlockedMessage('break', 'timer'),
  computerUnlockedMessage('budget', 'urgent_release'),
];
assert.ok(unlockMessages[0].includes('the timer expired'));
assert.ok(unlockMessages[1].includes('an emergency unlock was used'));
englishOnly(unlockMessages);

console.log('watcher-notifications: OK');
