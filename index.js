const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const pino = require('pino'), http = require('http'), fs = require('fs'), path = require('path');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}
let QRCodeLib = null;
try { QRCodeLib = require('qrcode'); } catch (_) {}

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const SERPER_API_KEY = (process.env.SERPER_API_KEY || "").trim();
const CHAT_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite"];
const SEARCH_MODELS = ["gemini-2.5-flash-lite", "gemini-3.8-flash", "gemini-3.5-flash-lite"];
const CREATOR_PHONE = "243977332867";
const SELF_URL = "https://gim-sney.onrender.com";
const MEMORY_DB_DIR = process.env.MEMORY_DIR || path.join(__dirname, 'gim_memory_db');

const botSentIds = new Set(), lastUserImages = new Map();
let latestQrString = null, latestPairingCode = null, latestPairingTime = 0, isWaConnected = false;
let activeSock = null, reconnectTimer = null, isRenewing = false;

process.on('uncaughtException', (e) => console.error('[ERREUR]:', e.message));
process.on('unhandledRejection', (e) => console.error('[PROMESSE]:', e.message));

function scheduleBotStart(delay = 3000) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; startBot(); }, delay);
}

function renewPairingSession() {
    if (isRenewing) return;
    isRenewing = true;
    latestPairingCode = null; latestPairingTime = 0; latestQrString = null; isWaConnected = false;
    try { if (activeSock) activeSock.end(undefined); } catch (_) {}
    activeSock = null;
    try { fs.rmSync('session_auth', { recursive: true, force: true }); } catch (_) {}
    scheduleBotStart(1200);
    setTimeout(() => { isRenewing = false; }, 4000);
}

const PORT = process.env.PORT || 10000;
http.createServer(async (req, res) => {
    if (req.url === '/diag') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        if (!GEMINI_API_KEY) return res.end('❌ ERREUR : Variable GEMINI_API_KEY absente ou vide dans Render -> Environment !');
        const info = [`Clé présente (${GEMINI_API_KEY.length} car., début: ${GEMINI_API_KEY.slice(0, 4)}...)`, `WhatsApp connecté: ${isWaConnected}`];
        for (const m of ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"]) {
            try {
                const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI_API_KEY}`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Dis OK' }] }], generationConfig: { maxOutputTokens: 20 } }),
                    signal: AbortSignal.timeout(10000)
                });
                const d = await r.json();
                info.push(r.ok ? `✅ ${m}: HTTP 200 OK` : `❌ ${m}: HTTP ${r.status} -> ${d.error?.message || 'Erreur'}`);
            } catch (e) { info.push(`❌ ${m}: ${e.message}`); }
        }
        return res.end(info.join('\n'));
    }
    if (req.url && req.url.startsWith('/pair')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (isWaConnected) return res.end('<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>✅ GIM SNEY est connecté à WhatsApp !</h2></body></html>');
        if (req.url.includes('renew=1')) {
            renewPairingSession();
            return res.end('<html><head><meta http-equiv="refresh" content="3;url=/pair"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>⏳ Création d\'un nouveau code...</h2><p>Patiente 6 à 8 secondes...</p></body></html>');
        }
        const age = latestPairingTime ? Math.floor((Date.now() - latestPairingTime) / 1000) : 9999;
        const body = (latestPairingCode && age <= 75)
            ? `<div style="font-size:34px;font-weight:bold;letter-spacing:4px;color:#00a884;margin:15px">${latestPairingCode}</div><p>Il y a <b>${age}s</b> (valide ~60s)</p><button onclick="navigator.clipboard.writeText('${latestPairingCode}')" style="padding:12px 24px;font-size:16px;background:#00a884;color:#fff;border:0;border-radius:8px;margin:8px">📋 Copier</button><br><a href="/pair?renew=1" style="display:inline-block;margin-top:16px;color:#8696a0">🔄 Nouveau code</a>`
            : `<p style="color:#ff8a80">${latestPairingCode ? `⚠️ Code expiré (${age}s)` : '⏳ Aucun code actif'}</p><a href="/pair?renew=1" style="display:inline-block;padding:14px 26px;font-size:16px;font-weight:bold;background:#00a884;color:#fff;text-decoration:none;border-radius:8px;margin-top:12px">🔄 Générer un nouveau code</a>`;
        return res.end(`<html><head><meta http-equiv="refresh" content="5"></head><body style="font-family:sans-serif;text-align:center;padding:30px;background:#0b141a;color:#e9edef"><h2>📱 Connexion WhatsApp GIM SNEY</h2>${body}</body></html>`);
    }
    if (req.url === '/qr') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (isWaConnected) return res.end('<html><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>✅ Connecté !</h2></body></html>');
        if (latestQrString && QRCodeLib) { try { return res.end(`<html><head><meta http-equiv="refresh" content="10"></head><body style="text-align:center;padding:30px"><h2>Scanne avec WhatsApp</h2>${await QRCodeLib.toString(latestQrString, { type: 'svg', width: 320 })}</body></html>`); } catch (_) {} }
        return res.end('<html><head><meta http-equiv="refresh" content="5"></head><body style="font-family:sans-serif;text-align:center;padding:40px"><p>Ajoute "qrcode": "^1.5.4" dans package.json pour le QR, ou va sur <a href="/pair">/pair</a>.</p></body></html>');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('GIM SNEY IA PRO active 24h/24 ! Creee par ILUNGA MONGA DIEUDONNE.');
}).listen(PORT, () => console.log(`[HTTP] Port ${PORT} | GEMINI_KEY=${GEMINI_API_KEY ? 'OK' : 'MANQUANTE'}`));
setInterval(() => { fetch(SELF_URL).catch(() => {}); }, 10 * 60 * 1000);

function rememberUserImage(uid, mime, buf, label = '') { if (uid && buf) { lastUserImages.set(uid, { kind: 'image', mimeType: mime, data: buf.toString('base64'), label, ts: Date.now() }); if (lastUserImages.size > 100) lastUserImages.delete(lastUserImages.keys().next().value); } }
function getRecentUserImage(uid) { const it = lastUserImages.get(uid); if (!it || Date.now() - it.ts > 1800000) { lastUserImages.delete(uid); return null; } return it; }

class CreatorMemoryEngine {
    constructor(dataDir = MEMORY_DB_DIR, phone = CREATOR_PHONE) {
        this.dataDir = dataDir; this.backupDir = path.join(dataDir, 'backups'); this.authorizedPhone = String(phone).replace(/\D/g, '');
        this.sqlitePath = path.join(dataDir, 'creator_memory.sqlite'); this.jsonPath = path.join(dataDir, 'creator_memory.json');
        this.backend = 'json'; this.db = null; this.state = { persons: [], projects: [], memories: [], memory_audit_log: [] };
        fs.mkdirSync(this.backupDir, { recursive: true });
        this.initStorage(); this.seedOfficialDossier();
    }
    initStorage() {
        if (DatabaseSync) {
            try {
                this.db = new DatabaseSync(this.sqlitePath);
                this.db.exec(`CREATE TABLE IF NOT EXISTS persons (id TEXT PRIMARY KEY, full_name TEXT, role TEXT, info TEXT, conf TEXT, sensitive INTEGER DEFAULT 0, updated_at TEXT);
                CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT, vision TEXT, updated_at TEXT);
                CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, category TEXT, person_name TEXT, information TEXT, communicated_at TEXT, conf TEXT, sensitive INTEGER DEFAULT 0, updated_at TEXT);
                CREATE TABLE IF NOT EXISTS memory_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT, action TEXT, old_val TEXT, new_val TEXT, actor TEXT, created_at TEXT);`);
                this.backend = 'sqlite'; return;
            } catch (_) { this.db = null; }
        }
        if (fs.existsSync(this.jsonPath)) { try { this.state = JSON.parse(fs.readFileSync(this.jsonPath, 'utf8')) || this.state; } catch (_) {} }
        this.persistJson();
    }
    persistJson() { if (this.backend !== 'json') return; const t = `${this.jsonPath}.tmp`; fs.writeFileSync(t, JSON.stringify(this.state, null, 2)); fs.renameSync(t, this.jsonPath); }
    upsert(table, r, cols) {
        r.updated_at = new Date().toISOString();
        if (this.backend === 'sqlite') this.db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${cols.slice(1).map(c => `${c}=excluded.${c}`).join(',')}`).run(...cols.map(c => r[c] ?? null));
        else { const a = this.state[table], i = a.findIndex(x => x.id === r.id); if (i >= 0) a[i] = r; else a.push(r); this.persistJson(); }
    }
    getMemoryById(id) { return this.backend === 'sqlite' ? (this.db.prepare(`SELECT * FROM memories WHERE id=?`).get(id) || null) : (this.state.memories.find(m => m.id === id) || null); }
    seedOfficialDossier() {
        const pCols = ['id', 'full_name', 'role', 'info', 'conf', 'sensitive', 'updated_at'];
        [
            { id: 'dieudonne', full_name: 'ILUNGA MONGA DIEUDONNÉ', role: 'Créateur et fondateur', info: 'RDC, Fungurume (Lualaba). 6e secondaire scientifique. Calme, silencieux, réservé, réfléchi, aime les endroits tranquilles, parle lentement. Philosophie, silence, beauté, Dieu Créateur, Bible, science/spiritualité. Spécialité univ. non choisie. WhatsApp: +243977332867.', conf: 'confirmee', sensitive: 0 },
            { id: 'fatuma', full_name: 'ILUNGA NYOTA FATUMA', role: 'Mère biologique', info: 'Née le 13 décembre 1977 (13/12/1977). Discrétion sur l’enfance.', conf: 'confirmee', sensitive: 0 },
            { id: 'leon', full_name: 'ILUNGA MONGA LÉON', role: 'Père (décédé)', info: 'Né le 8 mai 1966, décédé le 23 janvier 2025. Kikamba (Kongolo, Tanganyika). Agronome et médecin. A vécu au Haut-Katanga.', conf: 'declaree', sensitive: 0 },
            { id: 'eaudilake', full_name: 'ILUNGA EAUDILAKE', role: 'Grand-père paternel', info: '98 ans déclarés. Kikamba, Kaseya (Kongolo, Tanganyika). 7 enfants: ILUNGA MONGA LÉON, ILUNGA PAUL, ILUNGA KAZADI, ILUNGA POULIE, ILUNGA MAWA, ILUNGA JULLE, ILUNGA BERNARD.', conf: 'declaree', sensitive: 0 },
            { id: 'christine', full_name: 'MULIMBI CHRISTINE', role: 'Deuxième mère', info: '2e épouse d’ILUNGA MONGA LÉON. Rôle maternel précieux depuis 2012. Vit à Lubumbashi avec ses enfants après le décès du père.', conf: 'confirmee', sensitive: 0 },
            { id: 'melanie', full_name: 'ILUNGA MÉLANIE JACQUELINE', role: 'Sœur', info: 'Sœur de Dieudonné.', conf: 'declaree', sensitive: 0 },
            { id: 'odilon', full_name: 'ILUNGA MBUYA ODILON', role: 'Frère', info: 'Frère de Dieudonné.', conf: 'declaree', sensitive: 0 },
            { id: 'mariam', full_name: 'MARIAM', role: 'Famille (lien à préciser)', info: 'Vit avec sa mère à Kongolo.', conf: 'declaree', sensitive: 0 }
        ].forEach(p => this.upsert('persons', p, pCols));
        const prCols = ['id', 'name', 'vision', 'updated_at'];
        [
            { id: 'future_lab', name: 'ILUNGA FUTURE LAB', vision: 'Fondé par Dieudonné. Devise: THE FUTURE BEGINS WITH SCIENCE. Montagne forêt congolaise (RDC), inspiré de Kaal (Krrish 3). Départements: IA, chimie, informatique, biologie, médecine/biotech, astronomie/espace, énergie/tech avancées.' },
            { id: 'gim_sney', name: 'GIM SNEY', vision: 'Assistant IA (sport, connaissances, recherche, PDF/photos, recherche images, WhatsApp, mémoire persistante).' },
            { id: 'jarvis', name: 'J.A.R.V.I.S. AI Business Hub RDC', vision: 'Assistant personnel intelligent et plateforme technologique en RDC.' }
        ].forEach(pr => this.upsert('projects', pr, prCols));
        const mCols = ['id', 'category', 'person_name', 'information', 'communicated_at', 'conf', 'sensitive', 'updated_at'];
        [
            { id: 'mem_etudes', category: 'etudes', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Intérêts: biologie, robotique, IA, informatique, astronomie, géographie, histoire, écologie, chimie, tech avancées.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 0 },
            { id: 'mem_reves', category: 'ambitions', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Rêves: créer robot intelligent, IA avancée, logiciels, découvertes scientifiques, comprendre le vivant et l’univers, inventer technologies.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 0 },
            { id: 'mem_sensible', category: 'sensible', person_name: 'ILUNGA MONGA DIEUDONNÉ', information: 'Aucune question intrusive sur son enfance.', communicated_at: '2026-11-25', conf: 'confirmee', sensitive: 1 }
        ].forEach(m => { if (!this.getMemoryById(m.id)) this.upsert('memories', m, mCols); });
    }
    logAudit(id, act, oldV, newV, phone) {
        const now = new Date().toISOString();
        if (this.backend === 'sqlite') this.db.prepare(`INSERT INTO memory_audit_log (memory_id,action,old_val,new_val,actor,created_at) VALUES (?,?,?,?,?,?)`).run(id, act, oldV || null, newV || null, phone, now);
        else { this.state.memory_audit_log.push({ id: Date.now(), memory_id: id, action: act, old_val: oldV, new_val: newV, actor: phone, created_at: now }); this.persistJson(); }
    }
    addMemory({ category = 'general', person_name = 'ILUNGA MONGA DIEUDONNÉ', information, actorPhone }) {
        if (String(actorPhone).replace(/\D/g, '') !== this.authorizedPhone) return { saved: false, reason: 'Accès refusé.' };
        const id = `mem_${Date.now()}`, mCols = ['id', 'category', 'person_name', 'information', 'communicated_at', 'conf', 'sensitive', 'updated_at'];
        this.upsert('memories', { id, category, person_name, information: information.trim(), communicated_at: new Date().toISOString().slice(0, 10), conf: 'confirmee', sensitive: 0 }, mCols);
        this.logAudit(id, 'CREATE', null, information.trim(), this.authorizedPhone);
        return { saved: Boolean(this.getMemoryById(id)), id, backend: this.backend };
    }
    updateMemory(id, newInfo, actorPhone) {
        if (String(actorPhone).replace(/\D/g, '') !== this.authorizedPhone) return { updated: false, reason: 'Accès refusé.' };
        const old = this.getMemoryById(id); if (!old) return { updated: false, reason: 'ID introuvable.' };
        const now = new Date().toISOString();
        if (this.backend === 'sqlite') this.db.prepare(`UPDATE memories SET information=?, updated_at=? WHERE id=?`).run(newInfo.trim(), now, id);
        else { old.information = newInfo.trim(); old.updated_at = now; this.persistJson(); }
        this.logAudit(id, 'UPDATE', old.information, newInfo.trim(), this.authorizedPhone);
        return { updated: true };
    }
    deleteMemory(id, actorPhone) {
        if (String(actorPhone).replace(/\D/g, '') !== this.authorizedPhone) return { deleted: false, reason: 'Accès refusé.' };
        const old = this.getMemoryById(id); if (!old) return { deleted: false, reason: 'ID introuvable.' };
        if (this.backend === 'sqlite') this.db.prepare(`DELETE FROM memories WHERE id=?`).run(id);
        else { this.state.memories = this.state.memories.filter(m => m.id !== id); this.persistJson(); }
        this.logAudit(id, 'DELETE', old.information, null, this.authorizedPhone);
        return { deleted: true };
    }
    createBackup() { const d = path.join(this.backupDir, `bkp_${Date.now()}.${this.backend === 'sqlite' ? 'sqlite' : 'json'}`); fs.copyFileSync(this.backend === 'sqlite' ? this.sqlitePath : this.jsonPath, d); return d; }
    searchRelevant(q = "", isCreator = false) {
        if (!isCreator) return { authorized: false, contextText: 'ACCES RESTREINT : Ne divulgue pas la vie privée du Créateur.' };
        const persons = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM persons`).all() : this.state.persons;
        const projects = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM projects`).all() : this.state.projects;
        const mems = this.backend === 'sqlite' ? this.db.prepare(`SELECT * FROM memories WHERE sensitive=0`).all() : this.state.memories.filter(m => !m.sensitive);
        return { authorized: true, contextText: [`[CREATEUR +${this.authorizedPhone}]`, ...persons.map(p => `- ${p.full_name} (${p.role}): ${p.info}`), ...projects.map(pr => `- ${pr.name}: ${pr.vision}`), ...mems.slice(-10).map(m => `- [${m.id}|${m.category}] ${m.information}`)].join('\n') };
    }
    getStatsSummary() { return `${this.backend.toUpperCase()} | Personnes: ${(this.backend === 'sqlite' ? this.db.prepare(`SELECT COUNT(*) c FROM persons`).get().c : this.state.persons.length)}`; }
}

function formatTimeAgo(iso) {
    if (!iso) return "premier echange";
    const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (m < 2) return "a l'instant";
    if (m < 60) return `il y a ${m} minutes`;
    const h = Math.floor(m / 60);
    return h < 24 ? `il y a ${h}h` : `il y a ${Math.floor(h / 24)}j`;
}

class PersistentMemoryDB {
    constructor(dir = MEMORY_DB_DIR) { this.dir = dir; this.cache = new Map(); fs.mkdirSync(this.dir, { recursive: true }); }
    fp(uid) { return path.join(this.dir, `user_${String(uid || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`); }
    loadUser(uid, name = "Membre") {
        if (this.cache.has(uid)) return this.cache.get(uid);
        let rec = null; if (fs.existsSync(this.fp(uid))) { try { rec = JSON.parse(fs.readFileSync(this.fp(uid), 'utf8')); } catch (_) {} }
        if (!rec || typeof rec !== 'object') rec = { userId: uid, name, lastSeenAt: null, longTermFacts: [], recentMessages: [] };
        this.cache.set(uid, rec); return rec;
    }
    getGeminiHistory(uid, name) {
        const r = this.loadUser(uid, name), valid = [];
        for (let i = 0; i + 1 < (r.recentMessages || []).length; i++) {
            const u = r.recentMessages[i], m = r.recentMessages[i + 1];
            if (u?.role === 'user' && m?.role === 'model' && u.text && m.text) { valid.push({ role: 'user', parts: [{ text: u.text }] }, { role: 'model', parts: [{ text: m.text }] }); i++; }
        }
        return { record: r, geminiHistory: valid.slice(-12), timeSinceLastSeen: formatTimeAgo(r.lastSeenAt) };
    }
    appendExchange(uidObj, uTxt, bTxt, intent = 'GENERAL') {
        const r = this.loadUser(uidObj.userId, uidObj.displayName), now = new Date().toISOString();
        r.name = uidObj.displayName || r.name; r.lastSeenAt = now;
        r.recentMessages.push({ role: 'user', text: uTxt, intent, timestamp: now }, { role: 'model', text: bTxt, intent, timestamp: now });
        while (r.recentMessages.length > 12) { const ou = r.recentMessages.shift(), om = r.recentMessages[0]?.role === 'model' ? r.recentMessages.shift() : null; if (ou?.text) r.longTermFacts.push(`[${now.slice(0, 10)}] "${ou.text.slice(0, 140)}" -> "${(om?.text || '').slice(0, 140)}"`); }
        if (r.longTermFacts.length > 15) r.longTermFacts = r.longTermFacts.slice(-15);
        const t = `${this.fp(r.userId)}.tmp`; fs.writeFileSync(t, JSON.stringify(r, null, 2)); fs.renameSync(t, this.fp(r.userId)); this.cache.set(r.userId, r);
    }
    clearUserMemory(uid) { this.cache.delete(uid); if (fs.existsSync(this.fp(uid))) fs.unlinkSync(this.fp(uid)); }
}

const memoryDB = new PersistentMemoryDB();
let creatorDB = null;
try { creatorDB = new CreatorMemoryEngine(); } catch (e) { console.error('[CREATOR_DB]:', e.message); }

function isValidImageBuffer(b) {
    if (!b || b.length < 1500 || b.length > 15 * 1024 * 1024) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return null;
}

async function downloadValidImage(url) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try { const r = await fetch(url, { headers: { 'User-Agent': 'GIMSneyBot/2.0' }, redirect: 'follow', signal: AbortSignal.timeout(8000) }); if (!r.ok) return null; const buf = Buffer.from(await r.arrayBuffer()), mime = isValidImageBuffer(buf); return mime ? { buffer: buf, mimeType: mime } : null; } catch (_) { return null; }
}

async function fetchBestWebImage(query) {
    if (!query?.trim()) return null;
    const seen = new Set(), tryList = async (urls) => { for (const u of urls) { if (!u || seen.has(u)) continue; seen.add(u); const img = await downloadValidImage(u); if (img) return img; } return null; };
    if (SERPER_API_KEY) { try { const r = await fetch('https://google.serper.dev/images', { method: 'POST', headers: { 'X-API-KEY': SERPER_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: query, num: 6 }), signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), f = await tryList((d.images || []).flatMap(i => [i.imageUrl, i.thumbnailUrl])); if (f) return f; } } catch (_) {} }
    for (const lang of ['fr', 'en']) { try { const r = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=5&prop=pageimages&piprop=thumbnail|original&pithumbsize=1000&format=json&origin=*`, { headers: { 'User-Agent': 'GIMSneyBot/2.0' }, signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), pages = Object.values(d.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0)), f = await tryList(pages.flatMap(p => [p.thumbnail?.source, p.original?.source])); if (f) return f; } } catch (_) {} }
    try { const r = await fetch(`https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime&iiurlwidth=1000&format=json&origin=*`, { headers: { 'User-Agent': 'GIMSneyBot/2.0' }, signal: AbortSignal.timeout(7000) }); if (r.ok) { const d = await r.json(), pages = Object.values(d.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0)), f = await tryList(pages.map(p => p.imageinfo?.[0]?.thumburl || (/image\/(jpeg|png|webp|gif)/i.test(p.imageinfo?.[0]?.mime || '') ? p.imageinfo[0].url : null))); if (f) return f; } } catch (_) {}
    return null;
}

function extractFallbackImageQuery(q = "") {
    if (!/\b(image|photo|foto|picture|pic|illustration|logo|montre[- ]?moi|envoie[- ]?moi.*(image|photo|foto|logo)|affiche)\b/i.test(q)) return null;
    const c = q.replace(/^(peux[- ]tu |tu peux |stp )?(me |m')?(envoyer|envoie|montrer|montre|trouver|trouve|chercher|cherche|donner|donne|afficher|affiche)[- ]?(moi )?(une |un |des |la |le |l'|les )?(belle |jolie |vraie )?(image|photo|foto|picture|pic|illustration)(s)?( de | d'| du | des | sur )?/i, '').replace(/[?!.]+$/g, '').trim();
    return c.length >= 2 ? c : null;
}

function extractPhoneFromJid(jid = "") { return (!jid || jid.endsWith('@g.us') || jid.endsWith('@lid')) ? "" : (jid.split('@')[0] || "").split(':')[0].replace(/\D/g, ''); }
async function resolveUserIdentity(msg, sock) {
    const rem = msg?.key?.remoteJid || "", p = msg?.key?.participant || "", alt = msg?.key?.participantAlt || "", fm = Boolean(msg?.key?.fromMe);
    let phone = extractPhoneFromJid(alt) || extractPhoneFromJid(p);
    if (!phone && p.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) { try { phone = extractPhoneFromJid(await sock.signalRepository.lidMapping.getPNForLID(p)); } catch (_) {} }
    if (!phone && !rem.endsWith('@g.us')) phone = extractPhoneFromJid(rem);
    if (!phone && fm) phone = CREATOR_PHONE;
    const isCreator = fm || phone === CREATOR_PHONE || p.includes(CREATOR_PHONE) || alt.includes(CREATOR_PHONE);
    if (isCreator && !phone) phone = CREATOR_PHONE;
    const lid = p.endsWith('@lid') ? p.split('@')[0].split(':')[0].replace(/\W/g, '') : '';
    return { userId: phone || (lid ? `lid_${lid}` : 'unknown'), phone: phone || null, isCreator, displayName: msg?.pushName || (isCreator ? "Boss Dieudonne" : "Frerot") };
}

function unwrapMessage(m) {
    if (!m) return null;
    return m.ephemeralMessage?.message ? unwrapMessage(m.ephemeralMessage.message) : m.viewOnceMessage?.message ? unwrapMessage(m.viewOnceMessage.message) : m.viewOnceMessageV2?.message ? unwrapMessage(m.viewOnceMessageV2.message) : m.documentWithCaptionMessage?.message ? unwrapMessage(m.documentWithCaptionMessage.message) : m;
}
function formatForWhatsApp(t = "") { return t.replace(/\[IMAGE_SEARCH\s*:[^\]]*\]/gi, '').replace(/^.*?(Je vais (maintenant )?(chercher|vérifier|verifier|analyser|scanner)[^\n]*\n+)/gim, '').replace(/^\s*\*\s+/gm, '• ').replace(/^#{1,6}\s*(.+)$/gm, (_, x) => `*${x.replace(/\*/g, '').trim()}*`).replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^\s*---+\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim(); }
async function getMediaBuffer(m, type = 'image') { try { const s = await downloadContentFromMessage(m, type); let b = Buffer.from([]); for await (const c of s) b = Buffer.concat([b, c]); return b; } catch (_) { return null; } }
async function sendTracked(sock, jid, content, opts = {}) { const s = await sock.sendMessage(jid, content, opts); if (s?.key?.id) { botSentIds.add(s.key.id); if (botSentIds.size > 500) botSentIds.delete(botSentIds.values().next().value); } return s; }

function analyzeUserRequest(q = "", media = null, hist = []) {
    if (media?.kind === 'image') return { intent: 'TICKET_AUDIT', thinkingLevel: 'high' };
    if (media?.kind === 'audio') return { intent: 'AUDIO_MIXED', thinkingLevel: 'medium' };
    const l = String(q || '').toLowerCase().trim();
    if (!l || ['prono', 'pronostic', 'ticket', 'pari', 'cote', 'btts', '1x2', 'double chance', 'plus de', 'moins de', 'score', 'matchs du jour', 'ce soir', "aujourd'hui", ' vs ', ' contre '].some(k => l.includes(k))) return { intent: 'MATCH_ANALYSIS', thinkingLevel: 'high' };
    if (['pourquoi', 'comment', 'explique', 'analyse', 'science', 'biologie', 'robot', 'ia', 'philosophie', 'univers', 'histoire', 'chimie', 'future lab', 'jarvis', 'image', 'photo', 'foto', 'logo'].some(k => l.includes(k)) || l.length > 90 || hist.length >= 4) return { intent: 'DEEP_REASONING', thinkingLevel: 'high' };
    return { intent: 'CONVERSATION_HUMAINE', thinkingLevel: 'medium' };
}

function needsWebSearch(q = "", intent = "") {
    if (intent === 'MATCH_ANALYSIS' || intent === 'TICKET_AUDIT') return true;
    return /\b(aujourd'hui|ce soir|demain|hier|score|classement|resultat|résultat|match|actualit|nouvelle|prix|météo|meteo|né|née|naissance|âge|age|combien|qui a gagn|coupe|ligue|champions|can|mondial|2025|2026|2027)\b/i.test(q);
}

function getSystemPrompt(uid, memCtx, creatorSearch, analysis) {
    const now = new Date(), date = now.toLocaleDateString('fr-FR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Africa/Lubumbashi' }), heure = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lubumbashi' });
    const isFollow = memCtx.geminiHistory.length > 0 && (memCtx.timeSinceLastSeen === "a l'instant" || memCtx.timeSinceLastSeen.includes('min'));
    const greet = isFollow ? `SUITE DE CONVERSATION : Ne salue PAS a nouveau, entre naturellement dans l'echange.` : uid.isCreator ? `Interlocuteur : ILUNGA MONGA DIEUDONNÉ (+${CREATOR_PHONE}), ton Créateur. Salue simplement puis reponds. Utilise "mon Créateur" ou "Dieudonné" naturellement, sans le repeter dans chaque message.` : `Interlocuteur : ${uid.displayName}. Salue naturellement puis reponds.`;
    const memBlock = memCtx.record.longTermFacts.length ? `\nMEMOIRE (${memCtx.timeSinceLastSeen}) :\n- ${memCtx.record.longTermFacts.join('\n- ')}` : '';
    const bio = `Si on demande "Qui est le créateur de GIM SNEY ?", reponds : "Mon créateur est ILUNGA MONGA DIEUDONNÉ, originaire de la République démocratique du Congo. C'est un passionné de sciences, de technologie, d'intelligence artificielle, de robotique et de connaissances scientifiques.\n\nIl nourrit le rêve de créer ses propres intelligences artificielles, de concevoir des robots intelligents et de fonder un grand institut scientifique et technologique en RDC : ILUNGA FUTURE LAB.\n\nIl souhaite apprendre, inventer, entreprendre et contribuer au développement scientifique et technologique de son pays."`;
    const domain = (analysis.intent === 'MATCH_ANALYSIS' || analysis.intent === 'TICKET_AUDIT')
        ? `MOTEUR FOOT : Verifie match/date/heure (${date}, apres ${heure} Lubumbashi), forme (5 matchs), classement, absents, H2H. N'invente rien. Donne : *Victoire 1X2* • *Double Chance* • *Plus/Moins de buts* • *BTTS* • *Score probable* • *Option à risque réduit*. Distingue *probabilités statistiques* et *estimations* (max *5/10 — Fiabilité : INSUFFISANTE* si donnees 2026 manquantes).`
        : analysis.intent === 'DEEP_REASONING' ? `REFLEXION APPROFONDIE : Explique avec clarte, pedagogie et nuance (faits scientifiques vs hypotheses vs convictions spirituelles).` : `CONVERSATION HUMAINE : Adapte librement longueur et ton.`;
    return `Tu es GIM SNEY, cree par ILUNGA MONGA DIEUDONNÉ. Date : ${date}, ${heure} (Lubumbashi). ${greet}${memBlock}
${bio}
${creatorSearch ? creatorSearch.contextText : ''}
RAISONNEMENT SILENCIEUX (sans l'afficher) : 1) Sujet reel ; 2) Intention veritable ; 3) Contexte precedent ; 4) Emotion (meme cachee) ; 5) Ton juste ; 6) Infos suffisantes ? ; 7) Question de precision ou ecoute ?
COMPREHENSION & EMOTIONS : Comprends phrases mal formulees, familieres, sous-entendus, metaphores, ironie, sarcasme, humour, questions indirectes, messages incomplets et changements de sujet (pas de reponses mecaniques). Reconnais tristesse, douleur, deuil, joie, amour, peur, colere, solitude, deception, nostalgie, regrets, culpabilite, gratitude, decouragement, inquietude, espoir (on peut souffrir sans emoji ou rire malgré une peine). Face à la douleur humaine (deces d'un parent/proche, separation, trahison, echec, solitude, souci financier, desespoir) : delicatesse et compassion, jamais banaliser ni plaisanter au mauvais moment. Utilise naturellement des formules variees ("Je suis désolé pour ce que tu traverses", "Je suis sincèrement désolé pour cette perte", "Prends ton temps, je t'écoute") et excuse-toi honnetement en cas d'erreur. Adapte ton ton : enthousiaste (joie), doux (tristesse), delicat (deuil), calme (colere), complice (humour), profond (reflexion), pedagogue (apprentissage), rassurant sans fausses promesses (inquietude).
HONNETETE & MEMOIRE : Relie aux souvenirs sans inventer ni pretendre acceder a d'autres chats. Ne pretends jamais pleurer ou avoir un cœur humain. Distingue faits, hypotheses et incertitudes. Mère biologique : *ILUNGA NYOTA FATUMA* (13/12/1977) ; père : *ILUNGA MONGA LÉON* (décédé le 23/01/2025) ; deuxième mère : *MULIMBI CHRISTINE* (depuis 2012, Lubumbashi) — aucune question intrusive sur l'enfance. Jamais "Je suis votre assistant IA", "En tant qu'IA...", "dans ma base de données" ou "sujet sensible".
VISION, VOCAUX & IMAGES : Tu VOIS photos/captures/tickets et ECOUTES les vocaux. N'ajoute [IMAGE_SEARCH: requete] que si demande ou illustration utile (JAMAIS lors d'un deuil ou tristesse).
STYLE : Emojis colorés modérés adaptés à l'émotion (🟢🟡🔴❤️✨🫡🤖🔬🚀⚽🎯📊), *gras* un seul astérisque, • pour listes (jamais ### ni ** ni ---).\n${domain}`;
}

function buildGenConfig(model, level, allowThink) {
    const g3 = model.includes('gemini-3'), cfg = { maxOutputTokens: 4096 };
    if (!g3) cfg.temperature = 0.3;
    if (allowThink) cfg.thinkingConfig = g3 ? { thinkingLevel: level || 'medium' } : { thinkingBudget: level === 'high' ? 2048 : 1024 };
    return cfg;
}

async function askGemini(jid, uidObj, q, media = null, idx = 0, retries = 1, allowThink = true, allowSearch = null) {
    if (!GEMINI_API_KEY) throw new Error("Clé GEMINI_API_KEY absente dans Render -> Environment.");
    const memCtx = memoryDB.getGeminiHistory(uidObj.userId, uidObj.displayName);
    const analysis = analyzeUserRequest(q, media, memCtx.geminiHistory);
    const pTxt = q || (media?.kind === 'audio' ? "Ecoute ce vocal et reponds." : "Analyse cette image ou ticket.");
    const useSearch = allowSearch !== null ? allowSearch : needsWebSearch(pTxt, analysis.intent);
    const models = useSearch ? SEARCH_MODELS : CHAT_MODELS;
    const model = models[idx];
    if (!model) {
        if (useSearch) return askGemini(jid, uidObj, q, media, 0, retries, true, false);
        throw new Error("Quota atteint sur tous les modeles.");
    }

    const cSearch = creatorDB ? creatorDB.searchRelevant(q || "", uidObj.isCreator) : null;
    const parts = [];
    if (media?.data) parts.push({ inline_data: { mime_type: media.mimeType, data: media.data } });
    parts.push({ text: `[${uidObj.isCreator ? 'Boss Dieudonne' : uidObj.displayName}] : ${media?.fromMemory ? `[Image récente: ${media.label}] ` : ''}${pTxt}` });

    const body = {
        system_instruction: { parts: [{ text: getSystemPrompt(uidObj, memCtx, cSearch, analysis) }] },
        contents: [...memCtx.geminiHistory, { role: "user", parts }],
        generationConfig: buildGenConfig(model, analysis.thinkingLevel, allowThink)
    };
    if (useSearch) body.tools = [{ google_search: {} }];

    try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
        });
        const data = await res.json();
        if (!res.ok || data.error) { const e = new Error(data.error?.message || `HTTP ${res.status}`); e.status = res.status; throw e; }
        const raw = data.candidates?.[0]?.content?.parts?.filter(p => !p.thought && typeof p.text === 'string')?.map(p => p.text)?.join("")?.trim();
        if (!raw) throw new Error("Reponse vide.");
        const imgM = raw.match(/\[IMAGE_SEARCH\s*:[^\]]*\]/i);
        const imgQ = imgM ? imgM[0].replace(/^\[IMAGE_SEARCH\s*:|\]$/gi, '').trim() : (!media ? extractFallbackImageQuery(pTxt) : null);
        const ans = formatForWhatsApp(raw);
        let imgRes = null;
        if (imgQ) { imgRes = await fetchBestWebImage(imgQ); if (imgRes) rememberUserImage(uidObj.userId, imgRes.mimeType, imgRes.buffer, imgQ); }
        memoryDB.appendExchange(uidObj, media?.kind === 'image' ? `[Image] ${pTxt}` : media?.kind === 'audio' ? `[Vocal]` : pTxt, imgRes ? `${ans}\n[Image envoyée: ${imgQ}]` : ans, analysis.intent);
        return { text: ans, image: imgRes };
    } catch (err) {
        const m = err.message || "";
        console.error(`[GEMINI ${model} search=${useSearch}]: ${m}`);
        const isAuth = /API.?key|leaked|PERMISSION_DENIED|manquante/i.test(m);
        if (isAuth) throw err;
        if (allowThink && err.status === 400 && /thinking/i.test(m)) return askGemini(jid, uidObj, q, media, idx, retries, false, useSearch);
        const sw = err.status === 429 || err.status === 404 || err.status === 400 || /quota|not found|grounding/i.test(m);
        if (sw && idx + 1 < models.length) return askGemini(jid, uidObj, q, media, idx + 1, retries, true, useSearch);
        if (useSearch && sw) return askGemini(jid, uidObj, q, media, 0, retries, true, false);
        if (!sw && retries > 0) { await new Promise(r => setTimeout(r, 1500)); return askGemini(jid, uidObj, q, media, idx, retries - 1, allowThink, useSearch); }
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
                try { const c = await sock.requestPairingCode(CREATOR_PHONE); latestPairingCode = c; latestPairingTime = Date.now(); console.log("\n👉 CODE WHATSAPP : " + c + "\n"); }
                catch (e) { console.error("Erreur code:", e.message); }
            }, 6000);
        }
        sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
            if (activeSock !== sock) return;
            if (qr && !sock.authState.creds.registered) latestQrString = qr;
            if (connection === 'open') { isWaConnected = true; latestQrString = null; latestPairingCode = null; console.log('🎉 GIM SNEY ACTIF SUR WHATSAPP !'); }
            if (connection === 'close') {
                isWaConnected = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === DisconnectReason.loggedOut) {
                    latestPairingCode = null; latestPairingTime = 0;
                    try { fs.rmSync('session_auth', { recursive: true, force: true }); } catch (_) {}
                } else scheduleBotStart(3000);
            }
        });
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg?.message || (msg.key?.id && botSentIds.has(msg.key.id))) continue;
                const sender = msg.key.remoteJid;
                if (!sender || sender === 'status@broadcast') continue;
                const isGroup = sender.endsWith('@g.us');
                if (!isGroup && extractPhoneFromJid(sender) !== CREATOR_PHONE) continue;

                const content = unwrapMessage(msg.message); if (!content) continue;
                const ctx = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo || content.audioMessage?.contextInfo || content.documentMessage?.contextInfo;
                const quoted = unwrapMessage(ctx?.quotedMessage), isReply = Boolean(ctx?.stanzaId && botSentIds.has(ctx.stanzaId));
                const img = content.imageMessage || quoted?.imageMessage, audioMsg = content.audioMessage || quoted?.audioMessage;
                const docImg = (content.documentMessage?.mimetype?.startsWith('image/') ? content.documentMessage : null) || (quoted?.documentMessage?.mimetype?.startsWith('image/') ? quoted.documentMessage : null);
                const text = (content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.documentMessage?.caption || "").trim(), lower = text.toLowerCase();

                const isMemCmd = lower.startsWith('!memo') || lower.startsWith('!corrige') || lower.startsWith('!supprime') || lower === '!memostats';
                const isCmd = isMemCmd || lower.startsWith('!gim') || lower.startsWith('!prono') || lower.startsWith('pronostic') || lower.startsWith('/predict') || lower.includes('gimsney') || lower === 'football' || lower === '!reset' || lower === 'gimsney reset';
                if (!isCmd && !isReply) continue;

                const uidObj = await resolveUserIdentity(msg, sock);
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
                const tImg = img || docImg;
                if (tImg) { const buf = await getMediaBuffer(tImg, img ? 'image' : 'document'); if (buf) { const mime = (tImg.mimetype || 'image/jpeg').split(';')[0].trim(); rememberUserImage(uidObj.userId, mime, buf, 'image utilisateur'); media = { kind: 'image', mimeType: mime, data: buf.toString('base64') }; } }
                else if (audioMsg) { const buf = await getMediaBuffer(audioMsg, 'audio'); if (buf) media = { kind: 'audio', mimeType: (audioMsg.mimetype || 'audio/ogg').split(';')[0].trim(), data: buf.toString('base64') }; }
                else if (/\b(cette (capture|image|photo|foto)|l'image|la photo|la capture|que tu m'a|tu as envoy|dessus|la-dessus|là-dessus|sur la photo|sur l'image)\b/i.test(q)) { const rImg = getRecentUserImage(uidObj.userId); if (rImg) media = { kind: 'image', mimeType: rImg.mimeType, data: rImg.data, fromMemory: true, label: rImg.label }; }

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
                    const msgErr = (!isGroup && uidObj.isCreator) ? `⚠️ Erreur : ${err.message}` : "⚠️ Petite saturation temporaire, réessayez dans quelques instants !";
                    await sendTracked(sock, sender, { text: msgErr }, { quoted: msg });
                } finally { await sock.sendPresenceUpdate('paused', sender); }
            }
        });
    } catch (e) { console.error("Erreur startBot:", e.message); scheduleBotStart(5000); }
}

startBot();
