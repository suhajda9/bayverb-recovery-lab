import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runConnectorDemo } from './demo.mjs';
import { newState, onMissedCall, onInboundSms, onStaffAction, processReminders, metrics } from './workflow.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.BAYVERB_LAB_PORT ?? 8378);
const dataFile = process.env.BAYVERB_LAB_DATA ?? path.join(root, '.lab-data', 'state.json');
const fakeNumber = /^\+150855501\d{2}$/;
const overflowNumber = '+15085550168';
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};

function requireRegular(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file: ' + file);
}

function existsWithoutFollowing(file) {
  try { fs.lstatSync(file); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}
const dataDirectory = path.dirname(dataFile);
if (!existsWithoutFollowing(dataDirectory)) fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
if (!fs.lstatSync(dataDirectory).isDirectory()) throw new Error('Invalid lab data directory.');

let state = newState();
if (existsWithoutFollowing(dataFile)) {
  requireRegular(dataFile);
  state = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  if (state.version !== 1) throw new Error('Unsupported local data version.');
}

function save(next) {
  const temp = path.join(dataDirectory, '.state-' + randomUUID() + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' });
  if (existsWithoutFollowing(dataFile)) requireRegular(dataFile);
  fs.renameSync(temp, dataFile);
}
function transact(operation) {
  // Single Node process: all events, state transitions and simulated outputs are committed together.
  const next = structuredClone(state);
  const result = operation(next);
  if (JSON.stringify(next) !== JSON.stringify(state)) {
    save(next);
    state = next;
  }
  return result;
}
function now(state = null) { return Date.now() + (state?.clockOffsetMs ?? 0); }
function view() {
  return { ...state, metrics: metrics(state), simulatedNow: new Date(now(state)).toISOString(), transport: 'MOCK ONLY' };
}

const tick = setInterval(() => {
  try { transact(next => processReminders(next, now(next))); }
  catch (err) { console.error('Reminder check failed:', err.message); }
}, 5000);
tick.unref();

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}
function validText(value, field, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(field + ' is required and must be at most ' + max + ' characters.');
  return value.trim();
}
function validPhone(value) {
  if (!fakeNumber.test(value ?? '') || value === overflowNumber) throw new Error('Only fictional +150855501xx test numbers are accepted.');
  return value;
}
function validEventId(value, prefix) {
  if (!new RegExp('^' + prefix + '[a-zA-Z0-9_-]{1,78}$').test(value ?? '')) throw new Error('Invalid simulated event SID.');
  return value;
}
function validateTo(value) { if (value !== overflowNumber) throw new Error('Use the fictional overflow number only.'); }
async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 12_000) throw new Error('Request body too large.');
  }
  const type = req.headers['content-type']?.split(';')[0];
  if (type === 'application/json') return JSON.parse(raw || '{}');
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(raw));
  throw new Error('Send JSON or form-encoded simulation data.');
}
const handlers = {
  '/api/simulate/voice': (next, data) => {
    validateTo(data.To);
    const result = onMissedCall(next, { callSid: validEventId(data.CallSid,'CA'), phone: validPhone(data.From) }, now(next));
    return { ...result, greeting: 'Thanks for calling Demo Service Company. To start a service text, send SERVICE to the fictional overflow line. Our team will return missed calls. For immediate danger, contact emergency services from a safe location.' };
  },
  '/api/simulate/sms': (next, data) => {
    validateTo(data.To);
    if (data.OptOutType && !['START','STOP','HELP'].includes(data.OptOutType)) throw new Error('Invalid opt-out event.');
    return onInboundSms(next, { messageSid: validEventId(data.MessageSid,'SM'), phone: validPhone(data.From), body: validText(data.Body,'Message'), optOutType: data.OptOutType }, now(next));
  },
  '/api/staff': (next, data) => onStaffAction(next, {
    leadId: validText(data.leadId,'Request ID',64), action: validText(data.action,'Action',32),
    window: typeof data.window === 'string' ? data.window.slice(0,180) : undefined
  }, now(next)),
  '/api/clock': (next, data) => {
    if (data.action === 'next') {
      const due = next.leads.map(lead => Date.parse(lead.reminderDue)).filter(Number.isFinite);
      if (!due.length) throw new Error('No reminder is scheduled.');
      next.clockOffsetMs += Math.max(0, Math.min(...due) - now(next));
    } else if (data.action === 'day') next.clockOffsetMs += 86_400_000;
    else throw new Error('Invalid clock action.');
    return processReminders(next, now(next));
  },
  '/api/reset': next => {
    // Only synthetic lab records are affected. The UI confirms this command.
    Object.assign(next, newState());
    return { reset: true };
  }
};

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host ?? '';
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(host)) {
      return json(res, 403, { error: 'This lab is available only on localhost.' });
    }
    const route = new URL(req.url, 'http://127.0.0.1:' + port).pathname;
    if (req.method === 'GET' && route === '/api/state') return json(res, 200, view());
    if (req.method === 'GET' && Object.hasOwn(files, route)) {
      const [file, type] = files[route];
      const target = path.join(root, file);
      requireRegular(target);
      res.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'"
      });
      return res.end(fs.readFileSync(target));
    }
    if (req.method === 'POST' && (Object.hasOwn(handlers, route) || route === '/api/integrations/test')) {
      const origin = req.headers.origin;
      if (origin && !['http://127.0.0.1:' + port,'http://localhost:' + port].includes(origin)) return json(res, 403, { error: 'Cross-origin simulation is blocked.' });
      const data = await body(req);
      if (route === '/api/integrations/test') {
        const result = await runConnectorDemo();
        return json(res, 200, { result, state: view() });
      }
      const result = transact(next => handlers[route](next, data));
      return json(res, 200, { result, state: view() });
    }
    return json(res, 404, { error: 'Not found.' });
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
});
server.listen(port, '127.0.0.1', () => console.log('BayVerb Recovery Lab — http://127.0.0.1:' + port + '/ (synthetic data, no network transport)'));
server.on('error', err => { console.error('Could not start the lab:', err.message); process.exitCode = 1; });
