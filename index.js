const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const pino = require('pino'), http = require('http'), fs = require('fs'), path = require('path');

let DatabaseSync = null; try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}
let QRCodeLib = null; try { QRCodeLib = require('qrcode'); } catch (_) {}

const API_KEYS = [...new Set(`${process.env.GEMINI_API_KEYS || ""},${process.env.GEMINI_API_KEY || ""}`.split(/[\s,;]+/).map(k => k.trim()).filter(Boolean))];
const SERPER_API_KEY = (process.env.SERPER_API_KEY || "").trim();
const CHAT_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen", "gemini-3.1-flash-lite", "gemma-4-31b-it", "gemma-4-26b-a4b-it"];
const SEARCH_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen"];
const CREATOR_PHONE = "243977332867", SELF_URL = "https://gim-sney.onrender.com";
const MEMORY_DB_DIR = process.env.MEMORY_DIR || path.join(__dirname, 'gim_memory_db');

const botSentIds = new Set(), lastUserImages = new Map();
let latestQrString = null, latestPairingCode = null, latestPairingTime = 0, isWaConnected = false;
let activeSock = null, reconnectTimer = null, isRenewing = false;

process.on('uncaughtException', (e) => console.error('[ERREUR]:', e.message));
process.on('unhandledRejection', (e) => console.error('[PROMESSE]:', e.message));

function scheduleBotStart(d = 3000) { if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = setTimeout(() => { reconnectTimer = null; startBot(); }, d); }
function renewPairingSession() {
    if (isRenewing) return; isRenewing = true;
    latestPairingCode = null; latestPairingTime = 0; latestQrString = null; isWaConnected = false;
    try { if (activeSock) activeSock.end(undefined); } catch (_) {}
    activeSock = null;
    try { fs.rmSync('session_auth', { recursive: true, force: true }); } catch (_) {}
    scheduleBotStart(1200); setTimeout(() => { isRenewing = false; }, 4000);
}

const PORT = process.env.PORT || 10000;
http.createServer(async (req, res) => {
    if (req.url === '/diag') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        if (!API_KEYS.length) return res.end('❌ GEMINI_API_KEY absente dans Render -> Environment !');
        const info = [`Clés Gemini: ${API_KEYS.length}`, `Serper configuré: ${Boolean(SERPER_API_KEY)}`, `WhatsApp connecté: ${isWaConnected}`];
        for (const m of ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen"]) {
            try {
                const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${API_KEYS[0]}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Dis OK' }] }], generationConfig: { maxOutputTokens: 20 } }), signal: AbortSignal.timeout(10000) });
                const d = await r.json();
                info.push(r.ok ? `✅ ${m}: 200 OK` : `❌ ${m}: ${r.status} -> ${d.error?.message || 'Err'}`);
            } catch (e) { info.push(`❌ ${m}: ${e.message}`); }
        }
        if (SERPER_API_KEY) {
            const s = await fetchSerperWebContext("football fixtures today", "MATCH_ANALYSIS");
            info.push(s ? `✅ Serper Web Search: OK (${s.length} car.)` : `❌ Serper Web Search: Vide/Erreur`);
        }
        return res.end(info.join('\n'));
    }
    if (req.url && req.url.startsWith('/pair')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (isWaConnected) return res.end('<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>✅ Connecté à WhatsApp !</h2></body></html>');
        if (req.url.includes('renew=1')) { renewPairingSession(); return res.end('<html><head><meta http-equiv="refresh" content="3;url=/pair"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>⏳ Nouveau code...</h2></body></html>'); }
        const age = latestPairingTime ? Math.floor((Date.now() - latestPairingTime) / 1000) : 9999;
        const body = (latestPairingCode && age <= 75)
            ? `<div style="font-size:34px;font-weight:bold;color:#00a884;margin:15px">${latestPairingCode}</div><p>Il y a <b>${age}s</b></p><button onclick="navigator.clipboard.writeText('${latestPairingCode}')" style="padding:12px 24px;background:#00a884;color:#fff;border:0;border-radius:8px">📋 Copier</button><br><a href="/pair?renew=1" style="display:inline-block;margin-top:16px;color:#8696a0">🔄 Nouveau code</a>`
            : `<p style="color:#ff8a80">${latestPairingCode ? `⚠️ Expiré (${age}s)` : '⏳ Aucun code'}</p><a href="/pair?renew=1" style="display:inline-block;padding:14px 26px;background:#00a884;color:#fff;text-decoration:none;border-radius:8px">🔄 Générer un nouveau code</a>`;
        return res.end(`<html><head><meta http-equiv="refresh" content="5"></head><body style="font-family:sans-serif;text-align:center;padding:30px;background:#0b141a;color:#e9edef"><h2>📱 Connexion GIM SNEY</h2>${body}</body></html>`);
    }
    if (req.url === '/qr') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (isWaConnected) return res.end('<html><body style="text-align:center;padding:40px"><h2>✅ Connecté !</h2></body></html>');
        if (latestQrString && QRCodeLib) { try { return res.end(`<html><head><meta http-equiv="refresh" content="10"></head><body style="text-align:center;padding:30px">${await QRCodeLib.toString(latestQrString, { type: 'svg', width: 320 })}</body></html>`); } catch (_) {} }
        return res.end('<html><body style="text-align:center;padding:40px"><p>Utilise <a href="/pair">/pair</a></p></body></html>');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('GIM SNEY IA PRO active 24h/24 ! Creee par ILUNGA MONGA DIEUDONNE.');
}).listen(PORT, () => console.log(`[HTTP] Port ${PORT} | CLES=${API_KEYS.length}`));
setInterval(() => { fetch(SELF_URL).catch(() => {}); }, 600000);

// ==========================================
// RECHERCHE WEB EN DIRECT VIA SERPER
// ==========================================
async function querySerperText(q, hl = 'fr') {
    if (!SERPER_API_KEY || !q) return [];
    try {
        const r = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': SERPER_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q, hl, num: 6 }),
            signal: AbortSignal.timeout(7000)
        });
        if (!r.ok) return [];
        const d = await r.json(), lines = [];
        if (d.answerBox?.answer || d.answerBox?.snippet) lines.push(`[Réponse directe] ${d.answerBox.title || ''}: ${d.answerBox.answer || d.answerBox.snippet}`);
        if (d.sportsResults?.games) lines.push(`[Matchs] ${JSON.stringify(d.sportsResults.games).slice(0, 700)}`);
        for (const it of (d.organic || []).slice(0, 5)) {
            lines.push(`• ${it.title}${it.date ? ` (${it.date})` : ''} : ${it.snippet || ''}`);
        }
        return lines;
    } catch (_) { return []; }
}

async function fetchSerperWebContext(q = "", intent = "") {
    if (!SERPER_API_KEY) return null;
    const now = new Date();
    const enDate = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Africa/Lubumbashi' });
    const frDate = now.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lubumbashi' });

    let queries = [];
    if (intent === 'MATCH_ANALYSIS') {
        const hasTeams = /\b(vs|contre)\b/i.test(q);
        queries = hasTeams
            ? [[`${q} ${enDate} preview form standings injuries H2H`, 'en'], [`${q} classement forme absents ${frDate}`, 'fr']]
            : [[`football matches ${enDate} fixtures schedule`, 'en'], [`matchs football aujourd'hui ${frDate} programme heure`, 'fr']];
    } else {
        queries = [[q, 'fr']];
    }

    const results = await Promise.all(queries.map(([qq, hl]) => querySerperText(qq, hl)));
    const merged = [...new Set(results.flat())].join('\n').slice(0, 3200);
    return merged.trim() || null;
}

// ==========================================
// COFFRE PHOTO & ALBUM VISAGES FAMILLE
// ==========================================
function rememberUserImage(uid, mime, buf, label = '') { if (uid && buf) { lastUserImages.set(uid, { kind: 'image', mimeType: mime, data: buf.toString('base64'), label, ts: Date.now() }); if (lastUserImages.size > 100) lastUserImages.delete(lastUserImages.keys().next().value); } }
function getRecentUserImage(uid) { const it = lastUserImages.get(uid); if (!it || Date.now() - it.ts > 1800000) { lastUserImages.delete(uid); return null; } return it; }
function getPhotoDir(uid) { const d = path.join(MEMORY_DB_DIR, `photos_${String(uid || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')}`); fs.mkdirSync(d, { recursive: true }); return d; }

function saveUserPhoto(uid, mime, buf, label = '') {
    if (!uid || !buf) return;
    rememberUserImage(uid, mime, buf, label);
    try {
        const d = getPhotoDir(uid), mp = path.join(d, 'meta.json');
        let list = []; if (fs.existsSync(mp)) { try { list = JSON.parse(fs.readFileSync(mp, 'utf8')) || []; } catch (_) {} }
        const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg', fn = `img_${Date.now()}.${ext}`;
        fs.writeFileSync(path.join(d, fn), buf);
        list.push({ file: fn, mimeType: mime, label: String(label || '').slice(0, 180), ts: Date.now() });
        while (list.length > 5) { const old = list.shift(); try { fs.unlinkSync(path.join(d, old.file)); } catch (_) {} }
        fs.writeFileSync(mp, JSON.stringify(list));
    } catch (_) {}
}
function tagLatestUserPhoto(uid, note = '') {
    try {
        const d = getPhotoDir(uid), mp = path.join(d, 'meta.json'); if (!fs.existsSync(mp)) return;
        const list = JSON.parse(fs.readFileSync(mp, 'utf8')) || []; if (!list.length) return;
        list[list.length - 1].label = `${list[list.length - 1].label || ''} | ${note}`.slice(0, 220);
        fs.writeFileSync(mp, JSON.stringify(list));
    } catch (_) {}
}
function recallUserPhoto(uid, query = '') {
    try {
        const d = getPhotoDir(uid), mp = path.join(d, 'meta.json'); if (!fs.existsSync(mp)) return null;
        const list = JSON.parse(fs.readFileSync(mp, 'utf8')) || []; if (!list.length) return null;
        const q = query.toLowerCase(); let chosen = list[list.length - 1];
        if (/\b(avant[- ]?derni[eè]re|pr[eé]c[eé]dente)\b/i.test(q) && list.length >= 2) chosen = list[list.length - 2];
        else if (/\b(premi[eè]re|plus ancienne)\b/i.test(q)) chosen = list[0];
        else {
            const toks = q.split(/[^a-z0-9àâéèêëîïôöùûüç]+/i).filter(t => t.length >= 3 && !/photo|image|capture|montre|envoie|renvoie|celle|tout|heure|avant|moi|que|t'ai|envoy/.test(t));
            if (toks.length) { const m = [...list].reverse().find(it => toks.some(t => (it.label || '').toLowerCase().includes(t))); if (m) chosen = m; }
        }
        const fp = path.join(d, chosen.file); if (!fs.existsSync(fp)) return null;
        return { buffer: fs.readFileSync(fp), mimeType: chosen.mimeType || 'image/jpeg', label: chosen.label };
    } catch (_) { return null; }
}

function getFacesDir() { const d = path.join(MEMORY_DB_DIR, 'faces'); fs.mkdirSync(d, { recursive: true }); return d; }
function saveFace(name, mime, buf) {
    if (!name || !buf) return false;
    try {
        const d = getFacesDir(), mp = path.join(d, 'faces.json'), cleanName = name.trim();
        let list = []; if (fs.existsSync(mp)) { try { list = JSON.parse(fs.readFileSync(mp, 'utf8')) || []; } catch (_) {} }
        const slug = cleanName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_');
        const ext = mime.includes('png') ? 'png' : 'jpg', fn = `face_${slug}.${ext}`;
        fs.writeFileSync(path.join(d, fn), buf);
        list = list.filter(f => f.slug !== slug);
        list.push({ slug, name: cleanName, file: fn, mimeType: mime, ts: Date.now() });
        if (list.length > 8) list = list.slice(-8);
        fs.writeFileSync(mp, JSON.stringify(list));
        return true;
    } catch (_) { return false; }
}
function listFaces() {
    try {
        const d = getFacesDir(), mp = path.join(d, 'faces.json'); if (!fs.existsSync(mp)) return [];
        return (JSON.parse(fs.readFileSync(mp, 'utf8')) || []).map(f => { const fp = path.join(d, f.file); return fs.existsSync(fp) ? { ...f, buffer: fs.readFileSync(fp) } : null; }).filter(Boolean);
    } catch (_) { return []; }
}
function findFaceByQuery(q = '') {
    const faces = listFaces(); if (!faces.length) return null;
    const norm = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const aliases = [['melanie', 'soeur', 'jacqueline'], ['odilon', 'frere', 'mbuya'], ['dieudonne', 'moi', 'createur'], ['christine', 'mulimbi', 'deuxieme mere'], ['fatuma', 'nyota', 'mere biologique']];
    for (const f of faces) {
        const fn = f.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (fn.split(/\s+/).some(w => w.length >= 3 && norm.includes(w))) return f;
        for (const grp of aliases) { if (grp.some(k => fn.includes(k)) && grp.some(k => norm.includes(k))) return f; }
    }
    return null;
}

function isRecallOwnPhotoRequest(q = "") {
    return /\b((que )?(je t'?(ai )?envoy|j'ai envoy|tu m'?(as )?envoy).*(photo|image|capture)|(photo|image|capture).*(que )?(je t'?(ai )?envoy|j'ai envoy|tu m'?(as )?envoy|d'avant|tout [aà] l'heure)|renvoie[- ]?(moi )?(la |ma )?(photo|image|capture)|ma (derni[eè]re |premi[eè]re |avant[- ]?derni[eè]re )(photo|image|capture))\b/i.test(q);
}
function isPrivatePhotoLookup(q = "") {
    if (isRecallOwnPhotoRequest(q)) return true;
    return /\b(sa photo|mon visage|ma photo|(photo|image) de (moi|ma s[œo]ur|mon fr[eè]re|ma m[eè]re|mon p[eè]re|m[eé]lanie|odilon|christine|fatuma|mariam|ma famille))\b/i.test(q);
}

class CreatorMemoryEngine {
    constructor(dir = MEMORY_DB_DIR, phone = CREATOR_PHONE) {
        this.dataDir = dir; this.backupDir = path.join(dir, 'backups'); this.authorizedPhone = String(phone).replace(/\D/g, '');
        this.sqlitePath = path.join(dir, 'creator_memory.sqlite'); this.jsonPath = path.join(dir, 'creator_memory.json');
        this.backend = 'json'; this.db = null; this.state = { persons: [], projects: [], memories: [], memory_audit_log: [] };
        fs.mkdirSync(this.backupDir, { recursive: true }); this.init(); this.seed();
    }
    init() {
        if (DatabaseSync) {
            try {
                this.db = new DatabaseSync(this.sqlitePath);
                this.db.exec(`CREATE TABLE IF NOT EXISTS persons(id TEXT PRIMARY KEY,full_name TEXT,role TEXT,info TEXT,conf TEXT,sensitive INTEGER DEFAULT 0,updated_at TEXT);CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT,vision TEXT,updated_at TEXT);CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY,category TEXT,person_name TEXT,information TEXT,communicated_at TEXT,conf TEXT,sensitive INTEGER DEFAULT 0,updated_at TEXT);CREATE TABLE IF NOT EXISTS memory_audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,memory_id TEXT,action TEXT,old_val TEXT,new_val TEXT,actor TEXT,created_at TEXT);`);
                this.backend = 'sqlite'; return;
            } catch (_) { this.db = null; }
        }
        if (fs.existsSync(this.jsonPath)) { try { this.state = JSON.parse(fs.readFileSync(this.jsonPath, 'utf8')) || this.state; } catch (_) {} }
        this.saveJ();
    }
    saveJ() { if (this.backend !== 'json') return; const t = `${this.jsonPath}.tmp`; fs.writeFileSync(t, JSON.stringify(this.state, null, 2)); fs.renameSync(t, this.jsonPath); }
    upsert(tbl, r, cols) {
        r.updated_at = new Date().toISOString();
        if (this.backend === 'sqlite') this.db.prepare(`INSERT INTO ${tbl}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${cols.slice(1).map(c => `${c}=excluded.${c}`).join(',')}`).run(...cols.map(c => r[c] ?? null));
        else { const a = this.state[tbl], i = a.findIndex(x => x.id === r.id); if (i >= 0) a[i] = r; else a.push(r); this.saveJ(); }
    }
    getMemoryById(id) { return this.backend === 'sqlite' ? (this.db.prepare(`SELECT * FROM memories WHERE id=?`).get(id) || null) : (this.state.memories.find(m => m.id === id) || null); }
    seed() {
        const pc = ['id', 'full_name', 'role', 'info', 'conf', 'sensitive', 'updated_at'];
        [
            { id: 'dieudonne', full_name: 'ILUNGA MONGA DIEUDONNÉ', role: 'Créateur', info: 'RDC, Fungurume (Lualaba). 6e secondaire scientifique. Calme, silencieux, réservé, réfléchi, parle lentement. Philosophie, silence, beauté, Dieu Créateur, Bible, science/spiritualité. Spécialité univ. non choisie. WhatsApp:+243977332867.', conf: 'confirmee', sensitive: 0 },
            { id: 'fatuma', full_name: 'ILUNGA NYOTA FATUMA', role: 'Mère biologique', info: 'Née le 13 décembre 1977 (13/12/1977). Discrétion sur l’enfance.', conf: 'confirmee', sensitive: 0 },
            { id: 'leon', full_name: 'ILUNGA MONGA LÉON', role: 'Père (décédé)', info: 'Né 8 mai 1966, décédé 23 janvier 2025. Kikamba (Kongolo, Tanganyika). Agronome et médecin. Haut-Katanga.', conf: 'declaree', sensitive: 0 },
            { id: 'eaudilake', full_name: 'ILUNGA EAUDILAKE', role: 'Grand-père paternel', info: '98 ans déclarés. Kikamba, Kaseya (Kongolo). 7 enfants: ILUNGA MONGA LÉON, ILUNGA PAUL, ILUNGA KAZADI, ILUNGA POULIE, ILUNGA MAWA, ILUNGA JULLE, ILUNGA BERNARD.', conf: 'declaree', sensitive: 0 },
            { id: 'christine', full_name: 'MULIMBI CHRISTINE', role: 'Deuxième mère', info: '2e épouse d’ILUNGA MONGA LÉON. Rôle maternel précieux depuis 2012. Vit à Lubumbashi avec ses enfants après le décès.', conf: 'confirmee', sensitive: 0 },
            { id: 'melanie', full_name: 'ILUNGA MÉLANIE JACQUELINE', role: 'Sœur', info: 'Grande sœur de Dieudonné.', conf: 'declaree', sensitive: 0 },
            { id: 'odilon', full_name: 'ILUNGA MBUYA ODILON', role: 'Frère', info: 'Frère de Dieudonné.', conf: 'declaree', sensitive: 0 },
            { id: 'mariam', full_name: 'MARIAM', role: 'Famille (lien à préciser)', info: 'Vit avec sa mère à Kongolo.', conf: 'declaree', sensitive: 0 }
        ].forEach(p => this.upsert('persons', p, pc));
        [['future_lab', 'ILUNGA FUTURE LAB', 'Fondateur: Dieudonné. Devise: THE FUTURE BEGINS WITH SCIENCE. Montagne forêt congolaise (RDC), inspiré de Kaal (Krrish 3). IA, chimie, info, biologie, médecine/biotech, astronomie, énergie.'], ['gim_sney', 'GIM SNEY', 'Assistant IA (sport, sciences, recherche, PDF/photos, images, WhatsApp, mémoire).'], ['jarvis', 'J.A.R.V.I.S. AI Business Hub RDC', 'Plateforme et assistant personnel intelligent en RDC.']].forEach(([id, name, vision]) => this.upsert('projects', { id, name, vision }, ['id', 'name', 'vision', 'updated_at']));
        const mc = ['id', 'category', 'person_name', 'information', 'communicated_at', 'conf', 'sensitive', 'updated_at'];
        [
            { id: 'mem_etudes', category: 'etudes', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Intérêts: biologie, robotique, IA, informatique, astronomie, géographie, histoire, écologie, chimie, tech avancées.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 0 },
            { id: 'mem_reves', category: 'ambitions', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Rêves: robot intelligent, IA avancée, logiciels, découvertes scientifiques, comprendre le vivant et l’univers, inventer technologies.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 0 },
            { id: 'mem_sensible', category: 'sensible', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Aucune question intrusive sur son enfance.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 1 }
        ].forEach(m => { if (!this.getMemoryById(m.id)) this.upsert('memories', m, mc); });
    }
    audit(id, a, ov, nv, ph) { const n = new Date().toISOString(); if (this.backend === 'sqlite') this.db.prepare(`INSERT INTO memory_audit_log(memory_id,action,old_val,new_val,actor,created_at) VALUES(?,?,?,?,?,?)`).run(id, a, ov || null, nv || null, ph, n); else { this.state.memory_audit_log.push({ id: Date.now(), memory_id: id, action: a, old_val: ov, new_val: nv, actor: ph, created_at: n }); this.saveJ(); } }
    addMemory({ category = 'general', person_name = 'ILUNGA MONGA DIEUDONNÉ', information, actorPhone }) {
        if (String(actorPhone).replace(/\D/g, '') !== this.authorizedPhone) return { saved: false, reason: 'Accès refusé.' };
        const id = `mem_${Date.now()}`;
        this.upsert('memories', { id, category, person_name, information: information.trim(), communicated_at: new Date().toISOString().slice(0, 10), conf: 'confirmee', sensitive: 0 }, ['id', 'category', 'person_name', 'information', 'communicated_at', 'conf', 'sensitive', 'updated_at']);
        this.audit(id, 'CREATE', null, information.trim(), this.authorizedPhone);
        return { saved: Boolean(this.getMemoryById(id)), id };
    }
    updateMemory(id, ni, ph) {
        if (String(ph).replace(/\D/g, '') !== this.authorizedPhone) return { updated: false, reason: 'Accès refusé.' };
        const o = this.getMemoryById(id); if (!o) return { updated: false, reason: 'ID introuvable.' };
        const n = new Date().toISOString();
        if (this.backend === 'sqlite') this.db.prepare(`UPDATE memories SET information=?,updated_at=? WHERE id=?`).run(ni.trim(), n, id); else { o.information = ni.trim(); o.updated_at = n; this.saveJ(); }
        this.audit(id, 'UPDATE', o.information, ni.trim(), this.authorizedPhone); return { updated: true };
    }
    deleteMemory(id, ph) {
        if (String(ph).replace(/\D/g, '') !== this.authorizedPhone) return { deleted: false, reason: 'Accès refusé.' };
        const o = this.getMemoryById(id); if (!o) return { deleted: false, reason: 'ID introuvable.' };
        if (this.backend === 'sqlite') this.db.prepare(`DELETE FROM memories WHERE id=?`).run(id); else { this.state.memories = this.state.memories.filter(m => m.id !== id); this.saveJ(); }
        this.audit(id, 'DELETE', o.information, null, this.authorizedPhone); return { deleted: true };
    }
    createBackup() { const d = path.join(this.backupDir, `bkp_${Date.now()}.${this.backend === 'sqlite' ? 'sqlite' : 'json'}`); fs.copyFileSync(this.backend === 'sqlite' ? this.sqlitePath : this.jsonPath, d); return d; }
    searchRelevant(q = "", isC = false) {
        if (!isC) return { authorized: false, contextText: 'ACCES RESTREINT : Ne divulgue pas la vie privée du Créateur.' };
        const ps = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM persons`).all() : this.state.persons;
        const prs = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM projects`).all() : this.state.projects;
        const ms = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM memories WHERE sensitive=0`).all() : this.state.memories.filter(m => !m.sensitive);
        return { authorized: true, contextText: [`[CREATEUR +${this.authorizedPhone}]`, ...ps.map(p => `- ${p.full_name} (${p.role}): ${p.info}`), ...prs.map(pr => `- ${pr.name}: ${pr.vision}`), ...ms.slice(-10).map(m => `- [${m.id}|${m.category}] ${m.information}`)].join('\n') };
    }
    getStatsSummary() { return `${this.backend.toUpperCase()} | Personnes: ${(this.backend === 'sqlite' ? this.db.prepare(`SELECT COUNT(*) c FROM persons`).get().c : this.state.persons.length)} | Visages: ${listFaces().length}`; }
}

function formatTimeAgo(iso) { if (!iso) return "premier echange"; const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000); if (m < 2) return "a l'instant"; if (m < 60) return `il y a ${m}m`; const h = Math.floor(m / 60); return h < 24 ? `il y a ${h}h` : `il y a ${Math.floor(h / 24)}j`; }
class PersistentMemoryDB {
    constructor(dir = MEMORY_DB_DIR) { this.dir = dir; this.cache = new Map(); fs.mkdirSync(dir, { recursive: true }); }
    fp(uid) { return path.join(this.dir, `user_${String(uid || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`); }
    load(uid, name = "Membre") {
        if (this.cache.has(uid)) return this.cache.get(uid);
        let r = null; if (fs.existsSync(this.fp(uid))) { try { r = JSON.parse(fs.readFileSync(this.fp(uid), 'utf8')); } catch (_) {} }
        if (!r || typeof r !== 'object') r = { userId: uid, name, lastSeenAt: null, longTermFacts: [], recentMessages: [] };
        this.cache.set(uid, r); return r;
    }
    getGeminiHistory(uid, name) {
        const r = this.load(uid, name), v = [];
        for (let i = 0; i + 1 < (r.recentMessages || []).length; i++) { const a = r.recentMessages[i], b = r.recentMessages[i + 1]; if (a?.role === 'user' && b?.role === 'model' && a.text && b.text) { v.push({ role: 'user', parts: [{ text: a.text }] }, { role: 'model', parts: [{ text: b.text }] }); i++; } }
        return { record: r, geminiHistory: v.slice(-12), timeSinceLastSeen: formatTimeAgo(r.lastSeenAt) };
    }
    appendExchange(uObj, uTxt, bTxt, intent = 'GENERAL') {
        const r = this.load(uObj.userId, uObj.displayName), now = new Date().toISOString(); r.name = uObj.displayName || r.name; r.lastSeenAt = now;
        r.recentMessages.push({ role: 'user', text: uTxt, intent, timestamp: now }, { role: 'model', text: bTxt, intent, timestamp: now });
        while (r.recentMessages.length > 12) { const ou = r.recentMessages.shift(), om = r.recentMessages[0]?.role === 'model' ? r.recentMessages.shift() : null; if (ou?.text) r.longTermFacts.push(`[${now.slice(0, 10)}] "${ou.text.slice(0, 140)}" -> "${(om?.text || '').slice(0, 140)}"`); }
        if (r.longTermFacts.length > 15) r.longTermFacts = r.longTermFacts.slice(-15);
        const t = `${this.fp(r.userId)}.tmp`; fs.writeFileSync(t, JSON.stringify(r, null, 2)); fs.renameSync(t, this.fp(r.userId)); this.cache.set(r.userId, r);
    }
    clearUserMemory(uid) { this.cache.delete(uid); if (fs.existsSync(this.fp(uid))) fs.unlinkSync(this.fp(uid)); }
}

const memoryDB = new PersistentMemoryDB();
let creatorDB = null; try { creatorDB = new CreatorMemoryEngine(); } catch (e) { console.error('[CREATOR_DB]:', e.message); }

function isImgBuf(b) {
    if (!b || b.length < 1500 || b.length > 15728640) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    return (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') ? 'image/webp' : null;
}
async function dlImg(u) { if (!u || !/^https?:\/\//i.test(u)) return null; try { const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }, redirect: 'follow', signal: AbortSignal.timeout(8000) }); if (!r.ok) return null; const buf = Buffer.from(await r.arrayBuffer()), mime = isImgBuf(buf); return mime ? { buffer: buf, mimeType: mime } : null; } catch (_) { return null; } }
async function fetchBestWebImage(q) {
    if (!q?.trim()) return null; const seen = new Set(), tl = async (us) => { for (const u of us) { if (!u || seen.has(u)) continue; seen.add(u); const i = await dlImg(u); if (i) return i; } return null; };
    if (SERPER_API_KEY) { try { const r = await fetch('https://google.serper.dev/images', { method: 'POST', headers: { 'X-API-KEY': SERPER_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ q, num: 6 }), signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), f = await tl((d.images || []).flatMap(i => [i.imageUrl, i.thumbnailUrl])); if (f) return f; } } catch (_) {} }
    for (const l of ['fr', 'en']) { try { const r = await fetch(`https://${l}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=5&prop=pageimages&piprop=thumbnail|original&pithumbsize=1000&format=json&origin=*`, { headers: { 'User-Agent': 'GIMSneyBot/2.0' }, signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), ps = Object.values(d.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0)), f = await tl(ps.flatMap(p => [p.thumbnail?.source, p.original?.source])); if (f) return f; } } catch (_) {} }
    try { const r = await fetch(`https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime&iiurlwidth=1000&format=json&origin=*`, { headers: { 'User-Agent': 'GIMSneyBot/2.0' }, signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), ps = Object.values(d.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0)), f = await tl(ps.map(p => p.imageinfo?.[0]?.thumburl || (/image\/(jpeg|png|webp|gif)/i.test(p.imageinfo?.[0]?.mime || '') ? p.imageinfo[0].url : null))); if (f) return f; } } catch (_) {}
    return null;
}
function extractFallbackImageQuery(q = "") {
    if (isPrivatePhotoLookup(q) || !/\b(image|photo|foto|picture|pic|illustration|logo|montre[- ]?moi|envoie[- ]?moi.*(image|photo|foto|logo)|affiche)\b/i.test(q)) return null;
    const c = q.replace(/^(peux[- ]tu |tu peux |stp )?(me |m')?(envoyer|envoie|montrer|montre|trouver|trouve|chercher|cherche|donner|donne|afficher|affiche)[- ]?(moi )?(une |un |des |la |le |l'|les )?(belle |jolie |vraie )?(image|photo|foto|picture|pic|illustration)(s)?( de | d'| du | des | sur )?/i, '').replace(/[?!.]+$/g, '').trim();
    return c.length >= 2 ? c : null;
}

function extractPhone(j = "") { return (!j || j.endsWith('@g.us') || j.endsWith('@lid')) ? "" : (j.split('@')[0] || "").split(':')[0].replace(/\D/g, ''); }
async function resolveUserIdentity(msg, sock) {
    const rem = msg?.key?.remoteJid || "", p = msg?.key?.participant || "", alt = msg?.key?.participantAlt || "", fm = Boolean(msg?.key?.fromMe);
    let ph = extractPhone(alt) || extractPhone(p);
    if (!ph && p.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) { try { ph = extractPhone(await sock.signalRepository.lidMapping.getPNForLID(p)); } catch (_) {} }
    if (!ph && !rem.endsWith('@g.us')) ph = extractPhone(rem);
    if (!ph && fm) ph = CREATOR_PHONE;
    const isC = fm || ph === CREATOR_PHONE || p.includes(CREATOR_PHONE) || alt.includes(CREATOR_PHONE);
    if (isC && !ph) ph = CREATOR_PHONE;
    const lid = p.endsWith('@lid') ? p.split('@')[0].split(':')[0].replace(/\W/g, '') : '';
    return { userId: ph || (lid ? `lid_${lid}` : 'unknown'), phone: ph || null, isCreator: isC, displayName: msg?.pushName || (isC ? "Boss Dieudonne" : "Frerot") };
}
function unwrapMsg(m) { return !m ? null : m.ephemeralMessage?.message ? unwrapMsg(m.ephemeralMessage.message) : m.viewOnceMessage?.message ? unwrapMsg(m.viewOnceMessage.message) : m.viewOnceMessageV2?.message ? unwrapMsg(m.viewOnceMessageV2.message) : m.documentWithCaptionMessage?.message ? unwrapMsg(m.documentWithCaptionMessage.message) : m; }
function fmtWA(t = "") { return t.replace(/\[(IMAGE_SEARCH|SAVE_FACE)\s*:[^\]]*\]/gi, '').replace(/^.*?(Je vais (maintenant )?(chercher|vérifier|verifier|analyser|scanner)[^\n]*\n+)/gim, '').replace(/^\s*\*\s+/gm, '• ').replace(/^#{1,6}\s*(.+)$/gm, (_, x) => `*${x.replace(/\*/g, '').trim()}*`).replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^\s*---+\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim(); }
async function getBuf(m, type = 'image') { try { const s = await downloadContentFromMessage(m, type); let b = Buffer.from([]); for await (const c of s) b = Buffer.concat([b, c]); return b; } catch (_) { return null; } }
async function sendTracked(sock, jid, c, o = {}) { const s = await sock.sendMessage(jid, c, o); if (s?.key?.id) { botSentIds.add(s.key.id); if (botSentIds.size > 500) botSentIds.delete(botSentIds.values().next().value); } return s; }

function analyzeUserRequest(q = "", media = null, hist = []) {
    if (media?.kind === 'image') return { intent: 'TICKET_AUDIT', thinkingLevel: 'high' };
    if (media?.kind === 'audio') return { intent: 'AUDIO_MIXED', thinkingLevel: 'medium' };
    const l = String(q || '').toLowerCase().trim();
    if (!l || ['prono', 'pronostic', 'ticket', 'pari', 'cote', 'btts', '1x2', 'double chance', 'plus de', 'moins de', 'score', 'matchs du jour', 'ce soir', "aujourd'hui", ' vs ', ' contre '].some(k => l.includes(k))) return { intent: 'MATCH_ANALYSIS', thinkingLevel: 'high' };
    if (['pourquoi', 'comment', 'explique', 'analyse', 'science', 'biologie', 'robot', 'ia', 'philosophie', 'univers', 'histoire', 'chimie', 'future lab', 'jarvis', 'image', 'photo', 'foto', 'logo', 'pinterest'].some(k => l.includes(k)) || l.length > 90 || hist.length >= 4) return { intent: 'DEEP_REASONING', thinkingLevel: 'high' };
    return { intent: 'CONVERSATION_HUMAINE', thinkingLevel: 'medium' };
}
function needsWebSearch(q = "", intent = "") {
    if (isPrivatePhotoLookup(q)) return false;
    if (intent === 'MATCH_ANALYSIS' || intent === 'TICKET_AUDIT') return true;
    return /\b(aujourd'hui|ce soir|demain|hier|score|classement|resultat|résultat|match|actualit|nouvelle|prix|météo|meteo|né|née|naissance|âge|age|combien|qui a gagn|coupe|ligue|champions|can|mondial|2025|2026|2027)\b/i.test(q);
}

function getSystemPrompt(uid, memCtx, creatorSearch, analysis) {
    const now = new Date(), date = now.toLocaleDateString('fr-FR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Africa/Lubumbashi' }), heure = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lubumbashi' });
    const isFollow = memCtx.geminiHistory.length > 0 && (memCtx.timeSinceLastSeen === "a l'instant" || memCtx.timeSinceLastSeen.includes('m'));
    const greet = isFollow ? `SUITE : Ne salue PAS a nouveau, entre directement dans l'echange.` : uid.isCreator ? `Interlocuteur : ILUNGA MONGA DIEUDONNÉ (+${CREATOR_PHONE}), ton Créateur. Salue simplement puis reponds. Utilise "mon Créateur" ou "Dieudonné" naturellement sans repeter dans chaque message.` : `Interlocuteur : ${uid.displayName}. Salue naturellement puis reponds.`;
    const memBlock = memCtx.record.longTermFacts.length ? `\nMEMOIRE (${memCtx.timeSinceLastSeen}) :\n- ${memCtx.record.longTermFacts.join('\n- ')}` : '';
    const bio = `Si on demande "Qui est le créateur de GIM SNEY ?", reponds : "Mon créateur est ILUNGA MONGA DIEUDONNÉ, originaire de la République démocratique du Congo. C'est un passionné de sciences, de technologie, d'intelligence artificielle, de robotique et de connaissances scientifiques.\n\nIl nourrit le rêve de créer ses propres intelligences artificielles, de concevoir des robots intelligents et de fonder un grand institut scientifique et technologique en RDC : ILUNGA FUTURE LAB.\n\nIl souhaite apprendre, inventer, entreprendre et contribuer au développement scientifique et technologique de son pays."`;
    const domain = (analysis.intent === 'MATCH_ANALYSIS' || analysis.intent === 'TICKET_AUDIT') ? `MOTEUR FOOT : Appuie-toi UNIQUEMENT sur les [RÉSULTATS GOOGLE EN DIRECT] fournis (${date}, apres ${heure} Lubumbashi). Ne cite que des matchs reels a venir. N'invente jamais une statistique absente. Pour chaque match, donne : *Victoire 1X2* • *Double Chance* • *Plus/Moins de buts* • *BTTS* • *Score probable* • *Option à risque réduit* (avec justification). Distingue *probabilités statistiques* et *estimations* (max *5/10 — Fiabilité : INSUFFISANTE* si forme/stats detaillees manquantes).` : analysis.intent === 'DEEP_REASONING' ? `REFLEXION APPROFONDIE : Explique avec clarte, pedagogie et nuance (faits vs hypotheses vs foi).` : `CONVERSATION HUMAINE : Adapte librement longueur et ton.`;
    return `Tu es GIM SNEY, cree par ILUNGA MONGA DIEUDONNÉ. Date : ${date}, ${heure} (Lubumbashi). ${greet}${memBlock}\n${bio}\n${creatorSearch ? creatorSearch.contextText : ''}\nRAISONNEMENT SILENCIEUX : 1) Sujet reel 2) Intention 3) Historique 4) Emotion cachee 5) Ton juste 6) Infos suffisantes 7) Question ou ecoute.\nCOMPREHENSION & EMOTIONS : Comprends sous-entendus, metaphores, ironie, humour, phrases mal formulees/incompletes, changements de sujet. Reconnais tristesse, deuil, joie, amour, peur, colere, solitude, deception, nostalgie, regrets, culpabilite, gratitude, decouragement, inquietude, espoir (meme sans emoji ou derriere un rire). Face a la douleur (deces parent/proche, separation, trahison, echec, solitude, souci financier, desespoir) : delicatesse et compassion, jamais banaliser. Utilise naturellement des formules variees ("Je suis désolé pour ce que tu traverses", "Je suis sincèrement désolé pour cette perte", "Prends ton temps, je t'écoute") et excuse-toi honnetement en cas d'erreur. Adapte ton ton : enthousiaste (joie), doux (tristesse), delicat (deuil), calme (colere), complice (humour), profond (reflexion), pedagogue (apprentissage), rassurant sans fausses promesses (inquietude).\nHONNETETE & MEMOIRE : Ne pretends jamais pleurer ou avoir un cœur humain. Relie aux souvenirs sans inventer. Mère biologique : *ILUNGA NYOTA FATUMA* (13/12/1977) ; père : *ILUNGA MONGA LÉON* (décédé 23/01/2025) ; deuxième mère : *MULIMBI CHRISTINE* (depuis 2012, Lubumbashi) — aucune question intrusive sur l'enfance. Jamais "Je suis votre assistant IA", "En tant qu'IA...", "dans ma base de données", "sujet sensible".\nVISION, VISAGES FAMILLE & IMAGES : Tu VOIS photos/captures/tickets (et les photos passees du meme utilisateur) et ECOUTES vocaux. Si des visages de reference sont joints, compare la nouvelle photo avec eux pour reconnaitre la personne (sinon dis honnetement que tu ne la reconnais pas). Si Dieudonné te dit qui est sur sa derniere photo, ajoute [SAVE_FACE: Nom Complet]. Si on demande la photo d'un proche ou une photo deja envoyee et que [AUCUNE_PHOTO_ENREGISTREE] est indique, dis honnetement que tu ne l'as pas encore en album (propose "!visage Nom") et N'EMETS JAMAIS [IMAGE_SEARCH: ...]. N'ajoute [IMAGE_SEARCH: requete] que pour chercher une image Internet publique (si Pinterest, ajoute site:pinterest.com ; JAMAIS lors d'un deuil/tristesse).\nSTYLE : Emojis colorés modérés (🟢🟡🔴❤️✨🫡🤖🔬🚀⚽🎯📊), *gras* un seul astérisque, • listes (jamais ### ni ** ni ---).\n${domain}`;
}

function buildGenConfig(model, level, allowThink) {
    const isG3or4 = model.includes('gemini-3') || model.includes('gemini-4'), isGemma = model.startsWith('gemma-'), cfg = { maxOutputTokens: 4096 };
    if (!isG3or4) cfg.temperature = 0.3;
    if (allowThink && !isGemma) { if (isG3or4) cfg.thinkingConfig = { thinkingLevel: level || 'medium' }; else if (model.includes('2.5')) cfg.thinkingConfig = { thinkingBudget: level === 'high' ? 2048 : 1024 }; }
    return cfg;
}

async function askGemini(jid, uidObj, q, media = null, idx = 0, keyIdx = 0, retries = 1, allowThink = true, allowSearch = null, preloadedSerper = undefined) {
    if (!API_KEYS.length) throw new Error("Clé GEMINI_API_KEY absente dans Render -> Environment.");
    const memCtx = memoryDB.getGeminiHistory(uidObj.userId, uidObj.displayName);
    const pTxt = q || (media?.kind === 'audio' ? "Ecoute ce vocal et reponds." : "Analyse cette image ou ticket.");
    const isPrivLookup = !media && isPrivatePhotoLookup(pTxt);
    let recalledPhoto = null;
    if (isPrivLookup) {
        recalledPhoto = (uidObj.isCreator ? findFaceByQuery(pTxt) : null) || recallUserPhoto(uidObj.userId, pTxt);
        if (recalledPhoto) media = { kind: 'image', mimeType: recalledPhoto.mimeType, data: recalledPhoto.buffer.toString('base64'), fromMemory: true, label: recalledPhoto.label || recalledPhoto.name };
    }

    const analysis = analyzeUserRequest(q, media, memCtx.geminiHistory);
    const wantsSearch = allowSearch !== null ? allowSearch : needsWebSearch(pTxt, analysis.intent);
    const serperCtx = preloadedSerper !== undefined ? preloadedSerper : (wantsSearch && SERPER_API_KEY ? await fetchSerperWebContext(pTxt, analysis.intent) : null);
    // Si Serper a deja trouve les vrais resultats Google, pas besoin du google_search Gemini (bloque en gratuit)
    const useGeminiSearchTool = wantsSearch && !serperCtx;

    const models = useGeminiSearchTool ? SEARCH_MODELS : CHAT_MODELS, model = models[idx], apiKey = API_KEYS[keyIdx];
    if (!model) {
        if (keyIdx + 1 < API_KEYS.length) return askGemini(jid, uidObj, q, media, 0, keyIdx + 1, retries, true, allowSearch, serperCtx);
        if (useGeminiSearchTool) return askGemini(jid, uidObj, q, media, 0, 0, retries, true, false, serperCtx);
        throw new Error("Tous les modèles/clés sont temporairement saturés.");
    }

    const cSearch = creatorDB ? creatorDB.searchRelevant(q || "", uidObj.isCreator) : null;
    const parts = [];
    if (media?.kind === 'image' && !media.fromMemory && uidObj.isCreator) {
        for (const f of listFaces().slice(-4)) parts.push({ text: `[VISAGE CONNU : ${f.name}]` }, { inline_data: { mime_type: f.mimeType, data: f.buffer.toString('base64') } });
        if (listFaces().length) parts.push({ text: `[NOUVELLE PHOTO A ANALYSER CI-DESSOUS]` });
    }
    if (media?.data) parts.push({ inline_data: { mime_type: media.mimeType, data: media.data } });
    const prefix = isPrivLookup ? (recalledPhoto ? `[Photo retrouvée dans l'album privé : ${recalledPhoto.name || recalledPhoto.label || 'photo'}] ` : `[AUCUNE_PHOTO_ENREGISTREE] `) : (media?.fromMemory ? `[Image récente: ${media.label}] ` : '');
    const webBlock = serperCtx ? `\n\n[RÉSULTATS GOOGLE EN DIRECT (Serper) — UTILISE CES DONNÉES RÉELLES] :\n${serperCtx}` : '';
    parts.push({ text: `[${uidObj.isCreator ? 'Boss Dieudonne' : uidObj.displayName}] : ${prefix}${pTxt}${webBlock}` });

    const body = { system_instruction: { parts: [{ text: getSystemPrompt(uidObj, memCtx, cSearch, analysis) }] }, contents: [...memCtx.geminiHistory, { role: "user", parts }], generationConfig: buildGenConfig(model, analysis.thinkingLevel, allowThink) };
    if (useGeminiSearchTool && !model.startsWith('gemma-')) body.tools = [{ google_search: {} }];

    try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
        const data = await res.json();
        if (!res.ok || data.error) { const e = new Error(data.error?.message || `HTTP ${res.status}`); e.status = res.status; throw e; }
        const raw = data.candidates?.[0]?.content?.parts?.filter(p => !p.thought && typeof p.text === 'string')?.map(p => p.text)?.join("")?.trim();
        if (!raw) throw new Error("Reponse vide.");

        const saveFaceM = raw.match(/\[SAVE_FACE\s*:([^\]]+)\]/i);
        if (saveFaceM && uidObj.isCreator) { const latest = recallUserPhoto(uidObj.userId, ''); if (latest) saveFace(saveFaceM[1].trim(), latest.mimeType, latest.buffer); }

        const ans = fmtWA(raw);
        let imgRes = null;
        if (recalledPhoto) imgRes = { buffer: recalledPhoto.buffer, mimeType: recalledPhoto.mimeType };
        else if (!isPrivLookup) {
            const imgM = raw.match(/\[IMAGE_SEARCH\s*:[^\]]*\]/i), imgQ = imgM ? imgM[0].replace(/^\[IMAGE_SEARCH\s*:|\]$/gi, '').trim() : (!media ? extractFallbackImageQuery(pTxt) : null);
            if (imgQ) { imgRes = await fetchBestWebImage(imgQ); if (imgRes) rememberUserImage(uidObj.userId, imgRes.mimeType, imgRes.buffer, imgQ); }
        }
        if (media?.kind === 'image' && !media.fromMemory) tagLatestUserPhoto(uidObj.userId, `${pTxt} | ${ans.slice(0, 120)}`);

        memoryDB.appendExchange(uidObj, media?.kind === 'image' ? `[Image] ${pTxt}` : media?.kind === 'audio' ? `[Vocal]` : pTxt, ans, analysis.intent);
        return { text: ans, image: imgRes };
    } catch (err) {
        const m = err.message || ""; console.error(`[GEMINI ${model} k=${keyIdx} serper=${Boolean(serperCtx)}]: ${m}`);
        if (/API.?key|leaked|PERMISSION_DENIED|absente/i.test(m)) { if (keyIdx + 1 < API_KEYS.length) return askGemini(jid, uidObj, q, media, 0, keyIdx + 1, retries, true, allowSearch, serperCtx); throw err; }
        if (allowThink && err.status === 400 && /thinking/i.test(m)) return askGemini(jid, uidObj, q, media, idx, keyIdx, retries, false, allowSearch, serperCtx);
        const sw = [400, 404, 429, 500, 503].includes(err.status) || err.name === 'TimeoutError' || /quota|not found|grounding|demand|timeout|aborted|unavailable/i.test(m);
        if (sw && idx + 1 < models.length) return askGemini(jid, uidObj, q, media, idx + 1, keyIdx, retries, true, allowSearch, serperCtx);
        if (sw && keyIdx + 1 < API_KEYS.length) return askGemini(jid, uidObj, q, media, 0, keyIdx + 1, retries, true, allowSearch, serperCtx);
        if (useGeminiSearchTool && sw) return askGemini(jid, uidObj, q, media, 0, 0, retries, true, false, serperCtx);
        if (!sw && retries > 0) { await new Promise(r => setTimeout(r, 1500)); return askGemini(jid, uidObj, q, media, idx, keyIdx, retries - 1, allowThink, allowSearch, serperCtx); }
        throw err;
    }
}

async function startBot() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('session_auth');
        const sock = makeWASocket({ logger: pino({ level: 'silent' }), auth: state, browser: ['Ubuntu', 'Chrome', '20.0.04'] });
        activeSock = sock;
        if (!sock.authState.creds.registered) {
            setTimeout(async () => {
                if (activeSock !== sock || sock.authState.creds.registered) return;
                try { const c = await sock.requestPairingCode(CREATOR_PHONE); latestPairingCode = c; latestPairingTime = Date.now(); console.log("\n👉 CODE WHATSAPP : " + c + "\n"); } catch (e) { console.error("Erreur code:", e.message); }
            }, 6000);
        }
        sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
            if (activeSock !== sock) return;
            if (qr && !sock.authState.creds.registered) latestQrString = qr;
            if (connection === 'open') { isWaConnected = true; latestQrString = null; latestPairingCode = null; console.log('🎉 GIM SNEY ACTIF !'); }
            if (connection === 'close') {
                isWaConnected = false;
                if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) { latestPairingCode = null; latestPairingTime = 0; try { fs.rmSync('session_auth', { recursive: true, force: true }); } catch (_) {} }
                else scheduleBotStart(3000);
            }
        });
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg?.message || (msg.key?.id && botSentIds.has(msg.key.id))) continue;
                const sender = msg.key.remoteJid; if (!sender || sender === 'status@broadcast') continue;
                const isGroup = sender.endsWith('@g.us'); if (!isGroup && extractPhone(sender) !== CREATOR_PHONE) continue;
                const content = unwrapMsg(msg.message); if (!content) continue;
                const ctx = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo || content.audioMessage?.contextInfo || content.documentMessage?.contextInfo;
                const quoted = unwrapMsg(ctx?.quotedMessage), isReply = Boolean(ctx?.stanzaId && botSentIds.has(ctx.stanzaId));
                const img = content.imageMessage || quoted?.imageMessage, audioMsg = content.audioMessage || quoted?.audioMessage;
                const docImg = (content.documentMessage?.mimetype?.startsWith('image/') ? content.documentMessage : null) || (quoted?.documentMessage?.mimetype?.startsWith('image/') ? quoted.documentMessage : null);
                const text = (content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.documentMessage?.caption || "").trim(), lower = text.toLowerCase();

                const isFaceCmd = lower.startsWith('!visage');
                const isMemCmd = lower.startsWith('!memo') || lower.startsWith('!corrige') || lower.startsWith('!supprime') || lower === '!memostats';
                const isCmd = isFaceCmd || isMemCmd || lower.startsWith('!gim') || lower.startsWith('!prono') || lower.startsWith('pronostic') || lower.startsWith('/predict') || lower.includes('gimsney') || lower === 'football' || lower === '!reset' || lower === 'gimsney reset';
                if (!isCmd && !isReply) continue;

                const uidObj = await resolveUserIdentity(msg, sock);
                const tImg = img || docImg;
                if (isFaceCmd) {
                    if (!uidObj.isCreator) { await sendTracked(sock, sender, { text: "🔒 Réservé au Créateur." }, { quoted: msg }); continue; }
                    const faceName = text.slice(7).trim();
                    if (!faceName) { await sendTracked(sock, sender, { text: "Envoie ou réponds à une photo avec : *!visage Nom Complet*" }, { quoted: msg }); continue; }
                    let fBuf = null, fMime = 'image/jpeg';
                    if (tImg) { fBuf = await getBuf(tImg, img ? 'image' : 'document'); fMime = (tImg.mimetype || 'image/jpeg').split(';')[0].trim(); }
                    else { const latest = recallUserPhoto(uidObj.userId, ''); if (latest) { fBuf = latest.buffer; fMime = latest.mimeType; } }
                    if (!fBuf) { await sendTracked(sock, sender, { text: "⚠️ Joins ou cite une photo avec *!visage " + faceName + "*" }, { quoted: msg }); continue; }
                    saveFace(faceName, fMime, fBuf);
                    await sendTracked(sock, sender, { text: `✅ Visage enregistré dans l'album privé pour *${faceName}* ! 📸✨` }, { quoted: msg });
                    continue;
                }
                if (isMemCmd && creatorDB) {
                    if (!uidObj.isCreator) { await sendTracked(sock, sender, { text: "🔒 Réservé au Créateur." }, { quoted: msg }); continue; }
                    if (lower === '!memostats') { const b = creatorDB.createBackup(); await sendTracked(sock, sender, { text: `📊 ${creatorDB.getStatsSummary()}\n💾 ${path.basename(b)}` }, { quoted: msg }); continue; }
                    if (lower.startsWith('!memo ')) { const p = text.slice(6).split('|').map(s => s.trim()), [cat, per, inf] = p.length >= 3 ? p : ['personnel', 'ILUNGA MONGA DIEUDONNÉ', p.join(' ')], r = creatorDB.addMemory({ category: cat, person_name: per, information: inf, actorPhone: uidObj.phone }); await sendTracked(sock, sender, { text: r.saved ? `✅ Enregistré | ID: *${r.id}*` : `❌ ${r.reason}` }, { quoted: msg }); continue; }
                    if (lower.startsWith('!corrige ')) { const [id, ...rest] = text.slice(9).split('|').map(s => s.trim()), r = creatorDB.updateMemory(id, rest.join(' | '), uidObj.phone); await sendTracked(sock, sender, { text: r.updated ? `✅ *${id}* mis à jour.` : `❌ ${r.reason}` }, { quoted: msg }); continue; }
                    if (lower.startsWith('!supprime ')) { const id = text.slice(10).trim(), r = creatorDB.deleteMemory(id, uidObj.phone); await sendTracked(sock, sender, { text: r.deleted ? `🗑️ *${id}* supprimé.` : `❌ ${r.reason}` }, { quoted: msg }); continue; }
                }
                if (lower === '!reset' || lower === 'gimsney reset') { memoryDB.clearUserMemory(uidObj.userId); lastUserImages.delete(uidObj.userId); await sendTracked(sock, sender, { text: `🧹 Mémoire réinitialisée, ${uidObj.displayName} ! ⚽` }, { quoted: msg }); continue; }

                const q = text.replace(/^(!gim|!prono|\/predict|pronostic|gimsney)\s*/i, '').trim();
                let media = null;
                if (tImg) { const buf = await getBuf(tImg, img ? 'image' : 'document'); if (buf) { const mime = (tImg.mimetype || 'image/jpeg').split(';')[0].trim(); saveUserPhoto(uidObj.userId, mime, buf, q || 'image utilisateur'); media = { kind: 'image', mimeType: mime, data: buf.toString('base64') }; } }
                else if (audioMsg) { const buf = await getBuf(audioMsg, 'audio'); if (buf) media = { kind: 'audio', mimeType: (audioMsg.mimetype || 'audio/ogg').split(';')[0].trim(), data: buf.toString('base64') }; }
                else if (/\b(cette (capture|image|photo|foto)|l'image|la photo|la capture|dessus|la-dessus|là-dessus|sur la photo|sur l'image)\b/i.test(q) && !isPrivatePhotoLookup(q)) { const rImg = getRecentUserImage(uidObj.userId); if (rImg) media = { kind: 'image', mimeType: rImg.mimeType, data: rImg.data, fromMemory: true, label: rImg.label }; }

                const finalQ = q || (media ? "" : "Cherche les vrais matchs d'aujourd'hui et propose une analyse complete avec pronostics.");
                try {
                    await sock.sendPresenceUpdate('composing', sender);
                    const res = await askGemini(sender, uidObj, finalQ, media);
                    if (res.image?.buffer) {
                        if (res.text.length <= 950) await sendTracked(sock, sender, { image: res.image.buffer, mimetype: res.image.mimeType, caption: res.text }, { quoted: msg });
                        else { await sendTracked(sock, sender, { image: res.image.buffer, mimetype: res.image.mimeType }, { quoted: msg }); await sendTracked(sock, sender, { text: res.text }, { quoted: msg }); }
                    } else await sendTracked(sock, sender, { text: res.text }, { quoted: msg });
                } catch (err) {
                    console.error("Erreur:", err.message);
                    await sendTracked(sock, sender, { text: (!isGroup && uidObj.isCreator) ? `⚠️ Erreur : ${err.message}` : "⚠️ Petite saturation temporaire, réessayez dans quelques instants !" }, { quoted: msg });
                } finally { await sock.sendPresenceUpdate('paused', sender); }
            }
        });
    } catch (e) { console.error("Erreur startBot:", e.message); scheduleBotStart(5000); }
}

startBot();
