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

const mayan='https://mayanlabs.app/register-2days/';

test('old two-day sign-up addresses redirect to the Mayan Labs sign-up (2026-12-12)',async(t)=>{
  const {env}=fixture(t);
  for(const q of ['',selector,'?cohort=other']) for(const p of ['/2days-botsclass','/2days-botsclass/']) {
    const r=await worker.fetch(new Request(origin+p+q),env);
    assert.equal(r.status,302,p+q);assert.equal(r.headers.get('location'),mayan);
  }
});

test('old January intake is closed: no save, no notice, points to Mayan Labs',async(t)=>{
  const {db,env}=fixture(t);
  const r=await register(env);
  assert.equal(r.status,410);
  const body=await r.json();assert.equal(body.closed,true);assert.match(body.message,/mayanlabs\.app\/register-2days/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM jan06_signups').get().n,0);
  assert.equal((await send(env,api+'?cohort=other',form)).status,404);
});
