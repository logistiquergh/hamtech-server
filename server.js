const express = require('express');
const cors = require('cors');
const path = require('path');
const { Redis } = require('@upstash/redis');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');

const app = express();
app.use(cors());
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// ===== Stockage permanent (Upstash Redis) =====
// Accepte UPSTASH_REDIS_REST_*, KV_REST_API_* ou toute variable du même type avec une autre préfixe
const pickEnv = re => { const k = Object.keys(process.env).find(n => re.test(n)); return k ? process.env[k] : undefined; };
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || pickEnv(/(REST_API_URL|REDIS_REST_URL)$/);
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || pickEnv(/(REST_API_TOKEN|REDIS_REST_TOKEN)$/);
const redis = new Redis({ url: REDIS_URL, token: REDIS_TOKEN });
const KEY = 'hamtech:data';

function needRedis() {
    if (REDIS_URL && REDIS_TOKEN) return;
    const seen = Object.keys(process.env).filter(n => /KV|REDIS|UPSTASH/i.test(n));
    throw new Error('Base Redis non connectée (URL/token introuvables). Variables vues : ' + (seen.length ? seen.join(', ') : 'aucune') + '. Ajoutez UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN dans Vercel > Settings > Environment Variables, puis Redeploy.');
}

async function getData() {
    needRedis();
    const d = await redis.get(KEY);
    return { cheques: [], transferts: [], clients: [], lastUpdate: null, ...(d || {}) };
}
async function setData(d) {
    d.lastUpdate = new Date().toISOString();
    await redis.set(KEY, d);
}

// ===== API =====
app.get('/api/data', async (req, res) => {
    try { res.json({ success: true, data: await getData() }); }
    catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/cheques', async (req, res) => {
    try {
        const d = await getData();
        let list = d.cheques;
        if (req.query.status) list = list.filter(c => c.statut === req.query.status);
        res.json({ success: true, cheques: list, total: list.length, montantTotal: list.reduce((s, c) => s + (c.valeur || 0), 0) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/stats', async (req, res) => {
    try {
        const d = await getData(), c = d.cheques;
        res.json({
            success: true,
            stats: {
                totalCheques: c.length,
                montantTotal: c.reduce((s, x) => s + (x.valeur || 0), 0),
                enAttente: c.filter(x => x.statut === 'En attente').length,
                envoyes: c.filter(x => x.statut === 'Envoyé').length,
                rejetes: c.filter(x => x.statut === 'Rejeté').length,
                totalTransferts: d.transferts.length,
                totalClients: d.clients.length,
                lastUpdate: d.lastUpdate
            }
        });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/update-data', async (req, res) => {
    try {
        const { cheques, transferts, clients } = req.body;
        if (!Array.isArray(cheques)) return res.status(400).json({ success: false, error: 'cheques invalide' });
        const current = await getData();
        // Sécurité : un navigateur vide ne doit pas écraser les données existantes
        if (cheques.length === 0 && current.cheques.length > 0 && !req.body.force) {
            return res.status(409).json({ success: false, error: 'Liste vide ignorée (données existantes protégées)' });
        }
        current.cheques = cheques;
        if (Array.isArray(transferts)) current.transferts = transferts;
        if (Array.isArray(clients)) current.clients = clients;
        await setData(current);
        res.json({ success: true, lastUpdate: current.lastUpdate, count: cheques.length });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


// ===== Images des chèques (stockées dans Redis, format JPEG en base64) =====
const okId = id => /^img_[A-Za-z0-9_]{3,80}$/.test(id);

app.post('/api/image/:id', async (req, res) => {
    try {
        const id = req.params.id, data = req.body && req.body.data;
        if (!okId(id)) return res.status(400).json({ success: false, error: 'id invalide' });
        if (typeof data !== 'string' || !data.startsWith('data:image/jpeg;base64,')) return res.status(400).json({ success: false, error: 'image JPEG attendue' });
        if (data.length > 800000) return res.status(413).json({ success: false, error: 'image trop volumineuse' });
        await redis.set('hamtech:img:' + id, data);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/image/:id', async (req, res) => {
    try {
        if (!okId(req.params.id)) return res.status(400).end();
        const data = await redis.get('hamtech:img:' + req.params.id);
        if (!data || typeof data !== 'string') return res.status(404).end();
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=3600');
        res.send(Buffer.from(data.split(',')[1], 'base64'));
    } catch (e) { res.status(500).end(); }
});

app.delete('/api/image/:id', async (req, res) => {
    try {
        if (!okId(req.params.id)) return res.status(400).end();
        await redis.del('hamtech:img:' + req.params.id);
        res.json({ success: true });
    } catch (e) { res.status(500).end(); }
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

// ===== PDF =====
const fm = n => { const [i, d] = Number(n || 0).toFixed(2).split('.'); return i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d + ' DA'; };
const fd = s => { if (!s) return '-'; const d = new Date(s); return isNaN(d) ? s : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`; };

function drawTable(doc, title, color, rows, cols) {
    const X = 30, H = 20;
    const need = () => doc.y + H * 3 > doc.page.height - 40;
    if (need()) doc.addPage();
    doc.font('Helvetica-Bold').fontSize(13).fillColor(color).text(`${title} (${rows.length})`, X, doc.y);
    let y = doc.y + 6;
    const row = (vals, head) => {
        if (y + H > doc.page.height - 40) { doc.addPage(); y = 30; }
        let x = X;
        if (head) doc.rect(X, y, cols.reduce((s, c) => s + c.w, 0), H).fill(color);
        cols.forEach((c, i) => {
            doc.font(head ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor(head ? '#ffffff' : '#222222')
               .text(String(vals[i] ?? '-'), x + 4, y + 6, { width: c.w - 8, height: H - 8, ellipsis: true });
            x += c.w;
        });
        if (!head) doc.moveTo(X, y + H).lineTo(X + cols.reduce((s, c) => s + c.w, 0), y + H).strokeColor('#dddddd').stroke();
        y += H;
    };
    row(cols.map(c => c.h), true);
    rows.forEach(r => row(cols.map(c => c.f(r)), false));
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#222222')
       .text(`Total : ${fm(rows.reduce((s, c) => s + (c.valeur || 0), 0))}`, X, y + 6);
    doc.y = y + 30;
}

function buildPdf(pending, rejected) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30 });
        const chunks = [];
        doc.on('data', c => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        doc.font('Helvetica-Bold').fontSize(20).fillColor('#667eea').text('HAMTECH', 30, 30, { align: 'center', width: 782 });
        doc.fontSize(12).fillColor('#444444').text(`Pieces en attente et rejetees - ${fd(new Date().toISOString())}`, { align: 'center', width: 782 });
        doc.moveDown(1.2);
        const base = [
            { h: 'N°', w: 80, f: c => c.numeroDoc }, { h: 'Client', w: 190, f: c => c.client },
            { h: 'Mode', w: 100, f: c => c.modeReglement }, { h: 'Banque', w: 140, f: c => c.banque },
            { h: 'Date', w: 70, f: c => fd(c.date) }, { h: 'Montant', w: 100, f: c => fm(c.valeur) }
        ];
        if (pending.length) drawTable(doc, 'PIECES EN ATTENTE', '#d39e00', pending, base);
        if (rejected.length) drawTable(doc, 'PIECES REJETEES', '#dc3545', rejected,
            [...base.slice(0, 2), base[3], base[4], base[5], { h: 'Motif', w: 100, f: c => c.motifRejet }]);
        doc.end();
    });
}

// ===== Email quotidien =====
async function sendDailyReport() {
    const d = await getData();
    const pending = d.cheques.filter(c => c.statut === 'En attente');
    const rejected = d.cheques.filter(c => c.statut === 'Rejeté');
    if (!pending.length && !rejected.length) return { sent: false, reason: 'Aucune pièce en attente ou rejetée' };

    const user = process.env.GMAIL_USER;
    const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass: process.env.GMAIL_APP_PASSWORD } });
    const link = process.env.SERVER_URL || 'https://hamtech-server.vercel.app';
    const pdf = await buildPdf(pending, rejected);
    const today = new Date().toISOString().slice(0, 10);

    await transporter.sendMail({
        from: `HAMTECH <${user}>`,
        to: process.env.MAIL_TO || user,
        subject: `HAMTECH - ${pending.length} en attente, ${rejected.length} rejetée(s) - ${fd(today)}`,
        html: `<p>Bonjour,</p>
               <p>Pièces en attente : <b>${pending.length}</b><br>Pièces rejetées : <b>${rejected.length}</b></p>
               <p>Le détail est en pièce jointe (PDF).</p>
               <p>Consulter le tableau de bord en ligne : <a href="${link}">${link}</a></p>`,
        attachments: [{ filename: `HAMTECH_pieces_${today}.pdf`, content: pdf }]
    });
    return { sent: true, pending: pending.length, rejected: rejected.length };
}

app.get('/api/cron-email', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(500).json({ error: 'CRON_SECRET non défini' });
    if (req.headers.authorization !== `Bearer ${secret}` && req.query.key !== secret)
        return res.status(401).json({ error: 'Non autorisé' });
    try { res.json(await sendDailyReport()); }
    catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

module.exports = app;
if (!process.env.VERCEL) app.listen(process.env.PORT || 3000, () => console.log('Serveur prêt'));
