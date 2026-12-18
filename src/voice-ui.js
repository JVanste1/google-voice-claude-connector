// Drives the Google Voice web page. Needs a driver with:
// evaluate(expressionString), insertText(text), navigate(url), sleep(ms).

const q = s => JSON.stringify(s);
const BOX = 'textarea[aria-label="Text message"]';
const TO = 'input[placeholder="Type a name or phone number"]';
const FAILED = /(Not sent|Couldn.t send|Message failed|Failed to send)/gi;
const squash = s => String(s).replace(/\s+/g, ' ').trim();

export function formatNumber(raw) {
  const d = String(raw ?? '').replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (ten.length !== 10) throw new Error('number must be a 10-digit US number');
  return { ten, pretty: `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` };
}

export function checkText(text) {
  if (!text || !String(text).trim()) throw new Error('empty text');
  return String(text);
}

async function waitFor(drv, expr, what, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let v;
    try { v = await drv.evaluate(expr); } catch { v = null; } // page may be mid-navigation
    if (v) return v;
    await drv.sleep(500);
  }
  throw new Error('timed out waiting for ' + what);
}

// Waits for an element, or reports that Google signed the cloud browser out.
async function waitSignedIn(drv, selector, what, ms) {
  const state = await waitFor(drv, `(() => {
    if (/workspace\\.google\\.com|accounts\\.google\\.com/.test(location.host)) return 'signed_out';
    return document.querySelector(${q(selector)}) ? 'ok' : '';
  })()`, what, ms);
  if (state === 'signed_out') throw new Error('SIGNED_OUT: the cloud browser is no longer signed in to Google Voice. Run "npm run signin" again.');
}

async function openHome(drv) {
  await drv.navigate('https://voice.google.com/u/0/messages');
  await waitSignedIn(drv, '[aria-label="Send new message"]', 'Voice to load', 45000);
}

// ---------- reading ----------

const LIST_JS = `(() => {
  const clean = t => (t || '').replace(/[\\u200e\\u200f\\u202a-\\u202e]/g, '').replace(/\\s+/g, ' ').trim();
  const get = (el, s) => clean((el.querySelector(s) || {}).textContent);
  return [...document.querySelectorAll('gv-message-thread-list-item')].map(el => {
    const info = el.querySelector('.thread-info');
    return {
      contact: get(el, '.title .participants'),
      lastMessage: get(el, '.subtitle .preview'),
      lastDate: get(el, '.subtitle p.cdk-visually-hidden'),
      unread: !!info && !info.classList.contains('read')
    };
  });
})()`;

export async function listConversations(drv, { limit = 10, unreadOnly = false, contains = '' } = {}) {
  await openHome(drv);
  // An empty account never shows an item, so a timeout here just means "none".
  await waitFor(drv, `document.querySelectorAll('gv-message-thread-list-item').length > 0`, 'list', 10000).catch(() => {});
  await drv.sleep(1000);
  const word = String(contains || '').toLowerCase();
  return (await drv.evaluate(LIST_JS))
    .filter(c => !unreadOnly || c.unread)
    .filter(c => !word || (c.contact + ' ' + c.lastMessage).toLowerCase().includes(word))
    .slice(0, Math.min(Math.max(limit, 1), 50))
    .map(c => ({ ...c, number: /^\(\d{3}\) \d{3}-\d{4}$/.test(c.contact) ? c.contact : undefined }));
}

// Opens an existing 1-to-1 conversation by phone number.
export async function openConversation(drv, number) {
  const { ten, pretty } = formatNumber(number);
  await drv.navigate('https://voice.google.com/u/0/messages?itemId=t.%2B1' + ten);
  await waitSignedIn(drv, 'gv-message-item', 'the conversation to load (is there one with ' + pretty + '?)', 30000);
  await drv.sleep(1500);
  const open = await drv.evaluate(`decodeURIComponent(location.href).includes(${q('t.+1' + ten)})`);
  if (!open) throw new Error('Voice did not open the conversation with ' + pretty);
  return { ten, pretty };
}

// Opens a conversation by the contact name shown in the list, and returns its number.
async function openByName(drv, name) {
  await openHome(drv);
  await waitFor(drv, `document.querySelectorAll('gv-message-thread-list-item').length > 0`, 'the conversation list', 15000);
  await drv.sleep(1000);
  const want = squash(name).toLowerCase();
  const hits = (await drv.evaluate(LIST_JS)).map((c, i) => ({ i, name: c.contact.toLowerCase() })).filter(c => c.name === want);
  if (!hits.length) throw new Error('no recent conversation named "' + name + '". Use the exact name from list_conversations, or the phone number.');
  if (hits.length > 1) throw new Error('more than one conversation is named "' + name + '". Use the phone number.');
  await drv.evaluate(`document.querySelectorAll('gv-message-thread-list-item')[${hits[0].i}].querySelector('[role="button"]').click(), true`);
  const ten = await waitFor(drv, `(decodeURIComponent(location.href).match(/itemId=t\\.\\+1(\\d{10})(?!\\d)/) || [])[1]`, 'a 1-to-1 conversation to open (for a group, use its group id)', 10000);
  return openConversation(drv, ten);
}

const READ_JS = `(() => [...document.querySelectorAll('gv-message-item')].map(el => {
  const t = el.innerText.replace(/[\\u200e\\u200f\\u202a-\\u202e]/g, '');
  const m = t.match(/Message from (.+?), ([\\s\\S]*?), (\\w+day, \\w+ \\d+ \\d{4}, \\d+:\\d+\\s?[AP]M)\\./);
  return m ? { from: m[1] === 'you' ? 'Me' : m[1], text: m[2].trim(), time: m[3] } : null;
}).filter(Boolean))()`;

export async function readConversation(drv, who, limit = 30) {
  const isNumber = /^[\d\s()+.-]+$/.test(String(who ?? ''));
  const { pretty } = isNumber ? await openConversation(drv, who) : await openByName(drv, who);
  const msgs = await readMessages(drv, limit);
  return { number: pretty, count: msgs.length, messages: msgs };
}

// Reads the open conversation, scrolling up for older texts until it has `limit` of them.
async function readMessages(drv, limit) {
  let msgs = await drv.evaluate(READ_JS);
  for (let i = 0; i < 4 && msgs.length < limit; i++) { // scroll up to load older texts
    await drv.evaluate(`(() => { let e = document.querySelector('gv-message-item');
      while (e && !(e.scrollHeight > e.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement;
      if (e) e.scrollTop = 0; return true; })()`);
    await drv.sleep(1800);
    const more = await drv.evaluate(READ_JS);
    if (more.length <= msgs.length) break;
    msgs = more;
  }
  return msgs.slice(-limit);
}

// ---------- groups ----------

// Groups are opened by their Voice id, e.g. "g.Group Message.Xy12AbCdEfGhIjKlMnOpQr"
// (the itemId in the Voice address bar). Accepts the id or a whole Voice URL.
export function groupId(raw) {
  let s = String(raw ?? '').trim();
  const m = s.match(/[?&]itemId=([^&#]+)/);
  if (m) s = decodeURIComponent(m[1].replace(/\+/g, ' '));
  if (!/^g\.Group Message\.[A-Za-z0-9_-]{8,}$/.test(s)) throw new Error('group must look like "g.Group Message.XXXX" (the itemId in the Voice address bar while the group is open), or be that whole address');
  return s;
}

// Opens an existing group conversation and returns its id and the names Voice shows for it.
async function openGroup(drv, raw) {
  const gid = groupId(raw);
  await drv.navigate('https://voice.google.com/u/0/messages?itemId=' + encodeURIComponent(gid));
  await waitSignedIn(drv, 'gv-message-item', 'the group conversation to load (is the group id right?)', 30000);
  await drv.sleep(1500);
  const open = await drv.evaluate(`decodeURIComponent(location.href.replace(/\\+/g, ' ')).includes(${q(gid)})`);
  if (!open) throw new Error('Voice did not open that group');
  const header = await drv.evaluate(`(() => { const d = document.querySelector('gv-thread-details');
    const t = (d ? d.innerText : '').replace(/[\\u200e\\u200f\\u202a-\\u202e]/g, '').split('\\n').map(s => s.trim()).filter(Boolean);
    const i = t.findIndex(s => /^Group message$/i.test(s)); return i > 0 ? t[i - 1] : (t[0] || ''); })()`);
  return { gid, header: String(header ?? '').slice(0, 200) };
}

export async function readGroupConversation(drv, raw, limit = 30) {
  const { gid, header } = await openGroup(drv, raw);
  const msgs = await readMessages(drv, limit);
  return { group: gid, members: header, count: msgs.length, messages: msgs };
}

// ---------- sending ----------

// Types into the open conversation and presses Send.
// Errors thrown after Send was pressed carry maybeSent = true, so nobody blindly retries.
async function typeAndSend(drv, pretty, text, dryRun) {
  await waitFor(drv, `(() => { const b = document.querySelector(${q(BOX)}); return !!(b && b.offsetParent); })()`, 'the message box');
  await drv.sleep(800);
  await drv.evaluate(`(() => { const b = document.querySelector(${q(BOX)}); b.focus(); b.select(); return true; })()`);
  await drv.insertText(text);
  const typed = await drv.evaluate(`document.querySelector(${q(BOX)}).value`);
  if (typed !== text) throw new Error('typed text did not match, so nothing was sent');

  if (dryRun) {
    await drv.evaluate(`(() => { const b = document.querySelector(${q(BOX)}); b.value = ''; b.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    return { dryRun: true, ready: true, to: pretty, text };
  }

  const look = async () => ({
    failures: ((await drv.evaluate('document.body.innerText')).match(FAILED) || []).length,
    mine: (await drv.evaluate(READ_JS)).filter(m => m.from === 'Me' && squash(m.text) === squash(text)).length
  });
  const before = await look();
  const pressed = await drv.evaluate(`(() => { const b = document.querySelector('button[aria-label="Send message"]'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  if (!pressed) throw new Error('the Send button was not available, so nothing was sent');
  try {
    await waitFor(drv, `document.querySelector(${q(BOX)}).value === ''`, 'the message to leave the box', 20000);
    await drv.sleep(4000);
    const after = await look();
    if (after.failures > before.failures && !text.match(FAILED)) throw new Error('Voice reported that the text failed');
    return { sent: true, to: pretty, text, confirmedOnPage: after.mine > before.mine };
  } catch (e) {
    e.maybeSent = true;
    throw e;
  }
}

// Reply in a conversation that already exists.
export async function sendReply(drv, number, text, { dryRun = false } = {}) {
  text = checkText(text);
  const { pretty } = await openConversation(drv, number);
  return typeAndSend(drv, pretty, text, dryRun);
}

// Text any US number. Voice opens the existing conversation if there is one.
export async function sendNewText(drv, number, text, { dryRun = false } = {}) {
  const { ten, pretty } = formatNumber(number);
  text = checkText(text);
  await openHome(drv);
  await drv.evaluate(`document.querySelector('[aria-label="Send new message"]').click(), true`);
  await waitFor(drv, `!!document.querySelector(${q(TO)})`, 'the recipient box');
  await drv.evaluate(`document.querySelector(${q(TO)}).focus(), true`);
  await drv.insertText(ten);
  await waitFor(drv, `(() => {
    const b = [...document.querySelectorAll('button.send-to-button')].find(e => e.textContent.replace(/\\D/g, '').endsWith(${q(ten)}));
    if (!b) return false;
    b.click();
    return true;
  })()`, 'the "Send to ' + pretty + '" choice');
  await waitFor(drv, `(() => {
    const box = document.querySelector(${q(BOX)});
    const inp = document.querySelector(${q(TO)});
    const chosen = !inp || inp.offsetParent === null || document.body.innerText.replace(/[\\u200e\\u200f\\u202a-\\u202e]/g, '').includes(${q(pretty)});
    return !!(box && box.offsetParent && chosen);
  })()`, 'the message box after choosing the number');
  return typeAndSend(drv, pretty, text, dryRun);
}

// Send in a group conversation that already exists (everyone in it gets the text).
export async function sendGroupText(drv, raw, text, { dryRun = false } = {}) {
  text = checkText(text);
  const { gid, header } = await openGroup(drv, raw);
  return { group: gid, ...await typeAndSend(drv, header, text, dryRun) };
}
