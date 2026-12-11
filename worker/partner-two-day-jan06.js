import { PARTNER_JANUARY_SCHEDULE, PARTNER_TWO_DAY_BANK, legacyTwoDayWhatsApp, partnerTwoDayReference, partnerTwoDayPageResponse, renderPartnerTwoDay } from './partner-two-day.js';

export const JAN06_SELECTOR = '2026-12-08';
export const JAN06_API = '/api/2days-botsclass/jan06/registrations';
const action = `${JAN06_API}?cohort=${JAN06_SELECTOR}`;
const sevenDays = 7 * 24 * 60 * 60 * 1000;
const courseDay = Date.parse(PARTNER_JANUARY_SCHEDULE.start);
const fees = Object.freeze({1:3000,2:3000});
const unavailable = '报名暂未开放。';
const headers = {'cache-control':'no-store, private','x-robots-tag':'noindex, nofollow','referrer-policy':'same-origin','x-content-type-options':'nosniff'};
const reply = (status,data) => Response.json(data,{status,headers});
export const invalidTwoDayCohort = () => reply(404,{ok:false,message:'找不到这个报名场次。'});

const pagePath=`/2days-botsclass/?cohort=${JAN06_SELECTOR}`;
const escapeHtml = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
function nativeResult(status,data) {
  const e=escapeHtml;
  const reference=data.ok?'#'+data.reference.replace('-',''):'';
  const title=data.ok?'报名成功 · 待付款':'报名未提交';
  const payment=data.ok?`<p>报名编号：<strong>${e(reference)}</strong></p><p>${e(data.name)} · ${data.seats} 位</p><p>应付：RM${data.amount.toLocaleString('en-MY')}</p><p>收款户名：${e(data.bank.holder)}<br>银行：${e(data.bank.bank)}<br>户口号码：${e(data.bank.account)}</p><p>转账备注请写 ${e(reference)}。</p><p><a href="https://wa.me/${encodeURIComponent(data.whatsapp)}?text=${encodeURIComponent(`你好，我要提交报名 ${reference} 的付款凭证。`)}">WhatsApp 发送付款凭证</a></p>`:'';
  return partnerTwoDayPageResponse('POST',()=>`<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;padding:24px;font:16px/1.6 system-ui;color:#23190f;background:#fcf7ef}main{max-width:520px;margin:auto;padding:24px;background:white;border-radius:16px}a{color:#743d09}h1{font-size:1.5rem}</style></head><body><main><h1>${title}</h1><p>${e(data.message)}</p>${payment}<a href="${pagePath}">返回报名页面</a></main></body></html>`,status,headers);
}

function windowFor(env, now) {
  const value=env.PARTNER_TWO_DAY_JAN06_ACTIVATION;
  if (!env.PARTNER_TWO_DAY_DB || typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+08:00$/.test(value)) return {status:503};
  const start=Date.parse(value);
  if (!Number.isFinite(start) || new Date(start+8*3600000).toISOString().slice(0,19)!==value.slice(0,19)) return {status:503};
  const deadline=start+sevenDays;
  if (deadline>courseDay || now<start) return {status:503};
  return {deadline,status:now>=deadline?410:200};
}

export async function jan06Page(request, env) {
  let {status,deadline}=windowFor(env,Date.now());
  if (status===200) {
    try { await env.PARTNER_TWO_DAY_DB.prepare('SELECT id FROM jan06_signups LIMIT 1').first(); }
    catch { status=503; }
  }
  const open=status===200;
  return partnerTwoDayPageResponse(request.method,()=>renderPartnerTwoDay({open,closed:status===410,payable:open,fees,feesSet:open,deadline,
    jan06:{action,gate:`<p>${unavailable}</p>`},
  }),status,headers);
}

export async function registerJan06(request, env, onSaved=()=>{}) {
  const type=request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const native=type==='application/x-www-form-urlencoded';
  const reply=native?nativeResult:(status,data)=>Response.json(data,{status,headers});
  const {status}=windowFor(env,Date.now());
  const unavailableReply = status=>reply(status,{ok:false,...(status===410?{closed:true}:{}),message:status===410?'报名已截止。':unavailable});
  if (status!==200) return unavailableReply(status);
  if (request.headers.get('origin')!==new URL(request.url).origin) return reply(403,{ok:false,message:'请从报名页面提交。'});
  if (!native && type!=='application/json') return reply(415,{ok:false,message:'提交格式不正确。'});
  const reader=request.body?.getReader();
  let data;
  try {
    let size=0,text=''; const decoder=new TextDecoder('utf-8',{fatal:true});
    for (;;) {
      const {value,done}=await reader.read(); if (done) break;
      size+=value.byteLength;
      if (size>4096) { await reader.cancel(); return reply(413,{ok:false,message:'表单过长。'}); }
      text+=decoder.decode(value,{stream:true});
    }
    text+=decoder.decode();
    if (native) {
      const params=new URLSearchParams(text);
      for (const k of new Set(params.keys())) if (params.getAll(k).length!==1) throw Error('duplicate field');
      const seats=params.get('seats');
      data={...Object.fromEntries(params),seats:seats==='1'?1:seats==='2'?2:0,companyInvoice:params.get('companyInvoice')==='on'};
    } else data=JSON.parse(text);
  } catch { return reply(400,{ok:false,message:'无法读取表单资料。'}); }
  if (!data || typeof data!=='object' || Array.isArray(data) || data.website) return reply(400,{ok:false,message:'请重新打开页面提交。'});
  const bad = (field,message)=>reply(422,{ok:false,field,message});
  const {seats,companyInvoice}=data;
  if (seats!==1 && seats!==2) return bad('seats','请选择 1 位或 2 位学员。');
  const rawPhone=typeof data.phone==='string'?data.phone.trim():'';
  const phoneError=()=>bad('phone','请填写有效的联络号码，海外号码请加国家区号（例如 +65）。');
  if (rawPhone.length>30||!/^\+?[\d ()-]+$/.test(rawPhone)) return phoneError();
  let phone=rawPhone.replace(/\D/g,'');
  const explicit=rawPhone.startsWith('+')||phone.startsWith('00');
  if (!rawPhone.startsWith('+')&&phone.startsWith('00')) phone=phone.slice(2);
  if (!explicit&&/^01\d{8,9}$/.test(phone)) phone='60'+phone.slice(1);
  else if (!explicit&&/^[89]\d{7}$/.test(phone)) phone='65'+phone;
  if (!/^[1-9]\d{6,14}$/.test(phone)) return phoneError();
  if (typeof companyInvoice!=='boolean') return bad('companyInvoice','请确认公司开单选项。');
  const field = (value,max)=>typeof value==='string'&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value)?value.trim():null;
  const name=field(data.name,100);
  if (!name) return bad('name','请填写姓名（最多 100 字）。');
  const companyName=companyInvoice?field(data.companyName,160):null;
  if (companyInvoice&&!companyName) return bad('companyName','请填写公司开单名称（最多 160 字）。');
  const address=companyInvoice?field(data.companyAddress??'',300):null;
  if (companyInvoice&&address===null) return bad('companyAddress','公司地址最多 300 字。');
  const amount=fees[seats];
  if (!native && data.expectedAmount!==amount) return reply(409,{ok:false,message:'请重新打开报名页面确认金额。'});
  const savedAt=Date.now(), current=windowFor(env,savedAt).status;
  if (current!==200) return unavailableReply(current);
  const reference=partnerTwoDayReference('J6');
  try {
    const result=await env.PARTNER_TWO_DAY_DB.prepare(`INSERT INTO jan06_signups
      (reference,contact_name,contact_phone,seats,company_invoice,company_name,company_address,amount_rm,created_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(contact_phone) DO NOTHING`)
      .bind(reference,name,phone,seats,Number(companyInvoice),companyName,address||null,amount,new Date(savedAt).toISOString()).run();
    if (!result?.success) throw new Error('insert rejected');
    if (result.meta?.changes===0) return reply(409,{ok:false,message:'这个号码已经报过名。如需查询，请联系主办方。'});
    if (result.meta?.changes!==1) throw new Error('insert not confirmed');
    onSaved({reference});
    return reply(200,{ok:true,reference,status:'pending_payment',name,seats,amount,whatsapp:legacyTwoDayWhatsApp(env),bank:PARTNER_TWO_DAY_BANK,
      message:'报名资料已收到，请按以下资料转账。'});
  } catch { return reply(503,{ok:false,message:'暂时无法保存，请稍后再试。'}); }
}