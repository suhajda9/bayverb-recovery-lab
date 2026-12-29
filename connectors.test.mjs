import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import {newState,onMissedCall,onInboundSms} from './workflow.mjs';
import {signForm,verifyForm,receiveWebhook,receiveStatus,createTwilioClient,XML_EMPTY} from './twilio.mjs';
import {createSheetsClient,createServiceAccountTokenProvider,tabs} from './sheets.mjs';
import {dispatchOutbox,recoverUncertain} from './outbox.mjs';
import {mockConfiguration,mockProviders} from './mock.mjs';
import {runConnectorDemo} from './demo.mjs';
const now=Date.parse('2026-12-29T15:00:00Z');
const phone='+15085550142';
const ca='CA'+'4'.repeat(32);
const sm='SM'+'5'.repeat(32);
function fixture(){
  const config=mockConfiguration(),mock=mockProviders(config);
  const twilio=createTwilioClient(config,mock.fetcher);
  const sheets=createSheetsClient({spreadsheetId:config.spreadsheetId,getAccessToken:mock.getAccessToken},mock.fetcher);
  const state=newState(),ledger={},checkpoints=[];
  const flush=()=>dispatchOutbox({state,ledger,twilio,checkpoint:async l=>checkpoints.push(structuredClone(l)),staffNumber:config.staffNumber,staffSmsOptIn:true});
  return {config,mock,twilio,sheets,state,ledger,checkpoints,flush};
}
function signed(config,kind,fields){
  const url=kind==='voice'?config.voiceUrl:config.smsUrl;
  const form=new URLSearchParams({AccountSid:config.accountSid,To:config.overflowNumber,From:phone,...fields});
  return {kind,url,form,signature:signForm(url,form,config.authToken)};
}

test('form signature is order-independent, rejects modified fields and URL',()=>{
  const {config}=fixture();
  const form=new URLSearchParams([['A','b'],['B','c']]);
  const signature=signForm(config.smsUrl,form,config.authToken);
  assert.ok(verifyForm(config.smsUrl,new URLSearchParams([['B','c'],['A','b']]),config.authToken,signature));
  assert.equal(verifyForm(config.voiceUrl,form,config.authToken,signature),false);
  form.set('A','x');assert.equal(verifyForm(config.smsUrl,form,config.authToken,signature),false);
});
test('verified Twilio webhooks produce TwiML, dedupe and reject account mismatch',()=>{
  const {config,state}=fixture();
  const call=signed(config,'voice',{CallSid:ca,Direction:'inbound'});
  const result=receiveWebhook(state,call,config,now);
  assert.match(result.body,/<Say>.*SERVICE.*<\/Say><Hangup\/>/);
  assert.equal(state.outbox.filter(o=>o.channel==='sms').length,0);
  assert.equal(receiveWebhook(state,call,config,now).result.duplicate,true);
  const sms=signed(config,'sms',{MessageSid:sm,Body:'SERVICE',NumMedia:'0'});
  assert.equal(receiveWebhook(state,sms,config,now).body,XML_EMPTY);
  assert.equal(state.leads[0].phase,'name');
  assert.throws(()=>receiveWebhook(state,{...sms,signature:'bad'},config,now),/signature/);
  assert.throws(()=>receiveWebhook(state,signed(config,'sms',{AccountSid:'AC'+'9'.repeat(32),MessageSid:sm,Body:'SERVICE'}),config,now),/account/);
});
test('duplicate signed form keys and misrouted caller are rejected before state change',()=>{
  const {config,state}=fixture();
  const event=signed(config,'voice',{CallSid:ca,Direction:'inbound'});
  event.form.append('From','+15085550143');
  event.signature=signForm(event.url,event.form,config.authToken);
  assert.throws(()=>receiveWebhook(state,event,config,now),/Duplicate/);
  assert.throws(()=>receiveWebhook(state,signed(config,'voice',{CallSid:ca,To:'+15085550142',Direction:'inbound'}),config,now),/destination/);
  assert.equal(state.leads.length,0);
});
test('outbox claim is checkpointed before mock send; replay never sends twice',async()=>{
  const f=fixture();
  onMissedCall(f.state,{phone,callSid:ca},now);
  await f.flush();await f.flush();
  assert.equal(f.mock.messages.length,1);
  assert.equal(f.checkpoints[0]['OUT-1'].status,'sending');
  assert.equal(f.ledger['OUT-1'].status,'accepted');
  assert.equal(f.mock.messages[0].To,f.config.staffNumber);
});
test('no staff opt-in leaves a sheet-only alert',async()=>{
  const f=fixture();
  onMissedCall(f.state,{phone,callSid:ca},now);
  await dispatchOutbox({state:f.state,ledger:f.ledger,twilio:f.twilio,checkpoint:async()=>{},staffNumber:f.config.staffNumber,staffSmsOptIn:false});
  assert.equal(f.mock.messages.length,0);assert.equal(f.ledger['OUT-1'].status,'sheet-only');
});
test('opt-out before dispatch suppresses queued customer messages and carrier reply',async()=>{
  const f=fixture();
  onInboundSms(f.state,{phone,messageSid:sm,body:'SERVICE'},now);
  onInboundSms(f.state,{phone,messageSid:'SM'+'6'.repeat(32),body:'STOP',optOutType:'STOP'},now);
  await f.flush();
  assert.ok(f.mock.messages.every(m=>m.To!==phone));
  assert.equal(f.ledger['OUT-1'].status,'suppressed');
});
test('provider rejection and ambiguous response are held without duplicate sends',async()=>{
  const f=fixture();
  onMissedCall(f.state,{phone,callSid:ca},now);
  f.mock.failNext(400);await f.flush();await f.flush();
  assert.equal(f.ledger['OUT-1'].status,'rejected');assert.equal(f.mock.messages.length,0);
  onInboundSms(f.state,{phone,messageSid:sm,body:'SERVICE'},now);
  f.mock.failNext('lost-response');await f.flush();await f.flush();
  assert.equal(f.ledger['OUT-2'].status,'unknown');assert.equal(f.mock.messages.length,1);
  const accepted=f.mock.messages[0];
  const form=new URLSearchParams({AccountSid:f.config.accountSid,MessageSid:accepted.sid,MessageStatus:'delivered'});
  receiveStatus(f.ledger,{url:accepted.StatusCallback,form,signature:signForm(accepted.StatusCallback,form,f.config.authToken)},f.config);
  assert.equal(f.ledger['OUT-2'].providerStatus,'delivered');
  const late=new URLSearchParams({...Object.fromEntries(form),MessageStatus:'queued'});
  receiveStatus(f.ledger,{url:accepted.StatusCallback,form:late,signature:signForm(accepted.StatusCallback,late,f.config.authToken)},f.config);
  assert.equal(f.ledger['OUT-2'].providerStatus,'delivered');
});
test('restart with uncertain claim does not retry or duplicate message',async()=>{
  const f=fixture();onMissedCall(f.state,{phone,callSid:ca},now);
  f.ledger['OUT-1']={status:'sending',recipient:f.config.staffNumber};
  recoverUncertain(f.ledger);await f.flush();
  assert.equal(f.ledger['OUT-1'].status,'unknown');assert.equal(f.mock.messages.length,0);
});
test('mock Sheets setup creates owned tabs, refreshes without duplicates and clears stale rows',async()=>{
  const f=fixture();onMissedCall(f.state,{phone,callSid:ca},now);await f.flush();
  await assert.rejects(f.sheets.sync(f.state,f.ledger),/setup/);
  await f.sheets.sync(f.state,f.ledger,{setup:true});await f.sheets.sync(f.state,f.ledger);
  assert.equal(f.mock.sheets.size,6);assert.equal(f.mock.sheets.get(tabs[0].id).rows.length,2);
  assert.equal(f.mock.sheets.get(0).rows[0][0],'Unrelated tab preserved');
  await f.sheets.sync(newState(),{});
  assert.equal(f.mock.sheets.get(tabs[0].id).rows.length,1);
});
test('sheet names and ids must match; user data stored as literal strings',async()=>{
  const f=fixture();
  onInboundSms(f.state,{phone,messageSid:sm,body:'SERVICE'},now);
  onInboundSms(f.state,{phone,messageSid:'SM'+'7'.repeat(32),body:'=IMPORTXML("https://example.invalid")'},now);
  let literal=false;
  const sheets=createSheetsClient({spreadsheetId:f.config.spreadsheetId,getAccessToken:f.mock.getAccessToken},async(url,req)=>{
    if(req.method==='POST'){
      const update=JSON.parse(req.body).requests.find(r=>r.updateCells?.range.sheetId===tabs[0].id);
      if(update)literal=update.updateCells.rows[1].values[1].userEnteredValue.stringValue.startsWith('=');
    }
    return f.mock.fetcher(url,req);
  });
  await sheets.sync(f.state,f.ledger,{setup:true});assert.equal(literal,true);
  f.mock.sheets.get(tabs[0].id).properties.title='Unrelated personal tab';
  await assert.rejects(sheets.sync(f.state,f.ledger),/identity conflict/);
});
test('local OAuth service-account connector signs JWT with Sheets-only scope and caches access token',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  let exchanges=0;
  const get=createServiceAccountTokenProvider({clientEmail:'synthetic@example.invalid',privateKey,clock:()=>now,fetcher:async(url,req)=>{
    assert.equal(url,'https://oauth2.googleapis.com/token');exchanges++;
    const assertion=new URLSearchParams(req.body).get('assertion');
    const [header,claims,signature]=assertion.split('.');
    assert.equal(verify('RSA-SHA256',Buffer.from(header+'.'+claims),publicKey,Buffer.from(signature,'base64url')),true);
    const data=JSON.parse(Buffer.from(claims,'base64url'));
    assert.equal(data.scope,'https://www.googleapis.com/auth/spreadsheets');assert.equal(data.exp-data.iat,3600);
    return {ok:true,json:async()=>({access_token:'synthetic_access_token',expires_in:3600})};
  }});
  assert.equal(await get(),'synthetic_access_token');assert.equal(await get(),'synthetic_access_token');assert.equal(exchanges,1);
});
test('full signed mock provider integration passes end-to-end and preserves unrelated sheet',async()=>{
  const report=await runConnectorDemo();
  assert.equal(report.mode,'MOCK ONLY');assert.equal(report.syntheticEvents,15);assert.equal(report.sheets.length,5);
  assert.equal(report.duplicates,0);assert.equal(report.confirmedDelivery,'delivered');
  assert.equal(report.preview.find(tab=>tab.title===tabs[3].title).rows[1][4],'+15085550199');assert.equal(report.metrics.reminders,1);
  assert.equal(report.metrics.optOuts,1);assert.equal(report.metrics.confirmed,1);assert.equal(report.untouchedTab,true);
});
