import { sha256Hex, decryptToken } from './crypto.js';
import { GitHubStore } from './github.js';
import { InvoiceService, CURRENT_PATH } from './invoices.js';
import {
  toJalaali, toGregorian, jalaaliMonthLength, JALALI_MONTHS,
} from './jalali.js';
import {
  GateError, computeTotal, SERVICE_NAMES, STATUS, ROLES,
} from './gate.js';

/* ================= helpers ================= */
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* ---------------- Tehran (IRST / UTC+3:30) time helpers ---------------- */
const TEHRAN_TZ = 'Asia/Tehran';
const TEHRAN_OFFSET_MS = 3.5 * 60 * 60 * 1000;   // Iran has no DST since 2022

function tehranGregorianParts(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TEHRAN_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = t => Number(parts.find(p => p.type === t)?.value);
  return { gy: get('year'), gm: get('month'), gd: get('day') };
}

function tehranJalali(date = new Date()) {
  const p = tehranGregorianParts(date);
  return toJalaali(p.gy, p.gm, p.gd);
}

const tehranDayStartMs = (gy, gm, gd) => Date.UTC(gy, gm - 1, gd, 0, 0, 0, 0) - TEHRAN_OFFSET_MS;
const tehranDayEndMs   = (gy, gm, gd) => Date.UTC(gy, gm - 1, gd, 23, 59, 59, 999) - TEHRAN_OFFSET_MS;

/* ---------------- display / filter formatters (now Tehran-based) ---------------- */
const fmt = n => Number(n || 0).toLocaleString('fa-IR');
const uid = p => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const uuid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : uid('key'));

const isoDate = v => {
  const p = tehranGregorianParts(v);
  const pad = n => String(n).padStart(2, '0');
  return `${p.gy}-${pad(p.gm)}-${pad(p.gd)}`;
};
const todayISO = () => isoDate(new Date());

const faDate = v => new Date(v).toLocaleDateString('fa-IR', { timeZone: TEHRAN_TZ });
const faTime = v => new Date(v).toLocaleTimeString('fa-IR', {
  timeZone: TEHRAN_TZ, hour: '2-digit', minute: '2-digit',
});

const invDate = inv => inv.submittedAt ?? inv.createdAt;

const invTs = inv => {
  const v = invDate(inv);
  return v ? new Date(v).getTime() : 0;
};

/* ================= offline storage (browser memory) ================= */
const OFFLINE_KEY = 'afarinesh_offline_invoices_v1';

function offlineList() {
  try {
    const raw = localStorage.getItem(OFFLINE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}
function offlineSave(list) {
  localStorage.setItem(OFFLINE_KEY, JSON.stringify(list));
}
function offlineRemove(localId) {
  offlineSave(offlineList().filter(x => x.localId !== localId));
}
function offlineCount() { return offlineList().length; }

function isNetworkError(e) {
  if (e instanceof GateError) return false;
  if (e instanceof TypeError) return true;
  const msg = String(e?.message || '').toLowerCase();
  return msg.includes('fetch') || msg.includes('network') || msg.includes('failed to fetch');
}

function previewTotalFromPayload(d) {
  const type = (state.data.carTypes || []).find(t => t.id === d.carTypeId);
  const pr = (type && type.prices) || {};
  return computeTotal({
    services: d.services,
    prices: { wash: Number(pr.wash || 0), vacuum: Number(pr.vacuum || 0), wax: Number(pr.wax || 0) },
    extras: d.extras,
    tip: Number(d.tip || 0),
    discount: Number(d.discount || 0),
  });
}

function upsertOfflineItem(payload, submit, existingLocalId) {
  const list = offlineList();
  const type = (state.data.carTypes || []).find(t => t.id === payload.carTypeId);
  const car = type?.cars?.find(c => c.id === payload.carId);
  const worker = (state.data.workers || []).find(w => w.id === payload.workerId);
  const item = {
    localId: existingLocalId || uuid(),
    createdAt: Date.now(),
    username: state.user?.username || '',
    payload: JSON.parse(JSON.stringify(payload)),
    submit: !!submit,
    carTypeName: type?.name || '',
    carName: car?.name || '',
    workerName: worker?.name || '',
    total: previewTotalFromPayload(payload),
  };
  const idx = existingLocalId ? list.findIndex(x => x.localId === existingLocalId) : -1;
  if (idx >= 0) {
    item.createdAt = list[idx].createdAt;
    list[idx] = item;
  } else {
    list.push(item);
  }
  offlineSave(list);
  try {
    const size = JSON.stringify(list).length;
    if (size > 4 * 1024 * 1024) {
      state.toast = ((state.toast || '') + ' هشدار: فضای ذخیره‌سازی آفلاین نزدیک به پر شدن است.').trim();
    }
  } catch {}
  return item;
}

async function offlineSubmitItem(localId) {
  const list = offlineList();
  const item = list.find(x => x.localId === localId);
  if (!item) return { ok: false, error: 'مورد آفلاین یافت نشد.' };
  try {
    const res = await state.invoiceService.saveInvoice(item.payload, actor(), { submit: !!item.submit });
    offlineRemove(localId);
    const inv = res?.invoice;
    if (inv && Number.isInteger(inv.number)) {
      const curMeta = Number(state.data.meta?.lastInvoiceNumber || 0);
      if (inv.number > curMeta) {
        state.data.meta = state.data.meta || {};
        state.data.meta.lastInvoiceNumber = inv.number;
      }
    }
    return { ok: true, res };
  } catch (e) {
    if (e instanceof GateError) return { ok: false, error: e.message };
    if (isNetworkError(e)) return { ok: false, error: 'اتصال اینترنت برقرار نیست.', network: true };
    return { ok: false, error: e?.message || 'خطای نامشخص' };
  }
}

async function offlineSubmitAll() {
  const list = offlineList();
  if (!list.length) return;
  state.busy = true; state.error = ''; render();
  let okCount = 0, failCount = 0;
  const errors = [];
  for (const item of list) {
    const r = await offlineSubmitItem(item.localId);
    if (r.ok) okCount++;
    else { failCount++; errors.push(r.error); }
  }
  state.busy = false;
  state.toast = failCount
    ? `${fmt(okCount)} مورد ارسال شد، ${fmt(failCount)} مورد ناموفق.`
    : `${fmt(okCount)} مورد با موفقیت ارسال شد.`;
  if (errors.length) state.error = errors[0];
  render();
}

/* ================= app state ================= */
const state = {
  data: null, user: null, store: null,
  invoiceService: null,
  route: { name: 'login' },
  draft: null, report: null, filter: 'all',
  busy: false, loadingArchives: false,
  editingOfflineId: null, editingOfflineSubmit: false,
  error: '', toast: '',
};

const isManager = () => state.user && state.user.role === ROLES.MANAGER;
const homeRoute = () => (isManager() ? 'manager' : 'cashierhome');
const actor = () => ({ username: state.user.username, role: state.user.role });

function newDraft() {
  return {
    id: null, idempotencyKey: uuid(), status: STATUS.DRAFT, number: null,
    customer: '', carTypeId: '', carId: '', workerId: '',
    services: { wash: true, vacuum: false, wax: false },
    extras: [], tip: 0, discount: 0,
  };
}

function draftFromInvoice(inv) {
  return {
    id: inv.id,
    idempotencyKey: inv.idempotencyKey || uuid(),
    status: inv.status,
    number: inv.number || null,
    customer: inv.customer || '',
    carTypeId: inv.carTypeId || '',
    carId: inv.carId || '',
    workerId: inv.workerId || '',
    services: {
      wash: !!(inv.services && inv.services.wash),
      vacuum: !!(inv.services && inv.services.vacuum),
      wax: !!(inv.services && inv.services.wax),
    },
    extras: (inv.extras || []).map(x => ({ desc: x.desc || '', amount: Number(x.amount || 0) })),
    tip: Number(inv.tip || 0),
    discount: Number(inv.discount || 0),
  };
}

async function loadJson(path) {
  const res = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`خواندن ${path} ناموفق بود (${res.status})`);
  return res.json();
}

/* ================= login ================= */
async function doLogin(username, password) {
  const data = await loadJson('data.json');
  const user = (data.users || []).find(
    u => String(u.username).toLowerCase() === String(username).trim().toLowerCase());
  if (!user) throw new Error('نام کاربری یا رمز ورود نادرست است.');
  const hash = (await sha256Hex(password)).toLowerCase();
  if (hash !== String(user.passHash || '').toLowerCase())
    throw new Error('نام کاربری یا رمز ورود نادرست است.');

  const secrets = await loadJson('secrets.json');
  const rec = secrets.users && secrets.users[user.username];
  if (!rec) throw new Error('کلید رمزگشایی برای این کاربر تنظیم نشده است.');

  let token;
  try { token = await decryptToken(rec, password); }
  catch { throw new Error('رمزگشایی توکن ناموفق بود.'); }

  state.user = user;
  state.data = data;
  state.store = new GitHubStore({ ...secrets.repo, token });
  state.invoiceService = new InvoiceService(state.store, () => state.data);
  await state.invoiceService.loadCurrent();

  state.draft = newDraft();
  state.editingOfflineId = null;
  state.editingOfflineSubmit = false;
  state.route = { name: user.role === ROLES.MANAGER ? 'manager' : 'cashierhome' };
  if (user.role === ROLES.MANAGER) {
    state.workerReport = defaultWorkerReport();
  }
  state.error = '';
}

async function runInvoiceOp(fn, successMessage) {
  if (state.busy) return null;
  state.busy = true;
  state.error = '';
  render();
  try {
    const result = await fn();
    const inv = result?.invoice;
    if (inv && Number.isInteger(inv.number)) {
      const curMeta = Number(state.data.meta?.lastInvoiceNumber || 0);
      if (inv.number > curMeta) {
        state.data.meta = state.data.meta || {};
        state.data.meta.lastInvoiceNumber = inv.number;
      }
    }
    state.toast = typeof successMessage === 'function'
      ? successMessage(result) : successMessage;
    return result;
  } catch (e) {
    state.error = e instanceof GateError
      ? e.message
      : ('ذخیره‌سازی ناموفق بود: ' + (e?.message || 'خطای نامشخص'));
    return null;
  } finally {
    state.busy = false;
    render();
  }
}

/* ================= the only write path ================= */
async function runOp(op, commitMessage, successMessage) {
  if (state.busy) return null;
  state.busy = true;
  state.error = '';
  render();
  let captured = null;
  try {
    state.data = await state.store.update(d => {
      const out = op(d);
      captured = out;
      return out && out.data ? out.data : out;
    }, commitMessage);
    state.toast = typeof successMessage === 'function'
      ? successMessage(captured) : (successMessage || commitMessage);
    return captured;
  } catch (e) {
    state.error = e instanceof GateError
      ? e.message
      : ('ذخیره‌سازی ناموفق بود: ' + (e && e.message ? e.message : 'خطای نامشخص'));
    return null;
  } finally {
    state.busy = false;
    render();
  }
}

/* ================= totals ================= */
function previewTotal(d) {
  return previewTotalFromPayload(d);
}

function refreshTotal() {
  const el = document.getElementById('invoice-total');
  if (el && state.draft) el.textContent = fmt(previewTotal(state.draft));
}

/* ================= reports ================= */
function makeJalaliPicker(which, val, disabled = false) {
  const max = jalaaliMonthLength(val.jy, val.jm);
  const d = disabled ? 'disabled' : '';
  const yearOptions = (sel) => {
    const cy = tehranJalali().jy;
    let out = '';
    for (let y = cy - 3; y <= cy + 1; y++)
      out += `<option value="${y}" ${sel === y ? 'selected' : ''}>${y}</option>`;
    return out;
  };
  const monthOptions = (sel) => JALALI_MONTHS
    .map((name, i) => `<option value="${i + 1}" ${sel === i + 1 ? 'selected' : ''}>${name}</option>`)
    .join('');
  const dayOptions = (sel, max) => {
    let out = '';
    for (let d = 1; d <= max; d++)
      out += `<option value="${d}" ${sel === d ? 'selected' : ''}>${d}</option>`;
    return out;
  };
  return `
    <div class="jalali-picker">
      <select data-jalali="${which}" data-part="jd" ${d}>${dayOptions(val.jd, max)}</select>
      <select data-jalali="${which}" data-part="jm" ${d}>${monthOptions(val.jm)}</select>
      <select data-jalali="${which}" data-part="jy" ${d}>${yearOptions(val.jy)}</select>
    </div>`;
}

function defaultWorkerReport() {
  const t = tehranJalali();
  return {
    start: { jy: t.jy, jm: t.jm, jd: 1 },
    end:   { jy: t.jy, jm: t.jm, jd: t.jd },
    loading: false, error: '', result: null,
    expanded: {},
  };
}

function defaultReport() {
  const t = tehranJalali();
  return {
    mode: 'day',
    day:   { jy: t.jy, jm: t.jm, jd: t.jd },
    start: { jy: t.jy, jm: t.jm, jd: 1 },
    end:   { jy: t.jy, jm: t.jm, jd: t.jd },
    workerIds: null, result: null,
  };
}

function dailyReport(day) {
  const all = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const rows = new Map((state.data.workers || []).map(w => [w.id, { id: w.id, name: w.name, count: 0, total: 0, tips: 0 }]));
  let count = 0, total = 0, tips = 0;
  for (const inv of all) {
    if (inv.status !== STATUS.SUBMITTED) continue;
    if (isoDate(inv.submittedAt || inv.createdAt) !== day) continue;
    const t = Number(inv.total || 0), p = Number(inv.tip || 0);
    count++; total += t; tips += p;
    const r = rows.get(inv.workerId);
    if (r) { r.count++; r.total += t; r.tips += p; }
    else rows.set(inv.workerId, { id: inv.workerId, name: inv.workerName || 'کارگر حذف‌شده', count: 1, total: t, tips: p });
  }
  return { rows: [...rows.values()], count, total, tips };
}

function computeReport({ start, end, workerIds }) {
  const all = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const set = new Set(workerIds || []);
  const invoices = all.filter(inv => {
    if (inv.status !== STATUS.SUBMITTED) return false;
    const d = isoDate(inv.submittedAt || inv.createdAt);
    if (start && d < start) return false;
    if (end && d > end) return false;
    if (!set.has(inv.workerId)) return false;
    return true;
  });
  return {
    invoices,
    count: invoices.length,
    total: invoices.reduce((s, i) => s + Number(i.total || 0), 0),
    tips: invoices.reduce((s, i) => s + Number(i.tip || 0), 0),
  };
}

function computeReportFromState() {
  const r = state.report;
  if (!r) return;
  let start, end;
  const pad = n => String(n).padStart(2, '0');
  try {
    if (r.mode === 'day') {
      const g = toGregorian(r.day.jy, r.day.jm, r.day.jd);
      const s = `${g.gy}-${pad(g.gm)}-${pad(g.gd)}`;
      start = s; end = s;
    } else {
      const sG = toGregorian(r.start.jy, r.start.jm, r.start.jd);
      const eG = toGregorian(r.end.jy, r.end.jm, r.end.jd);
      start = `${sG.gy}-${pad(sG.gm)}-${pad(sG.gd)}`;
      end   = `${eG.gy}-${pad(eG.gm)}-${pad(eG.gd)}`;
    }
  } catch {
    state.error = 'تاریخ نامعتبر است.';
    r.result = null;
    return;
  }
  if (start > end) {
    state.error = 'تاریخ شروع نمی‌تواند بعد از تاریخ پایان باشد.';
    r.result = null;
    return;
  }
  const workerIds = r.workerIds || [];
  r.result = computeReport({ start, end, workerIds });
  state.error = '';
}

function servicesLabel(inv) {
  const names = [];
  for (const k of ['wash', 'vacuum', 'wax']) if (inv.services && inv.services[k]) names.push(SERVICE_NAMES[k]);
  (inv.extras || []).forEach(x => names.push(`${x.desc || 'متفرقه'}${x.amount ? ` (${fmt(x.amount)})` : ''}`));
  return names.join('، ') || '—';
}

/* ================= layout ================= */
function layout(title, body, back) {
  const count = offlineCount();
  return `
  <header class="topbar">
    <span class="brand">کارواش آفرینش</span>
    <span class="spacer"></span>
    <span class="who">${esc(state.user.username)} · ${isManager() ? 'مدیر' : 'صندوق‌دار'}</span>
    <button class="btn ghost" type="button" data-action="go" data-route="offline" ${state.busy ? 'disabled' : ''}>آفلاین${count ? ` (${fmt(count)})` : ''}</button>
    <button class="btn ghost" type="button" data-action="logout" ${state.busy ? 'disabled' : ''}>خروج</button>
  </header>
  <div class="content">
    <div class="pagehead">
      <h2>${esc(title)}</h2>
      ${back ? `<button class="btn ghost" type="button" data-action="go" data-route="${back}" ${state.busy ? 'disabled' : ''}>بازگشت</button>` : ''}
    </div>
    ${state.error ? `<div class="alert error">${esc(state.error)}</div>` : ''}
    ${body}
  </div>`;
}

/* ================= views: auth ================= */
function viewLogin() {
  return `
  <div class="login-wrap">
    <form class="card login" data-form="login">
      <h1>کارواش آفرینش</h1>
      <p class="muted">به کارواش آفرینش خوش آمدید.</p>
      <label class="field">نام کاربری<input name="username" required autocomplete="username" dir="ltr"></label>
      <label class="field">رمز ورود<input name="password" type="password" required autocomplete="current-password" dir="ltr"></label>
      ${state.error ? `<p class="alert error">${esc(state.error)}</p>` : ''}
      <button class="btn primary block" type="submit" ${state.busy ? 'disabled' : ''}>${state.busy ? '<span class="spinner"></span>در حال ورود…' : 'ورود'}</button>
    </form>
  </div>`;
}

/* ================= views: manager ================= */
function viewManagerHome() {
  const count = offlineCount();
  return layout('منوی مدیر', `
    <div class="grid">
      <button class="tile" type="button" data-action="go" data-route="cars">مدیریت خودروها</button>
      <button class="tile" type="button" data-action="go" data-route="tariffs">تنظیم تعرفه‌ها</button>
      <button class="tile" type="button" data-action="go" data-route="workers">فهرست کارگران</button>
      <button class="tile" type="button" data-action="go" data-route="invoices">فاکتورها</button>
      <button class="tile" type="button" data-action="go" data-route="reports">گزارش کارکرد</button>
      <button class="tile" type="button" data-action="go" data-route="worker-report">گزارش کارگران</button>
      <button class="tile" type="button" data-action="go" data-route="offline">آفلاین${count ? ` (${fmt(count)})` : ''}</button>
      <button class="tile" type="button" data-action="new-invoice">ثبت فاکتور</button>
    </div>`);
}

function viewCars() {
  const types = state.data.carTypes || [];
  const busy = state.busy ? 'disabled' : '';
  const list = types.length ? types.map((t, i) => `
    <li class="row">
      <button class="link" type="button" data-action="open-type" data-id="${t.id}">${esc(t.name)}</button>
      <span class="muted">${fmt((t.cars || []).length)} خودرو</span>
      <span class="grow"></span>
      <button class="btn icon" type="button" data-action="move-type" data-id="${t.id}" data-dir="-1" ${i === 0 || busy ? 'disabled' : ''}>▲</button>
      <button class="btn icon" type="button" data-action="move-type" data-id="${t.id}" data-dir="1" ${i === types.length - 1 || busy ? 'disabled' : ''}>▼</button>
      <button class="btn danger" type="button" data-action="remove-type" data-id="${t.id}" ${busy}>حذف</button>
    </li>`).join('') : '<li class="empty">گروهی ثبت نشده است.</li>';

  return layout('مدیریت خودروها', `
    <ul class="list">${list}</ul>
    <form class="card" data-form="add-type">
      <h3>افزودن گروه</h3>
      <div class="inline">
        <input name="name" placeholder="نام گروه خودرو" required ${busy}>
        <button class="btn primary" type="submit" ${busy}>افزودن</button>
      </div>
    </form>`, 'manager');
}

function viewCarType(typeId) {
  const type = (state.data.carTypes || []).find(t => t.id === typeId);
  if (!type) return layout('گروه خودرو', '<p class="muted">گروه یافت نشد.</p>', 'cars');
  const busy = state.busy ? 'disabled' : '';
  const cars = type.cars || [];
  const list = cars.length ? cars.map((c, i) => `
    <li class="row">
      <span>${esc(c.name)}</span>
      <span class="grow"></span>
      <button class="btn icon" type="button" data-action="move-car" data-type="${type.id}" data-id="${c.id}" data-dir="-1" ${i === 0 || busy ? 'disabled' : ''}>▲</button>
      <button class="btn icon" type="button" data-action="move-car" data-type="${type.id}" data-id="${c.id}" data-dir="1" ${i === cars.length - 1 || busy ? 'disabled' : ''}>▼</button>
      <button class="btn danger" type="button" data-action="remove-car" data-type="${type.id}" data-id="${c.id}" ${busy}>حذف</button>
    </li>`).join('') : '<li class="empty">خودرویی ثبت نشده است.</li>';

  return layout(`خودروهای ${type.name}`, `
    <ul class="list">${list}</ul>
    <form class="card" data-form="add-car" data-id="${type.id}">
      <h3>افزودن خودرو</h3>
      <div class="inline">
        <input name="name" placeholder="نام خودرو" required ${busy}>
        <button class="btn primary" type="submit" ${busy}>افزودن</button>
      </div>
    </form>`, 'cars');
}

function viewTariffs() {
  const types = state.data.carTypes || [];
  const list = types.length ? types.map(t => `
    <li class="row">
      <button class="link" type="button" data-action="open-tariff" data-id="${t.id}">${esc(t.name)}</button>
      <span class="grow"></span>
      <span class="muted">روشویی ${fmt(t.prices?.wash)} · جارو ${fmt(t.prices?.vacuum)} · واکس ${fmt(t.prices?.wax)}</span>
    </li>`).join('') : '<li class="empty">گروهی ثبت نشده است.</li>';
  return layout('تنظیم تعرفه‌ها', `<ul class="list">${list}</ul>`, 'manager');
}

function viewTariff(typeId) {
  const type = (state.data.carTypes || []).find(t => t.id === typeId);
  if (!type) return layout('تعرفه‌ها', '<p class="muted">گروه یافت نشد.</p>', 'tariffs');
  const p = type.prices || {};
  const busy = state.busy ? 'disabled' : '';
  return layout(`تعرفه‌های ${type.name}`, `
    <form class="card" data-form="tariff" data-id="${type.id}">
      <label class="field">روشویی (تومان)<input type="number" min="0" step="1" name="wash" value="${Number(p.wash || 0)}" ${busy}></label>
      <label class="field">جارو (تومان)<input type="number" min="0" step="1" name="vacuum" value="${Number(p.vacuum || 0)}" ${busy}></label>
      <label class="field">واکس داشبورد (تومان)<input type="number" min="0" step="1" name="wax" value="${Number(p.wax || 0)}" ${busy}></label>
      <button class="btn primary block" type="submit" ${busy}>${busy ? '<span class="spinner"></span>در حال ذخیره…' : 'ذخیره تعرفه‌ها'}</button>
    </form>`, 'tariffs');
}

function viewWorkers() {
  const workers = state.data.workers || [];
  const busy = state.busy ? 'disabled' : '';
  const list = workers.length ? workers.map(w => `
    <li class="row">
      <form class="inline grow" data-form="rename-worker" data-id="${w.id}">
        <input name="name" value="${esc(w.name)}" required ${busy}>
        <button class="btn" type="submit" ${busy}>ذخیره نام</button>
      </form>
      <button class="btn danger" type="button" data-action="remove-worker" data-id="${w.id}" ${busy}>حذف</button>
    </li>`).join('') : '<li class="empty">کارگری ثبت نشده است.</li>';

  return layout('فهرست کارگران', `
    <ul class="list">${list}</ul>
    <form class="card" data-form="add-worker">
      <h3>افزودن کارگر</h3>
      <div class="inline">
        <input name="name" placeholder="نام کارگر" required ${busy}>
        <button class="btn primary" type="submit" ${busy}>افزودن</button>
      </div>
    </form>`, 'manager');
}

function viewReports() {
  if (state.loadingArchives) {
    return layout(
      'گزارش کارکرد',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }
  const workers = state.data.workers || [];
  if (!state.report) state.report = defaultReport();
  const r = state.report;
  if (!r.workerIds) r.workerIds = workers.map(w => w.id);

  /* auto-compute default single-day report on first view */
  if (r.mode === 'day' && r.result === null) {
    computeReportFromState();
  }

  const selected = new Set(r.workerIds);
  const busy = state.busy ? 'disabled' : '';

  const checks = workers.map(w => `
    <label class="check">
      <input type="checkbox" name="worker" value="${w.id}" ${selected.has(w.id) ? 'checked' : ''} ${busy}>
      ${esc(w.name)}
    </label>`).join('') || '<p class="muted">کارگری ثبت نشده است.</p>';

  const modeToggle = `
    <div class="toolbar">
      <button type="button" class="btn ${r.mode === 'day' ? 'active' : ''}" data-action="report-mode" data-mode="day" ${busy}>یک روز</button>
      <button type="button" class="btn ${r.mode === 'range' ? 'active' : ''}" data-action="report-mode" data-mode="range" ${busy}>بازه تاریخی</button>
      <span class="grow"></span>
      ${r.mode === 'day' ? `<button type="button" class="btn" data-action="report-today" ${busy}>امروز</button>` : ''}
    </div>`;

  const dateFields = r.mode === 'day'
    ? `<label class="field">تاریخ ${makeJalaliPicker('day', r.day, !!busy)}</label>`
    : `<div class="grid2">
         <label class="field">از تاریخ ${makeJalaliPicker('start', r.start, !!busy)}</label>
         <label class="field">تا تاریخ ${makeJalaliPicker('end',   r.end,   !!busy)}</label>
       </div>`;

  let resultHtml = '';
  if (r.result) {
    const sortedInvoices = [...r.result.invoices].sort((a, b) => invTs(b) - invTs(a));
    const rows = sortedInvoices.length ? sortedInvoices.map(inv => `
      <tr>
        <td>${inv.number ? '#' + fmt(inv.number) : '—'}</td>
        <td>${faDate(invDate(inv))}</td>
        <td>${faTime(invDate(inv))}</td>
        <td>${esc(inv.customer || '—')}</td>
        <td>${esc(inv.carTypeName || '—')} / ${esc(inv.carName || '—')}</td>
        <td>${esc(inv.workerName || '—')}</td>
        <td>${esc(servicesLabel(inv))}</td>
        <td>${fmt(inv.tip)}</td>
        <td>${fmt(inv.discount)}</td>
        <td><strong>${fmt(inv.total)}</strong></td>
      </tr>`).join('')
      : '<tr><td colspan="10" class="empty">فاکتور نهایی‌شده‌ای در این بازه یافت نشد.</td></tr>';

    resultHtml = `
      <div class="card">
        <div class="stats">
          <div class="stat"><span class="num">${fmt(r.result.count)}</span><span>تعداد خودرو</span></div>
          <div class="stat"><span class="num">${fmt(r.result.total)}</span><span>جمع کل (تومان)</span></div>
          <div class="stat"><span class="num">${fmt(r.result.tips)}</span><span>جمع انعام (تومان)</span></div>
        </div>
      </div>
      <div class="card">
        <h3>فهرست فاکتورها</h3>
        <div class="table-wrap">
          <table>
            <thead><tr>
              <th>شماره</th><th>تاریخ</th><th>ساعت</th><th>مشتری</th><th>خودرو</th>
              <th>کارگر</th><th>خدمات</th><th>انعام</th><th>تخفیف</th><th>مبلغ کل</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  }

  return layout('گزارش کارکرد', `
    ${modeToggle}
    <form class="card" data-form="report">
      ${dateFields}
      <fieldset>
        <legend>کارگران</legend>
        <div class="inline" style="margin-bottom:.5rem">
          <button type="button" class="btn icon" data-action="select-all-workers" ${busy}>انتخاب همه</button>
          <button type="button" class="btn icon" data-action="deselect-all-workers" ${busy}>لغو انتخاب همه</button>
        </div>
        ${checks}
      </fieldset>
      <button class="btn primary block" type="submit" ${busy}>نمایش گزارش</button>
    </form>
    ${resultHtml}`, 'manager');
}

/* ================= views: invoices (shared, role-aware) ================= */
function invoiceRow(inv, manager) {
  const badgeMap = {
    [STATUS.DRAFT]: ['draft', 'پیش فاکتور'],
    [STATUS.SUBMITTED]: ['submitted', 'نهایی'],
    [STATUS.VOID]: ['void', 'حذف‌شده'],
  };
  const [cls, label] = badgeMap[inv.status] || ['draft', inv.status];
  const busy = state.busy ? 'disabled' : '';

  const actions = [];
  if (inv.status === STATUS.DRAFT)
    actions.push(`<button class="btn" type="button" data-action="open-invoice" data-id="${inv.id}" ${busy}>ادامه / ویرایش</button>`);
  if (manager && inv.status === STATUS.SUBMITTED)
    actions.push(`<button class="btn" type="button" data-action="open-invoice" data-id="${inv.id}" ${busy}>ویرایش</button>`);
  if (manager && inv.status !== STATUS.VOID)
    actions.push(`<button class="btn danger" type="button" data-action="delete-invoice" data-id="${inv.id}" ${busy}>حذف</button>`);

  return `
  <li class="row inv">
    <div class="inv-main">
      <div class="inv-line">
        <span class="badge ${cls}">${label}</span>
        ${inv.number ? `<span class="inv-num">فاکتور #${fmt(inv.number)}</span>` : ''}
        <span>${esc(inv.customer) || 'بدون نام'}</span>
        <span class="muted">${esc(inv.carTypeName || '—')} / ${esc(inv.carName || '—')}</span>
        <span class="muted">${esc(inv.workerName || 'کارگر تعیین نشده')}</span>
        <span class="grow"></span>
        <strong>${fmt(inv.total)} تومان</strong>
      </div>
      <div class="inv-line muted">
        <span>${faDate(invDate(inv))} ${faTime(invDate(inv))}</span>
        <span>${esc(servicesLabel(inv))}</span>
        ${inv.status === STATUS.VOID ? `<span>حذف: ${faDate(inv.deletedAt)} توسط ${esc(inv.deletedBy || '—')}</span>` : ''}
      </div>
    </div>
    <div class="inv-actions">${actions.join('')}</div>
  </li>`;
}

function viewInvoices() {
  if (state.loadingArchives) {
    const manager = isManager();
    const title = manager ? 'فاکتورها و پیش‌فاکتورها' : 'پیش‌فاکتورها';
    return layout(
      title,
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }
  const manager = isManager();
  const filter = manager ? (state.filter || 'all') : STATUS.DRAFT;
  const all = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const visible = manager ? all : all.filter(i => i.status === STATUS.DRAFT);

  const sorted = [...visible].sort((a, b) => invTs(b) - invTs(a));

  const filters = manager
    ? [['all', 'همه'], ['draft', 'پیش‌فاکتور'], ['submitted', 'نهایی'], ['void', 'حذف‌شده']]
    : [['draft', 'پیش‌فاکتور']];

  const list = sorted.filter(inv => filter === 'all' ? inv.status !== STATUS.VOID : inv.status === filter);
  const items = list.length
    ? list.map(inv => invoiceRow(inv, manager)).join('')
    : `<li class="empty">${manager ? 'موردی یافت نشد.' : 'پیش‌فاکتوری وجود ندارد.'}</li>`;
  const busy = state.busy ? 'disabled' : '';
  const title = manager ? 'فاکتورها و پیش‌فاکتورها' : 'پیش‌فاکتورها';

  return layout(title, `
    <div class="toolbar">
      ${filters.map(([v, l]) => `<button class="btn ${filter === v ? 'active' : ''}" type="button" data-action="filter" data-value="${v}">${l}</button>`).join('')}
      <span class="grow"></span>
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
      <button class="btn primary" type="button" data-action="new-invoice" ${busy}>فاکتور جدید</button>
    </div>
    <ul class="list">${items}</ul>`, homeRoute());
}

/* ================= views: offline ================= */
function viewOffline() {
  const items = offlineList();
  const busy = state.busy ? 'disabled' : '';
  const rows = items.length ? items.map(item => `
    <li class="row inv">
      <div class="inv-main">
        <div class="inv-line">
          <span class="badge offline">آفلاین</span>
          <span class="badge ${item.submit ? 'submitted' : 'draft'}">${item.submit ? 'نهایی' : 'پیش‌فاکتور'}</span>
          <span>${esc(item.payload.customer) || 'بدون نام'}</span>
          <span class="muted">${esc(item.carTypeName || '—')} / ${esc(item.carName || '—')}</span>
          <span class="muted">${esc(item.workerName || '—')}</span>
          <span class="grow"></span>
          <strong>${fmt(item.total)} تومان</strong>
        </div>
        <div class="inv-line muted">
          <span>ذخیره آفلاین: ${faDate(item.createdAt)} ${faTime(item.createdAt)}</span>
          <span>${esc(servicesLabel(item.payload))}</span>
        </div>
      </div>
      <div class="inv-actions">
        <button class="btn primary" type="button" data-action="offline-submit" data-id="${item.localId}" ${busy}>ارسال</button>
        <button class="btn" type="button" data-action="offline-edit" data-id="${item.localId}" ${busy}>ویرایش</button>
        <button class="btn danger" type="button" data-action="offline-delete" data-id="${item.localId}" ${busy}>حذف</button>
      </div>
    </li>`).join('') : '<li class="empty">موردی برای ارسال آفلاین وجود ندارد.</li>';

  const submitAllDisabled = !items.length || state.busy;

  return layout('آفلاین', `
    <div class="toolbar">
      <span class="muted">${items.length ? `${fmt(items.length)} مورد در انتظار ارسال` : 'همه موارد ارسال شده‌اند'}</span>
      <span class="grow"></span>
      <button class="btn primary" type="button" data-action="offline-submit-all" ${submitAllDisabled ? 'disabled' : ''}>ارسال همه</button>
    </div>
    <ul class="list">${rows}</ul>`, homeRoute());
}

/* ================= views: worker report ================= */
function viewWorkerReport() {
  if (state.loadingArchives) {
    return layout(
      'گزارش کارگران',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }
  const w = state.workerReport;
  if (!w) return layout('گزارش کارگران', '<p class="muted">داده‌ای موجود نیست.</p>', 'manager');

  const busy = state.busy || w.loading;

  let body;
  if (w.loading) {
    body = `<div class="card empty"><span class="spinner"></span>در حال بارگذاری گزارش…</div>`;
  } else if (w.error) {
    body = `<div class="alert error">${esc(w.error)}</div>`;
  } else if (w.result) {
    if (w.result.rows.length === 0) {
      body = `<div class="card empty">در این بازه تاریخی کاری ثبت نشده است.</div>`;
    } else {
      const expanded = w.expanded || {};
      const rowsHtml = w.result.rows.map(r => {
        const key = r.key || r.name;
        const isOpen = !!expanded[key];
        const invRows = (r.invoices || []).map(inv => `
          <tr>
            <td>${inv.number ? '#' + fmt(inv.number) : '—'}</td>
            <td>${faDate(inv.date)}</td>
            <td>${faTime(inv.date)}</td>
            <td>${esc(inv.customer || '—')}</td>
            <td>${esc(inv.services || '—')}</td>
            <td>${fmt(inv.tip)}</td>
            <td><strong>${fmt(inv.total)}</strong></td>
          </tr>`).join('');

        const expandedBlock = isOpen
          ? `<tr class="worker-invoices-row">
               <td colspan="4">
                 ${r.invoices && r.invoices.length
                   ? `<div class="table-wrap worker-invoices">
                        <table>
                          <thead><tr>
                            <th>شماره</th><th>تاریخ</th><th>ساعت</th><th>مشتری</th>
                            <th>خدمات</th><th>انعام</th><th>مبلغ کل</th>
                          </tr></thead>
                          <tbody>${invRows}</tbody>
                        </table>
                      </div>`
                   : '<div class="empty">فاکتوری در این بازه برای این کارگر ثبت نشده است.</div>'}
               </td>
             </tr>`
          : '';

        return `
          <tr>
            <td>
              <button type="button" class="btn icon" data-action="toggle-worker-expand"
                      data-key="${esc(key)}" ${busy ? 'disabled' : ''}
                      aria-expanded="${isOpen ? 'true' : 'false'}">${isOpen ? '▼' : '▶'}</button>
              ${esc(r.name)}
            </td>
            <td>${fmt(r.jobs)}</td>
            <td>${fmt(r.tips)} <span class="muted">تومان</span></td>
            <td><strong>${fmt(r.sum)}</strong> <span class="muted">تومان</span></td>
          </tr>
          ${expandedBlock}`;
      }).join('');

      body = `
        <div class="card">
          <div class="table-wrap">
            <table class="report-table">
              <thead>
                <tr>
                  <th>نام کارگر</th>
                  <th>تعداد کار</th>
                  <th>جمع انعام</th>
                  <th>جمع کل</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
              <tfoot>
                <tr>
                  <td>جمع کل</td>
                  <td>${fmt(w.result.totals.jobs)}</td>
                  <td>${fmt(w.result.totals.tips)} <span class="muted">تومان</span></td>
                  <td>${fmt(w.result.totals.sum)} <span class="muted">تومان</span></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>`;
    }
  } else {
    body = `<div class="card empty">برای مشاهده گزارش، بازه را انتخاب و «نمایش گزارش» را بزنید.</div>`;
  }

  return layout('گزارش کارگران', `
    <div class="card">
      <div class="grid2">
        <label class="field">از تاریخ ${makeJalaliPicker('start', w.start, busy)}</label>
        <label class="field">تا تاریخ ${makeJalaliPicker('end', w.end, busy)}</label>
      </div>
      <button class="btn primary block" type="button" data-action="run-worker-report" ${busy ? 'disabled' : ''}>
        ${w.loading ? '<span class="spinner"></span>در حال بارگذاری…' : 'نمایش گزارش'}
      </button>
    </div>
    ${body}`, 'manager');
}

async function runWorkerReport() {
  const w = state.workerReport;
  if (!w || w.loading || state.busy) return;

  let startTs, endTs;
  try {
    const sG = toGregorian(w.start.jy, w.start.jm, w.start.jd);
    const eG = toGregorian(w.end.jy, w.end.jm, w.end.jd);
    startTs = tehranDayStartMs(sG.gy, sG.gm, sG.gd);
    endTs   = tehranDayEndMs  (eG.gy, eG.gm, eG.gd);
  } catch {
    w.error = 'تاریخ نامعتبر است.';
    w.result = null; render(); return;
  }

  if (startTs > endTs) {
    w.error = 'تاریخ شروع نمی‌تواند بعد از تاریخ پایان باشد.';
    w.result = null; render(); return;
  }

  w.loading = true; w.error = ''; w.result = null; render();

  try {
    if (state.invoiceService) await state.invoiceService.loadCurrent();

    const all = state.invoiceService ? state.invoiceService.allInvoices() : [];
    const byWorker = new Map();

    for (const inv of all) {
      if (inv.status !== STATUS.SUBMITTED) continue;
      const ts = new Date(inv.submittedAt || inv.createdAt).getTime();
      if (!Number.isFinite(ts) || ts < startTs || ts > endTs) continue;

      const key = inv.workerId || inv.workerName || '—';
      const row = byWorker.get(key) || {
        key,
        name: inv.workerName || 'کارگر حذف‌شده',
        jobs: 0, tips: 0, sum: 0, invoices: [],
      };
      row.jobs += 1;
      row.tips += Number(inv.tip || 0);
      row.sum  += Number(inv.total || 0);
      row.invoices.push({
        number: inv.number,
        date: inv.submittedAt || inv.createdAt,
        customer: inv.customer,
        services: servicesLabel(inv),
        tip: Number(inv.tip || 0),
        total: Number(inv.total || 0),
      });
      byWorker.set(key, row);
    }

    const rows = [...byWorker.values()].sort((a, b) => b.sum - a.sum);
    for (const r of rows) {
      r.invoices.sort((a, b) => new Date(b.date) - new Date(a.date));
    }
    const totals = rows.reduce((acc, r) => ({
      jobs: acc.jobs + r.jobs,
      tips: acc.tips + r.tips,
      sum:  acc.sum  + r.sum,
    }), { jobs: 0, tips: 0, sum: 0 });

    w.result = { rows, totals, startTs, endTs };
  } catch (err) {
    w.error = 'بارگذاری گزارش ناموفق بود: ' + (err?.message || 'خطای نامشخص');
    w.result = null;
  } finally {
    w.loading = false;
    render();
  }
}

/* ================= views: cashier ================= */
function viewCashierHome() {
  const drafts = state.invoiceService
    ? state.invoiceService.current.filter(i => i.status === STATUS.DRAFT).length
    : 0;
  const today = dailyReport(todayISO());
  const count = offlineCount();
  return layout('منوی صندوق‌دار', `
    <div class="grid">
      <button class="tile" type="button" data-action="new-invoice">ثبت فاکتور جدید</button>
      <button class="tile" type="button" data-action="go" data-route="invoices">پیش‌فاکتورها${drafts ? ` (${fmt(drafts)})` : ''}</button>
      <button class="tile" type="button" data-action="go" data-route="daily">گزارش کار روز${today.count ? ` (${fmt(today.count)})` : ''}</button>
      <button class="tile" type="button" data-action="go" data-route="offline">آفلاین${count ? ` (${fmt(count)
