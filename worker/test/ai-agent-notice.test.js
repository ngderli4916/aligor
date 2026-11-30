import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadNotification, AI_AGENT_BATCH, AI_AGENT_CURRENT_BATCH } from '../notify.js';

test('standalone notices distinguish booked cohort schedule from signup time', () => {
  const lead = {id:999, name:'Fixture', phone_e164:'60100000000', company:'Fixture', industry:'Test', created_at:'2026-11-30T09:21:00Z'};
  for (const [batch,date] of [[AI_AGENT_BATCH,'2026-11-26'],[AI_AGENT_CURRENT_BATCH,'2026-12-08']]) {
    const {text} = buildLeadNotification({...lead,batch}, {}, {registrationCount:1});
    assert.ok(text.includes(`批次：${batch}\n上课时间：${date} 12PM - 4PM（马来西亚时间）\n`));
    assert.ok(text.includes('报名时间：2026-11-30 17:21（马来西亚时间 UTC+8）'));
  }
  assert.doesNotMatch(buildLeadNotification({...lead,batch:'PREVIEW-fixture'},{}).text,/上课时间：/);
});
