// XAMEPAGE_BIRTHDAYS_APP_V1: a third way to greet, a message from the official XamePage account inside the app ('inapp' below).
// XAMEPAGE_BIRTHDAYS_V1: birthday greetings. On a user's birthday, in the morning where they live, the server sends one SMS
// to their OTP phone and one email card to their OTP email. Each is sent at most once a year. Everything is set in the Admin Console.
'use strict';
const crypto = require('crypto');
const HOUR = 3600000, DAY = 24 * HOUR;
const TEAM_ID = '058000000001', WAYS = ['sms', 'email', 'inapp'];
const DESIGNS = [
    { n: 1, name: 'Birthday Cake', line: 'Close your eyes and make a wish.', from: 'XamePage' },
    { n: 2, name: 'Birthday Party', line: 'Today, the treat is yours.', from: 'XamePay' },
    { n: 3, name: 'Birthday Call', line: 'Pick up. Somebody wants to sing to you.', from: 'XameTel' },
    { n: 4, name: 'Birthday Balloons', line: 'May this year lift you higher.', from: 'XamePage, XamePay and XameTel' },
    { n: 5, name: 'Birthday Flowers', line: 'Another beautiful year of you.', from: 'XamePage, XamePay and XameTel' }
];
const D = {
    enabled: false, testUserIds: [], smsOn: true, emailOn: true, includeUnconfirmed: false, appOn: false, appNewYear: false, sendHour: 9, maxSmsPerDay: 25, maxEmailsPerDay: 60,
    smsText: 'Happy Birthday {name}! Wishing you joy, good health and a wonderful year ahead. With love from all of us at XamePage.',
    appText: 'Happy Birthday, {name}! 🎂\n\nToday is all about you. Thank you for being part of the XamePage family. We wish you joy, good health and a wonderful year ahead.',
    emailSubject: 'Happy Birthday, {name}!',
    emailMessage: 'Today is all about you. Thank you for being part of the XamePage family. We wish you joy, good health and a wonderful year ahead.'
};

// ---- small helpers (exported for tests) ----
const unescapeHtml = s => String(s == null ? '' : s).replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&#x2F;/g, '/').replace(/&#x5C;/g, '\\').replace(/&#96;/g, '`').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function friendlyName(user) {
    const s = unescapeHtml(user && user.firstName).replace(/[\u0000-\u001f\u007f<>{}]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s || !/\p{L}/u.test(s) || /https?:|www\.|\.com|@/i.test(s)) return '';
    const one = s.length > 20 ? s.split(' ')[0] : s;
    const n = Array.from(one).slice(0, 20).join('');
    return n === n.toLowerCase() || (n === n.toUpperCase() && n.length > 3) ? n.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, c => c.toUpperCase()) : n;
}
// "Happy Birthday {name}!" without a name must read "Happy Birthday!"
const fill = (t, name) => name ? t.replace(/\{name\}/g, name) : t.replace(/,?\s*\{name\}/g, '');
// Plain SMS letters only: one emoji or accented letter would double the price of the message.
const GSM = /^[\n\r @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà]*$/;
const plain = s => String(s).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .split('').map(c => GSM.test(c) ? c : c.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).join('');
function smsBody(template, name) {
    for (const n of [plain(name || ''), '']) { const b = plain(fill(template, n)).trim(); if (GSM.test(b) && b.length <= 160) return b; }
    return null;
}
const normPhone = v => {
    let p = String(v == null ? '' : v).trim().replace(/[\s().-]/g, '');
    if (/^0[789]\d{9}$/.test(p)) p = '+234' + p.slice(1);
    return /^\+[1-9]\d{6,14}$/.test(p) ? p : '';
};
const normEmail = v => { const e = String(v == null ? '' : v).trim(); return e.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(e) ? e : ''; };
const maskPhone = p => p ? p.slice(0, 4) + '***' + p.slice(-3) : '';
const maskEmail = e => { const [a, b] = String(e).split('@'); return b ? a.slice(0, 1) + '***@' + b : ''; };
const hash = s => crypto.createHash('sha256').update(String(s).toLowerCase()).digest('hex').slice(0, 32);

// Local time comes from the phone's country code, longest match first. Countries with several zones use a middle one,
// so 9 am there is still a polite hour everywhere. Unknown means Lagos.
const ZONES = { 234: 'Africa/Lagos', 229: 'Africa/Porto-Novo', 237: 'Africa/Douala', 233: 'Africa/Accra', 225: 'Africa/Abidjan', 221: 'Africa/Dakar', 228: 'Africa/Lome', 231: 'Africa/Monrovia', 232: 'Africa/Freetown', 220: 'Africa/Banjul',
    254: 'Africa/Nairobi', 255: 'Africa/Dar_es_Salaam', 256: 'Africa/Kampala', 250: 'Africa/Kigali', 251: 'Africa/Addis_Ababa', 260: 'Africa/Lusaka', 263: 'Africa/Harare', 27: 'Africa/Johannesburg', 20: 'Africa/Cairo', 212: 'Africa/Casablanca',
    1: 'America/Denver', 44: 'Europe/London', 353: 'Europe/Dublin', 33: 'Europe/Paris', 49: 'Europe/Berlin', 39: 'Europe/Rome', 34: 'Europe/Madrid', 31: 'Europe/Amsterdam', 32: 'Europe/Brussels', 41: 'Europe/Zurich', 46: 'Europe/Stockholm',
    47: 'Europe/Oslo', 45: 'Europe/Copenhagen', 351: 'Europe/Lisbon', 90: 'Europe/Istanbul', 380: 'Europe/Kyiv', 971: 'Asia/Dubai', 966: 'Asia/Riyadh', 974: 'Asia/Qatar', 965: 'Asia/Kuwait', 91: 'Asia/Kolkata', 92: 'Asia/Karachi',
    86: 'Asia/Shanghai', 81: 'Asia/Tokyo', 82: 'Asia/Seoul', 65: 'Asia/Singapore', 60: 'Asia/Kuala_Lumpur', 61: 'Australia/Adelaide', 55: 'America/Sao_Paulo', 52: 'America/Mexico_City' };
function zoneFor(phone) {
    const d = normPhone(phone).slice(1);
    for (let n = 3; n >= 1; n--) if (d && ZONES[d.slice(0, n)]) return ZONES[d.slice(0, n)];
    return 'Africa/Lagos';
}
function localParts(at, tz) {
    const o = {};
    for (const p of new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at)) o[p.type] = Number(p.value);
    return o;
}
function localTime(y, m, d, hour, tz) { // the moment when clocks in tz show this hour on this date
    const want = Date.UTC(y, m - 1, d, hour);
    let t = want;
    for (let i = 0; i < 2; i++) { const p = localParts(new Date(t), tz); t += want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); }
    return new Date(t);
}
const leap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const two = n => String(n).padStart(2, '0');
// Birthdays kept on this date. People born on 29 February are greeted on the 28th in ordinary years.
function dobEndings(y, m, d) { const out = [two(m) + '-' + two(d)]; if (m === 2 && d === 28 && !leap(y)) out.push('02-29'); return out; }
function parseDob(v, year) {
    const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '').trim());
    if (!x) return null;
    const y = +x[1], m = +x[2], d = +x[3], t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
    const age = year - y;
    return age >= 1 && age <= 115 ? { y, m, d } : null;
}
function greetingDate(dob, year) { const b = parseDob(dob, year); if (!b) return null; return b.m === 2 && b.d === 29 && !leap(year) ? { y: year, m: 2, d: 28 } : { y: year, m: b.m, d: b.d }; }
function pickDesign(xameId, year, ready) { return ready.length ? ready[(parseInt(hash(xameId).slice(0, 8), 16) + year) % ready.length] : null; }

module.exports = function installBirthdays(deps) {
    const { app, mongoose, User, sendSms, sendEmail, sendApp, emailFromReady, upload, verifyAdminSecret, withJobLock, alertStaff, adminLog, linkSecret } = deps;
    const base = String(deps.publicUrl || 'https://app.xamepage.com').replace(/\/+$/, '');
    const now = deps.now || (() => new Date());
    const wait = deps.wait || (ms => new Promise(r => setTimeout(r, ms)));
    const S = mongoose.Schema;
    const part = () => ({ status: { type: String, default: 'pending' }, attempts: { type: Number, default: 0 }, at: { type: Date, default: null }, nextAt: { type: Date, default: null }, contact: { type: String, default: '' }, shown: { type: String, default: '' }, note: { type: String, default: '' } });
    const greetSchema = new S({
        key: { type: String, required: true, unique: true }, xameId: { type: String, required: true }, year: Number, date: { type: String, index: true },
        dueAt: { type: Date, required: true }, endAt: { type: Date, required: true }, open: { type: Boolean, default: true },
        design: { type: Number, default: 0 }, sms: part(), email: part(), inapp: part(), createdAt: { type: Date, default: Date.now }
    }, { versionKey: false });
    greetSchema.index({ open: 1, dueAt: 1 });
    greetSchema.index({ 'sms.at': 1 }); greetSchema.index({ 'email.at': 1 }); greetSchema.index({ 'inapp.at': 1 });
    const Greeting = mongoose.model('XamePageBirthdayGreeting', greetSchema);
    const Setting = mongoose.model('XamePageBirthdaySetting', new S({
        key: { type: String, required: true, unique: true }, enabled: Boolean, testUserIds: { type: [String], default: undefined }, smsOn: Boolean, emailOn: Boolean, includeUnconfirmed: Boolean, appOn: Boolean, appNewYear: Boolean, appText: String,
        sendHour: Number, maxSmsPerDay: Number, maxEmailsPerDay: Number, smsText: String, emailSubject: String, emailMessage: String,
        media: { type: S.Types.Mixed, default: undefined }, plannedAt: Date, alertedOn: String, updatedAt: Date
    }, { versionKey: false, minimize: false }));
    const Stop = mongoose.model('XamePageBirthdayStop', new S({ userKey: { type: String, required: true, unique: true }, at: { type: Date, default: Date.now } }, { versionKey: false }));

    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {}, out = {};
        for (const k of Object.keys(D)) out[k] = s[k] === undefined || s[k] === null ? D[k] : s[k];
        out.media = s.media || {}; out.plannedAt = s.plannedAt || null; out.alertedOn = s.alertedOn || '';
        return out;
    }
    const readyDesigns = s => DESIGNS.filter(d => s.media[d.n] && s.media[d.n].video && s.media[d.n].card).map(d => d.n);

    // The OTP phone is the one login codes go to; the number confirmed by code is used when no OTP phone is saved.
    function contactsOf(user, s) {
        const confirmed = normPhone(user.phone), otp = normPhone(user.extraSecurity && user.extraSecurity.phone), phone = otp || confirmed;
        const smsOk = phone && (phone === confirmed || s.includeUnconfirmed);
        return { phone: smsOk ? phone : '', unconfirmed: Boolean(phone && !smsOk), email: normEmail(user.extraSecurity && user.extraSecurity.email), zonePhone: phone };
    }
    const FIELDS = 'xameId firstName dob phone extraSecurity.phone extraSecurity.email suspended settings.promoSms fcmToken blockedUsers';

    // Step 1: list the birthdays around today. Repeating it is harmless, because each user has one row per year.
    async function plan(s) {
        const t = now(), q = {}, ends = new Set();
        for (const k of [-1, 0, 1]) { const d = new Date(t.getTime() + k * DAY); dobEndings(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()).forEach(x => ends.add(x)); }
        q.dob = { $regex: '^\\d{4}-(' + [...ends].join('|') + ')$' };
        q.suspended = { $ne: true };
        if (!s.enabled) { if (!s.testUserIds.length) return 0; q.xameId = { $in: s.testUserIds }; }
        let added = 0;
        for await (const u of User.find(q).select(FIELDS).lean().cursor()) {
            if (u.xameId === TEAM_ID) continue;
            const c = contactsOf(u, s), tz = zoneFor(c.zonePhone);
            for (const year of new Set([-1, 0, 1].map(k => new Date(t.getTime() + k * DAY).getUTCFullYear()))) {
                const g = greetingDate(u.dob, year); if (!g) continue;
                const dueAt = localTime(g.y, g.m, g.d, s.sendHour, tz), endAt = localTime(g.y, g.m, g.d, 20, tz);
                if (endAt <= t || dueAt.getTime() - t.getTime() > 2 * DAY) continue;
                const r = await Greeting.updateOne({ key: u.xameId + ':' + year }, { $setOnInsert: { xameId: u.xameId, year, date: g.y + '-' + two(g.m) + '-' + two(g.d), dueAt, endAt, open: true, sms: { status: 'pending', attempts: 0 }, email: { status: 'pending', attempts: 0 }, createdAt: t } }, { upsert: true });
                if (r && r.upsertedCount) added++;
            }
        }
        await Setting.updateOne({ key: 'main' }, { $set: { plannedAt: t } }, { upsert: true });
        return added;
    }

    const stopToken = id => crypto.createHmac('sha256', String(linkSecret() || '')).update('birthday-stop:' + id).digest('hex').slice(0, 40);
    const stopLink = user => base + '/birthday/stop?u=' + encodeURIComponent(String(user._id)) + '&t=' + stopToken(String(user._id));

    function buildEmail(s, user, n) {
        const d = DESIGNS.find(x => x.n === n), m = s.media[n], name = friendlyName(user), subject = fill(s.emailSubject, name), stop = stopLink(user), page = base + '/birthday/' + n;
        const hello = name ? 'Happy Birthday, ' + name + '!' : 'Happy Birthday!';
        const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(subject) + '</title></head>'
            + '<body style="margin:0;padding:0;background:#f3f6f7"><div style="display:none;max-height:0;overflow:hidden">' + esc(d.line) + '</div>'
            + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f6f7"><tr><td align="center" style="padding:24px 12px">'
            + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;font-family:Arial,Helvetica,sans-serif;color:#1a2332">'
            + '<tr><td align="center" style="padding:28px 24px 8px;font-size:26px;line-height:34px;font-weight:bold">' + esc(hello) + '</td></tr>'
            + '<tr><td align="center" style="padding:8px 28px 20px;font-size:16px;line-height:25px;color:#46535f">' + esc(fill(s.emailMessage, name)).replace(/\n/g, '<br>') + '</td></tr>'
            + '<tr><td align="center" style="padding:0 24px"><a href="' + esc(page) + '"><img src="' + esc(m.card) + '" width="300" alt="' + esc('Your birthday card: ' + d.line) + '" style="display:block;width:300px;max-width:100%;height:auto;border:0;border-radius:14px"></a></td></tr>'
            + '<tr><td align="center" style="padding:22px 24px 30px"><a href="' + esc(page) + '" style="display:inline-block;background:#007f86;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 30px;border-radius:28px">Play your card with music</a></td></tr>'
            + '<tr><td align="center" style="padding:0 24px 26px;font-size:15px;color:#46535f">With love from all of us at ' + esc(d.from) + '</td></tr></table>'
            + '<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#5d6b76;margin:16px 0 0">You get this once a year because you have a XamePage account.<br><a href="' + esc(stop) + '" style="color:#5d6b76">Stop birthday emails</a></p>'
            + '</td></tr></table></body></html>';
        const text = hello + '\n\n' + fill(s.emailMessage, name) + '\n\nPlay your card with music: ' + page + '\n\nWith love from all of us at ' + d.from + '\n\nStop birthday emails: ' + stop;
        return { subject, html, text, headers: { 'List-Unsubscribe': '<' + stop + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
    }

    // What a failed send means: 'person' = this number or address will not work, 'service' = nobody can be reached now, 'retry' = try again later.
    function judge(e) {
        const code = Number(e && (e.statusCode || e.status)) || 0, name = String((e && e.name) || ''), tw = Number(e && e.code) || 0;
        if (code === 401 || code === 403 || code === 429 || /quota|rate_limit|api_key|not_verified/i.test(name) || [20003, 20429, 30002, 21606, 21659].includes(tw)) return 'service';
        if ([21211, 21214, 21217, 21408, 21610, 21612, 21614, 21635].includes(tw) || code === 400 || code === 422) return 'person';
        return 'retry';
    }
    const setPart = (g, ch, v) => { Object.assign(g[ch], v); return Greeting.updateOne({ key: g.key }, { $set: Object.fromEntries(Object.entries(v).map(([k, x]) => [ch + '.' + k, x])) }); };

    // In the app: the video, then the words, as official broadcasts do. The message ids are fixed for the year, so a repeat cannot create a second copy.
    const appNote = (user, s, dob) => !s.appOn ? 'In-app is switched off.' : !sendApp ? 'In-app is not set up on the server.' : (user.blockedUsers || []).includes(TEAM_ID) ? 'The user blocked the official account.' : !s.appNewYear && /-01-01$/.test(String(dob)) ? '1 January is left out, because many people enter it instead of their real date.' : '';
    const appGo = (user, s, n, id) => sendApp({ user, id, text: fill(s.appText, friendlyName(user)), video: s.media[n].video });
    async function sendInApp(g, user, s, state) {
        const p = g.inapp, t = now();
        if (!['pending', 'retry', 'sending'].includes(p.status) || (p.nextAt && new Date(p.nextAt) > t)) return;
        const n = g.design || pickDesign(g.xameId, g.year, readyDesigns(s)), note = appNote(user, s, user.dob) || (n && s.media[n] && s.media[n].video ? '' : 'No birthday cards uploaded.');
        if (note) return setPart(g, 'inapp', { status: 'skipped', note });
        await setPart(g, 'inapp', { status: 'sending', at: t, attempts: (p.attempts || 0) + 1 });
        try { const how = await appGo(user, s, n, 'birthday-' + g.xameId + '-' + g.year); await setPart(g, 'inapp', { status: 'sent', at: now(), note: how || '' }); }
        catch (e) { const last = p.attempts >= 3; if (last) state.failed++; await setPart(g, 'inapp', { status: last ? 'failed' : 'retry', nextAt: new Date(now().getTime() + 30 * 60000), note: String((e && e.message) || e).slice(0, 160) }); }
    }
    async function sendOne(ch, g, user, s, state) {
        if (ch === 'inapp') return sendInApp(g, user, s, state);
        const p = g[ch], t = now();
        if (p.status === 'sending') { await setPart(g, ch, { status: 'unknown', note: 'The server restarted while sending, so it was not repeated.' }); return; }
        if (!['pending', 'retry'].includes(p.status) || (p.nextAt && new Date(p.nextAt) > t)) return;
        const skip = note => setPart(g, ch, { status: 'skipped', note });
        const c = contactsOf(user, s);
        let to, go;
        if (ch === 'sms') {
            if (!s.smsOn) return skip('SMS is switched off.');
            if (!sendSms) return skip('SMS is not set up on the server.');
            if (user.settings && user.settings.promoSms === false) return skip('The user switched promotional SMS off.');
            to = c.phone; if (!to) return skip(c.unconfirmed ? 'OTP phone not confirmed by code.' : 'No OTP phone.');
            const body = smsBody(s.smsText, friendlyName(user)); if (!body) return skip('The SMS text is too long.');
            go = () => sendSms(to, body);
        } else {
            if (!s.emailOn) return skip('Email is switched off.');
            if (!sendEmail) return skip('Email is not set up on the server.');
            to = c.email; if (!to) return skip('No OTP email.');
            if (await Stop.findOne({ userKey: String(user._id) }).lean()) return skip('The user stopped birthday emails.');
            const n = pickDesign(g.xameId, g.year, readyDesigns(s)); if (!n) return skip('No birthday cards uploaded.');
            const mail = buildEmail(s, user, n); g.design = n;
            await Greeting.updateOne({ key: g.key }, { $set: { design: n } });
            go = () => sendEmail(Object.assign({ to }, mail), 'birthday-' + g.key.replace(/[^\w-]/g, '-'));
        }
        if (state.paused[ch]) return;
        const cap = ch === 'sms' ? s.maxSmsPerDay : s.maxEmailsPerDay;
        if (state.sent[ch] >= cap) { state.capped[ch] = cap; return; } // stays waiting; tomorrow's allowance cannot help, so staff are told today
        const contact = hash(to);
        if (await Greeting.findOne({ date: g.date, key: { $ne: g.key }, [ch + '.contact']: contact, [ch + '.status']: 'sent' }).lean()) return skip('Another account with the same contact was already greeted.');
        await setPart(g, ch, { status: 'sending', at: t, contact, shown: ch === 'sms' ? maskPhone(to) : maskEmail(to), attempts: (p.attempts || 0) + 1 });
        try {
            await go();
            state.sent[ch]++; await setPart(g, ch, { status: 'sent', at: now(), note: '' });
        } catch (e) {
            const kind = judge(e), msg = String((e && e.message) || e).slice(0, 160);
            if (kind === 'service') { state.paused[ch] = msg; await setPart(g, ch, { status: 'retry', attempts: p.attempts - 1, nextAt: new Date(now().getTime() + 30 * 60000), note: msg }); }
            else if (kind === 'person' || p.attempts >= 3) { state.failed++; await setPart(g, ch, { status: 'failed', note: msg }); }
            else await setPart(g, ch, { status: 'retry', nextAt: new Date(now().getTime() + 30 * 60000), note: msg });
        }
        await wait(ch === 'email' ? 250 : 120);
    }
    const dayStart = () => { const p = localParts(now(), 'Africa/Lagos'); return localTime(p.year, p.month, p.day, 0, 'Africa/Lagos'); };
    const sentToday = ch => Greeting.countDocuments({ [ch + '.at']: { $gte: dayStart() }, [ch + '.status']: 'sent' });

    // Step 2: send whatever is due. Runs every 10 minutes, so a restart or a short outage is caught up the same day.
    async function runOnce() {
        const s = await getSettings(), t = now();
        if (!s.enabled && !s.testUserIds.length) return { off: true };
        if (!s.plannedAt || t - new Date(s.plannedAt) > 3 * HOUR) await plan(s);
        const state = { sent: { sms: await sentToday('sms'), email: await sentToday('email') }, paused: {}, capped: {}, failed: 0 }, stopAt = Date.now() + 7 * 60000;
        const q = { open: true, dueAt: { $lte: t } };
        if (!s.enabled) q.xameId = { $in: s.testUserIds };
        let missed = 0, checked = 0;
        for await (const g of Greeting.find(q).sort({ dueAt: 1 }).lean().cursor()) {
            if (Date.now() > stopAt) break; checked++;
            for (const ch of WAYS) g[ch] = Object.assign({ status: 'pending', attempts: 0 }, g[ch]);
            const late = new Date(g.endAt) <= t, user = late ? null : await User.findOne({ xameId: g.xameId }).select(FIELDS).lean();
            if (!late && user && !user.suspended) {
                const d = greetingDate(user.dob, g.year);
                if (!d || d.y + '-' + two(d.m) + '-' + two(d.d) !== g.date) { for (const ch of WAYS) if (['pending', 'retry'].includes(g[ch].status)) await setPart(g, ch, { status: 'skipped', note: 'Date of birth changed.' }); }
                else for (const ch of WAYS) await sendOne(ch, g, user, s, state);
            } else for (const ch of WAYS) if (['pending', 'retry', 'sending'].includes(g[ch].status)) {
                if (late && g[ch].status !== 'sending') missed++;
                await setPart(g, ch, g[ch].status === 'sending' ? { status: 'unknown' } : { status: late ? 'missed' : 'skipped', note: late ? (g[ch].note || 'Not sent before 8 pm on the day.') : 'Account closed or suspended.' });
            }
            if (!WAYS.some(ch => ['pending', 'retry', 'sending'].includes(g[ch].status))) await Greeting.updateOne({ key: g.key }, { $set: { open: false } });
        }
        // One message a day to staff, only when they need to act
        const why = [];
        if (state.paused.sms) why.push('SMS is failing: ' + state.paused.sms); if (state.paused.email) why.push('Email is failing: ' + state.paused.email);
        if (state.capped.sms !== undefined) why.push('the daily limit of ' + state.capped.sms + ' SMS is used up'); if (state.capped.email !== undefined) why.push('the daily limit of ' + state.capped.email + ' emails is used up');
        if (missed) why.push(missed + ' greeting(s) could not go out in time');
        const today = dayStart().toISOString().slice(0, 10);
        if (why.length) {
            console.warn('XAMEPAGE_BIRTHDAYS_V1 ' + why.join('; '));
            if (s.alertedOn !== today) { await Setting.updateOne({ key: 'main' }, { $set: { alertedOn: today } }, { upsert: true }); alertStaff('Birthday greetings need attention: ' + why.join('; ') + '. See the Birthdays tab in the Admin Console.'); }
        }
        if (checked) console.log('XAMEPAGE_BIRTHDAYS_V1 checked=' + checked + ' smsToday=' + state.sent.sms + ' emailToday=' + state.sent.email + ' failed=' + state.failed + ' missed=' + missed);
        return state;
    }
    const runJob = () => withJobLock('xamepage_birthdays', 9 * 60000, 8 * 60000, runOnce).catch(e => console.error('XAMEPAGE_BIRTHDAYS_V1 job failed:', e.message));
    if (deps.startJob !== false) { setInterval(runJob, 10 * 60000).unref(); setTimeout(runJob, 90000).unref(); }

    // ---- public pages ----
    const page = (title, body) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + esc(title) + '</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;background:#101a27;color:#fff;font-family:system-ui,-apple-system,Roboto,Arial,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:16px;text-align:center}video{height:min(82vh,calc((100vw - 32px)*16/9));height:min(82dvh,calc((100vw - 32px)*16/9));aspect-ratio:9/16;max-width:100%;border-radius:18px;background:#000}button{font:600 17px/1 inherit;font-family:inherit;font-weight:600;font-size:17px;color:#fff;background:#007f86;border:0;border-radius:28px;padding:16px 32px;cursor:pointer}button:focus-visible{outline:3px solid #7df0f2;outline-offset:3px}p{margin:0;max-width:32em;line-height:1.5;color:#d5dee6}h1{margin:0;font-size:24px}</style></head><body>' + body + '</body></html>';
    app.get('/birthday/:n([1-5])', async (req, res) => {
        try {
            const s = await getSettings(), n = Number(req.params.n), m = s.media[n], d = DESIGNS.find(x => x.n === n);
            if (!m || !m.video) return res.status(404).send(page('Birthday card', '<h1>This card is not available</h1><p>Happy Birthday all the same, from everyone at XamePage.</p>'));
            res.setHeader('Cache-Control', 'public, max-age=300');
            res.send(page('Happy Birthday from ' + d.from, '<video id="v" src="' + esc(m.video) + '" playsinline controls preload="metadata" aria-label="' + esc(d.name + '. ' + d.line) + '"></video><button id="b" type="button">Play with music</button><script>var v=document.getElementById("v"),b=document.getElementById("b");b.onclick=function(){v.muted=false;v.currentTime=0;v.play()};v.onplay=function(){b.style.visibility="hidden"};v.onended=function(){b.textContent="Play again";b.style.visibility="visible"}</script>'));
        } catch (e) { res.status(500).send(page('Birthday card', '<h1>Please try again shortly</h1>')); }
    });
    const stopOk = req => {
        const u = String(req.query.u || ''), t = String(req.query.t || '');
        if (!/^[a-f0-9]{24}$/i.test(u) || !linkSecret()) return null;
        const want = Buffer.from(stopToken(u)), got = Buffer.from(t);
        return want.length === got.length && crypto.timingSafeEqual(want, got) ? u : null;
    };
    app.get('/birthday/stop', (req, res) => {
        if (!stopOk(req)) return res.status(400).send(page('Birthday emails', '<h1>This link is not valid</h1><p>Please open the link from your latest birthday email.</p>'));
        res.send(page('Birthday emails', '<h1>Stop birthday emails?</h1><p>Security codes and other account emails will still reach you.</p><form method="post"><button>Stop birthday emails</button></form>')); // a click is needed, because mail scanners open links
    });
    app.post('/birthday/stop', async (req, res) => {
        const u = stopOk(req);
        if (!u) return res.status(400).send(page('Birthday emails', '<h1>This link is not valid</h1>'));
        try { await Stop.updateOne({ userKey: u }, { $setOnInsert: { at: now() } }, { upsert: true }); res.send(page('Birthday emails', '<h1>Done</h1><p>You will not get birthday emails from us again.</p>')); }
        catch (e) { res.status(500).send(page('Birthday emails', '<h1>Please try again shortly</h1>')); }
    });

    // ---- Admin Console ----
    async function overview() {
        const s = await getSettings(), t = now(), ends = [], days = [];
        for (let k = 0; k < 7; k++) { const p = localParts(new Date(t.getTime() + k * DAY), 'Africa/Lagos'); const e = dobEndings(p.year, p.month, p.day); ends.push(...e); days.push({ date: p.year + '-' + two(p.month) + '-' + two(p.day), ends: e, count: 0, sms: 0, email: 0, app: 0 }); }
        const reach = { users: await User.countDocuments({ suspended: { $ne: true } }), push: await User.countDocuments({ suspended: { $ne: true }, fcmToken: { $gt: '' } }), sms: 0, email: 0, unconfirmed: 0 };
        for await (const u of User.find({ suspended: { $ne: true }, $or: [{ phone: { $gt: '' } }, { 'extraSecurity.phone': { $gt: '' } }, { 'extraSecurity.email': { $gt: '' } }] }).select(FIELDS).lean().cursor()) {
            const c = contactsOf(u, s); if (c.phone && !(u.settings && u.settings.promoSms === false)) reach.sms++; if (c.email) reach.email++; if (c.unconfirmed) reach.unconfirmed++;
        }
        for (const u of await User.find({ suspended: { $ne: true }, xameId: { $ne: TEAM_ID }, dob: { $regex: '^\\d{4}-(' + ends.join('|') + ')$' } }).select(FIELDS).lean()) {
            const day = days.find(d => d.ends.includes(String(u.dob).slice(5))); if (!day || !parseDob(u.dob, Number(day.date.slice(0, 4)))) continue;
            const c = contactsOf(u, s); day.count++; if (c.phone && !(u.settings && u.settings.promoSms === false)) day.sms++; if (c.email) day.email++; if (!appNote(u, Object.assign({}, s, { appOn: true }), u.dob)) day.app++;
        }
        const recent = (await Greeting.find({ dueAt: { $lte: t } }).sort({ dueAt: -1 }).limit(30).lean()).map(g => ({ xameId: g.xameId, date: g.date, sms: g.sms || {}, email: g.email || {}, inapp: g.inapp || {} }));
        const clean = Object.assign({}, s); delete clean.plannedAt; delete clean.alertedOn;
        return { success: true, settings: clean, designs: DESIGNS.map(d => ({ n: d.n, name: d.name, video: Boolean(s.media[d.n] && s.media[d.n].video), card: Boolean(s.media[d.n] && s.media[d.n].card) })),
            service: { app: Boolean(sendApp), sms: Boolean(sendSms), email: Boolean(sendEmail), emailFrom: Boolean(emailFromReady) }, reach, days: days.map(({ ends: _, ...d }) => d), today: { sms: await sentToday('sms'), email: await sentToday('email'), app: await sentToday('inapp') }, recent, page: base + '/birthday/' };
    }
    const guard = fn => async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { await fn(req, res); } catch (e) { console.error('XAMEPAGE_BIRTHDAYS_V1 admin:', e.message); if (!res.headersSent) res.status(500).json({ success: false, message: e.message }); } };
    const bad = (res, message) => res.status(400).json({ success: false, message });
    app.get('/api/admin/birthdays', guard(async (req, res) => res.json(await overview())));
    app.post('/api/admin/birthdays', guard(async (req, res) => {
        const b = req.body || {}, cur = await getSettings(), set = {};
        for (const k of ['enabled', 'smsOn', 'emailOn', 'includeUnconfirmed', 'appOn', 'appNewYear']) if (typeof b[k] === 'boolean') set[k] = b[k];
        for (const [k, lo, hi, what] of [['sendHour', 6, 18, 'The sending hour'], ['maxSmsPerDay', 0, 100000, 'The SMS limit'], ['maxEmailsPerDay', 0, 1000000, 'The email limit']]) if (b[k] !== undefined) {
            if (!Number.isInteger(b[k]) || b[k] < lo || b[k] > hi) return bad(res, what + ' must be a whole number from ' + lo + ' to ' + hi + '.'); set[k] = b[k];
        }
        if (b.testUserIds !== undefined) {
            if (!Array.isArray(b.testUserIds) || b.testUserIds.length > 50 || b.testUserIds.some(x => !/^\w{6,20}$/.test(String(x)))) return bad(res, 'Check the test accounts: up to 50 XameIDs separated by commas.');
            set.testUserIds = [...new Set(b.testUserIds.map(String))];
        }
        for (const [k, max, what] of [['smsText', 200, 'The SMS'], ['emailSubject', 120, 'The email subject'], ['emailMessage', 1200, 'The email message'], ['appText', 1200, 'The in-app message']]) if (b[k] !== undefined) {
            const v = String(b[k]).replace(/\r/g, '').trim(); if (!v || v.length > max || (k === 'emailSubject' && /\n/.test(v))) return bad(res, what + ' must have 1 to ' + max + ' characters.'); set[k] = v;
        }
        if (set.smsText !== undefined) { const sample = plain(fill(set.smsText, 'A'.repeat(20))); if (!GSM.test(sample)) return bad(res, 'Remove emojis and special symbols from the SMS. They double its price.'); if (sample.length > 160) return bad(res, 'The SMS is ' + (sample.length - 160) + ' characters too long. It must fit one SMS with a 20-letter name.'); }
        const next = Object.assign({}, cur, set);
        if (next.enabled && !next.smsOn && !next.emailOn && !next.appOn) return bad(res, 'Switch on at least one way to send first.');
        if (next.enabled && (next.emailOn || next.appOn) && !readyDesigns(next).length) return bad(res, 'Upload at least one birthday card first.');
        await Setting.updateOne({ key: 'main' }, { $set: Object.assign(set, { updatedAt: now() }), $unset: { plannedAt: 1 } }, { upsert: true });
        await adminLog(req, 'birthdays-settings', { enabled: next.enabled, smsOn: next.smsOn, emailOn: next.emailOn, appOn: next.appOn, maxSmsPerDay: next.maxSmsPerDay, maxEmailsPerDay: next.maxEmailsPerDay });
        res.json(await overview());
    }));
    const multer = deps.multer || require('multer');
    const files = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 10 } }).array('files', 10);
    app.post('/api/admin/birthdays/cards', (req, res) => {
        if (!verifyAdminSecret(req, res)) return; // checked before the files are read
        files(req, res, guardless(async () => {
            const done = [], refused = [];
            for (const f of req.files || []) {
                const m = /^(?:birthday[-_ ]?)?([1-5])[-_ ].*\.(mp4|gif)$/i.exec(f.originalname || ''), b = f.buffer;
                const kind = b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' ? 'mp4' : b.toString('latin1', 0, 4) === 'GIF8' ? 'gif' : '';
                if (!m || kind !== m[2].toLowerCase()) { refused.push(f.originalname); continue; }
                const url = await upload(b, 'birthday-' + m[1] + '.' + kind);
                await Setting.updateOne({ key: 'main' }, { $set: { ['media.' + m[1] + '.' + (kind === 'mp4' ? 'video' : 'card')]: url, updatedAt: now() } }, { upsert: true });
                done.push(f.originalname);
            }
            await adminLog(req, 'birthdays-cards', { saved: done.length });
            const o = await overview(); o.saved = done; o.refused = refused; res.json(o);
        }, res));
    });
    function guardless(fn, res) { return async err => { if (err) return bad(res, err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be under 15 MB.' : 'Upload failed: ' + err.message); try { await fn(); } catch (e) { console.error('XAMEPAGE_BIRTHDAYS_V1 cards:', e.message); res.status(500).json({ success: false, message: e.message }); } }; }
    // A test goes to one account now, whatever its birthday. It is not counted as this year's greeting.
    app.post('/api/admin/birthdays/test', guard(async (req, res) => {
        const id = String((req.body || {}).xameId || '').trim(), n = Number((req.body || {}).design) || 0, s = await getSettings(), out = {};
        const user = /^\w{6,20}$/.test(id) && await User.findOne({ xameId: id }).select(FIELDS).lean();
        if (!user) return bad(res, 'No user has that XameID.');
        const c = contactsOf(user, Object.assign({}, s, { includeUnconfirmed: true }));
        const tell = async (on, to, shown, fn) => { if (!on) return 'not asked for'; if (!to) return 'no contact saved'; try { await fn(); return 'sent to ' + shown; } catch (e) { return 'failed: ' + String(e.message || e).slice(0, 200); } };
        out.sms = !sendSms && req.body.sms ? 'SMS is not set up on the server' : await tell(req.body.sms === true, c.phone, maskPhone(c.phone), () => sendSms(c.phone, smsBody(s.smsText, friendlyName(user))));
        const ready = readyDesigns(s), pick = ready.includes(n) ? n : pickDesign(id, now().getUTCFullYear(), ready);
        out.email = !sendEmail && req.body.email ? 'Email is not set up on the server' : req.body.email && !pick ? 'upload the cards first' : await tell(req.body.email === true, c.email, maskEmail(c.email), () => sendEmail(Object.assign({ to: c.email }, buildEmail(s, user, pick)), 'birthday-test-' + crypto.randomUUID()));
        out.app = !req.body.app ? 'not asked for' : !sendApp ? 'In-app is not set up on the server' : !pick ? 'upload the cards first' : await appGo(user, s, pick, 'birthday-test-' + crypto.randomUUID()).then(how => 'sent. ' + how, e => 'failed: ' + String(e.message || e).slice(0, 200));
        await adminLog(req, 'birthdays-test', { xameId: id, sms: out.sms, email: out.email, app: out.app });
        res.json({ success: true, result: out });
    }));
    console.log('XAMEPAGE_BIRTHDAYS_V1 ready');
    return { runOnce, plan, getSettings, buildEmail };
};
Object.assign(module.exports, { friendlyName, smsBody, normPhone, zoneFor, localTime, greetingDate, pickDesign, dobEndings });
