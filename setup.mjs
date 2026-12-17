// npm run setup   - asks for your cloud browser key, signs it in to Voice, puts the connector online
// npm run signin  - only signs the cloud browser in again (when Google has signed it out)
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { chromium } from 'playwright-core';

const FILE = new URL('.secrets.json', import.meta.url);
const saved = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
const save = () => fs.writeFileSync(FILE, JSON.stringify(saved, null, 2), { mode: 0o600 });
const SIGNIN_URL = 'https://accounts.google.com/ServiceLogin?service=grandcentral&continue=https://voice.google.com/u/0/messages';
const SIGNIN_MINUTES = 13; // both services' free plans stop a browser after 15 minutes

async function call(base, headers, method, path, body) {
  const r = await fetch(base + path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
const refuse = (who, r) => new Error(who + ' said no (HTTP ' + r.status + '): ' + (r.j.message || r.j.error?.message || 'check your API key'));

// Each opens a browser with the saved profile and returns { cdp, live, close }.
const services = {
  async kernel() {
    const base = 'https://api.onkernel.com', h = { Authorization: 'Bearer ' + saved.KERNEL_API_KEY };
    saved.KERNEL_PROFILE ||= 'google-voice';
    const p = await call(base, h, 'POST', '/profiles', { name: saved.KERNEL_PROFILE });
    if (!p.ok && p.status !== 409) throw refuse('Kernel', p); // 409 = the profile already exists
    save();
    const b = await call(base, h, 'POST', '/browsers', { profile: { name: saved.KERNEL_PROFILE, save_changes: true }, stealth: true, timeout_seconds: 900 });
    if (!b.ok) throw refuse('Kernel', b);
    return { cdp: b.j.cdp_ws_url, live: b.j.browser_live_view_url, close: () => call(base, h, 'DELETE', '/browsers/' + b.j.session_id) };
  },
  async browserbase() {
    const base = 'https://api.browserbase.com/v1', h = { 'X-BB-API-Key': saved.BB_API_KEY };
    if (!saved.BB_CONTEXT_ID) {
      const c = await call(base, h, 'POST', '/contexts', { projectId: saved.BB_PROJECT_ID });
      if (!c.ok) throw refuse('Browserbase', c);
      saved.BB_CONTEXT_ID = c.j.id;
      save();
    }
    const s = await call(base, h, 'POST', '/sessions', { projectId: saved.BB_PROJECT_ID, timeout: 900, browserSettings: { context: { id: saved.BB_CONTEXT_ID, persist: true } } });
    if (!s.ok) throw refuse('Browserbase', s);
    const d = await call(base, h, 'GET', '/sessions/' + s.j.id + '/debug');
    return { cdp: s.j.connectUrl, live: d.j.debuggerFullscreenUrl, close: async () => {} }; // closing the connection ends it
  }
};

async function signIn() {
  const b = await services[saved.CLOUD_BROWSER]();
  const browser = await chromium.connectOverCDP(b.cdp);
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log('\nOpen this link and sign in to the Google account that has your Voice number:\n\n' + b.live + `\n\nWaiting up to ${SIGNIN_MINUTES} minutes...`);
    const end = Date.now() + SIGNIN_MINUTES * 60000;
    const isIn = () => ctx.pages().some(p => /^https:\/\/voice\.google\.com\/u\/\d+\/messages/.test(p.url()));
    while (!isIn()) {
      if (Date.now() > end) throw new Error('Sign-in timed out. Run "npm run signin" to try again.');
      await new Promise(r => setTimeout(r, 3000));
    }
    await new Promise(r => setTimeout(r, 8000)); // let Google finish saving the sign-in
    console.log('Signed in.');
  } finally {
    await browser.close().catch(() => {});
    await b.close().catch(() => {}); // Kernel saves the sign-in to the profile here
  }
}

function wrangler(args, env = {}) {
  const r = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    cwd: new URL('.', import.meta.url), stdio: 'inherit', env: { ...process.env, ...env }
  });
  if (r.status !== 0) throw new Error('"wrangler ' + args[0] + '" did not finish. Fix the problem above and run setup again.');
}

async function setup() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (name, question, fallback = saved[name], secret = false) => {
    const hint = fallback ? (secret ? ' [Enter = keep the saved one]' : ` [Enter = ${fallback}]`) : '';
    const answer = (await rl.question(question + hint + ': ')).trim() || fallback;
    if (!answer) throw new Error('That one is required. Run setup again.');
    saved[name] = answer;
  };
  const was = saved.CLOUD_BROWSER === 'browserbase' ? 'B' : 'K';
  const choice = (await rl.question(`Cloud browser: K = Kernel (recommended), B = Browserbase [Enter = ${was}]: `)).trim().toUpperCase() || was;
  if (choice === 'K') {
    await ask('KERNEL_API_KEY', 'Kernel API key', saved.KERNEL_API_KEY, true);
    saved.CLOUD_BROWSER = 'kernel';
  } else if (choice === 'B') {
    await ask('BB_API_KEY', 'Browserbase API key', saved.BB_API_KEY, true);
    await ask('BB_PROJECT_ID', 'Browserbase project ID');
    saved.CLOUD_BROWSER = 'browserbase';
  } else throw new Error('Type K or B. Run setup again.');
  await ask('TIME_ZONE', 'Your time zone', saved.TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone);
  rl.close();
  new Intl.DateTimeFormat('en-US', { timeZone: saved.TIME_ZONE }); // throws if misspelled
  saved.PATH_KEY ||= randomBytes(32).toString('hex');
  save();

  await signIn();

  const out = new URL('.wrangler/setup-output.ndjson', import.meta.url);
  fs.mkdirSync(new URL('.wrangler/', import.meta.url), { recursive: true });
  fs.rmSync(out, { force: true });
  wrangler(['deploy'], { WRANGLER_OUTPUT_FILE_PATH: decodeURIComponent(out.pathname).replace(/^\/([A-Za-z]:)/, '$1') });
  wrangler(['secret', 'bulk', '.secrets.json']);

  const deployed = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(l => l.type === 'deploy') : null;
  const base = deployed?.targets?.find(t => /^https:\/\//.test(t)) || 'https://<the workers.dev address shown above>';
  console.log('\nDone! In Claude: Settings > Connectors > Add custom connector, and paste this address:\n\n'
    + base.replace(/\/$/, '') + '/mcp/' + saved.PATH_KEY
    + '\n\nKeep it secret: anyone who has it can read and send your texts.');
}

try {
  if (process.argv[2] === 'signin') {
    if (!services[saved.CLOUD_BROWSER]) throw new Error('Run "npm run setup" first.');
    await signIn();
  } else await setup();
  process.exit(0);
} catch (e) {
  console.error('\n' + e.message);
  process.exit(1);
}
