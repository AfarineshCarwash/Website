import { sha256Hex, decryptToken } from './crypto.js';
import { GitHubStore } from './github.js';
import { InvoiceService, CURRENT_PATH } from './invoices.js';
import {
  toJalaali, toGregorian, jalaaliMonthLength, JALALI_MONTHS,
} from './jalali.js';
import {
  GateError, computeTotal, SERVICE_NAMES, STATUS, ROLES,
  can, computeWorkerMonth, computeWorkerMonthWithCarry, getMonthRecord, jalaliMonthKey,
  setWorkerWage, toggleAbsence, addPayment, updatePayment, deletePayment,
} from './gate.js';

/* ================= helpers ================= */
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* ---------------- Tehran (IRST / UTC+3:30) time helpers ---------------- */
const TEHRAN_TZ = 'Asia/Tehran';
const TEHRAN_OFFSET_MS = 3.5 * 60 * 60 * 1000;   // Iran has no DST since 2022

/** Gregorian calendar parts of `date` as seen in Tehran. */
function tehranGregorianParts(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TEHRAN_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = t => Number(parts.find(p => p.type === t)?.value);
  return { gy: get('year'), gm: get('month'), gd: get('day') };
}

/** Jalali (jy, jm, jd) of `date` as seen in Tehran. */
function tehranJalali(date = new Date()) {
  const p = tehranGregorianParts(date);
  return toJalaali(p.gy, p.gm, p.gd);
}

/** Milliseconds for Tehran's [00:00:00.000, 23:59:59.999] of a Gregorian day. */
const tehranDayStartMs = (gy, gm, gd) => Date.UTC(gy, gm - 1, gd, 0, 0, 0, 0) - TEHRAN_OFFSET_MS;
const tehranDayEndMs   = (gy, gm, gd) => Date.UTC(gy, gm - 1, gd, 23, 59, 59, 999) - TEHRAN_OFFSET_MS;

/* ---------------- display / filter formatters (now Tehran-based) ---------------- */
const fmt = n => Number(n || 0).toLocaleString('fa-IR');
const uid = p => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const uuid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : uid('key'));

/** ISO date (YYYY-MM-DD) in Tehran time — used for report filtering. */
const isoDate = v => {
  const p = tehranGregorianParts(v);
  const pad = n => String(n).padStart(2, '0');
  return `${p.gy}-${pad(p.gm)}-${pad(p.gd)}`;
};
const todayISO = () => isoDate(new Date());

/** Jalali date + time in Tehran time — used for display only. */
const faDate = v => new Date(v).toLocaleDateString('fa-IR', { timeZone: TEHRAN_TZ });
const faTime = v => new Date(v).toLocaleTimeString('fa-IR', {
  timeZone: TEHRAN_TZ, hour: '2-digit', minute: '2-digit',
});

/** Display-date source: submittedAt if present, else createdAt. */
const invDate = inv => inv.submittedAt ?? inv.createdAt;

/** Sort key: actual ms timestamp of invDate — NOT the formatted string. */
const invTs = inv => {
  const v = invDate(inv);
  return v ? new Date(v).getTime() : 0;
};

const state = {
  data: null, user: null, store: null,
  invoiceService: null,
  route: { name: 'login' },
  draft: null, report: null, workerReport: null, filter: 'all',
  busy: false, loadingArchives: false,
  error: '', toast: '',
  lastOpError: null,
  saveOffline: false,
  ledgerMonth: null,
  ledgerSelectedDay: null,
};

const isManager    = () => state.user && state.user.role === ROLES.MANAGER;
const isAccountant = () => state.user && state.user.role === ROLES.ACCOUNTANT;
const homeRoute = () => ((isManager() || isAccountant()) ? 'manager' : 'cashierhome');
const roleLabel    = () => (isManager() ? 'مدیر' : (isAccountant() ? 'حسابدار' : 'صندوق‌دار'));
const actor = () => ({ username: state.user.username, role: state.user.role });

/* route guards — enforced on top of gate.js permissions */
const ROLE_ROUTES = {
  [ROLES.MANAGER]: [
    'manager', 'cars', 'cartype', 'tariffs', 'tariff', 'workers',
    'reports', 'invoices', 'cashier', 'worker-report', 'offline',
  ],
  [ROLES.ACCOUNTANT]: [
    // all manager routes +
    'manager', 'cars', 'cartype', 'tariffs', 'tariff', 'workers',
    'reports', 'invoices', 'cashier', 'worker-report', 'offline',
    // + accountant-specific routes
    'accountant', 'worker-ledger',
  ],
  [ROLES.CASHIER]: ['cashierhome', 'invoices', 'daily', 'cashier', 'offline'],
};

function isRouteAllowed(name) {
  if (!state.user) return false;
  const list = ROLE_ROUTES[state.user.role];
  return Array.isArray(list) && list.includes(name);
}

function newDraft() {
  /* Feature 5: new draft defaults to offline save when there is no connection */
  state.saveOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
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
  /* archives are lazy-loaded on first manager view that needs them */

  state.draft = newDraft();
  state.route = { name: homeRoute() };                   // manager for accountant
  if (user.role === ROLES.MANAGER || user.role === ROLES.ACCOUNTANT) {
    state.workerReport = defaultWorkerReport();          // shared view
  }
  if (user.role === ROLES.ACCOUNTANT) {
    const t = tehranJalali();
    state.ledgerMonth = { jy: t.jy, jm: t.jm };
    state.ledgerSelectedDay = null;
  }
  state.error = '';
  state.lastOpError = null;
}

async function runInvoiceOp(fn, successMessage) {
  if (state.busy) return null;
  state.busy = true;
  state.error = '';
  state.lastOpError = null;
  render();
  try {
    const result = await fn();
    const inv = result?.invoice;
    syncMetaFromInvoice(inv);
    state.toast = typeof successMessage === 'function'
      ? successMessage(result) : successMessage;
    return result;
  } catch (e) {
    state.lastOpError = e;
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
  if (state.busy) return null;                       // feature 3: no re-entry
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

/* Accountant ledger writes are online-only for MVP (offline invoice queue untouched) */
function ledgerWrite(op, successMessage) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    state.error = 'اتصال اینترنت برقرار نیست.';
    render();
    return Promise.resolve(null);
  }
  return runOp(op, successMessage);
}

/* ================= totals ================= */
function previewTotal(d) {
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

function refreshTotal() {
  const el = document.getElementById('invoice-total');
  if (el && state.draft) el.textContent = fmt(previewTotal(state.draft));
}

/* ================= offline queue ================= */
const OFFLINE_PREFIX = 'afarinesh:offline:v1:';
const offlineKey = () => OFFLINE_PREFIX + (state.user?.username || 'anon');

function readOfflineQueue() {
  if (!state.user) return [];
  try {
    const raw = localStorage.getItem(offlineKey());
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeOfflineQueue(list) {
  if (!state.user) return;
  try { localStorage.setItem(offlineKey(), JSON.stringify(list)); }
  catch (e) { console.warn('Offline queue write failed', e); }
}

function offlineCount() {
  return readOfflineQueue().length;
}

function isNetworkError(e) {
  if (!e) return false;
  if (e instanceof GateError) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (e instanceof TypeError) return true;
  const msg = String(e.message || e).toLowerCase();
  return /network|fetch|failed to fetch|load failed|offline|internet|timeout|abort|net::|err_internet|اتصال|شبکه/.test(msg);
}

function isValidationError(e) {
  if (e instanceof GateError) return true;
  const msg = String(e?.message || '').toLowerCase();
  return /یافت نشد|نامعتبر|وارد کنید|required|not found|invalid/.test(msg);
}

function syncMetaFromInvoice(inv) {
  if (!inv || !Number.isInteger(inv.number)) return;
  const curMeta = Number(state.data?.meta?.lastInvoiceNumber || 0);
  if (inv.number > curMeta) {
    state.data.meta = state.data.meta || {};
    state.data.meta.lastInvoiceNumber = inv.number;
  }
}

function findInvoiceByKey(key) {
  if (!state.invoiceService || !key) return null;
  const all = state.invoiceService.allInvoices ? state.invoiceService.allInvoices() : [];
  return all.find(inv => inv.idempotencyKey === key) || null;
}

function buildOfflineRecord(draft, mode) {
  const type = (state.data.carTypes || []).find(t => t.id === draft.carTypeId);
  const car = type ? (type.cars || []).find(c => c.id === draft.carId) : null;
  const worker = (state.data.workers || []).find(w => w.id === draft.workerId);
  return {
    id: uid('off'),
    idempotencyKey: draft.idempotencyKey || uuid(),
    payload: {
      id: draft.id || null,
      customer: draft.customer || '',
      carTypeId: draft.carTypeId || '',
      carId: draft.carId || '',
      workerId: draft.workerId || '',
      services: { ...draft.services },
      extras: (draft.extras || []).map(x => ({ desc: x.desc || '', amount: Number(x.amount || 0) })),
      tip: Number(draft.tip || 0),
      discount: Number(draft.discount || 0),
    },
    mode: mode === 'final' ? 'final' : 'draft',
    customer: draft.customer || '',
    carTypeName: type?.name || '',
    carName: car?.name || '',
    workerName: worker?.name || '',
    total: previewTotal(draft),
    createdAt: new Date().toISOString(),
    createdBy: actor(),
    attempts: 0,
    lastError: '',
    status: 'pending',
  };
}

function saveOfflineDraft(draft, mode) {
  const list = readOfflineQueue();
  const rec = buildOfflineRecord(draft, mode);
  const idx = list.findIndex(r => r.idempotencyKey === rec.idempotencyKey);
  if (idx >= 0) {
    const existing = list[idx];
    rec.id = existing.id;
    rec.createdAt = existing.createdAt;
    list[idx] = rec;
  } else {
    list.push(rec);
  }
  writeOfflineQueue(list);
  return rec;
}

function removeOfflineRecord(id) {
  writeOfflineQueue(readOfflineQueue().filter(r => r.id !== id));
}

function removeOfflineRecordByKey(key) {
  if (!key) return;
  const list = readOfflineQueue();
  const next = list.filter(r => r.idempotencyKey !== key);
  if (next.length !== list.length) writeOfflineQueue(next);
}

/* Feature 5: same reference/shape checks as the online path (gate rules) */
function validateDraft(d) {
  const types = state.data?.carTypes || [];
  const type = types.find(t => t.id === d.carTypeId);
  if (!d.carTypeId) throw new GateError('carTypeId', 'گروه خودرو را انتخاب کنید.');
  if (!type) throw new GateError('carTypeId', 'گروه خودرو یافت نشد.');
  if (!d.carId) throw new GateError('carId', 'خودرو را انتخاب کنید.');
  if (!(type.cars || []).some(c => c.id === d.carId))
    throw new GateError('carId', 'خودرو یافت نشد.');
  if (!d.workerId) throw new GateError('workerId', 'کارگر را انتخاب کنید.');
  if (!(state.data?.workers || []).some(w => w.id === d.workerId))
    throw new GateError('workerId', 'کارگر یافت نشد.');
  const anyService = !!(d.services && (d.services.wash || d.services.vacuum || d.services.wax));
  const anyExtra = (d.extras || []).some(
    x => String(x.desc || '').trim() || Number(x.amount || 0) > 0);
  if (!anyService && !anyExtra)
    throw new GateError('services', 'حداقل یک خدمت را انتخاب کنید.');
  if (Number(d.tip || 0) < 0 || Number(d.discount || 0) < 0)
    throw new GateError('amount', 'مبالغ نمی‌توانند منفی باشند.');
}

function updateOfflineRecord(id, patch) {
  const list = readOfflineQueue();
  const idx = list.findIndex(r => r.id === id);
  if (idx < 0) return;
  list[idx] = { ...list[idx], ...patch };
  writeOfflineQueue(list);
}

function draftFromOfflineRecord(rec) {
  return {
    id: rec.payload.id || null,
    idempotencyKey: rec.idempotencyKey,
    status: STATUS.DRAFT,
    number: null,
    customer: rec.payload.customer || '',
    carTypeId: rec.payload.carTypeId || '',
    carId: rec.payload.carId || '',
    workerId: rec.payload.workerId || '',
    services: {
      wash: !!(rec.payload.services && rec.payload.services.wash),
      vacuum: !!(rec.payload.services && rec.payload.services.vacuum),
      wax: !!(rec.payload.services && rec.payload.services.wax),
    },
    extras: (rec.payload.extras || []).map(x => ({ desc: x.desc || '', amount: Number(x.amount || 0) })),
    tip: Number(rec.payload.tip || 0),
    discount: Number(rec.payload.discount || 0),
  };
}

async function sendOfflineRecord(rec) {
  if (!state.invoiceService) throw new Error('برای ارسال، ابتدا وارد حساب کاربری شوید.');
  const existing = findInvoiceByKey(rec.idempotencyKey);

  /* True idempotent retry: this queued *final* submission already succeeded.
     Any other match (a draft edit, or a draft that was finalized meanwhile)
     must reach saveInvoice so it is updated / finalized, not discarded. */
  if (existing && rec.mode === 'final' && existing.status === STATUS.SUBMITTED) {
    syncMetaFromInvoice(existing);
    removeOfflineRecord(rec.id);
    return { ok: true, already: true, invoice: existing };
  }

  const submit = rec.mode === 'final';
  const payload = { ...rec.payload, idempotencyKey: rec.idempotencyKey };
  const result = await state.invoiceService.saveInvoice(payload, actor(), { submit });
  const inv = result?.invoice;
  syncMetaFromInvoice(inv);
  removeOfflineRecord(rec.id);
  if (result?.deduped) return { ok: true, already: true, invoice: inv, result };
  return { ok: true, invoice: inv, result };
}

async function retryOfflineRecord(rec) {
  if (state.busy) return;
  if (!state.invoiceService) {
    state.error = 'برای ارسال، ابتدا وارد حساب کاربری شوید.';
    render(); return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    state.error = 'اتصال اینترنت برقرار نیست.';
    render(); return;
  }
  state.busy = true; state.error = ''; render();
  try {
    const result = await sendOfflineRecord(rec);
    state.toast = result.already
      ? (rec.mode === 'draft'
          ? 'این فاکتور قبلاً نهایی شده است؛ رکورد از صف حذف شد.'
          : 'این فاکتور قبلاً ثبت شده بود و از صف حذف شد.')
      : (rec.mode === 'final' && result.invoice?.number
          ? `فاکتور نهایی #${fmt(result.invoice.number)} ارسال شد.`
          : (rec.mode === 'final'
              ? 'فاکتور نهایی آفلاین ارسال شد.'
              : 'پیش‌فاکتور آفلاین ارسال شد.'));
  } catch (e) {
    const list = readOfflineQueue();
    const idx = list.findIndex(r => r.id === rec.id);
    if (idx >= 0) {
      list[idx].attempts = Number(list[idx].attempts || 0) + 1;
      list[idx].lastError = e?.message || 'خطای نامشخص';
      list[idx].status = isValidationError(e) ? 'failed' : 'pending';
      writeOfflineQueue(list);
    }
    state.error = 'ارسال ناموفق بود: ' + (e?.message || 'خطای نامشخص');
  } finally {
    state.busy = false; render();
  }
}

async function retryAllOffline() {
  if (state.busy) return;
  if (!state.invoiceService) {
    state.error = 'برای ارسال، ابتدا وارد حساب کاربری شوید.';
    render(); return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    state.error = 'اتصال اینترنت برقرار نیست.';
    render(); return;
  }
  const initial = readOfflineQueue();
  if (!initial.length) {
    state.toast = 'صف آفلاین خالی است.';
    render(); return;
  }
  state.busy = true; state.error = ''; render();
  let ok = 0, fail = 0;
  try {
    for (const rec of initial) {
      const cur = readOfflineQueue().find(r => r.id === rec.id);
      if (!cur) continue;
      try {
        await sendOfflineRecord(cur);
        ok++;
      } catch (e) {
        fail++;
        const list = readOfflineQueue();
        const idx = list.findIndex(r => r.id === cur.id);
        if (idx >= 0) {
          list[idx].attempts = Number(list[idx].attempts || 0) + 1;
          list[idx].lastError = e?.message || 'خطای نامشخص';
          list[idx].status = isValidationError(e) ? 'failed' : 'pending';
          writeOfflineQueue(list);
        }
      }
    }
    state.toast = fail
      ? `${fmt(ok)} فاکتور ارسال شد، ${fmt(fail)} ناموفق.`
      : `${fmt(ok)} فاکتور با موفقیت ارسال شد.`;
  } finally {
    state.busy = false; render();
  }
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

function gregorianToISO(g) {
  const pad = n => String(n).padStart(2, '0');
  return `${g.gy}-${pad(g.gm)}-${pad(g.gd)}`;
}

function isoFromJalali(j) {
  return gregorianToISO(toGregorian(j.jy, j.jm, j.jd));
}

function deriveRangeISO(r) {
  if (r.mode === 'day') {
    const d = isoFromJalali(r.day);
    return { start: d, end: d };
  }
  const start = isoFromJalali(r.start);
  const end = isoFromJalali(r.end);
  return { start, end };
}

function defaultWorkerReport() {
  const t = tehranJalali();
  return {
    mode: 'day',
    day: { jy: t.jy, jm: t.jm, jd: t.jd },
    start: { jy: t.jy, jm: t.jm, jd: 1 },
    end:   { jy: t.jy, jm: t.jm, jd: t.jd },
    loading: false, error: '', result: null,
    expanded: new Set(),
  };
}

function defaultReport() {
  const t = tehranJalali();
  return {
    mode: 'day',
    day: { jy: t.jy, jm: t.jm, jd: t.jd },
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

function computeReport({ mode, day, start, end, workerIds }) {
  const range = deriveRangeISO({ mode, day, start, end });
  const all = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const ids = Array.isArray(workerIds) ? workerIds : [];
  const set = new Set(ids);
  if (set.size === 0) return { invoices: [], count: 0, total: 0, tips: 0 };

  const invoices = all.filter(inv => {
    if (inv.status !== STATUS.SUBMITTED) return false;
    const d = isoDate(inv.submittedAt || inv.createdAt);
    if (range.start && d < range.start) return false;
    if (range.end && d > range.end) return false;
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

function servicesLabel(inv) {
  const names = [];
  for (const k of ['wash', 'vacuum', 'wax']) if (inv.services && inv.services[k]) names.push(SERVICE_NAMES[k]);
  (inv.extras || []).forEach(x => names.push(`${x.desc || 'متفرقه'}${x.amount ? ` (${fmt(x.amount)})` : ''}`));
  return names.join('، ') || '—';
}

/* ================= layout ================= */
function layout(title, body, back) {
  return `
  <header class="topbar">
    <span class="brand">کارواش آفرینش</span>
    <span class="spacer"></span>
    <span class="who">${esc(state.user.username)} · ${roleLabel()}</span>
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
  const off = offlineCount();
  const title = isAccountant() ? 'منوی حسابدار' : 'منوی مدیر';
  return layout(title, `
    <div class="grid">
      <button class="tile" type="button" data-action="go" data-route="cars">مدیریت خودروها</button>
      <button class="tile" type="button" data-action="go" data-route="tariffs">تنظیم تعرفه‌ها</button>
      <button class="tile" type="button" data-action="go" data-route="workers">فهرست کارگران</button>
      <button class="tile" type="button" data-action="go" data-route="invoices">فاکتورها</button>
      <button class="tile" type="button" data-action="go" data-route="reports">گزارش کارکرد</button>
      <button class="tile" type="button" data-action="go" data-route="worker-report">گزارش کارگران</button>
      <button class="tile" type="button" data-action="go" data-route="offline">آفلاین${off ? ` (${fmt(off)})` : ''}</button>
      <button class="tile" type="button" data-action="new-invoice">ثبت فاکتور</button>
      ${isAccountant()
        ? `<button class="tile" type="button" data-action="go" data-route="accountant">دفتر کارگران (حسابداری)</button>`
        : ''}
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

  if (!r.mode) {
    r.mode = 'day';
    r.day = { ...tehranJalali() };
  }
  if (!r.day) r.day = { ...tehranJalali() };
  if (!r.workerIds) r.workerIds = workers.map(w => w.id);

  const selected = new Set(r.workerIds);
  const busy = state.busy ? 'disabled' : '';

  const selectedCount = workers.filter(w => selected.has(w.id)).length;
  const allSelected = workers.length > 0 && selectedCount === workers.length;
  const legend = selectedCount === 0
    ? 'کارگران (هیچ کارگری انتخاب نشده است)'
    : `کارگران (${fmt(selectedCount)} از ${fmt(workers.length)})`;

  const checks = workers.map(w => `
    <label class="check">
      <input type="checkbox" name="worker" value="${w.id}" ${selected.has(w.id) ? 'checked' : ''} ${busy}>
      ${esc(w.name)}
    </label>`).join('') || '<p class="muted">کارگری ثبت نشده است.</p>';

  const master = workers.length ? `
    <label class="check master">
      <input type="checkbox" data-master="workers" ${allSelected ? 'checked' : ''} ${busy}>
      <strong>همه کارگران</strong>
    </label>` : '';

  const dateFields = r.mode === 'day'
    ? `<label class="field">تاریخ ${makeJalaliPicker('day', r.day, !!busy)}</label>`
    : `<div class="grid2">
         <label class="field">از تاریخ ${makeJalaliPicker('start', r.start, !!busy)}</label>
         <label class="field">تا تاریخ ${makeJalaliPicker('end',   r.end,   !!busy)}</label>
       </div>`;

  let resultHtml = '';
  if (r.result) {
    if (Array.isArray(r.workerIds) && r.workerIds.length === 0) {
      resultHtml = `<div class="card empty">هیچ کارگری انتخاب نشده است.</div>`;
    } else {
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
  }

  return layout('گزارش کارکرد', `
    <form class="card" data-form="report">
      <div class="toolbar">
        <button class="btn ${r.mode === 'day' ? 'active' : ''}" type="button" data-action="set-report-mode" data-value="day" ${busy}>یک روز</button>
        <button class="btn ${r.mode === 'range' ? 'active' : ''}" type="button" data-action="set-report-mode" data-value="range" ${busy}>بازه تاریخی</button>
      </div>
      ${dateFields}
      <fieldset>
        <legend>${legend}</legend>
        ${master}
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
    const manager = isManager() || isAccountant();
    const title = manager ? 'فاکتورها و پیش‌فاکتورها' : 'پیش‌فاکتورها';
    return layout(
      title,
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }
  const manager = isManager() || isAccountant();     // ← change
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
  const off = offlineCount();

  return layout(title, `
    <div class="toolbar">
      ${filters.map(([v, l]) => `<button class="btn ${filter === v ? 'active' : ''}" type="button" data-action="filter" data-value="${v}">${l}</button>`).join('')}
      <span class="grow"></span>
      ${off ? `<button class="btn" type="button" data-action="go" data-route="offline">آفلاین (${fmt(off)})</button>` : ''}
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
      <button class="btn primary" type="button" data-action="new-invoice" ${busy}>فاکتور جدید</button>
    </div>
    <ul class="list">${items}</ul>`, homeRoute());
}

function viewWorkerReport() {
  if (state.loadingArchives) {
    return layout(
      'گزارش کارگران',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }
  const w = state.workerReport;
  if (!w) return layout('گزارش کارگران', '<p class="muted">داده‌ای موجود نیست.</p>', 'manager');

  if (!w.mode) {
    w.mode = 'day';
    w.day = { ...tehranJalali() };
  }
  if (!w.day) w.day = { ...tehranJalali() };
  if (!w.expanded) w.expanded = new Set();

  const busy = state.busy || w.loading;

  const dateFields = w.mode === 'day'
    ? `<label class="field">تاریخ ${makeJalaliPicker('day', w.day, busy)}</label>`
    : `<div class="grid2">
         <label class="field">از تاریخ ${makeJalaliPicker('start', w.start, busy)}</label>
         <label class="field">تا تاریخ ${makeJalaliPicker('end', w.end, busy)}</label>
       </div>`;

  let body;
  if (w.loading) {
    body = `<div class="card empty"><span class="spinner"></span>در حال بارگذاری گزارش…</div>`;
  } else if (w.error) {
    body = `<div class="alert error">${esc(w.error)}</div>`;
  } else if (w.result) {
    if (w.result.rows.length === 0) {
      body = `<div class="card empty">در این بازه تاریخی کاری ثبت نشده است.</div>`;
    } else {
      const rowsHtml = w.result.rows.map(r => {
        const isExpanded = w.expanded.has(r.key);
        const mainRow = `
          <tr>
            <td>
              <button class="btn icon" type="button" data-action="toggle-worker-expand" data-key="${esc(r.key)}" ${busy ? 'disabled' : ''}>${isExpanded ? '▾' : '▸'}</button>
              <span>${esc(r.name)}</span>
            </td>
            <td>${fmt(r.jobs)}</td>
            <td>${fmt(r.tips)} <span class="muted">تومان</span></td>
            <td><strong>${fmt(r.sum)}</strong> <span class="muted">تومان</span></td>
          </tr>`;
        if (!isExpanded) return mainRow;

        const invs = r.invoices || [];
        const nested = invs.length
          ? `<div class="table-wrap">
               <table class="nested-table">
                 <thead><tr>
                   <th>شماره</th><th>تاریخ</th><th>ساعت</th><th>مشتری</th>
                   <th>خودرو</th><th>خدمات</th><th>انعام</th><th>مبلغ کل</th>
                 </tr></thead>
                 <tbody>
                   ${invs.map(inv => `
                     <tr>
                       <td>${inv.number ? '#' + fmt(inv.number) : '—'}</td>
                       <td>${faDate(inv.date)}</td>
                       <td>${faTime(inv.date)}</td>
                       <td>${esc(inv.customer || '—')}</td>
                       <td>${esc(inv.carTypeName || '—')} / ${esc(inv.carName || '—')}</td>
                       <td>${esc(servicesLabel(inv))}</td>
                       <td>${fmt(inv.tip)}</td>
                       <td><strong>${fmt(inv.total)}</strong></td>
                     </tr>`).join('')}
                 </tbody>
               </table>
             </div>`
          : `<p class="muted">فاکتوری برای این کارگر در این بازه یافت نشد.</p>`;

        return mainRow + `<tr class="worker-invoices-row"><td colspan="4">${nested}</td></tr>`;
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
      <div class="toolbar">
        <button class="btn ${w.mode === 'day' ? 'active' : ''}" type="button" data-action="set-worker-report-mode" data-value="day" ${busy ? 'disabled' : ''}>یک روز</button>
        <button class="btn ${w.mode === 'range' ? 'active' : ''}" type="button" data-action="set-worker-report-mode" data-value="range" ${busy ? 'disabled' : ''}>بازه تاریخی</button>
      </div>
      ${dateFields}
      <button class="btn primary block" type="button" data-action="run-worker-report" ${busy ? 'disabled' : ''}>
        ${w.loading ? '<span class="spinner"></span>در حال بارگذاری…' : 'نمایش گزارش'}
      </button>
    </div>
    ${body}`, 'manager');
}

async function runWorkerReport() {
  const w = state.workerReport;
  if (!w || w.loading || state.busy) return;

  if (!w.mode) {
    w.mode = 'day';
    w.day = { ...tehranJalali() };
  }
  if (!w.day) w.day = { ...tehranJalali() };
  if (!w.expanded) w.expanded = new Set();

  let sG, eG, startISO, endISO, startTs, endTs;
  try {
    if (w.mode === 'day') {
      sG = toGregorian(w.day.jy, w.day.jm, w.day.jd);
      eG = sG;
    } else {
      sG = toGregorian(w.start.jy, w.start.jm, w.start.jd);
      eG = toGregorian(w.end.jy, w.end.jm, w.end.jd);
    }
    startISO = gregorianToISO(sG);
    endISO = gregorianToISO(eG);
    startTs = tehranDayStartMs(sG.gy, sG.gm, sG.gd);
    endTs = tehranDayEndMs(eG.gy, eG.gm, eG.gd);
  } catch {
    w.error = 'تاریخ نامعتبر است.';
    w.result = null; render(); return;
  }

  if (startISO > endISO) {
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
      let row = byWorker.get(key);
      if (!row) {
        row = { key, name: inv.workerName || 'کارگر حذف‌شده', jobs: 0, tips: 0, sum: 0, invoices: [] };
        byWorker.set(key, row);
      }
      row.jobs += 1;
      row.tips += Number(inv.tip || 0);
      row.sum  += Number(inv.total || 0);
      const when = inv.submittedAt || inv.createdAt;
      row.invoices.push({
        id: inv.id,
        number: inv.number,
        date: when,
        ts,
        customer: inv.customer || '',
        carTypeName: inv.carTypeName || '',
        carName: inv.carName || '',
        services: inv.services || {},
        extras: (inv.extras || []).map(x => ({ desc: x.desc || '', amount: Number(x.amount || 0) })),
        tip: Number(inv.tip || 0),
        discount: Number(inv.discount || 0),
        total: Number(inv.total || 0),
      });
    }

    const rows = [...byWorker.values()].sort((a, b) => b.sum - a.sum);
    for (const row of rows) row.invoices.sort((a, b) => (b.ts || 0) - (a.ts || 0));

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

/* ================= views: offline queue ================= */
function viewOffline() {
  if (state.loadingArchives) {
    return layout(
      'آفلاین',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      homeRoute());
  }

  const queue = readOfflineQueue();
  const busy = state.busy ? 'disabled' : '';
  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const offlineHint = !online
    ? `<div class="alert error">اتصال اینترنت برقرار نیست. ارسال فاکتورها پس از اتصال مجدد امکان‌پذیر است.</div>`
    : '';
  const noSession = !state.invoiceService
    ? `<div class="alert error">برای ارسال فاکتورها ابتدا وارد حساب کاربری شوید.</div>`
    : '';

  const items = queue.length ? queue.map(rec => {
    const modeLabel = rec.mode === 'final' ? 'نهایی آفلاین' : 'پیش‌فاکتور آفلاین';
    const disabledSend = state.busy || !online || !state.invoiceService;
    const sendTitle = !online
      ? 'اتصال اینترنت برقرار نیست'
      : (!state.invoiceService ? 'ابتدا وارد شوید' : '');

    return `
    <li class="row inv">
      <div class="inv-main">
        <div class="inv-line">
          <span class="badge offline">${modeLabel}</span>
          <span>${esc(rec.customer) || 'بدون نام'}</span>
          <span class="muted">${esc(rec.carTypeName || '—')} / ${esc(rec.carName || '—')}</span>
          <span class="muted">${esc(rec.workerName || 'کارگر تعیین نشده')}</span>
          <span class="grow"></span>
          <strong>${fmt(rec.total)} تومان</strong>
        </div>
        <div class="inv-line muted">
          <span>${faDate(rec.createdAt)} ${faTime(rec.createdAt)}</span>
          <span>تلاش‌ها: ${fmt(rec.attempts || 0)}</span>
          ${rec.status === 'failed' ? `<span class="badge void">ناموفق</span>` : ''}
          ${rec.lastError ? `<span>خطای آخر: ${esc(rec.lastError)}</span>` : ''}
        </div>
      </div>
      <div class="inv-actions">
        <button class="btn primary" type="button" data-action="offline-retry" data-id="${esc(rec.id)}" ${disabledSend ? 'disabled' : ''} title="${esc(sendTitle)}">ارسال / تلاش مجدد</button>
        <button class="btn" type="button" data-action="offline-edit" data-id="${esc(rec.id)}" ${state.busy ? 'disabled' : ''}>ادامه ویرایش</button>
        <button class="btn danger" type="button" data-action="offline-delete" data-id="${esc(rec.id)}" ${state.busy ? 'disabled' : ''}>حذف</button>
      </div>
    </li>`;
  }).join('') : '<li class="empty">فاکتوری در صف آفلاین وجود ندارد.</li>';

  return layout('آفلاین', `
    ${offlineHint}
    ${noSession}
    <div class="toolbar">
      <span class="muted">${fmt(queue.length)} فاکتور در صف آفلاین</span>
      <span class="grow"></span>
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
      <button class="btn primary" type="button" data-action="offline-retry-all" ${state.busy || !online || !state.invoiceService || !queue.length ? 'disabled' : ''}>ارسال همه</button>
    </div>
    <ul class="list">${items}</ul>
    <p class="muted">فاکتورهای آفلاین با کلید یکتا ذخیره می‌شوند؛ ارسال مجدد باعث ثبت تکراری نمی‌شود.</p>`,
    homeRoute());
}

/* ================= views: accountant ================= */
const WEEKDAYS_FA = ['شنبه', 'یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه'];
const monthLabel = (jy, jm) => `${JALALI_MONTHS[jm - 1] || ''} ${jy}`;
const fmtRatio = n => Number(n).toLocaleString('fa-IR', { maximumFractionDigits: 2 });

function currentLedgerMonth() {
  if (!state.ledgerMonth) {
    const t = tehranJalali();
    state.ledgerMonth = { jy: t.jy, jm: t.jm };
  }
  return state.ledgerMonth;
}

function makeLedgerMonthPicker(val, disabled = false) {
  const d = disabled ? 'disabled' : '';
  const cy = tehranJalali().jy;
  let years = '';
  for (let y = cy - 3; y <= cy + 1; y++)
    years += `<option value="${y}" ${val.jy === y ? 'selected' : ''}>${y}</option>`;
  const months = JALALI_MONTHS.map((name, i) =>
    `<option value="${i + 1}" ${val.jm === i + 1 ? 'selected' : ''}>${name}</option>`).join('');
  return `<div class="jalali-picker">
    <select data-ledger-month="jm" ${d}>${months}</select>
    <select data-ledger-month="jy" ${d}>${years}</select>
  </div>`;
}

function ratioCell(ratio) {
  if (ratio == null || !Number.isFinite(ratio)) return '<span class="muted">—</span>';
  const cls = ratio < 1 ? 'low' : (ratio >= 2 ? 'high' : 'mid');
  return `<span class="ratio-badge ${cls}">${fmtRatio(ratio)}</span>`;
}

function ledgerRows(monthKey, invoices, today) {
  const data = state.data || {};
  const workers = data.workers || [];
  const known = new Set(workers.map(w => w.id));
  const orphanIds = Object.keys(data.workerLedger || {}).filter(id => !known.has(id));

  const entries = [
    ...workers.map(w => ({ worker: w, deleted: false })),
    ...orphanIds.map(id => ({
      worker: { id, name: 'کارگر حذف‌شده', dailyWage: 0 },
      deleted: true,
    })),
  ];

  return entries.map(({ worker, deleted }) => {
    const m = computeWorkerMonthWithCarry({ worker, monthKey, data, invoices, today });
    return { worker, deleted, m };
  });
}

function viewAccountantLedger() {
  if (state.loadingArchives) {
    return layout('دفتر کارگران',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>');
  }

  const month = currentLedgerMonth();
  const monthKey = jalaliMonthKey(month.jy, month.jm);
  const today = tehranJalali();
  const invoices = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const rows = ledgerRows(monthKey, invoices, today);
  const busy = state.busy ? 'disabled' : '';

  const toolbar = `
    <div class="toolbar">
      <span class="muted">ماه:</span>
      ${makeLedgerMonthPicker(month, !!busy)}
      <span class="grow"></span>
      <span class="muted">${monthLabel(month.jy, month.jm)}</span>
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
    </div>`;

  if (!rows.length) {
    return layout('دفتر کارگران', `${toolbar}<div class="card empty">کارگری ثبت نشده است.</div>`);
  }

  const bodyRows = rows.map(({ worker, deleted, m }) => `
    <tr>
      <td>
        ${deleted
          ? `<span class="muted">${esc(worker.name)}</span>`
          : `<button class="link" type="button" data-action="open-worker-ledger" data-id="${esc(worker.id)}">${esc(worker.name)}</button>`}
      </td>
      <td>${fmt(m.dailyWage)}</td>
      <td>${fmt(m.daysWorked)}${m.absentDays.length ? ` <span class="muted">(${fmt(m.absentDays.length)} غیبت)</span>` : ''}</td>
      <td>${fmt(m.monthlySalary)}</td>
      <td>${fmt(m.paid)}</td>
      <td>${fmt(m.openingBalance)}</td>
      <td>${m.balance < 0 ? `<strong class="neg">${fmt(m.balance)}</strong>` : fmt(m.balance)}</td>
      <td>${fmt(m.revenue)}</td>
      <td>${fmt(m.tips)}</td>
      <td>${fmt(m.invoiceCount)}</td>
      <td>${m.revenuePerDay == null ? '<span class="muted">—</span>' : fmtRatio(m.revenuePerDay)}</td>
      <td>${ratioCell(m.wageRatio)}</td>
    </tr>`).join('');

  const totals = rows.reduce((acc, { m }) => {
    acc.daysWorked += m.daysWorked;
    acc.monthlySalary += m.monthlySalary;
    acc.paid += m.paid;
    acc.opening += m.openingBalance;
    acc.balance += m.balance;
    acc.revenue += m.revenue;
    acc.tips += m.tips;
    acc.invoiceCount += m.invoiceCount;
    acc.shopRevenue += m.shopRevenue;
    return acc;
  }, {
    daysWorked: 0, monthlySalary: 0, paid: 0, opening: 0, balance: 0,
    revenue: 0, tips: 0, invoiceCount: 0, shopRevenue: 0,
  });

  return layout('دفتر کارگران', `
    ${toolbar}
    <div class="table-wrap">
      <table class="report-table">
        <thead>
          <tr>
            <th>نام کارگر</th>
            <th>دستمزد روزانه</th>
            <th>روزهای کار</th>
            <th>دستمزد ماه</th>
            <th>پرداختی</th>
            <th>مانده از قبل</th>
            <th>مانده</th>
            <th>درآمد کارگر</th>
            <th>جمع انعام</th>
            <th>تعداد فاکتور</th>
            <th>درآمد روزانه</th>
            <th>نسبت درآمد/دستمزد</th>
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
        <tfoot>
          <tr>
            <td>جمع کل</td>
            <td>—</td>
            <td>${fmt(totals.daysWorked)}</td>
            <td>${fmt(totals.monthlySalary)}</td>
            <td>${fmt(totals.paid)}</td>
            <td>${fmt(totals.opening)}</td>
            <td class="${totals.balance < 0 ? 'neg' : ''}">${fmt(totals.balance)}</td>
            <td>${fmt(totals.revenue)}</td>
            <td>${fmt(totals.tips)}</td>
            <td>${fmt(totals.invoiceCount)}</td>
            <td>—</td>
            <td>${ratioCell(totals.monthlySalary > 0 ? totals.shopRevenue / totals.monthlySalary : null)}</td>
          </tr>
        </tfoot>
      </table>
    </div>`, 'manager');
}

function viewWorkerLedger(workerId) {
  if (state.loadingArchives) {
    return layout('دفتر کارگر',
      '<div class="card empty"><span class="spinner"></span>در حال بارگذاری آرشیو…</div>',
      'accountant');
  }

  const data = state.data || {};
  const workers = data.workers || [];
  const worker = workers.find(w => w.id === workerId) || null;
  const ledger = (data.workerLedger || {})[workerId] || {};
  const deleted = !worker;

  if (deleted && !Object.keys(ledger).length) {
    return layout('دفتر کارگر', '<div class="card empty">کارگر یافت نشد.</div>', 'accountant');
  }

  const month = currentLedgerMonth();
  const monthKey = jalaliMonthKey(month.jy, month.jm);
  const today = tehranJalali();
  const invoices = state.invoiceService ? state.invoiceService.allInvoices() : [];
  const rec = ledger[monthKey] || null;

  const w = worker || { id: workerId, name: 'کارگر حذف‌شده', dailyWage: 0 };
  const m = computeWorkerMonthWithCarry({ worker: w, monthKey, data, invoices, today });

  const busy = state.busy ? 'disabled' : '';
  const canEdit = !deleted;
  const displayName = deleted ? 'کارگر حذف‌شده' : worker.name;

  /* ---- wage form ---- */
  const snapshotDiffers = rec && rec.wage != null && Number(rec.wage) !== Number(worker?.dailyWage || 0);

  const wageForm = canEdit ? `
    <form class="card" data-form="set-wage">
      <label class="field">دستمزد روزانه (تومان)
        <input type="number" min="0" step="1" name="dailyWage"
               value="${Number(worker.dailyWage || 0)}" ${busy}>
      </label>
      ${snapshotDiffers
        ? `<p class="muted">دستمزد ثبت‌شده برای این ماه (${fmt(rec.wage)}) با دستمزد روزانه فعلی کارگر (${fmt(worker.dailyWage)}) متفاوت است. تغییر دستمزد، مقدار این ماه را نیز به‌روزرسانی می‌کند.</p>`
        : `<p class="muted">تغییر دستمزد روزانه، مقدار این ماه را نیز به‌روزرسانی می‌کند.</p>`}
      <button class="btn primary block" type="submit" ${busy}>ذخیره دستمزد</button>
    </form>` : `<div class="banner">این کارگر حذف شده است؛ اطلاعات فقط برای مشاهده نمایش داده می‌شود.</div>`;

  /* ---- calendar ---- */
  const gFirst = toGregorian(m.jy, m.jm, 1);
  const firstDow = new Date(Date.UTC(gFirst.gy, gFirst.gm - 1, gFirst.gd)).getUTCDay();
  const offset = (firstDow + 1) % 7;   // Saturday = 0

  const payByDay = new Map();
  for (const p of m.payments)
    payByDay.set(p.day, (payByDay.get(p.day) || 0) + p.amount);

  const absentSet = new Set(m.absentDays);
  let cells = '';
  for (let k = 0; k < offset; k++) cells += '<span class="cal-cell cal-empty" aria-hidden="true"></span>';

  for (let day = 1; day <= m.lastDay; day++) {
    const future = day > m.maxCountDay;
    const absent = absentSet.has(day);
    const selected = state.ledgerSelectedDay === day;
    const pay = payByDay.get(day) || 0;
    const cls = [
      'cal-cell',
      future ? 'future' : (absent ? 'absent' : 'present'),
      selected ? 'selected' : '',
    ].join(' ');
    const badge = pay > 0 ? `<span class="pay-badge">${fmt(pay)}</span>` : '';

    if (future) {
      cells += `<span class="${cls}" aria-disabled="true">
        <span class="cal-day">${fmt(day)}</span>${badge}</span>`;
    } else {
      cells += `<button type="button" class="${cls}"
        data-action="select-ledger-day" data-day="${day}"
        aria-pressed="${selected}">
        <span class="cal-day">${fmt(day)}</span>${badge}</button>`;
    }
  }

  /* ---- day panel ---- */
  const sel = state.ledgerSelectedDay;
  let dayPanel = '';
  if (sel && sel >= 1 && sel <= m.maxCountDay) {
    const dayPayments = m.payments.filter(p => p.day === sel);
    const daySum = dayPayments.reduce((s, p) => s + p.amount, 0);
    const isAbsent = absentSet.has(sel);

    const payRows = dayPayments.length ? dayPayments.map(p => `
      <li class="payment-row">
        <form class="inline" data-form="update-payment" data-id="${esc(p.id)}">
          <input type="number" name="amount" min="0" step="1" value="${p.amount}"
                 aria-label="مبلغ" ${canEdit && !busy ? '' : 'disabled'}>
          <input name="note" value="${esc(p.note)}" required placeholder="شرح"
                 aria-label="شرح" ${canEdit && !busy ? '' : 'disabled'}>
          ${canEdit ? `<button class="btn" type="submit" ${busy}>ذخیره</button>` : ''}
        </form>
        ${canEdit ? `<button class="btn danger" type="button" data-action="delete-payment"
              data-id="${esc(p.id)}" ${busy}>حذف</button>` : ''}
      </li>`).join('')
      : '<li class="empty">پرداختی برای این روز ثبت نشده است.</li>';

    dayPanel = `
      <div class="day-panel">
        <h3>روز ${fmt(sel)}
          ${isAbsent
            ? '<span class="badge void">غایب</span>'
            : '<span class="badge submitted">حاضر</span>'}
        </h3>
        ${canEdit ? `<button class="btn" type="button" data-action="toggle-absence"
              data-day="${sel}" ${busy}>${isAbsent ? 'ثبت حضور' : 'ثبت غیبت'}</button>` : ''}

        <ul class="list" style="margin-top: var(--space-3)">${payRows}</ul>

        ${canEdit ? `
        <form class="inline" data-form="add-payment" data-day="${sel}">
          <input type="number" name="amount" min="0" step="1"
                 placeholder="مبلغ (تومان)" required ${busy}>
          <input name="note" placeholder="شرح (الزامی)" required ${busy}>
          <button class="btn primary" type="submit" ${busy}>افزودن پرداخت</button>
        </form>` : ''}

        <div class="payment-sum">جمع پرداختی این روز: <strong>${fmt(daySum)}</strong> تومان</div>
      </div>`;
  } else {
    dayPanel = '<p class="muted">برای مشاهده جزئیات روز، یک روز را انتخاب کنید.</p>';
  }

  /* ---- month summary ---- */
  const ratioWarn = (m.wageRatio != null && m.wageRatio < 1)
    ? `<div class="alert error">نسبت درآمد به دستمزد کمتر از ۱ است؛ این ماه برای کارواش زیان‌ده است.</div>`
    : (m.wageRatio != null && m.wageRatio >= 2
        ? `<div class="banner">نسبت درآمد به دستمزد ۲ یا بیشتر است؛ عملکرد خوب است.</div>`
        : '');

  const summary = `
    <div class="card">
      <h3>خلاصه ماه ${monthLabel(m.jy, m.jm)}</h3>
      <div class="stats">
        <div class="stat"><span class="num">${fmt(m.dailyWage)}</span><span>دستمزد روزانه</span></div>
        <div class="stat"><span class="num">${fmt(m.daysWorked)}</span><span>روزهای کار</span></div>
        <div class="stat"><span class="num">${fmt(m.absentDays.length)}</span><span>روزهای غیبت</span></div>
        <div class="stat"><span class="num">${fmt(m.monthlySalary)}</span><span>دستمزد ماه</span></div>
        <div class="stat"><span class="num">${fmt(m.paid)}</span><span>پرداختی</span></div>
        <div class="stat"><span class="num">${fmt(m.openingBalance)}</span><span>مانده از ماه قبل</span></div>
        <div class="stat"><span class="num ${m.balance < 0 ? 'neg' : ''}">${fmt(m.balance)}</span><span>مانده</span></div>
        <div class="stat"><span class="num">${fmt(m.revenue)}</span><span>درآمد کارگر</span></div>
        <div class="stat"><span class="num">${fmt(m.tips)}</span><span>جمع انعام</span></div>
        <div class="stat"><span class="num">${fmt(m.invoiceCount)}</span><span>تعداد فاکتور</span></div>
        <div class="stat"><span class="num">${m.revenuePerDay == null ? '—' : fmtRatio(m.revenuePerDay)}</span><span>درآمد روزانه</span></div>
        <div class="stat"><span class="num">${ratioCell(m.wageRatio)}</span><span>نسبت درآمد/دستمزد</span></div>
      </div>
      ${ratioWarn}
    </div>`;

  /* ---- payment history (read-only) ---- */
  const sortedPayments = [...m.payments].sort((a, b) => {
    if (a.day !== b.day) return a.day - b.day;
    const at = a.createdAt ? new Date(a.createdAt).getTime() : null;
    const bt = b.createdAt ? new Date(b.createdAt).getTime() : null;
    if (at != null && bt != null) return at - bt;
    return 0;                       // stable: preserves insertion order
  });
  const paymentsTotal = m.payments.reduce((s, p) => s + Number(p.amount || 0), 0);
  const paymentHistory = m.payments.length === 0
    ? `<div class="card empty">در این ماه پرداختی ثبت نشده است.</div>`
    : `<div class="card">
        <h3>تاریخچه پرداخت‌های ماه</h3>
        <div class="table-wrap">
          <table class="report-table">
            <thead>
              <tr>
                <th>ردیف</th>
                <th>تاریخ</th>
                <th>ساعت</th>
                <th>شرح</th>
                <th>مبلغ</th>
              </tr>
            </thead>
            <tbody>
              ${sortedPayments.map((p, i) => {
                const hasTs = !!p.createdAt;
                const dateCell = hasTs
                  ? faDate(p.createdAt)
                  : `${esc(monthLabel(m.jy, m.jm))}، روز ${fmt(p.day)}`;
                const timeCell = hasTs
                  ? faTime(p.createdAt)
                  : '<span class="muted">—</span>';
                return `<tr>
                  <td>${fmt(i + 1)}</td>
                  <td>${dateCell}</td>
                  <td>${timeCell}</td>
                  <td>${esc(p.note)}</td>
                  <td>${fmt(p.amount)} <span class="muted">تومان</span></td>
                </tr>`;
              }).join('')}
            </tbody>
            <tfoot>
              <tr>
                <td colspan="5">جمع کل: <strong>${fmt(paymentsTotal)}</strong> تومان
                  <span class="muted">(${fmt(m.payments.length)} پرداخت)</span>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>`;
  
  return layout(displayName, `
    <div class="toolbar">
      <span class="muted">ماه:</span>
      ${makeLedgerMonthPicker(month, !!busy)}
      <span class="grow"></span>
      <span class="muted">${monthLabel(month.jy, month.jm)}</span>
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
    </div>

    ${paymentHistory}

    ${wageForm}

    <div class="card">
      <h3>تقویم ماه</h3>
      <div class="calendar">
        ${WEEKDAYS_FA.map(wd => `<span class="cal-head">${wd}</span>`).join('')}
        ${cells}
      </div>
      ${dayPanel}
    </div>

    ${summary}`, 'accountant');
}

/* ================= views: cashier ================= */
function viewCashierHome() {
  const drafts = state.invoiceService
    ? state.invoiceService.current.filter(i => i.status === STATUS.DRAFT).length
    : 0;
  const today = dailyReport(todayISO());
  const off = offlineCount();
  return layout('منوی صندوق‌دار', `
    <div class="grid">
      <button class="tile" type="button" data-action="new-invoice">ثبت فاکتور جدید</button>
      <button class="tile" type="button" data-action="go" data-route="invoices">پیش‌فاکتورها${drafts ? ` (${fmt(drafts)})` : ''}</button>
      <button class="tile" type="button" data-action="go" data-route="daily">گزارش کار روز${today.count ? ` (${fmt(today.count)})` : ''}</button>
      <button class="tile" type="button" data-action="go" data-route="offline">آفلاین${off ? ` (${fmt(off)})` : ''}</button>
    </div>`);
}

function viewDaily() {
  const day = todayISO();
  const r = dailyReport(day);
  const rows = r.rows.length ? r.rows.map(w => `
    <li class="row">
      <span>${esc(w.name)}</span>
      <span class="grow"></span>
      <span class="muted">${fmt(w.count)} خودرو</span>
      <strong>${fmt(w.total)} تومان</strong>
    </li>`).join('') : '<li class="empty">کارگری ثبت نشده است.</li>';
  const busy = state.busy ? 'disabled' : '';

  return layout('گزارش کار روز', `
    <div class="toolbar">
      <span class="muted">تاریخ امروز: ${faDate(day)}</span>
      <span class="grow"></span>
      <button class="btn" type="button" data-action="refresh" ${busy}>به‌روزرسانی</button>
    </div>
    <div class="card">
      <div class="stats">
        <div class="stat"><span class="num">${fmt(r.count)}</span><span>تعداد خودرو</span></div>
        <div class="stat"><span class="num">${fmt(r.total)}</span><span>جمع مبالغ (تومان)</span></div>
        <div class="stat"><span class="num">${fmt(r.tips)}</span><span>جمع انعام (تومان)</span></div>
      </div>
    </div>
    <ul class="list">${rows}</ul>
    <p class="muted">فقط فاکتورهای نهایی‌شده‌ی امروز محاسبه می‌شوند؛ پیش‌فاکتورها و فاکتورهای حذف‌شده در این گزارش لحاظ نمی‌شوند.</p>`,
    homeRoute());
}

function viewCashier() {
  const d = state.draft || (state.draft = newDraft());
  const busy = state.busy;
  const types = state.data.carTypes || [];
  const type = types.find(t => t.id === d.carTypeId) || null;
  const cars = type ? (type.cars || []) : [];
  const workers = state.data.workers || [];
  const prices = (type && type.prices) || { wash: 0, vacuum: 0, wax: 0 };
  const editingFinal = d.status === STATUS.SUBMITTED;

  const typeOptions = types.map(t =>
    `<option value="${t.id}" ${t.id === d.carTypeId ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  const carOptions = cars.map(c =>
    `<option value="${c.id}" ${c.id === d.carId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  const workerOptions = workers.map(w =>
    `<option value="${w.id}" ${w.id === d.workerId ? 'selected' : ''}>${esc(w.name)}</option>`).join('');

  const extras = d.extras.map((x, i) => `
    <div class="extra-row">
      <input placeholder="شرح" data-extra="desc" data-i="${i}" value="${esc(x.desc)}" ${busy ? 'disabled' : ''}>
      <input type="number" min="0" step="1" placeholder="مبلغ" data-extra="amount" data-i="${i}" value="${x.amount || ''}" ${busy ? 'disabled' : ''}>
      <button type="button" class="btn danger" data-action="remove-extra" data-i="${i}" ${busy ? 'disabled' : ''}>×</button>
    </div>`).join('');

  const saveOfflineOn = state.saveOffline && !editingFinal;
  const banner = editingFinal
    ? `<div class="banner">ویرایش فاکتور نهایی #${fmt(d.number)} — این عملیات فقط برای مدیر مجاز است و جمع فاکتور و گزارش‌ها پس از ذخیره به‌روزرسانی می‌شوند.</div>`
    : (saveOfflineOn
        ? `<div class="banner">این فاکتور ارسال نمی‌شود و در بخش «آفلاین» ذخیره می‌شود؛ می‌توانید بعداً آن را از همان‌جا ارسال کنید.</div>`
        : (d.id ? `<div class="banner">در حال ویرایش پیش فاکتور — تا زمان «ثبت نهایی»، در گزارش‌ها محاسبه نمی‌شود.</div>` : ''));

  const offlineToggle = editingFinal ? '' : `
      <label class="check">
        <input type="checkbox" data-save-offline ${state.saveOffline ? 'checked' : ''} ${busy ? 'disabled' : ''}>
        ذخیره به‌صورت آفلاین (بدون ارسال به سرور)
      </label>`;

  const buttons = editingFinal
    ? `<button class="btn primary block" type="submit" data-submit="edit" ${busy ? 'disabled' : ''}>
         ${busy ? '<span class="spinner"></span>در حال ذخیره…' : 'تأیید و ذخیره تغییرات'}
       </button>`
    : `<div class="grid2">
         <button class="btn" type="submit" data-submit="draft" ${busy ? 'disabled' : ''}>
           ${busy ? '<span class="spinner"></span>در حال ارسال…'
                   : (saveOfflineOn ? 'ذخیره آفلاین پیش‌فاکتور' : 'ذخیره پیش فاکتور')}
         </button>
         <button class="btn primary" type="submit" data-submit="final" ${busy ? 'disabled' : ''}>
           ${busy ? '<span class="spinner"></span>در حال ارسال…'
                   : (saveOfflineOn ? 'ثبت نهایی آفلاین' : 'ثبت نهایی فاکتور')}
         </button>
       </div>`;

  return layout(editingFinal ? 'ویرایش فاکتور' : 'ثبت فاکتور', `
    ${banner}
    <form class="card" data-form="invoice">
      <label class="field">مشتری
        <input name="customer" data-draft="customer" value="${esc(d.customer)}" placeholder="نام مشتری" ${busy ? 'disabled' : ''}>
      </label>
      <label class="field">گروه خودرو
        <select data-draft="carTypeId" data-rerender ${busy ? 'disabled' : ''}>
          <option value="">— انتخاب کنید —</option>
          ${typeOptions}
        </select>
      </label>
      <label class="field">خودرو
        <select data-draft="carId" ${cars.length && !busy ? '' : 'disabled'}>
          <option value="">— انتخاب کنید —</option>
          ${carOptions}
        </select>
      </label>
      <label class="field">کارگر
        <select data-draft="workerId" ${busy ? 'disabled' : ''}>
          <option value="">— انتخاب کنید —</option>
          ${workerOptions}
        </select>
      </label>

      <fieldset>
        <legend>مبلغ</legend>
        <label class="check"><input type="checkbox" data-draft="services.wash" ${d.services.wash ? 'checked' : ''} ${busy ? 'disabled' : ''}> روشویی <span class="price">${fmt(prices.wash)}</span></label>
        <label class="check"><input type="checkbox" data-draft="services.vacuum" ${d.services.vacuum ? 'checked' : ''} ${busy ? 'disabled' : ''}> جارو <span class="price">${fmt(prices.vacuum)}</span></label>
        <label class="check"><input type="checkbox" data-draft="services.wax" ${d.services.wax ? 'checked' : ''} ${busy ? 'disabled' : ''}> واکس داشبورد <span class="price">${fmt(prices.wax)}</span></label>
      </fieldset>

      <fieldset>
        <legend>خدمات متفرقه</legend>
        ${extras}
        <button type="button" class="btn" data-action="add-extra" ${busy ? 'disabled' : ''}>افزودن ردیف</button>
      </fieldset>

      <div class="grid2">
        <label class="field">مبلغ انعام (تومان)
          <input type="number" min="0" step="1" data-draft="tip" value="${d.tip || ''}" ${busy ? 'disabled' : ''}>
        </label>
        <label class="field">تخفیف (تومان)
          <input type="number" min="0" step="1" data-draft="discount" value="${d.discount || ''}" ${busy ? 'disabled' : ''}>
        </label>
      </div>

      <div class="total">مبلغ کل: <strong id="invoice-total">${fmt(previewTotal(d))}</strong> تومان</div>
      ${offlineToggle}
      ${buttons}
    </form>`, homeRoute());
}

/* ================= router ================= */
function viewForRoute() {
  if (state.user && !isRouteAllowed(state.route.name)) {
    state.route = { name: homeRoute() };
  }
  const r = state.route;

  /* Accountant: accountant views first, then fall through to manager views */
  if (isAccountant()) {
    if (r.name === 'accountant') return viewAccountantLedger();
    if (r.name === 'worker-ledger')
      return r.workerId ? viewWorkerLedger(r.workerId) : viewAccountantLedger();
    /* fall through */
  }

  /* Cashier-only routing */
  if (!isManager() && !isAccountant()) {
    if (r.name === 'invoices') return viewInvoices();
    if (r.name === 'daily') return viewDaily();
    if (r.name === 'cashier') return viewCashier();
    if (r.name === 'offline') return viewOffline();
    return viewCashierHome();
  }

  /* Manager + Accountant shared views */
  switch (r.name) {
    case 'cars': return viewCars();
    case 'cartype': return viewCarType(r.typeId);
    case 'tariffs': return viewTariffs();
    case 'tariff': return viewTariff(r.typeId);
    case 'workers': return viewWorkers();
    case 'reports': return viewReports();
    case 'invoices': return viewInvoices();
    case 'cashier': return viewCashier();
    case 'worker-report': return viewWorkerReport();
    case 'offline': return viewOffline();
    default: return viewManagerHome();
  }
}

function render() {
  const app = document.getElementById('app');
  app.innerHTML = state.user ? viewForRoute() : viewLogin();

  /* keep master checkbox indeterminate in sync with worker selection */
  const master = app.querySelector('input[data-master="workers"]');
  if (master && state.report) {
    const workers = state.data?.workers || [];
    const selected = new Set(state.report.workerIds || []);
    const count = workers.filter(w => selected.has(w.id)).length;
    master.indeterminate = count > 0 && count < workers.length;
  }

  const toast = document.getElementById('toast');
  if (state.toast) {
    toast.textContent = state.toast;
    toast.hidden = false;
    clearTimeout(render._t);
    render._t = setTimeout(() => { toast.hidden = true; state.toast = ''; }, 3200);
  } else {
    toast.hidden = true;
  }
}

async function go(name, extra = {}) {
  if (state.user && !isRouteAllowed(name)) {
    state.error = 'شما اجازه دسترسی به این بخش را ندارید.';
    state.route = { name: homeRoute() };
    render();
    return;
  }

  state.route = { name, ...extra };
  if (name === 'accountant') state.ledgerSelectedDay = null;
  state.error = '';

  const managerRoutes    = ['invoices', 'reports', 'worker-report'];
  const accountantRoutes = ['accountant', 'worker-ledger'];
  const needsArchives = state.invoiceService && !state.invoiceService.archivesLoaded && (
    ((isManager() || isAccountant()) && managerRoutes.includes(name)) ||
    (isAccountant() && accountantRoutes.includes(name))
  );

  if (needsArchives) {
    state.loadingArchives = true;
    render();
    try { await state.invoiceService.ensureArchives(); }
    catch (e) { console.warn('Archive load failed:', e); }
    finally { state.loadingArchives = false; }
  }

  render();

  if (name === 'worker-report' && state.workerReport
      && !state.workerReport.result && !state.workerReport.loading) {
    runWorkerReport();
  }
}

function setDraft(path, value) {
  if (!state.draft) return;
  const parts = path.split('.');
  let o = state.draft;
  for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
  o[parts[parts.length - 1]] = value;
}

/* ================= actions ================= */
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || state.busy) return;
  const action = el.dataset.action;
  const id = el.dataset.id;

  switch (action) {
    case 'logout':
      state.user = state.store = state.data = state.draft = state.report = null;
      state.invoiceService = null;
      state.workerReport = null;
      state.ledgerMonth = null;
      state.ledgerSelectedDay = null;
      state.error = state.toast = ''; state.filter = 'all'; state.busy = false;
      state.lastOpError = null;
      state.saveOffline = false;            // ← new
      state.route = { name: 'login' };
      render();
      break;

    case 'go': go(el.dataset.route); break;

    case 'new-invoice':
      state.draft = newDraft();
      go('cashier');
      break;

    case 'run-worker-report':
      await runWorkerReport();
      break;

    case 'set-report-mode': {
      const r = state.report;
      if (!r) break;
      const mode = el.dataset.value;
      if (mode === r.mode) break;
      if (mode === 'range') {
        r.start = { ...r.day };
        r.end = { ...r.day };
      } else {
        r.day = { ...r.start };
      }
      r.mode = mode;
      r.result = null;
      state.error = '';
      render();
      break;
    }

    case 'set-worker-report-mode': {
      const w = state.workerReport;
      if (!w) break;
      const mode = el.dataset.value;
      if (mode === w.mode) break;
      if (mode === 'range') {
        w.start = { ...w.day };
        w.end = { ...w.day };
      } else {
        w.day = { ...w.start };
      }
      w.mode = mode;
      w.result = null;
      w.error = '';
      render();
      break;
    }

    case 'toggle-worker-expand': {
      const key = el.dataset.key;
      const w = state.workerReport;
      if (!w) break;
      if (!w.expanded) w.expanded = new Set();
      if (w.expanded.has(key)) w.expanded.delete(key);
      else w.expanded.add(key);
      render();
      break;
    }

    case 'offline-retry': {
      const rec = readOfflineQueue().find(r => r.id === id);
      if (!rec) break;
      await retryOfflineRecord(rec);
      break;
    }

    case 'offline-retry-all':
      await retryAllOffline();
      break;

    case 'offline-delete': {
      if (!confirm('این فاکتور آفلاین حذف شود؟')) break;
      removeOfflineRecord(id);
      state.toast = 'فاکتور آفلاین حذف شد.';
      render();
      break;
    }

    case 'offline-edit': {
      const rec = readOfflineQueue().find(r => r.id === id);
      if (!rec) break;
      state.draft = draftFromOfflineRecord(rec);
      state.saveOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      go('cashier');
      break;
    }

    case 'open-invoice': {
      const found = state.invoiceService?.findInvoice(id);
      if (!found) { state.error = 'فاکتور یافت نشد.'; render(); break; }
      const inv = found.inv;
      if (inv.status === STATUS.VOID) { state.error = 'این فاکتور حذف شده و قابل ویرایش نیست.'; render(); break; }
      if (inv.status === STATUS.SUBMITTED && !isManager() && !isAccountant()) {
        state.error = 'فاکتور نهایی‌شده فقط برای مدیر قابل مشاهده و ویرایش است.';
        render(); break;
      }
      state.draft = draftFromInvoice(inv);
      state.saveOffline = (typeof navigator !== 'undefined' && navigator.onLine === false)
        && inv.status !== STATUS.SUBMITTED;
      go('cashier');
      break;
    }

    case 'delete-invoice': {
      const found = state.invoiceService?.findInvoice(id);
      if (!found) break;
      const label = found.inv.number ? `فاکتور #${fmt(found.inv.number)}` : 'این پیش فاکتور';
      if (!confirm(`آیا از حذف ${label} مطمئن هستید؟\nپس از حذف، از گزارش‌ها و آمار کارکرد کسر می‌شود.`)) break;
      const ok = await runInvoiceOp(
        () => state.invoiceService.deleteInvoice({ id }, actor()),
        'فاکتور با موفقیت حذف شد.'
      );
      if (ok) state.filter = 'all';
      render();
      break;
    }

    case 'filter':
      state.filter = el.dataset.value;
      render();
      break;

    case 'refresh': {
      state.busy = true; state.error = ''; render();
      try {
        const { data } = await state.store.read();
        if (data) state.data = data;
        await state.invoiceService.loadCurrent();
        if ((isManager() || isAccountant()) && state.invoiceService.archivesLoaded) {
          state.invoiceService.resetArchives();
          await state.invoiceService.ensureArchives();
        }
        state.toast = 'داده‌ها به‌روزرسانی شد.';
      } catch (err) {
        state.error = 'به‌روزرسانی ناموفق بود: ' + err.message;
      } finally {
        state.busy = false; render();
      }
      break;
    }

    case 'open-type': go('cartype', { typeId: id }); break;
    case 'open-tariff': go('tariff', { typeId: id }); break;

    case 'remove-type':
      if (confirm('این گروه و همه خودروهای آن حذف شود؟')) {
        await runOp(d => { d.carTypes = (d.carTypes || []).filter(t => t.id !== id); return d; }, 'حذف گروه خودرو');
      }
      render();
      break;

    case 'move-type': {
      const dir = Number(el.dataset.dir);
      await runOp(d => {
        const arr = d.carTypes || [];
        const i = arr.findIndex(t => t.id === id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return d;
        [arr[i], arr[j]] = [arr[j], arr[i]];
        return d;
      }, 'جابجایی گروه خودرو');
      render();
      break;
    }

    case 'remove-car': {
      const typeId = el.dataset.type;
      if (confirm('این خودرو حذف شود؟')) {
        await runOp(d => {
          const t = (d.carTypes || []).find(x => x.id === typeId);
          if (t) t.cars = (t.cars || []).filter(c => c.id !== id);
          return d;
        }, 'حذف خودرو');
      }
      render();
      break;
    }

    case 'move-car': {
      const typeId = el.dataset.type, dir = Number(el.dataset.dir);
      await runOp(d => {
        const t = (d.carTypes || []).find(x => x.id === typeId);
        if (!t) return d;
        const arr = t.cars || [];
        const i = arr.findIndex(c => c.id === id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return d;
        [arr[i], arr[j]] = [arr[j], arr[i]];
        return d;
      }, 'جابجایی خودرو');
      render();
      break;
    }

    case 'remove-worker':
      if (confirm('این کارگر حذف شود؟')) {
        await runOp(d => { d.workers = (d.workers || []).filter(w => w.id !== id); return d; }, 'حذف کارگر');
      }
      render();
      break;

    case 'add-extra':
      state.draft.extras.push({ desc: '', amount: 0 });
      render();
      break;

    case 'remove-extra':
      state.draft.extras.splice(Number(el.dataset.i), 1);
      render();
      break;

    case 'open-worker-ledger':
      state.ledgerSelectedDay = null;
      go('worker-ledger', { workerId: id });
      break;

    case 'select-ledger-day': {
      const day = Number(el.dataset.day);
      state.ledgerSelectedDay = state.ledgerSelectedDay === day ? null : day;
      render();
      break;
    }

    case 'toggle-absence': {
      const workerId = state.route.workerId;
      const month = currentLedgerMonth();
      const monthKey = jalaliMonthKey(month.jy, month.jm);
      const day = Number(el.dataset.day);
      await ledgerWrite(
        d => toggleAbsence(d, { workerId, monthKey, day }, actor()),
        'وضعیت حضور ثبت شد.'
      );
      render();
      break;
    }

    case 'delete-payment': {
      const workerId = state.route.workerId;
      const month = currentLedgerMonth();
      const monthKey = jalaliMonthKey(month.jy, month.jm);
      if (!confirm('این پرداخت حذف شود؟')) break;
      await ledgerWrite(
        d => deletePayment(d, { workerId, monthKey, paymentId: id }, actor()),
        'پرداخت حذف شد.'
      );
      render();
      break;
    }
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.draft) {
    setDraft(t.dataset.draft, t.type === 'checkbox' ? t.checked : t.value);
    refreshTotal();
  }
  if (t.dataset.extra && state.draft) {
    const i = Number(t.dataset.i), f = t.dataset.extra;
    if (!state.draft.extras[i]) return;
    state.draft.extras[i][f] = f === 'amount' ? Number(t.value || 0) : t.value;
    refreshTotal();
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;

  /* Feature 5: manual offline toggle */
  if (t.dataset.saveOffline !== undefined) {
    state.saveOffline = !!t.checked;
    render();
    return;
  }

  /* Accountant ledger — month/year picker */
  if (t.dataset.ledgerMonth) {
    const month = currentLedgerMonth();
    month[t.dataset.ledgerMonth] = Number(t.value);
    state.ledgerSelectedDay = null;
    state.error = '';
    render();
    return;
  }

  /* select/deselect all workers in «گزارش کارکرد» */
  if (t.dataset.master === 'workers') {
    const r = state.report;
    if (!r) return;
    const workers = state.data.workers || [];
    r.workerIds = t.checked ? workers.map(w => w.id) : [];
    r.result = null;
    state.error = '';
    render();
    return;
  }

  /* individual worker checkbox in «گزارش کارکرد» */
  if (t.name === 'worker' && state.route.name === 'reports' && state.report) {
    const r = state.report;
    r.workerIds = [...document.querySelectorAll('input[name="worker"]:checked')].map(i => i.value);
    r.result = null;
    state.error = '';
    render();
    return;
  }

  if (t.dataset.jalali) {
    /* worker-report uses state.workerReport; reports view uses state.report */
    const target = state.route.name === 'worker-report' ? state.workerReport : state.report;
    if (!target) return;
    const which = t.dataset.jalali;
    const part  = t.dataset.part;
    if (!target[which] || typeof target[which] !== 'object' || !('jy' in target[which])) return;
    target[which][part] = Number(t.value);
    const max = jalaaliMonthLength(target[which].jy, target[which].jm);
    if (target[which].jd > max) target[which].jd = max;
    target.result = null;
    state.error = '';
    render();
    return;
  }

  if (!t.dataset.draft || !state.draft) return;
  setDraft(t.dataset.draft, t.type === 'checkbox' ? t.checked : t.value);
  if (t.dataset.rerender !== undefined) {
    if (t.dataset.draft === 'carTypeId') state.draft.carId = '';
    render();
  } else {
    refreshTotal();
  }
});

/* ================= forms ================= */
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  if (state.busy) return;

  const kind = form.dataset.form;
  const fd = new FormData(form);
  const id = form.dataset.id;

  try {
    /* ---- login ---- */
    if (kind === 'login') {
      state.busy = true; state.error = ''; render();
      try {
        await doLogin(fd.get('username'), fd.get('password'));
      } finally {
        state.busy = false;
      }
      render();          // doLogin already set state.route = homeRoute()
      return;
    }

    /* ---- cars / tariffs / workers ---- */
    if (kind === 'add-type') {
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new GateError('name', 'نام گروه را وارد کنید.');
      const res = await runOp(d => {
        d.carTypes = d.carTypes || [];
        d.carTypes.push({ id: uid('ct'), name, prices: { wash: 0, vacuum: 0, wax: 0 }, cars: [] });
        return d;
      }, 'افزودن گروه خودرو');
      if (res) render();
      return;
    }

    if (kind === 'add-car') {
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new GateError('name', 'نام خودرو را وارد کنید.');
      const res = await runOp(d => {
        const t = (d.carTypes || []).find(x => x.id === id);
        if (!t) throw new GateError('not_found', 'گروه یافت نشد.');
        t.cars = t.cars || [];
        t.cars.push({ id: uid('car'), name });
        return d;
      }, 'افزودن خودرو');
      if (res) render();
      return;
    }

    if (kind === 'tariff') {
      const wash = Number(fd.get('wash') || 0);
      const vacuum = Number(fd.get('vacuum') || 0);
      const wax = Number(fd.get('wax') || 0);
      const res = await runOp(d => {
        const t = (d.carTypes || []).find(x => x.id === id);
        if (!t) throw new GateError('not_found', 'گروه یافت نشد.');
        t.prices = { wash, vacuum, wax };
        return d;
      }, 'تنظیم تعرفه‌ها');
      if (res) render();
      return;
    }

    if (kind === 'add-worker') {
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new GateError('name', 'نام کارگر را وارد کنید.');
      const res = await runOp(d => {
        d.workers = d.workers || [];
        d.workers.push({ id: uid('w'), name });
        return d;
      }, 'افزودن کارگر');
      if (res) render();
      return;
    }

    if (kind === 'rename-worker') {
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new GateError('name', 'نام کارگر را وارد کنید.');
      const res = await runOp(d => {
        const w = (d.workers || []).find(x => x.id === id);
        if (w) w.name = name;
        return d;
      }, 'ویرایش نام کارگر');
      if (res) render();
      return;
    }

    if (kind === 'report') {
      const r = state.report;
      if (!r) return;

      if (!r.mode) {
        r.mode = 'day';
        r.day = { ...tehranJalali() };
      }

      let range;
      try {
        range = deriveRangeISO(r);
      } catch {
        state.error = 'تاریخ نامعتبر است.';
        render(); return;
      }

      if (range.start > range.end) {
        state.error = 'تاریخ شروع نمی‌تواند بعد از تاریخ پایان باشد.';
        r.result = null;
        render(); return;
      }

      const workerIds = [...form.querySelectorAll('input[name="worker"]:checked')].map(i => i.value);
      r.workerIds = workerIds;
      r.result = computeReport({
        mode: r.mode,
        day: r.day,
        start: r.start,
        end: r.end,
        workerIds,
      });
      state.error = '';
      render();
      return;
    }

    /* ---- invoice: draft save / final submit / manager edit ---- */
    if (kind === 'invoice') {
      const d = state.draft;
      const editingFinal = d.status === STATUS.SUBMITTED;
      const mode = (e.submitter && e.submitter.dataset.submit)
        || (editingFinal ? 'edit' : 'draft');

      const payload = {
        id: d.id || null,
        idempotencyKey: d.idempotencyKey,
        customer: d.customer,
        carTypeId: d.carTypeId,
        carId: d.carId,
        workerId: d.workerId,
        services: { ...d.services },
        extras: d.extras.map(x => ({ desc: x.desc, amount: x.amount })),
        tip: d.tip,
        discount: d.discount,
      };

      if (mode === 'edit') {
        const before = state.invoiceService.findInvoice(d.id)?.inv;
        const beforeTotal = before ? Number(before.total || 0) : 0;
        const afterTotal = previewTotal(d);
        if (!confirm(
          `تأیید ویرایش فاکتور${d.number ? ' #' + fmt(d.number) : ''}\n` +
          `مبلغ قبلی: ${fmt(beforeTotal)} تومان\nمبلغ جدید: ${fmt(afterTotal)} تومان\n\n` +
          `با تأیید، تغییرات ذخیره و گزارش‌ها و جمع‌ها به‌روزرسانی می‌شوند. ادامه می‌دهید؟`
        )) return;

        const res = await runInvoiceOp(
          () => state.invoiceService.saveInvoice(payload, actor(), { submit: false }),
          'تغییرات فاکتور با موفقیت ذخیره شد.'
        );
        if (res) { state.draft = newDraft(); go('invoices'); }
        return;
      }

        const submit = mode === 'final';

      /* ---- Feature 5: manual offline save — queue locally, no network, no spinner ---- */
      if (state.saveOffline && !editingFinal) {
        validateDraft(d);
        if (submit && !confirm('پس از ثبت نهایی، فاکتور قابل ویرایش توسط صندوق‌دار نخواهد بود. ادامه می‌دهید؟'))
          return;

        saveOfflineDraft(d, submit ? 'final' : 'draft');
        state.toast = submit
          ? 'فاکتور نهایی به‌صورت آفلاین ذخیره شد و بعداً ارسال می‌شود.'
          : 'پیش‌فاکتور به‌صورت آفلاین ذخیره شد و بعداً ارسال می‌شود.';
        state.error = '';
        state.lastOpError = null;
        state.draft = newDraft();          // also resets state.saveOffline
        go('offline');                     // no archives/network needed
        return;
      }

      if (submit && !confirm('پس از ثبت نهایی، فاکتور قابل ویرایش توسط صندوق‌دار نخواهد بود. ادامه می‌دهید؟'))
        return;

      const res = await runInvoiceOp(
        () => state.invoiceService.saveInvoice(payload, actor(), { submit }),
        r => {
          const inv = r && r.invoice;
          if (!inv) return 'ذخیره شد.';
          if (submit && inv.number) return `فاکتور نهایی #${fmt(inv.number)} با موفقیت ثبت شد.`;
          return 'پیش فاکتور ذخیره شد.';
        }
      );

      if (res) {
        /* if this draft came from the offline queue, the queued copy is now redundant */
        removeOfflineRecordByKey(d.idempotencyKey);
        state.draft = newDraft();
        go((isManager() || isAccountant()) ? 'invoices' : 'cashierhome');
      } else if (isNetworkError(state.lastOpError)) {
        if (confirm('اتصال اینترنت برقرار نیست. فاکتور به‌صورت آفلاین ذخیره شود؟')) {
          saveOfflineDraft(d, submit ? 'final' : 'draft');
          state.toast = 'فاکتور به‌صورت آفلاین ذخیره شد و بعداً ارسال می‌شود.';
          state.error = '';
          state.lastOpError = null;
          state.draft = newDraft();
          go('offline');
        }
      }
      return;
    }
    /* ---- accountant ledger forms ---- */
    if (kind === 'set-wage') {
      const workerId = state.route.workerId;
      const month = currentLedgerMonth();
      const monthKey = jalaliMonthKey(month.jy, month.jm);
      const dailyWage = Number(fd.get('dailyWage') || 0);
      await ledgerWrite(
        d => setWorkerWage(d, { workerId, monthKey, dailyWage }, actor()),
        'دستمزد روزانه ذخیره شد.'
      );
      render();
      return;
    }

    if (kind === 'add-payment') {
      const workerId = state.route.workerId;
      const month = currentLedgerMonth();
      const monthKey = jalaliMonthKey(month.jy, month.jm);
      const day = Number(form.dataset.day);
      const amount = Number(fd.get('amount') || 0);
      const note = String(fd.get('note') || '');
      await ledgerWrite(
        d => addPayment(d, { workerId, monthKey, day, amount, note }, actor()),
        'پرداخت ثبت شد.'
      );
      render();
      return;
    }

    if (kind === 'update-payment') {
      const workerId = state.route.workerId;
      const month = currentLedgerMonth();
      const monthKey = jalaliMonthKey(month.jy, month.jm);
      const amount = Number(fd.get('amount') || 0);
      const note = String(fd.get('note') || '');
      await ledgerWrite(
        d => updatePayment(d, { workerId, monthKey, paymentId: id, amount, note }, actor()),
        'پرداخت به‌روزرسانی شد.'
      );
      render();
      return;
    }
  } catch (err) {
    state.error = err && err.message ? err.message : String(err);
    render();
  }
});

/* ================= boot ================= */
render();
