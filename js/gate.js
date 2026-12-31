/* js/gate.js — قواعد کسب‌وکار و اعتبارسنجی مشترک (مرورگر + GitHub Actions) */

import { jalaaliMonthLength, toJalaali } from './jalali.js';

export const SERVICE_NAMES = { wash: 'روشویی', vacuum: 'جارو', wax: 'واکس داشبورد' };
export const ROLES = { MANAGER: 'manager', CASHIER: 'cashier', ACCOUNTANT: 'accountant' };
export const STATUS = { DRAFT: 'draft', SUBMITTED: 'submitted', VOID: 'void' };

export class GateError extends Error {
  constructor(code, message) { super(message); this.name = 'GateError'; this.code = code; }
}

/* ---------- permissions matrix (the single source of truth) ---------- */
const PERMS = {
  'invoice.save':   [ROLES.CASHIER, ROLES.MANAGER, ROLES.ACCOUNTANT],
  'invoice.submit': [ROLES.CASHIER, ROLES.MANAGER, ROLES.ACCOUNTANT],
  'invoice.edit':   [ROLES.MANAGER, ROLES.ACCOUNTANT],
  'invoice.delete': [ROLES.MANAGER, ROLES.ACCOUNTANT],

  'ledger.view':     [ROLES.ACCOUNTANT],
  'ledger.edit':     [ROLES.ACCOUNTANT],
  'worker.wage.set': [ROLES.ACCOUNTANT],
  'payment.add':     [ROLES.ACCOUNTANT],
  'payment.edit':    [ROLES.ACCOUNTANT],
  'payment.delete':  [ROLES.ACCOUNTANT],
};

export function can(role, action) {
  const list = PERMS[action];
  return Array.isArray(list) && list.includes(role);
}

export function assertCan(actor, action, message) {
  if (!actor || !actor.username) throw new GateError('actor', 'کاربر شناسایی نشد.');
  if (!can(actor.role, action))
    throw new GateError('forbidden', message || 'شما اجازه انجام این عملیات را ندارید.');
}

/* ---------- numbers / totals ---------- */
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function requireInt(v, label, { min = 0 } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min)
    throw new GateError('invalid_number', `${label} باید یک عدد صحیح بزرگ‌تر یا مساوی ${min} باشد.`);
  return n;
}

export function computeSubtotal(inv = {}) {
  const p = inv.prices || {}, s = inv.services || {};
  let sum = 0;
  if (s.wash) sum += num(p.wash);
  if (s.vacuum) sum += num(p.vacuum);
  if (s.wax) sum += num(p.wax);
  for (const x of inv.extras || []) sum += num(x && x.amount);
  return sum;
}

export function computeTotal(inv = {}) {
  return Math.max(0, computeSubtotal(inv) + num(inv.tip) - num(inv.discount));
}

/* ---------- input normalisation + validation ---------- */
export function normalizeInvoiceInput(payload = {}, data = {}, opts = {}) {
  const strict = !!opts.strict;

  const types = data.carTypes || [];
  const type = types.find(t => t.id === payload.carTypeId) || null;
  if (payload.carTypeId && !type) throw new GateError('car_type', 'گروه خودروی انتخاب‌شده معتبر نیست.');
  if (strict && !type) throw new GateError('car_type', 'گروه خودرو را انتخاب کنید.');

  const car = type ? (type.cars || []).find(c => c.id === payload.carId) || null : null;
  if (payload.carId && !car) throw new GateError('car', 'خودروی انتخاب‌شده معتبر نیست.');
  if (strict && type && !car) throw new GateError('car', 'خودرو را انتخاب کنید.');

  const worker = (data.workers || []).find(w => w.id === payload.workerId) || null;
  if (payload.workerId && !worker) throw new GateError('worker', 'کارگر انتخاب‌شده معتبر نیست.');
  if (strict && !worker) throw new GateError('worker', 'کارگر را انتخاب کنید.');

  const services = {
    wash: !!(payload.services && payload.services.wash),
    vacuum: !!(payload.services && payload.services.vacuum),
    wax: !!(payload.services && payload.services.wax),
  };
  const prices = {
    wash: num(type && type.prices && type.prices.wash),
    vacuum: num(type && type.prices && type.prices.vacuum),
    wax: num(type && type.prices && type.prices.wax),
  };

  const rawExtras = Array.isArray(payload.extras) ? payload.extras : [];
  if (rawExtras.length > 20) throw new GateError('extras', 'تعداد خدمات متفرقه بیش از حد مجاز است (۲۰).');
  const extras = rawExtras
    .map(x => ({
      desc: String((x && x.desc) ?? '').trim().slice(0, 120),
      amount: (x && x.amount !== '' && x.amount != null) ? requireInt(x.amount, 'مبلغ خدمات متفرقه') : 0,
    }))
    .filter(x => x.desc || x.amount);
  if (extras.some(x => !x.desc)) throw new GateError('extras', 'شرح خدمات متفرقه را وارد کنید.');

  const tip = (payload.tip === '' || payload.tip == null) ? 0 : requireInt(payload.tip, 'مبلغ انعام');
  const discount = (payload.discount === '' || payload.discount == null) ? 0 : requireInt(payload.discount, 'مبلغ تخفیف');

  const subtotal = computeSubtotal({ services, prices, extras });
  if (discount > subtotal + tip)
    throw new GateError('discount', 'مبلغ تخفیف نمی‌تواند بیشتر از جمع فاکتور باشد.');

  if (strict && !services.wash && !services.vacuum && !services.wax && !extras.length)
    throw new GateError('services', 'حداقل یک خدمت را انتخاب کنید.');

  return {
    customer: String(payload.customer ?? '').trim().slice(0, 120),
    carTypeId: type ? type.id : '',
    carTypeName: type ? type.name : '',
    carId: car ? car.id : '',
    carName: car ? car.name : '',
    workerId: worker ? worker.id : '',
    workerName: worker ? worker.name : '',
    services, prices, extras, tip, discount,
    subtotal,
    total: subtotal + tip - discount,
  };
}

/* ---------- operations ---------- */
export function upsertInvoice(data, payload = {}, actor, opts = {}) {
  const submit = !!opts.submit;
  const invs = Array.isArray(data.invoices) ? data.invoices : (data.invoices = []);
  const now = new Date().toISOString();
  const key = payload.idempotencyKey ? String(payload.idempotencyKey) : null;

  /* 1) idempotency — a repeated request must never create a second invoice */
  let inv = payload.id ? invs.find(i => i.id === payload.id) : null;
  if (!inv && key) {
    const dup = invs.find(i => i.idempotencyKey === key);
    if (dup) {
      if (dup.status === STATUS.DRAFT && submit) inv = dup;      // finish the interrupted submit
      else return { data, invoice: dup, deduped: true };          // already done
    }
  }
  if (payload.id && !inv) throw new GateError('not_found', 'فاکتور یافت نشد.');

  /* 2) permissions — enforced here, never only in the UI */
  const isNew = !inv;
  if (isNew) {
    assertCan(actor, submit ? 'invoice.submit' : 'invoice.save');
  } else if (inv.status === STATUS.VOID) {
    throw new GateError('void', 'این فاکتور حذف شده و قابل ویرایش نیست.');
  } else if (inv.status === STATUS.SUBMITTED) {
    if (!can(actor && actor.role, 'invoice.edit'))
      throw new GateError('forbidden', 'فاکتور نهایی‌شده قابل ویرایش نیست؛ فقط مدیر می‌تواند آن را تغییر دهد.');
  } else {
    assertCan(actor, 'invoice.save');
  }

  /* 3) validation + server-side recomputation of all money fields */
  const strict = submit || (!!inv && inv.status === STATUS.SUBMITTED);
  const fields = normalizeInvoiceInput(payload, data, { strict });

  if (isNew) {
    inv = {
      id: `inv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      idempotencyKey: key,
      status: STATUS.DRAFT,
      number: null,
      createdAt: now, createdBy: actor.username,
      submittedAt: null, submittedBy: null,
      deletedAt: null, deletedBy: null,
    };
    invs.push(inv);
  }

  Object.assign(inv, fields);
  inv.updatedAt = now;
  inv.updatedBy = actor.username;

  /* 4) draft → final, exactly once, with the final invoice number */
  if (submit && inv.status === STATUS.DRAFT) {
    const meta = (data.meta = data.meta || {});
    meta.lastInvoiceNumber = Number(meta.lastInvoiceNumber || 0) + 1;
    inv.number = meta.lastInvoiceNumber;
    inv.status = STATUS.SUBMITTED;
    inv.submittedAt = now;
    inv.submittedBy = actor.username;
  }

  return { data, invoice: inv, deduped: false };
}

export function deleteInvoice(data, payload = {}, actor) {
  assertCan(actor, 'invoice.delete', 'حذف فاکتور فقط توسط مدیر امکان‌پذیر است.');
  const inv = (data.invoices || []).find(i => i.id === payload.id);
  if (!inv) throw new GateError('not_found', 'فاکتور یافت نشد.');
  if (inv.status === STATUS.VOID) throw new GateError('void', 'این فاکتور قبلاً حذف شده است.');
  const now = new Date().toISOString();
  inv.status = STATUS.VOID;
  inv.deletedAt = now;
  inv.deletedBy = actor.username;
  inv.updatedAt = now;
  inv.updatedBy = actor.username;
  return { data, invoice: inv };
}

/* =====================================================================
   ACCOUNTANT — worker ledger & payroll
   ===================================================================== */

/* Iran has no DST since 2022 → fixed +03:30, same rule as js/app.js */
const TEHRAN_OFFSET_MS = 3.5 * 60 * 60 * 1000;

/** Jalali parts of `date` as seen in Tehran (works in browser + Node). */
export function tehranJalaliAt(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const t = new Date(d.getTime() + TEHRAN_OFFSET_MS);
  return toJalaali(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** `1403-05` */
export function jalaliMonthKey(jy, jm) {
  return `${jy}-${String(jm).padStart(2, '0')}`;
}

export function parseJalaliMonthKey(monthKey) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthKey ?? ''));
  if (!m) throw new GateError('month', 'ماه انتخاب‌شده معتبر نیست.');
  const jy = Number(m[1]), jm = Number(m[2]);
  if (!Number.isInteger(jy) || jm < 1 || jm > 12)
    throw new GateError('month', 'ماه انتخاب‌شده معتبر نیست.');
  return { jy, jm };
}

/** Shift a Jalali month key by `delta` months (negative = past). */
export function shiftJalaliMonth(jy, jm, delta) {
  const total = jy * 12 + (jm - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return { jy: ny, jm: nm };
}

/** Read-only accessor — never creates a record. */
export function getMonthRecord(data, workerId, monthKey) {
  const wl = (data && data.workerLedger) || {};
  const rec = wl[workerId] && wl[workerId][monthKey];
  return rec && typeof rec === 'object' ? rec : null;
}

/**
 * Pure month computation. No writes, no side effects.
 * @param {object} args.worker      worker object ({ id, name, dailyWage })
 * @param {object|null} args.monthRecord  ledger record or null
 * @param {string} args.monthKey    '1403-05'
 * @param {Array}  args.invoices    all invoices (current + archives)
 * @param {object} args.today       Tehran Jalali { jy, jm, jd }
 * @param {number} [args.openingBalance=0]  carried-over balance from prior months
 */
export function computeWorkerMonth({ worker, monthRecord, monthKey, invoices, today, openingBalance = 0 } = {}) {
  const opening = Number.isFinite(Number(openingBalance)) ? Number(openingBalance) : 0;

  const { jy, jm } = parseJalaliMonthKey(monthKey);
  const lastDay = jalaaliMonthLength(jy, jm);
  const now = today && Number.isInteger(today.jy) ? today : tehranJalaliAt();

  const isFuture = now.jy < jy || (now.jy === jy && now.jm < jm);
  const isCurrent = now.jy === jy && now.jm === jm;
  const isPast = now.jy > jy || (now.jy === jy && now.jm > jm);
  const maxCountDay = isFuture ? 0 : (isPast ? lastDay : Math.min(now.jd, lastDay));

  const rec = monthRecord && typeof monthRecord === 'object' ? monthRecord : null;
  const snapshotWage =
    rec && rec.wage != null && rec.wage !== '' && Number.isFinite(Number(rec.wage))
      ? Number(rec.wage) : null;
  const defaultWage = Number(worker && worker.dailyWage != null ? worker.dailyWage : 0);
  const dailyWage = snapshotWage != null ? snapshotWage : defaultWage;

  /* absences: valid only for 1..lastDay (month length changes clamp them) */
  const absentDays = [...new Set(
    ((rec && rec.absentDays) || [])
      .map(Number)
      .filter(d => Number.isInteger(d) && d >= 1 && d <= lastDay)
  )].sort((a, b) => a - b);
  const absentSet = new Set(absentDays);

  /* days worked: 0 when the month has no ledger record (untracked month);
     otherwise only days that have already happened and are not absent */
  let daysWorked = 0;
  if (rec) {
    for (let d = 1; d <= maxCountDay; d++) if (!absentSet.has(d)) daysWorked++;
  }

  const monthlySalary = dailyWage * daysWorked;

  const payments = ((rec && rec.payments) || [])
    .map(p => ({
      id: String((p && p.id) || ''),
      day: Number(p && p.day),
      amount: Number((p && p.amount) || 0),
      note: String((p && p.note) || ''),
      createdAt: p && p.createdAt ? String(p.createdAt) : null,
    }))
    .filter(p => Number.isInteger(p.day) && p.day >= 1 && p.day <= lastDay);

  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const balance = opening + monthlySalary - paid;

  /* revenue: Σ submitted invoice total for this worker, in this Jalali month (Tehran) */
  let revenue = 0, tips = 0, invoiceCount = 0;
  const wid = worker && worker.id;
  for (const inv of invoices || []) {
    if (!inv || inv.status !== STATUS.SUBMITTED) continue;
    if (!wid || inv.workerId !== wid) continue;
    const when = inv.submittedAt || inv.createdAt;
    if (!when) continue;
    const j = tehranJalaliAt(when);
    if (j.jy !== jy || j.jm !== jm) continue;
    revenue += Number(inv.total || 0);
    tips += Number(inv.tip || 0);
    invoiceCount += 1;
  }

  const shopRevenue = revenue - tips;
  const revenuePerDay = daysWorked > 0 ? shopRevenue / daysWorked : null;
  const wageRatio = monthlySalary > 0 ? shopRevenue / monthlySalary : null;

  return {
    monthKey, jy, jm,
    dailyWage, lastDay, maxCountDay,
    daysWorked, absentDays, monthlySalary, paid, balance,
    openingBalance: opening,
    closingBalance: balance,
    revenue, tips, shopRevenue, invoiceCount,
    revenuePerDay, wageRatio,
    payments,
    isFuture, isCurrent, isPast,
    snapshotWage,
    hasRecord: !!rec,
  };
}

/**
 * Compute a worker's month INCLUDING the carried-over balance from all
 * earlier tracked months. Read-only: never writes to data.
 *
 * A month is "tracked" for this worker if EITHER:
 *   - data.workerLedger[workerId][monthKey] is a non-null object, OR
 *   - there is at least one STATUS.SUBMITTED invoice for the worker
 *     whose Tehran Jalali month equals monthKey.
 *
 * The walk starts at the earliest tracked month and steps forward one
 * month at a time, feeding each month's closingBalance into the next
 * month's openingBalance, until the requested monthKey.
 */
export function computeWorkerMonthWithCarry({ worker, monthKey, data, invoices, today } = {}) {
  const target = parseJalaliMonthKey(monthKey);
  const wid = worker && worker.id;

  const tracked = new Set();
  const ledgerMonths = (data && data.workerLedger && wid && data.workerLedger[wid]) || {};
  for (const k of Object.keys(ledgerMonths)) {
    const r = ledgerMonths[k];
    if (r && typeof r === 'object') tracked.add(k);
  }
  for (const inv of invoices || []) {
    if (!inv || inv.status !== STATUS.SUBMITTED) continue;
    if (!wid || inv.workerId !== wid) continue;
    const when = inv.submittedAt || inv.createdAt;
    if (!when) continue;
    const j = tehranJalaliAt(when);
    tracked.add(jalaliMonthKey(j.jy, j.jm));
  }

  let earliest = null;
  for (const k of tracked) {
    try {
      const p = parseJalaliMonthKey(k);
      if (!earliest ||
          p.jy < earliest.jy ||
          (p.jy === earliest.jy && p.jm < earliest.jm)) earliest = p;
    } catch { /* ignore malformed keys */ }
  }

  /* No tracked month at/before the target → opening balance is 0 */
  if (!earliest ||
      earliest.jy > target.jy ||
      (earliest.jy === target.jy && earliest.jm > target.jm)) {
    const rec = getMonthRecord(data, wid, monthKey);
    return computeWorkerMonth({
      worker, monthRecord: rec, monthKey, invoices, today, openingBalance: 0,
    });
  }

  let cur = { ...earliest };
  let carry = 0;
  let result = null;
  const GUARD = 240;                 // safety cap; 20 years of months
  for (let i = 0; i < GUARD; i++) {
    const mk = jalaliMonthKey(cur.jy, cur.jm);
    const rec = getMonthRecord(data, wid, mk);
    result = computeWorkerMonth({
      worker, monthRecord: rec, monthKey: mk, invoices, today, openingBalance: carry,
    });
    carry = result.closingBalance;
    if (cur.jy === target.jy && cur.jm === target.jm) break;
    cur = shiftJalaliMonth(cur.jy, cur.jm, 1);
  }
  return result;
}

/* ---------- ledger mutators (each enforces permissions + validation) ---------- */
function requireWorker(data, workerId) {
  const worker = (data.workers || []).find(w => w.id === workerId);
  if (!worker) throw new GateError('worker', 'کارگر یافت نشد.');
  return worker;
}

function ledgerMonthContext(monthKey) {
  const { jy, jm } = parseJalaliMonthKey(monthKey);
  const lastDay = jalaaliMonthLength(jy, jm);
  const now = tehranJalaliAt();
  const isFuture = now.jy < jy || (now.jy === jy && now.jm < jm);
  const isCurrent = now.jy === jy && now.jm === jm;
  const maxCountDay = isFuture ? 0 : (isCurrent ? Math.min(now.jd, lastDay) : lastDay);
  return { jy, jm, lastDay, isFuture, isCurrent, maxCountDay };
}

/** Lazy creation of the month record; also clamps stale absences. */
function ensureWorkerMonth(data, worker, monthKey, ctx) {
  if (!data.workerLedger || typeof data.workerLedger !== 'object') data.workerLedger = {};
  const wl = data.workerLedger;
  if (!wl[worker.id] || typeof wl[worker.id] !== 'object') wl[worker.id] = {};
  const months = wl[worker.id];
  if (!months[monthKey] || typeof months[monthKey] !== 'object') {
    months[monthKey] = {
      wage: Number(worker.dailyWage || 0),
      absentDays: [],
      payments: [],
    };
  }
  const rec = months[monthKey];
  if (!Array.isArray(rec.absentDays)) rec.absentDays = [];
  if (!Array.isArray(rec.payments)) rec.payments = [];
  if (rec.wage == null || rec.wage === '') rec.wage = Number(worker.dailyWage || 0);

  /* month length changes clamp invalid absentDays */
  rec.absentDays = [...new Set(
    rec.absentDays
      .map(Number)
      .filter(d => Number.isInteger(d) && d >= 1 && d <= ctx.lastDay)
  )].sort((a, b) => a - b);

  return rec;
}

function requirePaymentDay(day, ctx) {
  const d = Number(day);
  if (!Number.isInteger(d) || d < 1 || d > ctx.lastDay)
    throw new GateError('day', 'روز پرداخت معتبر نیست.');
  if (ctx.isFuture || d > ctx.maxCountDay)
    throw new GateError('future', 'ثبت پرداخت برای روزهای آینده امکان‌پذیر نیست.');
  return d;
}

function requireNote(note) {
  const s = String(note ?? '').trim().slice(0, 200);
  if (!s) throw new GateError('note', 'شرح پرداخت را وارد کنید.');
  return s;
}

export function setWorkerWage(data, payload = {}, actor) {
  assertCan(actor, 'worker.wage.set', 'تغییر دستمزد فقط توسط حسابدار امکان‌پذیر است.');
  const worker = requireWorker(data, payload.workerId);
  const wage = requireInt(payload.dailyWage, 'دستمزد روزانه');
  const monthKey = String(payload.monthKey || '');
  const ctx = ledgerMonthContext(monthKey);
  if (ctx.isFuture) throw new GateError('future', 'دستمزد ماه‌های آینده قابل ویرایش نیست.');

  const rec = ensureWorkerMonth(data, worker, monthKey, ctx);
  rec.wage = wage;                 // snapshot into the viewed month
  worker.dailyWage = wage;         // default for future months
  return { data, workerId: worker.id, monthKey, wage };
}

export function toggleAbsence(data, payload = {}, actor) {
  assertCan(actor, 'ledger.edit', 'ویرایش دفتر کارگر فقط توسط حسابدار امکان‌پذیر است.');
  const worker = requireWorker(data, payload.workerId);
  const monthKey = String(payload.monthKey || '');
  const ctx = ledgerMonthContext(monthKey);
  if (ctx.isFuture) throw new GateError('future', 'ماه‌های آینده قابل ویرایش نیستند.');

  const day = Number(payload.day);
  if (!Number.isInteger(day) || day < 1 || day > ctx.lastDay)
    throw new GateError('day', 'روز انتخاب‌شده معتبر نیست.');
  if (day > ctx.maxCountDay)
    throw new GateError('future', 'روزهای آینده قابل ویرایش نیستند.');

  const rec = ensureWorkerMonth(data, worker, monthKey, ctx);
  const set = new Set(rec.absentDays);
  if (set.has(day)) set.delete(day); else set.add(day);
  rec.absentDays = [...set].sort((a, b) => a - b);

  return { data, workerId: worker.id, monthKey, day, absentDays: rec.absentDays };
}

export function addPayment(data, payload = {}, actor) {
  assertCan(actor, 'payment.add', 'ثبت پرداخت فقط توسط حسابدار امکان‌پذیر است.');
  const worker = requireWorker(data, payload.workerId);
  const monthKey = String(payload.monthKey || '');
  const ctx = ledgerMonthContext(monthKey);
  const day = requirePaymentDay(payload.day, ctx);
  const amount = requireInt(payload.amount, 'مبلغ پرداخت');
  const note = requireNote(payload.note);

  const rec = ensureWorkerMonth(data, worker, monthKey, ctx);
  let id = payload.id ? String(payload.id) : '';
  if (!id || rec.payments.some(p => p.id === id))
    id = `pay_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  const payment = { id, day, amount, note, createdAt: new Date().toISOString() };
  rec.payments.push(payment);
  return { data, workerId: worker.id, monthKey, payment };
}

export function updatePayment(data, payload = {}, actor) {
  assertCan(actor, 'payment.edit', 'ویرایش پرداخت فقط توسط حسابدار امکان‌پذیر است.');
  const worker = requireWorker(data, payload.workerId);
  const monthKey = String(payload.monthKey || '');
  const ctx = ledgerMonthContext(monthKey);
  const rec = ensureWorkerMonth(data, worker, monthKey, ctx);

  const payment = rec.payments.find(p => p.id === payload.paymentId);
  if (!payment) throw new GateError('not_found', 'پرداخت یافت نشد.');

  if (payload.amount !== undefined) payment.amount = requireInt(payload.amount, 'مبلغ پرداخت');
  if (payload.note !== undefined) payment.note = requireNote(payload.note);
  if (payload.day !== undefined) payment.day = requirePaymentDay(payload.day, ctx);

  return { data, workerId: worker.id, monthKey, payment: { ...payment } };
}

export function deletePayment(data, payload = {}, actor) {
  assertCan(actor, 'payment.delete', 'حذف پرداخت فقط توسط حسابدار امکان‌پذیر است.');
  const worker = requireWorker(data, payload.workerId);
  const monthKey = String(payload.monthKey || '');
  const ctx = ledgerMonthContext(monthKey);
  const rec = ensureWorkerMonth(data, worker, monthKey, ctx);

  const idx = rec.payments.findIndex(p => p.id === payload.paymentId);
  if (idx < 0) throw new GateError('not_found', 'پرداخت یافت نشد.');
  const [removed] = rec.payments.splice(idx, 1);
  return { data, workerId: worker.id, monthKey, payment: removed };
}
