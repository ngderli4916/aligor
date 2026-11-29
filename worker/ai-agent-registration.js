import { cleanText, normalizePhone } from './lib.js';
import { AI_AGENT_CURRENT_BATCH } from './notify.js';


const SOURCE = 'ai-agent-registration';
const COURSE = 'AI Agent Course';
const CAPACITY = 20;
const OPEN_DATE = '2026-12-08';
const CLOSED_DATE = '2026-12-15';
const ACTIVE_SCOPE = "batch=? AND source=? AND status!='cancelled'";
const FULL_COPY = {
  zh:{fullTitle:'报名已满',fullMessage:'本期报名已满，请下次再来报名。'},
  en:{fullTitle:'Registration full',fullMessage:'This class is full. Please register for the next session.'},
};

export async function saveAiAgentRegistration(request, env) {
  const failure = (error, status=400) => ({body:{ok:false,error},status});
  if (request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) return failure('Please submit from the registration page.',403);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return failure('Please submit from the registration page.',415);
  const reader=request.body?.getReader();
  if (!reader) return failure('Invalid registration.');
  let data;
  try {
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let bytes=0, text='';
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      bytes+=value.byteLength;
      if (bytes>4096) { await reader.cancel(); return failure('Registration is too long.',413); }
      text+=decoder.decode(value,{stream:true});
    }
    data=JSON.parse(text+decoder.decode());
  } catch { return failure('Invalid registration.'); }
  if (!data || typeof data!=='object' || Array.isArray(data)) return failure('Invalid registration.');
  // Older open tabs submitted no date; keep them on the current cohort.
  if (Object.hasOwn(data,'session_date') && data.session_date !== OPEN_DATE) {
    return {status:409,body:{ok:false,code:'session_unavailable'}};
  }
  if (data.website) return {status:200,body:{ok:true}};
  const fields={name:80,phone:32,company:100,industry:80};
  if (Object.entries(fields).some(([key,max])=>typeof data[key]!=='string' || !data[key].trim() || data[key].length>max)) return failure('Please complete all four fields.');
  const name=cleanText(data.name,80).trim(), company=cleanText(data.company,100).trim(), industry=cleanText(data.industry,80).trim();
  if (!name || !company || !industry) return failure('Please complete all four fields.');
  let phone;
  try { if (!/^\+?[\d ()-]+$/.test(data.phone.trim())) throw new Error(); phone=normalizePhone(data.phone); }
  catch { return failure('Enter a valid Malaysian contact number.'); }
  const stamp=new Date().toISOString();
  const lead=await env.DB.prepare(`INSERT INTO leads(public_id,name,phone_e164,batch,course,company,industry,source,status,consent_whatsapp,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,'new',0,?,? WHERE (SELECT COUNT(*) FROM leads WHERE ${ACTIVE_SCOPE}) < ?
    ON CONFLICT(phone_e164,batch) DO NOTHING RETURNING id,name,phone_e164,batch,course,company,industry,created_at`)
    .bind(crypto.randomUUID().slice(0,8).toUpperCase(),name,phone,AI_AGENT_CURRENT_BATCH,COURSE,company,industry,SOURCE,stamp,stamp,AI_AGENT_CURRENT_BATCH,SOURCE,CAPACITY).first();
  if (!lead) {
    const duplicate = await env.DB.prepare('SELECT 1 AS known FROM leads WHERE phone_e164=? AND batch=?').bind(phone,AI_AGENT_CURRENT_BATCH).first();
    if (!duplicate || (await countAiAgentRegistrations(env)) >= CAPACITY) {
      return {status:409,body:{ok:false,code:'registration_full',error:FULL_COPY.en.fullMessage}};
    }
  }
  // Identical public response for new and repeated numbers; only new leads notify.
  return {status:200,body:{ok:true},lead};
}

// Public headcount for the registration page: same filter as the team board, number only.
export async function countAiAgentRegistrations(env, batch=AI_AGENT_CURRENT_BATCH) {
  if (!env?.DB) return null;
  try {
    const row=await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ${ACTIVE_SCOPE}`).bind(batch,SOURCE).first();
    const n=Number(row?.n);
    return Number.isInteger(n)&&n>=0?n:null;
  } catch { console.error('ai_agent_count_failed'); return null; }
}

const COPY={
  zh:{lang:'zh-Hans',title:'AI 助理｜课程报名',description:'报名 AI 助理课程，学习如何用 AI 助理处理日常工作。',eyebrow:'课程报名',theme:'AI 助理',intro:'学习如何用 AI 助理处理日常工作。',free:'免费',tools:'课程使用的 AI Agent 工具',dateLabel:'日期',date:'2026 年 12 月 8 日（星期二）',closedDate:'2026 年 12 月 15 日（星期二）— 暂未开放',sessionUnavailable:'该日期暂未开放报名。',timeLabel:'时间',locationLabel:'地点',details:'报名资料',name:'姓名',phone:'联系电话',company:'公司名称',industry:'行业',phoneHint:'例如 +60 12 345 6789',industryHint:'例如：零售或制造业',privacy:'你的联系方式仅用于这堂课的报名跟进。',submit:'提交报名',sending:'提交中…',done:'已收到报名',thanks:'谢谢！我们会联系你，跟进课程安排。',noscript:'请启用 JavaScript 后再提交报名。',failed:'暂时无法提交，请再试一次。',phoneError:'请输入有效的马来西亚联系电话。',requiredError:'请填写全部四项资料。',countOne:'目前已有 {n} 人报名',countMany:'目前已有 {n} 人报名'},
  en:{lang:'en',title:'Register for AI Personal Assistant',description:'Register for the AI Personal Assistant course and learn how AI agents can help with everyday work.',eyebrow:'Course Registration',theme:'AI Personal Assistant',intro:'Learn how AI agents can help with everyday work.',free:'Free',tools:'AI Agent tools covered',dateLabel:'Date',date:'Tuesday, 8 December 2026',closedDate:'Tuesday, 15 December 2026 — Not open yet',sessionUnavailable:'Registration is not open for that date.',timeLabel:'Time',locationLabel:'Location',details:'Your details',name:'Name',phone:'Contact Number',company:'Company Name',industry:'Industry',phoneHint:'e.g. +60 12 345 6789',industryHint:'e.g. Retail or Manufacturing',privacy:'We’ll use your contact details to follow up about this course.',submit:'Submit registration',sending:'Submitting…',done:'Registration received',thanks:'Thank you. We’ll contact you about the class.',noscript:'Please enable JavaScript to submit your registration.',failed:'Could not submit. Please try again.',phoneError:'Enter a valid Malaysian contact number.',requiredError:'Please complete all four fields.',countOne:'{n} person has registered so far',countMany:'{n} people have registered so far'}
};

export function aiAgentRegistrationPage(language, count=null) {
  const initial=language==='en'?'en':'zh', t={...COPY[initial],...FULL_COPY[initial]};
  const full=Number.isInteger(count)&&count>=CAPACITY;
  const n=Number.isInteger(count)&&count>0?count:0, countText=n?t[n===1?'countOne':'countMany'].replace('{n}',String(n)):'';
  return `<!doctype html><html lang="${t.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${t.title}</title><meta name="description" content="${t.description}"><meta name="theme-color" content="#160A05">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Google+Sans+Flex:opsz,wght@6..144,400..700&family=Noto+Sans+SC:wght@400;500;700;900&display=swap" rel="stylesheet">
<style>
/* Mayan Labs look (same palette and type as /2daysclass/). */
:root{color-scheme:light;--bg:#F8F4EE;--ink:#1A0E08;--ink2:rgba(26,14,8,.72);--mute:rgba(26,14,8,.55);--line:rgba(26,14,8,.09);--field:rgba(26,14,8,.16);--orange:#E8590C;--orange2:#FF7A1A;--peach:#FDE3CC;--dark:#1A0D07;--cream:#FFF6EF;--sans:"Google Sans Flex","Noto Sans SC",ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
*{box-sizing:border-box}body{margin:0;font-family:var(--sans);color:var(--cream);line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:hidden;background:radial-gradient(70% 40% at 28% 62%,rgba(255,170,90,.5),rgba(255,122,26,0) 70%),linear-gradient(180deg,#160A05 0,#2B1308 150px,#6A260A 330px,#C2480B 480px,#E8590C 580px,#F3B98F 690px,var(--bg) 800px) no-repeat,var(--bg)}
.language{position:sticky;top:12px;z-index:20;width:min(1120px,100% - 32px);margin:12px auto 0;display:flex;justify-content:flex-end;gap:6px;pointer-events:none}.language button{pointer-events:auto;font:inherit;font-size:14px;font-weight:600;min-height:40px;padding:6px 14px;border:0;border-radius:10px;background:rgba(40,24,16,.62);color:rgba(255,246,239,.86);box-shadow:inset 0 0 0 1px rgba(255,255,255,.12);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);cursor:pointer}.language button:hover{color:#fff}.language button[aria-pressed=true]{background:#fff;color:var(--ink)}
main{width:min(1120px,100% - 40px);margin:0 auto;padding:40px 0 72px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,440px);gap:56px;align-items:start}
header{position:sticky;top:70px;padding-top:8px}
.workshop-brand{display:inline-flex;align-items:center;gap:9px;margin:0 0 18px;padding:6px 14px 6px 10px;border-radius:999px;background:rgba(255,255,255,.07);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);font-weight:700;font-size:14px;color:rgba(255,246,239,.9)}.workshop-brand img{width:22px;height:17px;object-fit:contain}
.eyebrow{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;font-weight:600;color:#FFB36B}.eyebrow:before{content:"";width:14px;height:14px;border-radius:4px;background:linear-gradient(135deg,var(--orange2),var(--orange));box-shadow:inset 0 0 0 3px rgba(255,255,255,.35)}
h1{margin:14px 0 0;font-size:clamp(48px,7vw,96px);font-weight:700;letter-spacing:-.045em;line-height:1.02;text-shadow:0 2px 30px rgba(0,0,0,.18)}h1 em{font-style:normal;background:linear-gradient(180deg,#FFF6EF 20%,#FFC79A);-webkit-background-clip:text;background-clip:text;color:transparent}
.workshop-free{display:inline-block;margin:16px 0 0;padding:4px 14px;border-radius:999px;background:var(--orange);color:#fff;font-weight:700;font-size:15px;box-shadow:0 6px 18px rgba(232,89,12,.35)}
.intro{margin:14px 0 0;max-width:30em;font-size:18px;line-height:1.7;color:rgba(255,246,239,.86)}
.class-details{margin:26px 0 0;display:grid;grid-template-columns:1fr 1fr;gap:10px}.class-details>div{padding:14px 16px;border-radius:16px;background:rgba(26,12,5,.55);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}.class-details>div:first-child{grid-column:1/-1}.class-details dt,.class-details dt label{font-size:13.5px;font-weight:600;color:#FFC48A;margin:0}.class-details dd{margin:4px 0 0;font-weight:600;font-size:17px;color:var(--cream)}
#session-date{width:100%;max-width:100%;min-width:0;font:inherit;font-weight:600;font-size:16px;color:var(--ink);background:#fff;border:0;border-radius:10px;padding:9px 12px;box-shadow:inset 0 0 0 1px var(--field)}#session-date:focus-visible{outline:3px solid var(--orange2);outline-offset:2px}#session-date option:disabled{color:#999}
.headcount{display:inline-flex;align-items:center;gap:9px;margin:16px 0 0;padding:6px 14px;border-radius:999px;background:rgba(26,12,5,.55);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);font-weight:600;color:var(--cream)}.headcount:before{content:"";width:9px;height:9px;border-radius:50%;background:var(--orange2);box-shadow:0 0 0 4px rgba(255,122,26,.3)}.headcount strong{color:#FFB36B;font-size:1.15em}
.card{margin-top:8px;border-radius:28px;background:#fff;color:var(--ink);box-shadow:0 0 0 1px var(--line),0 30px 80px rgba(26,14,8,.16);padding:30px 32px}
.card h2{margin:0 0 6px;font-size:26px;font-weight:700;letter-spacing:-.035em}.field{margin:14px 0 0}label{display:block;font-weight:600;font-size:15px;margin:0 0 6px}
input{width:100%;font:inherit;color:var(--ink);background:#fff;border:0;border-radius:12px;min-height:48px;padding:10px 14px;box-shadow:inset 0 0 0 1px var(--field);transition:box-shadow .15s}input::placeholder{color:rgba(26,14,8,.35)}input:focus{outline:none;box-shadow:inset 0 0 0 2px var(--orange)}
.privacy{margin:16px 0 14px;font-size:14px;color:var(--mute)}.trap{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
form button[type=submit]{width:100%;min-height:54px;font:inherit;font-weight:600;font-size:17px;border:0;border-radius:12px;background:var(--dark);color:var(--cream);cursor:pointer;box-shadow:inset 0 0 0 1px rgba(255,255,255,.08),0 8px 20px rgba(26,13,7,.25);transition:transform .15s}form button[type=submit]:hover{transform:translateY(-2px)}form button[type=submit]:active{transform:scale(.98)}form button[type=submit]:disabled{opacity:.6;cursor:wait;transform:none}
:focus-visible{outline:3px solid var(--orange);outline-offset:3px}
#feedback{margin:12px 0 0;padding:10px 12px;border-radius:10px;background:#FFF0EA;color:#8A2A14}#feedback:empty{display:none}
#done h2,#full h2{color:var(--ink)}#done p,#full p{color:var(--ink2);margin:6px 0 0}#done:before{content:"✓";display:inline-grid;place-items:center;width:36px;height:36px;margin-bottom:10px;border-radius:50%;background:var(--orange);color:#fff;font-weight:700}
footer.workshop-tools{margin-top:40px;background:#140A05;color:rgba(255,246,239,.6);position:relative;overflow:hidden}.tools-in{width:min(1120px,100% - 40px);margin:0 auto;padding:40px 0 10px;text-align:center}.workshop-tools h2{margin:0 0 14px;font-size:14px;font-weight:600;color:rgba(255,246,239,.55)}.workshop-tools ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;justify-content:center;gap:10px}.workshop-tools li{display:flex;align-items:center;gap:8px;padding:8px 14px;border-radius:12px;background:rgba(255,255,255,.06);box-shadow:inset 0 0 0 1px rgba(255,255,255,.12);font-size:14.5px;font-weight:600;color:rgba(255,246,239,.86)}.workshop-tools li img{width:24px;height:24px;object-fit:contain}
.foot-mark{position:relative;height:clamp(220px,28vw,380px);margin-top:10px;overflow:hidden}.foot-glow{position:absolute;left:50%;bottom:-30%;width:130%;height:120%;transform:translateX(-50%);background:radial-gradient(50% 50% at 50% 100%,#FF7A1A,rgba(232,80,14,.6) 42%,rgba(20,10,5,0) 74%)}.foot-mark img{position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);width:clamp(110px,18vw,240px);height:auto;filter:drop-shadow(0 12px 40px rgba(0,0,0,.35))}
[hidden]{display:none!important}
@media(max-width:900px){main{grid-template-columns:minmax(0,1fr);gap:28px;padding-top:24px}header{position:static}body{background:radial-gradient(80% 30% at 50% 50%,rgba(255,170,90,.45),rgba(255,122,26,0) 70%),linear-gradient(180deg,#160A05 0,#2B1308 16%,#6A260A 34%,#C2480B 50%,#E8590C 58%,#F3B98F 66%,var(--bg) 74%) no-repeat,var(--bg)}}
@media(max-width:560px){main{width:calc(100% - 32px);padding-top:16px}.language{width:calc(100% - 24px)}h1{font-size:clamp(44px,14vw,60px)}.intro{font-size:15.5px}.class-details dd{font-size:15.5px}.card{padding:20px 18px;border-radius:22px}.workshop-tools li{font-size:13.5px;padding:7px 11px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body><nav class="language" aria-label="Language / 语言"><button type="button" lang="zh-Hans" data-language="zh" aria-pressed="${initial==='zh'}">华语</button><button type="button" lang="en" data-language="en" aria-pressed="${initial==='en'}">English</button></nav>
<main><header><div class="workshop-brand"><img src="/assets/brand/mayan-mark-white.svg" alt="" width="26" height="22">Mayan Labs</div><p class="eyebrow" data-copy="eyebrow">${t.eyebrow}</p><h1><em data-copy="theme">${t.theme}</em></h1><p class="workshop-free" data-copy="free">${t.free}</p><p class="intro" data-copy="intro">${t.intro}</p>
<dl class="class-details"><div><dt><label for="session-date" data-copy="dateLabel">${t.dateLabel}</label></dt><dd><select id="session-date" name="session_date" form="registration" required><option value="${OPEN_DATE}" data-copy="date" selected>${t.date}</option><option value="${CLOSED_DATE}" data-copy="closedDate" disabled>${t.closedDate}</option></select></dd></div><div><dt data-copy="timeLabel">${t.timeLabel}</dt><dd>12PM - 4PM</dd></div><div><dt data-copy="locationLabel">${t.locationLabel}</dt><dd>Taman Impian Emas</dd></div></dl>${n?`<p class="headcount" data-count="${n}">${countText.replace(String(n),`<strong>${n}</strong>`)}</p>`:''}</header>
<section class="card"><form id="registration" method="post" action="/api/register-ai-agent"${full?' hidden':''}><h2 data-copy="details">${t.details}</h2>
<div class="field"><label for="name" data-copy="name">${t.name}</label><input id="name" name="name" autocomplete="name" maxlength="80" required></div>
<div class="field"><label for="phone" data-copy="phone">${t.phone}</label><input id="phone" name="phone" type="tel" autocomplete="tel" maxlength="32" placeholder="${t.phoneHint}" data-hint="phoneHint" required></div>
<div class="field"><label for="company" data-copy="company">${t.company}</label><input id="company" name="company" autocomplete="organization" maxlength="100" required></div>
<div class="field"><label for="industry" data-copy="industry">${t.industry}</label><input id="industry" name="industry" maxlength="80" placeholder="${t.industryHint}" data-hint="industryHint" required></div>
<div class="trap" aria-hidden="true"><label for="website">Leave this blank</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
<p class="privacy" data-copy="privacy">${t.privacy}</p><button type="submit">${t.submit}</button><p id="feedback" role="alert"></p><noscript>${t.noscript}</noscript></form>
<div id="done" role="status" tabindex="-1" hidden><h2 data-copy="done">${t.done}</h2><p data-copy="thanks">${t.thanks}</p></div>
<div id="full" role="status" tabindex="-1"${full?'':' hidden'}><h2 data-copy="fullTitle">${t.fullTitle}</h2><p data-copy="fullMessage">${t.fullMessage}</p></div></section></main><footer class="workshop-tools"><div class="tools-in"><h2 data-copy="tools">${t.tools}</h2><ul><li><img src="/assets/whatsapp-hermes-auto-reply/codex-color.svg" alt="" width="25" height="25">ChatGPT Codex</li><li><img src="/assets/whatsapp-hermes-auto-reply/hermes-icon.svg" alt="" width="25" height="25">Hermes Agent</li><li><img src="/assets/brand/nous-research-white.svg" alt="" width="25" height="25">Nous Research</li></ul></div><div class="foot-mark"><div class="foot-glow"></div><img src="/assets/brand/mayan-mark-white.svg" alt="Mayan Labs" width="300" height="228"></div></footer>
<script>
const form=document.querySelector('#registration'),button=form.querySelector('button'),feedback=document.querySelector('#feedback'),done=document.querySelector('#done');
const copy=${JSON.stringify({zh:{...COPY.zh,...FULL_COPY.zh},en:{...COPY.en,...FULL_COPY.en}})}, switches=document.querySelectorAll('[data-language]'), full=document.querySelector('#full');
let language='${initial}', errorKey='';
function render(){const t=copy[language]; document.documentElement.lang=t.lang;document.title=t.title;document.querySelector('meta[name=description]').content=t.description;document.querySelectorAll('[data-copy]').forEach(el=>el.textContent=t[el.dataset.copy]);document.querySelectorAll('[data-hint]').forEach(el=>el.placeholder=t[el.dataset.hint]);switches.forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.language===language)));button.textContent=t[button.disabled?'sending':'submit'];feedback.textContent=errorKey?t[errorKey]:'';const hc=document.querySelector('[data-count]');if(hc){const n=Number(hc.dataset.count),[a,b]=t[n===1?'countOne':'countMany'].split('{n}'),s=document.createElement('strong');s.textContent=n;hc.replaceChildren(a,s,b);}}
switches.forEach(el=>el.addEventListener('click',()=>{language=el.dataset.language;render();const url=new URL(location.href);if(language==='en')url.searchParams.set('lang','en');else url.searchParams.delete('lang');history.replaceState(null,'',url); }));
form.addEventListener('submit',async e=>{e.preventDefault();if(button.disabled||form.hidden)return;button.disabled=true;errorKey='';render();try{const res=await fetch(form.action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(form)))});const data=await res.json();if(res.status===409&&data.code==='registration_full'){form.hidden=true;full.hidden=false;const hc=document.querySelector('[data-count]');if(hc)hc.hidden=true;full.focus();return;}if(!res.ok||!data.ok){errorKey=data.code==='session_unavailable'?'sessionUnavailable':data.error===copy.en.phoneError?'phoneError':data.error===copy.en.requiredError?'requiredError':'failed';return;}form.reset();form.hidden=true;done.hidden=false;done.focus();}catch{errorKey='failed';}finally{button.disabled=false;render();}});
</script></body></html>`;
}
