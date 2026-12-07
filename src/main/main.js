const { app, BrowserWindow, Tray, Menu, ipcMain, powerMonitor, nativeImage, Notification, globalShortcut, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const isDev = process.argv.includes('--dev');
const startHidden = process.argv.includes('--hidden');
const FLAVOR = isDev ? 'dev' : 'regular';

// Dev and the installed build use separate userData dirs, so nothing normally
// tells one that the other is alive. Both share one Telegram bot token, and
// Telegram allows only one live getUpdates poller per token — so if both
// happen to be running (e.g. the installed build auto-launched hidden in the
// tray while dev is opened for testing), only one of them ever gets messages,
// and it looks like a mystery. This tiny shared marker (in the common AppData
// folder, above either userData dir) lets each flavor see the other and name
// it in the conflict notification instead of leaving it a guessing game.
const INSTANCES_FILE = path.join(app.getPath('appData'), 'screen-time-track-instances.json');

function registerInstance() {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(INSTANCES_FILE, 'utf8')); } catch (e) { /* missing/corrupt is fine */ }
  all[FLAVOR] = { pid: process.pid, hidden: startHidden };
  try { fs.writeFileSync(INSTANCES_FILE, JSON.stringify(all)); } catch (e) { /* best effort */ }
}

function unregisterInstance() {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(INSTANCES_FILE, 'utf8')); } catch (e) { return; }
  if (all[FLAVOR] && all[FLAVOR].pid === process.pid) delete all[FLAVOR];
  try { fs.writeFileSync(INSTANCES_FILE, JSON.stringify(all)); } catch (e) { /* best effort */ }
}

// Which *other* flavor is actually alive right now, if any — used to name the
// culprit in the Telegram conflict notification.
function otherRunningInstance() {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(INSTANCES_FILE, 'utf8')); } catch (e) { return null; }
  const other = FLAVOR === 'dev' ? 'regular' : 'dev';
  const entry = all[other];
  if (!entry || !entry.pid) return null;
  try { process.kill(entry.pid, 0); } catch (e) { return null; } // not alive
  return entry;
}

// Dev runs against a separate userData dir so it has its own single-instance
// lock and data file — that way F5 always launches the dev source independently
// of an installed "Screen Time" build (which otherwise holds the lock and makes
// the dev instance quit and refocus the installed app). Must run before any
// module (store.js) binds a path under userData, and before the lock request.
if (isDev) {
  app.setPath('userData', path.join(app.getPath('appData'), 'screen-time-track-dev'));
}

const log = require('./log');
const store = require('./store');
const { Tracker } = require('./tracker');
const browserBridge = require('./browserBridge');
const localApi = require('./localApi');
const mcpServer = require('./mcpServer');
const activityWatch = require('./activityWatch');
const { BreakReminder } = require('./breakReminder');
const { TimeBudget } = require('./timeBudget');
const { TelegramBot } = require('./telegram');
const { settingChangeMessages, timeAddedMessage, habitRewardMessage, shouldNotifyComputerUnlocked, computerUnlockedMessage } = require('./watcherNotifications');
const taskmgrBlock = require('./taskmgrBlock');
const { createForestEngine, SPECIES: FOREST_SPECIES, ACHIEVEMENTS: FOREST_ACHIEVEMENTS } = require('./forest');

let win = null;
let tray = null;
let tracker = null;
let forest = null;
let forestTicker = null;
let breakReminder = null;
let timeBudget = null;
let telegram = null;
let lockWin = null;
let lockRefocus = null;
let isQuitting = false;
let locked = false;
let suspended = false;
let reminderScheduler = null;
const remindersFired = new Set();

const ASSETS = path.join(__dirname, '..', '..', 'assets');

// ---- crash / exit instrumentation -----------------------------------------
// Anything that kills the process without reaching before-quit leaves the data
// file exactly as durable as the last fsync. These handlers make the difference
// between "it just died" and a named cause in the log.
process.on('uncaughtException', (err) => {
  log.error('process.uncaughtException', { err: err && err.message, stack: err && err.stack });
  // Flush, but deliberately do NOT clear running.flag: an uncaught exception
  // leaves the process in an undefined state, and the next start should say so
  // rather than reporting a clean exit.
  try { store.flush(); } catch (e) { /* best effort */ }
});
process.on('unhandledRejection', (reason) => {
  log.error('process.unhandledRejection', {
    reason: reason && (reason.message || String(reason)),
    stack: reason && reason.stack,
  });
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      log.warn('process.signal', { sig, note: 'external kill — flushing before exit' });
      try { store.flush(); } catch (e) { /* best effort */ }
      log.sessionEnd(sig);
      app.quit();
    });
  } catch (e) { /* signal not supported on this platform */ }
}
process.on('exit', (code) => log.info('process.exit', { code }));

// ---- single instance ------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  log.warn('app.single_instance_lock_lost', {
    exe: process.execPath, flavor: FLAVOR,
    note: 'another copy of this flavor is already running — quitting immediately',
  });
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    log.info('app.second_instance', { argv });
    showWindow();
  });
  bootstrap();
}

function bootstrap() {
  app.whenReady().then(() => {
    // First line of every run: who we are, and whether the last run died badly.
    // The previous-run verdict is what identifies a power loss as a power loss
    // instead of sending the next investigation after a phantom app bug.
    const unclean = log.sessionStart({
      flavor: FLAVOR,
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      exe: process.execPath,
      argv: process.argv.slice(1).join(' '),
      userData: app.getPath('userData'),
      startHidden,
      wasOpenedAtLogin: app.getLoginItemSettings().wasOpenedAtLogin,
      uptimeBeforeStartSec: Math.round(require('os').uptime()),
    });
    if (unclean) {
      // os.uptime() near the app's start means the machine itself rebooted, which
      // separates "Electron crashed" from "the power went out".
      log.error('app.unclean_previous_run', {
        systemUptimeSec: Math.round(require('os').uptime()),
        likelyCause: require('os').uptime() < 600
          ? 'machine rebooted recently — power loss or forced restart is the prime suspect'
          : 'machine has been up a while — the app process itself died',
      });
    }
    store.load();
    if (store.isReadOnly()) {
      // Existing data on disk we couldn't read. Saving is disabled so we don't
      // overwrite it — tell the user rather than silently dropping today's tracking.
      dialog.showErrorBox(
        'Screen Time — not saving',
        'Saving is disabled to protect your existing data: either it could not be ' +
        'read, or another copy of Screen Time is already running and owns it ' +
        '(check for an installed copy in the tray).\n\nTime will not be recorded ' +
        `until that is resolved. Dated backups are in:\n${path.join(app.getPath('userData'), 'backups')}`
      );
    }
    registerInstance();
    // Defensive: if a previous run crashed while locked, this undoes a
    // leftover DisableTaskMgr so the user is never permanently locked out.
    taskmgrBlock.unblock();
    createWindow();
    createTray();
    setupPowerEvents();
    setupIpc();
    applyAutoLaunch(store.getSettings().autoLaunch);
    browserBridge.start();
    localApi.start(
      () => {
        const settings = store.getSettings();
        const idleSeconds = Math.round(powerMonitor.getSystemIdleTime());
        const idleThreshold = settings.idleThreshold || 120;
        return {
          present: !settings.studyMode && idleSeconds < idleThreshold,
          idleSeconds,
          idleThreshold,
          tracking: settings.tracking,
          locked,
          currentApp: tracker ? tracker.getStatus().currentApp : null,
          timestamp: Date.now(),
        };
      },
      () => store.getToday()
    );
    startTracker();
    startForest();
    startBreakReminder();
    startTimeBudget();
    startTelegram();
    startReminderScheduler();
    startActivityWatchSync();

    if (startHidden || (store.getSettings().minimizeToTray && app.getLoginItemSettings().wasOpenedAtLogin)) {
      if (win) win.hide();
    }
  });

  app.on('window-all-closed', (e) => {
    // keep running in tray; do not quit
  });

  app.on('render-process-gone', (e, wc, details) => {
    log.error('app.render_process_gone', { reason: details.reason, exitCode: details.exitCode });
  });
  app.on('child-process-gone', (e, details) => {
    log.error('app.child_process_gone', {
      type: details.type, name: details.name, reason: details.reason, exitCode: details.exitCode,
    });
  });

  app.on('before-quit', () => {
    log.info('app.before_quit', { locked, suspended, tracking: store.getSettings().tracking });
    isQuitting = true;
    unregisterInstance();
    if (forestTicker) clearInterval(forestTicker);
    if (tracker) tracker.stop();
    if (breakReminder) breakReminder.stop();
    if (telegram) telegram.stop();
    try { globalShortcut.unregisterAll(); } catch (e) { /* ignore */ }
    taskmgrBlock.unblock(); // never quit while leaving Task Manager blocked
    if (reminderScheduler) clearInterval(reminderScheduler);
    if (awTimer) clearInterval(awTimer);
    browserBridge.stop();
    localApi.stop();
    mcpServer.stop();
    store.flush();
    store.releaseOwnership(); // let the next instance take over immediately
    log.sessionEnd('before-quit'); // clears running.flag => next start reads "clean"
  });
}

// ---- ActivityWatch import (read-only; see activityWatch.js) -----------------
let awTimer = null;
function startActivityWatchSync() {
  const run = () => activityWatch.sync(store); // never throws; the next tracker tick refreshes the UI
  setTimeout(run, 15000); // let the tracker settle first
  awTimer = setInterval(run, 60 * 60 * 1000);
}

// ---- window ---------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    show: !startHidden,
    frame: false,
    backgroundColor: '#0b0c10',
    icon: path.join(ASSETS, 'icon.png'),
    title: 'Screen Time',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.on('close', (e) => {
    if (!isQuitting && store.getSettings().minimizeToTray) {
      e.preventDefault();
      win.hide();
    }
  });

  // When the user enters the app, surface a pending break alarm as the prompt.
  win.on('focus', presentBreakPromptIfRinging);
  win.on('show', presentBreakPromptIfRinging);

  if (isDev) win.webContents.openDevTools({ mode: 'detach' });
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// If a break alarm is ringing, show the in-app prompt — but only once the user is
// actually looking at the app (window visible & focused). The beep alone fires in
// the background; the popup waits until you "enter" the app.
function presentBreakPromptIfRinging() {
  if (!breakReminder || !win || win.isDestroyed()) return;
  if (!win.isVisible() || !win.isFocused()) return;
  const st = breakReminder.getStatus();
  if (st.isBeeping) win.webContents.send('break-prompt', st);
}

// ---- tray -----------------------------------------------------------------
function trayImage() {
  const img = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));
  return img.isEmpty() ? nativeImage.createFromPath(path.join(ASSETS, 'icon.png')) : img;
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip('Screen Time');
  refreshTrayMenu();
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
}

function refreshTrayMenu() {
  if (!tray) return;
  const tracking = store.getSettings().tracking;
  const menu = Menu.buildFromTemplate([
    { label: 'Open Screen Time', click: () => showWindow() },
    { type: 'separator' },
    {
      label: 'Tracking',
      type: 'checkbox',
      checked: tracking,
      click: () => setTracking(!tracking)
    },
    { type: 'separator' },
    { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(tracking ? 'Screen Time — tracking' : 'Screen Time — paused');
}

// ---- power / idle events --------------------------------------------------
function setupPowerEvents() {
  // Every one of these is a moment the machine might not come back from, so each
  // one flushes first and is logged. 'shutdown' is the only clean warning Windows
  // ever gives us that the power is about to go away.
  powerMonitor.on('lock-screen', () => { locked = true; log.info('power.lock_screen', {}); store.flush(); });
  powerMonitor.on('unlock-screen', () => { locked = false; log.info('power.unlock_screen', {}); });
  powerMonitor.on('suspend', () => {
    suspended = true;
    log.warn('power.suspend', { note: 'flushing — the machine may not come back' });
    store.flush();
  });
  powerMonitor.on('resume', () => {
    suspended = false;
    log.info('power.resume', { systemUptimeSec: Math.round(require('os').uptime()) });
  });
  powerMonitor.on('shutdown', () => {
    log.warn('power.shutdown', { note: 'OS is shutting down — final flush' });
    store.flush();
    log.sessionEnd('power-shutdown');
  });
  powerMonitor.on('on-battery', () => log.warn('power.on_battery', { note: 'unplugged — an abrupt power loss is now possible' }));
  powerMonitor.on('on-ac', () => log.info('power.on_ac', {}));
}

// ---- tracker --------------------------------------------------------------
// `locked` is the OS lock screen; lockWin is any of our own kiosk locks (break,
// budget, approve-short) — during either, the only thing on screen is the lock,
// so nothing may be counted (the lock window itself included).
function isPaused() {
  return !store.getSettings().tracking || store.getSettings().notMe || locked || suspended
    || !!(lockWin && !lockWin.isDestroyed());
}

function startBreakReminder() {
  breakReminder = new BreakReminder({
    isDev,
    logger: log,
    getSettings: () => store.getSettings(),
    getInCall: () => !!(tracker && tracker.inCall),
    powerMonitor,
    onPrompt: () => {
      // Don't steal focus — just beep. If the user already happens to be in the
      // app, show the prompt now; otherwise it appears when they next focus it.
      presentBreakPromptIfRinging();
    },
    showLock: (state) => showLock(state, 'break'),
    updateLock: (state) => updateLock(state, 'break'),
    hideLock: () => hideLock('break'),
    sendTelegram: (text) => { if (telegram) telegram.sendToAll(text); },
    onUnlock: (reason) => {
      // The budget lock can outlive a break lock (and vice versa). Only announce
      // that the computer opened when the other lock system is also clear.
      if (shouldNotifyComputerUnlocked(reason) && !(timeBudget && timeBudget.isLocked())) {
        notifyWatchers(computerUnlockedMessage('break', reason));
      }
    },
    notify: (title, body) => { try { new Notification({ title, body }).show(); } catch (e) { /* headless */ } },
    persistLock: (state) => store.saveLockState(state),
    clearLock: () => store.clearLockState(),
    store,
  });
  breakReminder.start();

  // If a break lock was still in force when we last exited — a crash, a normal
  // quit, or a full power-off — re-engage it now. The break's end time is
  // absolute, so a reboot can't be used to skip it; you only get out early if
  // the whole break already elapsed while the machine was off.
  const savedLock = store.readLockState();
  if (savedLock) breakReminder.resumeLock(savedLock);
}

function startTimeBudget() {
  timeBudget = new TimeBudget({
    isDev,
    logger: log,
    getSettings: () => store.getSettings(),
    store,
    showLock: (state) => showLock(state, 'budget'),
    updateLock: (state) => updateLock(state, 'budget'),
    hideLock: () => hideLock('budget'),
    onUnlock: (reason) => {
      if (shouldNotifyComputerUnlocked(reason) && !(breakReminder && breakReminder.getStatus().isLocked)) {
        notifyWatchers(computerUnlockedMessage('budget', reason));
      }
    },
    notify: (title, body) => { try { new Notification({ title, body }).show(); } catch (e) { /* headless */ } },
  });
}

function telegramEnabled() {
  return !!((store.getSettings().breakReminder || {}).telegram || {}).enabled;
}

// All event notifications pass through one gate: the bot must be configured
// and watcher alerts enabled. Delivery failures are logged, never thrown into
// the tracking/lock state machines.
function notifyWatchers(message) {
  if (!message || !telegram || !telegramEnabled()) return Promise.resolve({ ok: false, error: 'Telegram alerts disabled' });
  return telegram.sendToAll(message).then((result) => {
    if (!result || !result.ok) log.warn('telegram.event_delivery_failed', { error: result && result.error });
    return result;
  }).catch((err) => {
    log.warn('telegram.event_delivery_failed', { error: err && err.message });
    return { ok: false, error: (err && err.message) || 'send failed' };
  });
}

function notifySettingChanges(before, after) {
  for (const message of settingChangeMessages(before, after)) notifyWatchers(message);
}

function notifyHabitTimeReward(habit, amount, when, target = 'budget') {
  if (!habit || !(Number(habit.timeReward) > 0) || !(Number(amount) > 0)) return 0;
  const entryDate = when && when.date ? String(when.date) : store.dateKey();
  if (entryDate !== store.dateKey()) return 0; // backdated entries do not add to today's allowance
  const normalizedAmount = Math.round(Number(amount) * 100) / 100;
  const minutes = store.timeRewardMinutesFor(habit, normalizedAmount);
  if (minutes > 0) {
    const message = habitRewardMessage(habit, minutes, target);
    if (message) notifyWatchers(message);
  }
  return minutes;
}

// /h from Telegram: log progress on a habit, or list the habits when none matches.
function handleTelegramHabit({ index, query, amount, reply }) {
  const habits = store.getHabits().filter((h) => !h.archived);
  const q = (query || '').toLowerCase();
  const matches = index ? habits.filter((_, i) => i === index - 1)
    : q ? habits.filter((h) => h.name.toLowerCase().includes(q)) : [];
  if (matches.length !== 1) {
    if (!habits.length) return reply('No habits yet. Add one in the Screen Time app.');
    const list = (q && matches.length ? matches : habits).map((h) => {
      const i = habits.indexOf(h) + 1;
      return `/h${i} ${h.emoji || ''} ${h.name} (${h.periodCount}/${h.periodTarget})`;
    });
    return reply(`${q && !matches.length ? `No habit matches "${query}". ` : ''}Tap one to log it:\n${list.join('\n')}\n\nAmount: /h2 3`);
  }
  const habit = matches[0];
  const result = store.logHabit(habit.id, amount);
  if (!result) return reply('Could not log that habit.');
  notifyHabitTimeReward(habit, amount, null);
  if (timeBudget) timeBudget.check();
  reply(`✅ ${result.emoji || ''} ${result.name}: ${result.periodCount}/${result.periodTarget}`);
}

function startTelegram() {
  telegram = new TelegramBot({
    logger: log,
    getConfig: () => (store.getSettings().breakReminder || {}).telegram || {},
    onMessage: (msg) => {
      // The bot keeps polling whenever a token is set, but it only exerts power
      // (veto/lock) when Telegram is actually enabled.
      if (!telegramEnabled()) return;
      // A veto from a watcher re-locks / re-beeps based on how fast it arrived.
      if (msg && msg.negative && breakReminder) breakReminder.onTelegramVeto();
    },
    onCommand: (cmd, payload) => {
      if (!telegramEnabled()) return;
      // /lock does exactly what a break reminder firing does — except a
      // watcher's forced lock can't be waved off with "approve me".
      if (cmd === 'lock' && breakReminder) {
        breakReminder.forcePrompt(false);
        presentBreakPromptIfRinging();
      }
      if (cmd === 'habit' && payload) handleTelegramHabit(payload);
    },
    // Persist a learned @username -> chat id so a watcher added by @username in
    // the app can still be reached (Telegram needs the numeric id to send).
    onLearnUser: (username, id) => {
      const tg = (store.getSettings().breakReminder || {}).telegram || {};
      const known = Object.assign({}, tg.knownUsers);
      if (known[username] === String(id)) return;
      known[username] = String(id);
      store.setSettings({ breakReminder: { telegram: { knownUsers: known } } });
    },
    // Telegram allows only one active getUpdates poller per bot token. Dev and
    // the installed build share one token, so if both happen to be running,
    // whichever isn't holding the connection gets nothing (e.g. /cancel silently
    // does nothing there). Name the culprit using the shared instance registry.
    onConflict: () => {
      const other = otherRunningInstance();
      const body = other
        ? `The ${other.hidden ? 'hidden, ' : ''}${FLAVOR === 'dev' ? 'regular (installed)' : 'dev'} copy of Screen Time (PID ${other.pid}) is already using this Telegram bot, so this copy gets no messages. Quit that one from its tray icon if you want Telegram to work here instead.`
        : 'Another running copy of this app is using the same bot token, so this one gets no messages.';
      try { new Notification({ title: 'Telegram bot conflict', body }).show(); } catch (e) { /* headless */ }
    },
  });
  telegram.refresh();
}

// Deliver the one-time "here's what this bot does" message the first time the
// watcher list is configured with a working token + at least one chat.
function maybeSendTelegramIntro() {
  const tg = (store.getSettings().breakReminder || {}).telegram || {};
  if (!tg.enabled || !tg.botToken || !(tg.chatIds || []).length || tg.introSent) return;
  if (!telegram) return;
  const intro =
    '👋 You were added as a Screen Time watcher.\n\n' +
    'When this person presses "approve me to keep playing", you\'ll get a message here. ' +
    'If they should NOT keep playing, reply /cancel — or a keyword like "no" or "stop". ' +
    'The faster you reply, the harder it locks their computer back.\n\n' +
    'You can also send /lock at any time to make them take a break now.';
  telegram.sendToAll(intro).then((r) => {
    if (r && r.ok) store.setSettings({ breakReminder: { telegram: { introSent: true } } });
  });
}

// ---- fullscreen kiosk lock -------------------------------------------------
// Best-effort inescapable lock: fullscreen kiosk window pinned above everything,
// re-grabbing focus, with common escape shortcuts swallowed. Note: the Windows
// Secure Attention Sequence (Ctrl+Alt+Del) cannot be blocked from user space
// without a kernel driver — everything else here is defence-in-depth.
const LOCK_SHORTCUTS = [
  'Alt+F4', 'Alt+Tab', 'Alt+Shift+Tab', 'Super', 'CommandOrControl+W',
  'CommandOrControl+Shift+W', 'CommandOrControl+Esc', 'Alt+Esc', 'Alt+Space',
  'CommandOrControl+Shift+Esc', 'CommandOrControl+Tab', 'CommandOrControl+Shift+Tab',
  'F11',
];

function registerLockShortcuts() {
  for (const acc of LOCK_SHORTCUTS) {
    try { globalShortcut.register(acc, () => {}); } catch (e) { /* not all combos are registerable */ }
  }
}

function unregisterLockShortcuts() {
  for (const acc of LOCK_SHORTCUTS) {
    try { globalShortcut.unregister(acc); } catch (e) { /* ignore */ }
  }
}

// One kiosk window, two systems that can lock it: the break reminder and the
// time budget. Without an owner they both push their own state into it, so a
// break lock ends up rendering "screen time is up" (and vice versa). The break
// wins — it has a real countdown that must not be hijacked mid-break — and the
// loser keeps its own locked state, taking the window over when the break lifts.
let lockOwner = null;
let urgentBreakTimer = null; // brings the break alarm back after a timed urgent unlock // 'break' | 'budget'

function ownerLockState(sys) {
  if (sys === 'break') return breakReminder && breakReminder.getStatus().isLocked ? breakReminder.getLockState() : null;
  if (sys === 'budget') return timeBudget && timeBudget.isLocked() ? timeBudget.getLockState() : null;
  return null;
}

function showLock(state, sys = 'break') {
  if (lockOwner && lockOwner !== sys && lockOwner === 'break' && ownerLockState('break')) return; // break outranks budget
  taskmgrBlock.block();
  lockOwner = sys;
  if (lockWin && !lockWin.isDestroyed()) { updateLock(state, sys); return; }
  lockWin = new BrowserWindow({
    fullscreen: true,
    kiosk: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    closable: false,
    minimizable: false,
    maximizable: false,
    movable: false,
    resizable: false,
    backgroundColor: '#07080c',
    icon: path.join(ASSETS, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  lockWin.setAlwaysOnTop(true, 'screen-saver');
  try { lockWin.setVisibleOnAllWorkspaces(true); } catch (e) { /* platform */ }
  lockWin.loadFile(path.join(__dirname, '..', 'renderer', 'lock.html'));

  // Refuse to close while a lock is actually in force.
  lockWin.on('close', (e) => {
    const stillLocked = (breakReminder && breakReminder.getStatus().isLocked) || (timeBudget && timeBudget.isLocked());
    if (stillLocked) e.preventDefault();
  });

  // Swallow modifier-driven escapes inside the window itself.
  lockWin.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.alt || input.meta) { e.preventDefault(); return; }
    if (['F4', 'Escape', 'Tab', 'F11', 'Meta'].includes(input.key)) e.preventDefault();
  });

  registerLockShortcuts();

  // Keep re-asserting focus + top-most so nothing can sit in front of the lock.
  if (lockRefocus) clearInterval(lockRefocus);
  lockRefocus = setInterval(() => {
    if (!lockWin || lockWin.isDestroyed()) return;
    lockWin.setAlwaysOnTop(true, 'screen-saver');
    if (!lockWin.isFocused()) { try { lockWin.show(); lockWin.focus(); } catch (e) { /* ignore */ } }
  }, 700);
}

function updateLock(state, sys = 'break') {
  // The other system owns the screen — unless it isn't actually locked anymore,
  // in which case a stale owner must not freeze the screen on dead state.
  if (lockOwner && lockOwner !== sys) {
    if (ownerLockState(lockOwner)) return;
    lockOwner = sys;
  }
  if (lockWin && !lockWin.isDestroyed()) lockWin.webContents.send('lock:tick', state);
}

function hideLock(sys = null) {
  // Only the owner can take the window down, and only if nothing else is still
  // locked — otherwise hand the screen over to whoever is.
  if (sys && lockOwner && lockOwner !== sys) return;
  const other = ownerLockState(sys === 'break' ? 'budget' : 'break');
  if (sys && other) {
    lockOwner = sys === 'break' ? 'budget' : 'break';
    updateLock(other, lockOwner);
    return;
  }
  lockOwner = null;
  taskmgrBlock.unblock();
  unregisterLockShortcuts();
  if (lockRefocus) { clearInterval(lockRefocus); lockRefocus = null; }
  if (lockWin && !lockWin.isDestroyed()) {
    const w = lockWin;
    lockWin = null;
    try { w.setClosable(true); } catch (e) { /* ignore */ }
    try { w.destroy(); } catch (e) { /* ignore */ }
  } else {
    lockWin = null;
  }
}

function startTracker() {
  tracker = new Tracker({
    store,
    getPaused: isPaused,
    getBrowserState: () => browserBridge.getState(),
    onTick: (payload) => {
      if (forest && payload && payload.currentApp) forest.onForegroundApp(payload.currentApp);
      if (timeBudget) timeBudget.check();
      // budget rides along so the dashboard hero can show play-time / max + bonus live
      if (win && !win.isDestroyed()) {
        win.webContents.send('tick', { ...payload, budget: store.getTimeBudgetStatus(), studySeconds: store.getToday().study || 0 });
      }
    }
  });
  tracker.start();
}

// ---- forest focus sessions -------------------------------------------------
function startForest() {
  forest = createForestEngine({
    store,
    notify: (title, body) => {
      try { new Notification({ title, body }).show(); } catch (e) { /* headless */ }
    },
    sendEvent: (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    }
  });
  // A leftover snapshot means the app was killed mid-session — that tree died.
  const crashed = forest.recoverCrashed();
  if (crashed) {
    try { new Notification({ title: 'Your tree died 🥀', body: 'The app closed during your focus session.' }).show(); } catch (e) { /* ignore */ }
  }
  forestTicker = setInterval(() => forest.tick(), 1000);
}

function setTracking(on) {
  const before = store.getSettings();
  const after = store.setSettings({ tracking: !!on });
  notifySettingChanges(before, after);
  refreshTrayMenu();
  if (win && !win.isDestroyed()) win.webContents.send('tracking-changed', { tracking: !!on });
}

function applyAutoLaunch(enabled) {
  if (isDev) return; // don't register during development
  try {
    const opts = { openAtLogin: !!enabled };
    if (app.isPackaged) {
      opts.args = ['--hidden'];
    } else {
      // running unpackaged: point the login item at THIS app, not bare electron
      opts.path = process.execPath;
      opts.args = [path.resolve(process.argv[1] || app.getAppPath()), '--hidden'];
    }
    app.setLoginItemSettings(opts);
  } catch (e) {
    log.error('app.auto_launch_failed', { err: e.message });
  }
}

// ---- scheduled reminders --------------------------------------------------
function startReminderScheduler() {
  reminderScheduler = setInterval(checkReminders, 30000);
}

function checkReminders() {
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const dateStr = store.dateKey(now);
  for (const r of store.getReminders()) {
    if (!r.enabled || r.time !== hhmm) continue;
    const key = `${dateStr}|${r.id}`;
    if (remindersFired.has(key)) continue;
    remindersFired.add(key);
    openReminderPopup(r);
  }
}

function openReminderPopup(r) {
  const popup = new BrowserWindow({
    fullscreen: true,
    frame: false,
    alwaysOnTop: true,
    backgroundColor: '#0b0c10',
    icon: path.join(ASSETS, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  popup.loadFile(path.join(__dirname, '..', 'renderer', 'reminder-popup.html'), {
    query: { message: r.message || 'Reminder!', time: r.time || '' }
  });
}

// ---- dashboard / stats computation ---------------------------------------
const RANGE_DAYS = { Today: 1, '7': 7, '14': 14, '30': 30 };

function computeDashboard(range, offset = 0, filter = 'all') {
  const days = RANGE_DAYS[range] || 1;
  // offset is measured in whole windows; back one window = `days` days earlier.
  const endOffset = Math.max(0, offset) * days;
  const agg = store.rangeData(days, endOffset);
  const studyApps = agg.studyApps || {};
  // filter: 'all' = everything, 'play' = exclude study time, 'study' = only study time
  const appSec = (name, sec) => {
    if (filter === 'play') return sec - (studyApps[name] || 0);
    if (filter === 'study') return studyApps[name] || 0;
    return sec;
  };
  const apps = Object.entries(agg.apps)
    .map(([name, sec]) => ({ name, sec: Math.round(appSec(name, sec)) }))
    .filter((a) => a.sec > 0)
    .sort((a, b) => b.sec - a.sec);

  const studyTotal = Math.round(agg.study || 0);
  const total = filter === 'play' ? Math.round(agg.total) - studyTotal
    : filter === 'study' ? studyTotal
    : Math.round(agg.total);
  const top = apps[0] || null;
  const denom = days === 1 ? 1 : Math.max(agg.daysWithData, 1);
  const dailyAvg = Math.round(total / denom);

  // usage distribution: top 4 + Others
  const dist = apps.slice(0, 4).map((a) => ({ name: a.name, sec: a.sec }));
  const restSec = apps.slice(4).reduce((s, a) => s + a.sec, 0);
  if (restSec > 0) dist.push({ name: 'Others', sec: restSec });

  const todayTotal = Math.round(store.dayTotal(0));
  const yesterdayTotal = Math.round(store.dayTotal(1));
  let trendPct;
  if (yesterdayTotal > 0) trendPct = Math.round(((todayTotal - yesterdayTotal) / yesterdayTotal) * 100);
  else trendPct = todayTotal > 0 ? 100 : 0;

  const focus = total > 0 && top ? Math.round((top.sec / total) * 100) : 0;

  return {
    range,
    days,
    filter,
    studyTotal,
    offset: Math.max(0, offset),
    rangeStart: agg.perDay.length ? agg.perDay[0].date : null,
    rangeEnd: agg.perDay.length ? agg.perDay[agg.perDay.length - 1].date : null,
    total,
    appsUsed: apps.length,
    mostUsed: top ? top.name : '—',
    dailyAvg,
    topAppTime: top ? top.sec : 0,
    focus,
    distribution: dist,
    topApplications: apps.slice(0, 8),
    perDay: agg.perDay,
    hours: agg.hours,
    dayOfWeek: store.dayOfWeekStats(30),
    trendAnalysis: store.trendAnalysis(),
    remoteSeconds: Math.round(agg.remoteSeconds || 0),
    trend: { today: todayTotal, yesterday: yesterdayTotal, pct: trendPct }
  };
}

// ---- IPC ------------------------------------------------------------------
function setupIpc() {
  ipcMain.handle('dashboard:get', (_e, range, offset, filter) => computeDashboard(range, offset, filter));
  ipcMain.handle('stats:get', (_e, range, offset, filter) => computeDashboard(range, offset, filter)); // same payload, richer use in UI
  ipcMain.handle('state:get', () => ({
    tracking: store.getSettings().tracking,
    paused: isPaused(),
    locked,
    ...tracker.getStatus()
  }));
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:set', (_e, partial) => applySettings(partial));
  function applySettings(partial) {
    const before = store.getSettings();
    const budgetBefore = store.getTimeBudgetStatus().budgetSeconds;
    const next = store.setSettings(partial);
    notifySettingChanges(before, next);
    const budgetAfter = store.getTimeBudgetStatus().budgetSeconds;
    const addedMinutes = Math.max(0, budgetAfter - budgetBefore) / 60;
    if (addedMinutes > 0) notifyWatchers(timeAddedMessage('Screen time budget settings', addedMinutes));
    if (timeBudget) timeBudget.check();
    if (partial && typeof partial.autoLaunch === 'boolean' && partial.autoLaunch !== before.autoLaunch) {
      applyAutoLaunch(partial.autoLaunch);
    }
    if (partial && typeof partial.tracking === 'boolean') {
      refreshTrayMenu();
      if (win && !win.isDestroyed()) win.webContents.send('tracking-changed', { tracking: partial.tracking });
    }
    if (partial && partial.breakReminder && breakReminder) {
      breakReminder.restart();
    }
    if (partial && partial.breakReminder && partial.breakReminder.telegram && telegram) {
      telegram.refresh();
      maybeSendTelegramIntro();
    }
    return next;
  }
  mcpServer.start({
    getState: () => ({ tracking: store.getSettings().tracking, paused: isPaused(), locked, ...tracker.getStatus() }),
    breakStatus: () => breakReminder ? breakReminder.getStatus() : { isBeeping: false, nextCheckAt: null },
    computeDashboard,
    applySettings,
    setTracking,
    setGlobalLimit: (seconds) => {
      const before = store.getTimeBudgetStatus().startSeconds;
      const result = store.setGlobalLimit(seconds);
      const after = store.getTimeBudgetStatus().startSeconds;
      const addedMinutes = Math.max(0, after - before) / 60;
      if (addedMinutes > 0) notifyWatchers(timeAddedMessage('Global screen time limit increase', addedMinutes));
      if (timeBudget) timeBudget.check();
      return result;
    },
    withdrawFromVault: (seconds) => {
      const result = timeBudget && timeBudget.isLocked()
        ? timeBudget.withdrawFromVaultAndCheck(seconds)
        : store.withdrawFromVault(seconds);
      if (timeBudget && !timeBudget.isLocked()) timeBudget.check();
      return result;
    },
    depositToVault: (seconds) => {
      const result = store.depositToVault(seconds);
      if (timeBudget) timeBudget.check();
      return result;
    },
    logHabit: (id, amount, when) => {
      const habit = store.getHabits().find((h) => h.id === id);
      const result = store.logHabit(id, amount, when);
      if (result && habit) notifyHabitTimeReward(habit, amount, when);
      if (timeBudget) timeBudget.check();
      return result;
    },
    forceBreak: () => { if (breakReminder) { breakReminder.forcePrompt(); presentBreakPromptIfRinging(); } },
    resetSession: () => tracker.resetSession(),
    forest: () => forest,
    forestLive: () => forest.liveView(),
    toggleForestTask: (id) => { const t = store.forestToggleTask(id); if (t && t.done) forest.checkAchievements(); return t; },
  });

  ipcMain.handle('breaks:testBeep', () => { if (breakReminder) breakReminder.testBeep(); });
  ipcMain.handle('breaks:getStatus', () => breakReminder ? breakReminder.getStatus() : { isBeeping: false, nextCheckAt: null });
  ipcMain.handle('breaks:respond', (_e, choice, reason) => breakReminder ? breakReminder.respond(choice, reason) : { isBeeping: false, nextCheckAt: null });
  ipcMain.handle('breaks:force', () => { if (breakReminder) { breakReminder.forcePrompt(); presentBreakPromptIfRinging(); } });
  ipcMain.handle('breaks:telegramTest', async () => {
    if (!telegram) return { ok: false, error: 'telegram not started' };
    return telegram.sendToAll('✅ Screen Time test message — you are set up to receive alerts.');
  });

  ipcMain.handle('lock:getState', () => {
    if (breakReminder && breakReminder.getStatus().isLocked) return breakReminder.getLockState();
    if (timeBudget && timeBudget.isLocked()) return timeBudget.getLockState();
    return { locked: false };
  });
  ipcMain.handle('lock:approve', (_e, reason) => breakReminder ? breakReminder.approveFromLock(reason) : { locked: false });
  ipcMain.handle('lock:release', () => {
    if (breakReminder && breakReminder.getStatus().isLocked) return breakReminder.release();
    if (timeBudget && timeBudget.isLocked()) return timeBudget.release();
    return { locked: false };
  });
  // "It's urgent" — unlocks whatever is holding the screen and tells the
  // watchers, so the escape hatch costs social capital instead of being silent.
  ipcMain.handle('lock:urgent', (_e, reason, minutes) => {
    const mins = Math.round(Number(minutes));
    if (!(mins >= 1 && mins <= 120)) return { locked: true }; // a duration must be chosen
    const breakLocked = !!(breakReminder && breakReminder.getStatus().isLocked);
    const budgetLocked = !!(timeBudget && timeBudget.isLocked());
    if (!breakLocked && !budgetLocked) return { locked: false };
    const what = breakLocked ? 'the break lock' : 'the screen time limit';
    const why = String(reason || '').trim().slice(0, 200);
    notifyWatchers(`🔓 Unlocked early for ${mins} minutes: ${what} was released.${why ? ' Reason: ' + why : ''}`);
    log.warn('lock.urgent_release', { what, minutes: mins });
    if (breakLocked) {
      breakReminder.urgentRelease();
      // shortcut: in-memory timer, lost if the app restarts during the window.
      clearTimeout(urgentBreakTimer);
      urgentBreakTimer = setTimeout(() => {
        if (breakReminder && !breakReminder.getStatus().isLocked) { breakReminder.forcePrompt(); presentBreakPromptIfRinging(); }
      }, mins * 60000);
    }
    if (budgetLocked) timeBudget.urgentRelease(mins);
    return { locked: false };
  });

  ipcMain.handle('lock:logHabitForTime', (_e, habitId, amount) => {
    const habit = store.getHabits().find((h) => h.id === habitId && !h.archived);
    const loggedAmount = store.clampLogAmount(amount);
    let result = { locked: false };
    let target = 'budget';
    let logged = false;
    if (breakReminder && breakReminder.getStatus().isLocked) {
      target = 'break';
      result = breakReminder.logHabitForTime(habitId, loggedAmount);
      logged = true;
    } else if (timeBudget && timeBudget.isLocked()) {
      result = timeBudget.logHabitAndCheck(habitId, loggedAmount);
      logged = true;
    }
    if (logged && habit) notifyHabitTimeReward(habit, loggedAmount, null, target);
    if (timeBudget) timeBudget.check();
    return result;
  });
  // Time's-up screen shortcuts. Budget lock only — a break lock must not be
  // skippable this way. applySettings notifies the watchers and unlocks.
  const budgetOnlyLock = () => !!(timeBudget && timeBudget.isLocked())
    && !(breakReminder && breakReminder.getStatus().isLocked);
  ipcMain.handle('lock:studyMode', () => {
    if (!budgetOnlyLock()) return { locked: true };
    applySettings({ studyMode: true });
    return timeBudget.getLockState();
  });
  ipcMain.handle('lock:notMe', (_e, name) => {
    if (!budgetOnlyLock() || !String(name || '').trim()) return { locked: true };
    store.startOtherUser(name);
    applySettings({ notMe: true });
    return timeBudget.getLockState();
  });
  ipcMain.handle('lock:vaultWithdraw', (_e, seconds) => {
    if (!timeBudget || !timeBudget.isLocked()) return { locked: false };
    const result = timeBudget.withdrawFromVaultAndCheck(seconds);
    return result;
  });

  ipcMain.handle('goals:get', () => store.getGoals());
  ipcMain.handle('goals:set', (_e, appName, targetSec) => store.setGoal(appName, targetSec));
  ipcMain.handle('limit:getGlobal', () => store.getGlobalLimit());
  ipcMain.handle('limit:setGlobal', (_e, seconds) => {
    const before = store.getTimeBudgetStatus().startSeconds;
    const result = store.setGlobalLimit(seconds);
    const after = store.getTimeBudgetStatus().startSeconds;
    const addedMinutes = Math.max(0, after - before) / 60;
    if (addedMinutes > 0) notifyWatchers(timeAddedMessage('Global screen time limit increase', addedMinutes));
    if (timeBudget) timeBudget.check();
    return result;
  });
  ipcMain.handle('timeBudget:getStatus', () => store.getTimeBudgetStatus());
  ipcMain.handle('vault:getStatus', () => store.getVaultStatus());
  ipcMain.handle('vault:deposit', (_e, seconds) => store.depositToVault(seconds));
  ipcMain.handle('vault:withdraw', (_e, seconds) => {
    const result = timeBudget && timeBudget.isLocked()
      ? timeBudget.withdrawFromVaultAndCheck(seconds)
      : store.withdrawFromVault(seconds);
    if (timeBudget && !timeBudget.isLocked()) timeBudget.check();
    return result;
  });
  ipcMain.handle('streaks:get', () => store.getStreaks());
  ipcMain.handle('weekly:get', () => store.weeklyReport());
  ipcMain.handle('tracking:set', (_e, on) => { setTracking(on); return store.getSettings().tracking; });
  ipcMain.handle('tracking:toggle', () => { setTracking(!store.getSettings().tracking); return store.getSettings().tracking; });
  ipcMain.handle('session:reset', () => { tracker.resetSession(); return tracker.getStatus(); });
  ipcMain.handle('debug:subtractTime', (_e, seconds) => store.debugSubtractToday(seconds));

  ipcMain.handle('notme:start', (_e, name) => {
    const session = store.startOtherUser(name);
    applySettings({ notMe: true });
    return session;
  });
  ipcMain.handle('notme:end', () => {
    const session = store.endOtherUser();
    applySettings({ notMe: false });
    return session;
  });
  ipcMain.handle('notme:log', () => store.getOtherUsersLog());


  ipcMain.handle('reminders:get', () => store.getReminders());
  ipcMain.handle('reminders:set', (_e, r) => store.setReminder(r));
  ipcMain.handle('reminders:delete', (_e, id) => store.deleteReminder(id));

  // Manual escape hatch: write the whole store somewhere the app can never touch.
  ipcMain.handle('data:export', async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Export Screen Time data',
      defaultPath: path.join(app.getPath('documents'), `screen-time-data.${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { ok: false };
    try {
      fs.writeFileSync(filePath, JSON.stringify(store.raw(), null, 2));
      return { ok: true, filePath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('habits:get', () => store.getHabits());
  ipcMain.handle('habits:add', (_e, h) => store.addHabit(h));
  ipcMain.handle('habits:update', (_e, id, partial) => store.updateHabit(id, partial));
  ipcMain.handle('habits:delete', (_e, id) => store.deleteHabit(id));
  ipcMain.handle('habits:archive', (_e, id, on) => store.archiveHabit(id, on));
  ipcMain.handle('habits:reorder', (_e, ids) => store.reorderHabits(ids));
  ipcMain.handle('habits:log', (_e, id, amount, when) => {
    const habit = store.getHabits().find((h) => h.id === id);
    const result = store.logHabit(id, amount, when);
    if (result && habit) notifyHabitTimeReward(habit, amount, when);
    if (timeBudget) timeBudget.check();
    return result;
  });
  ipcMain.handle('habits:pause', (_e, id, periods) => store.toggleHabitPause(id, periods));
  ipcMain.handle('debug:addHabitFreezers', (_e, id, count) => store.debugAddHabitFreezers(id, count));

  // ---- forest ----
  ipcMain.handle('forest:getState', () => ({
    session: forest.liveView(),
    data: store.getForestData(),
    species: FOREST_SPECIES,
    achievementDefs: FOREST_ACHIEVEMENTS
  }));
  ipcMain.handle('forest:start', (_e, opts) => forest.start(opts || {}));
  ipcMain.handle('forest:pause', () => forest.pause());
  ipcMain.handle('forest:resume', () => forest.resume());
  ipcMain.handle('forest:giveup', () => forest.giveup());
  ipcMain.handle('forest:finish', () => forest.finish());
  ipcMain.handle('forest:buySpecies', (_e, id) => {
    const sp = FOREST_SPECIES.find((s) => s.id === id);
    if (!sp) return { ok: false, reason: 'unknown' };
    const res = store.forestBuySpecies(id, sp.price);
    if (res.ok) forest.checkAchievements(); // species-4
    return res;
  });
  ipcMain.handle('forest:selectSpecies', (_e, id) => store.forestSelectSpecies(id));
  ipcMain.handle('forest:setDistractions', (_e, d) => store.forestSetDistractions(d || {}));
  ipcMain.handle('forest:setTags', (_e, tags) => store.forestSetTags(tags));
  ipcMain.handle('forest:setSettings', (_e, partial) => store.forestSetSettings(partial));
  ipcMain.handle('forest:tasks:add', (_e, title) => store.forestAddTask(title));
  ipcMain.handle('forest:tasks:toggle', (_e, id) => {
    const t = store.forestToggleTask(id);
    if (t && t.done) forest.checkAchievements(); // tasks-10
    return t;
  });
  ipcMain.handle('forest:tasks:delete', (_e, id) => store.forestDeleteTask(id));

  ipcMain.handle('win:control', (_e, action) => {
    if (!win) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === 'close') win.close();
    return win.isMaximized();
  });
}
