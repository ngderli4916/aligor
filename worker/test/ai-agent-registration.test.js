import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker from '../index.js';
import {buildCustomerMessage} from '../notify.js';
import {notifyPartnerRegistration} from '../partner-webhook.js';

test('partner webhook uses Workers-compatible fetch without following redirects', async (t) => {
  const endpoint = 'https://hooks.example.test/webhook/aligor-partner-registration';
  const attempts = [], received = [];
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    attempts.push(url);
    // Unlike Node fetch, workerd throws before sending when redirect is 'error'.
    if (!['manual', 'follow'].includes(options.redirect)) throw new TypeError('Unsupported redirect mode');
    received.push(url);
    if (options.redirect === 'follow') received.push('https://other.example.test/');
    return Response.redirect('https://other.example.test/', 307);
  });
  await notifyPartnerRegistration({PARTNER_SIGNUP_WEBHOOK_URL:endpoint,PARTNER_SIGNUP_WEBHOOK_SECRET:'fixture-secret'}, 999);
  assert.deepEqual(received, [endpoint]);
  assert.deepEqual(attempts, [endpoint]);
});

const path='/api/register-ai-agent';
const request=(data,headers={})=>new Request('https://course.test'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
const valid={name:'Test Student',phone:'012 345 6789',company:'Demo & Co',industry:'Retail',batch:'PREVIEW-1118',source:'wrong'};

test('registration defaults to Chinese, offers English, and stays standalone',async()=>{
  const zh=await (await worker.fetch(new Request('https://course.test/register-ai-agent'),{})).text();
  assert.match(zh,/<html lang="zh-Hans">/);
  assert.match(zh,/mayan-mark-white\.svg[^>]*>Mayan Labs/);
  assert.match(zh,/data-copy="free">免费<\/p>/);
  assert.match(zh,/<title>AI 助理｜课程报名<\/title>/);
  assert.match(zh,/<h1>.*<em data-copy="theme">AI 助理<\/em><\/h1>/);
  assert.match(zh,/12 月 8 日（星期二）/);
  assert.match(zh,/<select id="session-date" name="session_date" form="registration" required>/);
  assert.match(zh,/<option value="2026-12-08" data-copy="date" selected>/);
  assert.match(zh,/<option value="2026-12-15" data-copy="closedDate" disabled>2026 年 12 月 15 日（星期二）— 暂未开放<\/option>/);
  assert.match(zh,/<button[^>]*>华语<\/button>/);
  assert.match(zh,/<button[^>]*>English<\/button>/);
  for (const label of ['姓名','联系电话','公司名称','行业','提交报名']) assert.ok(zh.includes(label));
  for(const suffix of ['','/']){
    const r=await worker.fetch(new Request('https://course.test/register-ai-agent'+suffix+'?lang=en'),{});
    assert.equal(r.status,200);
    const text=await r.text();
    assert.match(text,/<title>Register for AI Personal Assistant<\/title>/);
    assert.match(text,/<h1>.*<em data-copy="theme">AI Personal Assistant<\/em><\/h1>/);
    assert.doesNotMatch(text,/aligor|阿理哥|阿里哥|preview/i);
    assert.match(text,/data-copy="free">Free<\/p>/);
    assert.match(text,/<footer[^>]*>.*alt=\"ChatGPT\".*alt=\"Codex\".*alt=\"Hermes Agent\".*<\/footer>/);assert.doesNotMatch(text.slice(text.indexOf('<footer')),/mayan-mark|Nous Research/);
    assert.match(text,/Tuesday, 8 December 2026/);
    assert.match(text,/<option value="2026-12-15" data-copy="closedDate" disabled>Tuesday, 15 December 2026 — Not open yet<\/option>/);
    assert.match(text,/12PM - 4PM/);
    for (const page of [zh, text]) {
      assert.match(page, /data-copy="locationLabel">[^<]+<\/dt><dd>Johor Bahru<\/dd>/);
      assert.doesNotMatch(page, /Taman Impian Emas/);
    }
    for(const [key,label] of Object.entries({name:'Name',phone:'Contact Number',company:'Company Name',industry:'Industry'})) {
      assert.match(text,new RegExp(`<label for="${key}"[^>]*>${label}</label><input[^>]+required>`));
    }
  }
});

test('stores a separate CRM lead, sends one operator notification and keeps Preview intact',async(t)=>{
  const raw=new DatabaseSync(':memory:');t.after(()=>raw.close());
  raw.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  raw.prepare("INSERT INTO leads(public_id,name,phone_e164,batch,course,created_at,updated_at) VALUES('prev','Existing','60123456789','PREVIEW-1118','Preview','a','a')").run();
  raw.prepare("INSERT INTO leads(public_id,name,phone_e164,batch,course,source,created_at,updated_at) VALUES('old','Archived','60123456789','AI-AGENT-REGISTRATION','AI Agent Course','ai-agent-registration','a','a')").run();
  const DB={prepare(sql){return{bind(...args){return{first:async()=>raw.prepare(sql).get(...args)??null,run:async()=>raw.prepare(sql).run(...args)};}};}};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{calls.push([url,JSON.parse(opts.body)]);return new Response('{}',{status:200});});
  const env={DB,TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_CHAT_ID:'test-chat',PARTNER_SIGNUP_WEBHOOK_URL:'https://hooks.example.test/webhook/aligor-partner-registration',PARTNER_SIGNUP_WEBHOOK_SECRET:'fixture-secret'};
  for(const [data,status,headers] of [[null,400],[{...valid,company:''},400],[{...valid,phone:'abc0123456789'},400],[valid,403,{origin:'https://other.test'}],[{...valid,foo:'x'.repeat(4096)},413],[{...valid,website:'spam'},200]])assert.equal((await worker.fetch(request(data,headers),env)).status,status);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM leads').get().n,2);
  assert.equal(calls.length,0);
  for(const phone of ['012 345 6789','+60 12 345 6789']){
    const jobs=[];
    const r=await worker.fetch(request({...valid,phone}),env,{waitUntil(p){jobs.push(p);}});
    assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true});await Promise.all(jobs);
  }
  const rows=raw.prepare('SELECT * FROM leads ORDER BY id').all();
  assert.equal(rows.length,3);assert.equal(rows[0].name,'Existing');assert.equal(rows[1].name,'Archived');assert.equal(rows[1].updated_at,'a');
  const lead=rows[2]; assert.equal(lead.batch,'AI-AGENT-REGISTRATION-20261208');assert.equal(lead.source,'ai-agent-registration');assert.equal(lead.phone_e164,'60123456789');assert.equal(lead.company,'Demo & Co');assert.equal(lead.industry,'Retail');assert.equal(lead.consent_whatsapp,0);
  assert.equal(calls.length,2);
  const [,telegram]=calls.find(([url])=>/\/sendMessage$/.test(url));
  assert.match(telegram.text,/批次：AI-AGENT-REGISTRATION-20261208$/m);
  assert.equal(telegram.chat_id,'test-chat');assert.match(telegram.text,/AI Agent Course[\s\S]*Test Student[\s\S]*60123456789[\s\S]*Demo &amp; Co[\s\S]*Retail/);assert.doesNotMatch(telegram.text,/Preview/);assert.match(telegram.text,/^目前已有 1 人报名$/m);
  const hook=calls.find(([url])=>String(url)===env.PARTNER_SIGNUP_WEBHOOK_URL);
  assert.deepEqual(hook?.[1],{event:'aligor.partner-registration.created',leadId:lead.id});
  assert.deepEqual(raw.prepare('SELECT event_type FROM lead_events ORDER BY id').all().map(x=>x.event_type),['submitted','telegram_sent']);
  assert.doesNotMatch(buildCustomerMessage(lead,{WHATSAPP_GROUP_URL:'https://chat.whatsapp.com/shouldnotshow'}),/https:\/\//);
});

test('only one of two last-seat requests succeeds and a full class has no usable form', async(t)=>{
  const raw=new DatabaseSync(':memory:');t.after(()=>raw.close());
  raw.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const seed=raw.prepare('INSERT INTO leads(public_id,name,phone_e164,batch,source,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)');
  for(let i=0;i<19;i++)seed.run(`p${i}`,'Fixture',`601100000${i.toString().padStart(2,'0')}`,'AI-AGENT-REGISTRATION-20261208','ai-agent-registration','new','a','a');
  seed.run('cancelled','Fixture','60125555555','AI-AGENT-REGISTRATION-20261208','ai-agent-registration','cancelled','a','a');
  for(let i=0;i<20;i++)seed.run(`old${i}`,'Previous cohort',`601900000${String(i).padStart(2,'0')}`,'AI-AGENT-REGISTRATION','ai-agent-registration','new','a','a');
  seed.run('wrong-source','Fixture','60129999999','AI-AGENT-REGISTRATION-20261208','manual-import','new','a','a');
  seed.run('other','Fixture','60126666666','PREVIEW-1118','aligor','new','a','a');
  const DB={prepare(sql){return{bind(...args){return{first:async()=>raw.prepare(sql).get(...args)??null,run:async()=>raw.prepare(sql).run(...args)};}};}};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url)=>{calls.push(url);return new Response('{}',{status:200});});
  const env={DB,TELEGRAM_BOT_TOKEN:'fixture',TELEGRAM_CHAT_ID:'fixture',PARTNER_SIGNUP_WEBHOOK_URL:'https://hooks.example.test/webhook/aligor-partner-registration',PARTNER_SIGNUP_WEBHOOK_SECRET:'fixture'};
  const results=await Promise.all(['012 345 6789','012 987 6543'].map(phone=>worker.fetch(request({...valid,phone}),env)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal((await results.find(r=>r.status===409).json()).code,'registration_full');
  assert.equal(raw.prepare("SELECT count(*) n FROM leads WHERE batch='AI-AGENT-REGISTRATION-20261208' AND source='ai-agent-registration' AND status!='cancelled'").get().n,20);
  assert.equal(calls.length,2);
  for(const [suffix,copy] of [['','本期报名已满，请下次再来报名。'],['?lang=en','This class is full. Please register for the next session.']]){
    const response=await worker.fetch(new Request('https://course.test/register-ai-agent'+suffix),env);
    const text=await response.text();
    assert.match(text,/<form id="registration"[^>]*\shidden>/);
    assert.ok(text.includes(`<p data-copy="fullMessage">${copy}</p>`));
  }
  raw.prepare("UPDATE leads SET status='cancelled' WHERE public_id='p0'").run();
  const reopened=await worker.fetch(new Request('https://course.test/register-ai-agent'),env);
  assert.doesNotMatch(await reopened.text(),/<form id="registration"[^>]*\shidden>/);
  assert.equal((await worker.fetch(request({...valid,phone:'012 333 5555'}),env)).status,200);
});


test('a direct request cannot register for the disabled date or another date',async()=>{
  const env={DB:{prepare(){throw Error('Disabled session must not access D1');}}};
  for(const session_date of ['2026-12-15','2026-11-26','',null]){
    const response=await worker.fetch(request({...valid,session_date}),env);
    assert.equal(response.status,409);
    assert.equal((await response.json()).code,'session_unavailable');
  }
});
