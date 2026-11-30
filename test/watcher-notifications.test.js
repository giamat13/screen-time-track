const assert = require('assert');
const {
  settingChangeMessages,
  timeAddedMessage,
  computerUnlockedMessage,
} = require('../src/main/watcherNotifications');

assert.deepStrictEqual(
  settingChangeMessages(
    { studyMode: false, notMe: false, tracking: true },
    { studyMode: true, notMe: true, tracking: true }
  ),
  ['🟢 מצב לימוד הופעל.', '🟢 מצב "לא אני" הופעל.']
);
assert.deepStrictEqual(
  settingChangeMessages(
    { studyMode: true, notMe: true, tracking: true },
    { studyMode: false, notMe: false, tracking: false }
  ),
  ['🔴 מצב לימוד כובה.', '🔴 מצב "לא אני" כובה.', '🔴 מעקב זמן המסך כובה.']
);
assert.deepStrictEqual(settingChangeMessages({ studyMode: false }, { studyMode: false }), []);
assert.deepStrictEqual(
  settingChangeMessages({ timeBudget: { enabled: false } }, { timeBudget: { enabled: true } }),
  ['🟢 נעילת תקציב זמן המסך הופעלה.']
);
assert.deepStrictEqual(
  settingChangeMessages({ timeBudget: { enabled: true } }, { timeBudget: { enabled: false } }),
  ['🔴 נעילת תקציב זמן המסך כובתה.']
);
assert.strictEqual(timeAddedMessage('הרגל קריאה', 15), '⏱ הרגל קריאה הוסיפה 15 דקות לתקציב זמן המסך.');
assert.strictEqual(timeAddedMessage('הרגל קריאה', 5, 'break'), '⏱ הרגל קריאה הורידה 5 דקות מנעילת ההפסקה.');
assert.strictEqual(timeAddedMessage('כספת', 0), null);
assert.ok(computerUnlockedMessage('break', 'timer').includes('הזמן הסתיים'));
assert.ok(computerUnlockedMessage('budget', 'urgent_release').includes('שחרור חירום'));

console.log('watcher-notifications: OK');
