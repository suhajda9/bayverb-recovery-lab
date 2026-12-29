import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const project = path.dirname(fileURLToPath(import.meta.url));
const port = 8379;
const base = 'http://127.0.0.1:' + port;
const phone = '+15085550142';
const to = '+15085550168';

async function start(dataFile) {
  const child = spawn(process.execPath,[path.join(project,'server.mjs')],{
    env:{...process.env,BAYVERB_LAB_PORT:String(port),BAYVERB_LAB_DATA:dataFile},stdio:['ignore','pipe','pipe']
  });
  try {
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Lab startup timed out.')),5000);
      function finish(error) {clearTimeout(timer);error?reject(error):resolve();}
      child.once('error',finish);
      child.once('exit',code=>finish(new Error('Lab exited early: '+code)));
      child.stdout.on('data',chunk=>{if(String(chunk).includes('Recovery Lab'))finish();});
      child.stderr.on('data',chunk=>{if(String(chunk).includes('Could not start'))finish(new Error(String(chunk)));});
    });
    return child;
  } catch(err){child.kill();throw err;}
}
async function stop(child) {
  if(!child||child.exitCode!==null)return;
  await new Promise(resolve=>{child.once('exit',resolve);child.kill();});
}
async function send(route, payload, form=false, options={}) {
  const response=await fetch(base+route,{method:'POST',headers:{'Content-Type':form?'application/x-www-form-urlencoded':'application/json',...options},body:form?new URLSearchParams(payload):JSON.stringify(payload)});
  return {code:response.status,data:await response.json()};
}
const state = async()=> (await fetch(base+'/api/state')).json();

test('HTTP webhooks, local persistence, restart, follow-up, and fake-only transport',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bayverb-recovery-test-'));
  const file=path.join(dir,'state.json');
  let child;
  try{
    child=await start(file);
    assert.equal((await fetch(base+'/')).status,200);
    assert.equal((await fetch(base+'/app.js')).status,200);
    let response=await send('/api/simulate/voice',{CallSid:'CA_test',From:phone,To:to},true);
    assert.equal(response.code,200);assert.equal(response.data.state.metrics.missedCalls,1);assert.equal(response.data.state.metrics.texts,0);
    response=await send('/api/simulate/voice',{CallSid:'CA_test',From:phone,To:to},true);
    assert.equal(response.data.result.duplicate,true);
    response=await send('/api/simulate/voice',{CallSid:'CA_other',From:'+15082821000',To:to},true);
    assert.equal(response.code,400);
    response=await send('/api/simulate/sms',{MessageSid:'SM_block',From:phone,To:to,Body:'SERVICE'},false,{'Origin':'https://example.com'});
    assert.equal(response.code,403);
    const replies=['SERVICE','Maya Collins','Franklin, MA','Upstairs heat is weak.','REMIND YES'];
    for(let i=0;i<replies.length;i++){
      const event=await send('/api/simulate/sms',{MessageSid:'SM_test'+i,From:phone,To:to,Body:replies[i]},true);
      assert.equal(event.code,200);
    }
    let v=await state();assert.equal(v.metrics.qualified,1);assert.ok(v.leads[0].reminderDue);
    const first=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(first.leads[0].reminderPermission,true);
    await stop(child);child=await start(file);
    v=await state();assert.equal(v.metrics.missedCalls,1);assert.equal(v.leads[0].reminderPermission,true);
    response=await send('/api/clock',{action:'next'});
    assert.equal(response.data.result.sent,1);
    response=await send('/api/clock',{action:'day'});
    assert.equal(response.data.result.sent,0);
    for(const [i,body] of ['Wednesday morning','CONFIRM YES'].entries()){
      response=await send('/api/simulate/sms',{MessageSid:'SM_book'+i,From:phone,To:to,Body:body});
      assert.equal(response.code,200);
    }
    const id=response.data.result.leadId;
    response=await send('/api/staff',{leadId:id,action:'confirm',window:'Wednesday 9–11 AM'});
    assert.equal(response.code,200);assert.equal(response.data.state.metrics.confirmed,1);
    assert.equal(response.data.state.outbox.filter(item=>item.kind==='confirmation').length,1);
    assert.equal(response.data.state.transport,'MOCK ONLY');
    assert.ok(response.data.state.outbox.every(item=>item.status==='simulated'));
    response=await send('/api/staff',{leadId:id,action:'complete'});
    assert.equal(response.data.state.metrics.completed,1);
    response=await send('/api/integrations/test',{});
    assert.equal(response.code,200);assert.equal(response.data.result.mode,'MOCK ONLY');
    assert.equal(response.data.result.sheets.length,5);assert.equal(response.data.result.duplicates,0);
    assert.equal(response.data.state.metrics.completed,1); // Connector test is isolated.
    response=await send('/api/reset',{});
    assert.equal(response.data.state.leads.length,0);
  }finally{await stop(child);fs.rmSync(dir,{recursive:true,force:true});}
});
