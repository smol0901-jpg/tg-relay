const BOT = process.env.BOT_TOKEN;
const GH = process.env.GH_TOKEN;
const GIST = process.env.GIST_ID;
const OWNER = process.env.GH_OWNER;
const REPO = process.env.GH_REPO;
const API = `https://api.telegram.org/bot${BOT}`;
const FILE_API = `https://api.telegram.org/file/bot${BOT}`;
const GHEAD = { 'Authorization': `token ${GH}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'tg-relay' };
const CONTENT_HEAD = { ...GHEAD, 'Content-Type': 'application/json' };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function gistRead() {
  const r = await fetch(`https://api.github.com/gists/${GIST}`, { headers: GHEAD });
  if (!r.ok) throw new Error('gist read ' + r.status);
  return r.json();
}
async function gistWrite(files) {
  const r = await fetch(`https://api.github.com/gists/${GIST}`, { method: 'PATCH', headers: CONTENT_HEAD, body: JSON.stringify({ files }) });
  if (!r.ok) throw new Error('gist write ' + r.status + ' ' + await r.text());
  return r.json();
}

async function tg(method, params) {
  const r = await fetch(`${API}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params || {}) });
  const j = await r.json();
  return j;
}

let offset = 0;
try {
  const g = await gistRead();
  const prev = JSON.parse(g.files['tg-in.json']?.content || '{}');
  if (typeof prev.offset === 'number') offset = prev.offset;
  try { await tg('deleteWebhook', { drop_pending_updates: false }); } catch (e) {}
} catch (e) { console.error('init', e.message); }

let updates = [];
try {
  const g = await gistRead();
  const prev = JSON.parse(g.files['tg-in.json']?.content || '{}');
  updates = Array.isArray(prev.updates) ? prev.updates : [];
} catch (e) {}

const deadline = Date.now() + 5 * 3600 * 1000 + 45 * 60 * 1000;

while (Date.now() < deadline) {
  // 1) long-poll Telegram
  try {
    const j = await tg('getUpdates', { offset, timeout: 20 });
    if (j && j.ok && Array.isArray(j.result) && j.result.length) {
      for (const u of j.result) {
        offset = Math.max(offset, u.update_id + 1);
        updates.push(u);
      }
      // de-duplicate by update_id
      const seen = new Set();
      updates = updates.filter(u => { const k = u.update_id; if (seen.has(k)) return false; seen.add(k); return true; });
      updates = updates.slice(-200);
      try { await gistWrite({ 'tg-in.json': { content: JSON.stringify({ offset, updates, ts: Date.now() }) } }); } catch (e) { console.error('gist write in', e.message); }
    }
  } catch (e) { console.error('getUpdates', e.message); await sleep(2000); }

  // 2) drain outgoing requests req-*.json -> res-*.json
  try {
    const g = await gistRead();
    const names = Object.keys(g.files);
    const reqs = names.filter(n => n.startsWith('req-')).sort();
    for (const name of reqs) {
      const resName = name.replace(/^req-/, 'res-');
      if (names.includes(resName)) continue;
      let reqObj;
      try { reqObj = JSON.parse(g.files[name]?.content || ''); } catch (e) { reqObj = null; }
      if (!reqObj) { try { await gistWrite({ [name]: { content: null } }); } catch (e) {} continue; }
      let result;
      try { result = await perform(reqObj); } catch (e) { result = { ok: false, error: String(e && e.message || e) }; }
      try { await gistWrite({ [resName]: { content: JSON.stringify(result) } }); } catch (e) { console.error('gist write res', e.message); }
    }
  } catch (e) { console.error('drain', e.message); }

  await sleep(300);
}

async function perform(reqObj) {
  const method = reqObj.method;
  const params = reqObj.params || {};
  if (method === 'downloadFile') {
    const info = await tg('getFile', { file_id: params.file_id });
    const fp = info?.result?.file_path;
    if (!fp) return { ok: false, error: 'no file_path' };
    const r = await fetch(`${FILE_API}/${fp}`);
    const buf = Buffer.from(await r.arrayBuffer());
    return { ok: true, result: { file_path: fp, data_b64: buf.toString('base64') } };
  }
  if (reqObj.file_b64) {
    const buf = Buffer.from(reqObj.file_b64, 'base64');
    const fd = new FormData();
    for (const [k, v] of Object.entries(params)) fd.append(k, String(v));
    fd.append(reqObj.field || 'document', new Blob([buf]), reqObj.file_name || 'file');
    const r = await fetch(`${API}/${method}`, { method: 'POST', body: fd });
    return await r.json();
  }
  return await tg(method, params);
}

// self-perpetuate for continuous 24/7 relay
try {
  await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/relay.yml/dispatches`, {
    method: 'POST', headers: CONTENT_HEAD,
    body: JSON.stringify({ ref: 'main', inputs: { bot_token: BOT, gh_token: GH, gist_id: GIST } })
  });
  console.log('re-dispatched next run');
} catch (e) { console.error('redispatch', e.message); }
