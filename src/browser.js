// Opens a cloud browser that holds the saved Google sign-in, drives it over CDP, then closes it.
// Kernel (recommended): KERNEL_API_KEY, KERNEL_PROFILE.
// Browserbase:          BB_API_KEY, BB_PROJECT_ID, BB_CONTEXT_ID.
// Settings: CLOUD_BROWSER (kernel or browserbase), TIME_ZONE.

const KERNEL = 'https://api.onkernel.com';
const BB = 'https://api.browserbase.com/v1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = v => !!(v && String(v).trim());

// ---------- the two services ----------

// Each returns { url: CDP websocket address, close() }.
async function startKernel(env) {
  const headers = { Authorization: 'Bearer ' + env.KERNEL_API_KEY.trim(), 'Content-Type': 'application/json' };
  const r = await fetch(KERNEL + '/browsers', {
    method: 'POST', headers,
    body: JSON.stringify({ profile: { name: (env.KERNEL_PROFILE || 'google-voice').trim(), save_changes: true }, stealth: true, timeout_seconds: 60,
      // Chrome's own pages (settings, saved passwords, DevTools) and Chrome sign-in/sync are blocked.
      chrome_policy: { URLBlocklist: ['chrome://*', 'chrome-untrusted://*', 'devtools://*', 'view-source:*'], BrowserSignin: 0, SyncDisabled: true } })
  });
  const b = await r.json().catch(() => ({}));
  if (!b.cdp_ws_url) throw new Error('Kernel would not start a browser (HTTP ' + r.status + '): ' + String(b.message || b.error?.message || 'no reason given').slice(0, 200));
  // Deleting the browser ends billing and saves the refreshed sign-in to the profile.
  return { url: b.cdp_ws_url, close: () => fetch(KERNEL + '/browsers/' + b.session_id, { method: 'DELETE', headers }) };
}

async function startBrowserbase(env) {
  const projectId = env.BB_PROJECT_ID.trim();
  const headers = { 'X-BB-API-Key': env.BB_API_KEY.trim(), 'Content-Type': 'application/json' };
  const r = await fetch(BB + '/sessions', {
    method: 'POST', headers,
    body: JSON.stringify({ projectId, timeout: 180, browserSettings: { context: { id: env.BB_CONTEXT_ID.trim(), persist: true } } })
  });
  const s = await r.json().catch(() => ({}));
  if (!s.connectUrl) throw new Error('Browserbase would not start a browser (HTTP ' + r.status + '): ' + String(s.message || 'no reason given').slice(0, 200));
  return { url: s.connectUrl, close: () => fetch(BB + '/sessions/' + s.id, { method: 'POST', headers, body: JSON.stringify({ projectId, status: 'REQUEST_RELEASE' }) }) };
}

function startBrowser(env) {
  const which = (env.CLOUD_BROWSER || '').trim();
  if (which === 'kernel' && has(env.KERNEL_API_KEY)) return startKernel(env);
  if (which === 'browserbase' && has(env.BB_API_KEY)) return startBrowserbase(env);
  throw new Error('no cloud browser is set up. Run "npm run setup".');
}

// ---------- CDP ----------

async function openCdp(connectUrl) {
  const resp = await fetch(connectUrl.replace(/^wss:/, 'https:'), { headers: { Upgrade: 'websocket' } });
  const ws = resp.webSocket;
  if (!ws) throw new Error('could not connect to the cloud browser (HTTP ' + resp.status + ')');
  ws.accept();
  let n = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener('message', ev => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data)); } catch { return; }
    if (m.method) { for (const l of listeners) l(m); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  });
  ws.addEventListener('close', () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.rej(new Error('the cloud browser closed')); }
    pending.clear();
  });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++n;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error('cloud browser timeout on ' + method)); }, 45000);
    pending.set(id, { res, rej, timer });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  return { send, on: fn => listeners.push(fn), close: () => { try { ws.close(); } catch {} } };
}

// ---------- Voice-only lock ----------
// Pages may only be Voice, Google's sign-in steps and Google's script/style hosts.
// Gmail, Drive, myaccount.google.com and Google Account settings pages are refused.
const ACCOUNTS_OK = /^\/(ServiceLogin|v3\/signin|signin|CheckCookie|AccountChooser|ListAccounts|RotateCookies|RotateCookiesPage|SetSID|accounts\/SetSID|InteractiveLogin|CheckConnection|_\/)/;
const ALLOWED_HOSTS = ['voice.google.com', 'ogs.google.com', 'apis.google.com', 'clients5.google.com', 'clients6.google.com'];
// The connector itself only opens https addresses on the Voice list.
export function allowedNav(url) { return /^https:\/\//.test(url) && allowed(url); }
export function allowed(url) {
  if (/^(about:|data:|blob:)/.test(url)) return true;
  let u;
  try { u = new URL(url); } catch { return false; }
  const h = u.hostname;
  if (h === 'www.google.com' && u.pathname.startsWith('/recaptcha/')) return true; // Voice's anti-abuse check
  if (h === 'accounts.google.com') return ACCOUNTS_OK.test(u.pathname);
  return ALLOWED_HOSTS.includes(h) || h.endsWith('.gstatic.com') || h.endsWith('.googleapis.com') || h.endsWith('.googleusercontent.com');
}

// ---------- driving a page ----------

export async function withVoicePage(env, fn) {
  const browser = await startBrowser(env);
  let cdp;
  try {
    cdp = await openCdp(browser.url);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = targetInfos.find(t => t.type === 'page') || await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    cdp.on(m => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== sessionId) return;
      const { requestId, request } = m.params;
      const verdict = allowed(request.url)
        ? cdp.send('Fetch.continueRequest', { requestId }, sessionId)
        : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
      verdict.catch(() => {});
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, sessionId);
    if (has(env.TIME_ZONE)) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: env.TIME_ZONE.trim() }, sessionId);
    return await fn({
      sleep,
      navigate: url => allowedNav(url) ? cdp.send('Page.navigate', { url }, sessionId) : Promise.resolve({ errorText: 'REFUSED_BY_CONNECTOR' }),
      insertText: text => cdp.send('Input.insertText', { text }, sessionId),
      async evaluate(expression) {
        const x = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (x.exceptionDetails) throw new Error('page script error: ' + (x.exceptionDetails.exception?.description || x.exceptionDetails.text));
        return x.result.value;
      },
      async screenshot() {
        const m = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
        const { clientWidth: width, clientHeight: height } = m.cssVisualViewport || m.layoutViewport;
        const clip = { x: 0, y: 0, width, height, scale: Math.min(1, 1280 / width) };
        return (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 60, clip }, sessionId)).data;
      }
    });
  } finally {
    if (cdp) cdp.close();
    await browser.close().catch(() => {});
  }
}
