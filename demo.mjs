import { fileURLToPath } from 'node:url';
import { newState, onStaffAction, processReminders, metrics } from './workflow.mjs';
import { createTwilioClient, receiveWebhook, receiveStatus, signForm } from './twilio.mjs';
import { createSheetsClient, tabs } from './sheets.mjs';
import { dispatchOutbox } from './outbox.mjs';
import { mockConfiguration, mockProviders } from './mock.mjs';

export async function runConnectorDemo(){
  const config=mockConfiguration(),mock=mockProviders(config);
  const twilio=createTwilioClient(config,mock.fetcher);
  const sheets=createSheetsClient({spreadsheetId:config.spreadsheetId,getAccessToken:mock.getAccessToken},mock.fetcher);
  const state=newState(),ledger={};
  let durableClaims=0,sequence=0;
  const start=Date.parse('2026-12-29T15:00:00Z');
  let now=start;
  // Checkpoints are counted and cloned here. In production the worker must persist claims in its durable store.
  const checkpoint=async records=>{structuredClone(records);durableClaims++;};
  async function flush(){
    await dispatchOutbox({state,ledger,twilio,checkpoint,staffNumber:config.staffNumber,staffSmsOptIn:true});
  }
  async function event(kind,from,body,extra={}){
    const sid=(kind==='voice'?'CA':'SM')+String(++sequence).padStart(32,'0');
    const fields={AccountSid:config.accountSid,From:from,To:config.overflowNumber,
      ...(kind==='voice'?{CallSid:sid,Direction:'inbound'}:{MessageSid:sid,Body:body,NumMedia:'0'}),...extra};
    const url=kind==='voice'?config.voiceUrl:config.smsUrl;
    const form=new URLSearchParams(fields);
    const response=receiveWebhook(state,{kind,url,form,signature:signForm(url,form,config.authToken)},config,now);
    await flush();
    return response;
  }
  const maya='+15085550142',jordan='+15085550143';
  const voice=await event('voice',maya);
  for(const body of ['SERVICE','Maya Collins','Franklin, MA','Upstairs heating is weak.','REMIND YES','Wednesday morning','CONFIRM YES'])await event('sms',maya,body);
  onStaffAction(state,{leadId:state.leads[0].id,action:'confirm',window:'Wednesday 9–11 AM'},now);await flush();
  await event('voice',jordan);
  for(const body of ['SERVICE','Jordan Lane','Bellingham, MA','Regular maintenance visit.','REMIND YES'])await event('sms',jordan,body);
  now=Date.parse(state.leads[1].reminderDue);
  processReminders(state,now);await flush();
  await event('sms',jordan,'STOP',{OptOutType:'STOP'});
  // Signed carrier callback updates a known output record without sending another message.
  const accepted=mock.messages.find(message=>message.Body.includes('Our team confirmed'));
  const form=new URLSearchParams({AccountSid:config.accountSid,MessageSid:accepted.sid,MessageStatus:'delivered'});
  receiveStatus(ledger,{url:accepted.StatusCallback,form,signature:signForm(accepted.StatusCallback,form,config.authToken)},config);
  await sheets.sync(state,ledger,{setup:true});
  const sheetReport=await sheets.sync(state,ledger); // Repeat replaces rows; no duplicate append.
  const preview=tabs.map(tab=>({title:tab.title,rows:mock.sheets.get(tab.id).rows}));
  return {
    mode:'MOCK ONLY',syntheticEvents:sequence,checkpoints:durableClaims,voiceTwiML:voice.body,
    twilioMessages:mock.messages.length,
    customerMessages:mock.messages.filter(m=>m.To!==config.staffNumber).length,
    staffMessages:mock.messages.filter(m=>m.To===config.staffNumber).length,
    confirmedDelivery:ledger[Object.keys(ledger).find(id=>ledger[id].sid===accepted.sid)]?.providerStatus,
    metrics:metrics(state),sheets:sheetReport,preview,
    duplicates:mock.messages.length-new Set(mock.messages.map(m=>m.StatusCallback)).size,
    untouchedTab:mock.sheets.get(0).rows[0][0]==='Unrelated tab preserved',
    requests:mock.requests.map(r=>({provider:r.provider,operation:r.operation,method:r.method}))
  };
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  const result=await runConnectorDemo();
  console.log(JSON.stringify(result,null,2));
}
