import { createHmac, timingSafeEqual } from 'node:crypto';
import { onMissedCall, onInboundSms } from './workflow.mjs';

const E164 = /^\+[1-9][0-9]{7,14}$/;
const SID = prefix => new RegExp('^' + prefix + '[a-fA-F0-9]{32}$');
export const XML_EMPTY = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

function requireSid(value, prefix) {
  if (!SID(prefix).test(value ?? '')) throw new Error('Invalid ' + prefix + ' SID.');
  return value;
}
function requirePhone(value) {
  if (!E164.test(value ?? '')) throw new Error('Invalid caller number.');
  return value;
}

export function signForm(url, form, token) {
  if (!token) throw new Error('Webhook verification credential required.');
  const params = form instanceof URLSearchParams ? form : new URLSearchParams(form);
  let data = url;
  for (const key of [...new Set(params.keys())].sort()) {
    for (const value of [...new Set(params.getAll(key))].sort()) data += key + value;
  }
  return createHmac('sha1', token).update(data, 'utf8').digest('base64');
}
export function verifyForm(url, form, token, signature) {
  if (typeof signature !== 'string') return false;
  const expected = Buffer.from(signForm(url, form, token), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
function safeForm(form) {
  const params = form instanceof URLSearchParams ? form : new URLSearchParams(form);
  for (const key of new Set(params.keys())) if (params.getAll(key).length !== 1) throw new Error('Duplicate form field.');
  return Object.fromEntries(params);
}
function xml(value) { return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;'); }

export function voiceGreeting(overflowNumber) {
  const digits = requirePhone(overflowNumber).slice(1).split('').join(' ');
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Say>' +
    xml('Thanks for calling Demo Service Company. Our team will return missed calls. To start a service request by text, send SERVICE to ' + digits + '. For immediate danger, get to safety and contact emergency services from a safe location.') +
    '</Say><Hangup/></Response>';
}

/**
 * Validates the exact configured public URL and signed, form-encoded request.
 * Invoke inside the production store's transaction. Return TwiML immediately;
 * send queued messages and sync Sheets separately.
 */
export function receiveWebhook(state, { kind, url, form, signature }, config, now) {
  if (!['voice','sms'].includes(kind)) throw new Error('Invalid webhook route.');
  const expected = kind === 'voice' ? config.voiceUrl : config.smsUrl;
  if (url !== expected || !verifyForm(expected, form, config.authToken, signature)) throw new Error('Webhook signature rejected.');
  const fields = safeForm(form);
  if (fields.AccountSid !== config.accountSid || fields.To !== config.overflowNumber) throw new Error('Unexpected account or destination.');
  const phone = requirePhone(fields.From);
  if (kind === 'voice') {
    if (fields.Direction !== 'inbound') throw new Error('Expected an inbound overflow call.');
    const result = onMissedCall(state, {callSid:requireSid(fields.CallSid,'CA'),phone}, now);
    return {result, contentType:'text/xml; charset=utf-8', body:voiceGreeting(config.overflowNumber)};
  }
  if (fields.OptOutType && !['STOP','START','HELP'].includes(fields.OptOutType)) throw new Error('Unsupported opt-out event.');
  if (!fields.Body?.trim() || fields.Body.length > 1600 || Number(fields.NumMedia ?? 0) > 0) throw new Error('Unsupported inbound content; route to staff for review.');
  const result = onInboundSms(state, {
    messageSid:requireSid(fields.MessageSid,'SM'),phone,body:fields.Body,optOutType:fields.OptOutType
  },now);
  return {result,contentType:'text/xml; charset=utf-8',body:XML_EMPTY};
}

export class ProviderError extends Error {
  constructor(provider, status) {
    super(provider + ' request failed' + (status ? ' (HTTP ' + status + ').' : '.'));
    this.status = status ?? null;
  }
}

export function createTwilioClient(config, fetcher) {
  if (typeof fetcher !== 'function') throw new Error('An explicit transport is required.');
  requireSid(config.accountSid,'AC');
  requireSid(config.messagingServiceSid,'MG');
  if (!config.apiKeySid || !config.apiKeySecret) throw new Error('Twilio API credential required in runtime.');
  requireSid(config.apiKeySid,'SK');
  const endpoint = 'https://api.twilio.com/2010-04-01/Accounts/' + config.accountSid + '/Messages.json';
  return {
    async send({id,to,text}) {
      requirePhone(to);
      if (!text?.trim() || text.length > 1600) throw new Error('Invalid message body.');
      const callback = new URL(config.statusUrl);
      callback.searchParams.set('output',id);
      const body = new URLSearchParams({
        To:to, MessagingServiceSid:config.messagingServiceSid, Body:text, StatusCallback:callback.href
      });
      const res = await fetcher(endpoint,{method:'POST',headers:{
        Authorization:'Basic '+Buffer.from(config.apiKeySid+':'+config.apiKeySecret).toString('base64'),
        'Content-Type':'application/x-www-form-urlencoded'
      },body:body.toString()});
      if (!res.ok) throw new ProviderError('Twilio',res.status);
      const data = await res.json();
      return {sid:requireSid(data.sid,'SM'),status:data.status ?? 'accepted',segments:data.num_segments || null};
    }
  };
}

const rank = {accepted:1,queued:2,sending:3,sent:4,delivered:5,undelivered:5,failed:5,canceled:5};
export function receiveStatus(ledger, {url,form,signature}, config) {
  const target = new URL(url);
  const reference = target.searchParams.get('output');
  const expected = new URL(config.statusUrl);
  if (!reference || !/^OUT-\d+$/.test(reference)) throw new Error('Invalid output reference.');
  expected.searchParams.set('output',reference);
  if (expected.href !== url || !verifyForm(url,form,config.authToken,signature)) throw new Error('Status webhook signature rejected.');
  const data = safeForm(form);
  const sid = requireSid(data.MessageSid,'SM');
  if (data.AccountSid !== config.accountSid) throw new Error('Unexpected callback account.');
  const record = ledger[reference];
  if (!record || !['sending','unknown','accepted','rejected'].includes(record.status)) throw new Error('Unknown or unsent output.');
  if (record.sid && record.sid !== sid) throw new Error('Provider SID mismatch.');
  if (!Object.hasOwn(rank,data.MessageStatus)) throw new Error('Unsupported message status.');
  if (record.providerStatus && rank[record.providerStatus] === 5 && record.providerStatus !== data.MessageStatus) {
    if (rank[data.MessageStatus] === 5) record.conflict = true;
    return record;
  }
  if (record.providerStatus && rank[record.providerStatus] > rank[data.MessageStatus]) return record;
  record.sid=sid;record.status='accepted';record.providerStatus=data.MessageStatus;
  // Status callbacks contain provider acceptance/delivery status, not a new send authorization.
  return record;
}
