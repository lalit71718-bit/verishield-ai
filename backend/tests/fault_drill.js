/**
 * Monitoring drill: makes normal traffic and switches the controlled fault on and off.
 *
 *   node tests/fault_drill.js traffic [minutes] [requests per second]
 *   node tests/fault_drill.js start      scoring begins to fail
 *   node tests/fault_drill.js stop       scoring works again
 *
 * start and stop need the same FAULT_DRILL_FILE as the backend (services/faultDrill.js).
 * Traffic goes only to this computer (PORT, default 5000) and needs a test database: it creates
 * accounts drill-...@example.test with a few scans each, and files in backend/uploads.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = `http://127.0.0.1:${process.env.PORT || 5000}/api`;
const DOCS = path.join(__dirname, 'fixtures/docs');
const SCANS_PER_ACCOUNT = 20; // the vault loads every scan of an account, so one account must not collect hundreds
const TEXTS = [
  'Hello, the meeting is moved to Thursday at 10. Please bring the signed papers.',
  'Urgent advisory: verify your account immediately or it will be closed.',
  'Your parcel arrives tomorrow between 9 and 12.',
  'Dear customer, click the link below to receive your refund today.'
];
const LINKS = ['https://www.amazon.in/deals', 'https://blinkit-grocery-offers-sale.com/win', 'https://www.flipkart.com', 'example.org/news'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const now = () => new Date().toISOString();

let account = null;

async function call(method, route, body, token) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + route, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && !isForm && { 'content-type': 'application/json' }) },
    body: isForm ? body : body && JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function newAccount() {
  const email = `drill-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomBytes(18).toString('base64url');
  const { status, data } = await call('POST', '/auth/register', { name: 'Drill', email, password });
  if (!data.token) throw new Error(`no test account (status ${status})`);
  return { email, password, token: data.token, scans: 0 };
}

const actions = {
  text: () => call('POST', '/scan/text', { text: `${pick(TEXTS)} ${crypto.randomInt(1e6)}` }, account.token),
  file: () => {
    const name = pick(fs.readdirSync(DOCS).filter((f) => f.endsWith('.pdf')));
    const form = new FormData();
    form.append('media', new Blob([fs.readFileSync(path.join(DOCS, name))], { type: 'application/pdf' }), name);
    return call('POST', '/scan/media', form, account.token);
  },
  link: () => call('POST', '/url/check', { targetUrl: pick(LINKS) }),
  vault: () => call('GET', '/scan/history', null, account.token),
  login: () => call('POST', '/auth/login', { email: account.email, password: account.password }),
  typo: () => call('POST', '/scan/text', { text: ' ' }, account.token) // visitors make mistakes too: 400
};
const MIX = ['text', 'text', 'text', 'text', 'file', 'file', 'link', 'link', 'link', 'link', 'vault', 'vault', 'login', 'typo'];

async function traffic(minutes, perSecond) {
  const end = Date.now() + minutes * 60000;
  const count = {};
  const report = () => { console.log(now(), JSON.stringify(count)); for (const k of Object.keys(count)) delete count[k]; };
  const timer = setInterval(report, 60000);
  account = await newAccount();
  console.log(now(), `traffic to ${API}: ${perSecond}/s for ${minutes} minutes`);
  while (Date.now() < end) {
    const name = pick(MIX);
    if ((name === 'text' || name === 'file') && ++account.scans > SCANS_PER_ACCOUNT) account = await newAccount().catch(() => account);
    actions[name]().then((r) => r.status, () => 'no answer').then((s) => { count[`${name} ${s}`] = (count[`${name} ${s}`] || 0) + 1; });
    await new Promise((r) => setTimeout(r, (0.5 + Math.random()) * 1000 / perSecond));
  }
  clearInterval(timer);
  report();
}

function flag(on) {
  const file = process.env.FAULT_DRILL_FILE;
  if (!file) throw new Error('Set FAULT_DRILL_FILE, the same as for the backend.');
  if (on) fs.writeFileSync(file, '');
  else fs.rmSync(file, { force: true });
  console.log(now(), on ? 'fault started' : 'fault stopped');
}

const [command, minutes = '40', perSecond = '2'] = process.argv.slice(2);
const run = {
  traffic: () => traffic(Number(minutes), Number(perSecond)),
  start: () => flag(true),
  stop: () => flag(false)
}[command];
if (!run || !(Number(minutes) > 0) || !(Number(perSecond) > 0 && Number(perSecond) <= 20)) {
  console.error('Usage: node tests/fault_drill.js traffic [minutes] [requests per second] | start | stop');
  process.exit(1);
}
Promise.resolve().then(run).catch((err) => { console.error(err.message); process.exit(1); });
