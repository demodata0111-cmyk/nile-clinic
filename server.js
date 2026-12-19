#!/usr/bin/env node
/**
 * عيادة النيل التخصصية — بروتوتايب حجز عيادات: نسخة المريض + نسخة العيادة على سيرفر واحد.
 * Node.js نقي، صفر dependencies، تخزين JSON آمن (tmp + rename).
 * التشغيل: node server.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const dgram = require('dgram');

const PORT = Number(process.env.PORT || 3000);
// كشف إننا شغالين على استضافة (مش على لابتوب) — عشان منطبعش لينك شبكة محلية هناك
const PUBLIC_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/$/, '');
const ON_CLOUD = !!(PUBLIC_URL || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT ||
  process.env.FLY_APP_NAME || process.env.DYNO || process.env.NODE_ENV === 'production');
const TZ = 'Africa/Cairo';
const CLINIC_NAME = 'عيادة النيل التخصصية';
// على السحابة (Render وغيرها) القرص مؤقت: تقدر تحدد مسار البيانات من DATA_DIR
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SLOT_MIN = 20;
// مرفقات الروشتة: صور أو PDF لحد 4 ميجا
const MAX_ATTACH = 4 * 1024 * 1024;
const ATTACH_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

/* ===================== أدوات الوقت (بتوقيت القاهرة) ===================== */
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDate(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function todayStr() { return fmtDate(new Date()); }
function nowHM() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = Number(parts.find(p => p.type === 'hour').value) % 24;
  return pad2(h) + ':' + parts.find(p => p.type === 'minute').value;
}
function nowMinutes() { const p = nowHM().split(':').map(Number); return p[0] * 60 + p[1]; }
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function weekdayOf(dateStr) { return new Date(dateStr + 'T12:00:00Z').getUTCDay(); }
function minToHM(m) { m = ((m % 1440) + 1440) % 1440; return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60); }
function hmToMin(hm) { const p = hm.split(':').map(Number); return p[0] * 60 + p[1]; }

function tzOffsetMinutes(date) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const p = dtf.formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {});
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
  return (asUTC - Math.floor(date.getTime() / 1000) * 1000) / 60000;
}
/** تاريخ + وقت بتوقيت القاهرة -> epoch ms */
function zonedToEpoch(dateStr, timeStr) {
  const t = timeStr.length === 5 ? timeStr : '00:00';
  const naive = Date.parse(dateStr + 'T' + t + ':00Z');
  let off = tzOffsetMinutes(new Date(naive));
  let guess = naive - off * 60000;
  off = tzOffsetMinutes(new Date(guess));
  return naive - off * 60000;
}
function minutesUntil(dateStr, timeStr) {
  return Math.round((zonedToEpoch(dateStr, timeStr) - Date.now()) / 60000);
}

/* ===================== التخزين ===================== */
let db = null;
function newId(p) { return p + '_' + crypto.randomBytes(5).toString('hex'); }

function save() {
  const tmp = DB_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

function seed() {
  const today = todayStr();
  const docs = [
    { id: 'doc_amira', name: 'د. أميرة الشناوي', title: 'استشاري باطنة وسكر', specialty: 'باطنة', days: [0, 1, 2, 3, 4, 6], start: '10:00', end: '22:00', room: 'غرفة 1', color: '#0f766e' },
    { id: 'doc_hazem', name: 'د. حازم عبد العال', title: 'أخصائي قلب وأوعية دموية', specialty: 'قلب', days: [0, 1, 2, 3, 4, 5], start: '12:00', end: '22:00', room: 'غرفة 2', color: '#1d4ed8' },
    { id: 'doc_salma', name: 'د. سلمى فتحي', title: 'أخصائية أطفال وحديثي الولادة', specialty: 'أطفال', days: [0, 1, 2, 3, 4, 5, 6], start: '10:00', end: '21:00', room: 'غرفة 3', color: '#b45309' }
  ];
  const patients = [
    { id: 'pat_mahmoud', name: 'محمود طه', phone: '01012345678', gender: 'ذكر', birthYear: 1996, createdAt: new Date().toISOString() },
    { id: 'pat_nour', name: 'نور الهدى سامي', phone: '01098765432', gender: 'أنثى', birthYear: 1993, createdAt: new Date().toISOString() },
    { id: 'pat_hassan', name: 'حسن عبد الرحيم', phone: '01122334455', gender: 'ذكر', birthYear: 1968, createdAt: new Date().toISOString() },
    { id: 'pat_mona', name: 'منى إبراهيم', phone: '01233445566', gender: 'أنثى', birthYear: 1985, createdAt: new Date().toISOString() },
    { id: 'pat_karim', name: 'كريم مصطفى', phone: '01555667788', gender: 'ذكر', birthYear: 2015, createdAt: new Date().toISOString() },
    { id: 'pat_shaimaa', name: 'شيماء رفعت', phone: '01066554433', gender: 'أنثى', birthYear: 1990, createdAt: new Date().toISOString() }
  ];
  const appointments = [];
  const visits = [];
  let qn = 1;

  // مواعيد النهاردة — متولّدة حوالين الوقت الحالي عشان الديمو يبان حي
  const amira = docs[0];
  const inHours = nowMinutes() >= hmToMin(amira.start) && nowMinutes() < hmToMin(amira.end) - 20;
  let base = inHours ? nowMinutes() - 40 : hmToMin(amira.start);
  base = Math.max(hmToMin(amira.start), Math.min(base, hmToMin(amira.end) - 140));
  const todays = [
    ['doc_amira', 'pat_hassan', minToHM(base), 'متابعة ضغط وسكر'],
    ['doc_amira', 'pat_mona', minToHM(base + 20), 'صداع متكرر ودوخة'],
    ['doc_amira', 'pat_nour', minToHM(base + 40), 'متابعة تحاليل الغدة'],
    ['doc_amira', 'pat_mahmoud', minToHM(base + 60), 'كشف جديد — تعب وإجهاد'],
    ['doc_hazem', 'pat_shaimaa', minToHM(base + 40), 'ألم في الصدر عند المجهود'],
    ['doc_hazem', 'pat_hassan', minToHM(base + 80), 'متابعة رسم قلب']
  ];
  todays.forEach(([doctorId, patientId, time, reason], i) => {
    const status = inHours ? (i === 0 ? 'done' : (i === 1 ? 'in' : 'booked')) : 'booked';
    appointments.push({
      id: newId('apt'), doctorId, patientId, date: today, time,
      status, queueNo: 0, reason,
      createdAt: new Date().toISOString(),
      calledAt: status === 'booked' ? null : new Date().toISOString()
    });
  });

  // ترقيم الطابور لكل دكتور في كل يوم حسب ترتيب الوقت
  appointments.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const perDoc = {};
  appointments.forEach(a => {
    const k = a.doctorId + '|' + a.date;
    perDoc[k] = (perDoc[k] || 0) + 1;
    a.queueNo = perDoc[k];
  });

  // مواعيد الأيام الجاية — على أيام شغل د. أميرة بس
  const futureDays = [];
  for (let i = 1; i <= 10 && futureDays.length < 3; i++) {
    const d = addDays(today, i);
    if (docs[0].days.includes(weekdayOf(d))) futureDays.push(d);
  }
  futureDays.forEach((d, idx) => {
    appointments.push({
      id: newId('apt'), doctorId: 'doc_amira', patientId: 'pat_mahmoud', date: d,
      time: idx === 0 ? '18:00' : '17:20',
      status: 'booked', queueNo: 0, reason: 'متابعة نتايج التحاليل',
      createdAt: new Date().toISOString(), calledAt: null
    });
  });

  // زيارات قديمة + روشتات
  const pastDate1 = addDays(today, -21), pastDate2 = addDays(today, -95);
  visits.push({
    id: newId('vis'), patientId: 'pat_mahmoud', doctorId: 'doc_amira', date: pastDate1, time: '17:40',
    complaint: 'إجهاد عام وصداع من أسبوع',
    diagnosis: 'أنيميا نقص حديد بسيطة (Hb 11.2)',
    notes: 'ينصح بتحليل صورة دم كاملة بعد 6 أسابيع، والإكثار من البروتين.',
    prescription: [
      { name: 'Ferrofol كبسولات', dose: 'كبسولة بعد الفطار', duration: 'شهرين' },
      { name: 'فيتامين د 50000', dose: 'قرص أسبوعياً', duration: '8 أسابيع' }
    ],
    followUp: addDays(pastDate1, 45),
    createdAt: new Date().toISOString()
  });
  visits.push({
    id: newId('vis'), patientId: 'pat_mahmoud', doctorId: 'doc_amira', date: pastDate2, time: '19:00',
    complaint: 'حرارة والتهاب في الزور',
    diagnosis: 'التهاب لوزتين بكتيري',
    notes: 'راحة 3 أيام وسوائل دافئة.',
    prescription: [
      { name: 'Augmentin 1g', dose: 'قرص كل 12 ساعة', duration: '7 أيام' },
      { name: 'Panadol Extra', dose: 'قرص عند اللزوم', duration: '5 أيام' }
    ],
    followUp: '',
    createdAt: new Date().toISOString()
  });
  visits.push({
    id: newId('vis'), patientId: 'pat_hassan', doctorId: 'doc_amira', date: today, time: '16:00',
    complaint: 'متابعة ضغط',
    diagnosis: 'ارتفاع ضغط دم غير منتظم — 150/95',
    notes: 'تقليل الملح والكافيين، وقياس الضغط مرتين يومياً.',
    prescription: [{ name: 'Concor 5mg', dose: 'قرص صباحاً', duration: 'شهر' }],
    followUp: addDays(today, 30),
    createdAt: new Date().toISOString()
  });

  return {
    meta: { version: 1, createdAt: new Date().toISOString(), clinic: CLINIC_NAME },
    settings: { pin: '2468', reminderHours: 6, slotMinutes: SLOT_MIN, reminderTemplate: '' },
    doctors: docs,
    patients,
    appointments,
    visits,
    reminders: [],
    sessions: []
  };
}

function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    try {
      db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (!db.doctors || !db.appointments) throw new Error('bad db');
      return;
    } catch (e) {
      const bak = DB_FILE + '.corrupt-' + Date.now();
      try { fs.renameSync(DB_FILE, bak); } catch (_) {}
      console.log('⚠️  ملف البيانات تالف، اتعمل نسخة احتياطية:', bak);
    }
  }
  db = seed();
  save();
}

/* ===================== أدوات HTTP ===================== */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}
function sendHtml(res, html, code) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(code || 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length
  });
  res.end(body);
}
function readBody(req, maxBytes) {
  const cap = maxBytes || 1e6;
  return new Promise((resolve) => {
    let raw = '';
    let size = 0;
    let done = false;
    let tooBig = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    req.on('data', c => {
      if (done) return;
      size += c.length;
      // بنسيب الطلب يخلص (بنقرا وبنرمي) عشان نقدر نرد برسالة واضحة بدل ما نقطع الاتصال
      if (size > cap) { tooBig = true; raw = ''; return; }
      raw += c;
    });
    req.on('end', () => {
      if (done) return;
      if (tooBig) return finish({ __tooBig: true });
      if (!raw) return finish({});
      try { finish(JSON.parse(raw)); } catch (e) { finish({}); }
    });
    req.on('error', () => finish({}));
  });
}
/** يتعرف على نوع الملف من أول بايتاته — مش بنثق في النوع اللي جاي من المتصفح */
function sniffMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}
function findAttachment(id) {
  for (let i = 0; i < db.visits.length; i++) {
    const v = db.visits[i];
    const list = Array.isArray(v.attachments) ? v.attachments : [];
    for (let j = 0; j < list.length; j++) {
      if (list[j].id === id) return { visit: v, att: list[j] };
    }
  }
  return null;
}
function parseCookies(req) {
  const h = req.headers.cookie || '';
  const out = {};
  h.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function tokenOf(req, body) {
  const h = req.headers['x-token'];
  if (h) return String(h);
  const c = parseCookies(req);
  if (c.sid) return c.sid;
  if (body && body.token) return String(body.token);
  return '';
}
function sessionOf(req, body) {
  const t = tokenOf(req, body);
  if (!t) return null;
  return db.sessions.find(s => s.token === t) || null;
}
function normPhone(p) {
  let s = String(p || '').replace(/[^\d+]/g, '');
  if (s.startsWith('+20')) s = '0' + s.slice(3);
  if (s.startsWith('20') && s.length === 12) s = '0' + s.slice(2);
  if (s.length === 10 && s.startsWith('1')) s = '0' + s;
  return s;
}
function validPhone(p) { return /^01[0-9]{9}$/.test(p); }
function clean(s, max) { return String(s == null ? '' : s).trim().slice(0, max || 200); }

/* ===================== منطق العيادة ===================== */
function doctorById(id) { return db.doctors.find(d => d.id === id) || null; }
function activeDoctors() { return db.doctors.filter(d => !d.archived); }
function doctorUsage(id) {
  const today = todayStr();
  const appts = db.appointments.filter(a => a.doctorId === id);
  return {
    appointments: appts.length,
    upcoming: appts.filter(a => a.status !== 'cancelled' && a.status !== 'done' && a.date >= today).length,
    visits: db.visits.filter(v => v.doctorId === id).length
  };
}
const DOC_COLORS = ['#0f766e', '#1d4ed8', '#b45309', '#7c3aed', '#be123c', '#0369a1', '#15803d', '#a16207'];
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!isFinite(n) || v === '' || v === null) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}
/** يتحقق من بيانات الدكتور الجاية من الشاشة ويرجع { doc } أو { error } */
function sanitizeDoctor(b) {
  const name = clean(b.name, 60);
  if (name.length < 2) return { error: 'اكتب اسم الدكتور (حرفين على الأقل).' };
  let days = Array.isArray(b.days) ? b.days.map(Number) : [];
  days = Array.from(new Set(days.filter(n => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, c) => a - c);
  if (!days.length) return { error: 'اختار يوم عمل واحد على الأقل.' };
  const start = /^\d{1,2}:\d{2}$/.test(String(b.start || '')) ? String(b.start).padStart(5, '0') : '';
  const end = /^\d{1,2}:\d{2}$/.test(String(b.end || '')) ? String(b.end).padStart(5, '0') : '';
  if (!start || !end) return { error: 'حدد بداية ونهاية وقت العمل.' };
  if (hmToMin(end) - hmToMin(start) < 10) return { error: 'نهاية العمل لازم تكون بعد بدايته.' };
  const slotMinutes = clampInt(b.slotMinutes, 5, 120, docSlotMinutes({}));
  const fee = (b.fee === '' || b.fee === null || b.fee === undefined) ? null : clampInt(b.fee, 0, 100000, null);
  const color = /^#[0-9a-fA-F]{6}$/.test(String(b.color || '')) ? String(b.color)
    : DOC_COLORS[db.doctors.length % DOC_COLORS.length];
  return {
    doc: {
      name,
      title: clean(b.title, 80),
      specialty: clean(b.specialty, 40) || 'عام',
      room: clean(b.room, 30),
      days, start, end, slotMinutes, fee, color
    }
  };
}
function patientById(id) { return db.patients.find(p => p.id === id) || null; }
function apptById(id) { return db.appointments.find(a => a.id === id) || null; }

function takenSlots(doctorId, date) {
  const set = new Set();
  db.appointments.forEach(a => {
    if (a.doctorId === doctorId && a.date === date && a.status !== 'cancelled') set.add(a.time);
  });
  return set;
}
function docSlotMinutes(d) {
  const n = Number(d && d.slotMinutes);
  if (n >= 5 && n <= 120) return Math.round(n);
  const g = Number(db.settings && db.settings.slotMinutes);
  return (g >= 5 && g <= 120) ? Math.round(g) : SLOT_MIN;
}
function slotsFor(doctorId, date) {
  const d = doctorById(doctorId);
  if (!d || d.archived) return [];
  if (!d.days.includes(weekdayOf(date))) return [];
  const taken = takenSlots(doctorId, date);
  const out = [];
  const isToday = date === todayStr();
  const step = docSlotMinutes(d);
  for (let m = hmToMin(d.start); m + step <= hmToMin(d.end); m += step) {
    const t = minToHM(m);
    if (taken.has(t)) continue;
    if (isToday && m <= nowMinutes() + 10) continue;
    out.push(t);
  }
  return out;
}
function dayLabel(date) {
  const days = ['الأحد', 'الاتنين', 'التلات', 'الأربع', 'الخميس', 'الجمعة', 'السبت'];
  return days[weekdayOf(date)];
}
function arDate(date) {
  const [y, m, d] = date.split('-');
  return d + '/' + m;
}

function queueState(doctorId, date) {
  const list = db.appointments
    .filter(a => a.doctorId === doctorId && a.date === date && a.status !== 'cancelled')
    .sort((a, b) => a.time.localeCompare(b.time));
  const serving = list.find(a => a.status === 'in') || null;
  const waiting = list.filter(a => a.status === 'booked');
  const done = list.filter(a => a.status === 'done');
  return { list, serving, waiting, done };
}

function apptView(a) {
  const p = patientById(a.patientId) || { name: '—', phone: '' };
  const d = doctorById(a.doctorId) || { name: '—', room: '' };
  const vis = db.visits.find(v => v.appointmentId === a.id);
  return {
    id: a.id, date: a.date, time: a.time, status: a.status, queueNo: a.queueNo,
    reason: a.reason, doctorId: a.doctorId, doctorName: d.name, room: d.room,
    patientId: a.patientId, patientName: p.name, patientPhone: p.phone,
    hasVisit: !!vis, visitId: vis ? vis.id : null
  };
}
function visitView(v) {
  const d = doctorById(v.doctorId) || { name: '—' };
  return {
    id: v.id, date: v.date, time: v.time, doctorName: d.name,
    complaint: v.complaint || '', diagnosis: v.diagnosis || '', notes: v.notes || '',
    prescription: v.prescription || [], followUp: v.followUp || '',
    attachments: (Array.isArray(v.attachments) ? v.attachments : []).map(a => ({ id: a.id, name: a.name, mime: a.mime, size: a.size, at: a.at }))
  };
}

function waNumber(phone) {
  let s = normPhone(phone);
  if (s.startsWith('0')) s = '20' + s.slice(1);
  return s;
}
function reminderMessage(a) {
  const p = patientById(a.patientId) || { name: '' };
  const d = doctorById(a.doctorId) || { name: '' };
  const tpl = db.settings.reminderTemplate;
  const vars = {
    '{الاسم}': p.name, '{الدكتور}': d.name, '{الوقت}': a.time,
    '{التاريخ}': arDate(a.date) + ' (' + dayLabel(a.date) + ')', '{العيادة}': CLINIC_NAME
  };
  let msg = tpl || 'أهلاً {الاسم}، فاكرينك بميعادك في {العيادة} مع {الدكتور} يوم {التاريخ} الساعة {الوقت}. لو الميعاد مش مناسب كلمنا نغيّره.';
  Object.keys(vars).forEach(k => { msg = msg.split(k).join(vars[k]); });
  return msg;
}
function reminderRow(a) {
  const msg = reminderMessage(a);
  const num = waNumber((patientById(a.patientId) || {}).phone || '');
  return {
    appointmentId: a.id, patientName: (patientById(a.patientId) || {}).name || '',
    patientPhone: (patientById(a.patientId) || {}).phone || '',
    doctorName: (doctorById(a.doctorId) || {}).name || '',
    date: a.date, time: a.time, minutesUntil: minutesUntil(a.date, a.time),
    message: msg, waLink: 'https://wa.me/' + num + '?text=' + encodeURIComponent(msg),
    sent: db.reminders.some(r => r.appointmentId === a.id)
  };
}

/* ===================== API ===================== */
async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const bigBody = (p === '/api/clinic/visit-attachment');
  const body = (m === 'POST' || m === 'PUT' || m === 'DELETE') ? await readBody(req, bigBody ? 8e6 : 1e6) : {};
  const sess = sessionOf(req, body);

  /* ---------- المريض ---------- */
  if (p === '/api/patient/login' && m === 'POST') {
    const phone = normPhone(body.phone);
    if (!validPhone(phone)) return sendJson(res, 400, { error: 'اكتب رقم موبايل مصري صحيح (11 رقم يبدأ بـ 01).' });
    const pt = db.patients.find(x => x.phone === phone);
    if (!pt) return sendJson(res, 404, { error: 'not_registered', message: 'الرقم ده مش مسجل عندنا. سجّل بياناتك في ثانية.' });
    const token = crypto.randomBytes(18).toString('hex');
    db.sessions.push({ token, role: 'patient', patientId: pt.id, createdAt: new Date().toISOString() });
    save();
    return sendJson(res, 200, { token, patient: { id: pt.id, name: pt.name, phone: pt.phone } });
  }

  if (p === '/api/patient/register' && m === 'POST') {
    const phone = normPhone(body.phone);
    const name = clean(body.name, 60);
    if (!validPhone(phone)) return sendJson(res, 400, { error: 'رقم الموبايل مش صحيح.' });
    if (name.length < 3) return sendJson(res, 400, { error: 'اكتب اسمك بالكامل.' });
    if (db.patients.some(x => x.phone === phone)) return sendJson(res, 409, { error: 'الرقم مسجل بالفعل، ادخل بيه.' });
    const pt = {
      id: newId('pat'), name, phone,
      gender: clean(body.gender, 10) || '—',
      birthYear: Number(body.birthYear) || null,
      createdAt: new Date().toISOString()
    };
    db.patients.push(pt);
    const token = crypto.randomBytes(18).toString('hex');
    db.sessions.push({ token, role: 'patient', patientId: pt.id, createdAt: new Date().toISOString() });
    save();
    return sendJson(res, 200, { token, patient: { id: pt.id, name: pt.name, phone: pt.phone } });
  }

  if (p === '/api/patient/doctors' && m === 'GET') {
    const today = todayStr();
    const list = activeDoctors().map(d => {
      const q = queueState(d.id, today);
      return {
        id: d.id, name: d.name, title: d.title || '', specialty: d.specialty || '',
        room: d.room || '', color: d.color || '#0f766e', start: d.start, end: d.end,
        days: d.days, slotMinutes: docSlotMinutes(d), fee: d.fee == null ? null : d.fee,
        workingToday: d.days.includes(weekdayOf(today)),
        waiting: q.waiting.length, serving: q.serving ? q.serving.queueNo : null
      };
    });
    return sendJson(res, 200, { doctors: list, today });
  }

  if (p === '/api/patient/slots' && m === 'GET') {
    const doctorId = url.searchParams.get('doctorId');
    const date = url.searchParams.get('date') || todayStr();
    const d = doctorById(doctorId);
    if (!d || d.archived) return sendJson(res, 404, { error: 'الدكتور ده مش متاح للحجز.' });
    return sendJson(res, 200, { date, slots: slotsFor(doctorId, date), working: d.days.includes(weekdayOf(date)) });
  }

  if (p === '/api/patient/calendar' && m === 'GET') {
    const doctorId = url.searchParams.get('doctorId');
    const d = doctorById(doctorId);
    if (!d || d.archived) return sendJson(res, 404, { error: 'الدكتور ده مش متاح للحجز.' });
    const out = [];
    for (let i = 0; i < 14; i++) {
      const date = addDays(todayStr(), i);
      out.push({ date, day: dayLabel(date), working: d.days.includes(weekdayOf(date)), free: slotsFor(doctorId, date).length });
    }
    return sendJson(res, 200, { days: out });
  }

  if (p === '/api/patient/book' && m === 'POST') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'لازم تدخل الأول.' });
    const d = doctorById(body.doctorId);
    if (!d || d.archived) return sendJson(res, 404, { error: 'الدكتور ده مش متاح للحجز.' });
    const date = String(body.date || '');
    const time = String(body.time || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return sendJson(res, 400, { error: 'اختار يوم ووقت.' });
    if (!slotsFor(d.id, date).includes(time)) return sendJson(res, 409, { error: 'الميعاد ده اتحجز خلاص. اختار ميعاد تاني.' });
    const q = queueState(d.id, date);
    const apt = {
      id: newId('apt'), doctorId: d.id, patientId: sess.patientId, date, time,
      status: 'booked', queueNo: q.list.length + 1, reason: clean(body.reason, 160),
      createdAt: new Date().toISOString(), calledAt: null
    };
    db.appointments.push(apt);
    save();
    return sendJson(res, 200, { ok: true, appointment: apptView(apt), message: 'تم حجز الميعاد. رقم دورك ' + apt.queueNo + '.' });
  }

  if (p === '/api/patient/home' && m === 'GET') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'unauthorized' });
    const pt = patientById(sess.patientId);
    const today = todayStr();
    const mine = db.appointments.filter(a => a.patientId === pt.id && a.status !== 'cancelled');
    const upcoming = mine.filter(a => a.date >= today && a.status !== 'done').sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    const next = upcoming[0] || null;
    let queue = null;
    if (next) {
      const q = queueState(next.doctorId, next.date);
      const ahead = q.list.filter(a => a.status !== 'done' && a.status !== 'cancelled' && a.time <= next.time);
      queue = {
        serving: q.serving ? { queueNo: q.serving.queueNo, name: (patientById(q.serving.patientId) || {}).name || '' } : null,
        position: ahead.findIndex(a => a.id === next.id) + 1,
        waiting: q.waiting.length,
        isNow: next.date === today,
        status: next.status
      };
    }
    return sendJson(res, 200, {
      patient: { id: pt.id, name: pt.name, phone: pt.phone },
      next: next ? apptView(next) : null,
      queue,
      upcomingCount: upcoming.length,
      visitsCount: db.visits.filter(v => v.patientId === pt.id).length,
      today
    });
  }

  if (p === '/api/patient/appointments' && m === 'GET') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'unauthorized' });
    const today = todayStr();
    const mine = db.appointments.filter(a => a.patientId === sess.patientId);
    return sendJson(res, 200, {
      upcoming: mine.filter(a => a.status !== 'cancelled' && (a.date > today || (a.date === today && a.status !== 'done')) && a.status !== 'done')
        .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).map(apptView),
      past: mine.filter(a => a.status === 'done' || a.date < today || a.status === 'cancelled')
        .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).map(apptView)
    });
  }

  if (p === '/api/patient/visits' && m === 'GET') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'unauthorized' });
    const list = db.visits.filter(v => v.patientId === sess.patientId)
      .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).map(visitView);
    return sendJson(res, 200, { visits: list });
  }

  if (p === '/api/patient/queue' && m === 'GET') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'unauthorized' });
    const doctorId = url.searchParams.get('doctorId');
    const date = url.searchParams.get('date') || todayStr();
    const q = queueState(doctorId, date);
    const mine = db.appointments.find(a => a.patientId === sess.patientId && a.doctorId === doctorId && a.date === date && a.status !== 'cancelled');
    const ahead = mine ? q.list.filter(a => a.status !== 'done' && a.time <= mine.time) : [];
    return sendJson(res, 200, {
      serving: q.serving ? q.serving.queueNo : null,
      servingName: q.serving ? (patientById(q.serving.patientId) || {}).name : null,
      waiting: q.waiting.length, done: q.done.length,
      position: mine ? ahead.findIndex(a => a.id === mine.id) + 1 : null,
      myStatus: mine ? mine.status : null, myQueueNo: mine ? mine.queueNo : null
    });
  }

  if (p === '/api/patient/cancel' && m === 'POST') {
    if (!sess || sess.role !== 'patient') return sendJson(res, 401, { error: 'unauthorized' });
    const a = apptById(body.appointmentId);
    if (!a || a.patientId !== sess.patientId) return sendJson(res, 404, { error: 'الميعاد مش موجود.' });
    if (a.status === 'done' || a.status === 'in') return sendJson(res, 409, { error: 'مش ممكن تلغي ميعاد بدأ خلاص.' });
    a.status = 'cancelled';
    save();
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- شاشة الانتظار ---------- */
  if (p === '/api/display/state' && m === 'GET') {
    if (!sess || sess.role !== 'clinic') return sendJson(res, 401, { error: 'لازم تدخل بكود العيادة.' });
    const today = todayStr();
    const wd = weekdayOf(today);
    const firstName = id => {
      const pt = patientById(id) || {};
      return String(pt.name || '').trim().split(/\s+/)[0] || '—';
    };
    const build = d => {
      const q = queueState(d.id, today);
      return {
        id: d.id, name: d.name, room: d.room || '', color: d.color || '#0f766e',
        working: (d.days || []).includes(wd),
        serving: q.serving ? { no: q.serving.queueNo, name: firstName(q.serving.patientId) } : null,
        next: q.waiting.length ? { no: q.waiting[0].queueNo, name: firstName(q.waiting[0].patientId) } : null,
        waiting: q.waiting.length,
        done: q.done.length
      };
    };
    const list = activeDoctors().map(build);
    const want = clean(url.searchParams.get('doc'), 40);
    const doctor = want ? (list.find(x => x.id === want) || null) : null;
    return sendJson(res, 200, { clinic: CLINIC_NAME, today, day: dayLabel(today), now: nowHM(), doctor, doctors: list });
  }

  /* ---------- ملفات الروشتات (بجلسة بس) ---------- */
  if (p.startsWith('/api/file/') && m === 'GET') {
    if (!sess) return sendJson(res, 401, { error: 'لازم تدخل الأول.' });
    const id = decodeURIComponent(p.slice('/api/file/'.length));
    const found = findAttachment(id);
    if (!found) return sendJson(res, 404, { error: 'الملف مش موجود.' });
    if (sess.role === 'patient') {
      if (found.visit.patientId !== sess.patientId) return sendJson(res, 403, { error: 'الملف ده مش بتاعك.' });
    } else if (sess.role !== 'clinic') {
      return sendJson(res, 403, { error: 'مش مسموح.' });
    }
    const att = found.att;
    const file = path.join(UPLOAD_DIR, att.stored || (att.id + '.' + (ATTACH_TYPES[att.mime] || 'bin')));
    let st;
    try { st = fs.statSync(file); } catch (e) { return sendJson(res, 404, { error: 'الملف مش موجود على السيرفر.' }); }
    const name = String(att.name || ('prescription.' + (ATTACH_TYPES[att.mime] || 'bin')));
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    const dl = url.searchParams.get('download') === '1';
    res.writeHead(200, {
      'Content-Type': att.mime || 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': (dl ? 'attachment' : 'inline') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  /* ---------- العيادة ---------- */
  if (p === '/api/clinic/login' && m === 'POST') {
    if (String(body.pin || '') !== String(db.settings.pin)) {
      return sendJson(res, 401, { error: 'الكود غلط. جرّب تاني.' });
    }
    const token = crypto.randomBytes(18).toString('hex');
    db.sessions.push({ token, role: 'clinic', createdAt: new Date().toISOString() });
    save();
    return sendJson(res, 200, { token });
  }
  if (p === '/api/clinic/logout' && m === 'POST') {
    if (sess) { db.sessions = db.sessions.filter(s => s.token !== sess.token); save(); }
    return sendJson(res, 200, { ok: true });
  }

  if (p.startsWith('/api/clinic/')) {
    if (!sess || sess.role !== 'clinic') return sendJson(res, 401, { error: 'لازم تدخل بكود العيادة.' });

    if (p === '/api/clinic/overview' && m === 'GET') {
      const date = url.searchParams.get('date') || todayStr();
      const act = activeDoctors();
      const doctorId = url.searchParams.get('doctorId') || (act[0] ? act[0].id : '');
      const q = queueState(doctorId, date);
      const all = db.appointments.filter(a => a.date === date && a.status !== 'cancelled');
      const due = db.appointments
        .filter(a => a.status === 'booked')
        .map(a => ({ a, m: minutesUntil(a.date, a.time) }))
        .filter(x => x.m >= -10 && x.m <= 60 * 6)
        .sort((x, y) => x.m - y.m).slice(0, 12)
        .map(x => reminderRow(x.a));
      return sendJson(res, 200, {
        date, doctorId, now: nowHM(),
        doctors: act.map(d => ({ id: d.id, name: d.name, specialty: d.specialty, color: d.color, room: d.room })),
        serving: q.serving ? apptView(q.serving) : null,
        waiting: q.waiting.map(apptView),
        done: q.done.map(apptView),
        stats: {
          total: all.length,
          waiting: q.waiting.length,
          done: q.done.length,
          patients: new Set(all.map(a => a.patientId)).size
        },
        remindersDue: due
      });
    }

    if (p === '/api/clinic/appointments' && m === 'GET') {
      const date = url.searchParams.get('date') || todayStr();
      const doctorId = url.searchParams.get('doctorId') || '';
      const qtext = clean(url.searchParams.get('q'), 60);
      let list = db.appointments.filter(a => a.date === date && a.status !== 'cancelled');
      if (doctorId) list = list.filter(a => a.doctorId === doctorId);
      list = list.sort((a, b) => a.time.localeCompare(b.time)).map(apptView);
      if (qtext) list = list.filter(a => a.patientName.includes(qtext) || a.patientPhone.includes(qtext));
      return sendJson(res, 200, { date, appointments: list });
    }

    if (p === '/api/clinic/call-next' && m === 'POST') {
      const doctorId = String(body.doctorId || '');
      const date = String(body.date || todayStr());
      const q = queueState(doctorId, date);
      if (q.serving) q.serving.status = 'done';
      const next = q.waiting[0];
      if (!next) { save(); return sendJson(res, 200, { ok: false, message: 'مفيش حد مستني في الطابور.' }); }
      next.status = 'in';
      next.calledAt = new Date().toISOString();
      save();
      return sendJson(res, 200, { ok: true, called: apptView(next), message: 'بننده على ' + (patientById(next.patientId) || {}).name });
    }

    if (p === '/api/clinic/status' && m === 'POST') {
      const a = apptById(body.appointmentId);
      if (!a) return sendJson(res, 404, { error: 'الميعاد مش موجود.' });
      const st = String(body.status || '');
      if (!['booked', 'in', 'done', 'cancelled'].includes(st)) return sendJson(res, 400, { error: 'حالة غير معروفة.' });
      if (st === 'in') {
        const q = queueState(a.doctorId, a.date);
        if (q.serving && q.serving.id !== a.id) q.serving.status = 'done';
        a.calledAt = new Date().toISOString();
      }
      a.status = st;
      save();
      return sendJson(res, 200, { ok: true, appointment: apptView(a) });
    }

    if (p === '/api/clinic/patients' && m === 'GET') {
      const qtext = clean(url.searchParams.get('q'), 60);
      let list = db.patients.map(pt => {
        const visits = db.visits.filter(v => v.patientId === pt.id);
        const last = visits.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))[0];
        const nextApt = db.appointments.filter(a => a.patientId === pt.id && a.status === 'booked' && a.date >= todayStr())
          .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))[0];
        return {
          id: pt.id, name: pt.name, phone: pt.phone, gender: pt.gender, birthYear: pt.birthYear,
          visitsCount: visits.length, lastVisit: last ? last.date : null,
          nextAppointment: nextApt ? { date: nextApt.date, time: nextApt.time } : null
        };
      });
      if (qtext) list = list.filter(x => x.name.includes(qtext) || x.phone.includes(qtext));
      list.sort((a, b) => (b.lastVisit || '').localeCompare(a.lastVisit || ''));
      return sendJson(res, 200, { patients: list });
    }

    if (p.startsWith('/api/clinic/patient/') && m === 'GET') {
      const id = p.split('/').pop();
      const pt = patientById(id);
      if (!pt) return sendJson(res, 404, { error: 'المريض مش موجود.' });
      const visits = db.visits.filter(v => v.patientId === pt.id)
        .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).map(visitView);
      const appts = db.appointments.filter(a => a.patientId === pt.id)
        .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).map(apptView);
      return sendJson(res, 200, {
        patient: { id: pt.id, name: pt.name, phone: pt.phone, gender: pt.gender, birthYear: pt.birthYear, createdAt: pt.createdAt },
        visits, appointments: appts
      });
    }

    /* ---------- إدارة الأطباء ---------- */
    if (p === '/api/clinic/doctors' && m === 'GET') {
      const all = url.searchParams.get('all') === '1';
      const list = db.doctors
        .filter(d => all || !d.archived)
        .map(d => {
          const u = doctorUsage(d.id);
          return {
            id: d.id, name: d.name, title: d.title || '', specialty: d.specialty || '',
            room: d.room || '', days: (d.days || []).slice(), start: d.start, end: d.end,
            slotMinutes: docSlotMinutes(d), fee: d.fee == null ? null : d.fee,
            color: d.color || '#0f766e', archived: !!d.archived, archivedAt: d.archivedAt || null,
            appointments: u.appointments, upcoming: u.upcoming, visits: u.visits
          };
        })
        .sort((a, b) => (a.archived === b.archived ? 0 : (a.archived ? 1 : -1)));
      return sendJson(res, 200, { doctors: list, today: todayStr() });
    }

    if (p === '/api/clinic/doctors' && m === 'POST') {
      const r = sanitizeDoctor(body);
      if (r.error) return sendJson(res, 400, { error: r.error });
      const doc = Object.assign({ id: newId('doc'), createdAt: new Date().toISOString() }, r.doc);
      db.doctors.push(doc);
      save();
      return sendJson(res, 200, { ok: true, doctor: doc, message: 'تم إضافة ' + doc.name + ' — ظهر للمرضى في شاشة الحجز.' });
    }

    if (p.startsWith('/api/clinic/doctors/') && (m === 'PUT' || m === 'POST')) {
      const id = decodeURIComponent(p.slice('/api/clinic/doctors/'.length));
      const d = doctorById(id);
      if (!d) return sendJson(res, 404, { error: 'الدكتور مش موجود.' });
      if (body.restore === true) {
        delete d.archived; delete d.archivedAt;
        save();
        return sendJson(res, 200, { ok: true, doctor: d, message: 'تم رجوع ' + d.name + ' للشغل — ظهر تاني في الحجز.' });
      }
      const r = sanitizeDoctor(body);
      if (r.error) return sendJson(res, 400, { error: r.error });
      Object.assign(d, r.doc, { updatedAt: new Date().toISOString() });
      save();
      return sendJson(res, 200, { ok: true, doctor: d, message: 'تم حفظ بيانات ' + d.name + '.' });
    }

    if (p.startsWith('/api/clinic/doctors/') && m === 'DELETE') {
      const id = decodeURIComponent(p.slice('/api/clinic/doctors/'.length));
      const d = doctorById(id);
      if (!d) return sendJson(res, 404, { error: 'الدكتور مش موجود.' });
      if (!d.archived && activeDoctors().length <= 1) {
        return sendJson(res, 409, { error: 'لازم يفضل دكتور واحد على الأقل شغال في العيادة.' });
      }
      const u = doctorUsage(d.id);
      const today = todayStr();
      const upcoming = db.appointments.filter(a =>
        a.doctorId === d.id && a.date >= today && (a.status === 'booked' || a.status === 'in'));
      if (u.appointments === 0 && u.visits === 0) {
        db.doctors = db.doctors.filter(x => x.id !== d.id);
        save();
        return sendJson(res, 200, { ok: true, mode: 'deleted', cancelled: 0,
          message: 'اتحذف نهائي — مكنش عليه أي مواعيد أو زيارات.' });
      }
      d.archived = true;
      d.archivedAt = new Date().toISOString();
      upcoming.forEach(a => { a.status = 'cancelled'; a.cancelledAt = new Date().toISOString(); });
      save();
      return sendJson(res, 200, {
        ok: true, mode: 'archived', cancelled: upcoming.length,
        message: 'اتأرشف — ' + (upcoming.length
          ? ('واتلغى ' + upcoming.length + ' ميعاد جاي عليه.')
          : 'مكنش عليه مواعيد جاية.') + ' تاريخه وزياراته القديمة فضلت زي ما هي.'
      });
    }

    if (p === '/api/clinic/visit' && m === 'POST') {
      const appt = body.appointmentId ? apptById(body.appointmentId) : null;
      const patientId = appt ? appt.patientId : String(body.patientId || '');
      const pt = patientById(patientId);
      if (!pt) return sendJson(res, 404, { error: 'المريض مش موجود.' });
      const diagnosis = clean(body.diagnosis, 300);
      if (diagnosis.length < 2) return sendJson(res, 400, { error: 'اكتب التشخيص الأول.' });
      const rx = Array.isArray(body.prescription) ? body.prescription
        .map(r => ({ name: clean(r.name, 80), dose: clean(r.dose, 80), duration: clean(r.duration, 40) }))
        .filter(r => r.name) : [];
      const visit = {
        id: newId('vis'),
        appointmentId: appt ? appt.id : null,
        patientId: pt.id,
        doctorId: appt ? appt.doctorId : String(body.doctorId || (activeDoctors()[0] || db.doctors[0] || { id: '' }).id),
        date: appt ? appt.date : (clean(body.date, 10) || todayStr()),
        time: appt ? appt.time : nowHM(),
        complaint: clean(body.complaint, 300),
        diagnosis, notes: clean(body.notes, 500),
        prescription: rx,
        followUp: clean(body.followUp, 10),
        createdAt: new Date().toISOString()
      };
      db.visits.push(visit);
      if (appt) appt.status = 'done';
      save();
      return sendJson(res, 200, { ok: true, visit: visitView(visit) });
    }

    if (p === '/api/clinic/visit-attachment' && m === 'POST') {
      if (body.__tooBig) return sendJson(res, 413, { error: 'الملف أكبر من 4 ميجا. صوّر الروشتة بجودة أقل أو ارفعها PDF أصغر.' });
      const visit = db.visits.find(v => v.id === String(body.visitId || ''));
      if (!visit) return sendJson(res, 404, { error: 'الزيارة مش موجودة.' });
      const mime = String(body.mime || '').toLowerCase();
      if (!ATTACH_TYPES[mime]) return sendJson(res, 400, { error: 'الملف لازم يكون صورة (JPG أو PNG) أو PDF.' });
      let b64 = String(body.data || '');
      if (b64.indexOf('base64,') > -1) b64 = b64.slice(b64.indexOf('base64,') + 7);
      b64 = b64.replace(/\s+/g, '');
      if (!b64) return sendJson(res, 400, { error: 'مفيش ملف في الطلب.' });
      if (Math.floor(b64.length * 3 / 4) > MAX_ATTACH + 8) {
        return sendJson(res, 413, { error: 'الملف أكبر من 4 ميجا. صوّر الروشتة بجودة أقل أو ارفعها PDF أصغر.' });
      }
      let buf = null;
      try { buf = Buffer.from(b64, 'base64'); } catch (e) { buf = null; }
      if (!buf || !buf.length) return sendJson(res, 400, { error: 'الملف مش سليم.' });
      if (buf.length > MAX_ATTACH) {
        return sendJson(res, 413, { error: 'الملف أكبر من 4 ميجا. صوّر الروشتة بجودة أقل أو ارفعها PDF أصغر.' });
      }
      const real = sniffMime(buf);
      if (real !== mime) return sendJson(res, 400, { error: 'نوع الملف مش مطابق لمحتواه. ارفع صورة JPG/PNG أو PDF.' });
      try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) {}
      const id = newId('att');
      const stored = id + '.' + ATTACH_TYPES[mime];
      fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);
      const meta = {
        id, stored,
        name: clean(body.name, 120) || ('روشتة.' + ATTACH_TYPES[mime]),
        mime, size: buf.length, at: new Date().toISOString()
      };
      if (!Array.isArray(visit.attachments)) visit.attachments = [];
      visit.attachments.push(meta);
      save();
      return sendJson(res, 200, {
        ok: true, message: 'تم رفع الروشتة.',
        attachment: { id: meta.id, name: meta.name, mime: meta.mime, size: meta.size, at: meta.at }
      });
    }

    if (p === '/api/clinic/reminders' && m === 'GET') {
      const hours = Number(url.searchParams.get('hours') || db.settings.reminderHours) || 3;
      const rows = db.appointments
        .filter(a => a.status === 'booked')
        .map(a => ({ a, m: minutesUntil(a.date, a.time) }))
        .filter(x => x.m >= -10 && x.m <= 60 * hours)
        .sort((x, y) => x.m - y.m).map(x => reminderRow(x.a));
      return sendJson(res, 200, { hours, reminders: rows, template: db.settings.reminderTemplate, waConfigured: false });
    }

    if (p === '/api/clinic/reminder-sent' && m === 'POST') {
      const id = String(body.appointmentId || '');
      if (!db.reminders.some(r => r.appointmentId === id)) {
        db.reminders.push({ appointmentId: id, sentAt: new Date().toISOString(), channel: 'whatsapp-manual' });
        save();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/clinic/settings' && m === 'POST') {
      if (body.reminderHours) db.settings.reminderHours = Math.max(1, Math.min(48, Number(body.reminderHours)));
      if (typeof body.reminderTemplate === 'string') db.settings.reminderTemplate = clean(body.reminderTemplate, 400);
      if (body.pin && /^\d{4,6}$/.test(String(body.pin))) db.settings.pin = String(body.pin);
      save();
      return sendJson(res, 200, { ok: true, settings: { reminderHours: db.settings.reminderHours, reminderTemplate: db.settings.reminderTemplate } });
    }
  }

  return sendJson(res, 404, { error: 'not_found' });
}

/* ===================== التنسيق المشترك ===================== */
const BASE_CSS = `
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
:root{
  --brand:#0f766e;--brand-2:#14b8a6;--brand-soft:#e6f4f1;--ink:#0f172a;--muted:#64748b;
  --line:#e2e8e6;--bg:#f2f6f5;--card:#fff;--warn:#b45309;--danger:#b91c1c;--ok:#15803d;--radius:18px;
}
html,body{margin:0;padding:0}
body{
  font-family:"Segoe UI","Tahoma","Noto Sans Arabic",system-ui,-apple-system,sans-serif;
  background:var(--bg);color:var(--ink);direction:rtl;line-height:1.55;
  -webkit-font-smoothing:antialiased;
}
button,input,textarea,select{font-family:inherit;font-size:inherit;color:inherit}
button{cursor:pointer;border:0;background:none}
a{color:var(--brand);text-decoration:none}
h1,h2,h3,h4{margin:0;line-height:1.35}
.muted{color:var(--muted)}
.tiny{font-size:12px}
.small{font-size:13px}
.card{background:var(--card);border-radius:var(--radius);padding:16px;box-shadow:0 1px 2px rgba(15,23,42,.06),0 8px 24px -18px rgba(15,23,42,.35)}
.row{display:flex;align-items:center;gap:10px}
.between{justify-content:space-between}
.grow{flex:1;min-width:0}
.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}
.pill.ok{background:#e8f6ee;color:var(--ok)}
.pill.wait{background:#fff4e5;color:var(--warn)}
.pill.info{background:var(--brand-soft);color:var(--brand)}
.pill.gray{background:#eef2f1;color:var(--muted)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:13px 18px;border-radius:14px;background:var(--brand);color:#fff;font-weight:700;font-size:15px;transition:transform .06s ease,opacity .2s}
.btn:active{transform:scale(.985)}
.btn.block{width:100%}
.btn.ghost{background:#fff;color:var(--brand);border:1.5px solid var(--brand-soft)}
.btn.soft{background:var(--brand-soft);color:var(--brand)}
.btn.gray{background:#eef2f1;color:#334155}
.btn.sm{padding:9px 13px;border-radius:11px;font-size:13px}
.btn:disabled{opacity:.5}
.field{margin-bottom:12px}
.field label{display:block;font-size:13px;font-weight:600;color:#475569;margin-bottom:6px}
.field input,.field textarea,.field select{
  width:100%;padding:13px 14px;border-radius:14px;border:1.5px solid var(--line);background:#fff;font-size:15px;outline:none
}
.field input:focus,.field textarea:focus,.field select:focus{border-color:var(--brand-2);box-shadow:0 0 0 3px rgba(20,184,166,.12)}
.err{background:#fef2f2;color:var(--danger);padding:10px 12px;border-radius:12px;font-size:13px;margin-bottom:10px;display:none}
.spin{width:18px;height:18px;border:2.5px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;animation:sp .7s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
.dot{width:9px;height:9px;border-radius:50%;background:var(--ok);display:inline-block}
.dot.live{background:#ef4444;animation:pulse 1.4s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(239,68,68,.5)}70%{box-shadow:0 0 0 9px rgba(239,68,68,0)}100%{box-shadow:0 0 0 0 rgba(239,68,68,0)}}
.fade{animation:fade .22s ease both}
@keyframes fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
`;

/* ===================== تطبيق المريض ===================== */
const PATIENT_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0f766e">
<title>عيادة النيل — المريض</title>
<style>${BASE_CSS}
body{padding-bottom:78px;max-width:520px;margin:0 auto;background:var(--bg)}
#app{min-height:100vh}
.top{background:linear-gradient(160deg,#0f766e,#0d9488 55%,#14b8a6);color:#fff;padding:18px 16px 26px;border-radius:0 0 26px 26px}
.top .brand{display:flex;align-items:center;gap:10px}
.logo{width:42px;height:42px;border-radius:13px;background:rgba(255,255,255,.18);display:grid;place-items:center;font-size:22px}
.top h1{font-size:16px;font-weight:700}
.top .sub{font-size:12px;opacity:.85}
.hello{padding:0 16px;margin-top:-14px}
.hero{background:#fff;border-radius:20px;padding:16px;box-shadow:0 10px 30px -18px rgba(15,23,42,.45)}
.qbadge{background:var(--brand);color:#fff;border-radius:16px;padding:8px 12px;text-align:center;min-width:66px}
.qbadge b{display:block;font-size:22px;line-height:1}
.qbadge span{font-size:10px;opacity:.85}
.sec{padding:0 16px;margin-top:18px}
.sec h3{font-size:14px;color:#334155;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center}
.doc{display:flex;gap:12px;align-items:center;padding:13px;border-radius:16px;background:#fff;margin-bottom:10px;box-shadow:0 1px 2px rgba(15,23,42,.05)}
.avatar{width:46px;height:46px;border-radius:14px;display:grid;place-items:center;color:#fff;font-weight:700;font-size:15px;flex:0 0 auto}
.tabs{position:fixed;bottom:0;left:0;right:0;max-width:520px;margin:0 auto;background:#fff;border-top:1px solid var(--line);display:flex;padding:8px 6px calc(8px + env(safe-area-inset-bottom));z-index:20}
.tab{flex:1;display:grid;place-items:center;gap:3px;color:#94a3b8;font-size:11px;font-weight:600;padding:4px 0;border-radius:12px}
.tab.on{color:var(--brand)}
.tab svg{width:22px;height:22px;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.days{display:flex;gap:8px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}
.days::-webkit-scrollbar{display:none}
.day{flex:0 0 auto;min-width:64px;text-align:center;padding:10px 8px;border-radius:14px;background:#fff;border:1.5px solid var(--line)}
.day.on{background:var(--brand);color:#fff;border-color:var(--brand)}
.day.off{opacity:.4}
.day b{display:block;font-size:15px}
.day span{font-size:11px}
.slots{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.slot{padding:12px 6px;border-radius:12px;background:#fff;border:1.5px solid var(--line);font-weight:700;font-size:14px;text-align:center}
.slot.on{background:var(--brand);color:#fff;border-color:var(--brand)}
.visit{background:#fff;border-radius:16px;padding:14px;margin-bottom:10px;box-shadow:0 1px 2px rgba(15,23,42,.05)}
.rx{background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;padding:10px;margin-top:8px}
.rx div{padding:4px 0;font-size:13px}
.rxdot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--brand-2);vertical-align:middle;margin-left:2px}
.center{display:grid;place-items:center;min-height:60vh;text-align:center;padding:24px}
.sheet{position:fixed;inset:0;background:rgba(15,23,42,.45);display:none;align-items:flex-end;z-index:40}
.sheet.on{display:flex}
.sheet .body{background:#fff;width:100%;max-width:520px;margin:0 auto;border-radius:22px 22px 0 0;padding:18px 16px calc(18px + env(safe-area-inset-bottom));max-height:88vh;overflow:auto}
.toast{position:fixed;bottom:92px;right:50%;transform:translateX(50%);background:#0f172a;color:#fff;padding:11px 16px;border-radius:12px;font-size:13px;z-index:60;opacity:0;transition:opacity .2s;pointer-events:none;max-width:90%}
.toast.on{opacity:1}
</style>
</head>
<body>
<div id="app"></div>
<div class="toast" id="toast"></div>
<script>
const S = {
  token: localStorage.getItem('pt_token') || '',
  patient: JSON.parse(localStorage.getItem('pt_patient') || 'null'),
  tab: 'home',
  doctors: [], day: null, doctorId: null, slot: null, reason: '',
  home: null, calendar: [], slots: [], busy: false, poll: null
};
const $ = (s, r) => (r || document).querySelector(s);
window.__state = S;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const DAYS = ['الأحد','الاتنين','التلات','الأربع','الخميس','الجمعة','السبت'];
function toast(m){ const t=$('#toast'); t.textContent=m; t.classList.add('on'); clearTimeout(t._h); t._h=setTimeout(()=>t.classList.remove('on'),2600); }
function fmtDate(d){ const p=d.split('-'); return p[2]+'/'+p[1]; }
function dayName(d){ const dt=new Date(d+'T12:00:00Z'); return DAYS[dt.getUTCDay()]; }
function relDay(d){
  const t=new Date(); const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo'}).format(t);
  const dt=new Date(today+'T12:00:00Z'); dt.setUTCDate(dt.getUTCDate()+1); const tmr=dt.toISOString().slice(0,10);
  if(d===today) return 'النهاردة'; if(d===tmr) return 'بكرة'; return dayName(d)+' '+fmtDate(d);
}
function arTime(t){ const [h,m]=t.split(':').map(Number); const ap=h<12?'ص':'م'; const hh=h%12||12; return hh+':'+String(m).padStart(2,'0')+' '+ap; }
function fmtSize(n){ n=Number(n)||0; if(n<1024) return n+' بايت'; if(n<1024*1024) return Math.round(n/1024)+' ك.ب'; return (n/1024/1024).toFixed(1)+' م.ب'; }
function rxAtt(id){
  for(const v of (S.visits||[])) for(const a of (v.attachments||[])) if(a.id===id) return a;
  return null;
}
async function openRxFile(id){
  const a=rxAtt(id);
  try{
    const r=await fetch('/api/file/'+encodeURIComponent(id),{headers:{'x-token':S.token}});
    if(!r.ok){ let j={}; try{ j=await r.json(); }catch(e){} throw new Error(j.error||'مش قادر أفتح الملف'); }
    const b=await r.blob();
    const u=URL.createObjectURL(b);
    const el=document.createElement('a');
    el.href=u; el.target='_blank';
    document.body.appendChild(el); el.click(); el.remove();
    setTimeout(()=>URL.revokeObjectURL(u),60000);
  }catch(e){ toast(e.message||'حصلت مشكلة'); }
}
const ICON={home:'<svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.8V21h14V9.8"/><path d="M9.5 21v-6h5v6"/></svg>',
  cal:'<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>',
  file:'<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/></svg>'};

async function api(path, opts){
  const o = opts||{}; o.headers = Object.assign({'Content-Type':'application/json'}, o.headers||{});
  if(S.token) o.headers['x-token']=S.token;
  const r = await fetch(path,o);
  let j={}; try{ j=await r.json(); }catch(e){}
  if(!r.ok) throw Object.assign(new Error(j.error||j.message||'حصلت مشكلة'),{code:r.status,data:j});
  return j;
}

/* ---------- شاشة الدخول ---------- */
function viewAuth(mode){
  return '<div class="center"><div style="width:100%;max-width:360px">'+
  '<div class="logo" style="margin:0 auto 14px;background:var(--brand);width:64px;height:64px;border-radius:20px;display:grid;place-items:center"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg></div>'+
  '<h2 style="font-size:21px">عيادة النيل التخصصية</h2>'+
  '<p class="muted small" style="margin:6px 0 22px">احجز ميعادك، اعرف دورك، وشوف زياراتك وروشتاتك.</p>'+
  (mode==='register'?
    '<div class="card"><div class="err" id="err"></div>'+
      '<div class="field"><label>الاسم بالكامل</label><input id="name" placeholder="مثال: محمود طه"></div>'+
      '<div class="field"><label>رقم الموبايل</label><input id="phone" inputmode="numeric" placeholder="01xxxxxxxxx"></div>'+
      '<div class="field"><label>سنة الميلاد (اختياري)</label><input id="birth" inputmode="numeric" placeholder="1995"></div>'+
      '<button class="btn block" onclick="doRegister()">إنشاء الحساب</button>'+
      '<button class="btn block gray" style="margin-top:8px" onclick="render()">عندي حساب بالفعل</button>'+
    '</div>'
    :
    '<div class="card"><div class="err" id="err"></div>'+
      '<div class="field"><label>رقم الموبايل</label><input id="phone" inputmode="numeric" placeholder="01xxxxxxxxx" autofocus></div>'+
      '<button class="btn block" onclick="doLogin()">دخول</button>'+
      '<button class="btn block soft" style="margin-top:8px" onclick="render(\\'register\\')">أول مرة؟ سجّل بياناتك</button>'+
      '<p class="tiny muted" style="margin:12px 0 0">في البروتوتايب الدخول برقم الموبايل من غير باسورد. في النسخة الحقيقية هيبقى فيه كود تحقق OTP.</p>'+
    '</div>')+
  '</div></div>';
}
async function doLogin(){
  const phone = ($('#phone').value||'').trim();
  const err = $('#err'); err.style.display='none';
  try{
    const r = await api('/api/patient/login',{method:'POST',body:JSON.stringify({phone})});
    S.token=r.token; S.patient=r.patient; localStorage.setItem('pt_token',r.token); localStorage.setItem('pt_patient',JSON.stringify(r.patient));
    S.tab='home'; await loadHome(); await loadDoctors(); render();
  }catch(e){
    if(e.data && e.data.error==='not_registered'){ S.tmpPhone=phone; render('register'); return; }
    err.textContent=e.message; err.style.display='block';
  }
}
async function doRegister(){
  const name=($('#name').value||'').trim(), phone=($('#phone').value||S.tmpPhone||'').trim(), birth=($('#birth').value||'').trim();
  const err=$('#err'); err.style.display='none';
  try{
    const r=await api('/api/patient/register',{method:'POST',body:JSON.stringify({name,phone,birthYear:birth})});
    S.token=r.token; S.patient=r.patient; localStorage.setItem('pt_token',r.token); localStorage.setItem('pt_patient',JSON.stringify(r.patient));
    S.tab='home'; await loadHome(); await loadDoctors(); render(); toast('أهلاً بيك '+r.patient.name);
  }catch(e){ err.textContent=e.message; err.style.display='block'; }
}

/* ---------- الرئيسية ---------- */
async function loadHome(){ S.home = await api('/api/patient/home'); }

function viewHome(){
  const h=S.home;
  if(!h) return '<div class="center"><div class="spin" style="border-color:#cbd5e1;border-top-color:var(--brand)"></div></div>';
  const n=h.next;
  let hero;
  if(n){
    const q=h.queue||{};
    const pos=q.position||null;
    const serving=q.serving;
    hero = '<div class="hero fade">'+
      '<div class="row between" style="margin-bottom:12px"><span class="pill info">ميعادك الجاي</span>'+
      (n.status==='in'?'<span class="pill ok"><span class="dot live"></span> جالك الدور</span>':'<span class="pill gray">'+relDay(n.date)+'</span>')+'</div>'+
      '<div class="row between">'+
        '<div class="grow"><h2 style="font-size:17px">'+esc(n.doctorName)+'</h2>'+
        '<div class="muted small" style="margin-top:2px">'+esc(n.reason||'كشف')+'</div>'+
        '<div style="margin-top:10px;font-weight:700">'+arTime(n.time)+' <span class="muted small">· '+esc(n.room||'')+'</span></div></div>'+
        '<div class="qbadge"><b>'+n.queueNo+'</b><span>رقم دورك</span></div>'+
      '</div>'+
      '<div style="margin-top:14px;padding-top:12px;border-top:1px dashed var(--line)" class="row between">'+
        '<div class="small">'+(serving? ('بننده دلوقتي على <b>رقم '+serving.queueNo+'</b>') : (q.isNow?'الدكتور لسه بيبدأ':'العيادة بتبدأ '+relDay(n.date)))+'</div>'+
        '<div class="small muted">'+(pos? ('قبلك '+Math.max(0,pos-1)+' حالة') : '')+'</div>'+
      '</div>'+
      '<div class="row" style="margin-top:12px;gap:8px">'+
        '<button class="btn sm soft grow" onclick="go(\\'visits\\')">زياراتي وروشتاتي</button>'+
        '<button class="btn sm ghost" onclick="cancelAppt(\\''+n.id+'\\')">إلغاء</button>'+
      '</div>'+
    '</div>';
  } else {
    hero = '<div class="hero fade"><div class="row between"><div><h2 style="font-size:17px">مفيش ميعاد جاي</h2>'+
      '<p class="muted small" style="margin:4px 0 0">احجز مع دكتور من أطباء العيادة في ثواني.</p></div>'+
      '<div class="qbadge" style="background:var(--brand-soft);color:var(--brand)"><b>+</b><span>حجز</span></div></div>'+
      '<button class="btn block" style="margin-top:14px" onclick="go(\\'book\\')">احجز ميعاد</button></div>';
  }
  const docs = (S.doctors||[]).map(d=>'<div class="doc" onclick="startBook(\\''+d.id+'\\')">'+
      '<div class="avatar" style="background:'+d.color+'">'+esc(d.name.replace('د. ','').slice(0,2))+'</div>'+
      '<div class="grow"><div style="font-weight:700">'+esc(d.name)+'</div>'+
      '<div class="tiny muted">'+esc(d.title)+'</div>'+
      '<div class="tiny" style="color:var(--brand);margin-top:3px">'+arTime(d.start)+' — '+arTime(d.end)+' · '+esc(d.room)+(d.fee!=null?' · '+d.fee+' جنيه':'')+'</div></div>'+
      '<div style="text-align:center"><div style="font-weight:800;font-size:17px;color:var(--brand)">'+d.waiting+'</div><div class="tiny muted">مستني</div></div>'+
    '</div>').join('');
  const specs=Array.from(new Set((S.doctors||[]).map(d=>d.specialty).filter(Boolean))).slice(0,4).join(' · ');
  return '<div class="top"><div class="brand"><div class="logo"><svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg></div><div class="grow"><h1>عيادة النيل التخصصية</h1>'+
    '<div class="sub">'+esc(specs||'عيادة متعددة التخصصات')+'</div></div>'+
    '<div style="text-align:left"><div class="sub">أهلاً</div><div style="font-weight:700;font-size:14px">'+esc((h.patient.name||'').split(' ')[0])+'</div></div></div></div>'+
    '<div class="hello">'+hero+'</div>'+
    '<div class="sec"><h3>أطباء العيادة <span class="tiny muted">اضغط للحجز</span></h3>'+docs+'</div>'+
    '<div class="sec" style="margin-bottom:20px"><h3>إحصائياتك</h3><div class="card row between">'+
      '<div style="text-align:center;flex:1"><div style="font-size:20px;font-weight:800;color:var(--brand)">'+h.visitsCount+'</div><div class="tiny muted">زيارة</div></div>'+
      '<div style="width:1px;height:34px;background:var(--line)"></div>'+
      '<div style="text-align:center;flex:1"><div style="font-size:20px;font-weight:800;color:var(--brand)">'+h.upcomingCount+'</div><div class="tiny muted">ميعاد جاي</div></div>'+
    '</div></div>';
}

/* ---------- الحجز ---------- */
async function loadDoctors(){ const r=await api('/api/patient/doctors'); S.doctors=r.doctors; }
async function startBook(doctorId){ S.doctorId=doctorId; S.slot=null; S.reason=''; S.tab='book'; await pickDay(null); render(); }
async function pickDay(date){
  const doc=S.doctors.find(d=>d.id===S.doctorId);
  const cal=await api('/api/patient/calendar?doctorId='+encodeURIComponent(S.doctorId));
  S.calendar=cal.days;
  if(!date){
    const first=S.calendar.find(d=>d.working && d.free>0) || S.calendar[0];
    date=first?first.date:S.calendar[0].date;
  }
  S.day=date; S.slot=null;
  const r=await api('/api/patient/slots?doctorId='+encodeURIComponent(S.doctorId)+'&date='+date);
  S.slots=r.slots;
}
async function chooseDay(date){ await pickDay(date); render(); }
function chooseSlot(t){ S.slot=t; render(); }
function viewBook(){
  if(!S.doctorId) return viewDoctorsPick();
  const doc=S.doctors.find(d=>d.id===S.doctorId);
  const days=(S.calendar||[]).map(d=>'<div class="day '+(d.date===S.day?'on':'')+(d.working?'':' off')+'" onclick="'+(d.working?'chooseDay(\\''+d.date+'\\')':'')+'">'+
      '<span>'+relDay(d.date).replace(' '+fmtDate(d.date),'')+'</span><b>'+fmtDate(d.date)+'</b>'+
      '<span style="font-size:10px">'+(d.working? (d.free+' متاح') : 'مغلق')+'</span></div>').join('');
  const slots = S.slots.length
    ? '<div class="slots">'+S.slots.map(t=>'<div class="slot '+(S.slot===t?'on':'')+'" onclick="chooseSlot(\\''+t+'\\')">'+arTime(t)+'</div>').join('')+'</div>'
    : '<div class="card" style="text-align:center;color:var(--muted)">مفيش مواعيد فاضية في اليوم ده. جرّب يوم تاني.</div>';
  return '<div class="top" style="padding-bottom:18px"><div class="row between"><div><h1 style="font-size:17px">حجز ميعاد</h1>'+
    '<div class="sub">'+esc(doc.name)+'</div></div>'+
    '<button class="btn sm" style="background:rgba(255,255,255,.18)" onclick="S.doctorId=null;render()">تغيير الدكتور</button></div></div>'+
    '<div class="sec"><h3>اختار اليوم</h3><div class="days">'+days+'</div></div>'+
    '<div class="sec"><h3>اختار الميعاد</h3>'+slots+'</div>'+
    '<div class="sec"><div class="field"><label>سبب الزيارة (اختياري)</label><input id="reason" placeholder="مثال: كشف جديد — صداع" value="'+esc(S.reason)+'" oninput="S.reason=this.value"></div></div>'+
    '<div class="sec" style="margin-bottom:20px"><button class="btn block" '+(S.slot?'':'disabled')+' onclick="confirmBook()">'+
      (S.slot? 'تأكيد الحجز '+arTime(S.slot) : 'اختار ميعاد الأول')+'</button>'+
      '<p class="tiny muted" style="text-align:center;margin-top:10px">هيوصلك رقم دورك في الطابور بعد الحجز.</p></div>';
}
function viewDoctorsPick(){
  const cards=(S.doctors||[]).map(d=>'<div class="doc" onclick="startBook(\\''+d.id+'\\')">'+
    '<div class="avatar" style="background:'+d.color+'">'+esc(d.name.replace('د. ','').slice(0,2))+'</div>'+
    '<div class="grow"><div style="font-weight:700">'+esc(d.name)+'</div><div class="tiny muted">'+esc(d.title)+'</div>'+
    '<div class="tiny" style="color:var(--brand);margin-top:3px">'+arTime(d.start)+' — '+arTime(d.end)+' · '+esc(d.room)+(d.fee!=null?' · '+d.fee+' جنيه':'')+'</div></div>'+
    '<div style="color:#cbd5e1;font-size:20px">›</div></div>').join('');
  return '<div class="top" style="padding-bottom:18px"><h1 style="font-size:17px">اختار الدكتور</h1><div class="sub">كل دكتور ليه أيام ومواعيد</div></div>'+
    '<div class="sec">'+cards+'</div>';
}
async function confirmBook(){
  if(!S.slot||S.busy) return;
  S.busy=true; render();
  try{
    const r=await api('/api/patient/book',{method:'POST',body:JSON.stringify({doctorId:S.doctorId,date:S.day,time:S.slot,reason:S.reason})});
    await loadHome(); await loadDoctors();
    S.tab='home'; S.doctorId=null; S.slot=null; S.busy=false;
    render(); showSuccess(r.appointment);
  }catch(e){ S.busy=false; render(); toast(e.message); }
}
function showSuccess(a){
  const el=document.createElement('div');
  el.className='sheet on';
  el.innerHTML='<div class="body fade"><div style="text-align:center">'+
    '<div style="width:64px;height:64px;border-radius:50%;background:#e8f6ee;color:var(--ok);display:grid;place-items:center;font-size:30px;margin:6px auto 12px">✓</div>'+
    '<h2 style="font-size:19px">تم حجز الميعاد</h2>'+
    '<p class="muted small" style="margin:6px 0 16px">'+esc(a.doctorName)+' — '+relDay(a.date)+' الساعة '+arTime(a.time)+'</p>'+
    '<div class="qbadge" style="margin:0 auto 6px;background:var(--brand-soft);color:var(--brand);min-width:110px"><b style="font-size:30px">'+a.queueNo+'</b><span>رقم دورك</span></div>'+
    '<p class="tiny muted">هتلاقي كل تفاصيل ميعادك في الصفحة الرئيسية.</p>'+
    '<button class="btn block" style="margin-top:16px" onclick="this.closest(\\'.sheet\\').remove()">تمام</button>'+
  '</div></div>';
  document.body.appendChild(el);
}
async function cancelAppt(id){
  if(!confirm('متأكد إنك عايز تلغي الميعاد؟')) return;
  try{ await api('/api/patient/cancel',{method:'POST',body:JSON.stringify({appointmentId:id})}); await loadHome(); render(); toast('تم إلغاء الميعاد'); }
  catch(e){ toast(e.message); }
}

/* ---------- زياراتي ---------- */
async function loadVisits(){ const r=await api('/api/patient/visits'); S.visits=r.visits; }
function viewVisits(){
  const list=S.visits||[];
  if(!list.length) return '<div class="top" style="padding-bottom:18px"><h1 style="font-size:17px">زياراتي</h1></div>'+
    '<div class="center"><div><div class="small muted">مفيش حاجة هنا</div><p class="muted">مفيش زيارات مسجلة لسه.</p></div></div>';
  const cards=list.map(v=>'<div class="visit fade">'+
    '<div class="row between"><div><div style="font-weight:700">'+esc(v.doctorName)+'</div>'+
    '<div class="tiny muted">'+relDay(v.date)+' · '+arTime(v.time)+'</div></div>'+
    '<span class="pill info">تشخيص</span></div>'+
    '<div style="margin-top:10px;font-size:14px"><b>التشخيص:</b> '+esc(v.diagnosis)+'</div>'+
    (v.complaint?'<div class="small muted" style="margin-top:4px">الشكوى: '+esc(v.complaint)+'</div>':'')+
    (v.notes?'<div class="small" style="margin-top:6px;color:#475569">'+esc(v.notes)+'</div>':'')+
    (v.prescription&&v.prescription.length?'<div class="rx"><div class="tiny" style="font-weight:700;color:var(--brand);margin-bottom:4px">الروشتة</div>'+
      v.prescription.map(r=>'<div><span class="rxdot"></span> <b>'+esc(r.name)+'</b> — '+esc(r.dose)+(r.duration?' · '+esc(r.duration):'')+'</div>').join('')+'</div>':'')+
    (v.attachments&&v.attachments.length?'<div style="margin-top:8px">'+v.attachments.map(a=>'<button class="btn sm soft" style="margin-top:6px" onclick="openRxFile(\\''+a.id+'\\')">📄 '+esc(a.name)+' · '+fmtSize(a.size)+'</button>').join('')+'</div>':'')+
    (v.followUp?'<div class="tiny" style="margin-top:8px;color:var(--warn)">متابعة بعد: '+relDay(v.followUp)+'</div>':'')+
  '</div>').join('');
  return '<div class="top" style="padding-bottom:18px"><h1 style="font-size:17px">زياراتي وروشتاتي</h1><div class="sub">'+list.length+' زيارة مسجلة</div></div>'+
    '<div class="sec" style="margin-bottom:20px">'+cards+'</div>';
}

/* ---------- الراوتر ---------- */
function go(tab){
  S.tab=tab; render();
  if(tab==='visits') loadVisits().then(render);
  if(tab==='book' && !S.doctorId) loadDoctors().then(render);
}
function nav(){
  const t=S.tab;
  return '<div class="tabs">'+
    '<div class="tab '+(t==='home'?'on':'')+'" onclick="go(\\'home\\')">'+ICON.home+'<span>الرئيسية</span></div>'+
    '<div class="tab '+(t==='book'?'on':'')+'" onclick="go(\\'book\\')">'+ICON.cal+'<span>حجز</span></div>'+
    '<div class="tab '+(t==='visits'?'on':'')+'" onclick="go(\\'visits\\')">'+ICON.file+'<span>زياراتي</span></div>'+
  '</div>';
}
function render(authMode){
  const app=$('#app');
  if(!S.token){ app.innerHTML=viewAuth(authMode); return; }
  let body='';
  if(S.tab==='home') body=viewHome();
  else if(S.tab==='book') body=viewBook();
  else if(S.tab==='visits') body=viewVisits();
  app.innerHTML=body+nav();
  window.scrollTo(0,0);
}

/* ---------- تحديث لحظي ---------- */
function startPolling(){
  if(S.poll) clearInterval(S.poll);
  S.poll=setInterval(async()=>{
    if(!S.token) return;
    try{
      const before = S.home && S.home.queue ? JSON.stringify(S.home.queue) : '';
      await loadHome();
      const after = S.home && S.home.queue ? JSON.stringify(S.home.queue) : '';
      if(S.tab==='home' && before!==after) render();
      else if(S.tab==='home' && S.home && S.home.next && S.home.next.status==='in' && before===after) {}
    }catch(e){}
  },5000);
}

(async function boot(){
  if(S.token){
    try{ await loadHome(); await loadDoctors(); S.tab='home'; }
    catch(e){ S.token=''; localStorage.removeItem('pt_token'); }
  }
  render();
  startPolling();
})();
</script>
</body>
</html>`;

/* ===================== نظام العيادة ===================== */
const CLINIC_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>عيادة النيل — شاشة العيادة</title>
<style>${BASE_CSS}
body{background:#eef3f2}
.wrap{display:flex;min-height:100vh}
aside{width:224px;background:#0b3b38;color:#cfe8e4;padding:18px 14px;display:flex;flex-direction:column;gap:6px;flex:0 0 auto}
aside .brand{display:flex;gap:10px;align-items:center;margin-bottom:18px}
aside .brand .logo{background:rgba(255,255,255,.12);width:40px;height:40px;border-radius:12px;display:grid;place-items:center;font-size:20px}
aside .brand b{color:#fff;font-size:14px;display:block}
aside .brand span{font-size:11px;opacity:.7}
aside button{display:flex;align-items:center;gap:10px;width:100%;text-align:right;padding:11px 12px;border-radius:12px;color:#cfe8e4;font-size:14px;font-weight:600}
aside button.on{background:rgba(255,255,255,.14);color:#fff}
aside button:hover{background:rgba(255,255,255,.08)}
aside .spacer{flex:1}
main{flex:1;min-width:0;padding:20px 22px 40px}
.grid>*{min-width:0}
.qitem{overflow:hidden}
.qitem .grow{min-width:0}
.qitem .grow .tiny{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.head{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:16px;flex-wrap:wrap}
.head h1{font-size:20px}
.head .sub{font-size:13px;color:var(--muted)}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{padding:8px 14px;border-radius:999px;background:#fff;border:1.5px solid var(--line);font-size:13px;font-weight:600;color:#475569}
.chip.on{background:var(--brand);color:#fff;border-color:var(--brand)}
.grid{display:grid;gap:14px}
.g4{grid-template-columns:repeat(4,1fr)}
.g2{grid-template-columns:1.15fr .85fr}
@media(max-width:1050px){.g4{grid-template-columns:repeat(2,1fr)}.g2{grid-template-columns:1fr}}
@media(max-width:760px){aside{display:none}main{padding:14px}}
.stat{background:#fff;border-radius:16px;padding:14px 16px}
.stat .n{font-size:26px;font-weight:800;color:var(--brand);line-height:1.1}
.stat .l{font-size:12px;color:var(--muted);margin-top:2px}
.now{background:linear-gradient(150deg,#0f766e,#0d9488);color:#fff;border-radius:18px;padding:18px}
.now .big{font-size:30px;font-weight:800;line-height:1.1}
.now .lbl{font-size:12px;opacity:.85}
.qitem{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:14px;background:#fff;margin-bottom:8px;border:1px solid #eef2f1}
.qno{width:38px;height:38px;border-radius:11px;background:var(--brand-soft);color:var(--brand);display:grid;place-items:center;font-weight:800;flex:0 0 auto}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:14px;overflow:hidden}
th,td{padding:11px 12px;text-align:right;font-size:13.5px;border-bottom:1px solid #f1f5f4}
th{background:#f8faf9;color:#64748b;font-weight:600;font-size:12px}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:#fbfdfc;cursor:pointer}
.drawer{position:fixed;inset:0;background:rgba(15,23,42,.42);display:none;z-index:50}
.drawer.on{display:block}
.drawer .panel{position:absolute;top:0;right:0;bottom:0;width:min(520px,100%);background:#f7faf9;overflow:auto;padding:18px;animation:slide .22s ease both}
@keyframes slide{from{transform:translateX(30px);opacity:.4}to{transform:none;opacity:1}}
.timeline{border-right:2px solid #d7e7e4;padding-right:14px;margin-right:4px}
.tl{position:relative;margin-bottom:14px}
.tl:before{content:'';position:absolute;right:-20px;top:6px;width:9px;height:9px;border-radius:50%;background:var(--brand-2);border:2px solid #fff}
.login{min-height:100vh;display:grid;place-items:center;background:radial-gradient(1200px 500px at 70% -10%,#0d9488,#0f766e 45%,#0b3b38)}
.login .box{background:#fff;border-radius:22px;padding:26px;width:min(360px,92vw);text-align:center}
.pin{display:flex;gap:8px;justify-content:center;direction:ltr;margin:16px 0}
.pin input{width:44px;height:52px;text-align:center;font-size:22px;font-weight:700;border-radius:12px;border:1.5px solid var(--line)}
.pin input:focus{outline:none;border-color:var(--brand-2);box-shadow:0 0 0 3px rgba(20,184,166,.15)}
.rxrow{display:grid;grid-template-columns:1.4fr 1.2fr .8fr 34px;gap:6px;margin-bottom:6px}
.rxrow input{padding:9px 10px;border-radius:10px;border:1.5px solid var(--line);font-size:13px;width:100%}
.toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#0f172a;color:#fff;padding:11px 18px;border-radius:12px;font-size:13px;z-index:80;opacity:0;transition:.2s;pointer-events:none}
.toast.on{opacity:1}
@media print{aside,.no-print{display:none!important}}
</style>
</head>
<body>
<div id="app"></div>
<div class="toast" id="toast"></div>
<script>
const C = { token: localStorage.getItem('cl_token')||'', tab:'queue', doctorId:null, date:null, overview:null, appts:[], patients:[], reminders:[], openPatient:null, poll:null, hours:6,
  doctorsList:[], docForm:null, showArchived:false, attachVisit:null };
const $ = (s,r)=>(r||document).querySelector(s);
window.__cstate = C;
const $$ = (s,r)=>Array.from((r||document).querySelectorAll(s));
const esc = s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const DAYS=['الأحد','الاتنين','التلات','الأربع','الخميس','الجمعة','السبت'];
function toast(m){ const t=$('#toast'); t.textContent=m; t.classList.add('on'); clearTimeout(t._h); t._h=setTimeout(()=>t.classList.remove('on'),2500); }
function fmtDate(d){ const p=d.split('-'); return p[2]+'/'+p[1]; }
function dayName(d){ return DAYS[new Date(d+'T12:00:00Z').getUTCDay()]; }
function arTime(t){ const [h,m]=t.split(':').map(Number); const ap=h<12?'ص':'م'; return (h%12||12)+':'+String(m).padStart(2,'0')+' '+ap; }

/* ---------- مرفقات الروشتة ---------- */
const ATTACH_MAX = 4*1024*1024;
const ATTACH_OK = ['image/jpeg','image/png','image/webp','application/pdf'];
function fmtSize(n){ n=Number(n)||0; if(n<1024) return n+' بايت'; if(n<1024*1024) return Math.round(n/1024)+' ك.ب'; return (n/1024/1024).toFixed(1)+' م.ب'; }
function checkAttach(f){
  if(ATTACH_OK.indexOf(f.type)<0){ toast('الملف لازم يكون صورة JPG أو PNG أو PDF.'); return false; }
  if(f.size>ATTACH_MAX){ toast('الملف أكبر من 4 ميجا — صوّر الروشتة بجودة أقل أو ارفعها PDF أصغر.'); return false; }
  return true;
}
function fileToBase64(f){
  return new Promise((res,rej)=>{
    const r=new FileReader();
    r.onload=()=>{ const s=String(r.result||''); res(s.indexOf('base64,')>-1?s.slice(s.indexOf('base64,')+7):s); };
    r.onerror=()=>rej(new Error('مش قادر أقرا الملف'));
    r.readAsDataURL(f);
  });
}
async function openFileBlob(url, name, download){
  try{
    const r=await fetch(url,{headers:{'x-token':C.token}});
    if(!r.ok){ let j={}; try{ j=await r.json(); }catch(e){} throw new Error(j.error||'مش قادر أفتح الملف'); }
    const b=await r.blob();
    const u=URL.createObjectURL(b);
    const a=document.createElement('a');
    a.href=u;
    if(download) a.download=name||'prescription'; else a.target='_blank';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(u),60000);
  }catch(e){ toast(e.message||'حصلت مشكلة'); }
}
function attInfo(id){
  const d=C.openPatient; if(!d) return null;
  for(const v of (d.visits||[])) for(const a of (v.attachments||[])) if(a.id===id) return a;
  return null;
}
function openAttach(id){ const a=attInfo(id); openFileBlob('/api/file/'+encodeURIComponent(id), a?a.name:'روشتة', false); }
async function pickRxFile(inp){
  const f=inp.files&&inp.files[0]; if(!f) return;
  inp.value='';
  if(!checkAttach(f)) return;
  try{
    const data=await fileToBase64(f);
    C.visitDraft.file={ name:f.name, mime:f.type, size:f.size, data:data };
    render();
  }catch(e){ toast(e.message); }
}
function attachToVisit(visitId){
  C.attachVisit=visitId;
  const el=document.getElementById('attfile');
  if(el) el.click();
}
async function pickAttachFile(inp){
  const f=inp.files&&inp.files[0]; if(!f) return;
  inp.value='';
  if(!checkAttach(f)) return;
  const visitId=C.attachVisit; if(!visitId) return;
  try{
    toast('بيرفع الملف...');
    const data=await fileToBase64(f);
    await api('/api/clinic/visit-attachment',{method:'POST',body:JSON.stringify({visitId:visitId,name:f.name,mime:f.type,data:data})});
    toast('تم رفع الروشتة');
    C.attachVisit=null;
    if(C.openPatient) C.openPatient=await api('/api/clinic/patient/'+C.openPatient.patient.id);
    render();
  }catch(e){ toast(e.message); }
}
function todayCairo(){ return new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo'}).format(new Date()); }
function ago(mins){ if(mins<0) return 'فات'; if(mins<60) return 'بعد '+mins+' دقيقة'; const h=Math.floor(mins/60); return 'بعد '+h+' ساعة'+(mins%60?' و'+(mins%60)+' د':'') ; }

async function api(path,opts){
  const o=opts||{}; o.headers=Object.assign({'Content-Type':'application/json'},o.headers||{});
  if(C.token) o.headers['x-token']=C.token;
  const r=await fetch(path,o); let j={}; try{j=await r.json();}catch(e){}
  if(!r.ok) throw Object.assign(new Error(j.error||'حصلت مشكلة'),{code:r.status,data:j});
  return j;
}

/* ---------- الدخول ---------- */
function viewLogin(){
  return '<div class="login"><div class="box">'+
    '<div style="width:60px;height:60px;border-radius:18px;background:var(--brand-soft);display:grid;place-items:center;margin:0 auto 12px"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#0f766e" stroke-width="2.4" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg></div>'+
    '<h2 style="font-size:19px">شاشة العيادة</h2>'+
    '<p class="muted small" style="margin:6px 0 4px">ادخل كود الدخول الخاص بالعيادة</p>'+
    '<div class="pin" id="pinbox">'+[0,1,2,3].map(i=>'<input inputmode="numeric" maxlength="1" data-i="'+i+'">').join('')+'</div>'+
    '<div class="err" id="err"></div>'+
    '<button class="btn block" onclick="doLogin()">دخول</button>'+
    '<p class="tiny muted" style="margin-top:12px">الكود الافتراضي في البروتوتايب: 2468 (يتغير من الإعدادات)</p>'+
  '</div></div>';
}
async function doLogin(){
  const pin=$$('#pinbox input').map(i=>i.value).join('');
  const err=$('#err'); err.style.display='none';
  try{
    const r=await api('/api/clinic/login',{method:'POST',body:JSON.stringify({pin})});
    C.token=r.token; localStorage.setItem('cl_token',r.token);
    C.date=todayCairo(); await loadOverview(); render(); startPoll();
  }catch(e){ err.textContent=e.message; err.style.display='block'; }
}
function bindPin(){
  const ins=$$('#pinbox input');
  ins.forEach((el,i)=>{
    el.oninput=()=>{ if(el.value && i<3) ins[i+1].focus(); if(ins.every(x=>x.value)) doLogin(); };
    el.onkeydown=e=>{ if(e.key==='Backspace' && !el.value && i>0) ins[i-1].focus(); };
  });
  if(ins[0]) ins[0].focus();
}

/* ---------- تحميل البيانات ---------- */
async function loadOverview(){
  const q='/api/clinic/overview?date='+C.date+(C.doctorId?'&doctorId='+C.doctorId:'');
  C.overview=await api(q);
  if(!C.doctorId) C.doctorId=C.overview.doctorId;
  return C.overview;
}
async function loadAppts(){ const r=await api('/api/clinic/appointments?date='+C.date+(C.doctorId?'&doctorId='+C.doctorId:'')); C.appts=r.appointments; }
async function loadPatients(q){ const r=await api('/api/clinic/patients'+(q?('?q='+encodeURIComponent(q)):'')); C.patients=r.patients; }
async function loadReminders(){ const r=await api('/api/clinic/reminders?hours='+C.hours); C.reminders=r.reminders; }

/* ---------- الشل ---------- */
const CI = {
  cross: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.1" fill="currentColor" stroke="none"/></svg>',
  cal: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>',
  users: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="9" cy="8" r="3.2"/><path d="M2.8 20c0-3.5 2.8-5.8 6.2-5.8s6.2 2.3 6.2 5.8"/><path d="M16.5 5.4a3 3 0 0 1 0 5.4"/><path d="M18 14.6c2 .7 3.2 2.4 3.2 5.4"/></svg>',
  chat: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-3.6-.8L3 21l1.6-4.4A8.3 8.3 0 0 1 3.6 11a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 8.4 8.9z"/></svg>',
  doc: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 3.5v6.2a4.4 4.4 0 0 0 8.8 0V3.5"/><path d="M5.5 3.5h2.2M12.1 3.5h2.2"/><path d="M9.9 14.1v1.7a4.7 4.7 0 0 0 9.4 0v-2.3"/><circle cx="19.3" cy="11.1" r="2.2"/></svg>'
};
function nav(){
  const t=C.tab;
  const item=(id,label,icon)=>'<button class="'+(t===id?'on':'')+'" onclick="switchTab(\\''+id+'\\')"><span>'+icon+'</span>'+label+'</button>';
  return '<aside><div class="brand"><div class="logo">' + CI.cross + '</div><div><b>عيادة النيل</b><span>شاشة الاستقبال والطبيب</span></div></div>'+
    item('queue','الطابور',CI.list)+item('appts','المواعيد',CI.cal)+item('patients','المرضى',CI.users)+item('doctors','الأطباء',CI.doc)+item('reminders','تذكيرات واتساب',CI.chat)+
    '<div class="spacer"></div>'+
    '<button onclick="logout()"><span>↩</span>خروج</button></aside>';
}
function switchTab(t){ C.tab=t; render(); if(t==='appts') loadAppts().then(render); if(t==='patients') loadPatients().then(render); if(t==='reminders') loadReminders().then(render); if(t==='doctors') loadDoctorsAdmin().then(render); }
async function logout(){ try{ await api('/api/clinic/logout',{method:'POST'}); }catch(e){} C.token=''; localStorage.removeItem('cl_token'); stopPoll(); render(); }

function head(title,sub,extra){
  return '<div class="head"><div><h1>'+title+'</h1><div class="sub">'+sub+'</div></div><div class="row" style="gap:8px">'+(extra||'')+'</div></div>';
}
function doctorChips(){
  const docs=C.overview.doctors;
  return '<div class="chips">'+docs.map(d=>'<div class="chip '+(C.doctorId===d.id?'on':'')+'" onclick="setDoctor(\\''+d.id+'\\')">'+esc(d.name)+'</div>').join('')+'</div>';
}
async function setDoctor(id){ C.doctorId=id; await loadOverview(); render(); }
async function setDate(d){ C.date=d; await loadOverview(); render(); if(C.tab==='appts'){ await loadAppts(); render(); } }

/* ---------- الطابور ---------- */
function viewQueue(){
  const o=C.overview;
  const s=o.serving;
  const nowCard = s ? '<div class="now"><div class="row between"><div><div class="lbl">بننده دلوقتي على</div>'+
      '<div class="big">'+esc(s.patientName)+'</div>'+
      '<div style="opacity:.9;font-size:13px;margin-top:2px">رقم الدور '+s.queueNo+' · '+esc(s.reason||'كشف')+' · '+esc(s.room||'')+'</div></div>'+
      '<div style="text-align:center"><div style="font-size:44px;font-weight:800;line-height:1">'+s.queueNo+'</div><div class="lbl">دور</div></div></div>'+
      '<div class="row" style="gap:8px;margin-top:16px;flex-wrap:wrap">'+
        '<button class="btn" style="background:#fff;color:var(--brand)" onclick="openVisit(\\''+s.id+'\\')">تسجيل زيارة / روشتة</button>'+
        '<button class="btn" style="background:rgba(255,255,255,.16)" onclick="setStatus(\\''+s.id+'\\',\\'done\\')">تم الكشف</button>'+
        '<button class="btn" style="background:rgba(255,255,255,.16)" onclick="openPatient(\\''+s.patientId+'\\')">ملف المريض</button>'+
      '</div></div>'
    : '<div class="now" style="background:linear-gradient(150deg,#475569,#334155)"><div class="lbl">مفيش حد بيتكشف دلوقتي</div>'+
      '<div class="big" style="font-size:22px">الطابور فاضي — انده على اللي بعده</div></div>';
  const waiting = o.waiting.length ? o.waiting.map(a=>'<div class="qitem">'+
      '<div class="qno">'+a.queueNo+'</div>'+
      '<div class="grow"><div style="font-weight:700;font-size:14px">'+esc(a.patientName)+'</div>'+
      '<div class="tiny muted">'+arTime(a.time)+' · '+esc(a.reason||'كشف')+' · '+esc(a.patientPhone)+'</div></div>'+
      '<button class="btn sm soft" onclick="openPatient(\\''+a.patientId+'\\')">الملف</button>'+
      '<button class="btn sm ghost" onclick="setStatus(\\''+a.id+'\\',\\'in\\')">استدعاء</button>'+
    '</div>').join('') : '<div class="card muted small" style="text-align:center">مفيش حد مستني في طابور الدكتور ده.</div>';
  const done = o.done.length ? o.done.map(a=>'<div class="qitem" style="opacity:.85">'+
      '<div class="qno" style="background:#eef2f1;color:#64748b">'+a.queueNo+'</div>'+
      '<div class="grow"><div style="font-weight:600;font-size:13.5px">'+esc(a.patientName)+'</div>'+
      '<div class="tiny muted">'+arTime(a.time)+(a.hasVisit?' · فيه زيارة مسجلة':' · من غير زيارة')+'</div></div>'+
      '<span class="pill '+(a.hasVisit?'ok':'gray')+'">'+(a.hasVisit?'تم':'لسه')+'</span>'+
    '</div>').join('') : '<div class="card muted small" style="text-align:center">لسه مفيش كشوفات خلصت النهاردة.</div>';
  return head('طابور اليوم','د. '+esc((o.doctors.find(d=>d.id===C.doctorId)||{}).name||'').replace('د. ','')+' · '+dayName(C.date)+' '+fmtDate(C.date)+' · الساعة دلوقتي '+arTime(o.now),
      '<input type="date" value="'+C.date+'" onchange="setDate(this.value)" style="padding:9px 12px;border-radius:12px;border:1.5px solid var(--line)">'+
      '<button class="btn" onclick="callNext()">استدعاء المريض التالي ←</button>')+
    '<div style="margin-bottom:14px">'+doctorChips()+'</div>'+
    '<div class="grid g4" style="margin-bottom:14px">'+
      '<div class="stat"><div class="n">'+o.stats.total+'</div><div class="l">إجمالي مواعيد اليوم</div></div>'+
      '<div class="stat"><div class="n">'+o.stats.waiting+'</div><div class="l">مستني في الطابور</div></div>'+
      '<div class="stat"><div class="n">'+o.stats.done+'</div><div class="l">خلصوا الكشف</div></div>'+
      '<div class="stat"><div class="n">'+o.stats.patients+'</div><div class="l">مرضى النهاردة</div></div>'+
    '</div>'+
    '<div class="grid g2">'+
      '<div><div style="margin-bottom:10px">'+nowCard+'</div>'+
        '<h3 style="font-size:14px;margin:16px 0 8px">المستنيين ('+o.waiting.length+')</h3>'+waiting+'</div>'+
      '<div><h3 style="font-size:14px;margin:0 0 8px">خلصوا ('+o.done.length+')</h3>'+done+
        (o.remindersDue.length?'<h3 style="font-size:14px;margin:18px 0 8px">تذكيرات مستحقة ('+o.remindersDue.length+')</h3>'+
          o.remindersDue.slice(0,3).map(r=>'<div class="qitem"><div class="grow"><div style="font-weight:600;font-size:13px">'+esc(r.patientName)+'</div>'+
          '<div class="tiny muted">'+arTime(r.time)+' · '+ago(r.minutesUntil)+'</div></div>'+
          '<a class="btn sm" style="background:#25D366" href="'+r.waLink+'" target="_blank" onclick="markSent(\\''+r.appointmentId+'\\')">واتساب</a></div>').join('')
          : '')+
      '</div>'+
    '</div>';
}

/* ---------- المواعيد ---------- */
function viewAppts(){
  const rows=C.appts.map(a=>'<tr onclick="openPatient(\\''+a.patientId+'\\')">'+
    '<td><b>'+arTime(a.time)+'</b></td><td>'+esc(a.patientName)+'<div class="tiny muted">'+esc(a.patientPhone)+'</div></td>'+
    '<td>'+esc(a.reason||'—')+'</td>'+
    '<td>'+(a.status==='in'?'<span class="pill ok">بيتكشف</span>':a.status==='done'?'<span class="pill gray">خلص</span>':'<span class="pill wait">مستني</span>')+'</td>'+
    '<td>'+a.queueNo+'</td>'+
    '<td class="no-print">'+(a.status==='booked'?'<button class="btn sm ghost" onclick="event.stopPropagation();setStatus(\\''+a.id+'\\',\\'in\\')">استدعاء</button>':'')+
      (a.status!=='done'?' <button class="btn sm soft" onclick="event.stopPropagation();openVisit(\\''+a.id+'\\')">زيارة</button>':'')+'</td></tr>').join('');
  return head('المواعيد','كل مواعيد يوم '+dayName(C.date)+' '+fmtDate(C.date)+' — '+C.appts.length+' ميعاد',
    '<input type="date" value="'+C.date+'" onchange="setDate(this.value)" style="padding:9px 12px;border-radius:12px;border:1.5px solid var(--line)">')+
    '<div style="margin-bottom:14px">'+doctorChips()+'</div>'+
    '<table><thead><tr><th>الوقت</th><th>المريض</th><th>سبب الزيارة</th><th>الحالة</th><th>الدور</th><th class="no-print"></th></tr></thead><tbody>'+
    (rows||'<tr><td colspan="6" class="muted" style="text-align:center">مفيش مواعيد في اليوم ده.</td></tr>')+'</tbody></table>';
}

/* ---------- المرضى ---------- */
function viewPatients(){
  const rows=C.patients.map(p=>'<tr onclick="openPatient(\\''+p.id+'\\')">'+
    '<td><b>'+esc(p.name)+'</b><div class="tiny muted">'+esc(p.phone)+'</div></td>'+
    '<td>'+p.visitsCount+'</td>'+
    '<td>'+(p.lastVisit?fmtDate(p.lastVisit):'—')+'</td>'+
    '<td>'+(p.nextAppointment?('<span class="pill info">'+fmtDate(p.nextAppointment.date)+' '+arTime(p.nextAppointment.time)+'</span>'):'<span class="pill gray">مفيش</span>')+'</td>'+
    '<td class="tiny muted">'+esc(p.gender||'')+(p.birthYear?(' · '+(new Date().getFullYear()-p.birthYear)+' سنة'):'')+'</td></tr>').join('');
  return head('ملفات المرضى',C.patients.length+' مريض مسجل في العيادة',
    '<input id="pq" placeholder="ابحث بالاسم أو الموبايل" style="padding:10px 14px;border-radius:12px;border:1.5px solid var(--line);width:230px" oninput="searchPatients(this.value)">')+
    '<table><thead><tr><th>المريض</th><th>زيارات</th><th>آخر زيارة</th><th>الميعاد الجاي</th><th>بيانات</th></tr></thead><tbody>'+
    (rows||'<tr><td colspan="5" class="muted" style="text-align:center">مفيش نتايج.</td></tr>')+'</tbody></table>';
}
let pqTimer=null;
function searchPatients(v){ clearTimeout(pqTimer); pqTimer=setTimeout(async()=>{ await loadPatients(v); render(); const el=$('#pq'); if(el){ el.value=v; el.focus(); } },250); }

/* ---------- التذكيرات ---------- */
function viewReminders(){
  const rows=C.reminders.map(r=>'<div class="qitem">'+
    '<div class="qno" style="background:'+(r.sent?'#eef2f1':'#fff4e5')+';color:'+(r.sent?'#64748b':'#b45309')+'">'+(r.sent?'✓':'!')+'</div>'+
    '<div class="grow"><div style="font-weight:700;font-size:14px">'+esc(r.patientName)+' <span class="tiny muted">· '+esc(r.patientPhone)+'</span></div>'+
    '<div class="tiny muted">'+esc(r.doctorName)+' · '+dayName(r.date)+' '+fmtDate(r.date)+' الساعة '+arTime(r.time)+' · '+ago(r.minutesUntil)+'</div></div>'+
    '<a class="btn sm" style="background:#25D366;color:#fff" href="'+r.waLink+'" target="_blank" onclick="markSent(\\''+r.appointmentId+'\\')">فتح واتساب</a>'+
  '</div>').join('');
  return head('تذكيرات واتساب','المواعيد اللي جاية خلال '+C.hours+' ساعة — '+C.reminders.length+' تذكير مستحق',
    '<select onchange="C.hours=Number(this.value);loadReminders().then(render)" style="padding:10px 12px;border-radius:12px;border:1.5px solid var(--line)">'+
      [1,2,3,6,12,24].map(h=>'<option value="'+h+'" '+(C.hours===h?'selected':'')+'>خلال '+h+' ساعة</option>').join('')+'</select>')+
    '<div class="card" style="margin-bottom:14px;background:#fffbeb;border:1px solid #fde68a">'+
      '<b class="small">إزاي التذكير شغال دلوقتي:</b>'+
      '<p class="small" style="margin:6px 0 0;color:#78350f">الزرار بيفتح واتساب برسالة جاهزة على رقم المريض، والاستقبال يدوس إرسال. الإرسال التلقائي من غير تدخل بشري محتاج WhatsApp Business API (حساب موثّق ورسوم لكل رسالة) — ده اللي نضيفه في النسخة اللي بعدها.</p></div>'+
    (rows||'<div class="card muted small" style="text-align:center">مفيش مواعيد قريبة في الفترة دي — وسّع الفترة من القائمة فوق.</div>')+
    '<div class="card" style="margin-top:14px"><b class="small">نص الرسالة</b><div class="small muted" style="margin-top:6px;white-space:pre-wrap">'+
      esc((C.reminders[0]&&C.reminders[0].message)||'أهلاً {الاسم}، فاكرينك بميعادك في {العيادة} مع {الدكتور} يوم {التاريخ} الساعة {الوقت}.')+'</div></div>';
}
async function markSent(id){ try{ await api('/api/clinic/reminder-sent',{method:'POST',body:JSON.stringify({appointmentId:id})}); }catch(e){} setTimeout(async()=>{ await loadReminders(); render(); },600); }

/* ---------- ملف المريض + الزيارة ---------- */
async function openPatient(id){
  const d=await api('/api/clinic/patient/'+id);
  C.openPatient=d; C.visitDraft=null;
  render();
}
function closePatient(){ C.openPatient=null; C.visitDraft=null; render(); }

function drawer(){
  const d=C.openPatient; if(!d) return '';
  const p=d.patient;
  const visits=d.visits.map(v=>'<div class="tl"><div class="card" style="padding:12px">'+
      '<div class="row between"><b class="small">'+esc(v.doctorName)+'</b><span class="tiny muted">'+dayName(v.date)+' '+fmtDate(v.date)+' · '+arTime(v.time)+'</span></div>'+
      '<div class="small" style="margin-top:6px"><b>التشخيص:</b> '+esc(v.diagnosis)+'</div>'+
      (v.complaint?'<div class="tiny muted" style="margin-top:3px">الشكوى: '+esc(v.complaint)+'</div>':'')+
      (v.notes?'<div class="tiny" style="margin-top:4px;color:#475569">'+esc(v.notes)+'</div>':'')+
      (v.prescription.length?'<div class="rx" style="margin-top:8px">'+v.prescription.map(r=>'<div class="tiny"><span class="rxdot"></span> <b>'+esc(r.name)+'</b> — '+esc(r.dose)+(r.duration?' · '+esc(r.duration):'')+'</div>').join('')+'</div>':'')+
      (v.followUp?'<div class="tiny" style="margin-top:6px;color:var(--warn)">متابعة: '+fmtDate(v.followUp)+'</div>':'')+
      ((v.attachments&&v.attachments.length)
        ? '<div class="row" style="gap:6px;margin-top:9px;flex-wrap:wrap">'+v.attachments.map(a=>'<button class="btn sm soft" onclick="openAttach(\\''+a.id+'\\')">📄 '+esc(a.name)+' · '+fmtSize(a.size)+'</button>').join('')+'</div>'
        : '<button class="btn sm ghost" style="margin-top:9px" onclick="attachToVisit(\\''+v.id+'\\')">📎 إرفاق روشتة</button>')+
    '</div></div>').join('') || '<div class="card muted small">مفيش زيارات مسجلة.</div>';
  const upcoming=d.appointments.filter(a=>a.status==='booked'||a.status==='in');
  return '<div class="drawer on" onclick="if(event.target===this)closePatient()"><div class="panel">'+
    '<div class="row between" style="margin-bottom:12px"><div><h2 style="font-size:18px">'+esc(p.name)+'</h2>'+
      '<div class="small muted">'+esc(p.phone)+' · '+esc(p.gender||'')+(p.birthYear?(' · '+(new Date().getFullYear()-p.birthYear)+' سنة'):'')+'</div></div>'+
      '<button class="btn sm gray" onclick="closePatient()">إغلاق ✕</button></div>'+
    '<div class="row" style="gap:8px;margin-bottom:14px;flex-wrap:wrap">'+
      '<a class="btn sm" style="background:#25D366" target="_blank" href="https://wa.me/2'+p.phone.replace(/^0/,'')+'">واتساب</a>'+
      '<a class="btn sm ghost" href="tel:'+p.phone+'">اتصال</a>'+
      '<button class="btn sm soft" onclick="openVisit(null,\\''+p.id+'\\')">تسجيل زيارة جديدة</button>'+
    '</div>'+
    (upcoming.length?'<div class="card" style="margin-bottom:14px"><div class="tiny muted">مواعيد جاية</div>'+
      upcoming.map(a=>'<div class="small" style="margin-top:4px">'+dayName(a.date)+' '+fmtDate(a.date)+' — '+arTime(a.time)+' <span class="pill '+(a.status==='in'?'ok':'wait')+'">'+(a.status==='in'?'بيتكشف':'مستني')+'</span></div>').join('')+'</div>':'')+
    (C.visitDraft?visitForm():'')+
    '<input type="file" id="attfile" accept="image/jpeg,image/png,image/webp,application/pdf" onchange="pickAttachFile(this)" style="display:none">'+
    '<h3 style="font-size:14px;margin:4px 0 10px">تاريخ الزيارات ('+d.visits.length+')</h3>'+
    '<div class="timeline">'+visits+'</div>'+
  '</div></div>';
}

function openVisit(appointmentId,patientId){
  const apt = appointmentId ? (C.overview && (C.overview.waiting.concat(C.overview.done, C.overview.serving?[C.overview.serving]:[])).find(a=>a.id===appointmentId)) : null;
  C.visitDraft={ appointmentId:appointmentId||null, patientId:patientId||(apt?apt.patientId:(C.openPatient?C.openPatient.patient.id:null)),
    complaint: apt?apt.reason:'', diagnosis:'', notes:'', followUp:'', rx:[{name:'',dose:'',duration:''}] };
  if(!C.openPatient && C.visitDraft.patientId) openPatient(C.visitDraft.patientId);
  else render();
}
function rxRow(i,r){
  return '<div class="rxrow"><input placeholder="اسم الدواء" value="'+esc(r.name)+'" oninput="setRx('+i+',\\'name\\',this.value)">'+
    '<input placeholder="الجرعة" value="'+esc(r.dose)+'" oninput="setRx('+i+',\\'dose\\',this.value)">'+
    '<input placeholder="المدة" value="'+esc(r.duration)+'" oninput="setRx('+i+',\\'duration\\',this.value)">'+
    '<button class="btn sm gray" style="padding:6px" onclick="delRx('+i+')">✕</button></div>';
}
function setRx(i,k,v){ C.visitDraft.rx[i][k]=v; }
function delRx(i){ C.visitDraft.rx.splice(i,1); if(!C.visitDraft.rx.length) C.visitDraft.rx.push({name:'',dose:'',duration:''}); render(); }
function addRx(){ C.visitDraft.rx.push({name:'',dose:'',duration:''}); render(); }
function setDraft(k,v){ C.visitDraft[k]=v; }
function visitForm(){
  const v=C.visitDraft;
  return '<div class="card fade" style="margin-bottom:16px;border:1.5px solid var(--brand-soft)">'+
    '<div class="row between" style="margin-bottom:10px"><b class="small">تسجيل زيارة جديدة</b>'+
    '<button class="btn sm gray" onclick="C.visitDraft=null;render()">إلغاء</button></div>'+
    '<div class="field"><label>الشكوى</label><input value="'+esc(v.complaint)+'" oninput="setDraft(\\'complaint\\',this.value)" placeholder="مثال: صداع من 3 أيام"></div>'+
    '<div class="field"><label>التشخيص *</label><input value="'+esc(v.diagnosis)+'" oninput="setDraft(\\'diagnosis\\',this.value)" placeholder="مثال: ارتفاع ضغط غير منتظم"></div>'+
    '<div class="field"><label>ملاحظات</label><textarea rows="2" oninput="setDraft(\\'notes\\',this.value)" placeholder="تعليمات للمريض">'+esc(v.notes)+'</textarea></div>'+
    '<div class="field"><label>الروشتة</label>'+v.rx.map((r,i)=>rxRow(i,r)).join('')+
      '<button class="btn sm soft" onclick="addRx()">+ دواء تاني</button></div>'+
    '<div class="field"><label>روشتة مرفقة (صورة أو PDF)</label>'+
      '<input type="file" id="rxfile" accept="image/jpeg,image/png,image/webp,application/pdf" onchange="pickRxFile(this)" style="display:none">'+
      (v.file
        ? '<div class="row between" style="background:#f0fdfa;border:1px dashed #99f6e4;border-radius:12px;padding:9px 11px">'+
            '<div class="grow"><div class="small"><b>'+esc(v.file.name)+'</b></div><div class="tiny muted">'+fmtSize(v.file.size)+' · هيترفع مع الحفظ</div></div>'+
            '<button class="btn sm gray" onclick="C.visitDraft.file=null;render()">شيل</button></div>'
        : '<button class="btn sm soft" onclick="document.getElementById(\\'rxfile\\').click()">📎 إرفاق صورة أو PDF</button>'+
          '<div class="tiny muted" style="margin-top:6px">JPG أو PNG أو PDF — لحد 4 ميجا.</div>')+
    '</div>'+
    '<div class="field"><label>ميعاد المتابعة (اختياري)</label><input type="date" value="'+esc(v.followUp)+'" onchange="setDraft(\\'followUp\\',this.value)"></div>'+
    '<button class="btn block" onclick="saveVisit()">حفظ الزيارة وإرسالها للمريض</button>'+
  '</div>';
}
async function saveVisit(){
  const v=C.visitDraft;
  if(!v.diagnosis || v.diagnosis.trim().length<2){ toast('اكتب التشخيص الأول'); return; }
  try{
    const r=await api('/api/clinic/visit',{method:'POST',body:JSON.stringify({
      appointmentId:v.appointmentId, patientId:v.patientId,
      complaint:v.complaint, diagnosis:v.diagnosis, notes:v.notes,
      prescription:v.rx.filter(x=>x.name&&x.name.trim()), followUp:v.followUp
    })});
    let msg='تم حفظ الزيارة — ظهرت في تطبيق المريض';
    if(v.file && r.visit && r.visit.id){
      try{
        await api('/api/clinic/visit-attachment',{method:'POST',body:JSON.stringify({
          visitId:r.visit.id, name:v.file.name, mime:v.file.mime, data:v.file.data
        })});
        msg='تم حفظ الزيارة ورفع الروشتة';
      }catch(e){ msg='الزيارة اتحفظت، بس الملف مترفعش: '+e.message; }
    }
    toast(msg);
    C.visitDraft=null;
    await loadOverview();
    if(C.openPatient) C.openPatient=await api('/api/clinic/patient/'+C.openPatient.patient.id);
    render();
  }catch(e){ toast(e.message); }
}

/* ---------- إجراءات ---------- */
async function callNext(){
  try{
    const r=await api('/api/clinic/call-next',{method:'POST',body:JSON.stringify({doctorId:C.doctorId,date:C.date})});
    toast(r.message||'تم'); await loadOverview(); render();
  }catch(e){ toast(e.message); }
}
async function setStatus(id,st){
  try{ await api('/api/clinic/status',{method:'POST',body:JSON.stringify({appointmentId:id,status:st})}); await loadOverview(); render(); }
  catch(e){ toast(e.message); }
}

/* ---------- الأطباء ---------- */
async function loadDoctorsAdmin(){
  const r=await api('/api/clinic/doctors'+(C.showArchived?'?all=1':''));
  C.doctorsList=r.doctors;
}
function daysShort(days){
  const d=(days||[]).slice().sort((a,b)=>a-b);
  if(!d.length) return 'مفيش أيام';
  if(d.length===7) return 'كل يوم';
  const off=[0,1,2,3,4,5,6].filter(x=>d.indexOf(x)<0);
  if(off.length===1) return 'ما عدا '+DAYS[off[0]];
  if(off.length===2) return 'ما عدا '+DAYS[off[0]]+' و'+DAYS[off[1]];
  return d.map(x=>DAYS[x]).join(' · ');
}
function docRow(d){
  const av='<div class="avatar" style="width:34px;height:34px;border-radius:10px;background:'+(d.color||'#0f766e')+';font-size:12px">'+esc((d.name||'').replace('د. ','').slice(0,2))+'</div>';
  const acts=d.archived
    ? '<button class="btn sm ghost" onclick="event.stopPropagation();restoreDoc(\\''+d.id+'\\')">استرجاع</button>'
    : '<button class="btn sm soft" onclick="event.stopPropagation();openDocForm(\\''+d.id+'\\')">تعديل</button>'+
      '<button class="btn sm gray" style="margin-right:4px" onclick="event.stopPropagation();deleteDoc(\\''+d.id+'\\')">حذف</button>';
  return '<tr'+(d.archived?' style="opacity:.6"':'')+'>'+
    '<td><div class="row" style="gap:9px">'+av+'<div><b>'+esc(d.name)+'</b>'+(d.archived?' <span class="pill gray">مؤرشف</span>':'')+
      '<div class="tiny muted">'+esc(d.title||'')+'</div></div></div></td>'+
    '<td class="small">'+esc(d.specialty||'—')+'<div class="tiny muted">'+esc(d.room||'')+'</div></td>'+
    '<td class="small">'+esc(daysShort(d.days))+'<div class="tiny muted">'+arTime(d.start)+' — '+arTime(d.end)+'</div></td>'+
    '<td class="small">'+d.slotMinutes+' د<div class="tiny muted">'+(d.fee==null?'—':d.fee+' جنيه')+'</div></td>'+
    '<td class="small">'+d.upcoming+' جاي<div class="tiny muted">'+d.visits+' زيارة</div></td>'+
    '<td class="no-print" style="white-space:nowrap">'+acts+'</td></tr>';
}
function viewDoctors(){
  const list=C.doctorsList||[];
  const active=list.filter(d=>!d.archived).length;
  return head('الأطباء',active+' دكتور شغال · أي تعديل هنا بيظهر للمريض في شاشة الحجز فوراً',
    '<button class="btn sm ghost" onclick="C.showArchived=!C.showArchived;loadDoctorsAdmin().then(render)">'+(C.showArchived?'إخفاء المؤرشفين':'عرض المؤرشفين')+'</button>'+
    '<button class="btn" onclick="openDocForm()">+ إضافة دكتور</button>')+
    (C.docForm?docForm():'')+
    '<table><thead><tr><th>الدكتور</th><th>التخصص</th><th>أيام العمل</th><th>مدة وسعر الكشف</th><th>الحِمل</th><th class="no-print"></th></tr></thead><tbody>'+
    (list.length?list.map(docRow).join(''):'<tr><td colspan="6" class="muted" style="text-align:center">مفيش أطباء — اضغط «إضافة دكتور».</td></tr>')+
    '</tbody></table>'+
    '<div class="card" style="margin-top:14px;background:#f8faf9;box-shadow:none"><div class="small muted">'+
      '<b>الحذف إزاي بيتصرف:</b> لو الدكتور عليه مواعيد أو زيارات بيتأرشف (يختفي من الحجز والطابور، والمواعيد الجاية عليه بتتلغي) وتاريخه وزياراته القديمة بتفضل زي ما هي. لو مفيش عليه أي حاجة بيتحذف نهائي. تقدر ترجّع المؤرشف من «عرض المؤرشفين».</div></div>';
}
function docForm(){
  const f=C.docForm;
  const dayChips=[0,1,2,3,4,5,6].map(i=>'<div class="chip '+(f.days.indexOf(i)>-1?'on':'')+'" data-day="'+i+'" onclick="toggleDocDay('+i+')">'+DAYS[i]+'</div>').join('');
  const COLORS=['#0f766e','#1d4ed8','#b45309','#7c3aed','#be123c','#0369a1','#15803d','#a16207'];
  const sw=COLORS.map(c=>'<button type="button" onclick="C.docForm.color=\\''+c+'\\';render()" style="width:28px;height:28px;border-radius:9px;background:'+c+';border:3px solid '+(f.color===c?'#0f172a':'transparent')+'"></button>').join('');
  return '<div class="card fade" style="margin-bottom:14px;border:1.5px solid var(--brand-soft)">'+
    '<div class="row between" style="margin-bottom:12px"><b class="small">'+(f.id?'تعديل بيانات '+esc(f.name):'إضافة دكتور جديد')+'</b>'+
    '<button class="btn sm gray" onclick="C.docForm=null;render()">إلغاء</button></div>'+
    '<div class="grid g2" style="gap:0 14px">'+
      '<div class="field"><label>اسم الدكتور *</label><input value="'+esc(f.name)+'" oninput="C.docForm.name=this.value" placeholder="مثال: د. محمد عبد الله"></div>'+
      '<div class="field"><label>المسمى / الدرجة</label><input value="'+esc(f.title)+'" oninput="C.docForm.title=this.value" placeholder="مثال: استشاري باطنة وسكر"></div>'+
      '<div class="field"><label>التخصص</label><input value="'+esc(f.specialty)+'" oninput="C.docForm.specialty=this.value" placeholder="مثال: باطنة"></div>'+
      '<div class="field"><label>الغرفة</label><input value="'+esc(f.room)+'" oninput="C.docForm.room=this.value" placeholder="مثال: غرفة 1"></div>'+
      '<div class="field"><label>بداية العمل</label><input type="time" value="'+esc(f.start)+'" onchange="C.docForm.start=this.value"></div>'+
      '<div class="field"><label>نهاية العمل</label><input type="time" value="'+esc(f.end)+'" onchange="C.docForm.end=this.value"></div>'+
      '<div class="field"><label>مدة الكشف (دقيقة)</label><input type="number" min="5" max="120" step="5" value="'+esc(f.slotMinutes)+'" oninput="C.docForm.slotMinutes=this.value"></div>'+
      '<div class="field"><label>سعر الكشف (جنيه)</label><input type="number" min="0" step="10" value="'+(f.fee==null?'':esc(f.fee))+'" oninput="C.docForm.fee=this.value" placeholder="سيبه فاضي لو مش عايز تحدده"></div>'+
    '</div>'+
    '<div class="field"><label>أيام العمل *</label><div class="chips">'+dayChips+'</div></div>'+
    '<div class="field"><label>اللون في الشاشة</label><div class="row" style="gap:6px">'+sw+'</div></div>'+
    '<div class="err" id="docerr"></div>'+
    '<button class="btn block" onclick="saveDoc()">'+(f.id?'حفظ التعديلات':'إضافة الدكتور')+'</button>'+
  '</div>';
}
function toggleDocDay(i){
  const a=C.docForm.days.slice();
  const k=a.indexOf(i);
  if(k>-1) a.splice(k,1); else a.push(i);
  C.docForm.days=a;
  const el=document.querySelector('[data-day="'+i+'"]');
  if(el) el.classList.toggle('on');
}
function openDocForm(id){
  const d=id?(C.doctorsList||[]).find(x=>x.id===id):null;
  C.docForm=d
    ? { id:d.id, name:d.name, title:d.title||'', specialty:d.specialty||'', room:d.room||'',
        days:(d.days||[]).slice(), start:d.start, end:d.end, slotMinutes:d.slotMinutes,
        fee:(d.fee==null?'':d.fee), color:d.color||'#0f766e' }
    : { id:null, name:'', title:'', specialty:'', room:'', days:[0,1,2,3,4],
        start:'10:00', end:'22:00', slotMinutes:20, fee:'', color:'#0f766e' };
  render();
  const el=document.querySelector('#app .card input');
  if(el && !id) el.focus();
}
async function saveDoc(){
  const f=C.docForm; if(!f) return;
  const err=$('#docerr'); if(err) err.style.display='none';
  try{
    const payload={ name:f.name, title:f.title, specialty:f.specialty, room:f.room,
      days:f.days, start:f.start, end:f.end, slotMinutes:f.slotMinutes,
      fee:(f.fee===''||f.fee==null)?null:f.fee, color:f.color };
    const r=f.id
      ? await api('/api/clinic/doctors/'+encodeURIComponent(f.id),{method:'PUT',body:JSON.stringify(payload)})
      : await api('/api/clinic/doctors',{method:'POST',body:JSON.stringify(payload)});
    C.docForm=null;
    toast(r.message||'تم الحفظ');
    await loadDoctorsAdmin();
    await loadOverview();
    render();
  }catch(e){
    if(err){ err.textContent=e.message; err.style.display='block'; } else toast(e.message);
  }
}
async function deleteDoc(id){
  const d=(C.doctorsList||[]).find(x=>x.id===id); if(!d) return;
  const msg = (d.appointments||d.visits)
    ? 'الدكتور '+d.name+' عنده '+d.appointments+' ميعاد ('+d.upcoming+' منهم جاي) و '+d.visits+' زيارة مسجلة. هيتأرشف: يختفي من الحجز والطابور، والمواعيد الجاية عليه هتتلغي، لكن تاريخه وزياراته هتفضل موجودة. نكمل؟'
    : 'تحذف '+d.name+' نهائي؟ مفيش عليه أي مواعيد أو زيارات.';
  if(!confirm(msg)) return;
  try{
    const r=await api('/api/clinic/doctors/'+encodeURIComponent(id),{method:'DELETE'});
    toast(r.message||'تم');
    if(C.doctorId===id) C.doctorId=null;
    await loadDoctorsAdmin();
    await loadOverview();
    render();
  }catch(e){ toast(e.message); }
}
async function restoreDoc(id){
  try{
    const r=await api('/api/clinic/doctors/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify({restore:true})});
    toast(r.message||'تم');
    await loadDoctorsAdmin();
    await loadOverview();
    render();
  }catch(e){ toast(e.message); }
}

/* ---------- الراوتر والتحديث اللحظي ---------- */
function render(){
  const app=$('#app');
  if(!C.token){ app.innerHTML=viewLogin(); bindPin(); return; }
  if(!C.overview){ app.innerHTML='<div class="login"><div class="spin" style="border-color:#94a3b8;border-top-color:#fff;width:26px;height:26px"></div></div>'; return; }
  let body='';
  if(C.tab==='queue') body=viewQueue();
  else if(C.tab==='appts') body=viewAppts();
  else if(C.tab==='patients') body=viewPatients();
  else if(C.tab==='reminders') body=viewReminders();
  else if(C.tab==='doctors') body=viewDoctors();
  app.innerHTML='<div class="wrap">'+nav()+'<main>'+body+'</main></div>'+drawer();
}
function startPoll(){
  stopPoll();
  C.poll=setInterval(async()=>{
    if(!C.token || C.openPatient || C.docForm) return;
    try{
      const before=JSON.stringify(C.overview&&C.overview.stats);
      const beforeServing=C.overview&&C.overview.serving?C.overview.serving.id:'';
      await loadOverview();
      const afterServing=C.overview.serving?C.overview.serving.id:'';
      if(before!==JSON.stringify(C.overview.stats) || beforeServing!==afterServing) render();
      if(C.tab==='appts'){ await loadAppts(); }
    }catch(e){}
  },4000);
}
function stopPoll(){ if(C.poll) clearInterval(C.poll); C.poll=null; }

(async function boot(){
  C.date=todayCairo();
  if(C.token){
    try{ await loadOverview(); render(); startPoll(); }
    catch(e){ C.token=''; localStorage.removeItem('cl_token'); render(); }
  } else render();
})();
</script>
</body>
</html>`;

/* ===================== شاشة الانتظار (تليفزيون العيادة) ===================== */
const DISPLAY_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>عيادة النيل — شاشة الانتظار</title>
<style>${BASE_CSS}
html,body{height:100%;overflow:hidden;background:#062b29;color:#fff}
#app{height:100vh;display:flex;flex-direction:column;padding:1.8vmin 2.2vmin;gap:1.4vmin}
.dh{display:flex;align-items:center;justify-content:space-between;gap:2vmin;flex:0 0 auto}
.dh .cn{font-size:clamp(15px,2.2vmin,32px);font-weight:800}
.dh .cd{font-size:clamp(11px,1.4vmin,19px);color:#9fd3cc;margin-top:.3vmin}
.dh .clk{font-size:clamp(22px,3.6vmin,56px);font-weight:800;font-variant-numeric:tabular-nums}
.single{flex:1;display:flex;flex-direction:column;min-height:0;background:#fff;color:#0f172a;border-radius:2vmin;padding:2.6vmin 3vmin;overflow:hidden}
.s-top{display:flex;justify-content:space-between;align-items:baseline;gap:2vmin;flex:0 0 auto}
.s-name{font-size:clamp(26px,5.2vmin,92px);font-weight:900;line-height:1.05;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.s-room{font-size:clamp(15px,2.5vmin,42px);color:#64748b;font-weight:800;flex:0 0 auto}
.s-now{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.4vmin;min-height:0;text-align:center}
.s-lbl{font-size:clamp(13px,2.1vmin,32px);color:#64748b;font-weight:700}
.s-num{font-size:clamp(84px,33vmin,400px);font-weight:900;line-height:.8;color:#0f766e;font-variant-numeric:tabular-nums}
.s-who{font-size:clamp(32px,8.6vmin,124px);font-weight:900;line-height:1.05;max-width:96%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.s-idle{font-size:clamp(24px,5vmin,84px);font-weight:800;color:#94a3b8;text-align:center;line-height:1.2}
.s-nx{display:flex;justify-content:space-between;align-items:center;gap:2vmin;border-top:3px dashed #e2e8e6;padding-top:1.5vmin;font-size:clamp(15px,2.9vmin,50px);font-weight:800;color:#334155;flex:0 0 auto}
.s-nx b{font-variant-numeric:tabular-nums;color:#0f172a}
.s-nx .mut{color:#64748b;font-size:clamp(12px,2vmin,34px);font-weight:700}
.pk{flex:1;display:flex;flex-direction:column;gap:1.4vmin;min-height:0}
.pk-t{font-size:clamp(15px,2.5vmin,38px);font-weight:800;color:#9fd3cc;text-align:center;flex:0 0 auto}
.pk-g{flex:1;display:grid;gap:1.5vmin;grid-template-columns:repeat(auto-fit,minmax(28vmin,1fr));grid-auto-rows:1fr;align-content:center;overflow:hidden;min-height:0}
.pc{background:#fff;color:#0f172a;border-radius:1.8vmin;padding:2vmin 1.6vmin;text-align:center;cursor:pointer;display:flex;flex-direction:column;gap:.5vmin;justify-content:center;height:100%;min-height:14vmin;max-height:32vmin;align-self:center;width:100%}
.pc:active{transform:scale(.99)}
.pc .n{font-size:clamp(16px,2.9vmin,46px);font-weight:900;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pc .r{font-size:clamp(11px,1.6vmin,26px);color:#64748b;font-weight:700}
.pc .w{font-size:clamp(11px,1.5vmin,24px);color:#0f766e;font-weight:800}
.pc.off{opacity:.45}
.df{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;color:#7fb8b0;font-size:clamp(10px,1.2vmin,15px)}
.df a{color:#9fd3cc;text-decoration:underline;cursor:pointer}
.chg{font-size:clamp(10px,1.2vmin,17px);color:#7fb8b0;text-decoration:underline;cursor:pointer;display:inline-block;margin-top:.4vmin}
.empty{flex:1;display:grid;place-items:center;text-align:center;color:#9fd3cc;font-size:clamp(18px,3vmin,40px);font-weight:700}
.lock{position:fixed;inset:0;background:rgba(6,43,41,.97);display:none;place-items:center;padding:5vmin;z-index:20}
.lock.on{display:grid}
.lock .box{background:#fff;color:#0f172a;border-radius:2vmin;padding:3.4vmin;width:min(520px,92vw);text-align:center}
.lock h2{font-size:clamp(16px,2.3vmin,26px)}
.pin{display:flex;gap:10px;justify-content:center;direction:ltr;margin:18px 0}
.pin input{width:56px;height:66px;text-align:center;font-size:26px;font-weight:700;border-radius:14px;border:1.5px solid #e2e8e6}
</style>
</head>
<body>
<div id="app"></div>
<div class="lock" id="lock"><div class="box">
  <h2>شاشة الانتظار محتاجة تدخل بكود العيادة</h2>
  <p class="small muted" style="margin:8px 0 0">الكود مرة واحدة بس على كل جهاز، وبعدها بيفضل محفوظ.</p>
  <div class="pin" id="pinbox"><input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1"></div>
  <div class="err" id="lerr"></div>
  <button class="btn block" id="loginbtn">دخول</button>
</div></div>
<script>
const qs = new URLSearchParams(location.search);
const D = { token: localStorage.getItem('cl_display_token')||'', doc: qs.get('doc') || localStorage.getItem('cl_display_doc') || '',
            state:null, sig:'', baseMin:null, baseAt:0, hintUntil:0 };
if (qs.get('doc')) localStorage.setItem('cl_display_doc', qs.get('doc'));
const $ = s => document.querySelector(s);
const esc = s => String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const DAYS=['الأحد','الاتنين','التلات','الأربع','الخميس','الجمعة','السبت'];
const pad = n => String(n).padStart(2,'0');
function dayName(d){ return DAYS[new Date(d+'T12:00:00Z').getUTCDay()]; }
function fmtDate(d){ const p=String(d||'').split('-'); return p.length===3 ? (p[2]+'/'+p[1]) : ''; }
function hmToMin(hm){ const p=String(hm||'0:0').split(':').map(Number); return (p[0]||0)*60+(p[1]||0); }
function clockText(){
  if(D.baseMin==null) return '--:--';
  const m = (((D.baseMin + Math.floor((Date.now()-D.baseAt)/60000)) % 1440)+1440)%1440;
  return pad(Math.floor(m/60))+':'+pad(m%60);
}
function setLock(on){ $('#lock').classList.toggle('on', !!on); }
function head(extra){
  const s=D.state||{};
  return '<div class="dh"><div><div class="cn">'+esc(s.clinic||'عيادة النيل')+'</div>'+
    '<div class="cd">'+esc(s.day||'')+' '+fmtDate(s.today)+' · شاشة الانتظار</div></div>'+
    '<div style="text-align:left"><div class="clk" id="clk">'+clockText()+'</div>'+(extra||'')+'</div></div>';
}
function foot(left){
  const hint = Date.now()<D.hintUntil ? ' · اضغط F11 للشاشة الكاملة' : '';
  return '<div class="df"><div>'+left+'</div><div>آخر تحديث '+clockText()+hint+'</div></div>';
}
function viewSingle(d){
  const idle = !d.serving;
  const nx = d.next
    ? 'التالي <b>'+d.next.no+'</b> · <span>'+esc(d.next.name)+'</span>'
    : '<span class="mut">مفيش حد مستني بعده</span>';
  return head('<div><a class="chg" id="chg">تغيير الدكتور</a></div>')+
    '<div class="single">'+
      '<div class="s-top"><div class="s-name">'+esc(d.name)+'</div><div class="s-room">'+esc(d.room||'')+'</div></div>'+
      '<div class="s-now">'+
        (idle
          ? '<div class="s-idle">مفيش حد بيتكشف دلوقتي</div>'
          : '<div class="s-lbl">بيتكشف دلوقتي</div><div class="s-num">'+d.serving.no+'</div><div class="s-who">'+esc(d.serving.name)+'</div>')+
      '</div>'+
      '<div class="s-nx"><div>'+nx+'</div><div class="mut">'+d.waiting+' مستني</div></div>'+
    '</div>'+
    foot('');
}
function viewPicker(note){
  const list=(D.state&&D.state.doctors)||[];
  const cells=list.map(d=>'<div class="pc'+(d.working?'':' off')+'" data-doc="'+esc(d.id)+'">'+
      '<div class="n">'+esc(d.name)+'</div>'+
      '<div class="r">'+esc(d.room||'')+(d.working?'':' · مش شغال النهاردة')+'</div>'+
      '<div class="w">'+(d.waiting?d.waiting+' مستني':'مفيش مستني')+'</div></div>').join('');
  return head()+
    '<div class="pk"><div class="pk-t">'+(note?esc(note):'اختار الدكتور اللي الشاشة دي هتعرضه')+'</div>'+
    '<div class="pk-g">'+(cells||'<div class="empty">مفيش أطباء</div>')+'</div></div>'+
    foot('الاختيار بيتحفظ على الجهاز ده');
}
function render(note){
  const s=D.state;
  if(!s){ $('#app').innerHTML='<div class="empty">جارٍ التحميل...</div>'; return; }
  if(D.doc && s.doctor) $('#app').innerHTML=viewSingle(s.doctor);
  else $('#app').innerHTML=viewPicker(note);
  const chg=$('#chg');
  if(chg) chg.addEventListener('click',()=>choose(''));
  const g=$('.pk-g');
  if(g) g.addEventListener('click',e=>{ const el=e.target.closest('[data-doc]'); if(el) choose(el.dataset.doc); });
  const c=$('#clk'); if(c) c.textContent=clockText();
}
function choose(id){
  D.doc=id||'';
  if(id) localStorage.setItem('cl_display_doc',id); else localStorage.removeItem('cl_display_doc');
  try{ history.replaceState(null,'',id?('?doc='+encodeURIComponent(id)):location.pathname); }catch(e){}
  D.sig=''; D.state=null; render(); load();
}
async function load(){
  if(!D.token){ setLock(true); return; }
  try{
    const r=await fetch('/api/display/state'+(D.doc?('?doc='+encodeURIComponent(D.doc)):''),{headers:{'x-token':D.token}});
    if(r.status===401){ setLock(true); return; }
    if(!r.ok) return;
    const j=await r.json();
    setLock(false);
    D.baseMin=hmToMin(j.now); D.baseAt=Date.now();
    let note='';
    if(D.doc && !j.doctor){ D.doc=''; localStorage.removeItem('cl_display_doc'); try{ history.replaceState(null,'',location.pathname); }catch(e){} note='الدكتور ده مش موجود — اختار دكتور تاني'; }
    const sig=JSON.stringify(j.doctors)+'|'+JSON.stringify(j.doctor)+'|'+j.now+'|'+D.doc;
    if(sig!==D.sig){ D.sig=sig; D.state=j; render(note); }
    else { const c=$('#clk'); if(c) c.textContent=clockText(); }
  }catch(e){ /* الشبكة وقعت: نسيب آخر حالة معروضة */ }
}
async function doLogin(){
  const pin=[...document.querySelectorAll('#pinbox input')].map(i=>i.value).join('');
  const err=$('#lerr'); err.style.display='none';
  try{
    const r=await fetch('/api/clinic/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(j.error||'الكود غلط');
    D.token=j.token; localStorage.setItem('cl_display_token',j.token);
    D.sig=''; setLock(false); await load();
  }catch(e){ err.textContent=e.message; err.style.display='block'; }
}
(function(){
  const ins=[...document.querySelectorAll('#pinbox input')];
  ins.forEach((el,i)=>{
    el.addEventListener('input',()=>{ if(el.value && i<ins.length-1) ins[i+1].focus(); if(ins.every(x=>x.value)) doLogin(); });
    el.addEventListener('keydown',e=>{ if(e.key==='Backspace' && !el.value && i>0) ins[i-1].focus(); });
  });
  $('#loginbtn').addEventListener('click',doLogin);
  D.hintUntil=Date.now()+10000;
  setInterval(load,5000);
  setInterval(()=>{ const c=$('#clk'); if(c) c.textContent=clockText(); },1000);
  load();
})();
</script>
</body>
</html>
`;

/* ===================== صفحة البداية ===================== */
const LANDING_HTML = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>عيادة النيل — بروتوتايب</title>
<style>${BASE_CSS}
body{min-height:100vh;display:grid;place-items:center;background:radial-gradient(900px 420px at 80% -10%,#0d9488,#0f766e 45%,#0b3b38);padding:20px}
.box{width:min(520px,100%);background:#fff;border-radius:24px;padding:26px;box-shadow:0 30px 60px -30px rgba(0,0,0,.5)}
.box h1{font-size:21px}
.opt{display:flex;gap:12px;align-items:center;padding:14px;border-radius:16px;border:1.5px solid var(--line);margin-bottom:10px;transition:.15s}
.opt:hover{border-color:var(--brand-2);background:#f7fdfc}
.opt .ic{width:44px;height:44px;border-radius:13px;display:grid;place-items:center;font-size:21px;background:var(--brand-soft);flex:0 0 auto}
</style></head><body>
<div class="box">
  <div class="row" style="gap:12px;margin-bottom:6px"><div style="width:52px;height:52px;border-radius:16px;background:var(--brand-soft);display:grid;place-items:center"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#0f766e" stroke-width="2.4" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg></div>
  <div><h1>عيادة النيل التخصصية</h1><div class="small muted">بروتوتايب حجز عيادات — نسختين على سيرفر واحد</div></div></div>
  <div style="margin-top:18px">
    <a class="opt" href="/m"><div class="ic"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#0f766e" stroke-width="1.8" stroke-linecap="round"><rect x="6.5" y="2.5" width="11" height="19" rx="2.6"/><path d="M10.5 18.6h3"/></svg></div><div class="grow"><b>تطبيق المريض</b><div class="tiny muted">حجز ميعاد · رقم الدور · الزيارات والروشتات</div></div><div style="color:#cbd5e1">›</div></a>
    <a class="opt" href="/clinic"><div class="ic"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#0f766e" stroke-width="1.8" stroke-linecap="round"><rect x="2.8" y="4" width="18.4" height="12.4" rx="2.2"/><path d="M9 20.4h6M12 16.4v4"/></svg></div><div class="grow"><b>شاشة العيادة</b><div class="tiny muted">الطابور · المواعيد · ملف المريض · التذكيرات</div></div><div style="color:#cbd5e1">›</div></a>
  </div>
  <div class="card" style="margin-top:16px;background:#f8faf9;box-shadow:none">
    <div class="small"><b>للدخول:</b> المريض بموبايله — مثال جاهز <code>01012345678</code>. العيادة بكود <code>2468</code>.</div>
    <div class="tiny muted" style="margin-top:6px">البيانات كلها تجريبية ومحفوظة في ملف JSON على نفس الجهاز.</div>
  </div>
</div></body></html>`;

/* ===================== السيرفر ===================== */
/* ===================== كشف عنوان الشبكة ===================== */
function isLoopbackAddr(a) {
  const s = String(a || '');
  return !s || /^127\./.test(s) || s === '0.0.0.0' || /^169\.254\./.test(s);
}

/** عناوين IPv4 الحقيقية، الأفضل أولاً: 192.168 ثم 10 ثم 172.16-31 ثم غيرها */
function lanCandidates() {
  const list = [];
  const ifs = os.networkInterfaces() || {};
  Object.keys(ifs).forEach(name => {
    (ifs[name] || []).forEach(ni => {
      const fam = ni && ni.family;
      const isV4 = (fam === 'IPv4' || fam === 4);
      if (!isV4 || !ni || ni.internal) return;
      const addr = String(ni.address || '');
      if (isLoopbackAddr(addr)) return;
      let score = 0;
      if (/^192\.168\./.test(addr)) score = 30;
      else if (/^10\./.test(addr)) score = 20;
      else if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(addr)) score = 10;
      const nm = String(name).toLowerCase();
      if (/vethernet|virtualbox|vmware|hyper-v|wsl|docker|vbox|tap|tun|bluetooth|loopback/.test(nm)) score -= 15;
      list.push({ name: String(name), address: addr, score: score });
    });
  });
  list.sort((a, b) => (b.score - a.score) || a.address.localeCompare(b.address));
  const seen = {};
  return list.filter(x => (seen[x.address] ? false : (seen[x.address] = true)));
}

/** عنوان الخروج الفعلي — احتياطي لو مفيش واجهة واضحة */
function outboundAddress() {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v || ''); } };
    try {
      const sock = dgram.createSocket('udp4');
      const timer = setTimeout(() => { try { sock.close(); } catch (e) {} finish(''); }, 900);
      sock.on('error', () => { clearTimeout(timer); try { sock.close(); } catch (e) {} finish(''); });
      sock.connect(53, '8.8.8.8', () => {
        clearTimeout(timer);
        let a = '';
        try { a = sock.address().address; } catch (e) {}
        try { sock.close(); } catch (e) {}
        finish(a);
      });
    } catch (e) { finish(''); }
  });
}

async function resolveLanAddresses() {
  let list = lanCandidates();
  if (!list.length) {
    const a = await outboundAddress();
    if (a && !isLoopbackAddr(a)) list = [{ name: 'primary', address: a, score: 0 }];
  }
  return list;
}

/* ===================== السيرفر ===================== */
function localIps() {
  const out = [];
  const ifs = os.networkInterfaces();
  Object.keys(ifs).forEach(k => {
    (ifs[k] || []).forEach(i => {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    });
  });
  return out;
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { return sendJson(res, 400, { error: 'bad_url' }); }
  const p = url.pathname;

  if (p.startsWith('/api/')) {
    handleApi(req, res, url).catch(err => {
      console.error('API error:', err && err.message);
      try { sendJson(res, 500, { error: 'حصلت مشكلة في السيرفر.' }); } catch (_) {}
    });
    return;
  }
  if (p === '/' || p === '/index.html') return sendHtml(res, LANDING_HTML);
  if (p === '/m' || p === '/m/' || p === '/patient') return sendHtml(res, PATIENT_HTML);
  if (p === '/clinic' || p === '/clinic/' || p === '/dashboard') return sendHtml(res, CLINIC_HTML);
  if (p === '/display' || p === '/display/' || p === '/tv') return sendHtml(res, DISPLAY_HTML);
  if (p === '/health') return sendJson(res, 200, { ok: true, clinic: CLINIC_NAME, today: todayStr(), now: nowHM() });
  res.writeHead(302, { Location: '/' });
  res.end();
});

loadDb();

server.listen(PORT, '0.0.0.0', async () => {
  console.log('');
  console.log('  +  ' + CLINIC_NAME + ' — بروتوتايب الحجز شغال');
  console.log('  ───────────────────────────────────────────────');
  if (ON_CLOUD) {
    console.log('  شغال على استضافة (cloud) — البورت ' + PORT);
    if (PUBLIC_URL) {
      console.log('  اللينك العام:      ' + PUBLIC_URL);
      console.log('  تطبيق المريض:      ' + PUBLIC_URL + '/m');
      console.log('  شاشة العيادة:      ' + PUBLIC_URL + '/clinic   (كود ' + db.settings.pin + ')');
    } else {
      console.log('  افتح لينك الخدمة من لوحة الاستضافة + /m أو /clinic');
    }
    console.log('  البيانات: ' + DB_FILE + (process.env.DATA_DIR ? '' : '  (على السحابة الملف ده مؤقت)'));
  } else {
    const list = await resolveLanAddresses();
    const first = list.length ? list[0].address : '';
    console.log('  على الجهاز نفسه:   http://localhost:' + PORT);
    if (list.length) {
      console.log('  من الموبايل (نفس الواي فاي):');
      list.slice(0, 3).forEach((x, i) => {
        console.log('      http://' + x.address + ':' + PORT + '/m' + (i === 0 ? '   <- جرّب ده الأول' : ''));
      });
      if (list.length > 1) console.log('      (لو الأول مش فاتح، جرّب اللي بعده)');
      console.log('  شاشة العيادة:      http://' + first + ':' + PORT + '/clinic   (كود ' + db.settings.pin + ')');
    } else {
      console.log('  [!] مفيش عنوان شبكة محلي (كل الاتصالات loopback).');
      console.log('      اتأكد إن الواي فاي أو الكابل شغال، وشغّل السيرفر تاني.');
      console.log('      من الجهاز نفسه: http://localhost:' + PORT);
    }
    console.log('  ───────────────────────────────────────────────');
    console.log('  المريض يدخل برقم موبايله · العيادة بكود الدخول');
    console.log('  البيانات: ' + DB_FILE);
  }
  console.log('');
});

process.on('SIGINT', () => { try { save(); } catch (e) {} console.log('\nتم إيقاف السيرفر بأمان.'); process.exit(0); });
process.on('SIGTERM', () => { try { save(); } catch (e) {} process.exit(0); });
