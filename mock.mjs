import { randomBytes } from 'node:crypto';
const fakePhone=/^\+150855501\d{2}$/;
export function mockConfiguration(){
  return {
    accountSid:'AC'+'1'.repeat(32),apiKeySid:'SK'+'2'.repeat(32),
    apiKeySecret:randomBytes(24).toString('hex'),authToken:randomBytes(24).toString('hex'),
    messagingServiceSid:'MG'+'3'.repeat(32),
    overflowNumber:'+15085550168',staffNumber:'+15085550199',
    voiceUrl:'https://bayverb-test.invalid/webhooks/voice',smsUrl:'https://bayverb-test.invalid/webhooks/sms',
    statusUrl:'https://bayverb-test.invalid/webhooks/status',spreadsheetId:'fictional-bayverb-workbook'
  };
}
export function mockProviders(config) {
  const token='mock-'+randomBytes(12).toString('hex');
  const requests=[];
  const messages=[];
  const sheets=new Map([[0,{properties:{sheetId:0,title:'Sheet1',gridProperties:{rowCount:100,columnCount:26}},rows:[['Unrelated tab preserved']]}]]);
  const response=(status,data)=>({ok:status>=200&&status<300,status,json:async()=>structuredClone(data)});
  let failNext=null;
  async function fetcher(input,init={}){
    const url=new URL(input);
    const method=init.method??'GET';
    if(url.origin==='https://api.twilio.com'){
      const expected='Basic '+Buffer.from(config.apiKeySid+':'+config.apiKeySecret).toString('base64');
      if(method!=='POST'||url.pathname!=='/2010-04-01/Accounts/'+config.accountSid+'/Messages.json'||init.headers?.Authorization!==expected)return response(401,{});
      const fields=Object.fromEntries(new URLSearchParams(init.body));
      if(!fakePhone.test(fields.To)||fields.MessagingServiceSid!==config.messagingServiceSid||!fields.Body)return response(400,{});
      if(failNext){
        const failure=failNext;failNext=null;
        if(failure==='lost-response'){messages.push({sid:'SM'+String(messages.length+1).padStart(32,'0'),...fields});throw new Error('Mock response lost after acceptance.');}
        return response(failure,{});
      }
      const sid='SM'+String(messages.length+1).padStart(32,'0');
      messages.push({sid,...fields});
      requests.push({provider:'Twilio',operation:'messages.create',method,recipient:fields.To,output:new URL(fields.StatusCallback).searchParams.get('output')});
      return response(201,{sid,status:'accepted',num_segments:'0'});
    }
    if(url.origin==='https://sheets.googleapis.com'){
      if(init.headers?.Authorization!=='Bearer '+token)return response(401,{});
      const base='/v4/spreadsheets/'+encodeURIComponent(config.spreadsheetId);
      if(method==='GET'&&url.pathname===base){
        requests.push({provider:'Google Sheets',operation:'spreadsheets.get',method});
        return response(200,{sheets:[...sheets.values()].map(s=>({properties:s.properties}))});
      }
      if(method==='POST'&&url.pathname===base+':batchUpdate'){
        const data=JSON.parse(init.body);
        const candidate=new Map([...sheets].map(([id,s])=>[id,structuredClone(s)]));
        for(const req of data.requests){
          if(req.addSheet){
            const p=req.addSheet.properties;
            if(candidate.has(p.sheetId)||[...candidate.values()].some(s=>s.properties.title===p.title))return response(400,{});
            candidate.set(p.sheetId,{properties:p,rows:[]});
          }else if(req.updateSheetProperties){
            const p=req.updateSheetProperties.properties;
            if(!candidate.has(p.sheetId))return response(400,{});
            candidate.get(p.sheetId).properties.gridProperties={...candidate.get(p.sheetId).properties.gridProperties,...p.gridProperties};
          }else if(req.updateCells){
            const u=req.updateCells,s=candidate.get(u.range.sheetId);
            if(!s||u.fields!=='userEnteredValue'||u.range.endRowIndex>s.properties.gridProperties.rowCount||u.range.endColumnIndex>s.properties.gridProperties.columnCount)return response(400,{});
            const rows=u.rows.map(row=>row.values.map(v=>v.userEnteredValue?.stringValue??v.userEnteredValue?.numberValue??''));
            s.rows=rows; // Whole managed range replaced; unmatched cells cleared.
          }else return response(400,{});
        }
        sheets.clear();for(const [id,s] of candidate)sheets.set(id,s);
        requests.push({provider:'Google Sheets',operation:'spreadsheets.batchUpdate',method});
        return response(200,{replies:data.requests.map(()=>({}))});
      }
    }
    // An unrecognized host is an error. This mock never delegates to network fetch.
    throw new Error('Unexpected mock provider request.');
  }
  return {fetcher,getAccessToken:async()=>token,requests,messages,sheets,failNext:value=>{failNext=value;}};
}
