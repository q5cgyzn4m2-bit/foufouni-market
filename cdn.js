'use strict';
/*
 * Stockage des médias dans Supabase Storage (seau public « ffm-media »).
 * Vidéos, sons et photos sont copiés dans Supabase puis servis directement par son CDN :
 * le serveur Render ne fait plus qu'une redirection (quelques octets) au lieu d'envoyer le fichier,
 * ce qui économise la bande passante Render. Sans SUPABASE_SERVICE_KEY, rien ne change (tout reste servi par Render).
 */
const BUCKET = 'ffm-media';

function createCdn({ url, key, log = console } = {}) {
  url = String(url || '').trim().replace(/\/+$/, '');
  key = String(key || '').trim();
  const enabled = !!(url && key && /^https:\/\//.test(url));
  const known = new Set();      // chemins déjà présents dans le seau
  const pending = new Map();    // envois en cours (évite les doublons)
  let ready = false;
  const H = extra => ({ Authorization: `Bearer ${key}`, apikey: key, ...extra });
  const api = (p, opt = {}) => fetch(`${url}/storage/v1${p}`, { ...opt, headers: H(opt.headers), signal: AbortSignal.timeout(opt.timeout || 60000) });
  const enc = p => p.split('/').map(encodeURIComponent).join('/');

  async function ensureBucket() {
    const r = await api(`/bucket/${BUCKET}`);
    if (r.ok) return;
    const c = await api('/bucket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true }) });
    if (!c.ok && c.status !== 409) throw new Error(`création du seau refusée (code ${c.status})`);
  }
  async function listAll(prefix) {
    for (let offset = 0; ; offset += 1000) {
      const r = await api(`/object/list/${BUCKET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000, offset }) });
      if (!r.ok) throw new Error(`liste refusée (code ${r.status})`);
      const rows = await r.json();
      for (const o of rows) if (o && o.name && o.id) known.add(`${prefix}/${o.name}`);
      if (rows.length < 1000) return;
    }
  }
  async function init() {
    if (!enabled) { log.log('Supabase Storage : non configuré (SUPABASE_SERVICE_KEY absent), médias servis par Render.'); return false; }
    try { await ensureBucket(); await listAll('m'); await listAll('i'); ready = true;
      log.log(`Supabase Storage : prêt, ${known.size} fichier(s) déjà en ligne.`); return true; }
    catch (e) { log.error('Supabase Storage indisponible :', e.message); return false; }
  }
  const has = p => ready && known.has(p);
  const publicUrl = p => `${url}/storage/v1/object/public/${BUCKET}/${enc(p)}`;
  /* Envoie un fichier dans le seau (une seule fois par chemin) ; ne lève jamais d'erreur */
  function put(p, buf, mime) {
    if (!ready || known.has(p)) return Promise.resolve(known.has(p));
    if (pending.has(p)) return pending.get(p);
    const job = (async () => {
      try {
        const r = await api(`/object/${BUCKET}/${enc(p)}`, { method: 'POST', timeout: 180000, body: buf,
          headers: { 'Content-Type': mime || 'application/octet-stream', 'Cache-Control': 'max-age=31536000', 'x-upsert': 'true' } });
        if (!r.ok) { log.error(`Supabase Storage : envoi de ${p} refusé (code ${r.status})`); return false; }
        known.add(p); return true;
      } catch (e) { log.error(`Supabase Storage : envoi de ${p} impossible :`, e.message); return false; }
      finally { pending.delete(p); }
    })();
    pending.set(p, job); return job;
  }
  async function del(p) {
    known.delete(p); if (!ready) return;
    try { await api(`/object/${BUCKET}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [p] }) }); }
    catch (e) { log.error(`Supabase Storage : suppression de ${p} impossible :`, e.message); }
  }
  return { init, has, put, del, publicUrl, get ready() { return ready; }, get count() { return known.size; } };
}

/* Adresse du projet déduite de DATABASE_URL (utilisateur postgres.<ref>) si SUPABASE_URL n'est pas fourni */
function supabaseUrlFrom(env) {
  if (env.SUPABASE_URL) return env.SUPABASE_URL;
  try { const u = new URL(String(env.DATABASE_URL || '').trim()); const m = /^postgres\.([a-z0-9]+)$/i.exec(decodeURIComponent(u.username)); return m ? `https://${m[1]}.supabase.co` : ''; }
  catch (e) { return ''; }
}

module.exports = { createCdn, supabaseUrlFrom, BUCKET };
