// Small, pure message builders for watcher notifications. Keeping the wording here
// makes state-change alerts consistent across the tray, dashboard, and lock screen.
function settingChangeMessages(before = {}, after = {}) {
  const labels = [
    ['studyMode', 'מצב לימוד'],
    ['notMe', 'מצב "לא אני"'],
    ['tracking', 'מעקב זמן המסך'],
  ];
  const messages = [];
  for (const [key, label] of labels) {
    const oldValue = !!before[key];
    const newValue = !!after[key];
    if (oldValue === newValue) continue;
    messages.push(newValue
      ? `🟢 ${label} הופעל.`
      : `🔴 ${label} כובה.`);
  }
  const oldBudgetLock = !!(before.timeBudget && before.timeBudget.enabled);
  const newBudgetLock = !!(after.timeBudget && after.timeBudget.enabled);
  if (oldBudgetLock !== newBudgetLock) {
    messages.push(newBudgetLock
      ? '🟢 נעילת תקציב זמן המסך הופעלה.'
      : '🔴 נעילת תקציב זמן המסך כובתה.');
  }
  return messages;
}

function formatMinutes(minutes) {
  const value = Math.round(Number(minutes) * 100) / 100;
  if (!Number.isFinite(value) || value <= 0) return '';
  if (Number.isInteger(value)) return `${value} דקות`;
  return `${value} דקות`;
}

function timeAddedMessage(subject, minutes, target = 'budget') {
  const amount = formatMinutes(minutes);
  if (!amount) return null;
  return target === 'break'
    ? `⏱ ${subject || 'פעולה'} הורידה ${amount} מנעילת ההפסקה.`
    : `⏱ ${subject || 'פעולה'} הוסיפה ${amount} לתקציב זמן המסך.`;
}

function computerUnlockedMessage(system, reason) {
  const labels = {
    break: 'נעילת ההפסקה',
    budget: 'נעילת תקציב זמן המסך',
  };
  const reasons = {
    timer: 'הזמן הסתיים',
    approved: 'המשתמש אישר פתיחה',
    urgent_release: 'בוצע שחרור חירום',
    habit_reward: 'בונוס מהרגל שפתח את המחשב',
    study_mode_enabled: 'מצב לימוד הופעל',
    not_me_enabled: 'מצב "לא אני" הופעל',
    tracking_disabled: 'המעקב הושהה',
    budget_cleared: 'התקציב כבר אינו חורג',
    budget_disabled: 'הגבלת זמן המסך כובתה',
    dev_release: 'שחרור בדיקה',
  };
  return `🔓 המחשב נפתח. ${labels[system] || 'הנעילה'} הסתיימה: ${reasons[reason] || 'הנעילה הוסרה'}.`;
}

module.exports = { settingChangeMessages, timeAddedMessage, computerUnlockedMessage };
