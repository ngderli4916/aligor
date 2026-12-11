import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import worker from '../index.js';

const origin='https://aligorvibe.com', path='/2days-botsclass/', selector='?cohort=2026-12-08';
const api='/api/2days-botsclass/jan06/registrations';
const start='2026-12-08T12:34:56+08:00', end='2026-12-15T12:34:56+08:00';
const phoneA='60100000148', phoneB='60100000149', phoneC='60100000150', phoneD='60100000151';
const digest=code=>createHash('sha256').update(code).digest('hex');
const form={name:'Synthetic',phone:'010-000 0148',seats:1,companyInvoice:false,expectedAmount:3000};
const envFor=(db,extra={})=>({PARTNER_TWO_DAY_JAN06_ACTIVATION:start,PARTNER_TWO_DAY_DB:db,
  PARTNER_TWO_DAY_OPEN:'1',PARTNER_TWO_DAY_PAYMENT_OPEN:'1',PARTNER_TWO_DAY_FEE_1:'3000',PARTNER_TWO_DAY_FEE_2:'6000',
  PARTNER_TWO_DAY_DEADLINE:'2026-12-20T00:00:00+08:00', ...extra});
const send=(env,p,body,headers={})=>worker.fetch(new Request(origin+p,body===undefined?{}:{method:'POST',headers:{origin,'content-type':body instanceof URLSearchParams?'application/x-www-form-urlencoded':'application/json',...headers},body:body instanceof URLSearchParams?body:JSON.stringify(body)}),env);
const register=(env,body=form)=>send(env,api+selector,body);
function fixture(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  for(const file of ['0001_reservations','0002_registrations','0003_signups','0004_signups_more_seats','0005_jan06_intake']) db.exec(readFileSync(new URL(`../partner-two-day-migrations/${file}.sql`,import.meta.url),'utf8'));
  db.prepare(`INSERT INTO signups(reference,contact_name,contact_phone,seats,company_invoice,amount_rm,status,created_at) VALUES ('2D-OLD234','Archived',?,2,0,6000,'paid',?)`).run(phoneA,new Date(start).toISOString());
  const binding={prepare(sql){const bind=(...params)=>({
    async first(){return db.prepare(sql).get(...params)??null;},
    async run(){return {success:true,meta:{changes:Number(db.prepare(sql).run(...params).changes)}};},
  });return {...bind(),bind};}};
  return {db,env:envFor(binding)};
}

test('January selector fails closed without configuration, and unsupported selectors do not fall back',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const env=envFor({},{PARTNER_TWO_DAY_JAN06_ACTIVATION:undefined});
  const response=await send(env,path+selector);
  assert.equal(response.status,503);
  const page=await response.text();
  assert.match(page,/2027 年 1 月 13–14 日（星期三、四）/);
  assert.match(page,/2027 年 1 月 13–14 日<small>星期三、四/);
  assert.doesNotMatch(page,/2027 年 1 月 6–7 日/);
  assert.doesNotMatch(page,/RM3,000|37900006808|12 月 9/);
  for(const query of ['?cohort=', '?cohort=unknown',selector+'&cohort=2026-12-08']) assert.equal((await send(env,path+query)).status,404);
  assert.equal((await send(env,api,form)).status,404);
  assert.equal((await send(env,'/api/2days-botsclass/registrations'+selector,form)).status,404);
});

test('January page opens only at explicit activation and closes at the exclusive seven-day cutoff',async(t)=>{
  const {env,db}=fixture(t);
  const clock=t.mock.method(Date,'now',()=>Date.parse(start)-1);
  assert.equal((await send(env,path+selector)).status,503);
  assert.equal((await register(env)).status,503);
  for(const invalid of ['2026-12-08T12:34:56','2026-12-08T04:34:56Z','2026-11-31T12:34:56+08:00','2026-12-31T00:00:00+08:00','2026-12-08T24:00:00+08:00']) assert.equal((await send({...env,PARTNER_TWO_DAY_JAN06_ACTIVATION:invalid},path+selector)).status,503);
  clock.mock.mockImplementation(()=>Date.parse(start));
  assert.equal((await send(env,path+selector)).status,200);
  clock.mock.mockImplementation(()=>Date.parse(end)-1);
  assert.equal((await register(env)).status,200);
  clock.mock.mockImplementation(()=>Date.parse(end));
  assert.equal((await send(env,path+selector)).status,410);
  assert.equal((await register(env,{...form,phone:phoneD})).status,410);
  assert.equal(db.prepare('SELECT count(*) AS n FROM jan06_signups').get().n,1);
});

test('shareable form shows offer, no bank data before successful save and no gate',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const {env}=fixture(t);
  const response=await send(env,path+selector);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store, private');
  const html=await response.text();
  assert.match(html,/RM3,000/);
  assert.ok(html.includes(`method="post" action="${api}${selector}"`));
  assert.doesNotMatch(html,/37900006808|12 月 9|专属报名码|签到/);
  assert.ok(html.includes(String(Date.parse(end))));
  assert.equal((await send(env,api+selector,form,{origin:'https://example.invalid'})).status,403);
  assert.equal((await send({...env,PARTNER_TWO_DAY_DB:{prepare(){throw Error()}}},path+selector)).status,503);
});

test('single and pair save at RM3000, duplicates rejected, no legacy writes',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const {env,db}=fixture(t); env.PARTNER_TWO_DAY_NOTIFICATIONS='1';
  const outbound=t.mock.method(globalThis,'fetch',async()=>assert.fail('no outbound notices'));
  const first=await register(env,{...form,companyName:'Discarded'});
  assert.equal(first.status,200);
  const result=await first.json();
  assert.match(result.reference,/^J6-[A-Z2-9]{6}$/);
  assert.equal(result.status,'pending_payment');assert.equal(result.bank.account,'37900006808');
  assert.equal((await register(env,{...form,phone:'+60 10-000 0148'})).status,409);
  assert.equal((await register(env,{...form,seats:3})).status,422);
  assert.equal((await register(env,{...form,phone:'123'})).status,422);
  const pair={...form,phone:phoneB,seats:2,companyInvoice:true,companyName:'Synthetic Co'};
  assert.equal((await register(env,{...pair,expectedAmount:6000})).status,409);
  const submissions=await Promise.all([register(env,pair),register(env,pair)]);
  assert.deepEqual(submissions.map(x=>x.status).sort(),[200,409]);
  assert.deepEqual(db.prepare('SELECT seats,company_name,amount_rm FROM jan06_signups ORDER BY id').all().map(r=>[r.seats,r.company_name,r.amount_rm]),[[1,null,3000],[2,'Synthetic Co',3000]]);
  assert.deepEqual({...db.prepare('SELECT reference,amount_rm,status FROM signups').get()},{reference:'2D-OLD234',amount_rm:6000,status:'paid'});
  assert.equal(outbound.mock.callCount(),0);
});

test('legacy page output is byte-identical to the base for active, closed and disabled states',async()=>{
  const {partnerTwoDayPage}=await import('../partner-two-day.js');
  // Captured from 4f20aeb with these exact three synthetic environments; no checkout history required.
  for(const [testEnv,now,expected] of [
    [envFor({}),Date.parse(start),'bd8a7c9aa6e15831344c39e4138fb27954196a0c78a4db150196f63120919563'],
    [envFor({}),Date.parse('2027-01-01'),'55cc74189e36e1fbbe457106d1f7bbb94dcbac97ace9e7f828be4a688e89aafa'],
    [envFor(undefined),Date.parse(start),'07f292a92c19f361a78aec06480f056679978d0bb511a20f9d767c2b940019a7'],
  ]) {
    assert.equal(digest(await partnerTwoDayPage(testEnv,'GET',now).text()),expected);
  }
});


test('January dispatch is reference-only and only after a successful insert',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const {env}=fixture(t);
  Object.assign(env,{PARTNER_SIGNUP_WEBHOOK_SECRET:'synthetic-key',PARTNER_SIGNUP_WEBHOOK_URL:'https://example.invalid/webhook/aligor-partner-registration'});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{calls.push(JSON.parse(options.body)); return new Response(null,{status:200});});
  const a=await register(env); assert.equal(a.status,200); const {reference}=await a.json();
  assert.equal((await register(env)).status,409);
  assert.deepEqual(calls,[{event:'aligor.two-day-jan06-registration.created',reference}]);
  const lookup='/api/internal/2days-botsclass/jan06/notice';
  assert.equal((await send(env,lookup,{reference})).status,401);
  const e=await send(env,lookup,{reference},{authorization:'Bearer synthetic-key'});
  assert.equal(e.status,200);const msg=await e.json();assert.deepEqual(Object.keys(msg).sort(),['createdAt','partner','reference']);
  assert.match(msg.partner,/2027 年 1 月 13–14 日/);assert.ok(msg.partner.includes('#'+reference.replace('-','')));assert.match(msg.partner,/报名人：Synthetic\nWhatsApp：\+60100000148\nhttps:\/\/wa\.me\/60100000148/);assert.doesNotMatch(msg.partner,/37900006808/);
});


test('accepts international numbers for both seat options and deduplicates variants',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const {env,db}=fixture(t);
  for(const [phone,seats] of [['+65 8123 4567',2],['+44 7700 900123',1],['010-000 0148',1],['+1 (202) 555-0100',2]]) {
    const response=await register(env,{...form,phone,seats});
    assert.equal(response.status,200,phone);
    assert.equal((await response.json()).amount,3000);
  }
  for(const phone of ['8123 4567','0065 8123 4567','+60 10 000 0148']) assert.equal((await register(env,{...form,phone})).status,409,phone);
  for(const phone of ['123','+00 12345678','call me','----------------']) assert.equal((await register(env,{...form,phone})).status,422,phone);
  assert.deepEqual(db.prepare('SELECT contact_phone FROM jan06_signups ORDER BY id').all().map(r=>r.contact_phone),['6581234567','447700900123','60100000148','12025550100']);
});


test('native mobile form saves 2 seats and renders readable HTML without JavaScript',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse(start));
  const {env,db}=fixture(t);
  const post=(values,headers)=>send(env,api+selector,new URLSearchParams(values),headers);
  const formBody={name:'Mobile <b>Test</b>',phone:'+65 8123 4567',seats:'2',companyInvoice:'on',companyName:'Synthetic Co',website:''};
  const cross=await post(formBody,{origin:'https://example.invalid'});
  assert.equal(cross.status,403);
  const bad=await post({...formBody,seats:'3'});
  assert.equal(bad.status,422);assert.match(bad.headers.get('content-type'),/^text\/html/);
  const ok=await post(formBody);
  assert.equal(ok.status,200);assert.match(ok.headers.get('content-type'),/^text\/html/);
  const html=await ok.text();assert.match(html,/报名成功/);assert.match(html,/2 位/);assert.match(html,/RM3,000/);assert.match(html,/Mobile &lt;b&gt;Test&lt;\/b&gt;/);
  assert.deepEqual(db.prepare('SELECT seats,amount_rm FROM jan06_signups').all().map(r=>[r.seats,r.amount_rm]),[[2,3000]]);
  const dupe=await post(formBody);assert.equal(dupe.status,409);assert.match(await dupe.text(),/已经报过名/);
});
