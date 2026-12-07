// Lock-screen renderer. Talks to the main process via the `lock` bridge exposed
// in preload.js. The window itself is made inescapable in main.js (kiosk,
// always-on-top, close/keyboard swallowing); this file only draws the UI.

const el = (id) => document.getElementById(id);
let totalMs = 0;
let lastState = null;
let reasonOpen = false; // "why do you need more time" panel, shown before an approve ping goes out
let urgentOpen = false; // emergency-release panel
let habitSig = null;    // what the habit rows were last built from

function fmt(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

// "I did a habit" panel — shared by every lock mode that has reward habits to
// offer (budget lock always; break/approve-short whenever any habit has a
// timeReward configured). Logs the habit and re-renders with the result: the
// budget lock unlocks once usage is back under budget, a break lock instead
// shaves the habit's timeReward minutes off the remaining countdown.
function unitLabel(h) {
  if (h.unit === 'minutes') return 'דק\'';
  if (h.unit === 'custom' && h.customUnit) return h.customUnit;
  return 'פעמים';
}

function renderHabitPicker(state) {
  const panel = el('budget-habits-panel');
  const list = el('budget-habit-list');
  const habits = state.habits || [];
  if (!habits.length) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  // The break lock re-renders every second — rebuilding the rows would wipe an
  // amount the user is in the middle of typing, so only rebuild on real change.
  const sig = state.mode + '|' + habits.map((h) => `${h.id}:${h.timeReward}`).join(',');
  if (sig === habitSig) return;
  habitSig = sig;
  // Same picker, opposite meaning: on the budget lock a habit buys more screen
  // time, on a break lock it shortens the break. Saying "adds time" on a break
  // screen is the budget wording bleeding into the wrong lock.
  const isBudget = state.mode === 'budget';
  el('budget-hint').textContent = isBudget
    ? 'סימנת שהשלמת אחת מההרגלים האלה עכשיו? זה מוסיף זמן מסך:'
    : 'סימנת שהשלמת אחת מההרגלים האלה עכשיו? זה מקצר את ההפסקה:';
  list.innerHTML = '';
  for (const h of habits) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:8px; align-items:center; width:340px;';

    // How much you actually did — the reward scales with it, so "I did 3" is
    // worth three times "I did 1" instead of costing three clicks.
    const amt = document.createElement('input');
    amt.type = 'number';
    amt.className = 'reason-input habit-amt';
    amt.min = '0';
    amt.step = 'any';
    amt.value = '1';
    amt.style.cssText = 'width:78px; padding:10px; text-align:center;';

    const unit = document.createElement('span');
    unit.textContent = unitLabel(h);
    unit.style.cssText = 'font-size:13px; opacity:.7; min-width:48px;';

    const btn = document.createElement('button');
    btn.className = 'btn approve';
    btn.style.cssText = 'flex:1; min-width:0;';
    btn.textContent = `${h.emoji || '✅'} ${h.name}`;
    btn.title = isBudget
      ? `${h.timeReward} דק' מסך לכל יחידה`
      : `${h.timeReward} דק' פחות הפסקה לכל יחידה`;
    btn.addEventListener('click', async () => {
      const amount = parseFloat(String(amt.value).replace(',', '.'));
      if (!(amount > 0)) { amt.focus(); return; }
      btn.disabled = true;
      const st = await window.lock.logHabitForTime(h.id, amount);
      habitSig = null; // force a rebuild so the row resets
      render(st);
    });

    row.appendChild(amt);
    row.appendChild(unit);
    row.appendChild(btn);
    list.appendChild(row);
  }
}

// Vault withdraw — budget-mode only, shown next to the habit picker whenever
// there's a balance to draw on.
function renderVaultPanel(state) {
  const panel = el('vault-panel');
  const vaultSeconds = state.vaultSeconds || 0;
  if (!(vaultSeconds > 0)) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  el('vault-hint').textContent = `יש בכספת ${Math.floor(vaultSeconds / 60)} דק' — אפשר למשוך לזמן מסך:`;
}

// Time's-up (budget) screen: its own layout with every way back side by side —
// study mode, "not me", reward habits and the vault. No countdown here.
let bvSig = null; // what the habit/vault widgets were last built from

function hm(sec) {
  const m = Math.max(0, Math.round((sec || 0) / 60));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

function busy(btn, on) { btn.disabled = on; }

function buildBudgetHabits(state) {
  const box = el('bv-habits');
  box.innerHTML = '';
  const habits = state.habits || [];
  // Lots of habits: a search box, and the list scrolls inside its card.
  el('bv-habit-search').classList.toggle('hidden', habits.length <= 6);
  if (!habits.length) {
    box.innerHTML = '<div class="empty">אין הרגלים עם בונוס זמן. אפשר להגדיר באפליקציה.</div>';
    return;
  }
  for (const h of habits) {
    const row = document.createElement('div');
    row.className = 'habit';
    row.innerHTML = `<div class="em"></div><div class="nm"><div></div><small></small></div>
      <div class="step"><button type="button">−</button><input type="number" class="habit-amt" min="0" step="any" value="1"><button type="button">+</button></div>
      <button class="go blue" type="button"></button>`;
    const [em, nm] = row.children;
    em.textContent = h.emoji || '✅';
    nm.children[0].textContent = h.name;
    nm.children[1].textContent = `${h.timeReward} דק' לכל ${h.unit === 'minutes' ? 'דקה' : unitLabel(h) === 'פעמים' ? 'פעם' : unitLabel(h)}`;
    const amt = row.querySelector('input');
    const [minus, plus] = row.querySelectorAll('.step button');
    const go = row.querySelector('.go');
    const val = () => parseFloat(String(amt.value).replace(',', '.'));
    const sync = () => {
      const v = val();
      go.textContent = v > 0 ? `+${Math.round(v * h.timeReward * 10) / 10} דק'` : '—';
      go.disabled = !(v > 0);
    };
    minus.addEventListener('click', () => { amt.value = Math.max(0, (val() || 0) - 1); sync(); });
    plus.addEventListener('click', () => { amt.value = (val() || 0) + 1; sync(); });
    amt.addEventListener('input', sync);
    go.addEventListener('click', async () => {
      if (!(val() > 0)) return;
      busy(go, true);
      const st = await window.lock.logHabitForTime(h.id, val());
      bvSig = null;
      render(st);
    });
    sync();
    row.dataset.name = String(h.name || '').toLowerCase();
    box.appendChild(row);
  }
  filterHabits();
}

function filterHabits() {
  const q = el('bv-habit-search').value.trim().toLowerCase();
  for (const row of el('bv-habits').children) {
    if (row.dataset.name !== undefined) row.classList.toggle('hidden', !!q && !row.dataset.name.includes(q));
  }
}
el('bv-habit-search').addEventListener('input', filterHabits);

function buildVault(state) {
  const mins = Math.floor((state.vaultSeconds || 0) / 60);
  el('bv-vault-desc').textContent = mins > 0 ? `יש בכספת ${mins} דק'. בחר כמה למשוך:` : 'הכספת ריקה כרגע.';
  const box = el('bv-vault');
  box.innerHTML = '';
  const opts = [5, 10, 15, 30, 60].filter((m) => m < mins);
  if (mins > 0) opts.push(mins);
  for (const m of opts) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = m === mins ? `הכל (${m} דק')` : `${m} דק'`;
    b.addEventListener('click', async () => {
      for (const c of box.children) c.disabled = true;
      const st = await window.lock.vaultWithdraw(m * 60);
      bvSig = null;
      render(st);
    });
    box.appendChild(b);
  }
  if (mins > 0) {
    // Custom amount, in minutes.
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:8px; width:100%; margin-top:4px;';
    row.innerHTML = `<input type="number" class="reason-input habit-amt" min="1" step="1" placeholder="סכום אחר (דק')" style="flex:1; width:auto; padding:10px 12px;">
      <button class="go blue" type="button">משוך</button>`;
    const input = row.querySelector('input');
    const go = row.querySelector('button');
    go.addEventListener('click', async () => {
      const m = parseFloat(String(input.value).replace(',', '.'));
      if (!(m > 0)) { input.focus(); return; }
      go.disabled = true;
      const st = await window.lock.vaultWithdraw(Math.round(Math.min(m, mins) * 60));
      bvSig = null;
      render(st);
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
    box.appendChild(row);
  }
}

function renderBudget(state) {
  el('break-view').classList.add('hidden');
  el('budget-view').classList.toggle('hidden', urgentOpen); // the urgent panel gets the screen to itself
  el('bv-used').textContent = hm(state.usedSeconds);
  el('bv-budget').textContent = hm(state.budgetSeconds);
  el('bv-over').textContent = hm(state.overSeconds);
  el('release').classList.toggle('hidden', !state.isDev);
  // Rebuild only on real change, so a tick never wipes an amount being typed.
  const sig = JSON.stringify([state.habits, Math.floor((state.vaultSeconds || 0) / 60)]);
  if (sig !== bvSig) {
    bvSig = sig;
    buildBudgetHabits(state);
    buildVault(state);
  }
  applyUrgentUI();
}

el('bv-study').addEventListener('click', async () => {
  busy(el('bv-study'), true);
  render(await window.lock.studyMode());
  busy(el('bv-study'), false);
});
el('bv-notme').addEventListener('click', async () => {
  const input = el('bv-notme-name');
  if (!input.value.trim()) { input.focus(); return; }
  busy(el('bv-notme'), true);
  render(await window.lock.notMe(input.value.trim()));
  busy(el('bv-notme'), false);
});
el('bv-notme-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('bv-notme').click(); });

function render(state) {
  if (!state || !state.locked) return;
  // A mode handover reuses the same window; the previous lock's total would
  // otherwise keep scaling the progress bar.
  if (lastState && lastState.mode !== state.mode) totalMs = 0;
  lastState = state;

  if (state.mode === 'budget') {
    renderBudget(state);
    return;
  }

  el('budget-view').classList.add('hidden');
  el('break-view').classList.remove('hidden');
  el('vault-panel').classList.add('hidden'); // withdraw is a budget-lock-only affordance
  const isBreak = state.mode === 'break';
  el('emoji').textContent = isBreak ? '🔒' : '⏳';
  el('title').textContent = isBreak ? 'זמן להפסקה' : 'קום לרגע לבדוק';
  el('sub').textContent = isBreak
    ? 'קום, מתח את הגוף, ותן לעיניים לנוח. אי אפשר לצאת עד שהזמן נגמר.'
    : 'קום שנייה מהמחשב ותראה אם מישהו צריך אותך.';

  el('release').classList.toggle('hidden', !state.isDev);

  el('count').textContent = fmt(state.remainingMs);
  el('count-lbl').textContent = 'זמן שנותר';
  el('bar-wrap').classList.remove('hidden');
  if (state.totalMs && state.totalMs > totalMs) totalMs = state.totalMs;
  const pct = totalMs > 0 ? Math.max(0, Math.min(100, (state.remainingMs / totalMs) * 100)) : 0;
  el('bar').style.width = pct + '%';

  const approve = el('approve');
  const hint = el('approve-hint');
  const reasonPanel = el('approve-reason-panel');

  if (!state.showApprove) {
    reasonOpen = false;
    approve.classList.add('hidden');
    hint.classList.add('hidden');
    reasonPanel.classList.add('hidden');
  } else if (reasonOpen) {
    // mid-tick re-renders (every second) must not clobber the open reason panel
    approve.classList.add('hidden');
    hint.classList.add('hidden');
    reasonPanel.classList.remove('hidden');
  } else {
    approve.classList.remove('hidden');
    reasonPanel.classList.add('hidden');
    if (state.canApproveNow) {
      hint.classList.add('hidden');
    } else {
      hint.textContent = `לחיצה תשלח הודעה למשגיחים ותשחרר אחרי לפחות ${state.minApproveSeconds} שניות מתחילת הנעילה.`;
      hint.classList.remove('hidden');
    }
  }

  renderHabitPicker(state);
  applyUrgentUI();
}

function applyUrgentUI() {
  el('urgent').classList.toggle('hidden', urgentOpen);
  el('urgent-panel').classList.toggle('hidden', !urgentOpen);
}

// Emergency valve: always available, in every lock mode. It really does unlock —
// the accountability is that the watchers are told immediately, with the reason.
el('urgent').addEventListener('click', () => {
  urgentOpen = true;
  el('urgent-reason-input').value = '';
  for (const o of document.querySelectorAll('#urgent-mins .chip')) o.classList.remove('sel');
  render(lastState);
  el('urgent-reason-input').focus();
});
for (const c of document.querySelectorAll('#urgent-mins .chip')) {
  c.addEventListener('click', () => {
    for (const o of document.querySelectorAll('#urgent-mins .chip')) o.classList.toggle('sel', o === c);
  });
}
el('urgent-back').addEventListener('click', () => { urgentOpen = false; render(lastState); });
el('urgent-send').addEventListener('click', async () => {
  const input = el('urgent-reason-input');
  const reason = input.value.trim();
  const sel = document.querySelector('#urgent-mins .chip.sel');
  if (!sel) { el('urgent-mins').animate([{ opacity: .3 }, { opacity: 1 }], 400); return; }
  if (!reason) { input.reportValidity(); return; }
  el('urgent-send').disabled = true;
  await window.lock.urgent(reason, Number(sel.dataset.m));
  el('urgent-send').disabled = false;
  urgentOpen = false;
});
el('urgent-reason-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('urgent-send').click();
});

// Approve requires writing why — so watchers see the reason on Telegram
// instead of having to come ask what's going on.
el('approve').addEventListener('click', () => {
  reasonOpen = true;
  el('approve-reason-input').value = '';
  render(lastState);
  el('approve-reason-input').focus();
});

el('approve-reason-back').addEventListener('click', () => {
  reasonOpen = false;
  render(lastState);
});

el('approve-reason-send').addEventListener('click', async () => {
  const input = el('approve-reason-input');
  const reason = input.value.trim();
  if (!reason) { input.reportValidity(); return; }
  el('approve-reason-send').disabled = true;
  const st = await window.lock.approve(reason);
  reasonOpen = false;
  render(st);
});

el('approve-reason-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('approve-reason-send').click();
});

el('release').addEventListener('click', async () => {
  el('release').disabled = true;
  await window.lock.release();
});

el('vault-withdraw-btn').addEventListener('click', async () => {
  const input = el('vault-withdraw-amt');
  const mins = parseFloat(String(input.value).replace(',', '.'));
  if (!(mins > 0)) { input.focus(); return; }
  el('vault-withdraw-btn').disabled = true;
  const st = await window.lock.vaultWithdraw(Math.round(mins * 60));
  el('vault-withdraw-btn').disabled = false;
  input.value = '';
  render(st);
});

// Block context menu / key-based escapes at the renderer level too — except
// inside the reason input, which needs normal typing to work.
window.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t && (t.id === 'approve-reason-input' || t.id === 'urgent-reason-input' || t.id === 'bv-notme-name' || t.classList.contains('habit-amt'));
  if (typing && !e.altKey && !e.metaKey && e.key !== 'Escape' && e.key !== 'Tab') return;
  // swallow everything else — the window is a dead end by design
  e.preventDefault();
  e.stopPropagation();
}, true);

window.lock.onTick((state) => render(state));

(async () => {
  const st = await window.lock.getState();
  if (st && st.totalMs) totalMs = st.totalMs;
  render(st);
})();
