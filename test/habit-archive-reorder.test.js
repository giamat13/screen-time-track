// Archive keeps a habit's history (statistics) but stops logging; reorder persists;
// time rewards allow halves. Run: node test/habit-archive-reorder.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'st-arch-test-'));
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => userData } };
  return realLoad.call(this, request, ...rest);
};

const store = require('../src/main/store.js');
store.load();
const ids = () => store.getHabits().map((x) => x.id);
const get = (id) => store.getHabits().find((x) => x.id === id);

const a = store.addHabit({ name: 'A', freqType: 'daily', unit: 'count', target: 1, timeReward: 1.5 });
const b = store.addHabit({ name: 'B', freqType: 'daily', unit: 'count', target: 1 });
const c = store.addHabit({ name: 'C', freqType: 'daily', unit: 'count', target: 1 });

// Halves: 1.5 stays, 0.2 rounds to 0, 2.6 rounds to 2.5.
assert.strictEqual(a.timeReward, 1.5, 'half-minute reward kept');
assert.strictEqual(store.updateHabit(b.id, { timeReward: 0.2 }).timeReward, 0, '0.2 rounds to 0');
assert.strictEqual(store.updateHabit(a.id, { timeReward: 2.6 }).timeReward, 2.5, '2.6 rounds to 2.5');
store.updateHabit(a.id, { timeReward: 1.5 });

store.logHabit(a.id, 1);
assert.strictEqual(get(a.id).totalDone, 1);

// Archived: no longer logged, but still in the list the statistics read from.
store.archiveHabit(a.id, true);
assert.strictEqual(get(a.id).archived, true);
assert.strictEqual(store.logHabit(a.id, 1), null, 'archived habit cannot be logged');
assert.strictEqual(get(a.id).totalDone, 1, 'history kept for statistics');

// Restore: logs again, history continues.
store.archiveHabit(a.id, false);
assert.ok(store.logHabit(a.id, 1), 'restored habit logs again');
assert.strictEqual(get(a.id).totalDone, 2);

// Reorder: listed ids first, in order; unlisted (archived) keep their place after.
store.archiveHabit(b.id, true);
store.reorderHabits([c.id, a.id]);
assert.deepStrictEqual(ids(), [c.id, a.id, b.id], 'order saved');

// Duplicate and unknown ids are ignored; no habit is lost.
store.reorderHabits([a.id, a.id, 'missing']);
assert.deepStrictEqual(ids(), [a.id, c.id, b.id], 'duplicates and unknown ids ignored');

console.log('habit-archive-reorder: OK');
