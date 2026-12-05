// Starts the built-in MCP server against a temp store, calls every tool through a real
// MCP client over HTTP and fails on untested tools, errors or empty output.
// Run: node test/mcp-connector.test.js   (needs port 47835 free: close the app first)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mcp-test-'));
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => userData } };
  return realLoad.call(this, request, ...rest);
};

const store = require('../src/main/store.js');
store.load();
const mcp = require('../src/main/mcpServer.js');

const calls = [];
const watcherActions = [];
const forestStub = { start: () => ({ ok: true }), pause: () => ({ ok: true }), resume: () => ({ ok: true }), finish: () => ({ ok: true }), giveup: () => ({ ok: true }) };
mcp.start({
  getState: () => ({ tracking: true, paused: false, locked: false, currentApp: 'Code' }),
  breakStatus: () => ({ isBeeping: false, isLocked: false, nextCheckAt: null }),
  computeDashboard: () => ({ rangeStart: null, rangeEnd: null, total: 0, dailyAvg: 0, mostUsed: '—', topApplications: [], trend: { pct: 0 } }),
  applySettings: (p) => {
    if (Object.prototype.hasOwnProperty.call(p, 'notMe')) watcherActions.push(p.notMe ? 'notMeOn' : 'notMeOff');
    return store.setSettings(p);
  },
  setTracking: (on) => store.setSettings({ tracking: on }),
  setGlobalLimit: (seconds) => { watcherActions.push('setGlobalLimit'); return store.setGlobalLimit(seconds); },
  withdrawFromVault: (seconds) => { watcherActions.push('withdrawFromVault'); return store.withdrawFromVault(seconds); },
  depositToVault: (seconds) => { watcherActions.push('depositToVault'); return store.depositToVault(seconds); },
  logHabit: (id, amount, when) => { watcherActions.push('logHabit'); return store.logHabit(id, amount, when); },
  forceBreak: () => calls.push('forceBreak'),
  resetSession: () => calls.push('reset'),
  forest: () => forestStub,
  forestLive: () => null,
  toggleForestTask: (id) => store.forestToggleTask(id),
});

(async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const key = /key=([a-f0-9]+)/.exec(fs.readFileSync(path.join(userData, 'mcp-connection.txt'), 'utf8'))[1];
  await new Promise((r) => setTimeout(r, 200));
  const url = (k) => new URL(`http://127.0.0.1:${mcp.PORT}/mcp?key=${k}`);

  // auth
  const bad = await fetch(url('wrong'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(bad.status, 401, 'wrong key rejected');
  const orig = await fetch(url(key), { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
  assert.strictEqual(orig.status, 403, 'browser origin rejected');

  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url(key)));
  const { tools } = await client.listTools();
  const res = await client.listResources();
  assert.ok(res.resources.some((r) => r.uri.startsWith('ui://')), 'card resource listed');

  await client.callTool({ name: 'add_habit', arguments: { name: 'Seed', target: 2, timeReward: 5 } });
  const habitId = store.getHabits()[0] && store.getHabits()[0].id;
  let reminderId, taskId;
  const plan = {
    get_status: {}, get_dashboard: { range: '7' }, get_weekly_report: {}, get_settings: {}, get_goals_and_limits: {}, get_streaks: {},
    list_habits: {}, list_reminders: {}, get_forest: {}, get_not_me_log: {},
    update_settings: { settings: { idleThreshold: 150 } }, set_tracking: { on: true }, set_app_goal: { app: 'Code', minutes: 60 },
    set_global_limit: { minutes: 240 }, vault_move: { direction: 'deposit', minutes: 1 },
    add_habit: { name: 'Second', target: 1 }, update_habit: { id: habitId, name: 'Renamed' }, log_habit: { id: habitId, amount: 1 },
    set_reminder: { time: '21:30', message: 'Sleep' },
    force_break_prompt: {}, not_me: { action: 'start', name: 'Guest' }, reset_session: {},
    forest_control: { action: 'start', minutes: 25 }, forest_tasks: { action: 'add', title: 'Write' },
    forest_settings: { tags: ['Study'] },
  };
  const tested = new Set();
  const problems = [];
  const run = async (name, args) => {
    tested.add(name);
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content || []).map((c) => c.text).join('');
    if (r.isError) problems.push(`${name}: isError ${text}`);
    else if (!text) problems.push(`${name}: empty`);
    return r;
  };
  for (const [name, args] of Object.entries(plan)) await run(name, args);
  await run('vault_move', { direction: 'withdraw', minutes: 1 });
  await run('not_me', { action: 'end' });
  reminderId = store.getReminders()[0].id;
  assert.deepStrictEqual(
    watcherActions.sort(),
    ['depositToVault', 'logHabit', 'notMeOff', 'notMeOn', 'setGlobalLimit', 'withdrawFromVault'].sort(),
    'MCP time-increase tools must go through the main-process watcher notification callbacks'
  );
  taskId = store.getForestData().tasks[0].id;
  await run('forest_tasks', { action: 'toggle', id: taskId });
  await run('delete_reminder', { id: reminderId });
  await run('delete_habit', { id: habitId });

  const bl = await client.callTool({ name: 'update_settings', arguments: { settings: { breakReminder: { telegram: { token: 'x' } } } } });
  assert.ok(bl.isError, 'telegram change must be refused');
  store.setSettings({ breakReminder: { telegram: { botToken: 'SECRET123' } } });
  const gs = (await client.callTool({ name: 'get_settings', arguments: {} })).content[0].text;
  assert.ok(!gs.includes('SECRET123'), 'telegram token redacted');
  assert.ok(!tools.some((t) => /unlock|release|urgent|approve/.test(t.name)), 'no lock-bypass tools');

  const untested = tools.map((t) => t.name).filter((n) => !tested.has(n));
  console.log(`Tools: ${tools.length}. Untested tools: ${untested.join(', ') || 'none'}. Problems: ${problems.length}`);
  problems.forEach((p) => console.log(' -', p));
  await client.close();
  mcp.stop();
  process.exit(untested.length || problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
