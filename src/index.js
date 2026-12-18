// Google Voice connector for Claude: a remote MCP server on Cloudflare Workers.
// Address: https://<worker>/mcp/<PATH_KEY>. Anyone with that address can send texts as you, so keep it secret.
import { DurableObject } from 'cloudflare:workers';
import { withVoicePage } from './browser.js';
import { checkText, formatNumber, groupId, listConversations, openConversation, readConversation, readGroupConversation, sendGroupText, sendNewText, sendReply } from './voice-ui.js';
import { INSTRUCTIONS, TOOLS } from './tools.js';

const asText = value => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
const asImage = data => ({ type: 'image', data, mimeType: 'image/jpeg' });

// One instance does all the work, so only one cloud browser runs at a time,
// and its alarm sends scheduled texts.
export class Voice extends DurableObject {
  queue = Promise.resolve();

  browse(fn) {
    const run = this.queue.then(() => withVoicePage(this.env, fn));
    this.queue = run.catch(() => {});
    return run;
  }

  async callTool(name, a) {
    try {
      return { content: await this.run(name, a) };
    } catch (e) {
      const warn = e.maybeSent ? ' (Send was already pressed, so the text MAY have gone out. Read the conversation before trying again.)' : '';
      return { content: [asText('Error: ' + e.message + warn)], isError: true };
    }
  }

  async run(name, a) {
    switch (name) {
      case 'list_conversations': return [asText(await this.addNames(await this.browse(d => listConversations(d, a))))];
      case 'read_conversation': {
        const who = (await this.contact(a.who))?.number || a.who;
        return [asText(await this.browse(d => readConversation(d, who, a.limit || 30)))];
      }
      case 'show_conversation': {
        const { number } = await this.person(a.to);
        return [asImage(await this.browse(async d => { await openConversation(d, number); return d.screenshot(); }))];
      }
      case 'send_reply': return this.send(sendReply, a);
      case 'send_new_text': return this.send(sendNewText, a);
      case 'read_group_conversation': {
        const group = groupId(a.group);
        return [asText(await this.browse(d => readGroupConversation(d, group, a.limit || 30)))];
      }
      case 'send_group_text': return this.sendGroup(a);
      case 'save_contact': return [asText(await this.saveContact(a))];
      case 'list_contacts': return [asText(await this.contacts())];
      case 'delete_contact': return [asText(await this.deleteContact(a.name))];
      case 'schedule_text': return [asText(await this.schedule(a))];
      case 'schedule_group_text': return [asText(await this.scheduleGroup(a))];
      case 'list_scheduled': return [asText({ timeZone: this.env.TIME_ZONE, scheduled: (await this.jobs()).map(j => this.show(j)) })];
      case 'cancel_scheduled': return [asText(await this.cancel(a.id))];
      case 'sent_log': return [asText(await this.log())];
      default: throw new Error('unknown tool');
    }
  }

  async send(how, a) {
    const { name, number } = await this.person(a.to); // fail before spending browser time
    checkText(a.text);
    return this.browse(async d => {
      const result = { name, ...await how(d, number, a.text, { dryRun: !!a.dryRun }) };
      // The text is already out: a failed screenshot must not look like a failed send.
      const shot = await d.screenshot().catch(() => null);
      return shot ? [asText(result), asImage(shot)] : [asText(result)];
    });
  }

  async sendGroup(a) {
    const group = groupId(a.group); // fail before spending browser time
    checkText(a.text);
    return this.browse(async d => {
      const result = await sendGroupText(d, group, a.text, { dryRun: !!a.dryRun });
      const shot = await d.screenshot().catch(() => null);
      return shot ? [asText(result), asImage(shot)] : [asText(result)];
    });
  }

  // ---------- contacts ----------
  nameKey(name) { return 'contact:' + String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase(); }
  contact(name) { return this.ctx.storage.get(this.nameKey(name)); }
  async contacts() { return [...(await this.ctx.storage.list({ prefix: 'contact:' })).values()]; }

  // Turns a phone number or an exact saved name into { name?, number }.
  async person(to) {
    const saved = await this.contact(to);
    if (saved) return saved;
    if (/\p{L}/u.test(String(to ?? ''))) throw new Error('no saved contact named "' + to + '". Ask the user for the number, then use save_contact.');
    return { number: formatNumber(to).pretty };
  }

  async saveContact({ name, number, replace }) {
    name = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!/\p{L}/u.test(name) || name.length > 100) throw new Error('the name needs at least one letter and at most 100 characters');
    const { pretty } = formatNumber(number);
    const old = await this.contact(name);
    if (old && old.number !== pretty && !replace) throw new Error(old.name + ' is already saved as ' + old.number + '. Ask the user before replacing it.');
    const entry = { name, number: pretty };
    await this.ctx.storage.put(this.nameKey(name), entry);
    return { saved: entry };
  }

  async deleteContact(name) {
    if (!await this.ctx.storage.delete(this.nameKey(name))) throw new Error('no saved contact named "' + name + '"');
    return { deleted: name };
  }

  // Shows the saved name next to conversations Voice lists only by number.
  async addNames(list) {
    const names = new Map((await this.contacts()).map(c => [c.number, c.name]));
    return list.map(c => names.has(c.number) ? { ...c, contact: names.get(c.number) } : c);
  }

  // ---------- scheduling ----------
  async jobs() {
    return [...(await this.ctx.storage.list({ prefix: 'job:' })).values()].sort((x, y) => x.at - y.at);
  }
  async log() { return (await this.ctx.storage.get('log')) || []; }
  local(ms) { return new Date(ms).toLocaleString('en-US', { timeZone: this.env.TIME_ZONE || 'UTC', dateStyle: 'full', timeStyle: 'short' }); }
  // Jobs are type 'text' (to a number; older jobs have no type) or 'group' (to a group id).
  show(j) {
    const where = j.type === 'group' ? { group: j.group } : { to: j.to };
    return { id: j.id, type: j.type || 'text', name: j.name, ...where, text: j.text, sendAt: this.local(j.at) };
  }

  sendTime(sendAt) {
    const at = Date.parse(sendAt);
    if (isNaN(at) || !/(Z|[+-]\d\d:?\d\d)$/i.test(String(sendAt).trim())) throw new Error('sendAt must be an ISO date-time with a UTC offset, e.g. 2030-01-15T09:00:00-05:00');
    if (at < Date.now() - 60000) throw new Error('sendAt is in the past');
    return at;
  }

  async schedule(a) {
    const { name, number } = await this.person(a.to);
    const text = checkText(a.text);
    return this.addJob({ type: 'text', name, to: number, text, at: this.sendTime(a.sendAt) });
  }

  async scheduleGroup(a) {
    const group = groupId(a.group);
    const text = checkText(a.text);
    const name = String(a.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Group';
    return this.addJob({ type: 'group', name, group, text, at: this.sendTime(a.sendAt) });
  }

  async addJob(fields) {
    const job = { id: crypto.randomUUID().slice(0, 8), ...fields };
    await this.ctx.storage.put('job:' + job.id, job);
    await this.arm();
    return this.show(job);
  }

  async cancel(id) {
    const job = await this.ctx.storage.get('job:' + id);
    if (!job) throw new Error('no scheduled text with id ' + id);
    if (job.sending) throw new Error('that text is being sent right now');
    await this.ctx.storage.delete('job:' + id);
    return { cancelled: id };
  }

  async arm() {
    const next = (await this.jobs())[0];
    if (next) await this.ctx.storage.setAlarm(Math.max(next.at, Date.now() + 1000));
  }

  async alarm() {
    for (const { id } of await this.jobs()) {
      const key = 'job:' + id;
      const job = await this.ctx.storage.get(key); // may have been cancelled meanwhile
      if (!job || job.at > Date.now()) continue;
      const { sendAt, ...entry } = this.show(job);
      if (job.sending) {
        // A previous run was cut off partway. Never send twice: report it instead.
        entry.unknown = 'Interrupted while sending. Read the conversation to see if it went out.';
      } else {
        await this.ctx.storage.put(key, { ...job, sending: true });
        try {
          const r = await this.browse(d => job.type === 'group'
            ? sendGroupText(d, job.group, job.text)
            : sendNewText(d, job.to, job.text));
          entry.sent = true;
          entry.confirmedOnPage = r.confirmedOnPage;
        } catch (e) {
          entry[e.maybeSent ? 'unknown' : 'failed'] = e.message;
        }
      }
      entry.at = this.local(Date.now());
      await this.ctx.storage.put('log', [...await this.log(), entry].slice(-30));
      await this.ctx.storage.delete(key);
    }
    await this.arm();
  }
}

// ---------- MCP over HTTP ----------
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handleRpc(msg, env) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null; // notification
  switch (method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'google-voice-connector', version: '1.1.0' },
        instructions: INSTRUCTIONS
      });
    case 'ping': return ok(id, {});
    case 'tools/list': return ok(id, { tools: TOOLS });
    case 'tools/call': {
      if (!TOOLS.some(t => t.name === params?.name)) return fail(id, -32602, 'unknown tool');
      const voice = env.VOICE.get(env.VOICE.idFromName('main'));
      return ok(id, await voice.callTool(params.name, params.arguments || {}));
    }
    default: return fail(id, -32601, 'method not found');
  }
}

export default {
  async fetch(request, env) {
    const key = (env.PATH_KEY || '').trim();
    // Stay closed until setup has stored a long key.
    if (key.length < 32 || new URL(request.url).pathname !== '/mcp/' + key) return new Response('Not found', { status: 404 });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    let body;
    try { body = await request.json(); } catch { return Response.json(fail(null, -32700, 'parse error'), { status: 400 }); }
    const batch = Array.isArray(body);
    const results = (await Promise.all((batch ? body : [body]).map(m => handleRpc(m, env)))).filter(Boolean);
    if (!results.length) return new Response(null, { status: 202 });
    return Response.json(batch ? results : results[0]);
  }
};
