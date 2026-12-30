// XAMEPAGE_SEASONS_V1: season greetings. Each user gets one private message from the official XamePage account, at the right
// local time, every year. The server works out the dates. Everything is set in the Admin Console, under Seasons.
'use strict';
const crypto = require('crypto');
const { friendlyName, normPhone, zoneFor, localTime } = require('./xamepage-birthdays');
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, TEAM_ID = '058000000001', lastHour = h => h < 20 ? 22 : 24;
const two = n => String(n).padStart(2, '0');
const COUNTRIES = { 234: 'Nigeria', 233: 'Ghana', 229: 'Benin', 237: 'Cameroon', 225: "Cote d'Ivoire", 221: 'Senegal', 228: 'Togo', 231: 'Liberia', 232: 'Sierra Leone', 220: 'Gambia', 254: 'Kenya', 255: 'Tanzania', 256: 'Uganda', 250: 'Rwanda',
    251: 'Ethiopia', 260: 'Zambia', 263: 'Zimbabwe', 27: 'South Africa', 20: 'Egypt', 212: 'Morocco', 1: 'USA and Canada', 44: 'United Kingdom', 353: 'Ireland', 33: 'France', 49: 'Germany', 39: 'Italy', 34: 'Spain', 31: 'Netherlands', 32: 'Belgium',
    41: 'Switzerland', 46: 'Sweden', 47: 'Norway', 45: 'Denmark', 351: 'Portugal', 90: 'Turkey', 380: 'Ukraine', 971: 'UAE', 966: 'Saudi Arabia', 974: 'Qatar', 965: 'Kuwait', 91: 'India', 92: 'Pakistan', 86: 'China', 81: 'Japan', 82: 'South Korea',
    65: 'Singapore', 60: 'Malaysia', 61: 'Australia', 55: 'Brazil', 52: 'Mexico' };
const FROM = '\n\nFrom all of us at XamePage, XamePay and XameTel.';
const B = (key, group, name, rule, text, more) => Object.assign({ key, group, name, rule, text: text + FROM, hour: 9, audience: 'all', codes: [] }, more);
const BUILT = [
    B('ramadan', 'Religious', 'Ramadan begins', { type: 'islamic', m: 9, d: 1 }, 'Ramadan Mubarak! 🌙\n\nTo everyone beginning the fast, may this month bring you peace, patience and blessings.'),
    B('eid-fitr', 'Religious', 'Eid al-Fitr', { type: 'islamic', m: 10, d: 1 }, 'Eid Mubarak! 🌙\n\nTo everyone celebrating, may your home be full of joy, good food and the people you love.'),
    B('good-friday', 'Religious', 'Good Friday', { type: 'easter', add: -2 }, 'Wishing you a peaceful and thoughtful Good Friday. 🕊️'),
    B('easter', 'Religious', 'Easter Sunday', { type: 'easter', add: 0 }, 'Happy Easter, {name}! 🌷\n\nMay this day bring you new hope, joy and time with the people you love.'),
    B('eid-adha', 'Religious', 'Eid al-Adha', { type: 'islamic', m: 12, d: 10 }, 'Eid Mubarak! 🌙\n\nTo everyone celebrating Eid al-Adha, may your sacrifices be accepted and your home be blessed.'),
    B('maulud', 'Religious', 'Eid al-Mawlid', { type: 'islamic', m: 3, d: 12 }, 'To everyone marking Eid al-Mawlid, we wish you peace, kindness and blessings. 🌙'),
    B('christmas', 'Religious', 'Christmas', { type: 'fixed', m: 12, d: 25 }, 'Merry Christmas, {name}! 🎄\n\nWherever your people are, stay close to them today.'),
    B('new-year', 'Social and national', 'New Year', { type: 'fixed', m: 1, d: 1 }, 'Happy New Year {year}, {name}! 🎆\n\nMay it bring you good health, good news and good people.', { hour: 0 }),
    B('valentine', 'Social and national', "Valentine's Day", { type: 'fixed', m: 2, d: 14 }, "Happy Valentine's Day, {name}! ❤️\n\nTell someone you love them today."),
    B('mothers-uk', 'Social and national', "Mother's Day (Nigeria, UK, Ireland)", { type: 'easter', add: -21 }, "Happy Mother's Day! 💐\n\nTo every mother, and everyone who has loved like one, thank you.", { audience: 'only', codes: ['234', '44', '353'] }),
    B('workers', 'Social and national', "Workers' Day", { type: 'fixed', m: 5, d: 1 }, "Happy Workers' Day, {name}! 💪\n\nThank you for all you do. We hope you get some rest today.", { audience: 'except', codes: ['1', '44', '353', '81', '61', '31', '45'] }),
    B('mothers', 'Social and national', "Mother's Day (other countries)", { type: 'nth', n: 2, dow: 0, m: 5 }, "Happy Mother's Day! 💐\n\nTo every mother, and everyone who has loved like one, thank you.", { audience: 'only', codes: ['1', '233', '254', '255', '256', '27', '260', '263', '49', '39', '31', '32', '41', '91', '61', '65', '60', '55', '81', '86', '90', '380'] }),
    B('children', 'Social and national', "Children's Day (Nigeria)", { type: 'fixed', m: 5, d: 27 }, "Happy Children's Day! 🎈\n\nTo every child, and the child in all of us, have a joyful day.", { audience: 'only', codes: ['234'] }),
    B('democracy', 'Social and national', 'Democracy Day (Nigeria)', { type: 'fixed', m: 6, d: 12 }, 'Happy Democracy Day, {name}! 🇳🇬\n\nEvery voice matters.', { audience: 'only', codes: ['234'] }),
    B('fathers', 'Social and national', "Father's Day", { type: 'nth', n: 3, dow: 0, m: 6 }, "Happy Father's Day! 👔\n\nTo every father, and everyone who has stood in for one, thank you.", { audience: 'except', codes: ['49', '39', '34', '351', '61', '55', '46', '47', '45', '32', '20', '971', '966', '974', '965', '82', '212'] }),
    B('independence', 'Social and national', 'Independence Day (Nigeria)', { type: 'fixed', m: 10, d: 1 }, 'Happy Independence Day, {name}! 🇳🇬\n\nProud of where we come from, and of where we are going.', { audience: 'only', codes: ['234'] }),
    B('thank-you', 'Social and national', 'Thank you for this year', { type: 'fixed', m: 12, d: 31 }, 'Thank you for this year, {name}. 🌅\n\nPeace and good health to you and yours.')
];

// ---- dates (exported for tests). A date is text, such as 2027-03-28 ----
const ymd = d => d.getUTCFullYear() + '-' + two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate());
const utc = s => new Date(s + 'T00:00:00Z');
const plus = (s, n) => ymd(new Date(+utc(s) + n * DAY));
const realDate = s => /^\d{4}-\d\d-\d\d$/.test(String(s || '')) && !isNaN(utc(s)) && ymd(utc(s)) === s;
const nice = s => utc(s).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
function easter(y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = b >> 2, e = b % 4, g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30, i = c >> 2, k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 19 * l) / 433), mo = Math.floor((h + l - 7 * m + 90) / 25);
    return y + '-' + two(mo) + '-' + two((h + l - 7 * m + 33 * mo + 19) % 32);
}
const moonYears = new Map();
function moonDays(y) { // every day of this year with its date in the Umm al-Qura calendar, kept because it never changes
    if (!moonYears.has(y)) {
        const f = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });
        if (f.resolvedOptions().calendar !== 'islamic-umalqura') throw new Error('This server cannot work out the Islamic calendar.');
        const out = [];
        for (let d = Date.UTC(y, 0, 1); d < Date.UTC(y + 1, 0, 1); d += DAY) { const o = {}; for (const p of f.formatToParts(d)) o[p.type] = parseInt(p.value, 10); out.push({ date: ymd(new Date(d)), y: o.year, m: o.month, d: o.day }); }
        moonYears.set(y, out);
    }
    return moonYears.get(y);
}
// The times a season falls in this year. "occ" names one of them, so a greeting can never be repeated for it.
function daysIn(rule, y) {
    const one = date => [{ occ: 'y' + y, date }];
    if (rule.type === 'fixed') return one(rule.m === 2 && rule.d === 29 && !realDate(y + '-02-29') ? y + '-02-28' : y + '-' + two(rule.m) + '-' + two(rule.d));
    if (rule.type === 'easter') return one(plus(easter(y), rule.add));
    if (rule.type === 'nth') {
        const first = new Date(Date.UTC(y, rule.m - 1, 1)), start = 1 + (rule.dow - first.getUTCDay() + 7) % 7, len = new Date(Date.UTC(y, rule.m, 0)).getUTCDate();
        const d = rule.n === 5 ? start + 7 * Math.floor((len - start) / 7) : start + 7 * (rule.n - 1);
        return one(y + '-' + two(rule.m) + '-' + two(d));
    }
    if (rule.type === 'islamic') return moonDays(y).filter(x => x.m === rule.m && x.d === rule.d).map(x => ({ occ: 'h' + x.y, date: x.date, moon: true }));
    if (rule.type === 'once') return rule.date.startsWith(y + '-') ? [{ occ: 'once', date: rule.date }] : [];
    return [];
}
// Moon dates are only certain once somebody confirms them. Without an answer the greeting waits one more day, so it is not early.
function occurrences(s, from, to) {
    const out = [];
    for (let y = Number(from.slice(0, 4)) - 1; y <= Number(to.slice(0, 4)) + 1; y++) for (const o of daysIn(s.rule, y)) {
        const said = o.moon ? (s.confirmed || {})[o.occ] : null, date = o.moon ? said || plus(o.date, 1) : o.date;
        if (date >= from && date <= to) out.push({ occ: o.occ, date, moon: Boolean(o.moon), expected: o.date, confirmed: Boolean(said) });
    }
    return out.sort((a, b) => a.date < b.date ? -1 : 1);
}
const fill = (t, name, year) => (name ? t.replace(/\{name\}/g, () => name) : t.replace(/,?\s*\{name\}/g, '')).replace(/\{year\}/g, year);
// A file with a year in its name is only used for that year. The rest take turns, one each year.
function pickMedia(media, year) {
    const own = media.filter(m => m.year === year), any = media.filter(m => !m.year), list = own.length ? own : any;
    return list.length ? list[year % list.length] : null;
}
function fits(s, user, testers) {
    if (s.audience === 'test') return testers.includes(user.xameId);
    if (s.audience === 'all') return true;
    const p = normPhone(user.extraSecurity && user.extraSecurity.phone) || normPhone(user.phone), hit = Boolean(p) && s.codes.some(c => p.startsWith('+' + c));
    return s.audience === 'only' ? hit : !hit;
}

module.exports = function installSeasons(deps) {
    const { app, mongoose, User, sendApp, upload, verifyAdminSecret, withJobLock, alertStaff, adminLog, linkSecret } = deps;
    const base = String(deps.publicUrl || 'https://app.xamepage.com').replace(/\/+$/, ''), now = deps.now || (() => new Date());
    const S = mongoose.Schema, opt = { versionKey: false, minimize: false };
    const Season = mongoose.model('XamePageSeason', new S({ key: { type: String, required: true, unique: true }, custom: Boolean, name: String, rule: S.Types.Mixed, text: String, hour: Number, audience: String, codes: { type: [String], default: undefined },
        enabled: Boolean, media: { type: [S.Types.Mixed], default: undefined }, confirmed: S.Types.Mixed, askedOn: String, updatedAt: Date }, opt));
    const greetSchema = new S({ key: { type: String, required: true, unique: true }, season: String, occ: String, run: { type: String, index: true }, xameId: String, date: String, dueAt: Date, endAt: Date,
        status: { type: String, default: 'pending' }, attempts: { type: Number, default: 0 }, at: Date, nextAt: Date, note: String, expireAt: { type: Date, index: { expireAfterSeconds: 0 } } }, opt);
    greetSchema.index({ status: 1, dueAt: 1 }); greetSchema.index({ season: 1, status: 1 });
    const Greeting = mongoose.model('XamePageSeasonGreeting', greetSchema);
    const Run = mongoose.model('XamePageSeasonRun', new S({ key: { type: String, required: true, unique: true }, season: String, name: String, date: String, lastEnd: Date, reported: { type: Boolean, default: false } }, opt));
    const Setting = mongoose.model('XamePageSeasonSetting', new S({ key: { type: String, required: true, unique: true }, testUserIds: { type: [String], default: undefined }, plannedAt: Date }, opt));
    const Stop = mongoose.model('XamePageSeasonStop', new S({ xameId: { type: String, required: true, unique: true }, at: { type: Date, default: Date.now } }, opt));
    const FIELDS = 'xameId firstName phone extraSecurity.phone suspended fcmToken blockedUsers';

    const settings = async () => { const s = (await Setting.findOne({ key: 'main' }).lean()) || {}; return { testUserIds: s.testUserIds || [], plannedAt: s.plannedAt || null }; };
    function join(b, d) { // what the console saved, on top of the built-in values
        const s = Object.assign({ hour: 9, audience: 'all', codes: [], text: '', group: 'Your own', custom: !b }, b, { enabled: false, media: [], confirmed: {} });
        for (const k of ['text', 'hour', 'audience', 'codes', 'enabled', 'media', 'confirmed', 'askedOn'].concat(b ? [] : ['key', 'name', 'rule'])) if (d && d[k] !== undefined && d[k] !== null) s[k] = d[k];
        return s;
    }
    async function all() {
        const rows = await Season.find({}).lean(), by = new Map(rows.map(r => [r.key, r]));
        return BUILT.map(b => join(b, by.get(b.key))).concat(rows.filter(r => r.custom && r.rule).map(r => join(null, r)));
    }
    const lagosDay = () => ymd(new Date(+now() + HOUR)); // Nigeria is one hour ahead of UTC all year
    const replan = async key => { await Greeting.deleteMany({ season: key, status: { $in: ['pending', 'retry', 'skipped'] } }); await Setting.updateOne({ key: 'main' }, { $unset: { plannedAt: 1 } }, { upsert: true }); };

    // Step 1: one row for each user, up to two days ahead. Repeating it is harmless, because the key is the same each time.
    async function plan(list, testers) {
        const t = now(), from = ymd(new Date(+t - 2 * DAY)), to = ymd(new Date(+t + 3 * DAY)), due = [], ends = new Map();
        for (const s of list) if (s.enabled) for (const o of occurrences(s, from, to)) due.push({ s, o, run: s.key + ':' + o.occ });
        if (due.length) {
            const stopped = new Set((await Stop.find({}).select('xameId').lean()).map(x => x.xameId));
            let ops = [];
            const flush = async () => { if (ops.length) await Greeting.bulkWrite(ops, { ordered: false }); ops = []; };
            for await (const u of User.find({ suspended: { $ne: true } }).select(FIELDS).lean().cursor()) {
                if (u.xameId === TEAM_ID || stopped.has(u.xameId) || (u.blockedUsers || []).includes(TEAM_ID)) continue;
                const tz = zoneFor((u.extraSecurity && normPhone(u.extraSecurity.phone)) || u.phone);
                for (const { s, o, run } of due) {
                    if (!fits(s, u, testers)) continue;
                    const [y, m, d] = o.date.split('-').map(Number), dueAt = localTime(y, m, d, s.hour, tz), endAt = localTime(y, m, d, lastHour(s.hour), tz);
                    if (endAt <= t || dueAt - t > 2 * DAY) continue;
                    if (!(ends.get(run) >= endAt)) ends.set(run, endAt);
                    ops.push({ updateOne: { filter: { key: run + ':' + u.xameId }, update: { $setOnInsert: { season: s.key, occ: o.occ, run, xameId: u.xameId, date: o.date, dueAt, endAt, status: 'pending', attempts: 0, expireAt: new Date(+t + 400 * DAY) } }, upsert: true } });
                }
                if (ops.length >= 500) await flush();
            }
            await flush();
            for (const { s, o, run } of due) if (ends.has(run)) await Run.updateOne({ key: run }, { $set: { season: s.key, name: s.name, date: o.date }, $max: { lastEnd: ends.get(run) }, $setOnInsert: { reported: false } }, { upsert: true });
        }
        await Setting.updateOne({ key: 'main' }, { $set: { plannedAt: t } }, { upsert: true });
    }

    const token = id => crypto.createHmac('sha256', String(linkSecret() || '')).update('season-stop:' + id).digest('hex').slice(0, 20);
    const stopLink = id => linkSecret() ? '\n\nTurn season greetings off: ' + base + '/greetings/' + id + '/' + token(id) : '';
    function send(s, user, date, id) {
        const year = Number(date.slice(0, 4)), m = pickMedia(s.media, year);
        return sendApp({ user, id, text: fill(s.text, friendlyName(user), year) + stopLink(user.xameId), media: m ? m.url : '', mime: m ? m.type : '' });
    }

    // Step 2: send what is due, 20 at a time. A row is claimed before it is sent, and the message id is fixed, so a restart cannot make a second copy.
    async function sendDue(list) {
        const by = new Map(list.map(s => [s.key, s])), stopAt = Date.now() + 7 * MIN, done = { sent: 0, failed: 0 };
        while (Date.now() < stopAt) {
            const t = now(), stuck = new Date(+t - 15 * MIN);
            const ready = { dueAt: { $lte: t }, $or: [{ status: 'pending' }, { status: 'retry', nextAt: { $lte: t } }, { status: 'sending', at: { $lte: stuck } }] };
            const rows = await Greeting.find(ready).sort({ dueAt: 1 }).limit(20).lean();
            if (!rows.length) break;
            await Promise.all(rows.map(async g => {
                const put = v => Greeting.updateOne({ key: g.key }, { $set: v }), s = by.get(g.season);
                const claim = await Greeting.updateOne({ key: g.key, status: g.status, attempts: g.attempts || 0 }, { $set: { status: 'sending', at: t }, $inc: { attempts: 1 } });
                if (claim.modifiedCount !== 1) return;
                try {
                    if (!s || !s.enabled) return await put({ status: 'skipped', note: 'Switched off.' });
                    if (new Date(g.endAt) <= t) return await put({ status: 'missed', note: 'Not sent in time on the day.' });
                    const u = await User.findOne({ xameId: g.xameId }).select(FIELDS).lean();
                    if (!u || u.suspended) return await put({ status: 'skipped', note: 'Account closed or suspended.' });
                    if ((u.blockedUsers || []).includes(TEAM_ID) || await Stop.findOne({ xameId: g.xameId }).lean()) return await put({ status: 'skipped', note: 'The user does not want these messages.' });
                    const how = await send(s, u, g.date, 'season-' + g.key.replace(/[^\w-]/g, '-'));
                    await put({ status: 'sent', at: now(), note: String(how || '') }); done.sent++;
                } catch (e) {
                    const last = (g.attempts || 0) >= 2; if (last) done.failed++;
                    await put({ status: last ? 'failed' : 'retry', nextAt: new Date(+now() + 10 * MIN), note: String((e && e.message) || e).slice(0, 160) });
                }
            }));
        }
        if (done.sent || done.failed) console.log('XAMEPAGE_SEASONS_V1 sent=' + done.sent + ' failed=' + done.failed);
    }
    const counts = async run => { const c = {}; for (const k of ['sent', 'failed', 'missed', 'skipped', 'pending', 'retry', 'sending']) c[k] = await Greeting.countDocuments({ run, status: k }); return c; };

    // Step 3: staff hear about a moon date that needs an answer, and about the result once the day has ended everywhere.
    async function tellStaff(list) {
        const today = lagosDay(), hour = new Date(+now() + HOUR).getUTCHours();
        if (hour < 8 || hour > 20) return; // not in the night
        for (const s of list) if (s.enabled && s.rule.type === 'islamic' && s.askedOn !== today) {
            const o = occurrences(s, today, plus(today, 4)).find(x => !x.confirmed && today <= x.expected && plus(today, 3) >= x.expected);
            if (!o) continue;
            const mine = await Season.updateOne({ key: s.key, askedOn: { $ne: today } }, { $set: { askedOn: today } });
            if (mine.modifiedCount === 1) alertStaff(s.name + ' is expected on ' + nice(o.expected) + '. Confirm the date in Admin Console, Seasons. With no answer the greeting goes out on ' + nice(o.date) + '.');
        }
        for (const r of await Run.find({ reported: false, lastEnd: { $lte: now() } }).lean()) {
            const mine = await Run.updateOne({ key: r.key, reported: false }, { $set: { reported: true } });
            if (mine.modifiedCount !== 1) continue;
            const c = await counts(r.key), bad = c.failed + c.missed;
            alertStaff(r.name + ': ' + c.sent + ' users greeted' + (bad ? ', ' + bad + ' not reached. See Seasons in the Admin Console.' : '.'));
        }
    }
    async function runOnce() {
        const list = await all(), cfg = await settings();
        if (list.some(s => s.enabled) && (!cfg.plannedAt || now() - new Date(cfg.plannedAt) > 30 * MIN)) await plan(list, cfg.testUserIds);
        await sendDue(list); await tellStaff(list);
    }
    if (deps.startJob !== false) setInterval(() => withJobLock('xamepage_seasons', 9 * MIN, 0, runOnce).catch(e => console.error('XAMEPAGE_SEASONS_V1 job:', e.message)), 30000).unref();

    // ---- the page behind "Turn season greetings off". It asks first, because some phones open links by themselves ----
    const page = (title, body) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + title + '</title><style>body{margin:0;min-height:100vh;background:#101a27;color:#fff;font:17px/1.6 system-ui,Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box}h1{font-size:24px;line-height:1.3}button{font:600 17px system-ui,Roboto,Arial,sans-serif;padding:14px 26px;border:0;border-radius:28px;background:#00b0a0;color:#06231f}</style></head><body><main>' + body + '</main></body></html>';
    const known = req => {
        const want = Buffer.from(token(req.params.id)), got = Buffer.from(String(req.params.t));
        return Boolean(linkSecret()) && want.length === got.length && crypto.timingSafeEqual(want, got);
    };
    const view = (res, off) => res.send(page('Season greetings', '<h1>Season greetings are ' + (off ? 'off' : 'on') + '</h1><p>' + (off ? 'You will not get them from us. Your chats and other messages are not affected.' : 'You get a short message on days such as New Year and Eid.') + '</p><form method="post"><input type="hidden" name="off" value="' + (off ? '0' : '1') + '"><button>Turn them ' + (off ? 'on' : 'off') + '</button></form>'));
    const pub = fn => async (req, res) => { res.setHeader('Cache-Control', 'no-store'); if (!known(req)) return res.status(400).send(page('Season greetings', '<h1>This link is not valid</h1><p>Please open the link from your latest greeting.</p>')); try { await fn(req, res); } catch (e) { res.status(500).send(page('Season greetings', '<h1>Please try again shortly</h1>')); } };
    app.get('/greetings/:id(\\d{12})/:t([a-f0-9]{20})', pub(async (req, res) => view(res, Boolean(await Stop.findOne({ xameId: req.params.id }).lean()))));
    app.post('/greetings/:id(\\d{12})/:t([a-f0-9]{20})', pub(async (req, res) => {
        const off = String((req.body || {}).off) !== '0', xameId = req.params.id;
        if (off) await Stop.updateOne({ xameId }, { $setOnInsert: { at: now() } }, { upsert: true }); else await Stop.deleteOne({ xameId });
        view(res, off);
    }));

    // ---- Admin Console ----
    async function overview() {
        const list = await all(), cfg = await settings(), today = lagosDay(), reach = list.map(() => 0);
        let users = 0, noPhone = 0;
        const stopped = new Set((await Stop.find({}).select('xameId').lean()).map(x => x.xameId));
        for await (const u of User.find({ suspended: { $ne: true } }).select(FIELDS).lean().cursor()) {
            if (u.xameId === TEAM_ID) continue;
            users++; if (!normPhone(u.extraSecurity && u.extraSecurity.phone) && !normPhone(u.phone)) noPhone++;
            if (stopped.has(u.xameId) || (u.blockedUsers || []).includes(TEAM_ID)) continue;
            list.forEach((s, i) => { if (fits(s, u, cfg.testUserIds)) reach[i]++; });
        }
        const seasons = list.map((s, i) => {
            const o = occurrences(s, today, plus(today, 800))[0], m = o && pickMedia(s.media, Number(o.date.slice(0, 4)));
            const ask = o && o.moon && plus(today, 30) >= o.expected ? { occ: o.occ, chosen: o.confirmed ? o.date : '', days: [o.expected, plus(o.expected, 1)].map(d => ({ date: d, label: nice(d) })) } : null;
            return { key: s.key, group: s.group, name: s.name, custom: s.custom, rule: s.rule, text: s.text, hour: s.hour, audience: s.audience, codes: s.codes, enabled: s.enabled, media: s.media.map(x => ({ id: x.id, name: x.name, type: x.type, year: x.year || 0 })), reach: reach[i],
                next: o ? { date: o.date, label: nice(o.moon && !o.confirmed ? o.expected : o.date), about: o.moon && !o.confirmed, media: m ? m.name : '' } : null, ask };
        });
        const recent = [];
        for (const r of await Run.find({}).sort({ lastEnd: -1 }).limit(12).lean()) recent.push({ name: r.name, date: nice(r.date), counts: await counts(r.key) });
        return { success: true, seasons, countries: Object.entries(COUNTRIES).map(([code, name]) => ({ code, name })).sort((a, b) => a.name < b.name ? -1 : 1), testUserIds: cfg.testUserIds, users, noPhone, stopped: stopped.size, recent };
    }
    const guard = fn => async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { await fn(req, res); } catch (e) { console.error('XAMEPAGE_SEASONS_V1 admin:', e.message); if (!res.headersSent) res.status(500).json({ success: false, message: 'That did not work: ' + e.message }); } };
    const bad = (res, message) => res.status(400).json({ success: false, message });
    const find = async key => (await all()).find(s => s.key === String(key || ''));
    const whole = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    function readRule(r) {
        r = r || {};
        if (r.type === 'fixed' && whole(r.m, 1, 12) && whole(r.d, 1, 31) && realDate('2028-' + two(r.m) + '-' + two(r.d))) return { type: 'fixed', m: r.m, d: r.d };
        if (r.type === 'nth' && whole(r.n, 1, 5) && whole(r.dow, 0, 6) && whole(r.m, 1, 12)) return { type: 'nth', n: r.n, dow: r.dow, m: r.m };
        if (r.type === 'once' && realDate(r.date)) return { type: 'once', date: r.date };
        return null;
    }
    app.get('/api/admin/seasons', guard(async (req, res) => res.json(await overview())));
    app.post('/api/admin/seasons/save', guard(async (req, res) => {
        const b = req.body || {}, old = b.key ? await find(b.key) : null, set = { updatedAt: now() };
        if (b.key && !old) return bad(res, 'That season was not found. Tap Load again.');
        const mine = !old || old.custom;
        if (mine) {
            set.name = String(b.name || '').replace(/\s+/g, ' ').trim(); set.rule = readRule(b.rule); set.custom = true;
            if (!set.name || set.name.length > 60) return bad(res, 'The name must have 1 to 60 characters.');
            if (!set.rule) return bad(res, 'Choose a real date.');
            if (!old && (await Season.countDocuments({ custom: true })) >= 100) return bad(res, 'You already have 100 seasons of your own. Delete one first.');
        }
        set.text = String(b.text || '').replace(/\r/g, '').trim();
        if (!set.text || set.text.length > 1200) return bad(res, 'The message must have 1 to 1,200 characters.');
        if (!whole(b.hour, 0, 23)) return bad(res, 'Choose a time from the list.');
        if (!['all', 'only', 'except', 'test'].includes(b.audience)) return bad(res, 'Choose who gets it.');
        set.hour = b.hour; set.audience = b.audience; set.codes = [...new Set((Array.isArray(b.codes) ? b.codes : []).map(String))].filter(c => COUNTRIES[c]); set.enabled = b.enabled === true;
        if (['only', 'except'].includes(set.audience) && !set.codes.length) return bad(res, 'Choose at least one country.');
        if (set.audience === 'test' && set.enabled && !(await settings()).testUserIds.length) return bad(res, 'Save your test accounts first.');
        const next = Object.assign({}, old || { confirmed: {} }, set);
        if (set.enabled && !occurrences(next, lagosDay(), plus(lagosDay(), 800)).length) return bad(res, 'That date has already passed.');
        const key = old ? old.key : 'own-' + crypto.randomBytes(6).toString('hex');
        await Season.updateOne({ key }, { $set: set }, { upsert: true }); await replan(key);
        await adminLog(req, 'seasons-save', { key, name: next.name, enabled: set.enabled, audience: set.audience });
        const o = await overview(); o.key = key; res.json(o);
    }));
    app.post('/api/admin/seasons/confirm', guard(async (req, res) => {
        const b = req.body || {}, s = await find(b.key), o = s && s.rule.type === 'islamic' && occurrences(s, plus(lagosDay(), -1), plus(lagosDay(), 40)).find(x => x.occ === b.occ);
        if (!o || ![o.expected, plus(o.expected, 1)].includes(b.date)) return bad(res, 'That date is not one of the choices. Tap Load again.');
        if (b.date < lagosDay()) return bad(res, 'That day has already passed.');
        if (await Greeting.countDocuments({ run: s.key + ':' + o.occ, status: { $in: ['sent', 'sending'] } })) return bad(res, 'The greeting has already started going out.');
        await Season.updateOne({ key: s.key }, { $set: { ['confirmed.' + o.occ]: b.date } }, { upsert: true }); await replan(s.key);
        await adminLog(req, 'seasons-confirm', { key: s.key, date: b.date }); res.json(await overview());
    }));
    app.post('/api/admin/seasons/testers', guard(async (req, res) => {
        const ids = (req.body || {}).testUserIds;
        if (!Array.isArray(ids) || ids.length > 50 || ids.some(x => !/^\d{12}$/.test(String(x)))) return bad(res, 'Check the test accounts: up to 50 XameIDs, separated by commas.');
        await Setting.updateOne({ key: 'main' }, { $set: { testUserIds: [...new Set(ids.map(String))] }, $unset: { plannedAt: 1 } }, { upsert: true });
        for (const s of await all()) if (s.audience === 'test') await replan(s.key);
        await adminLog(req, 'seasons-testers', { count: ids.length }); res.json(await overview());
    }));
    app.post('/api/admin/seasons/delete', guard(async (req, res) => {
        const s = await find((req.body || {}).key);
        if (!s || !s.custom) return bad(res, 'Only a season you created can be deleted. Switch the others off.');
        await Season.deleteOne({ key: s.key, custom: true }); await replan(s.key);
        await adminLog(req, 'seasons-delete', { key: s.key, name: s.name }); res.json(await overview());
    }));
    app.post('/api/admin/seasons/test', guard(async (req, res) => {
        const id = String((req.body || {}).xameId || '').trim(), s = await find((req.body || {}).key), u = /^\d{12}$/.test(id) && await User.findOne({ xameId: id }).select(FIELDS).lean();
        if (!s) return bad(res, 'Save this season first.'); if (!u) return bad(res, 'No user has that XameID.');
        const o = occurrences(s, lagosDay(), plus(lagosDay(), 800))[0], how = await send(s, u, o ? o.date : lagosDay(), 'season-test-' + crypto.randomUUID());
        await adminLog(req, 'seasons-test', { key: s.key, xameId: id }); res.json({ success: true, message: 'Test sent to ' + id + ' only. ' + how });
    }));
    // ---- videos and pictures ----
    function kindOf(b) {
        if (b.length < 16) return null;
        if (b.toString('latin1', 4, 8) === 'ftyp') return ['mp4', 'video/mp4'];
        if (b[0] === 0xff && b[1] === 0xd8) return ['jpg', 'image/jpeg'];
        if (b.toString('latin1', 1, 4) === 'PNG') return ['png', 'image/png'];
        if (b.toString('latin1', 0, 4) === 'GIF8') return ['gif', 'image/gif'];
        return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? ['webp', 'image/webp'] : null;
    }
    const multer = deps.multer || require('multer');
    const one = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 1 } }).single('file');
    app.post('/api/admin/seasons/media', (req, res) => {
        if (!verifyAdminSecret(req, res)) return; // checked before the file is read
        one(req, res, async err => {
            try {
                if (err) return bad(res, err.code === 'LIMIT_FILE_SIZE' ? 'The file must be under 30 MB.' : 'Upload failed: ' + err.message);
                const s = await find((req.body || {}).key), f = req.file, kind = f && kindOf(f.buffer);
                if (!s) return bad(res, 'Save this season first, then add the video.'); if (!kind) return bad(res, 'Choose an MP4 video or a JPG, PNG, GIF or WebP picture.');
                if (s.media.length >= 10) return bad(res, 'A season can have up to 10 files. Remove one first.');
                const id = crypto.randomBytes(6).toString('hex'), url = await upload(f.buffer, 'season-' + s.key + '-' + id + '.' + kind[0], kind[1]), name = String(f.originalname || 'file').slice(0, 100), y = /(?:^|\D)(20\d\d)(?:\D|$)/.exec(name);
                if (!/^https:\/\//.test(String(url))) throw new Error('the file store gave no link');
                await Season.updateOne({ key: s.key }, { $push: { media: { id, url, type: kind[1], name, year: y ? Number(y[1]) : 0 } } }, { upsert: true });
                await adminLog(req, 'seasons-media', { key: s.key, name }); res.json(await overview());
            } catch (e) { console.error('XAMEPAGE_SEASONS_V1 media:', e.message); if (!res.headersSent) res.status(500).json({ success: false, message: 'Upload failed: ' + e.message }); }
        });
    });
    app.post('/api/admin/seasons/media/remove', guard(async (req, res) => {
        const b = req.body || {}; await Season.updateOne({ key: String(b.key || '') }, { $pull: { media: { id: String(b.id || '') } } });
        await adminLog(req, 'seasons-media-remove', { key: String(b.key || '') }); res.json(await overview());
    }));
    console.log('XAMEPAGE_SEASONS_V1 ready');
    return { runOnce, overview };
};
Object.assign(module.exports, { easter, daysIn, occurrences, fill, pickMedia, fits, BUILT, COUNTRIES });
