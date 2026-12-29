/*
 * Transport-independent recovery workflow. No network calls.
 * All timestamps are supplied by the caller. State and the outbox are committed together.
 */
const ACTIVE = new Set(['callback', 'intake', 'awaiting_window', 'pending_staff']);
const REPLY_STOP = 'Reply STOP to opt out.';
const P = 'Demo Service Company: ';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23'
});

export function newState() {
  return { version: 1, nextLead: 1, nextOutput: 1, leads: [], contacts: {}, events: {}, outbox: [], activity: [], clockOffsetMs: 0 };
}

function timestamp(now) { return new Date(now).toISOString(); }

function isServiceTime(now) {
  const parts = Object.fromEntries(eastern.formatToParts(now).map(p => [p.type, p.value]));
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday) && Number(parts.hour) >= 7 && Number(parts.hour) < 17;
}

function nextServiceTime(now) {
  let due = now;
  while (!isServiceTime(due)) due = Math.floor(due / HOUR) * HOUR + HOUR;
  return due;
}

function audit(state, now, message, lead = null) {
  state.activity.push({ at: timestamp(now), leadId: lead?.id ?? null, message });
}

function contact(state, phone) {
  if (!state.contacts[phone]) state.contacts[phone] = { optedOut: false, consent: [] };
  return state.contacts[phone];
}

function logConsent(state, lead, now, kind, source, evidence) {
  contact(state, lead.phone).consent.push({ leadId: lead.id, kind, at: timestamp(now), source, evidence });
}

function emit(state, lead, now, channel, kind, text) {
  // A staff alert is independent of customer messaging permission.
  if (channel === 'sms' && contact(state, lead.phone).optedOut) return false;
  state.outbox.push({
    id: 'OUT-' + state.nextOutput++,
    leadId: lead.id,
    to: channel === 'sms' || channel === 'carrier' ? lead.phone : 'Demo Service Company mock dispatch inbox',
    channel, kind, text, at: timestamp(now), status: 'simulated'
  });
  return true;
}
function sms(state, lead, now, kind, text) { return emit(state, lead, now, 'sms', kind, P + text); }
function notify(state, lead, now, kind, text) { emit(state, lead, now, 'staff', kind, text); }

function createLead(state, phone, now, source) {
  const lead = {
    id: 'HV-' + String(state.nextLead++).padStart(3, '0'), phone,
    createdAt: timestamp(now), updatedAt: timestamp(now), source,
    status: 'callback', phase: 'await_service', callCount: 0,
    name: '', town: '', issue: '', preferred: '', confirmedWindow: '',
    reminderPermission: false, reminderDue: null, reminderSentAt: null,
    confirmationPermission: false, confirmationSent: false,
    completedAt: null, notes: [], history: []
  };
  state.leads.push(lead);
  return lead;
}
function latest(state, phone) { return state.leads.findLast(lead => lead.phone === phone); }

function stopReminder(lead) { lead.reminderDue = null; }
function clearPermissions(lead) {
  lead.reminderPermission = false;
  lead.confirmationPermission = false;
  stopReminder(lead);
}

function seen(state, key, now) {
  if (Object.hasOwn(state.events, key)) return true;
  state.events[key] = timestamp(now);
  return false;
}

export function onMissedCall(state, { callSid, phone }, now) {
  if (seen(state, 'call:' + callSid, now)) return { duplicate: true };
  let lead = latest(state, phone);
  if (!lead || ['closed', 'confirmed', 'completed'].includes(lead.status)) lead = createLead(state, phone, now, 'missed-call');
  lead.callCount++;
  lead.updatedAt = timestamp(now);
  lead.history.push({ at: timestamp(now), kind: 'call', text: 'Unanswered call reached overflow.' });
  notify(state, lead, now, 'missed-call', 'Missed service call from ' + phone + '. Return the call using the existing office process.');
  audit(state, now, 'Overflow captured. Staff callback alert created. No customer text sent.', lead);
  return { leadId: lead.id };
}

const stopWords = new Set(['STOP','STOPALL','UNSUBSCRIBE','OPTOUT','CANCEL','END','REVOKE','QUIT']);
const startWords = new Set(['START','UNSTOP']);

function emergency(text) {
  return /\b(?:gas\s*(?:odor|smell|leak)|smell(?:s|ing)?\s+(?:of\s+)?gas|carbon monoxide|co\s+(?:alarm|detector)|fire|smoke|explosion|rotten eggs)\b/i.test(text);
}
function urgent(text) {
  return /\b(?:no\s+(?:heat|heating|cooling|ac)|(?:heater|furnace|boiler|heat|ac|air conditioner)\s+(?:is\s+)?(?:not working|out|broken)|urgent|emergency|freezing)\b/i.test(text);
}

function escalate(state, lead, now, text, danger) {
  lead.issue = text;
  lead.status = danger ? 'emergency_review' : 'urgent_review';
  lead.phase = 'staff';
  clearPermissions(lead);
  audit(state, now, danger ? 'Potential safety issue. Automated intake stopped.' : 'Urgent request. Staff handoff required.', lead);
  notify(state, lead, now, danger ? 'safety-alert' : 'urgent-alert',
    (danger ? 'POTENTIAL SAFETY ISSUE' : 'URGENT SERVICE REQUEST') + ' — ' + lead.phone + '. Review immediately under the approved on-call policy. Customer said: ' + text);
  if (danger) sms(state, lead, now, 'safety', 'If there is a gas odor, leave and call the gas utility or 911 from a safe location. For a carbon monoxide alarm, fire or immediate danger, leave and call 911 from a safe location. Our service queue is not emergency dispatch. ' + REPLY_STOP);
  else sms(state, lead, now, 'urgent', 'Your request has been flagged for our team. Staff will review it using our on-call procedure. If there is immediate danger, contact emergency services from a safe location. ' + REPLY_STOP);
}

export function onInboundSms(state, { messageSid, phone, body, optOutType }, now) {
  if (seen(state, 'sms:' + messageSid, now)) return { duplicate: true };
  const c = contact(state, phone);
  const text = body.trim();
  const keyword = text.toUpperCase().replace(/[.!?]+$/, '').trim();
  let lead = latest(state, phone);
  if (!lead) lead = createLead(state, phone, now, 'inbound-text');
  else if (!c.optedOut && !optOutType && ((keyword === 'SERVICE' && ['closed','confirmed','completed','opted_out'].includes(lead.status)) || ((emergency(text) || urgent(text)) && ['closed','confirmed','completed'].includes(lead.status)))) {
    lead = createLead(state, phone, now, keyword === 'SERVICE' ? 'inbound-text' : 'urgent-inbound');
  }
  lead.history.push({ at: timestamp(now), kind: 'inbound', text });
  lead.updatedAt = timestamp(now);

  const optOut = optOutType === 'STOP' || stopWords.has(keyword) || /^PLEASE STOP\b|\b(?:STOP TEXTING|DO NOT (?:TEXT|CONTACT)|DON'T (?:TEXT|CONTACT))\b/i.test(text);
  if (optOut) {
    const already = c.optedOut;
    c.optedOut = true;
    for (const request of state.leads.filter(item => item.phone === phone)) {
      clearPermissions(request);
      if (ACTIVE.has(request.status)) {
        request.status = 'opted_out';
        request.phase = 'staff';
      }
    }
    logConsent(state, lead, now, 'revoked', 'inbound-text', text);
    notify(state, lead, now, 'opt-out', phone + ' opted out. Use the manual callback process only if appropriate.');
    if (!already && !optOutType) emit(state, lead, now, 'carrier', 'stop-confirmation', 'Simulated carrier: You have been unsubscribed. No further automated messages will be sent.');
    audit(state, now, 'Opt-out recorded and all reminder/confirmation permissions revoked.', lead);
    return { leadId: lead.id };
  }
  if (optOutType === 'START' || startWords.has(keyword)) {
    c.optedOut = false;
    logConsent(state, lead, now, 'carrier-unblocked', 'inbound-text', text);
    if (!optOutType) emit(state, lead, now, 'carrier', 'start-confirmation', 'Simulated carrier: Messaging unblocked. Text SERVICE to begin a new service request. Reply STOP to opt out.');
    audit(state, now, 'Carrier unblocked. Fresh request-specific permission is still required.', lead);
    return { leadId: lead.id };
  }
  if (optOutType === 'HELP' || keyword === 'HELP') {
    if (!optOutType && !c.optedOut) emit(state, lead, now, 'carrier', 'help', 'Demo Service Company service texting. Call your usual Demo Service Company office number for assistance. Reply STOP to opt out.');
    return { leadId: lead.id };
  }
  if (c.optedOut) {
    audit(state, now, 'Incoming text from opted-out number retained for staff. No reply.', lead);
    notify(state, lead, now, emergency(text) || urgent(text) ? 'urgent-opted-out-inbound' : 'opted-out-inbound', 'Incoming message from opted-out caller ' + phone + '. Review manually: ' + text);
    return { leadId: lead.id };
  }

  // A message initiating a new service exchange provides evidence only for that exchange.
  if (lead.phase === 'await_service') logConsent(state, lead, now, 'service-exchange', 'inbound-text', text);
  // Keep escalated requests with staff. Upgrade urgent requests if safety language appears.
  if (lead.status === 'emergency_review' || (lead.status === 'urgent_review' && !emergency(text))) {
    notify(state, lead, now, 'staff-message', 'Additional text on escalated request ' + lead.id + ': ' + text);
    audit(state, now, 'Escalated request retained for staff. No additional automated reply.', lead);
    return { leadId: lead.id };
  }
  // Flag red-flag language conservatively, even when it could be a false positive.
  if (emergency(text) || urgent(text)) {
    escalate(state, lead, now, text, emergency(text));
    return { leadId: lead.id };
  }
  if (lead.phase === 'staff' || ['confirmed', 'completed', 'closed'].includes(lead.status)) {
    notify(state, lead, now, 'staff-message', 'Additional text from ' + phone + ': ' + text);
    audit(state, now, 'Message delivered to staff for manual review.', lead);
    return { leadId: lead.id };
  }
  if (keyword === 'SERVICE' && lead.phase !== 'await_service') {
    sms(state, lead, now, 'active-request', 'We already have an open service request for this number. Our team can review it. ' + REPLY_STOP);
    return { leadId: lead.id };
  }

  switch (lead.phase) {
    case 'await_service':
      lead.status = 'intake';
      lead.phase = 'name';
      sms(state, lead, now, 'intake', 'Thanks for contacting us. What is your name? We will ask a few questions before our team reviews your request. ' + REPLY_STOP);
      break;
    case 'name':
      lead.name = text;
      lead.phase = 'town';
      sms(state, lead, now, 'intake', 'Thank you. What town or ZIP code is the service address in?');
      break;
    case 'town':
      lead.town = text;
      lead.phase = 'issue';
      sms(state, lead, now, 'intake', 'Please briefly describe the HVAC issue or type of service you need. For immediate danger, get to safety and contact emergency services.');
      break;
    case 'issue':
      lead.issue = text;
      lead.status = 'awaiting_window';
      lead.phase = 'reminder_permission';
      notify(state, lead, now, 'qualified', 'Service inquiry ready for review: ' + lead.name + ', ' + lead.town + '. ' + lead.issue);
      sms(state, lead, now, 'consent-request', 'May we send one service reminder if you leave your appointment request unfinished? Reply REMIND YES or REMIND NO. ' + REPLY_STOP);
      break;
    case 'reminder_permission':
      if (keyword === 'REMIND YES') {
        lead.reminderPermission = true;
        lead.reminderDue = timestamp(nextServiceTime(now + DAY));
        logConsent(state, lead, now, 'one-reminder', 'inbound-text', text);
        audit(state, now, 'One reminder permitted and scheduled.', lead);
      } else {
        lead.reminderPermission = false;
        stopReminder(lead);
        logConsent(state, lead, now, 'reminder-declined-or-unspecified', 'inbound-text', text);
      }
      lead.phase = 'window';
      sms(state, lead, now, 'availability', 'What day or time works for a service visit? Our team will confirm actual availability.');
      break;
    case 'window':
      lead.preferred = text;
      lead.status = 'pending_staff';
      lead.phase = 'confirmation_permission';
      stopReminder(lead);
      notify(state, lead, now, 'booking-request', lead.name + ' requests ' + lead.preferred + '. Confirm an available time in your existing calendar.');
      sms(state, lead, now, 'booking-request', 'Thanks. Your request is pending staff confirmation. Reply CONFIRM YES if you want one confirmation text once our team approves a time. ' + REPLY_STOP);
      break;
    case 'confirmation_permission':
      if (keyword === 'CONFIRM YES') {
        lead.confirmationPermission = true;
        logConsent(state, lead, now, 'appointment-confirmation', 'inbound-text', text);
        sms(state, lead, now, 'consent-recorded', 'Thanks. We will send one confirmation after staff approves your visit.');
      } else {
        logConsent(state, lead, now, 'confirmation-declined-or-unspecified', 'inbound-text', text);
        notify(state, lead, now, 'staff-message', 'Additional message about ' + lead.id + ': ' + text);
        sms(state, lead, now, 'handoff', 'Your request is with our team. They will arrange confirmation.');
      }
      lead.phase = 'staff';
      break;
    default:
      notify(state, lead, now, 'staff-message', phone + ': ' + text);
  }
  audit(state, now, 'Received service message. Status: ' + lead.status + '.', lead);
  return { leadId: lead.id };
}

export function onStaffAction(state, { leadId, action, window }, now) {
  const lead = state.leads.find(item => item.id === leadId);
  if (!lead) throw new Error('Unknown service request.');
  switch (action) {
    case 'takeover':
      if (!ACTIVE.has(lead.status) && !['urgent_review', 'emergency_review', 'opted_out'].includes(lead.status)) throw new Error('This request is already closed or assigned.');
      lead.status = 'staff_owned'; lead.phase = 'staff'; clearPermissions(lead);
      break;
    case 'confirm':
      if (!['pending_staff','staff_owned'].includes(lead.status) || !lead.preferred || !window?.trim()) throw new Error('A requested window and staff-approved appointment are required.');
      lead.status = 'confirmed'; lead.phase = 'staff'; stopReminder(lead);
      lead.confirmedWindow = window.trim();
      if (lead.confirmationPermission && !lead.confirmationSent && !contact(state, lead.phone).optedOut) {
        const end = /[.!?]$/.test(lead.confirmedWindow) ? '' : '.';
        lead.confirmationSent = sms(state, lead, now, 'confirmation', 'Our team confirmed your visit for ' + lead.confirmedWindow + end + ' Contact the office if you need to make a change. ' + REPLY_STOP);
      } else {
        notify(state, lead, now, 'manual-confirmation', 'Staff confirmed ' + lead.confirmedWindow + '. Contact the customer manually using their approved channel.');
      }
      lead.confirmationPermission = false;
      break;
    case 'close':
      if (['closed','completed'].includes(lead.status)) throw new Error('Already closed.');
      lead.status = 'closed'; lead.phase = 'staff'; clearPermissions(lead);
      break;
    case 'complete':
      if (lead.status !== 'confirmed') throw new Error('Only a confirmed visit can be marked completed.');
      lead.status = 'completed'; lead.completedAt = timestamp(now); clearPermissions(lead);
      break;
    default: throw new Error('Unknown staff action.');
  }
  lead.updatedAt = timestamp(now);
  audit(state, now, 'Staff action: ' + action + (action === 'confirm' ? ' — ' + lead.confirmedWindow : '') + '.', lead);
  return { leadId };
}

export function processReminders(state, now) {
  let sent = 0;
  for (const lead of state.leads) {
    if (!lead.reminderDue || Date.parse(lead.reminderDue) > now) continue;
    if (lead.status !== 'awaiting_window' || lead.phase !== 'window' || !lead.reminderPermission || lead.reminderSentAt || contact(state, lead.phone).optedOut) {
      stopReminder(lead);
      continue;
    }
    if (!isServiceTime(now)) {
      lead.reminderDue = timestamp(nextServiceTime(now));
      continue;
    }
    if (sms(state, lead, now, 'reminder', 'One quick follow-up about your service request: what day or time works for you? ' + REPLY_STOP)) {
      lead.reminderSentAt = timestamp(now);
      sent++;
      audit(state, now, 'One consented reminder queued.', lead);
    }
    stopReminder(lead);
  }
  return { sent };
}

export function metrics(state) {
  return {
    missedCalls: state.leads.reduce((sum, lead) => sum + lead.callCount, 0),
    qualified: new Set(state.outbox.filter(item => item.kind === 'qualified').map(item => item.leadId)).size,
    pending: state.leads.filter(lead => lead.status === 'pending_staff').length,
    confirmed: state.leads.filter(lead => ['confirmed','completed'].includes(lead.status)).length,
    completed: state.leads.filter(lead => lead.status === 'completed').length,
    reminders: state.outbox.filter(item => item.kind === 'reminder').length,
    texts: state.outbox.filter(item => item.channel === 'sms').length,
    optOuts: Object.values(state.contacts).filter(c => c.optedOut).length
  };
}
