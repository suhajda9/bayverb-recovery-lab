const $ = id => document.getElementById(id);
const caller = $('caller');
const input = $('body');
const format = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
});
let snapshot;
let selected = null;
let filter = 'all';
let busy = false;
let feedbackTimer;
const draftWindows = new Map();

const statuses = {
  callback: ['Callback needed','wait'], intake: ['Intake in progress','wait'],
  awaiting_window: ['Awaiting availability','wait'], pending_staff: ['Pending staff','wait'],
  staff_owned: ['Staff handling',''], confirmed: ['Visit confirmed','done'],
  completed: ['Visit completed','done'], closed: ['Closed',''], opted_out: ['Opted out','alert'],
  urgent_review: ['Urgent review','alert'], emergency_review: ['Safety review','alert']
};
const actions = {
  takeover: ['Take over','outline'], close: ['Close request','outline'],
  confirm: ['Confirm appointment','primary'], complete: ['Mark completed','primary']
};
function el(tag, cls, value) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (value !== undefined) node.textContent = value;
  return node;
}
function phone(number) {
  return '(' + number.slice(2,5) + ') ' + number.slice(5,8) + '-' + number.slice(8);
}
function date(value) { return value ? format.format(new Date(value)) : '—'; }
function badge(status) {
  const [label, tone] = statuses[status] ?? [status, ''];
  return el('span', 'badge ' + tone, label);
}
function empty(text) { return el('p','empty',text); }
function note(message, error = false) {
  const panel = $('notice');
  panel.textContent = message;
  panel.className = 'notice' + (error ? ' error' : '');
  panel.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { panel.hidden = true; }, 4200);
}

async function read() {
  const res = await fetch('/api/state', {cache:'no-store'});
  if (!res.ok) throw new Error('The local lab is unavailable.');
  return res.json();
}
async function post(route, data) {
  const res = await fetch(route, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data) });
  const payload = await res.json();
  if (!res.ok) throw new Error(payload.error ?? 'Simulation failed.');
  snapshot = payload.state;
  if (payload.result?.leadId) selected = payload.result.leadId;
  return payload.result;
}
function uriId(prefix) { return prefix + crypto.randomUUID().replaceAll('-',''); }
async function sendCall(number = caller.value) {
  return post('/api/simulate/voice', { CallSid:uriId('CA'), From:number, To:'+15085550168', CallStatus:'completed' });
}
async function sendSms(text, number = caller.value) {
  return post('/api/simulate/sms', { MessageSid:uriId('SM'), From:number, To:'+15085550168', Body:text });
}

async function run(operation, success) {
  if (busy) return;
  busy = true;
  try {
    await operation();
    note(success);
  } catch (err) {
    note(err.message, true);
    try { snapshot = await read(); } catch { /* preserve last visible state */ }
  } finally {
    busy = false;
    render();
  }
}

function metric(id, value) { $(id).textContent = String(value); }
function detail(grid, label, value, wide = false) {
  const container = el('div', wide ? 'span-two' : '');
  container.append(el('dt','',label), el('dd','',value || '—'));
  grid.append(container);
}

function drawQueue() {
  const leads = $('leads');
  const details = $('lead-details');
  leads.replaceChildren();
  details.replaceChildren();
  if (!snapshot.leads.length) {
    leads.append(empty('No service requests yet. Simulate a missed call to start.'));
    details.append(empty('When a request arrives, its intake and consent history will appear here.'));
    $('queue-count').textContent = '0 requests';
    return;
  }
  if (!snapshot.leads.some(item => item.id === selected)) selected = snapshot.leads.at(-1).id;
  $('queue-count').textContent = snapshot.leads.length + (snapshot.leads.length === 1 ? ' request' : ' requests');
  for (const lead of [...snapshot.leads].reverse()) {
    const row = el('button','lead-row' + (lead.id === selected ? ' active' : ''));
    row.type = 'button';
    row.setAttribute('aria-pressed', String(lead.id === selected));
    const label = el('div');
    label.append(el('strong','',lead.name || phone(lead.phone)),el('small','',lead.id + ' · ' + (lead.town || 'Unqualified')));
    row.append(label,badge(lead.status));
    row.addEventListener('click',() => {selected = lead.id; caller.value = lead.phone; drawQueue();});
    leads.append(row);
  }
  const lead = snapshot.leads.find(item => item.id === selected);
  const top = el('div','lead-head');
  const heading = el('div');
  heading.append(el('h3','',lead.name || 'Unanswered caller'),el('p','',phone(lead.phone) + ' · ' + lead.id));
  top.append(heading,badge(lead.status)); details.append(top);
  const grid = el('dl','detail-grid');
  detail(grid,'Town',lead.town);
  detail(grid,'Overflow calls',String(lead.callCount));
  detail(grid,'Reported issue',lead.issue,true);
  detail(grid,'Requested window',lead.preferred);
  detail(grid,'Staff-confirmed time',lead.confirmedWindow);
  detail(grid,'Reminder',lead.reminderSentAt ? 'Sent ' + date(lead.reminderSentAt) : lead.reminderDue ? 'Due ' + date(lead.reminderDue) : 'None scheduled');
  detail(grid,'Confirmation',lead.confirmationSent ? 'Sent' : lead.confirmationPermission ? 'Permission recorded' : 'Staff handles');
  details.append(grid);
  const c = snapshot.contacts[lead.phone];
  const consent = c?.consent?.filter(record => record.leadId === lead.id) ?? [];
  const consentMessage = c?.optedOut ? 'OPTED OUT · all customer automation suppressed' : consent.length ? consent.map(item=>item.kind.replaceAll('-',' ') + ' ' + date(item.at)).join(' · ') : 'No customer text permission recorded';
  details.append(el('p','consent-record',consentMessage));

  const section = el('div','staff-actions');
  const row = el('div','button-row');
  const canTake = ['callback','intake','awaiting_window','pending_staff','urgent_review','emergency_review','opted_out'].includes(lead.status);
  const canConfirm = ['pending_staff','staff_owned'].includes(lead.status) && lead.preferred;
  function staffBtn(action) {
    const [label, style] = actions[action];
    const b = el('button',style,label);
    b.type = 'button';
    b.addEventListener('click',() => run(() => post('/api/staff',{leadId:lead.id,action,window:draftWindows.get(lead.id)}),'Staff action recorded.'));
    return b;
  }
  if (canConfirm) {
    const label = el('label','','Staff-approved appointment window');
    const field = el('input');
    field.id = 'confirmed-window';
    label.htmlFor = field.id;
    field.maxLength = 180;
    field.placeholder = 'Wed, 9–11 a.m.';
    field.value = draftWindows.get(lead.id) ?? '';
    field.addEventListener('input',()=>draftWindows.set(lead.id,field.value));
    section.append(label,field,staffBtn('confirm'));
  }
  if (canTake) row.append(staffBtn('takeover'));
  if (lead.status === 'confirmed') row.append(staffBtn('complete'));
  if (!['closed','completed'].includes(lead.status)) row.append(staffBtn('close'));
  if (row.children.length) section.append(row);
  if (section.children.length) details.append(section);
}

function drawOutbox() {
  const list = $('outbox');list.replaceChildren();
  const messages = snapshot.outbox.filter(item => filter === 'all' || item.channel === filter);
  if (!messages.length) { list.append(empty('No simulated messages in this view.')); return; }
  for (const item of [...messages].reverse()) {
    const card = el('article','message ' + item.channel);
    const top = el('div','message-top');
    const title = item.channel === 'sms' ? 'Customer SMS' : item.channel === 'staff' ? 'Staff alert' : 'Carrier reply';
    top.append(el('strong','',title),el('time','',date(item.at)));
    card.append(top,el('p','',item.text),el('small','',item.leadId + ' · ' + item.kind.replaceAll('-',' ') + ' · ' + (item.channel === 'staff' ? 'mock dispatch' : phone(item.to))));
    list.append(card);
  }
}
function drawActivity() {
  const list = $('activity');list.replaceChildren();
  if (!snapshot.activity.length) { list.append(empty('System ready.')); return; }
  for (const item of [...snapshot.activity].reverse()) {
    const row = el('div','activity-item');
    row.append(el('time','',date(item.at)),el('span','',item.leadId ?? 'System'),el('div','',item.message));
    list.append(row);
  }
}
function render() {
  if (!snapshot) return;
  $('clock').textContent = date(snapshot.simulatedNow);
  const m = snapshot.metrics;
  metric('m-calls',m.missedCalls); metric('m-qualified',m.qualified); metric('m-pending',m.pending);
  metric('m-confirmed',m.confirmed); metric('m-completed',m.completed); metric('m-reminders',m.reminders);
  $('advance-due').disabled = !snapshot.leads.some(lead=>lead.reminderDue);
  drawQueue();drawOutbox();drawActivity();
}

$('missed-call').addEventListener('click',()=>run(()=>sendCall(),'Missed call captured. Staff alert queued.'));
$('sms-form').addEventListener('submit',event=>{
  event.preventDefault();
  if (!input.value.trim()) {note('Enter a fictional service message.',true);return;}
  run(async()=>{ await sendSms(input.value); input.value=''; },'Incoming text processed.');
});
for(const button of document.querySelectorAll('[data-message]')) button.addEventListener('click',()=> {
  run(()=>sendSms(button.dataset.message),'Incoming text processed.');
});
for(const button of document.querySelectorAll('[data-filter]')) button.addEventListener('click',()=> {
  filter=button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(b=>{b.classList.toggle('active',b===button); b.setAttribute('aria-pressed',String(b===button));});
  if(snapshot)drawOutbox();
});
$('advance-day').addEventListener('click',()=>run(()=>post('/api/clock',{action:'day'}),'Clock advanced 24 hours. Due reminders checked.'));
$('advance-due').addEventListener('click',()=>run(()=>post('/api/clock',{action:'next'}),'Clock advanced to the next due reminder.'));
$('reset').addEventListener('click',()=>{
  if(confirm('Reset only the fictional lab records and simulated clock?')) run(()=>post('/api/reset',{}),'Synthetic records reset.');
});

const scenarioTexts = {
  routine:['SERVICE','Maya Collins','Franklin, MA','The upstairs heating is weak.','REMIND YES','Wednesday morning','CONFIRM YES'],
  followup:['SERVICE','Jordan Lane','Bellingham, MA','Need a regular AC maintenance visit.','REMIND YES'],
  urgent:['SERVICE','Sam Rivera','Millis, MA','We have no heat.'],
  safety:['SERVICE','Casey Morgan','Medway, MA','I smell gas near the furnace.']
};
for(const button of document.querySelectorAll('[data-scenario]')) button.addEventListener('click',()=>{
  run(async()=>{
    let number = caller.value;
    if(snapshot.leads.some(lead=>lead.phone===number)){
      number=[...caller.options].find(option=>!snapshot.leads.some(lead=>lead.phone===option.value))?.value;
      if(!number)throw new Error('All test callers have records. Reset synthetic data to run another scenario.');
      caller.value=number;
    }
    await sendCall(number);
    for(const message of scenarioTexts[button.dataset.scenario])await sendSms(message,number);
  },'Scenario processed through the workflow engine.');
});

let connectorReport = null;
function drawSheet() {
  const tab = connectorReport?.preview.find(item=>item.title===$('sheet-tab').value);
  if(!tab)return;
  const head=$('sheet-header'),body=$('sheet-body');
  head.replaceChildren();body.replaceChildren();
  const row=el('tr');
  for(const value of tab.rows[0])row.append(el('th','',String(value??'')));
  head.append(row);
  for(const cells of tab.rows.slice(1)){
    const tr=el('tr');
    for(const value of cells)tr.append(el('td','',String(value??'')));
    body.append(tr);
  }
}
function showConnectorReport(report){
  connectorReport=report;
  const stats=$('connector-stats');stats.replaceChildren();
  for(const [label,value] of [['Signed events',report.syntheticEvents],['Mock SMS requests',report.twilioMessages],['Managed sheet tabs',report.sheets.length],['Duplicate sends',report.duplicates]]){
    const item=el('div','connector-stat');item.append(el('span','',label),el('strong','',String(value)));stats.append(item);
  }
  const select=$('sheet-tab');select.replaceChildren();
  for(const tab of report.sheets){const option=el('option','',tab.title+' ('+tab.rows+' rows)');option.value=tab.title;select.append(option);}
  $('connector-note').textContent='Mock confirmation delivery: '+report.confirmedDelivery+' · '+report.customerMessages+' customer and '+report.staffMessages+' staff SMS requests · '+(report.untouchedTab?'Existing unrelated tab preserved.':'Workbook isolation check failed.')+' Zero external requests.';
  $('connector-result').hidden=false;drawSheet();
}
$('sheet-tab').addEventListener('change',drawSheet);
$('test-connectors').addEventListener('click',()=>run(async()=>{
  const report=await post('/api/integrations/test',{});
  showConnectorReport(report);
},'Twilio and Sheets mock integration test passed.'));
async function refresh() {
  if(busy)return;
  try {
    const next=await read();
    if(busy)return;
    const changed=!snapshot||next.activity.length!==snapshot.activity.length||next.outbox.length!==snapshot.outbox.length||next.leads.length!==snapshot.leads.length;
    snapshot=next;
    if(changed)render();
    else $('clock').textContent=date(next.simulatedNow);
  } catch(err) {note(err.message,true);}
}
await refresh();
setInterval(refresh,5000);
