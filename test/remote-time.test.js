// Remote desktop time is stored separately and must never inflate local
// screen-time totals or the daily time budget.
// Run: node test/remote-time.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'st-remote-test-'));
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => userData } };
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

store.flush();
fs.rmSync(userData, { recursive: true, force: true });
console.log('remote-time: OK');
process.exit(0);
