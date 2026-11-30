const assert = require('assert');
const {
  settingChangeMessages,
  timeAddedMessage,
  computerUnlockedMessage,
} = require('../src/main/watcherNotifications');

const englishOnly = (messages) => {
  for (const message of messages) assert.doesNotMatch(message, /[\\u0590-\\u05FF]/);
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
assert.strictEqual(timeAddedMessage('Reading habit reward', 15), '⏱ Reading habit reward added 15 minutes to the screen time budget.');
assert.strictEqual(timeAddedMessage('Reading habit reward', 1), '⏱ Reading habit reward added 1 minute to the screen time budget.');
assert.strictEqual(timeAddedMessage('Vault withdrawal', 5, 'break'), '⏱ Vault withdrawal reduced the break lock by 5 minutes.');
assert.strictEqual(timeAddedMessage('Vault withdrawal', 0), null);

const unlockMessages = [
  computerUnlockedMessage('break', 'timer'),
  computerUnlockedMessage('budget', 'urgent_release'),
];
assert.ok(unlockMessages[0].includes('the timer expired'));
assert.ok(unlockMessages[1].includes('an emergency unlock was used'));
englishOnly(unlockMessages);

console.log('watcher-notifications: OK');
