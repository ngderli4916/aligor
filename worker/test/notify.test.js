// Run from the repo root:  node --test worker/test/
// Every fetch is mocked. Any request that is not the mocked Telegram API throws, so nothing real can be sent.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import worker from '../index.js';
import { buildLeadNotification, buildCustomerMessage, formatMalaysiaTime, groupLinkState, leadCode, parseLeadCode } from '../notify.js';

const COURSE_1 = '免费 AI Preview · 12 月 16 日（星期三）8 PM – 9:30 PM';
const COURSE_2 = '免费 AI Preview · 12 月 16 日（星期三）8 PM – 9:30 PM';
const GROUP = 'https://chat.whatsapp.com/TESTGROUP123?s=cl&p=i';
const realFetch = globalThis.fetch;
let telegramCalls;

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args; return stmt; },
        async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: r.changes } }; },
        async first() { return db.prepare(sql).get(...params) ?? null; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
      };
      return stmt;
    },
  };
}

function installFetch(handler) {
  telegramCalls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (!target.startsWith('https://api.telegram.org/bot')) throw new Error(`UNMOCKED fetch blocked: ${target}`);
    const body = JSON.parse(init.body);
    telegramCalls.push({ url: target, method: target.split('/').pop(), body });
    return handler ? handler(target, body) : new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}

beforeEach(() => installFetch());
afterEach(() => { globalThis.fetch = realFetch; });

const makeEnv = (extra = {}) => ({
  DB: makeDb(),
  TELEGRAM_BOT_TOKEN: 'TEST_BOT_TOKEN_123',
  TELEGRAM_CHAT_ID: '111',
  TELEGRAM_WEBHOOK_SECRET: 'webhook-secret-xyz',
  WHATSAPP_NUMBER: '60167871902',
  WHATSAPP_GROUP_URL: GROUP,
  PUBLIC_BASE_URL: 'https://aligor.aligor.workers.dev',
  SESSION_SECRET: 'session-secret-for-tests-0123456789',
  ADMIN_PASSWORD: 'test-admin-pass',
  ...extra,
});
const makeCtx = () => ({ promises: [], waitUntil(p) { this.promises.push(p); } });
const settle = ctx => Promise.all(ctx.promises);

const payload = (extra = {}) => ({
  name: 'Siti Aminah', phone: '012-345 6789', batch: 'PREVIEW-1216', course: COURSE_1,
  used_ai_agent: '有，曾经试过', ai_tools: ['ChatGPT', 'Claude'], ai_tools_other: 'Gemini',
  company: 'Aminah Bakery', job_role: '老板／创办人', industry: '餐饮', location: 'Selangor', heard_from: '朋友介绍', referrer_name: 'Ali', goal: '想自动回复顾客', consent: true, ...extra,
});
async function submit(env, ctx, data) {
  return worker.fetch(new Request('https://aligor.aligor.workers.dev/api/leads', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  }), env, ctx);
}
const rows = (env, sql, ...args) => env.DB.raw.prepare(sql).all(...args);
const decodeWa = url => decodeURIComponent(new URL(url).searchParams.get('text'));

test('1. valid registration is written to D1 and logged', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const res = await submit(env, ctx, payload()); await settle(ctx);
  assert.equal(res.status, 201);
  const lead = rows(env, 'SELECT * FROM leads')[0];
  assert.equal(lead.phone_e164, '60123456789');
  assert.equal(lead.course, COURSE_1);
  assert.equal(lead.status, 'new');
  assert.ok(rows(env, "SELECT * FROM lead_events WHERE event_type='submitted'").length === 1);
});

test('2. invalid phone number is rejected and nothing is saved or sent', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const res = await submit(env, ctx, payload({ phone: '12345' })); await settle(ctx);
  assert.equal(res.status, 400);
  assert.equal(rows(env, 'SELECT * FROM leads').length, 0);
  assert.equal(telegramCalls.length, 0);
});

test('3. registration without WhatsApp consent is rejected', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const res = await submit(env, ctx, payload({ consent: false })); await settle(ctx);
  assert.equal(res.status, 400);
  assert.equal(rows(env, 'SELECT * FROM leads').length, 0);
  assert.equal(telegramCalls.length, 0);
});

test('4. Telegram payload is the compact message with the unmasked number', async () => {
  const env = makeEnv(), ctx = makeCtx();
  await submit(env, ctx, payload()); await settle(ctx);
  assert.equal(telegramCalls.length, 1);
  const call = telegramCalls[0];
  assert.equal(call.method, 'sendMessage');
  assert.equal(call.body.chat_id, '111');
  assert.equal(call.body.parse_mode, 'HTML');
  const lead = rows(env, 'SELECT * FROM leads')[0];
  const expected = [
    '🔔 新报名｜免费AI Preview',
    `报名ID：#${leadCode(lead.id)}`,
    '姓名：Siti Aminah',
    'WhatsApp：60123456789',
    `课程／场次：${COURSE_1}`,
    '批次：PREVIEW-1216',
    '所在地点：Selangor',
    '从哪里知道：朋友介绍（介绍人：Ali）',
    '公司：Aminah Bakery',
    '职位：老板／创办人',
    '行业：餐饮',
    '用过AI Agent：有，曾经试过',
    '目前使用的AI工具：ChatGPT, Claude、Gemini',
    '想让AI解决的问题：想自动回复顾客',
    `报名时间：${formatMalaysiaTime(lead.created_at)}`,
  ].join('\n');
  assert.equal(call.body.text, expected);
  assert.ok(!JSON.stringify(call.body).includes('TEST_BOT_TOKEN_123'), 'token must not be in the payload body');
});

test('4b. empty optional fields show 未填写 and time is Malaysia UTC+8', () => {
  assert.equal(formatMalaysiaTime('2026-10-06T13:05:00.000Z'), '2026-10-06 21:05（马来西亚时间 UTC+8）');
  assert.equal(formatMalaysiaTime('2026-10-06T17:30:00.000Z'), '2026-10-07 01:30（马来西亚时间 UTC+8）');
  const lead = { id: 5, name: 'Ali', phone_e164: '60111111111', course: COURSE_2, batch: 'PREVIEW-1014', created_at: '2026-10-06T13:05:00.000Z' };
  const { text } = buildLeadNotification(lead, makeEnv());
  for (const label of ['公司：未填写', '行业：未填写', '用过AI Agent：未填写', '目前使用的AI工具：未填写', '想让AI解决的问题：未填写']) assert.ok(text.includes(label), label);
});

test('5. the notification has no extras: no reply block, no buttons, no group warning', async () => {
  for (const group of [GROUP, undefined]) {
    installFetch();
    const env = makeEnv({ WHATSAPP_GROUP_URL: group }), ctx = makeCtx();
    await submit(env, ctx, payload()); await settle(ctx);
    const body = telegramCalls[0].body;
    assert.equal(body.reply_markup, undefined);
    for (const unwanted of ['<pre>', 'WhatsApp回复', 'Group', 'chat.whatsapp.com', '打开']) assert.ok(!body.text.includes(unwanted), unwanted);
    assert.ok(body.text.length < 1000);
  }
});

test('6. lead ids run on as AIPR00003, AIPR00004 and can be searched', async () => {
  assert.equal(leadCode(3), 'AIPR00003');
  assert.equal(leadCode(4), 'AIPR00004');
  assert.equal(leadCode(12345), 'AIPR12345');
  assert.equal(leadCode(100000), 'AIPR100000');
  for (const input of ['AIPR00003', '#AIPR00003', 'aipr3', '3']) assert.equal(parseLeadCode(input), 3);
  assert.equal(parseLeadCode('hello'), null);

  const env = makeEnv(), ctx = makeCtx();
  // start the sequence at 3 like production, then check the next one
  env.DB.raw.exec("INSERT INTO sqlite_sequence(name,seq) VALUES('leads',2)");
  await submit(env, ctx, payload({ phone: '0111110003' })); await submit(env, ctx, payload({ phone: '0111110004' })); await settle(ctx);
  assert.ok(telegramCalls[0].body.text.includes('报名ID：#AIPR00003'));
  assert.ok(telegramCalls[1].body.text.includes('报名ID：#AIPR00004'));

  const login = await worker.fetch(new Request('https://aligor.aligor.workers.dev/api/admin/login', { method: 'POST', body: new URLSearchParams({ password: 'test-admin-pass' }) }), env, makeCtx());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const ask = async path => (await worker.fetch(new Request(`https://aligor.aligor.workers.dev${path}`, { headers: { cookie } }), env, makeCtx())).json();
  const found = await ask('/api/admin/leads?q=%23AIPR00004');
  assert.deepEqual(found.leads.map(x => x.code), ['AIPR00004']);
  const all = await ask('/api/admin/leads');
  assert.deepEqual(all.leads.map(x => x.code).sort(), ['AIPR00003', 'AIPR00004']);
  const csv = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/api/admin/export.csv', { headers: { cookie } }), env, makeCtx())).text();
  assert.ok(csv.includes('AIPR00003') && csv.replace(/^\ufeff/, '').split('\n')[0].startsWith('code,'));
});

test('7. special characters are escaped for Telegram HTML', async () => {
  const env = makeEnv(), ctx = makeCtx();
  await submit(env, ctx, payload({ name: 'A<b>li & "Co" \'x\'', company: '<script>alert(1)</script>', goal: 'a < b && c > d' })); await settle(ctx);
  const text = telegramCalls[0].body.text;
  assert.ok(!text.includes('<script>') && !text.includes('<b>li'));
  assert.ok(text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(text.includes('A&lt;b&gt;li &amp; &quot;Co&quot; &#39;x&#39;'));
  assert.ok(text.includes('a &lt; b &amp;&amp; c &gt; d'));
  const stripped = text.replace(/<\/?pre>/g, '');
  assert.ok(!/<[^>]+>/.test(stripped), 'only the pre tags may remain as raw HTML');
});

test('8. missing Telegram config does not block the registration', async () => {
  const env = makeEnv({ TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined }), ctx = makeCtx();
  const res = await submit(env, ctx, payload()); await settle(ctx);
  assert.equal(res.status, 201);
  assert.equal(telegramCalls.length, 0);
  assert.equal(rows(env, 'SELECT * FROM leads').length, 1);
  assert.equal(rows(env, "SELECT * FROM lead_events WHERE event_type='telegram_skipped'").length, 1);
});

test('9. Telegram failure keeps the registration and logs the error without the token', async () => {
  for (const handler of [
    () => { throw new Error('network down TEST_BOT_TOKEN_123'); },
    () => new Response('{"ok":false,"description":"Bad Request"}', { status: 400 }),
  ]) {
    installFetch(handler);
    const env = makeEnv(), ctx = makeCtx();
    const res = await submit(env, ctx, payload()); await settle(ctx);
    assert.equal(res.status, 201);
    assert.equal(rows(env, 'SELECT * FROM leads').length, 1);
    const failed = rows(env, "SELECT * FROM lead_events WHERE event_type='telegram_failed'");
    assert.equal(failed.length, 1);
    assert.ok(!failed[0].details.includes('TEST_BOT_TOKEN_123'));
    // the customer can retry safely: the same phone and batch updates the row instead of duplicating it
    await submit(env, makeCtx(), payload()).then(r => assert.equal(r.status, 201));
    assert.equal(rows(env, 'SELECT * FROM leads').length, 1);
  }
});

test('9b. works without ctx.waitUntil too', async () => {
  const env = makeEnv();
  const res = await submit(env, undefined, payload());
  assert.equal(res.status, 201);
  assert.equal(telegramCalls.length, 1);
});

test('10. the customer reply (admin WhatsApp button) never contains an empty or wrong group link', async () => {
  const lead = { name: 'Siti', course: COURSE_1 };
  for (const value of [undefined, '', 'not a url']) {
    const message = buildCustomerMessage(lead, { WHATSAPP_GROUP_URL: value });
    assert.ok(!message.includes('Group') && !message.includes('undefined') && !message.includes('null'));
    assert.ok(message.includes('已经成功了') && message.endsWith('到时见。'));
  }
  const withGroup = buildCustomerMessage(lead, { WHATSAPP_GROUP_URL: GROUP });
  assert.ok(withGroup.includes(`：\n${GROUP}\n\n到时见。`));
  assert.equal(groupLinkState({ WHATSAPP_GROUP_URL: GROUP }).state, 'ok');
  assert.equal(groupLinkState({}).state, 'missing');
  assert.equal(groupLinkState({ WHATSAPP_GROUP_URL: 'x' }).state, 'invalid');
});

async function webhook(env, update, secret = env.TELEGRAM_WEBHOOK_SECRET) {
  return worker.fetch(new Request('https://aligor.aligor.workers.dev/telegram/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify(update),
  }), env, makeCtx());
}
const callback = (chatId, data) => ({ callback_query: { id: 'cb1', data, message: { chat: { id: chatId } } } });

test('11. status buttons update D1 and write lead events; secret and chat id are enforced', async () => {
  const env = makeEnv(), ctx = makeCtx();
  await submit(env, ctx, payload()); await settle(ctx);
  const lead = rows(env, 'SELECT * FROM leads')[0];
  telegramCalls.length = 0;

  assert.equal((await webhook(env, callback(111, `status:${lead.id}:contacted`), 'wrong-secret')).status, 401);
  assert.equal(rows(env, 'SELECT status FROM leads')[0].status, 'new');
  await webhook(env, callback(999, `status:${lead.id}:contacted`));
  assert.equal(rows(env, 'SELECT status FROM leads')[0].status, 'new', 'other chats are ignored');

  assert.equal((await webhook(env, callback(111, `status:${lead.id}:contacted`))).status, 200);
  let row = rows(env, 'SELECT * FROM leads')[0];
  assert.equal(row.status, 'contacted'); assert.ok(row.last_contacted_at);
  assert.equal((await webhook(env, callback(111, `status:${lead.id}:registered`))).status, 200);
  assert.equal(rows(env, 'SELECT status FROM leads')[0].status, 'registered');
  const events = rows(env, "SELECT * FROM lead_events WHERE event_type='updated' ORDER BY id");
  assert.deepEqual(events.map(e => [e.actor, e.details]), [['telegram', 'status=contacted'], ['telegram', 'status=registered']]);
  assert.ok(telegramCalls.every(c => c.method === 'answerCallbackQuery'));

  await webhook(env, callback(111, `status:${lead.id}:hacked`));
  assert.equal(rows(env, 'SELECT status FROM leads')[0].status, 'registered', 'unknown statuses are ignored');
});

test('12. the mocked fetch blocks every non-Telegram host', async () => {
  await assert.rejects(() => fetch('https://wa.me/60123456789'), /UNMOCKED/);
  await assert.rejects(() => fetch('https://example.com'), /UNMOCKED/);
  const env = makeEnv(), ctx = makeCtx();
  await submit(env, ctx, payload()); await settle(ctx);
  assert.ok(telegramCalls.every(c => c.url === 'https://api.telegram.org/botTEST_BOT_TOKEN_123/sendMessage'));
});

test('13. a duplicate submit is labelled and does not create a second row', async () => {
  const env = makeEnv(), ctx = makeCtx();
  await submit(env, ctx, payload()); await submit(env, ctx, payload({ goal: '更新后的问题' })); await settle(ctx);
  assert.equal(rows(env, 'SELECT * FROM leads').length, 1);
  assert.equal(rows(env, "SELECT * FROM lead_events WHERE event_type='resubmitted'").length, 1);
  assert.ok(telegramCalls[1].body.text.startsWith('🔁 重复提交｜免费AI Preview'));
});

test('14. very long answers stay under the Telegram message limit', () => {
  const lead = { id: 9, name: '长'.repeat(80), phone_e164: '60123456789', course: COURSE_1, batch: 'B', goal: '字'.repeat(800), company: '公'.repeat(100), created_at: '2026-10-06T13:05:00.000Z' };
  assert.ok(buildLeadNotification(lead, makeEnv()).text.length < 4000);
});

test('location: the 13 English states are offered, stored (column added on first use), and unknown values are rejected', async () => {
  const STATES = ['Johor', 'Kedah', 'Kelantan', 'Malacca', 'Negeri Sembilan', 'Pahang', 'Penang', 'Perak', 'Perlis', 'Sabah', 'Sarawak', 'Selangor', 'Terengganu'];
  const env = makeEnv(), ctx = makeCtx();
  const page = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/register'), env, ctx)).text();
  const select = page.match(/<select name="location"[\s\S]*?<\/select>/)[0];
  assert.ok(select.includes('required'));
  assert.deepEqual([...select.matchAll(/<option value="([^"]*)">/g)].map(m => m[1]).filter(Boolean), STATES);
  assert.ok(!page.includes('Kuala Lumpur'));
  // stored, with the column created on demand
  assert.equal((await submit(env, ctx, payload({ location: 'Penang' }))).status, 201); await settle(ctx);
  assert.equal(rows(env, 'SELECT location FROM leads')[0].location, 'Penang');
  // resubmitting with another state updates it; submitting without one keeps the old value
  await submit(env, ctx, payload({ location: 'Sabah' })); await settle(ctx);
  assert.equal(rows(env, 'SELECT location FROM leads')[0].location, 'Sabah');
  await submit(env, ctx, payload({ location: '' })); await settle(ctx);
  assert.equal(rows(env, 'SELECT location FROM leads')[0].location, 'Sabah');
  // unknown values are refused; a missing value (older callers) is still accepted
  assert.equal((await submit(env, ctx, payload({ phone: '0111111111', location: 'Atlantis' }))).status, 400);
  const { location, ...noLocation } = payload({ phone: '0122222222' });
  assert.equal((await submit(env, ctx, noLocation)).status, 201);
});

test('heard_from: six sources offered; referrer name only kept for 朋友介绍 and optional', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const page = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/register'), env, ctx)).text();
  const select = page.match(/<select name="heard_from"[\s\S]*?<\/select>/)[0];
  assert.ok(select.includes('required'));
  assert.deepEqual([...select.matchAll(/<option value="([^"]*)">/g)].map(m => m[1]).filter(Boolean), ['小红书', 'Facebook', 'Instagram', 'TikTok', 'Google', '朋友介绍']);
  assert.ok(/id="referrerBox"[^>]*hidden/.test(page) || /class="full hidden" id="referrerBox"/.test(page));
  assert.ok(page.includes('name="referrer_name"'));
  assert.equal((await submit(env, ctx, payload({ heard_from: '朋友介绍', referrer_name: 'Ali' }))).status, 201); await settle(ctx);
  let row = rows(env, 'SELECT heard_from, referrer_name FROM leads')[0];
  assert.deepEqual([row.heard_from, row.referrer_name], ['朋友介绍', 'Ali']);
  // friend referral without a name is fine
  assert.equal((await submit(env, ctx, payload({ phone: '0133333333', heard_from: '朋友介绍' }))).status, 201); await settle(ctx);
  // a name sent with another source is dropped
  assert.equal((await submit(env, ctx, payload({ phone: '0144444444', heard_from: 'TikTok', referrer_name: 'Ali' }))).status, 201); await settle(ctx);
  row = rows(env, "SELECT heard_from, referrer_name FROM leads WHERE phone_e164 LIKE '%144444444'")[0];
  assert.deepEqual([row.heard_from, row.referrer_name], ['TikTok', '']);
  // unknown source refused; missing accepted (older callers)
  assert.equal((await submit(env, ctx, payload({ phone: '0155555555', heard_from: 'Radio' }))).status, 400);
  assert.equal((await submit(env, ctx, payload({ phone: '0166666666' }))).status, 201);
});

test('company is required: the form marks it required and an empty company is rejected with nothing saved', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const page = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/register'), env, ctx)).text();
  assert.match(page, /公司名称<input name="company" required/);
  assert.ok(!page.includes('公司名称（选填）'));
  for (const company of ['', '   ']) {
    const res = await submit(env, ctx, payload({ company }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, '请填写公司名称');
  }
  const { company, ...noCompany } = payload();
  assert.equal((await submit(env, ctx, noCompany)).status, 400);
  await settle(ctx);
  assert.equal(rows(env, 'SELECT * FROM leads').length, 0);
  assert.equal(telegramCalls.length, 0);
});

test('job_role: six choices offered and required; saved, 其他 needs text, shown in Telegram, admin list and CSV', async () => {
  const env = makeEnv(), ctx = makeCtx();
  const page = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/register'), env, ctx)).text();
  assert.ok(page.includes('你在公司的职位是？'));
  assert.deepEqual([...page.matchAll(/name="job_role" value="([^"]*)"/g)].map(m => m[1]), ['老板／创办人', '合伙人／股东', '经理／主管', '员工', '自雇／个人工作室', '其他（请填写）']);
  assert.match(page, /name="job_role" value="老板／创办人" required/);
  assert.ok(page.includes('name="job_role_other"'));
  // missing, unknown, and 其他 without text are refused
  for (const extra of [{ job_role: '' }, { job_role: 'CEO' }, { job_role: '其他（请填写）', job_role_other: ' ' }]) {
    const res = await submit(env, ctx, payload(extra));
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  assert.equal(rows(env, 'SELECT * FROM leads').length, 0);
  assert.equal((await submit(env, ctx, payload({ phone: '0111110001', job_role: '经理／主管' }))).status, 201);
  assert.equal((await submit(env, ctx, payload({ phone: '0111110002', job_role: '其他（请填写）', job_role_other: '财务' }))).status, 201);
  await settle(ctx);
  assert.deepEqual(rows(env, 'SELECT job_role FROM leads ORDER BY id').map(r => r.job_role), ['经理／主管', '其他：财务']);
  assert.ok(telegramCalls[0].body.text.includes('职位：经理／主管'));

  const login = await worker.fetch(new Request('https://aligor.aligor.workers.dev/api/admin/login', { method: 'POST', body: new URLSearchParams({ password: 'test-admin-pass' }) }), env, makeCtx());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const list = await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/api/admin/leads', { headers: { cookie } }), env, makeCtx())).json();
  assert.deepEqual(list.leads.map(x => x.job_role).sort(), ['其他：财务', '经理／主管'].sort());
  const csv = (await (await worker.fetch(new Request('https://aligor.aligor.workers.dev/api/admin/export.csv', { headers: { cookie } }), env, makeCtx())).text()).replace(/^﻿/, '');
  const [header, ...lines] = csv.split('\n');
  const col = header.split(',').indexOf('job_role');
  assert.ok(col > header.split(',').indexOf('company'));
  assert.deepEqual(lines.map(line => line.split(',')[col]).sort(), ['其他：财务', '经理／主管'].sort());
});

test('job_role column is added on first use to a database without it, and old rows are kept untouched', async () => {
  const env = makeEnv(), ctx = makeCtx();
  // simulate the production table before the migration
  env.DB.raw.exec('ALTER TABLE leads DROP COLUMN job_role');
  const t = new Date().toISOString();
  env.DB.raw.prepare("INSERT INTO leads(public_id,name,phone_e164,batch,course,company,created_at,updated_at) VALUES('OLD1','Old','60199999999','PREVIEW-1216',?,'Old Co',?,?)").run(COURSE_1, t, t);
  assert.equal((await submit(env, ctx, payload({ job_role: '员工' }))).status, 201); await settle(ctx);
  const all = rows(env, 'SELECT public_id,name,company,job_role FROM leads ORDER BY id');
  assert.deepEqual({ ...all[0] }, { public_id: 'OLD1', name: 'Old', company: 'Old Co', job_role: '' });
  assert.equal(all[1].job_role, '员工');
});
