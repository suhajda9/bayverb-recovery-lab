import test from 'node:test';
import assert from 'node:assert/strict';
import { newState, onMissedCall, onInboundSms, onStaffAction, processReminders, metrics } from './workflow.mjs';

const a = '+15085550142';
const b = '+15085550143';
const start = Date.parse('2026-12-29T15:00:00Z');
const day = 86400000;
let sid = 0;
function call(s, phone = a, now = start) { return onMissedCall(s,{callSid:'CA'+(++sid),phone},now); }
function text(s, body, phone = a, now = start, optOutType) {
  return onInboundSms(s,{messageSid:'SM'+(++sid),phone,body,optOutType},now);
}
const replies = ['SERVICE','Maya Collins','Franklin, MA','Upstairs heating is weak.'];
function intake(s, phone = a, now = start) { call(s,phone,now); for(const reply of replies)text(s,reply,phone,now); return s.leads.at(-1); }
function permitted(s, phone = a, now = start){const l=intake(s,phone,now);text(s,'REMIND YES',phone,now);return l;}
function routine(s, phone = a, confirmConsent = true){const l=permitted(s,phone);text(s,'Wednesday morning',phone);text(s,confirmConsent?'CONFIRM YES':'CONFIRM NO',phone);return l;}
function count(s, kind) { return s.outbox.filter(item=>item.kind===kind).length; }

test('missed call records alert and never sends unsolicited SMS',()=>{
  const s=newState();const {leadId}=call(s);
  assert.equal(s.leads.length,1);assert.equal(s.leads[0].id,leadId);
  assert.equal(s.leads[0].status,'callback');assert.equal(count(s,'missed-call'),1);
  assert.equal(metrics(s).texts,0);assert.equal(s.leads[0].reminderDue,null);
  processReminders(s,start+day*3);assert.equal(metrics(s).texts,0);
});
test('duplicate call webhook is idempotent, repeat caller reuses open lead',()=>{
  const s=newState();const event={callSid:'CA_DUP',phone:a};
  onMissedCall(s,event,start);assert.equal(onMissedCall(s,event,start).duplicate,true);
  call(s);assert.equal(s.leads.length,1);assert.equal(metrics(s).missedCalls,2);assert.equal(count(s,'missed-call'),2);
});
test('duplicate text event cannot advance the intake twice',()=>{
  const s=newState();call(s);const event={messageSid:'SM_DUP',phone:a,body:'SERVICE'};
  onInboundSms(s,event,start);assert.equal(onInboundSms(s,event,start).duplicate,true);
  assert.equal(s.leads[0].phase,'name');assert.equal(count(s,'intake'),1);
});
test('separate customers maintain separate state',()=>{
  const s=newState();call(s,a);call(s,b);text(s,'SERVICE',a);text(s,'Jordan',a);
  assert.equal(s.leads.find(l=>l.phone===b).phase,'await_service');
  assert.equal(s.leads.find(l=>l.phone===a).name,'Jordan');
});
test('routine intake and confirmed booking, with requested confirmation',()=>{
  const s=newState();const l=routine(s);
  assert.equal(l.status,'pending_staff');assert.equal(l.preferred,'Wednesday morning');
  assert.equal(l.reminderDue,null);assert.equal(l.confirmationPermission,true);
  assert.equal(metrics(s).qualified,1);assert.equal(metrics(s).confirmed,0);
  onStaffAction(s,{leadId:l.id,action:'confirm',window:'Wednesday 9–11 AM'},start+60000);
  assert.equal(l.status,'confirmed');assert.equal(count(s,'confirmation'),1);
  assert.throws(()=>onStaffAction(s,{leadId:l.id,action:'confirm',window:'Wednesday 9–11 AM'},start+61000));
  assert.equal(count(s,'confirmation'),1);
  onStaffAction(s,{leadId:l.id,action:'complete'},start+day);
  assert.equal(metrics(s).completed,1);assert.equal(metrics(s).confirmed,1);
});
test('staff confirmation without request for text produces only staff instruction',()=>{
  const s=newState();const l=routine(s,a,false);
  onStaffAction(s,{leadId:l.id,action:'confirm',window:'Friday 10 AM'},start);
  assert.equal(l.confirmationSent,false);assert.equal(count(s,'confirmation'),0);
  assert.equal(count(s,'manual-confirmation'),1);
});
test('explicit reminder permission sends exactly one reminder when due',()=>{
  const s=newState();const l=permitted(s);
  assert.equal(Date.parse(l.reminderDue),start+day);
  assert.equal(processReminders(s,start+day-1).sent,0);
  assert.equal(processReminders(s,start+day).sent,1);
  assert.equal(processReminders(s,start+day*2).sent,0);assert.equal(count(s,'reminder'),1);
});
test('declined or ambiguous reminder permission schedules nothing',()=>{
  for(const response of ['REMIND NO','maybe','YES']){
    const s=newState();const l=intake(s);text(s,response);
    assert.equal(l.reminderDue,null);processReminders(s,start+day*3);assert.equal(count(s,'reminder'),0);
  }
});
test('staff takeover suppresses scheduled reminders',()=>{
  const s=newState();const l=permitted(s);
  onStaffAction(s,{leadId:l.id,action:'takeover'},start+1000);
  assert.equal(l.reminderDue,null);processReminders(s,start+day);assert.equal(count(s,'reminder'),0);
});
test('STOP clears permission, blocks all subsequent SMS, and START requires fresh consent',()=>{
  const s=newState();const l=permitted(s);
  text(s,'STOP');assert.equal(s.contacts[a].optedOut,true);assert.equal(l.reminderDue,null);
  const sent=metrics(s).texts;text(s,'SERVICE');processReminders(s,start+day);
  assert.equal(metrics(s).texts,sent);assert.equal(count(s,'stop-confirmation'),1);
  text(s,'START');assert.equal(s.contacts[a].optedOut,false);
  text(s,'SERVICE');assert.equal(s.leads.length,2);
  assert.equal(s.leads.at(-1).reminderPermission,false);
});
test('provider STOP event suppresses additional application confirmation',()=>{
  const s=newState();permitted(s);
  text(s,'STOP',a,start,'STOP');assert.equal(count(s,'stop-confirmation'),0);
  assert.equal(s.contacts[a].optedOut,true);
});
test('appointment permission is revoked by STOP before staff action',()=>{
  const s=newState();const l=routine(s);
  text(s,'STOP');assert.equal(l.confirmationPermission,false);
  onStaffAction(s,{leadId:l.id,action:'takeover'},start);
  onStaffAction(s,{leadId:l.id,action:'confirm',window:'Friday AM'},start);
  assert.equal(count(s,'confirmation'),0);
});
test('urgent no-heat inquiry escalates and requires staff review',()=>{
  const s=newState();call(s);text(s,'SERVICE');text(s,'Sam');text(s,'Millis');text(s,'We have no heat.');
  const l=s.leads[0];assert.equal(l.status,'urgent_review');assert.equal(l.reminderDue,null);
  assert.equal(count(s,'urgent-alert'),1);assert.equal(count(s,'urgent'),1);
  assert.throws(()=>onStaffAction(s,{leadId:l.id,action:'confirm',window:'Today'},start));
  const sent=metrics(s).texts;text(s,'SERVICE');assert.equal(metrics(s).texts,sent);
  assert.equal(s.leads.length,1);
});
test('gas odor and carbon monoxide are safety escalations, not bookings',()=>{
  for(const body of ['I smell gas near the furnace','carbon monoxide alarm is sounding']){
    const s=newState();call(s);text(s,body);
    assert.equal(s.leads[0].status,'emergency_review');assert.equal(count(s,'safety-alert'),1);
    assert.equal(count(s,'safety'),1);assert.equal(s.leads[0].reminderDue,null);
  }
});
test('opted-out safety inquiry produces a staff alert without customer SMS',()=>{
  const s=newState();call(s);text(s,'STOP');const sent=metrics(s).texts;
  text(s,'I smell gas');assert.equal(metrics(s).texts,sent);assert.equal(count(s,'urgent-opted-out-inbound'),1);
});
test('after-hours and weekend reminders defer to the next service window',()=>{
  const fri = Date.parse('2027-01-01T15:00:00Z');
  const mon = Date.parse('2027-01-04T12:00:00Z'); // 7 AM Eastern
  const s=newState();const l=permitted(s,a,fri);
  assert.equal(Date.parse(l.reminderDue),mon);
  assert.equal(processReminders(s,fri+day).sent,0);
  assert.equal(processReminders(s,mon).sent,1);
});
test('closed request cancels automation and new service creates a new lead',()=>{
  const s=newState();const l=permitted(s);
  onStaffAction(s,{leadId:l.id,action:'close'},start);
  assert.equal(processReminders(s,start+day).sent,0);
  text(s,'SERVICE');assert.equal(s.leads.length,2);
  assert.equal(s.leads[1].phase,'name');assert.equal(s.leads[1].history.at(-1).text,'SERVICE');
});
test('persisted state retains deduplication, permission and reminder schedule',()=>{
  const s=newState();const l=permitted(s);
  const restored=JSON.parse(JSON.stringify(s));
  assert.deepEqual(restored,s);assert.equal(restored.contacts[a].consent.at(-1).kind,'one-reminder');
  assert.equal(processReminders(restored,Date.parse(l.reminderDue)).sent,1);
  assert.equal(processReminders(restored,start+day*2).sent,0);
});
test('continued emergency messages stay with staff; urgent can upgrade to safety',()=>{
  const s=newState();call(s);text(s,'No heat in our house');
  text(s,'I smell gas now');assert.equal(s.leads[0].status,'emergency_review');assert.equal(count(s,'safety'),1);
  text(s,'Still no heat');text(s,'Still smell gas');
  assert.equal(s.leads[0].status,'emergency_review');assert.equal(count(s,'safety'),1);
  assert.equal(count(s,'staff-message'),2);
});
