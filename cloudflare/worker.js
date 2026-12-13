// مخزن «منتقيات الشعر» على Cloudflare: خلفيات الصفحات الشخصية وإلقاءات القرّاء.
// كل خمس دقائق ينقل ما قبِله المطوّر من قاعدة التطبيق إلى R2، ويحذف ما حُذف.
// ويقدّم الملفات للتطبيق والموقع:  /bg/<uid>_<v>.jpg  /bg/index.json  /voices/index.json  /voices/v/<id>/all.m4a
const PROJECT = 'muntaqayat';
const KEY = 'AIzaSyDGy7PPhEtyp5J5PNn9f2waBwEblfD1Ntg'; // مفتاح الويب العام للتطبيق (ليس سراً)
const QUERY = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:runQuery?key=${KEY}`;
const OLD_BG = 'https://raw.githubusercontent.com/www774475437-svg/muntaqayat-backgrounds/main/';
const OLD_V = 'https://raw.githubusercontent.com/www774475437-svg/muntaqayat-voices/main/';
const SAFE_BG = /^[A-Za-z0-9_-]{6,64}$/;
const SAFE_V = /^[A-Za-z0-9_-]{6,120}$/;
const MAX = 1_000_000;

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS' };

function b64(s) {
  const t = atob(s);
  const u = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i);
  return u;
}

async function waiting(collection, status, withStored, limit) {
  const filters = [{ fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: status } } }];
  if (withStored) filters.push({ fieldFilter: { field: { fieldPath: 'stored' }, op: 'EQUAL', value: { booleanValue: false } } });
  const q = { structuredQuery: { from: [{ collectionId: collection }], where: { compositeFilter: { op: 'AND', filters } }, limit } };
  try {
    const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(q) });
    if (!r.ok) { console.log('could not read', collection, status, r.status); return []; }
    return (await r.json()).filter((x) => x.document).map((x) => x.document);
  } catch (e) {
    console.log('could not read', collection, status, String(e));
    return [];
  }
}

async function listKeys(env, prefix) {
  const out = [];
  let cursor;
  do {
    const l = await env.STORE.list({ prefix, cursor });
    for (const o of l.objects) out.push(o.key);
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  return out;
}

// أول مرة: ينسخ ما كان في GitHub حتى لا يضيع شيء
async function seed(env) {
  if (!(await env.STORE.head('bg/index.json'))) {
    const r = await fetch(OLD_BG + 'bg/index.json');
    if (r.ok) {
      const idx = await r.json();
      for (const [uid, v] of Object.entries(idx)) {
        if (!SAFE_BG.test(uid)) continue;
        const f = await fetch(`${OLD_BG}bg/${uid}_${v}.jpg`);
        if (f.ok) await env.STORE.put(`bg/${uid}_${v}.jpg`, await f.arrayBuffer(), { httpMetadata: { contentType: 'image/jpeg' } });
      }
      await bgIndex(env);
    }
  }
  if (!(await env.STORE.head('voices/index.json'))) {
    const r = await fetch(OLD_V + 'index.json');
    if (r.ok) {
      const idx = await r.json();
      const items = [];
      for (const x of idx.items || []) {
        if (!SAFE_V.test(x.id)) continue;
        const f = await fetch(`${OLD_V}v/${x.id}/all.m4a`);
        if (!f.ok) continue;
        await env.STORE.put(`voices/v/${x.id}/all.m4a`, await f.arrayBuffer(), { httpMetadata: { contentType: 'audio/mp4' } });
        items.push(x);
      }
      await env.STORE.put('voices/index.json', JSON.stringify({ items }), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    }
  }
}

async function bgIndex(env) {
  const index = {};
  for (const k of (await listKeys(env, 'bg/')).sort()) {
    const m = /^bg\/([A-Za-z0-9_-]{6,64})_([0-9]+)\.jpg$/.exec(k);
    if (m) index[m[1]] = Number(m[2]);
  }
  const sorted = Object.fromEntries(Object.keys(index).sort().map((k) => [k, index[k]]));
  await env.STORE.put('bg/index.json', JSON.stringify(sorted), { httpMetadata: { contentType: 'application/json' } });
}

async function syncBackgrounds(env) {
  let changed = false;
  for (const d of await waiting('backgrounds', 'approved', true, 200)) {
    const uid = d.name.split('/').pop();
    const f = d.fields || {};
    const v = f.v && f.v.integerValue;
    const data = f.data && f.data.stringValue;
    if (!SAFE_BG.test(uid) || !v || !/^\d+$/.test(String(v)) || !data) continue;
    const target = `bg/${uid}_${v}.jpg`;
    if (!(await env.STORE.head(target))) {
      let raw;
      try { raw = b64(data); } catch { continue; }
      if (raw.length > MAX || !(raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff)) continue;
      await env.STORE.put(target, raw, { httpMetadata: { contentType: 'image/jpeg' } });
      console.log('added', target);
      changed = true;
    }
    for (const old of await listKeys(env, `bg/${uid}_`)) {
      if (old !== target) { await env.STORE.delete(old); console.log('cleared', old); changed = true; }
    }
  }
  for (const d of await waiting('backgrounds', 'removed', true, 200)) {
    const uid = d.name.split('/').pop();
    if (!SAFE_BG.test(uid)) continue;
    for (const old of await listKeys(env, `bg/${uid}_`)) { await env.STORE.delete(old); console.log('removed', old); changed = true; }
  }
  if (changed) await bgIndex(env);
}

async function syncVoices(env) {
  let items = [];
  try { items = (await (await env.STORE.get('voices/index.json')).json()).items || []; } catch {}
  const by = new Map(items.map((x) => [x.id, x]));
  let changed = false;
  const nums = (f, k) => ((f[k] && f[k].arrayValue && f[k].arrayValue.values) || []).map((x) => Number(x.integerValue || 0));
  const text = (f, k) => (f[k] && f[k].stringValue) || '';
  for (const d of await waiting('voices', 'approved', true, 50)) {
    const vid = d.name.split('/').pop();
    const f = d.fields || {};
    const parts = ((f.parts && f.parts.arrayValue && f.parts.arrayValue.values) || []).map((p) => p.bytesValue);
    if (!SAFE_V.test(vid) || !parts.length || !parts.every(Boolean)) continue;
    let raw;
    try { raw = parts.map(b64); } catch { continue; }
    const ftyp = (b) => b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
    if (raw.reduce((a, b) => a + b.length, 0) > MAX || !raw.every(ftyp)) continue;
    for (const old of await listKeys(env, `voices/v/${vid}/`)) await env.STORE.delete(old);
    await env.STORE.put(`voices/v/${vid}/all.m4a`, raw[0], { httpMetadata: { contentType: 'audio/mp4' } });
    by.set(vid, { id: vid, key: text(f, 'key').slice(0, 80), title: text(f, 'title').slice(0, 200), poet: text(f, 'poet').slice(0, 120), name: text(f, 'name').slice(0, 80), t: nums(f, 't').slice(0, 400), dur: Number((f.dur && f.dur.integerValue) || 0) });
    console.log('added voice', vid);
    changed = true;
  }
  for (const d of await waiting('voices', 'removed', false, 50)) {
    const vid = d.name.split('/').pop();
    if (SAFE_V.test(vid) && by.has(vid)) {
      for (const old of await listKeys(env, `voices/v/${vid}/`)) await env.STORE.delete(old);
      by.delete(vid);
      console.log('removed voice', vid);
      changed = true;
    }
  }
  if (changed) {
    const out = { items: [...by.keys()].sort().map((k) => by.get(k)) };
    await env.STORE.put('voices/index.json', JSON.stringify(out), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  }
}

async function run(env) {
  await seed(env);
  await syncBackgrounds(env);
  await syncVoices(env);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('no', { status: 405, headers: CORS });
    const key = decodeURIComponent(url.pathname.slice(1));
    if (key === '' || key === 'health') return Response.json({ ok: true, bg: !!(await env.STORE.head('bg/index.json')), voices: !!(await env.STORE.head('voices/index.json')) }, { headers: CORS });
    if (!/^(bg\/[A-Za-z0-9_.-]+|voices\/index\.json|voices\/v\/[A-Za-z0-9_-]+\/all\.m4a)$/.test(key)) return new Response('not found', { status: 404, headers: CORS });
    const obj = req.method === 'HEAD' ? await env.STORE.head(key) : await env.STORE.get(key, { range: req.headers });
    if (!obj) return new Response('not found', { status: 404, headers: CORS });
    const h = new Headers(CORS);
    obj.writeHttpMetadata(h);
    h.set('etag', obj.httpEtag);
    h.set('accept-ranges', 'bytes');
    h.set('cache-control', key.endsWith('index.json') ? 'public, max-age=60' : 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD') { h.set('content-length', String(obj.size)); return new Response(null, { headers: h }); }
    if (obj.range && req.headers.get('range')) {
      const off = obj.range.offset || 0;
      const len = obj.range.length != null ? obj.range.length : obj.size - off;
      h.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
      h.set('content-length', String(len));
      return new Response(obj.body, { status: 206, headers: h });
    }
    h.set('content-length', String(obj.size));
    return new Response(obj.body, { headers: h });
  },
};
