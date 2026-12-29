import { ProviderError } from './twilio.mjs';

export function recoverUncertain(ledger) {
  for(const record of Object.values(ledger)){
    if(record.status==='sending')record.status='unknown';
  }
}

function suppress(state, output){
  if(output.channel!=='sms')return false;
  if(state.contacts[output.to]?.optedOut)return true;
  const lead=state.leads.find(l=>l.id===output.leadId);
  if(!lead)return true;
  if(['closed','completed','opted_out','staff_owned'].includes(lead.status))return true;
  if(output.kind==='reminder'&&(lead.phase!=='window'||lead.status!=='awaiting_window'||!lead.reminderPermission))return true;
  if(output.kind==='confirmation')return lead.status!=='confirmed'||!lead.confirmationSent;
  if(lead.status==='confirmed')return true;
  if(['emergency_review','urgent_review'].includes(lead.status)&&!['safety','urgent'].includes(output.kind))return true;
  return false;
}

/**
 * Dispatch one committed snapshot using a serialized worker. The checkpoint must
 * commit claims durably before the provider call. A response lost after acceptance
 * is uncertain; never automatically resend it. A later signed callback may reconcile it.
 */
export async function dispatchOutbox({state,ledger,twilio,checkpoint,staffNumber,staffSmsOptIn=false}){
  if(typeof checkpoint!=='function')throw new Error('A durable checkpoint callback is required.');
  for(const output of state.outbox){
    if(Object.hasOwn(ledger,output.id))continue;
    if(output.channel==='carrier'||suppress(state,output)){
      ledger[output.id]={status:'suppressed'};await checkpoint(ledger);continue;
    }
    if(output.channel==='staff'&&(!staffNumber||!staffSmsOptIn)){
      ledger[output.id]={status:'sheet-only'};await checkpoint(ledger);continue;
    }
    const to=output.channel==='staff'?staffNumber:output.to;
    ledger[output.id]={status:'sending',recipient:to};
    await checkpoint(ledger);
    try{
      const result=await twilio.send({id:output.id,to,text:output.text});
      Object.assign(ledger[output.id],{status:'accepted',sid:result.sid,providerStatus:result.status,segments:result.segments});
    }catch(err){
      const rejected=err instanceof ProviderError&&err.status>=400&&err.status<500&&![408,429].includes(err.status);
      ledger[output.id].status=rejected?'rejected':'unknown';
      ledger[output.id].error=rejected?'Provider rejected the message. Review configuration.':'Delivery uncertain. Reconcile before sending again.';
    }
    await checkpoint(ledger);
  }
  return ledger;
}
