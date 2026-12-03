// Remote desktop time is stored separately and must never inflate local
// screen-time totals or the daily time budget.
// Run: node test/remote-time.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'st-remote-test-'));
let idleSeconds = 0;
const electronMock = {
  app: { getPath: () => userData },
  powerMonitor: { getSystemIdleTime: () => idleSeconds },
};
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronMock;
  return realLoad.call(this, request, ...rest);
};

const store = require('../src/main/store.js');
store.load();

const now = new Date();
const key = store.dateKey(now);
const hour = now.getHours();

store.setGlobalLimit(3600);
store.setSettings({ timeBudget: { enabled: true } });
store.addTime('Chrome', 120, false);
store.addRemoteTime('Parsec', 90, now);
store.addRemoteTime('Chrome Remote Desktop', 30, now);

const day = store.getToday();
assert.strictEqual(day.total, 120, 'local daily total must exclude remote sessions');
assert.strictEqual(day.apps.Chrome, 120, 'remote sessions must not be attributed to local apps');
assert.strictEqual(day.remoteSeconds, 120, 'remote duration is tracked separately');
assert.strictEqual(day.remoteProviders.Parsec, 90);
assert.strictEqual(day.remoteProviders['Chrome Remote Desktop'], 30);
assert.strictEqual(day.remoteHours[hour], 120);

const range = store.rangeData(1);
assert.strictEqual(range.total, 120, 'charts and normal daily totals stay local-only');
assert.strictEqual(range.remoteSeconds, 120, 'range exposes its separate remote total');
assert.strictEqual(range.perDay[0].remoteSeconds, 120);
assert.strictEqual(store.getTimeBudgetStatus().usedSeconds, 120, 'remote time does not consume the daily allowance');

store.subtractRemoteTime(key, 'Parsec', 40, hour);
assert.strictEqual(store.getToday().remoteSeconds, 80, 'idle rollback only subtracts remote time');
assert.strictEqual(store.getToday().total, 120, 'idle rollback must not touch local totals');
assert.strictEqual(store.getToday().remoteProviders.Parsec, 50);

// Exercise the real tracker path as well: a foreground sample tagged by the
// Windows watcher as remote must never reach addTime() or the local session.
const { Tracker } = require('../src/main/tracker.js');
const ticks = [];
const tracker = new Tracker({
  store,
  getPaused: () => false,
  getBrowserState: () => null,
  onTick: (tick) => ticks.push(tick),
});
tracker.lastTs = Date.now() - 2000;
tracker._onLine(JSON.stringify({ name: 'chrome', desc: '', remoteProvider: 'Parsec' }));
assert.ok(store.getToday().remoteSeconds > 80, 'tracker routes Parsec samples to the remote bucket');
assert.strictEqual(store.getToday().total, 120, 'tracker does not inflate local daily total');
assert.strictEqual(tracker.getSessionInfo().seconds, 0, 'remote usage is not counted in the local session');
assert.strictEqual(tracker.getStatus().remoteProvider, 'Parsec');
assert.strictEqual(ticks[ticks.length - 1].remoteProvider, 'Parsec');

// A remote session is still measurable when the local foreground app cannot
// be labeled (for example, a blank browser tab and an enabled browser bridge).
const remoteBeforeUnlabeled = store.getToday().remoteSeconds;
tracker.lastTs = Date.now() - 2000;
tracker._onLine(JSON.stringify({ name: '', desc: '', remoteProvider: 'Chrome Remote Desktop' }));
assert.ok(
  store.getToday().remoteSeconds > remoteBeforeUnlabeled,
  'unlabeled foreground still counts as remote time'
);
assert.strictEqual(store.getToday().total, 120, 'unlabeled remote session stays outside local total');

// Injected input (Chrome Remote Desktop / AnyDesk via SendInput) with no known
// provider goes to the remote bucket, never the local total.
const remoteBeforeInjected = store.getToday().remoteSeconds;
tracker.lastTs = Date.now() - 2000;
tracker._onLine(JSON.stringify({ name: 'notepad', desc: '', injectedInput: true, physIdle: 900 }));
assert.ok(store.getToday().remoteSeconds > remoteBeforeInjected, 'injected input counts as remote time');
assert.strictEqual(store.getToday().total, 120, 'injected input never inflates local total');

// System sees input but nobody touched the physical keyboard/mouse for long:
// local time must stop counting.
tracker.lastTs = Date.now() - 2000;
tracker._onLine(JSON.stringify({ name: 'notepad', desc: '', injectedInput: false, physIdle: 900 }));
assert.strictEqual(store.getToday().total, 120, 'no physical input = idle, nothing counted');

// Real physical input still counts normally.
tracker.lastTs = Date.now() - 2000;
tracker._onLine(JSON.stringify({ name: 'notepad', desc: '', injectedInput: false, physIdle: 1 }));
assert.ok(store.getToday().total > 120, 'physical input counts as local time');

tracker.stop();
store.flush();
fs.rmSync(userData, { recursive: true, force: true });
console.log('remote-time: OK');
process.exit(0);
