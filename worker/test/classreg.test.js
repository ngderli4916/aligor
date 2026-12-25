// Run from the repo root:  node --no-warnings --test worker/test/*.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import worker from '../index.js';
import { normalizeClassPhone, CLASS_SCHEMA, buildClassNotification, adminRow, sessionLabel, priceFor } from '../classreg.js';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return { raw: db, prepare(sql) { let params = []; const st = {
    bind(...a) { params = a; return st; },
    async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: r.changes } }; },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async all() { return { results: db.prepare(sql).all(...params) }; } }; return st; } };
}
const SECRET = 'session-secret-for-tests-0123456789', TG = 'TESTTOKEN123:abcdef', CHAT = '999000111';
const makeEnv = (extra = {}) => ({ DB: makeDb(), SESSION_SECRET: SECRET, ADMIN_PASSWORD: 'adminpw-test', TELEGRAM_BOT_TOKEN: TG, TELEGRAM_CHAT_ID: CHAT, PUBLIC_BASE_URL: 'https://aligor.test', ...extra });
const BASE = 'https://aligor.test';
let calls; let tgMode;
const realFetch = globalThis.fetch;
test.beforeEach(() => { calls = []; tgMode = 'ok'; globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); if (tgMode === 'fail') return new Response('{"ok":false}', { status: 500 }); if (tgMode === 'throw') throw new Error(`network down ${TG}`); return new Response('{"ok":true}', { status: 200 }); }; });
test.after(() => { globalThis.fetch = realFetch; });

let n = 0; const key = () => `k${String(++n).padStart(4, '0')}abcdefghijklmnop`;
const base = (o = {}) => ({ name: 'Ah Test', phone: '0167871902', region: 'SELANGOR', package: 'solo_1pc', idempotency_key: key(), ...o });
async function call(env, method, path, body, headers = {}) {
  const ctx = { ps: [], waitUntil(p) { this.ps.push(p); } };
  const res = await worker.fetch(new Request(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  await Promise.all(ctx.ps); return res;
}
const register = async (env, o) => { const res = await call(env, 'POST', '/api/classregister', base(o)); return { res, json: await res.json() }; };
async function adminCookie(env) {
  const res = await call(env, 'POST', '/api/admin/login', { password: env.ADMIN_PASSWORD });
  return { cookie: res.headers.get('set-cookie').split(';')[0] };
}
const tokenOf = j => new URL(j.payment_url).searchParams.get('t');
const row = (env, id = 1) => env.DB.raw.prepare('SELECT * FROM class_registrations WHERE id=?').get(id);
const events = (env, id = 1) => env.DB.raw.prepare('SELECT event_type,actor,details FROM class_registration_events WHERE registration_id=? ORDER BY id').all(id);

test('1. phone formats normalise to 60167871902; invalid numbers are rejected', async () => {
  for (const p of ['0167871902', '60167871902', '+60167871902', '016-787 1902', '+60 16 787 1902']) assert.equal(normalizeClassPhone(p), '60167871902');
  for (const p of ['', '12345', '167871902', '0267871902', '+6591234567', 'abc', '01678719', '016787190299999']) assert.throws(() => normalizeClassPhone(p), p);
  const env = makeEnv();
  const { res, json } = await register(env, { phone: '12345' });
  assert.equal(res.status, 400); assert.ok(json.error);
  const ok = await register(env, { phone: '+60167871902' });
  assert.equal(ok.res.status, 201); assert.equal(row(env).primary_phone_normalized, '60167871902');
});

test('2. only JOHOR, SELANGOR, PENANG', async () => {
  const env = makeEnv();
  for (const region of ['SELANGOR', 'PENANG', 'penang']) assert.equal((await register(env, { region, phone: `01${Math.floor(10000000 + Math.random() * 89999999)}` })).res.status, 201);
  for (const region of ['KL', 'SABAH', 'JOHOR; DROP']) assert.equal((await register(env, { region })).res.status, 400);
});

test('3 & 4. packages: server amounts; tampered amounts are ignored; unknown package rejected', async () => {
  const env = makeEnv();
  const two = { second_name: 'Siti', second_phone: '0123456789' };
  const a = await register(env, { package: 'solo_1pc', amount: 1, final_amount: 1, discount_amount: 999 });
  const b = await register(env, { package: 'pair_1pc', ...two, phone: '0161111111', amount: 1 });
  const c = await register(env, { package: 'pair_2pc', ...two, phone: '0162222222', final_amount: 1 });
  assert.deepEqual([a.json.amount, b.json.amount, c.json.amount], [499, 599, 899]);
  const rs = env.DB.raw.prepare('SELECT package_code,original_amount,discount_amount,final_amount,participant_count,computer_count FROM class_registrations ORDER BY id').all();
  assert.deepEqual(rs.map(r => [r.original_amount, r.discount_amount, r.final_amount, r.participant_count, r.computer_count]), [[799, 300, 499, 1, 1], [1198, 599, 599, 2, 1], [1598, 699, 899, 2, 2]]);
  assert.equal((await register(env, { package: 'free' })).res.status, 400);
});

test('5. pair packages need the second person; solo ignores it', async () => {
  const env = makeEnv();
  assert.equal((await register(env, { package: 'pair_1pc' })).res.status, 400);
  assert.equal((await register(env, { package: 'pair_1pc', second_name: 'X', second_phone: '0123456789' })).res.status, 400);
  assert.equal((await register(env, { package: 'pair_1pc', second_name: 'Siti', second_phone: '123' })).res.status, 400);
  assert.equal((await register(env, { package: 'pair_1pc', second_name: 'Siti', second_phone: '0167871902' })).res.status, 400);
  assert.equal((await register(env, { package: 'pair_2pc', second_name: 'Siti', second_phone: '012-345 6789' })).res.status, 201);
  const r = row(env); assert.equal(r.second_name, 'Siti'); assert.equal(r.second_phone_normalized, '60123456789');
  const s = await register(env, { phone: '0163333333', second_name: 'Ignored', second_phone: '0124444444' });
  assert.equal(row(env, 2).second_name, null);
});

test('6. order ids AICL00001.. increment, are unique and never reused', async () => {
  const env = makeEnv();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await register(env, { phone: `016000000${i}` })).json.order_id);
  assert.deepEqual(ids, ['AICL00001', 'AICL00002', 'AICL00003', 'AICL00004', 'AICL00005']);
  // Concurrent submits
  const more = await Promise.all([6, 7, 8, 9].map(i => register(env, { phone: `01700000${i}0` })));
  assert.equal(new Set(more.map(m => m.json.order_id)).size, 4);
  // Even if the newest row were removed at the database level, the number is not handed out again.
});
test('6b. a deleted newest row never frees its AICL number', async () => {
  const env = makeEnv();
  await register(env, { phone: '0161000001' }); await register(env, { phone: '0161000002' });
  env.DB.raw.exec('DROP TRIGGER class_events_no_delete'); env.DB.raw.exec('DELETE FROM class_registration_events'); env.DB.raw.exec('DELETE FROM class_registrations WHERE id=2');
  assert.equal((await register(env, { phone: '0161000003' })).json.order_id, 'AICL00003');
});

test('7. token is unguessable; stored only as a hash; invalid tokens reveal nothing', async () => {
  const env = makeEnv();
  const { json } = await register(env, { phone: '0123450099' });
  const t = tokenOf(json);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  const r = row(env);
  assert.notEqual(r.payment_token_hash, t); assert.match(r.payment_token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(r).includes(t));
  const t2 = tokenOf((await register(env, { phone: '0162000000' })).json); assert.notEqual(t, t2);
  const good = await call(env, 'GET', `/payment?t=${t}`, undefined); const goodHtml = await good.text();
  assert.equal(good.status, 200); assert.ok(goodHtml.includes('AICL00001') && goodHtml.includes('RM499'));
  assert.ok(!goodHtml.includes('60123450099') && !goodHtml.includes('0123450099') && !goodHtml.includes('Ah Test'));
  assert.match(good.headers.get('x-robots-tag'), /noindex/); assert.ok(goodHtml.includes('name="robots" content="noindex'));
  const bad = [`/payment?t=${'A'.repeat(43)}`, '/payment?t=AICL00001', '/payment?t=', '/payment', '/payment?order=AICL00001'];
  const bodies = [];
  for (const p of bad) { const res = await call(env, 'GET', p, undefined); assert.equal(res.status, 404); bodies.push(await res.text()); }
  assert.equal(new Set(bodies).size, 1); assert.ok(!bodies[0].includes('AICL'));
});

test('8. duplicate submit protection (same key, same data in 10 minutes, tampered replay)', async () => {
  const env = makeEnv();
  const k = key();
  const r = await Promise.all([1, 2, 3].map(() => register(env, { idempotency_key: k })));
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) c FROM class_registrations').get().c, 1);
  assert.equal(new Set(r.map(x => x.json.order_id)).size, 1); assert.equal(new Set(r.map(x => tokenOf(x.json))).size, 1);
  // new key, identical details soon after (refresh)
  const again = await register(env); assert.equal(again.json.order_id, 'AICL00001');
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) c FROM class_registrations').get().c, 1);
  // same key but different data
  const clash = await register(env, { idempotency_key: k, package: 'pair_1pc', second_name: 'Siti', second_phone: '0123456789' });
  assert.equal(clash.res.status, 409);
  // bad key shape
  assert.equal((await register(env, { idempotency_key: 'x' })).res.status, 400);
  // honeypot
  const hp = await call(env, 'POST', '/api/classregister', base({ phone: '0165555555', website: 'http://spam' })); assert.equal(hp.status, 202);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) c FROM class_registrations').get().c, 1);
});

test('9. D1 rows and append-only event log', async () => {
  const env = makeEnv();
  const { json } = await register(env, { source: 'ig', utm_source: 'insta' });
  const r = row(env); assert.equal(r.payment_status, 'awaiting_payment'); assert.equal(r.registration_status, 'registered'); assert.equal(r.utm_source, 'insta');
  assert.deepEqual(events(env).map(e => e.event_type), ['registration_created', 'telegram_notification_sent']);
  assert.throws(() => env.DB.raw.exec("UPDATE class_registration_events SET actor='x'"), /append-only/);
  assert.throws(() => env.DB.raw.exec('DELETE FROM class_registration_events'), /append-only/);
  assert.ok(!JSON.stringify(events(env)).includes(tokenOf(json)));
});

test('10. Telegram success: one message, exact content, secrets only from env', async () => {
  const env = makeEnv();
  await register(env, { package: 'pair_1pc', second_name: 'Siti <b>', second_phone: '0123456789' });
  const tg = calls.filter(c => c.url.includes('api.telegram.org')); assert.equal(tg.length, 1);
  assert.ok(tg[0].url.endsWith(`/bot${TG}/sendMessage`)); assert.equal(tg[0].body.chat_id, CHAT);
  const t = tg[0].body.text;
  for (const s of ['新的 Aligor 一天课程报名', '#AICL00001', '60167871902', 'SELANGOR', '两个人 · 共用一台电脑', '2 人／1 台', 'Siti &lt;b&gt;', '60123456789', '原价：RM1198', '优惠：RM599', '应付：RM599', '场次：KL · 2027 年 1 月 16 日', '等待付款', 'https://aligor.test/4916']) assert.ok(t.includes(s), s);
  assert.ok(!t.includes('/payment') && !t.includes(TG));
  assert.equal(row(env).telegram_notification_status, 'sent');
});

test('11. Telegram failure keeps the registration; 12. retry sends once and never twice', async () => {
  const env = makeEnv(); tgMode = 'fail';
  const { res, json } = await register(env); assert.equal(res.status, 201); assert.equal(json.order_id, 'AICL00001');
  assert.equal(row(env).telegram_notification_status, 'failed');
  assert.ok(events(env).some(e => e.event_type === 'telegram_notification_failed'));
  tgMode = 'throw'; const cookie = await adminCookie(env);
  await call(env, 'POST', '/api/admin/class/1/telegram', {}, cookie);
  assert.equal(row(env).telegram_notification_status, 'failed');
  assert.ok(!JSON.stringify(events(env)).includes(TG), 'token redacted from events');
  tgMode = 'ok'; const sent0 = calls.length;
  const [a, b] = await Promise.all([call(env, 'POST', '/api/admin/class/1/telegram', {}, cookie), call(env, 'POST', '/api/admin/class/1/telegram', {}, cookie)]);
  assert.equal(calls.length - sent0, 1, 'exactly one Telegram message');
  assert.equal(row(env).telegram_notification_status, 'sent');
  const again = await (await call(env, 'POST', '/api/admin/class/1/telegram', {}, cookie)).json(); assert.equal(again.result, 'already_handled');
  assert.equal(calls.length - sent0, 1);
  // a re-submit of the same registration does not notify again
  await register(env, { idempotency_key: row(env).idempotency_key }); assert.equal(calls.length - sent0, 1);
});
test('11b. missing Telegram config is recorded as skipped and can be retried later', async () => {
  const env = makeEnv({ TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined });
  assert.equal((await register(env)).res.status, 201); assert.equal(row(env).telegram_notification_status, 'skipped');
  env.TELEGRAM_BOT_TOKEN = TG; env.TELEGRAM_CHAT_ID = CHAT; const cookie = await adminCookie(env);
  await call(env, 'POST', '/api/admin/class/1/telegram', {}, cookie); assert.equal(row(env).telegram_notification_status, 'sent');
});

test('13. admin: auth required; list, search, filters, CSV, events; no token leaks', async () => {
  const env = makeEnv();
  await register(env, { name: 'Alice', phone: '0161111111', region: 'SELANGOR' });
  await register(env, { name: '=HYPERLINK("x")', phone: '0162222222', region: 'PENANG', package: 'pair_2pc', second_name: 'Bob', second_phone: '0123456789' });
  assert.equal((await call(env, 'GET', '/api/admin/class', undefined)).status, 401);
  assert.equal((await call(env, 'GET', '/api/admin/class/export.csv', undefined)).status, 401);
  assert.equal((await call(env, 'POST', '/api/admin/class/1/confirm', { confirm: true })).status, 401);
  const cookie = await adminCookie(env);
  const q = async s => (await (await call(env, 'GET', `/api/admin/class${s}`, undefined, cookie)).json());
  assert.equal((await q('')).registrations.length, 2);
  assert.deepEqual((await q('?region=PENANG')).registrations.map(r => r.public_order_id), ['AICL00002']);
  assert.deepEqual((await q('?package=solo_1pc')).registrations.map(r => r.public_order_id), ['AICL00001']);
  assert.deepEqual((await q('?q=AICL00002')).registrations.map(r => r.public_order_id), ['AICL00002']);
  assert.deepEqual((await q('?q=Alice')).registrations.map(r => r.public_order_id), ['AICL00001']);
  assert.deepEqual((await q('?q=0162222222')).registrations.map(r => r.public_order_id), ['AICL00002']);
  assert.deepEqual((await q('?q=Bob')).registrations.map(r => r.public_order_id), ['AICL00002']);
  assert.equal((await q('?status=payment_confirmed')).registrations.length, 0);
  const all = JSON.stringify(await q('')); assert.ok(!all.includes('payment_token_hash') && !all.includes('idempotency_key'));
  const csv = await (await call(env, 'GET', '/api/admin/class/export.csv', undefined, cookie)).text();
  assert.ok(csv.includes('AICL00001') && csv.includes('60161111111') && csv.includes('899'));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), 'formula injection neutralised');
  assert.ok(!/[0-9a-f]{64}/.test(csv));
  const ev = await (await call(env, 'GET', '/api/admin/class/1/events', undefined, cookie)).json(); assert.equal(ev.events[0].event_type, 'registration_created');
  const notes = await call(env, 'POST', '/api/admin/class/1/notes', { notes: 'WhatsApp 过了' }, cookie); assert.equal(notes.status, 200);
  assert.equal((await q('?q=AICL00001')).registrations[0].admin_notes, 'WhatsApp 过了');
});

test('14/15. "我已完成付款" -> payment_submitted (no reference needed); only the admin confirms', async () => {
  const env = makeEnv();
  const { json } = await register(env); const t = tokenOf(json);
  const sub = async (body, tok = t) => call(env, 'POST', '/api/payment/submit', { t: tok, ...body });
  assert.equal((await sub({}, 'A'.repeat(43))).status, 404);
  assert.equal((await sub({ reference: '<script>x</script>' })).status, 400);
  assert.equal((await sub({})).status, 200);
  let r = row(env); assert.equal(r.payment_status, 'payment_submitted'); assert.equal(r.payment_reference, null); assert.equal(r.payment_confirmed_at, null);
  assert.equal((await sub({})).status, 200);
  assert.equal(events(env).filter(e => e.event_type === 'payment_submitted').length, 1, 'pressing twice is one event');
  for (const body of [{ payment_status: 'payment_confirmed' }, { status: 'payment_confirmed', confirmed: true }]) await sub(body);
  assert.equal(row(env).payment_status, 'payment_submitted');
  assert.equal((await call(env, 'POST', '/api/admin/class/1/confirm', { confirm: true })).status, 401);
  const page = await (await call(env, 'GET', `/payment?t=${t}`, undefined)).text();
  assert.ok(page.includes('已收到你的付款通知') && page.includes('提交付款资料不代表付款已经确认。我们核对到账后会再通知你。') && !page.includes('付款已由 Aligor 核对确认'));
  assert.ok(!page.includes('id="ref"'), 'no reference input');
  assert.ok(page.includes('Maybank') && page.includes('5512 0352 7689') && page.includes('NILI RESOURCES'), 'bank transfer details');
  const wa = page.match(/https:\/\/wa\.me\/60167871902\?text=[^"]+/); assert.ok(wa, 'WhatsApp link to Adrian');
  const text = decodeURIComponent(wa[0].split('text=')[1].replace(/&amp;/g, '&')); assert.ok(text.includes('AICL00001') && text.includes('RM499'));
  const { cookie: _ } = {}; const cookie = await adminCookie(env);
  assert.equal((await call(env, 'POST', '/api/admin/class/1/confirm', {}, cookie)).status, 400, 'needs confirm:true');
  assert.equal(row(env).payment_status, 'payment_submitted');
  assert.equal((await call(env, 'POST', '/api/admin/class/1/confirm', { confirm: true }, cookie)).status, 200);
  r = row(env); assert.equal(r.payment_status, 'payment_confirmed'); assert.ok(r.payment_confirmed_at);
  const ev = events(env).find(e => e.event_type === 'payment_confirmed'); assert.equal(ev.actor, 'admin'); assert.match(ev.details, /before=payment_submitted after=payment_confirmed/);
  assert.equal((await call(env, 'POST', '/api/admin/class/1/confirm', { confirm: true }, cookie)).status, 409, 'cannot confirm twice');
  assert.equal((await sub({ reference: 'NEWREF99' })).status, 200); assert.equal(row(env).payment_status, 'payment_confirmed', 'customer cannot change a confirmed payment');
  assert.ok((await (await call(env, 'GET', `/payment?t=${t}`, undefined)).text()).includes('付款已由 Aligor 核对确认'));
});

test('14b. reject lets the customer resubmit; cancel kills the payment link', async () => {
  const env = makeEnv(); const cookie = await adminCookie(env);
  const { json } = await register(env); const t = tokenOf(json);
  assert.equal((await call(env, 'POST', '/api/admin/class/1/reject', { confirm: true }, cookie)).status, 409, 'nothing submitted yet');
  await call(env, 'POST', '/api/payment/submit', { t, reference: 'WRONG-111' });
  assert.equal((await call(env, 'POST', '/api/admin/class/1/reject', { confirm: true }, cookie)).status, 200); assert.equal(row(env).payment_status, 'payment_rejected');
  assert.equal((await call(env, 'POST', '/api/payment/submit', { t, reference: 'RIGHT-222' })).status, 200); assert.equal(row(env).payment_status, 'payment_submitted');
  assert.equal((await call(env, 'POST', '/api/admin/class/1/cancel', { confirm: true }, cookie)).status, 200);
  assert.equal(row(env).payment_status, 'cancelled'); assert.equal(row(env).registration_status, 'cancelled');
  assert.equal((await call(env, 'GET', `/payment?t=${t}`, undefined)).status, 404);
  assert.equal((await call(env, 'POST', '/api/payment/submit', { t, reference: 'RIGHT-333' })).status, 404);
  assert.deepEqual(events(env).filter(e => /reject|cancel/.test(e.event_type)).map(e => e.event_type), ['payment_rejected', 'registration_cancelled']);
});

test('16. the QR asset is a real, sizeable JPEG and the payment page references the local copy', async () => {
  const jpg = fs.readFileSync(new URL('../../assets/payment/duitnow-nili-resources.jpg', import.meta.url));
  assert.equal(jpg[0], 0xff); assert.equal(jpg[1], 0xd8); assert.ok(jpg.length > 50000);
  const env = makeEnv(); const { json } = await register(env);
  const page = await (await call(env, 'GET', `/payment?t=${tokenOf(json)}`, undefined)).text();
  assert.ok(page.includes('src="/assets/payment/duitnow-nili-resources.jpg"') && page.includes('NILI RESOURCES') && !/Downloads|https?:\/\/[^"' ]*\.jpg/.test(page));
  assert.ok(!page.includes(TG) && !page.includes(SECRET));
});

test('18. registration page, old /register, admin, health still work; migrations are idempotent', async () => {
  const env = makeEnv();
  const reg = await call(env, 'GET', '/classregister', undefined); const h = await reg.text();
  assert.equal(reg.status, 200); assert.ok(h.includes('RM499') && h.includes('RM899'));
  assert.ok(!h.includes('pair_1pc') && !h.includes('两个人 · 共用一台电脑') && !h.includes('DOUBLE · SHARE') && !h.includes('RM599'), 'shared-computer couple package is not publicly advertised');
  assert.ok(h.includes('solo_1pc') && h.includes('pair_2pc'), 'solo and two-computer packages remain public');
  assert.ok(!/SpiderMan|Hermes|Demo|DEMO/.test(h)); assert.ok(!h.includes('qr') || !h.includes('duitnow-nili'), 'no QR before submit');
  assert.equal((await call(env, 'GET', '/register', undefined)).status, 200);
  assert.equal((await call(env, 'GET', '/4916', undefined)).status, 200);
  assert.equal((await call(env, 'GET', '/health', undefined)).status, 200);
  const cookie = await adminCookie(env); const admin = await (await call(env, 'GET', '/4916', undefined, cookie)).text();
  assert.ok(admin.includes('一天课程报名') && admin.includes('免费 Preview 报名') && admin.includes('确认付款成功'));
  assert.equal((await call(env, 'GET', '/api/admin/leads', undefined, cookie)).status, 200);
  for (const s of CLASS_SCHEMA) env.DB.raw.exec(s);
  const sql = fs.readFileSync(new URL('../migrations/0002_class_registrations.sql', import.meta.url), 'utf8');
  const fresh = new DatabaseSync(':memory:'); fresh.exec(sql); fresh.exec(sql);
  assert.equal(fresh.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('class_registrations','class_registration_events')").get().c, 2);
  // old lead flow untouched
  const lead = await call(env, 'POST', '/api/leads', { name: 'Old Lead', phone: '0161234567', batch: 'PREVIEW-0105', course: '免费 AI Preview · 1 月 5 日（星期二）8 PM – 9:30 PM', used_ai_agent: '有', company: 'Old Co', job_role: '员工', consent: true });
  assert.equal(lead.status, 201); assert.match((await lead.json()).lead_id, /^AIPR\d{5}$/);
});

test('19. countdown: before the deadline the discount applies and the page shows a real countdown', async () => {
  const env = makeEnv({ PROMO_ENDS_AT: new Date(Date.now() + 3600e3).toISOString() });
  const page = await (await call(env, 'GET', '/classregister', undefined)).text();
  assert.ok(page.includes('id="promo"') && page.includes('今晚报名倒计时 · 至 12AM') && page.includes('<del>RM799</del>'));
  assert.ok(page.includes('class="deal"') && !page.includes('今天省') && !page.includes('省 RM') && !page.includes('过了今天，要付') && page.includes('平均每人 RM449.5') && page.includes('id="submit2"') && page.includes('锁定今天的折扣价'));
  assert.ok(page.indexOf('class="deal"') > page.indexOf('选择上课方式') && page.indexOf('class="deal"') < page.indexOf('id="packages"'), 'deal sits inside the package step, above the packages');
  const { json } = await register(env, { package: 'pair_2pc', second_name: 'Siti', second_phone: '0123456789' });
  assert.equal(json.amount, 899); assert.equal(row(env).original_amount, 1598); assert.equal(row(env).discount_amount, 699);
});

test('20. at midnight new orders switch to original prices and existing orders are unchanged', async () => {
  const boundary = { PROMO_ENDS_AT: '2026-12-12T00:00:00+08:00' };
  const midnight = Date.parse(boundary.PROMO_ENDS_AT);
  for (const [code, discount, original] of [['solo_1pc',499,799],['pair_1pc',599,1198],['pair_2pc',899,1598]]) {
    assert.equal(priceFor(boundary, code, midnight - 1).final, discount);
    assert.deepEqual(priceFor(boundary, code, midnight), { original, discount: 0, final: original });
  }
  const env = makeEnv({ PROMO_ENDS_AT: new Date(Date.now() + 3600e3).toISOString(), SHOPIFY_DOMAIN: 'shop.test.myshopify.com', SHOPIFY_STOREFRONT_TOKEN: 'sf-public-token' });
  const old = await register(env, { phone: '0162000002' });
  assert.equal(old.json.amount, 499);
  env.PROMO_ENDS_AT = new Date(Date.now() - 1000).toISOString();
  const page = await (await call(env, 'GET', '/classregister', undefined)).text();
  assert.doesNotMatch(page, /id="promo"|class="deal"|<del>|锁定今天的折扣价|RM499|RM899/);
  assert.match(page, /RM799/);
  assert.match(page, /RM1598/);
  const a = await register(env, { amount: 499, final_amount: 499 }); assert.equal(a.json.amount, 799);
  const b = await register(env, { phone: '0162000001', session: 'KL-0116', package: 'pair_2pc', second_name: 'Siti', second_phone: '0123456789' }); assert.equal(b.json.amount, 1598);
  const r = row(env, 3); assert.deepEqual([r.original_amount, r.discount_amount, r.final_amount], [1598, 0, 1598]);
  const payment = async j => (await call(env, 'GET', `/payment?t=${tokenOf(j)}`, undefined)).text();
  assert.match(await payment(a.json), /class="amount">RM799/);
  assert.doesNotMatch(await payment(a.json), /id="cardbtn"|RM499/);
  assert.match(await payment(old.json), /class="amount">RM499/);
  assert.match(await payment(old.json), /id="cardbtn"/);
  const retry = await register(env, { phone: '0162000002', idempotency_key: row(env).idempotency_key });
  assert.equal(retry.json.order_id, old.json.order_id);
  assert.equal(retry.json.amount, 499);
});

test('21. countdown: no PROMO_ENDS_AT means no countdown and the discount stays', async () => {
  const env = makeEnv();
  const page = await (await call(env, 'GET', '/classregister', undefined)).text();
  assert.ok(!page.includes('id="promo"') && !page.includes('已经结束'));
  assert.equal((await register(env)).json.amount, 499);
});

test('22. registration page shows the class date and place', async () => {
  const page = await (await call(makeEnv(), 'GET', '/classregister', undefined)).text();
  assert.deepEqual([...page.matchAll(/data-session="([A-Z]+-\d+)"/g)].map(m => m[1]), ['KL-0116']);
  assert.doesNotMatch(page, /12 月 (5|13) 日|KL-1205|JB-1213|11 月 29 日|两个日期|Cheras|Seri Kembangan/);
  const closed = page.match(/<div class="package session is-closed" id="closedJb">([\s\S]*?)<\/div>/)?.[1];
  assert.match(closed, /12 月 27 日（星期天）/);
  assert.match(closed, /已经截止报名/);
  assert.doesNotMatch(closed, /<(?:input|button|a)\b|tabindex|data-session/);
  assert.doesNotMatch(page, /name="session" value="JB-1227"/);
  assert.match(page, /2027 年 1 月 16 日（星期六）<\/h3><span class="original">9AM–6PM · 吉隆坡（具体地点待公布）/);
  assert.ok(page.includes('.package.session .tag{font:900 22px/1'), 'JB and KL labels use the larger city style');
});

test('card payment: Shopify button is locked to the order\'s own package, and only when configured', async () => {
  const VAR = { solo_1pc: '67936821674207', pair_1pc: '67936821706975', pair_2pc: '67936821739743' };
  const SHOP = { SHOPIFY_DOMAIN: 'shop.test.myshopify.com', SHOPIFY_STOREFRONT_TOKEN: 'sf-public-token' };
  // not configured: no card block, default strict CSP
  const off = makeEnv(); const a = await register(off, { package: 'pair_1pc', second_name: 'Ah Two', second_phone: '0123456789' });
  const offRes = await call(off, 'GET', `/payment?t=${tokenOf(a.json)}`, undefined); const offHtml = await offRes.text();
  assert.ok(!offHtml.includes('id="cardpay"') && !offHtml.includes('shopifycdn'));
  assert.ok(!offRes.headers.get('content-security-policy').includes('shopifycdn'));
  // configured: each package only ever carries its own variant
  for (const [code, id] of Object.entries(VAR)) {
    const env = makeEnv(SHOP); const r = await register(env, { package: code, ...(code === 'solo_1pc' ? {} : { second_name: 'Ah Two', second_phone: '0123456789' }) });
    const res = await call(env, 'GET', `/payment?t=${tokenOf(r.json)}`, undefined); const page = await res.text();
    assert.ok(page.includes('id="cardbtn"') && page.includes(`"variant":"${id}"`), code);
    for (const other of Object.values(VAR).filter(x => x !== id)) assert.ok(!page.includes(other), `${code} must not mention ${other}`);
    assert.ok(page.includes(`"order":"${r.json.order_id}"`) && page.includes(`"amount":${r.json.amount}`));
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp.includes('https://sdks.shopifycdn.com') && csp.includes('https://shop.test.myshopify.com') && csp.includes("frame-ancestors 'none'"));
    assert.ok(page.includes('id="copy"'), 'bank transfer / QR stay available');
  }
  // other pages keep the strict CSP
  const reg = await call(makeEnv(SHOP), 'GET', '/classregister', undefined);
  assert.ok(!reg.headers.get('content-security-policy').includes('shopifycdn'));
});

test('card payment: no card button once the order is confirmed', async () => {
  const env = makeEnv({ SHOPIFY_DOMAIN: 'shop.test.myshopify.com', SHOPIFY_STOREFRONT_TOKEN: 'sf-public-token' });
  const r = await register(env, { package: 'solo_1pc' }); const t = tokenOf(r.json);
  env.DB.raw.prepare("UPDATE class_registrations SET payment_status='payment_confirmed' WHERE id=1").run();
  assert.ok(!(await (await call(env, 'GET', `/payment?t=${t}`, undefined)).text()).includes('cardbtn'));
});

test('legacy payload without a date or region cannot register for closed JB', async () => {
  const env = makeEnv(); const { region, ...noRegion } = base();
  const res = await call(env, 'POST', '/api/classregister', noRegion);
  assert.equal(res.status, 400); assert.match(await res.text(), /12 月 27 日新山场已截止报名/); assert.equal(row(env), undefined);
  const page = await (await call(env, 'GET', '/classregister', undefined)).text();
  assert.ok(!page.includes('id="region"') && !page.includes('上课地区') && !page.includes('请选择上课地区') && !page.includes('电话、地区'));
});

test('JB-1227 rejects signup and retains its historical label; KL-0116 accepts signup', async () => {
  const env = makeEnv();
  const res = await call(env, 'POST', '/api/classregister', base({ region: undefined, session: 'JB-1227' }));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /12 月 27 日新山场已截止报名/);
  assert.equal(sessionLabel('JOHOR', 'JB-1227'), 'JB · 12 月 27 日（星期天）· Skudai, Johor');
  const kl = await call(env, 'POST', '/api/classregister', base({ region: undefined, session: 'KL-0116', phone: '0171234567' }));
  assert.equal(kl.status, 201);
  const klBody = await kl.json();
  assert.equal(klBody.amount, 499);
  assert.equal(row(env).region, 'SELANGOR');
  assert.equal(row(env).session_code, 'KL-0116');
  assert.match(buildClassNotification(row(env), env), /场次：KL · 2027 年 1 月 16 日（星期六）/);
  assert.equal(adminRow(row(env)).session_label, 'KL · 2027 年 1 月 16 日（星期六）· 吉隆坡（具体地点待公布）');
  for (const session of ['JB-1213', 'KL-1205']) {
    const rejected = await call(env, 'POST', '/api/classregister', base({ phone: '0161234567', session }));
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /请选择上课场次/);
  }
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM class_registrations').get().n, 1);
  assert.equal(sessionLabel('JOHOR','JB-1213'), 'JB · 12 月 13 日（星期天）· Skudai, Johor');
  assert.equal(sessionLabel('SELANGOR','KL-1205'), 'KL · 12 月 5 日（星期六）· Cosmic Dao Mastery（Seri Kembangan）');
  assert.equal(sessionLabel('SELANGOR','KL-1129'), 'KL · 11 月 29 日（星期天）· Kuala Lumpur（Cheras）');
  assert.equal((await call(env,'POST','/api/classregister',base({phone:'0168888888',session:'KL-1129'}))).status,400);
  assert.equal((await call(env, 'POST', '/api/classregister', base({ phone: '0169999999', session: 'JB-0101' }))).status, 400);
});

test('old pages that send only region get that region\'s first session; old rows without a session still get a label', async () => {
  const env = makeEnv();
  assert.equal((await register(env, { region: 'JOHOR' })).res.status, 400);
  assert.equal((await register(env, { region: 'SELANGOR' })).res.status, 201);
  assert.equal(row(env).session_code, 'KL-0116');
  assert.equal(sessionLabel('JOHOR', null), 'JB · 12 月 13 日（星期天）· Skudai, Johor');
  assert.equal(sessionLabel('PENANG', null), 'PENANG');
});
