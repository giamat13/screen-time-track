// MCP connector built into the app. Exposes (almost) everything the UI can read or
// change as MCP tools, with inline cards (MCP Apps). Stateless Streamable HTTP on
// 127.0.0.1 only; every request needs a random token (generated once, stored in
// userData/mcp-connection.txt). Deliberately NOT exposed: unlocking/approving a
// break lock, urgent release and Telegram credentials — the lock must not be
// bypassable by an AI session.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const log = require('./log');
const store = require('./store');
const { VIEW_URI, VIEW_MIME, VIEW_HTML } = require('./mcpView');

const HOST = '127.0.0.1';
const PORT = 47835;
const MAX_BODY = 256 * 1024;
const UI_META = { ui: { resourceUri: VIEW_URI }, 'ui/resourceUri': VIEW_URI };
const READ = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTROY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

let httpServer = null;
let ctx = null; // supplied by main.js: lazy accessors into the running app

// ---- helpers ---------------------------------------------------------------
const fmt = (sec) => {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${sec}s`;
};
const out = (text, data) => ({ content: [{ type: 'text', text }], ...(data ? { structuredContent: data } : {}) });
const fail = (text) => ({ content: [{ type: 'text', text: `⚠️ ${text}` }], isError: true });
const safe = (fn) => async (a) => {
  try { return await fn(a || {}); } catch (e) { log.warn('mcp.tool_failed', { err: e.message }); return fail(e.message); }
};
const redact = (s) => {
  const c = JSON.parse(JSON.stringify(s || {}));
  const t = c.breakReminder && c.breakReminder.telegram;
  if (t && t.botToken) t.botToken = '***redacted***';
  return c;
};
const call = (name, args) => ({ name, arguments: args || {} });

function tokenFile() { return path.join(path.dirname(store.DATA_FILE), 'mcp-connection.txt'); }
function loadToken() {
  const f = tokenFile();
  try {
    const m = /key=([a-f0-9]{32,})/.exec(fs.readFileSync(f, 'utf8'));
    if (m) return m[1];
  } catch (e) { /* first run */ }
  const token = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(f, `Screen Time MCP connector URL (keep secret):\nhttp://${HOST}:${PORT}/mcp?key=${token}\n`);
  } catch (e) { log.warn('mcp.token_write_failed', { err: e.message }); }
  return token;
}

// ---- tools -----------------------------------------------------------------
function buildServer() {
  const server = new McpServer({ name: 'screen-time', title: 'Screen Time', version: '1.0.0' });
  server.registerResource('card', VIEW_URI, { title: 'Screen Time card', description: 'Visual card for tool results.', mimeType: VIEW_MIME },
    async () => ({ contents: [{ uri: VIEW_URI, mimeType: VIEW_MIME, text: VIEW_HTML, _meta: { ui: { prefersBorder: false } } }] }));

  const tool = (name, title, description, inputSchema, annotations, handler, card = true) =>
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations }, ...(card ? { _meta: UI_META } : {}) }, safe(handler));

  const dayBars = (title, perDay) => ({
    kind: 'bars', icon: '📊', title, items: perDay.map((d) => ({ label: d.date, value: d.total, text: fmt(d.total) })),
  });

  // ----- read -----
  tool('get_status', '📡 Current status', 'Live state: tracking on/off, current app, idle seconds, lock and break-timer state. Use first to see what the user is doing now.',
    {}, READ, async () => {
      const s = ctx.getState();
      const br = ctx.breakStatus();
      return out(`Tracking: ${s.tracking ? 'on' : 'off'}; app: ${s.currentApp || 'none'}; locked: ${s.locked}; paused: ${s.paused}; break timer: ${JSON.stringify(br)}`, {
        kind: 'detail', icon: '📡', name: 'Screen Time status', subtitle: s.currentApp ? `Now in ${s.currentApp}` : 'No foreground app',
        badges: [s.tracking ? 'Tracking' : 'Tracking off', s.locked ? '🔒 Locked' : 'Unlocked', s.paused ? 'Paused' : 'Active'],
        rows: [['Break timer', br.isLocked ? 'locked' : br.isBeeping ? 'beeping' : br.nextCheckAt ? `next check ${new Date(br.nextCheckAt).toLocaleTimeString()}` : 'idle']],
      });
    });

  tool('get_dashboard', '📊 Usage dashboard', 'Usage totals and top apps for a range. range: Today, 7, 14 or 30 days; offset steps back whole windows; filter all/play/study.',
    { range: z.enum(['Today', '7', '14', '30']).default('Today').describe("e.g. '7'"), offset: z.number().int().min(0).max(52).default(0).describe('Windows back, 0 = current'),
      filter: z.enum(['all', 'play', 'study']).default('all') },
    READ, async ({ range = 'Today', offset = 0, filter = 'all' }) => {
      const d = ctx.computeDashboard(range, offset, filter);
      const text = `${range} (${d.rangeStart || '-'}..${d.rangeEnd || '-'}): total ${fmt(d.total)}, daily avg ${fmt(d.dailyAvg)}, top ${d.mostUsed}. Apps: ${d.topApplications.map((a) => `${a.name} ${fmt(a.sec)}`).join(', ') || 'none'}`;
      return out(text, {
        kind: 'bars', icon: '📊', title: `Screen time — ${range}`, sub: `Total ${fmt(d.total)} · avg ${fmt(d.dailyAvg)}/day · trend ${d.trend.pct}% vs yesterday`,
        items: d.topApplications.map((a) => ({ label: a.name, value: a.sec, text: fmt(a.sec) })),
      });
    });

  tool('get_weekly_report', '📅 Weekly report', 'Per-day totals for the last 7 days with goal-met flags and the previous week for comparison.',
    {}, READ, async () => {
      const w = store.weeklyReport();
      return out(`Week total ${fmt(w.total)} (prev ${fmt(w.prevWeekTotal)}). ` + w.days.map((d) => `${d.date}: ${fmt(d.total)}${d.goalMet === true ? ' ✓' : d.goalMet === false ? ' ✗' : ''}`).join('; '),
        dayBars(`Last 7 days — ${fmt(w.total)}`, w.days));
    });

  tool('get_settings', '⚙️ Settings', 'All app settings (Telegram token redacted).', {}, READ, async () => {
    const s = redact(store.getSettings());
    return out(JSON.stringify(s, null, 2), {
      kind: 'detail', icon: '⚙️', name: 'Settings', rows: Object.entries(s).filter(([, v]) => typeof v !== 'object' || v === null).map(([k, v]) => [k, String(v)]),
    });
  });

  tool('get_goals_and_limits', '🎯 Goals & limits', 'Per-app daily goals, the global daily limit, time-budget status and the time vault.', {}, READ, async () => {
    const goals = store.getGoals(), limit = store.getGlobalLimit(), budget = store.getTimeBudgetStatus(), vault = store.getVaultStatus();
    return out(JSON.stringify({ goals, limit, budget, vault }), {
      kind: 'detail', icon: '🎯', name: 'Goals & limits',
      rows: [['Global limit', limit ? fmt(limit) : 'off'], ['Time budget', budget.enabled ? 'enabled' : 'off'], ['Vault', fmt(vault.seconds)],
        ...Object.entries(goals).map(([app, sec]) => [`Goal: ${app}`, fmt(sec)])],
    });
  });

  tool('get_streaks', '🔥 Streaks', 'Current and best streak of days within goals, and remaining freezers.', {}, READ, async () => {
    const s = store.getStreaks();
    return out(`Streak ${s.current} (best ${s.best}), freezers ${s.freezers}`, {
      kind: 'detail', icon: '🔥', name: `${s.current}-day streak`, rows: [['Best', s.best], ['Freezers left', s.freezers]],
    });
  });

  tool('list_habits', '✅ Habits', 'All habits with today/this-week progress. Use ids from here for log/update/delete.', {}, READ, async () => {
    const hs = store.getHabits();
    return out(JSON.stringify(hs.map((h) => ({ id: h.id, name: h.name, target: h.target, unit: h.unit, freq: h.freqType }))), {
      kind: 'list', icon: '✅', title: 'Habits', items: hs.map((h) => ({ icon: h.emoji, title: h.archived ? h.name + ' (archived)' : h.name, sub: `${h.freqType}, target ${h.target} ${h.unit === 'custom' ? h.customUnit : h.unit}`, right: h.id.slice(0, 6) })),
    });
  });

  tool('list_reminders', '⏰ Reminders', 'All reminders (id, HH:MM time, message, enabled).', {}, READ, async () => {
    const rs = store.getReminders();
    return out(JSON.stringify(rs), { kind: 'list', icon: '⏰', title: 'Reminders', items: rs.map((r) => ({ icon: r.enabled === false ? '🔕' : '⏰', title: r.message, sub: r.id, right: r.time })) });
  });

  tool('get_forest', '🌳 Forest (focus)', 'Focus-timer state: live session, coins, trees, tasks, tags, distraction list.', {}, READ, async () => {
    const f = store.getForestData(), live = ctx.forestLive();
    return out(JSON.stringify({ live, coins: f.coins, trees: f.trees.length, tags: f.tags, tasks: f.tasks, species: f.selectedSpecies }), {
      kind: 'detail', icon: '🌳', name: 'Forest', subtitle: live ? 'Focus session running' : 'No session',
      rows: [['Coins', f.coins], ['Trees', f.trees.length], ['Species', f.selectedSpecies], ['Open tasks', f.tasks.filter((t) => !t.done).length], ['Tags', f.tags.join(', ')]],
    });
  });

  tool('get_not_me_log', '🙋 "Not me" log', 'Sessions logged while someone else used the computer.', {}, READ, async () => {
    const l = store.getOtherUsersLog();
    return out(JSON.stringify(l), { kind: 'list', icon: '🙋', title: 'Other users', items: l.map((e) => ({ title: e.name, sub: `${e.startedAt} → ${e.endedAt || 'now'}` })) });
  });

  // ----- write: settings & limits -----
  tool('update_settings', '⚙️ Change settings', 'Merge a partial settings object (e.g. {"idleThreshold":180}, {"breakReminder":{"enabled":true}}). Call get_settings first to see valid keys. Telegram credentials cannot be changed here.',
    { settings: z.record(z.any()).describe('Partial settings, e.g. {"tracking":false}') }, WRITE, async ({ settings }) => {
      const p = JSON.parse(JSON.stringify(settings || {}));
      if (p.breakReminder && p.breakReminder.telegram) return fail('Telegram settings cannot be changed through the connector.');
      const next = ctx.applySettings(p);
      return out(`Updated: ${Object.keys(p).join(', ')}`, { kind: 'detail', icon: '⚙️', name: 'Settings updated', rows: Object.keys(p).map((k) => [k, JSON.stringify(redact(next)[k])]) });
    });

  tool('set_tracking', '⏯️ Tracking on/off', 'Turn usage tracking on or off.', { on: z.boolean().describe('true = track') }, WRITE, async ({ on }) => {
    ctx.setTracking(on);
    return out(`Tracking ${on ? 'on' : 'off'}`, { kind: 'detail', icon: '⏯️', name: `Tracking ${on ? 'on' : 'off'}`, rows: [] });
  });

  tool('set_app_goal', '🎯 Set app goal', 'Daily goal for one app in minutes; 0 removes it.',
    { app: z.string().trim().min(1).max(100).describe("Friendly app name, e.g. 'Google Chrome'"), minutes: z.number().min(0).max(1440) }, WRITE, async ({ app, minutes }) => {
      const g = store.setGoal(app, minutes * 60);
      return out(`Goal for ${app}: ${minutes ? minutes + ' min' : 'removed'}`, { kind: 'detail', icon: '🎯', name: 'Goals', rows: Object.entries(g).map(([k, v]) => [k, fmt(v)]) });
    });

  tool('set_global_limit', '⛔ Set daily limit', 'Total daily screen-time cap in minutes across all apps; 0 turns it off.',
    { minutes: z.number().min(0).max(1440) }, WRITE, async ({ minutes }) => {
      (ctx.setGlobalLimit || store.setGlobalLimit)(minutes * 60);
      return out(`Global limit: ${minutes ? minutes + ' min' : 'off'}`, { kind: 'detail', icon: '⛔', name: 'Daily limit', rows: [['Limit', minutes ? `${minutes} min` : 'off']] });
    });

  tool('vault_move', '🏦 Vault deposit/withdraw', "Move time between today's budget and the long-term vault.",
    { direction: z.enum(['deposit', 'withdraw']), minutes: z.number().min(1).max(1440) }, WRITE, async ({ direction, minutes }) => {
      const r = direction === 'deposit'
        ? (ctx.depositToVault || store.depositToVault)(minutes * 60)
        : (ctx.withdrawFromVault || store.withdrawFromVault)(minutes * 60);
      return out(`${direction} ${minutes} min: ${JSON.stringify(r)}`, { kind: 'detail', icon: '🏦', name: `Vault ${direction}`, rows: [['Result', JSON.stringify(r)], ['Vault now', fmt(store.getVaultStatus().seconds)]] });
    });

  // ----- write: habits -----
  const habitShape = {
    name: z.string().trim().min(1).max(60), emoji: z.string().max(8).optional(), color: z.string().max(20).optional(),
    freqType: z.enum(['daily', 'weekly']).optional(), unit: z.enum(['count', 'minutes', 'custom']).optional(), customUnit: z.string().max(20).optional(),
    target: z.number().min(0).max(100000).optional(), timeReward: z.number().min(0).max(1440).optional().describe('Minutes of screen time earned per completion'),
  };
  tool('add_habit', '➕ Add habit', 'Create a habit.', habitShape, WRITE, async (h) => {
    const r = store.addHabit(h);
    return out(`Created habit ${r.name} (${r.id})`, { kind: 'detail', icon: r.emoji, name: r.name, subtitle: 'Habit created', rows: [['id', r.id], ['target', r.target], ['frequency', r.freqType]] });
  });
  tool('update_habit', '✏️ Edit habit', 'Change fields of an existing habit by id.', { id: z.string().min(1), ...Object.fromEntries(Object.entries(habitShape).map(([k, v]) => [k, v.optional()])) }, WRITE, async ({ id, ...p }) => {
    const r = store.updateHabit(id, p);
    if (!r) return fail(`No habit with id ${id}. Use list_habits.`);
    return out(`Updated ${r.name}`, { kind: 'detail', icon: r.emoji, name: r.name, subtitle: 'Habit updated', rows: [['target', r.target], ['frequency', r.freqType]] });
  });
  tool('log_habit', '📝 Log habit', 'Add progress to a habit (negative amount undoes today). Optional past date/time.',
    { id: z.string().min(1), amount: z.number().min(-1000).max(100000).default(1), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD'), time: z.string().regex(/^\d{2}:\d{2}$/).optional() }, WRITE, async ({ id, amount = 1, date, time }) => {
      const r = (ctx.logHabit || store.logHabit)(id, amount, date ? { date, time } : null);
      if (!r) return fail(`No habit with id ${id}. Use list_habits.`);
      return out(`Logged ${amount} to ${r.name}`, { kind: 'detail', icon: r.emoji, name: r.name, subtitle: `Logged ${amount}`, rows: [['target', r.target]] });
    });
  tool('delete_habit', '🗑️ Delete habit', 'Permanently delete a habit and its history.', { id: z.string().min(1) }, DESTROY, async ({ id }) => {
    store.deleteHabit(id); return out(`Deleted habit ${id}`, { kind: 'detail', icon: '🗑️', name: 'Habit deleted', rows: [['id', id]] });
  });

  // ----- write: reminders -----
  tool('set_reminder', '⏰ Add/edit reminder', 'Create a reminder (omit id) or edit one (pass id). Time is 24h HH:MM.',
    { id: z.string().optional(), time: z.string().regex(/^\d{2}:\d{2}$/).describe("e.g. '21:30'"), message: z.string().trim().min(1).max(200), enabled: z.boolean().default(true) }, WRITE, async ({ id, time, message, enabled = true }) => {
      const r = { id: id || Date.now().toString(36) + Math.random().toString(36).slice(2, 6), time, message, enabled };
      store.setReminder(r);
      return out(`Saved reminder ${r.id} at ${time}`, { kind: 'detail', icon: '⏰', name: message, subtitle: 'Reminder saved', rows: [['time', time], ['enabled', enabled], ['id', r.id]] });
    });
  tool('delete_reminder', '🗑️ Delete reminder', 'Delete a reminder by id.', { id: z.string().min(1) }, DESTROY, async ({ id }) => {
    store.deleteReminder(id); return out(`Deleted reminder ${id}`, { kind: 'detail', icon: '🗑️', name: 'Reminder deleted', rows: [['id', id]] });
  });

  // ----- write: breaks, not-me, session -----
  tool('force_break_prompt', '☕ Trigger break prompt', 'Show the break prompt now (the user still has to respond; this does not lock or unlock anything by itself).', {}, WRITE, async () => {
    ctx.forceBreak(); return out('Break prompt shown', { kind: 'detail', icon: '☕', name: 'Break prompt shown', rows: [] });
  });
  tool('not_me', '🙋 "Not me" mode', 'Start or end a session where someone else uses the computer (their time is not counted).',
    { action: z.enum(['start', 'end']), name: z.string().max(40).optional() }, WRITE, async ({ action, name }) => {
      if (action === 'start') {
        const e = store.startOtherUser(name);
        ctx.applySettings({ notMe: true });
        return out(`Started for ${e.name}`, { kind: 'detail', icon: '🙋', name: 'Not-me started', rows: [['who', e.name]] });
      }
      store.endOtherUser();
      ctx.applySettings({ notMe: false });
      return out('Ended', { kind: 'detail', icon: '🙋', name: 'Not-me ended', rows: [] });
    });
  tool('reset_session', '🔄 Reset session', 'Reset the current tracker session counter.', {}, WRITE, async () => {
    ctx.resetSession(); return out('Session reset', { kind: 'detail', icon: '🔄', name: 'Session reset', rows: [] });
  });

  // ----- write: forest -----
  tool('forest_control', '🌳 Focus session control', 'Start/pause/resume/finish/giveup the focus (Forest) session. For start pass minutes, tag and taskId optionally.',
    { action: z.enum(['start', 'pause', 'resume', 'finish', 'giveup']), minutes: z.number().min(1).max(600).optional(), tag: z.string().max(40).optional(), taskId: z.string().optional() }, WRITE, async ({ action, minutes, tag, taskId }) => {
      const f = ctx.forest();
      const r = action === 'start' ? f.start({ mode: minutes ? 'timer' : 'stopwatch', plannedSec: minutes ? minutes * 60 : 0, tag, taskId }) : f[action]();
      return out(`Forest ${action}: ${JSON.stringify(r && r.ok !== undefined ? { ok: r.ok } : 'done')}`, { kind: 'detail', icon: '🌳', name: `Focus: ${action}`, rows: [['live', ctx.forestLive() ? 'running' : 'none']] });
    });
  tool('forest_tasks', '📋 Focus tasks', 'Add, toggle done, or delete a focus task.',
    { action: z.enum(['add', 'toggle', 'delete']), title: z.string().max(120).optional(), id: z.string().optional() }, WRITE, async ({ action, title, id }) => {
      if (action === 'add') { if (!title) return fail('title required'); store.forestAddTask(title); }
      else if (!id) return fail('id required (see get_forest)');
      else if (action === 'toggle') ctx.toggleForestTask(id); else store.forestDeleteTask(id);
      const tasks = store.getForestData().tasks;
      return out(`${action} ok`, { kind: 'list', icon: '📋', title: 'Focus tasks', items: tasks.map((t) => ({ icon: t.done ? '✅' : '⬜', title: t.title, sub: t.id, call: call('forest_tasks', { action: 'toggle', id: t.id }) })) });
    });
  tool('forest_settings', '🌳 Forest options', 'Set selected species, tags, distraction list or pause/warning options.',
    { selectSpecies: z.string().optional(), tags: z.array(z.string().max(40)).max(30).optional(), distractions: z.object({ mode: z.enum(['blocklist', 'allowlist']).optional(), apps: z.array(z.string().max(100)).max(200).optional() }).optional(),
      settings: z.object({ allowPause: z.boolean().optional(), warningSec: z.number().min(0).max(120).optional() }).optional() }, WRITE, async (a) => {
      if (a.selectSpecies) store.forestSelectSpecies(a.selectSpecies);
      if (a.tags) store.forestSetTags(a.tags);
      if (a.distractions) store.forestSetDistractions(a.distractions);
      if (a.settings) store.forestSetSettings(a.settings);
      return out('Forest options updated', { kind: 'detail', icon: '🌳', name: 'Forest options updated', rows: Object.keys(a).map((k) => [k, JSON.stringify(a[k])]) });
    });

  return server;
}

// ---- HTTP ------------------------------------------------------------------
function start(context) {
  if (httpServer) return;
  ctx = context;
  const token = loadToken();
  httpServer = http.createServer(async (req, res) => {
    const send = (code, body, extra) => { res.writeHead(code, { 'Content-Type': 'application/json', ...extra }); res.end(JSON.stringify(body)); };
    try {
      // DNS-rebinding / browser-origin guard: only loopback hosts, and no cross-origin browsers at all.
      const host = String(req.headers.host || '').split(':')[0];
      if (host !== '127.0.0.1' && host !== 'localhost') return send(403, { error: 'bad host' });
      if (req.headers.origin) return send(403, { error: 'browser origins not allowed' });
      const u = new URL(req.url, `http://${HOST}`);
      if (u.pathname !== '/mcp') return send(404, { error: 'not found' });
      const auth = String(req.headers.authorization || '');
      const given = u.searchParams.get('key') || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
      const a = Buffer.from(given), b = Buffer.from(token);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return send(401, { error: 'unauthorized' });
      if (req.method !== 'POST') return send(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Use POST (stateless server).' }, id: null }, { Allow: 'POST' });

      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, { error: 'too large' }); chunks.push(c); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log.error('mcp.request_failed', { err: e.message });
      if (!res.headersSent) send(500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  httpServer.on('error', (e) => log.error('mcp.server_error', { err: e.message, code: e.code, port: PORT }));
  httpServer.listen(PORT, HOST, () => log.info('mcp.listening', { host: HOST, port: PORT }));
}

function stop() {
  if (httpServer) { try { httpServer.close(); } catch (e) { /* ignore */ } httpServer = null; }
}

module.exports = { start, stop, PORT, buildServer, _setCtx: (c) => { ctx = c; } };
