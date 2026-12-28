// XAMEPAGE_SUPPORT_V1: support tickets. Users report a problem from XamePage or XamePay, staff answer in the Admin Console's Support tab.
'use strict';
const crypto = require('crypto');
const HOUR = 3600000, DAY = 24 * HOUR;
// Sent to the apps, so a new kind of problem needs no new app version.
const KINDS = [
    { id: 'payment', label: 'Payment or wallet', hint: 'A transfer, top-up, withdrawal, bill or balance', urgent: true },
    { id: 'account', label: 'Account or sign-in', hint: 'Password, codes, name, date of birth', urgent: false },
    { id: 'calls', label: 'Calls and XameTel', hint: 'Voice and video calls, phone calls, numbers', urgent: false },
    { id: 'messages', label: 'Chats and groups', hint: 'Messages, photos, contacts, groups', urgent: false },
    { id: 'abuse', label: 'Report a user or a scam', hint: 'Give their XameID if you have it', urgent: true },
    { id: 'other', label: 'Something else', hint: 'Ideas and questions too', urgent: false }];
const tidy = (v, max) => String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const maskEmail = e => { const p = String(e).split('@'); return (p[0] || '').slice(0, 1) + '***@' + (p[1] || ''); };
function photoType(b) {
    if (!b || b.length < 100) return null;
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['jpg', 'image/jpeg'];
    if (b.toString('latin1', 1, 4) === 'PNG') return ['png', 'image/png'];
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return ['webp', 'image/webp'];
    return null;
}
module.exports = function installSupport(deps) {
    const { app, mongoose, User, Wallet, getUser, upload, sendApp, sendEmail, notifyPay, verifyAdminSecret, adminLog, staffIds, withJobLock } = deps;
    const now = deps.now || (() => new Date()), S = mongoose.Schema;
    const Ticket = mongoose.model('XamePageSupportTicket', new S({
        no: { type: String, unique: true }, key: { type: String, unique: true }, // the key makes a repeated tap one ticket
        xameId: { type: String, index: true }, app: String, version: String, kind: String, urgent: Boolean,
        status: { type: String, default: 'open' }, // open = staff must answer, answered = the user's turn, closed
        waitingSince: { type: Date, default: null }, payment: S.Types.Mixed, unread: { type: Boolean, default: false },
        messages: [{ _id: false, id: String, from: String, text: String, photo: String, at: Date, sent: String }],
        createdAt: Date, updatedAt: { type: Date, index: true } }));
    const Setting = mongoose.model('XamePageSupportSetting', new S({ key: { type: String, unique: true }, lastNo: Number, alertIds: String, alertEmail: String, remindedAt: Date }));
    const getSettings = async () => (await Setting.findOne({ key: 'main' }).lean()) || {};
    const kindOf = id => KINDS.find(k => k.id === id) || KINDS[KINDS.length - 1];
    const alertList = s => { const own = String(s.alertIds || '').split(',').map(x => x.trim()).filter(Boolean); return own.length ? own : staffIds(); };
    const bad = (res, message, status) => res.status(status || 400).json({ success: false, message });
    const fail = (res, e, where) => { console.error('XAMEPAGE_SUPPORT_V1 ' + where + ':', e.message); if (!res.headersSent) bad(res, 'Something went wrong. Please try again.', 500); };

    // What the server itself knows about a payment. Nothing here is taken from the app except the reference.
    async function payment(xameId, ref) {
        if (!ref) return null;
        // XAMEPAY_TRANSFER_ALERTS_V1: the history page sends the entry's own id, or Flutterwave's number, instead of our reference
        const w = await Wallet.findOne({ xameId }).select('currency transactions').lean(), x = w && (w.transactions || []).find(y => [y.ref, y.id, y.flwRef, y._id].some(v => v && String(v) === ref));
        if (!x) return { ref, found: false };
        const acct = x.recipientAccountNumber || x.accountNumber || '';
        return { ref: x.ref || ref, found: true, label: x.label || '', amount: x.amount, fee: x.fee || 0, type: x.type, status: x.status || '', currency: x.currency || w.currency || 'NGN', at: x.ts,
            to: x.recipientName || '', bank: x.recipientBankName || x.bankName || '', last4: acct ? String(acct).slice(-4) : '' };
    }
    async function tellStaff(id, text) {
        const s = await getSettings(), jobs = [];
        for (const to of alertList(s)) jobs.push(User.findOne({ xameId: to }).select('xameId fcmToken').lean().then(user => user && sendApp({ user, id: 'support-staff-' + id + '-' + to, text })));
        if (s.alertEmail && sendEmail) jobs.push(sendEmail({ to: s.alertEmail, subject: text.split('\n')[0].slice(0, 120), text: text + '\n\nAnswer it in the Admin Console, Support tab.' }, 'support-staff-' + id));
        for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') console.warn('XAMEPAGE_SUPPORT_V1 staff alert:', String(r.reason && r.reason.message || r.reason).slice(0, 160));
    }
    const forUser = t => ({ no: t.no, kind: t.kind, kindLabel: kindOf(t.kind).label, status: t.status, unread: Boolean(t.unread), createdAt: t.createdAt, updatedAt: t.updatedAt, payment: t.payment ? { ref: t.payment.ref } : null,
        messages: t.messages.map(m => ({ from: m.from, text: m.text, photo: m.photo || '', at: m.at })) });

    async function createTicket({ user, app: from, version, kind, text, ref, clientId, file }) {
        const key = user.xameId + ':' + clientId, was = await Ticket.findOne({ key }).lean(); if (was) return { t: was, again: true };
        const k = kindOf(kind), t = now(), pay = await payment(user.xameId, ref).catch(() => ({ ref, found: false }));
        const photo = file ? await upload(file.buffer, 'support-' + crypto.randomUUID() + '.' + file.type[0], file.type[1]) : '';
        const n = await Setting.findOneAndUpdate({ key: 'main' }, { $inc: { lastNo: 1 } }, { upsert: true, new: true }).lean();
        const doc = { no: 'S' + (1000 + n.lastNo), key, xameId: user.xameId, app: from, version, kind: k.id, urgent: k.urgent, status: 'open', waitingSince: t, payment: pay, unread: false, createdAt: t, updatedAt: t, messages: [{ id: 'first', from: 'user', text, photo, at: t, sent: '' }] };
        try { await Ticket.create(doc); } catch (e) { if (e && e.code === 11000) { const x = await Ticket.findOne({ key }).lean(); if (x) return { t: x, again: true }; } throw e; }
        const money = pay && pay.found ? pay.currency + ' ' + pay.amount + ', ref ' + pay.ref : pay ? 'ref ' + pay.ref : '';
        tellStaff(doc.no, (k.urgent ? '🔴 ' : '🎧 ') + 'New support ticket ' + doc.no + ': ' + k.label + '\nFrom ' + user.xameId + (money ? '\n' + money : '') + '\n\n' + text.slice(0, 300)).catch(e => console.warn('XAMEPAGE_SUPPORT_V1 alert:', e.message));
        console.log('XAMEPAGE_SUPPORT_V1 ticket ' + doc.no + ' kind=' + k.id + ' app=' + from);
        return { t: doc };
    }

    // ---- the apps ----
    const multer = deps.multer || require('multer');
    const one = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1, fields: 12, fieldSize: 20000 } }).single('photo');
    // The sign-in key is checked before any file is read
    const signed = (fn, where) => async (req, res) => {
        try {
            const user = await getUser(req); if (!user) return bad(res, 'Please sign in again.', 401);
            if (req.method === 'GET') return await fn(req, res, user);
            one(req, res, async err => {
                if (err) return bad(res, err.code === 'LIMIT_FILE_SIZE' ? 'The picture must be under 6 MB.' : 'The picture could not be read. Try another one.');
                try {
                    if (req.file) { const type = photoType(req.file.buffer); if (!type) return bad(res, 'Attach a JPG, PNG or WebP picture.'); req.file = { buffer: req.file.buffer, type }; }
                    await fn(req, res, user);
                } catch (e) { fail(res, e, where); }
            });
        } catch (e) { fail(res, e, where); }
    };
    const clientIdOf = b => { const c = String(b.clientId || ''); return /^[\w-]{8,64}$/.test(c) ? c : ''; };
    app.get('/api/support/options', (req, res) => res.json({ success: true, kinds: KINDS.map(({ id, label, hint }) => ({ id, label, hint })), intro: 'Tell us what happened. We answer here, and tell you in the official XamePage chat when a reply is ready.', maxText: 3000, web: 'https://xamepage.com/support' }));
    app.get('/api/support/tickets', signed(async (req, res, user) => {
        const list = await Ticket.find({ xameId: user.xameId }).sort({ updatedAt: -1 }).limit(50).lean();
        res.json({ success: true, unread: list.filter(t => t.unread).length, tickets: list.map(forUser) });
    }, 'list'));
    app.get('/api/support/tickets/:no', signed(async (req, res, user) => { // XAMEPAGE_SUPPORT_LIVE_V1: an open ticket asks for itself only
        const t = await Ticket.findOne({ no: String(req.params.no), xameId: user.xameId }).lean(); if (!t) return bad(res, 'Ticket not found.', 404);
        res.json({ success: true, ticket: forUser(t) });
    }, 'ticket'));
    app.post('/api/support/tickets', signed(async (req, res, user) => {
        const b = req.body || {}, text = tidy(b.text, 3000), clientId = clientIdOf(b), ref = tidy(b.txRef, 120);
        if (!clientId) return bad(res, 'Please update the app and try again.');
        if (text.length < 5) return bad(res, 'Please describe the problem in a few words.');
        const again = await Ticket.findOne({ key: user.xameId + ':' + clientId }).lean();
        if (!again) {
            if (await Ticket.countDocuments({ xameId: user.xameId, createdAt: { $gte: new Date(now().getTime() - DAY) } }) >= 10) return bad(res, 'You have sent 10 reports today. Please add to one of them instead.', 429);
        }
        const r = await createTicket({ user, app: b.app === 'xamepay' ? 'xamepay' : 'xamepage', version: tidy(b.version, 30), kind: ref && !b.kind ? 'payment' : String(b.kind || ''), text, ref, clientId, file: req.file });
        res.json({ success: true, ticket: forUser(r.t), message: 'Your ticket number is ' + r.t.no + '. We will answer you here.' });
    }, 'create'));
    app.post('/api/support/tickets/:no/messages', signed(async (req, res, user) => {
        const b = req.body || {}, text = tidy(b.text, 3000), id = clientIdOf(b), q = { no: String(req.params.no), xameId: user.xameId };
        const t = await Ticket.findOne(q).lean(); if (!t) return bad(res, 'Ticket not found.', 404);
        if (!id || (text.length < 1 && !req.file)) return bad(res, 'Write a message first.');
        if (t.messages.some(m => m.id === 'u-' + id)) return res.json({ success: true, ticket: forUser(t) });
        if (t.messages.length >= 200 || t.messages.filter(m => m.from === 'user' && now() - new Date(m.at) < DAY).length >= 30) return bad(res, 'Too many messages on this ticket today. We will answer soon.', 429);
        const photo = req.file ? await upload(req.file.buffer, 'support-' + crypto.randomUUID() + '.' + req.file.type[0], req.file.type[1]) : '', at = now();
        const r = await Ticket.updateOne({ ...q, 'messages.id': { $ne: 'u-' + id } }, { $push: { messages: { id: 'u-' + id, from: 'user', text, photo, at, sent: '' } }, $set: { status: 'open', updatedAt: at, unread: false, waitingSince: t.status === 'open' && t.waitingSince ? t.waitingSince : at } });
        if (r.modifiedCount && t.status !== 'open') tellStaff(t.no + '-' + id, '🎧 ' + user.xameId + ' wrote again on ticket ' + t.no + '\n\n' + (text || 'Sent a picture.').slice(0, 300)).catch(() => {});
        res.json({ success: true, ticket: forUser(await Ticket.findOne(q).lean()) });
    }, 'message'));
    app.post('/api/support/tickets/:no/read', signed(async (req, res, user) => { await Ticket.updateOne({ no: String(req.params.no), xameId: user.xameId }, { $set: { unread: false } }); res.json({ success: true }); }, 'read'));

    // ---- Admin Console ----
    const guard = (fn, where) => async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { await fn(req, res); } catch (e) { fail(res, e, 'admin ' + where); } };
    const nameOf = u => u ? ((u.firstName || '') + ' ' + (u.lastName || '')).replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').trim() : 'Account closed';
    async function people(ids) { const m = new Map(); for (const u of await User.find({ xameId: { $in: [...new Set(ids)] } }).select('xameId firstName lastName').lean()) m.set(u.xameId, nameOf(u)); return m; }
    async function counts() { const o = {}; for (const s of ['open', 'answered', 'closed']) o[s] = await Ticket.countDocuments({ status: s }); return o; }
    async function detail(no) {
        const t = await Ticket.findOne({ no }).lean(); if (!t) return null;
        const u = await User.findOne({ xameId: t.xameId }).select('xameId firstName lastName phone suspended extraSecurity fcmToken').lean();
        const live = t.payment && t.payment.ref ? await payment(t.xameId, t.payment.ref).catch(() => null) : null;
        return { no: t.no, xameId: t.xameId, name: nameOf(u), suspended: Boolean(u && u.suspended), hasEmail: Boolean(sendEmail && u && u.extraSecurity && u.extraSecurity.email), closedAccount: !u, app: t.app, version: t.version, kind: t.kind, kindLabel: kindOf(t.kind).label,
            urgent: t.urgent, status: t.status, waitingSince: t.waitingSince, createdAt: t.createdAt, payment: live && live.found ? live : t.payment || null, messages: t.messages, others: await Ticket.countDocuments({ xameId: t.xameId, no: { $ne: t.no } }) };
    }
    app.get('/api/admin/support', guard(async (req, res) => {
        const status = String(req.query.status || 'open'), q = String(req.query.q || '').trim().slice(0, 40), skip = Math.min(Math.max(parseInt(req.query.skip, 10) || 0, 0), 100000), f = {};
        if (q) { if (/^s\d+$/i.test(q)) f.no = q.toUpperCase(); else f.xameId = q; } else if (['open', 'answered', 'closed'].includes(status)) f.status = status;
        // Waiting tickets: payments and scams first, then whoever has waited longest. Everything else: newest first.
        const list = await Ticket.find(f).sort(f.status === 'open' ? { urgent: -1, waitingSince: 1 } : { updatedAt: -1 }).skip(skip).limit(31).lean(), names = await people(list.map(t => t.xameId)), s = await getSettings();
        res.json({ success: true, counts: await counts(), more: list.length > 30, tickets: list.slice(0, 30).map(t => { const m = t.messages[t.messages.length - 1] || {}; return { no: t.no, xameId: t.xameId, name: names.get(t.xameId) || 'Account closed', app: t.app, kindLabel: kindOf(t.kind).label, urgent: t.urgent, status: t.status, waitingSince: t.waitingSince, updatedAt: t.updatedAt, last: (m.from === 'staff' ? 'You: ' : '') + String(m.text || 'Picture').slice(0, 140), amount: t.payment && t.payment.found ? t.payment.currency + ' ' + t.payment.amount : '' }; }),
            settings: { alertIds: s.alertIds || '', alertEmail: s.alertEmail || '' }, alertCount: alertList(s).length, service: { email: Boolean(sendEmail) } });
    }, 'list'));
    app.post('/api/admin/support/settings', guard(async (req, res) => {
        const b = req.body || {}, ids = [...new Set(String(b.alertIds || '').split(',').map(x => x.trim()).filter(Boolean))], mail = String(b.alertEmail || '').trim();
        if (ids.length > 10 || ids.some(x => !/^\w{6,20}$/.test(x))) return bad(res, 'Check the XameIDs: up to 10, separated by commas.');
        const known = await people(ids), missing = ids.filter(x => !known.has(x)); if (missing.length) return bad(res, 'No user has this XameID: ' + missing.join(', '));
        if (mail && (mail.length > 120 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[a-z]{2,}$/i.test(mail))) return bad(res, 'Check the email address.');
        await Setting.updateOne({ key: 'main' }, { $set: { alertIds: ids.join(','), alertEmail: mail } }, { upsert: true });
        await adminLog(req, 'support-settings', { alertIds: ids, email: mail ? maskEmail(mail) : '' });
        res.json({ success: true, message: 'Saved.' });
    }, 'settings'));
    // Goes through the same steps as a real report, so the whole path can be checked before the apps are updated
    app.post('/api/admin/support/test', guard(async (req, res) => {
        const id = String((req.body || {}).xameId || '').trim(), user = /^\w{6,20}$/.test(id) && await User.findOne({ xameId: id }).select('xameId').lean();
        if (!user) return bad(res, 'No user has that XameID.');
        const r = await createTicket({ user, app: 'xamepage', version: 'test', kind: 'other', text: 'This is a test ticket made in the Admin Console.', ref: '', clientId: 'test-' + crypto.randomUUID() });
        await adminLog(req, 'support-test', { no: r.t.no, xameId: id });
        res.json({ success: true, no: r.t.no });
    }, 'test'));
    app.get('/api/admin/support/:no', guard(async (req, res) => { const t = await detail(String(req.params.no)); if (!t) return bad(res, 'Ticket not found.', 404); res.json({ success: true, ticket: t }); }, 'open'));
    app.post('/api/admin/support/:no', guard(async (req, res) => {
        const b = req.body || {}, no = String(req.params.no), text = tidy(b.text, 3000), id = clientIdOf(b), close = b.close === true, at = now();
        const t = await Ticket.findOne({ no }).lean(); if (!t) return bad(res, 'Ticket not found.', 404);
        if (b.reopen === true) {
            await Ticket.updateOne({ no, status: 'closed' }, { $set: { status: 'open', waitingSince: at, updatedAt: at } }); await adminLog(req, 'support-reopen', { no });
            return res.json({ success: true, message: 'Opened again.', ticket: await detail(no) });
        }
        if (!text) {
            if (!close) return bad(res, 'Write a reply first.');
            await Ticket.updateOne({ no }, { $set: { status: 'closed', waitingSince: null, updatedAt: at } }); await adminLog(req, 'support-close', { no });
            return res.json({ success: true, message: 'Closed without a message.', ticket: await detail(no) });
        }
        if (!id) return bad(res, 'Refresh the page and try again.');
        // Saved first and only once, then delivered. A second tap neither saves nor sends again.
        const seen = Number(b.seen); if (Number.isInteger(seen) && t.messages.length > seen && !t.messages.some(m => m.id === 's-' + id)) return res.status(409).json({ success: false, message: 'The user or another staff member wrote while you were typing. Read it, then send.', ticket: await detail(no) });
        const r = await Ticket.updateOne({ no, 'messages.id': { $ne: 's-' + id } }, { $push: { messages: { id: 's-' + id, from: 'staff', text, photo: '', at, sent: '' } }, $set: { status: close ? 'closed' : 'answered', waitingSince: null, updatedAt: at, unread: true } });
        if (!r.modifiedCount) return res.json({ success: true, message: 'This reply was already sent.', ticket: await detail(no) });
        const user = await User.findOne({ xameId: t.xameId }).select('xameId firstName extraSecurity fcmToken').lean(), how = [];
        const where = t.app === 'xamepay' ? 'open Get help in XamePay' : 'open Settings, then Get help', tail = close ? 'This ticket is now closed. If you still need us, ' + where + ' and write on it.' : 'To answer, ' + where + '.';
        const body = 'Support reply to your ticket ' + no + ':\n\n' + text + '\n\n' + tail;
        // XAMEPAGE_SUPPORT_LIVE_V1: the reply itself is read in Get help. The chat and the bell only say that it is there.
        const note = '🎧 Support replied to your ticket ' + no + '.\n\nTo read it' + (close ? '' : ' and answer') + ', ' + where + '.' + (close ? ' This ticket is now closed.' : '');
        const go = async (name, fn) => { try { how.push(name + ': ' + (await fn() || 'sent')); } catch (e) { console.warn('XAMEPAGE_SUPPORT_V1 reply ' + name + ':', e.message); how.push(name + ': failed'); } };
        if (!user) how.push('the account is closed, so nothing was delivered');
        else {
            await go('XamePage chat', () => sendApp({ user, id: 'support-' + no + '-' + id, text: note }));
            if (t.app === 'xamepay') await go('XamePay notification', () => notifyPay({ userId: user.xameId, key: 'support:' + no + ':' + id, title: 'Support replied to ' + no, body: 'Open Get help to read it' + (close ? '.' : ' and answer.') }));
            const mail = user.extraSecurity && user.extraSecurity.email;
            if (!sendEmail) how.push('email: not set up'); else if (!mail) how.push('email: none saved');
            else await go('email', async () => { await sendEmail({ to: mail, subject: 'Your support ticket ' + no, text: body, html: '<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#1f2937;max-width:560px"><p>Support reply to your ticket <b>' + no + '</b>:</p><p style="white-space:pre-line;border-left:3px solid #00b0a0;padding-left:14px">' + esc(text) + '</p><p>' + esc(tail) + '</p><p style="font-size:13px;color:#6b7280">XamePage will never ask for your password, PIN or a code.</p></div>' }, 'support-' + no + '-' + id); return 'sent to ' + maskEmail(mail); });
        }
        const sent = how.join(' · ');
        await Ticket.updateOne({ no, 'messages.id': 's-' + id }, { $set: { 'messages.$.sent': sent } });
        await adminLog(req, 'support-reply', { no, xameId: t.xameId, close });
        res.json({ success: true, message: 'Reply saved. ' + sent + '.', ticket: await detail(no) });
    }, 'reply'));

    // Once a day at most: tells staff who is still waiting (payments and scams after 4 hours, the rest after 20)
    async function remind() {
        const t = now(), s = await getSettings(); if (s.remindedAt && t - new Date(s.remindedAt) < 20 * HOUR) return 0;
        const urgent = await Ticket.countDocuments({ status: 'open', urgent: true, waitingSince: { $lte: new Date(t.getTime() - 4 * HOUR) } }), rest = await Ticket.countDocuments({ status: 'open', urgent: false, waitingSince: { $lte: new Date(t.getTime() - 20 * HOUR) } });
        if (!urgent && !rest) return 0;
        await Setting.updateOne({ key: 'main' }, { $set: { remindedAt: t } }, { upsert: true });
        await tellStaff('remind-' + t.toISOString().slice(0, 13), '⏰ ' + (urgent + rest) + ' support ticket(s) still waiting' + (urgent ? ', ' + urgent + ' about payments or scams' : '') + '. See the Support tab in the Admin Console.');
        return urgent + rest;
    }
    const runJob = () => Promise.resolve(withJobLock('xamepage_support', 5 * 60000, 25 * 60000, remind)).catch(e => console.error('XAMEPAGE_SUPPORT_V1 job failed:', e.message));
    if (deps.startJob !== false) { setInterval(runJob, 30 * 60000).unref(); setTimeout(runJob, 240000).unref(); }
    console.log('XAMEPAGE_SUPPORT_V1 ready');
    return { remind };
};
