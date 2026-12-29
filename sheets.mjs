import { createSign } from 'node:crypto';
import { metrics } from './workflow.mjs';
import { ProviderError } from './twilio.mjs';

export const tabs = [
  { id:81001,title:'BayVerb - Queue' },
  { id:81002,title:'BayVerb - Consent' },
  { id:81003,title:'BayVerb - Activity' },
  { id:81004,title:'BayVerb - Delivery' },
  { id:81005,title:'BayVerb - Summary' }
];

export function projectRows(state, ledger = {}) {
  const m = metrics(state);
  return [
    { ...tabs[0], rows:[
      ['Request ID','Customer','Phone','Town','Issue','Status','Preferred window','Confirmed window','Missed calls','Reminder due','Reminder sent','Updated'],
      ...state.leads.map(l=>[l.id,l.name,l.phone,l.town,l.issue,l.status,l.preferred,l.confirmedWindow,l.callCount,l.reminderDue,l.reminderSentAt,l.updatedAt])
    ]},
    { ...tabs[1],rows:[
      ['Request ID','Fictional phone / customer phone','Consent event','Date/time','Source','Evidence','Current opt-out'],
      ...Object.entries(state.contacts).flatMap(([phone,c])=>c.consent.map(event=>[event.leadId,phone,event.kind,event.at,event.source,event.evidence,c.optedOut?'YES':'NO']))
    ]},
    { ...tabs[2],rows:[
      ['Timestamp','Request ID','Activity'],...state.activity.map(a=>[a.at,a.leadId??'',a.message])
    ]},
    { ...tabs[3],rows:[
      ['Output ID','Request ID','Channel','Type','Destination','Body','Created','Dispatch state','Provider SID','Provider status','Segments'],
      ...state.outbox.map(o=>[o.id,o.leadId,o.channel,o.kind,ledger[o.id]?.recipient??(o.channel==='staff'?'Demo Service Company dispatch queue':o.to),o.text,o.at,ledger[o.id]?.status??'pending',ledger[o.id]?.sid,ledger[o.id]?.providerStatus,ledger[o.id]?.segments])
    ]},
    { ...tabs[4],rows:[
      ['Metric','Count'],['Missed calls',m.missedCalls],['Qualified routine requests',m.qualified],
      ['Pending staff',m.pending],['Confirmed visits',m.confirmed],['Completed visits',m.completed],['Reminders created',m.reminders],['Opt-outs',m.optOuts]
    ]}
  ];
}
function cell(value) {
  // Use explicit strings for caller IDs and customer input, including strings beginning with "=".
  if (value === null || value === undefined || value === '') return {};
  return {userEnteredValue:typeof value==='number'?{numberValue:value}:{stringValue:String(value)}};
}
function buildRequests(remote, projections, setup) {
  const requests=[];
  for(const tab of projections){
    const existing=remote.find(s=>s.properties.sheetId===tab.id);
    const byName=remote.find(s=>s.properties.title===tab.title);
    if ((existing && existing.properties.title!==tab.title) || (byName && byName.properties.sheetId!==tab.id)) throw new Error('Managed tab identity conflict. Use a dedicated BayVerb workbook.');
    const width=Math.max(1,...tab.rows.map(row=>row.length)),height=tab.rows.length;
    if(!existing){
      if(!setup)throw new Error('Managed tab is missing. Run approved workbook setup first.');
      requests.push({addSheet:{properties:{sheetId:tab.id,title:tab.title,gridProperties:{rowCount:Math.max(100,height),columnCount:Math.max(16,width),frozenRowCount:1}}}});
    }
    const old=existing?.properties.gridProperties??{rowCount:100,columnCount:16};
    const rowCount=Math.max(old.rowCount,height);
    const columnCount=Math.max(old.columnCount,width);
    if(existing&&(rowCount!==old.rowCount||columnCount!==old.columnCount)){
      requests.push({updateSheetProperties:{properties:{sheetId:tab.id,gridProperties:{rowCount,columnCount}},fields:'gridProperties.rowCount,gridProperties.columnCount'}});
    }
    // One atomic batch; the unused cells in the managed range are cleared, preventing stale rows.
    requests.push({updateCells:{range:{sheetId:tab.id,startRowIndex:0,endRowIndex:rowCount,startColumnIndex:0,endColumnIndex:columnCount},fields:'userEnteredValue',rows:tab.rows.map(row=>({values:row.map(cell)}))}});
  }
  return requests;
}
export function createSheetsClient({spreadsheetId,getAccessToken},fetcher){
  if (!spreadsheetId||typeof getAccessToken!=='function'||typeof fetcher!=='function') throw new Error('Explicit Sheets configuration and transport required.');
  const base='https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(spreadsheetId);
  async function request(url, init={}){
    const token=await getAccessToken();
    if(!token)throw new Error('Sheets access token unavailable.');
    const res=await fetcher(url,{...init,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
    if(!res.ok)throw new ProviderError('Google Sheets',res.status);
    return res.json();
  }
  return {
    async sync(state,ledger,{setup=false}={}){
      const projections=projectRows(state,ledger);
      const metadata=await request(base+'?fields=sheets(properties(sheetId,title,gridProperties))');
      const requests=buildRequests(metadata.sheets??[],projections,setup);
      await request(base+':batchUpdate',{method:'POST',body:JSON.stringify({requests})});
      return projections.map(tab=>({title:tab.title,rows:tab.rows.length-1}));
    }
  };
}

/** Optional direct service-account token exchange. For production, prefer a client-owned workload identity or Google Auth library. */
export function createServiceAccountTokenProvider({clientEmail,privateKey,fetcher,clock=Date.now}){
  if(!clientEmail||!privateKey||typeof fetcher!=='function')throw new Error('Service account runtime credentials required.');
  const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  let cached=null;
  return async function getAccessToken(){
    const seconds=Math.floor(clock()/1000);
    if(cached&&cached.expires>seconds+60)return cached.token;
    const audience='https://oauth2.googleapis.com/token';
    const header=encode({alg:'RS256',typ:'JWT'});
    const claims=encode({iss:clientEmail,scope:'https://www.googleapis.com/auth/spreadsheets',aud:audience,iat:seconds,exp:seconds+3600});
    const unsigned=header+'.'+claims;
    const signature=createSign('RSA-SHA256').update(unsigned).end().sign(privateKey,'base64url');
    const response=await fetcher(audience,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
      grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:unsigned+'.'+signature
    }).toString()});
    if(!response.ok)throw new ProviderError('Google authorization',response.status);
    const data=await response.json();
    if(!data.access_token||!Number.isFinite(Number(data.expires_in)))throw new Error('Invalid token response.');
    cached={token:data.access_token,expires:seconds+Number(data.expires_in)};
    return cached.token;
  };
}
