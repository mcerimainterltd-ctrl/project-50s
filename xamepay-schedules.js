// XAMEPAY_SCHEDULES_V1: scheduled payments. One person or many, a fixed amount or a percentage of the wallet, to XamePay users or Nigerian banks.
// Each due date is paid in ONE database transaction: the run record, every ledger entry, the debit and the XamePay credits are saved together or not at all.
// The run record is unique per schedule and date, so a date can never be paid twice. Banks are contacted only after that is saved, and each bank payment is sent once.
'use strict';
const crypto = require('crypto');
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, CUR = 'NGN', NGN = { $in: [CUR, '', null] };
const CADENCES = ['once', 'daily', 'weekly', 'monthly'];
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100, down = n => Math.floor(Number(n) * 100 + 1e-6) / 100;
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
// Lagos is UTC+1 all year. Payments are due at 8:00 am, before the 9:00 am Kolo and group savings.
const lagos = d => new Date(new Date(d).getTime() + HOUR), dayText = d => lagos(d).toISOString().slice(0, 10);
const dayEnd = d => new Date(Date.parse(dayText(d) + 'T00:00:00Z') + DAY - HOUR);
const nice = d => new Date(d).toLocaleDateString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short' });
function dueAt(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text || ''))) return null;
    const d = new Date(text + 'T07:00:00Z');
    return !isNaN(d) && d.toISOString().slice(0, 10) === text ? d : null;
}
// Monthly keeps the chosen day: the 31st becomes the last day of a shorter month, then goes back to the 31st.
function nextDue(from, cadence, anchorDay) {
    const d = lagos(from), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
    if (cadence === 'daily') return new Date(Date.UTC(y, m, day + 1, 7));
    if (cadence === 'weekly') return new Date(Date.UTC(y, m, day + 7, 7));
    if (cadence === 'monthly') return new Date(Date.UTC(y, m + 1, Math.min(anchorDay || day, new Date(Date.UTC(y, m + 2, 0)).getUTCDate()), 7));
    return null;
}
// Same bank fees as POST /api/wallet/send-bank in server.js. Change both together.
const bankFee = a => a <= 5000 ? 15 : a <= 50000 ? 40 : 75;

// Works out who gets what. Fixed amounts come first. Every percentage uses the balance at the start, so the order of names changes nothing.
function plan(people, balance, keep, o) {
    const feeOf = (p, a) => p.kind === 'bank' ? bankFee(a) : money(a * o.serviceFee);
    const items = people.map((p, n) => ({ n, amount: 0, fee: 0, skip: p.bad || '' }));
    let fixed = 0, hasFixed = false;
    people.forEach((p, n) => { if (p.type !== 'fixed' || p.bad) return; hasFixed = true; items[n].amount = money(p.value); items[n].fee = feeOf(p, items[n].amount); fixed = money(fixed + items[n].amount + items[n].fee); });
    const left = money(balance - fixed - keep);
    if (hasFixed && left < 0) return { ok: false, need: money(fixed + keep), items, total: 0, reduced: false };
    const share = [];
    people.forEach((p, n) => { if (p.type === 'percent' && !p.bad) share.push({ p, n, want: Math.min(down(Math.max(0, balance) * p.value / 100), p.max || Infinity) }); });
    const at = s => share.map(x => { const a = down(x.want * s); return a >= o.minAmount ? { n: x.n, a, f: feeOf(x.p, a) } : { n: x.n, a: 0, f: 0 }; });
    const cost = l => money(l.reduce((t, x) => t + x.a + x.f, 0));
    let got = at(1), reduced = false;
    if (cost(got) > Math.max(0, left)) { // not enough for every share and its fee: all shares shrink equally
        reduced = true;
        let lo = 0, hi = 1;
        for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (cost(at(mid)) <= Math.max(0, left)) lo = mid; else hi = mid; }
        got = at(lo);
    }
    for (const g of got) { items[g.n].amount = g.a; items[g.n].fee = g.f; if (!g.a) items[g.n].skip = 'The share was below ' + naira(o.minAmount) + '.'; }
    const total = money(items.reduce((t, x) => t + x.amount + x.fee, 0)), usable = people.some(p => !p.bad);
    // Percentages only, and nothing could be shared: too little money, like a fixed amount that does not fit
    if (usable && !total) return { ok: false, need: null, items, total: 0, reduced: false };
    return { ok: true, items, total, reduced };
}

module.exports = function installSchedules(deps) {
    const { app, mongoose, Wallet, Ledger, platformWalletId, serviceFee, requireWalletSessionOwner, verifyAdminSecret, convertCheckPin, withJobLock, transition, finalize, staffIds, emitTo, flwKey } = deps;
    const now = deps.now || (() => new Date()), http = deps.fetch || ((...a) => fetch(...a)), User = () => mongoose.model('User'), TAG = 'XAMEPAY_SCHEDULES_V1';

    const scheduleSchema = new mongoose.Schema({
        userId: { type: String, required: true, index: true }, clientRef: { type: String, required: true }, name: { type: String, required: true },
        people: [{ _id: false, kind: { type: String, enum: ['xame', 'bank'], required: true }, type: { type: String, enum: ['fixed', 'percent'], required: true }, value: { type: Number, required: true }, max: { type: Number, default: 0 },
            to: { type: String, required: true }, bankCode: { type: String, default: '' }, bankName: { type: String, default: '' }, name: { type: String, default: '' }, label: { type: String, default: '' } }],
        cadence: { type: String, enum: CADENCES, required: true }, anchorDay: { type: Number, default: 1 }, keep: { type: Number, default: 0 }, endDate: { type: String, default: '' },
        status: { type: String, enum: ['active', 'paused', 'finished', 'cancelled'], default: 'active' }, nextAt: { type: Date, default: null },
        tryAt: { type: Date, default: null }, lowSince: { type: Date, default: null }, remindedFor: { type: Date, default: null },
        createdAt: Date, updatedAt: Date, rev: { type: Number, default: 0 }
    }, { versionKey: false });
    scheduleSchema.index({ userId: 1, clientRef: 1 }, { unique: true });
    scheduleSchema.index({ status: 1, tryAt: 1 });
    const Schedule = mongoose.model('XamePaySchedule', scheduleSchema);
    const runSchema = new mongoose.Schema({
        scheduleId: { type: String, required: true }, userId: { type: String, required: true }, name: String, dueAt: { type: Date, required: true }, at: Date,
        status: { type: String, enum: ['paid', 'missed', 'skipped'], required: true }, note: { type: String, default: '' }, total: { type: Number, default: 0 }, reduced: { type: Boolean, default: false },
        items: [{ _id: false, n: Number, kind: String, to: String, bankCode: String, bankName: String, name: String, label: String, amount: Number, fee: Number, reference: String,
            state: { type: String, enum: ['paid', 'queued', 'sending', 'sent', 'refunded', 'notpaid'] }, note: { type: String, default: '' }, at: Date }]
    }, { versionKey: false });
    runSchema.index({ scheduleId: 1, dueAt: 1 }, { unique: true });
    runSchema.index({ 'items.state': 1 });
    runSchema.index({ userId: 1, at: -1 });
    const Run = mongoose.model('XamePayScheduleRun', runSchema);
    const Setting = mongoose.model('XamePayScheduleSetting', new mongoose.Schema({ key: { type: String, required: true, unique: true }, enabled: Boolean, testUserIds: { type: [String], default: undefined },
        maxPeople: Number, maxActive: Number, minAmount: Number, maxAmount: Number, staffDay: String, updatedAt: Date }, { versionKey: false }));
    const ready = Promise.all([Schedule.init(), Run.init()]); // the unique indexes must exist before any money moves
    ready.catch(e => console.error(TAG + ' indexes:', e.message));

    const D = { enabled: false, maxPeople: 50, maxActive: 10, minAmount: 100, maxAmount: 5000000 };
    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {}, out = { testUserIds: s.testUserIds || [], staffDay: s.staffDay || '' };
        for (const k of Object.keys(D)) out[k] = s[k] === undefined || s[k] === null ? D[k] : s[k];
        return out;
    }
    const canUse = (s, u) => s.enabled === true || s.testUserIds.includes(u);
    const rules = s => ({ serviceFee, minAmount: s.minAmount });
    const clean = (v, n) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, n).join('').trim();
    const fail = (res, st, code, message) => res.status(st).json({ success: false, code, message });
    const stop = (st, code, message) => Object.assign(new Error(message), { st, code });
    const tell = async items => { try { if (app.locals.xamepayNotify && items.length) await app.locals.xamepayNotify(items); } catch (e) { console.error(TAG + ' notice:', e.message); } };
    const tellStaff = (key, title, body) => tell(staffIds().map(userId => ({ userId, key: 'sched-staff:' + key + ':' + userId, title, body })));
    async function inTransaction(fn) {
        const session = await mongoose.startSession();
        try { let out; await session.withTransaction(async () => { out = await fn(session); }); return out; } finally { await session.endSession(); }
    }

    // ---- who is being paid ----
    async function flw(path, body, ms) {
        const r = await http('https://api.flutterwave.com/v3' + path, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(ms || 12000),
            headers: { Authorization: 'Bearer ' + flwKey(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, ok: r.ok, data: await r.json().catch(() => null) };
    }
    const names = new Map();
    async function bankName(code, number) {
        const k = code + ':' + number, c = names.get(k);
        if (c && now() - c.at < DAY) return c.name;
        if (!flwKey()) throw stop(503, 'NO_PROVIDER', 'Bank transfers are not available right now.');
        let r; try { r = await flw('/accounts/resolve', { account_number: number, account_bank: code }); } catch (e) { throw stop(503, 'TRY_AGAIN', 'The bank did not answer. Please try again.'); }
        const name = r.data && r.data.status === 'success' && r.data.data && clean(r.data.data.account_name, 80);
        if (!name) throw stop(r.status >= 500 ? 503 : 400, 'BAD_ACCOUNT', 'Account ' + number + ' was not found at that bank. Check the number and the bank.');
        if (names.size > 5000) names.clear();
        names.set(k, { name, at: now() });
        return name;
    }
    const isNaira = w => !w || !w.currency || String(w.currency).toUpperCase() === CUR;
    async function xameName(userId, to) {
        if (to === userId) throw stop(400, 'SELF', 'You cannot schedule a payment to yourself.');
        const [u, w] = await Promise.all([User().findOne({ xameId: to }).select('xameId firstName lastName suspended').lean(), Wallet.findOne({ xameId: to }).select('xameId currency').lean()]);
        if (!u || u.suspended) throw stop(400, 'NO_USER', 'XameID ' + to + ' was not found.');
        if (!isNaira(w)) throw stop(400, 'NOT_NAIRA', 'XameID ' + to + ' does not have a naira wallet.');
        return clean((u.firstName || '') + ' ' + (u.lastName || ''), 80) || to;
    }
    function target(p) {
        const kind = p && p.kind;
        if (kind === 'xame') { const to = String(p.to || '').trim(); if (!/^[A-Za-z0-9_-]{4,40}$/.test(to)) throw stop(400, 'BAD_ID', 'Enter a valid XameID.'); return { kind, to, bankCode: '', bankName: '' }; }
        if (kind === 'bank') {
            const to = String(p.to || '').trim(), bankCode = String(p.bankCode || '').trim();
            if (!/^\d{10}$/.test(to)) throw stop(400, 'BAD_ACCOUNT', 'An account number has 10 digits.');
            if (!/^[A-Za-z0-9]{2,12}$/.test(bankCode)) throw stop(400, 'BAD_BANK', 'Choose the bank.');
            return { kind, to, bankCode, bankName: clean(p.bankName, 60) };
        }
        throw stop(400, 'BAD_PERSON', 'Choose a XamePay user or a bank account.');
    }
    const nameOf = (userId, t) => t.kind === 'bank' ? bankName(t.bankCode, t.to) : xameName(userId, t.to);

    // Checks everything the app sent. Names always come from the bank or our own records, never from the app.
    async function read(b, userId, s, old) {
        const list = Array.isArray(b.people) ? b.people : [], at = now(), d = { name: clean(b.name, 40) || 'My payments' };
        if (!list.length) throw stop(400, 'NO_PEOPLE', 'Add at least one person.');
        if (list.length > s.maxPeople) throw stop(400, 'TOO_MANY_PEOPLE', 'A schedule can pay up to ' + s.maxPeople + ' people.');
        if (!CADENCES.includes(b.cadence)) throw stop(400, 'BAD_CADENCE', 'Choose how often to pay.');
        const first = dueAt(b.startDate);
        if (!first || first < dayEnd(at)) throw stop(400, 'BAD_DATE', 'Choose a date from tomorrow.');
        if (first - at > 732 * DAY) throw stop(400, 'BAD_DATE', 'Choose a date within two years.');
        d.cadence = b.cadence; d.nextAt = first; d.tryAt = first; d.anchorDay = lagos(first).getUTCDate(); d.endDate = '';
        if (b.endDate && b.cadence !== 'once') { const e = dueAt(b.endDate); if (!e || e < first) throw stop(400, 'BAD_END', 'The end date must not be before the first payment.'); d.endDate = b.endDate; }
        d.keep = money(b.keep || 0);
        if (!(d.keep >= 0 && d.keep <= 1e9)) throw stop(400, 'BAD_KEEP', 'Check the amount to keep in your wallet.');
        let pct = 0;
        d.people = list.map(p => {
            const t = target(p), type = p.type, value = Number(p.value), max = money(p.max || 0);
            if (type === 'percent') {
                if (!(value > 0 && value <= 100) || Math.abs(value - money(value)) > 1e-9) throw stop(400, 'BAD_PERCENT', 'A percentage must be between 0.01 and 100.');
                if (max && !(max >= s.minAmount && max <= s.maxAmount)) throw stop(400, 'BAD_MAX', 'A maximum must be between ' + naira(s.minAmount) + ' and ' + naira(s.maxAmount) + '.');
                pct = money(pct + value);
            } else if (type !== 'fixed' || !(value >= s.minAmount && value <= s.maxAmount) || Math.abs(value - money(value)) > 1e-9) throw stop(400, 'BAD_AMOUNT', 'Each amount must be between ' + naira(s.minAmount) + ' and ' + naira(s.maxAmount) + '.');
            return { ...t, type, value, max: type === 'percent' ? max : 0, label: clean(p.label, 20) };
        });
        if (pct > 100) throw stop(400, 'OVER_100', 'The percentages add up to ' + pct + '%. They cannot be more than 100%.');
        const known = new Map(((old && old.people) || []).map(p => [p.kind + p.bankCode + p.to, p.name]));
        for (let i = 0; i < d.people.length; i += 5) await Promise.all(d.people.slice(i, i + 5).map(async p => { const k = p.kind + p.bankCode + p.to; p.name = (p.kind === 'bank' && known.get(k)) || await nameOf(userId, p); }));
        return d;
    }
    async function pinOk(userId, pin) {
        const pause = app.locals.xamepayPinPause && await app.locals.xamepayPinPause(userId);
        if (pause) throw stop(423, 'PIN_PAUSED', pause);
        const w = await Wallet.findOne({ xameId: userId }).select('xameId currency transactionPin pinEnabled pinLockedUntil').lean();
        if (!w || !w.transactionPin || !w.pinEnabled) throw stop(400, 'PIN_REQUIRED', 'Turn on your transaction PIN in Settings first. It protects scheduled payments.');
        if (!isNaira(w)) throw stop(400, 'NOT_NAIRA', 'Scheduled payments work with a naira wallet only.');
        const r = await convertCheckPin(w, pin === undefined ? '' : String(pin));
        if (!r.ok) throw stop(r.status, r.code, r.message);
    }

    // ---- what the app sees ----
    async function preview(people, keep, userId, s) {
        const w = await Wallet.findOne({ xameId: userId }).select('balance').lean(), balance = money(w ? w.balance : 0), r = plan(people, balance, keep, rules(s));
        return { balance, ok: r.ok, need: r.need || 0, total: r.total, fees: money(r.items.reduce((t, x) => t + x.fee, 0)), reduced: r.reduced, items: r.items.map(x => ({ amount: x.amount, fee: x.fee, note: x.skip })) };
    }
    const view = d => ({ id: String(d._id), name: d.name, people: d.people, cadence: d.cadence, keep: d.keep, endDate: d.endDate, status: d.status, nextDate: d.nextAt ? dayText(d.nextAt) : '', waiting: !!d.lowSince });
    const STATES = { succeeded: 'paid', refunded: 'refunded', failed: 'refunded' };
    async function runViews(runs) {
        const refs = runs.flatMap(r => r.items.filter(i => i.kind === 'bank' && i.reference).map(i => i.reference)), led = new Map();
        if (refs.length) for (const l of await Ledger.find({ userId: runs[0].userId, reference: { $in: refs } }).select('reference status').lean()) led.set(l.reference, l.status);
        return runs.map(r => ({ id: String(r._id), name: r.name, date: dayText(r.dueAt), status: r.status, note: r.note, total: r.total, reduced: r.reduced,
            items: r.items.map(i => ({ name: i.name, label: i.label, kind: i.kind, bankName: i.bankName, amount: i.amount, fee: i.fee, reference: i.reference, note: i.note,
                state: i.state === 'notpaid' || i.state === 'paid' ? i.state : STATES[led.get(i.reference)] || 'processing' })) }));
    }
    const base = '/api/wallet/schedules';
    function route(method, path, fn) {
        app[method](base + path, async (req, res) => {
            try {
                const b = (method === 'get' ? req.query : req.body) || {}, u = String(b.userId || '').trim();
                if (!u) return fail(res, 400, 'BAD', 'Missing user.');
                if (!(await requireWalletSessionOwner(req, res, u))) return;
                const s = await getSettings();
                if (!canUse(s, u)) { if (method === 'get') return res.json({ success: true, visible: false, schedules: [], runs: [] }); return fail(res, 403, 'OFF', 'Scheduled payments are not available yet.'); }
                return res.json({ success: true, ...(await fn(b, u, s)) });
            } catch (e) {
                if (e.st) return fail(res, e.st, e.code, e.message);
                console.error(TAG, path, e.message); return fail(res, 503, 'TRY_AGAIN', 'That did not work. Please try again shortly.');
            }
        });
    }
    const mine = async (b, u) => { const d = /^[a-f0-9]{24}$/.test(String(b.id || '')) && await Schedule.findOne({ _id: String(b.id), userId: u, status: { $in: ['active', 'paused'] } }).lean(); if (!d) throw stop(404, 'NOT_FOUND', 'That schedule was not found.'); return d; };
    async function change(d, set) {
        const r = await Schedule.updateOne({ _id: d._id, rev: d.rev }, { $set: { ...set, updatedAt: now() }, $inc: { rev: 1 } });
        if (r.matchedCount !== 1) throw stop(409, 'CHANGED', 'That schedule just changed. Please open it again.');
        return { schedule: view(await Schedule.findOne({ _id: d._id }).lean()) };
    }
    const tooMany = async (u, s) => { if (await Schedule.countDocuments({ userId: u, status: { $in: ['active', 'paused'] } }) >= s.maxActive) throw stop(409, 'TOO_MANY', 'You already have ' + s.maxActive + ' schedules. Cancel one first.'); };

    route('get', '', async (b, u, s) => {
        const [w, list, runs] = await Promise.all([Wallet.findOne({ xameId: u }).select('pinEnabled transactionPin currency').lean(), Schedule.find({ userId: u, status: { $in: ['active', 'paused'] } }).sort({ nextAt: 1 }).limit(60).lean(), Run.find({ userId: u }).sort({ at: -1 }).limit(20).lean()]);
        return { visible: isNaira(w), pinOn: !!(w && w.pinEnabled && w.transactionPin), tomorrow: dayText(dayEnd(now())), time: '8:00 am', serviceFeePercent: money(serviceFee * 100), maxPeople: s.maxPeople, maxActive: s.maxActive, minAmount: s.minAmount, maxAmount: s.maxAmount,
            schedules: list.map(view), runs: await runViews(runs) };
    });
    route('post', '/check', async (b, u) => { const t = target(b); return { name: await nameOf(u, t) }; });
    route('post', '/preview', async (b, u, s) => { const d = await read(b, u, s); return { people: d.people, preview: await preview(d.people, d.keep, u, s) }; });
    route('post', '/create', async (b, u, s) => {
        const clientRef = String(b.clientRef || ''); if (!/^[A-Za-z0-9-]{8,60}$/.test(clientRef)) throw stop(400, 'BAD', 'Please update XamePay and try again.');
        const before = await Schedule.findOne({ userId: u, clientRef }).lean(); if (before) return { schedule: view(before), duplicate: true };
        await ready; await tooMany(u, s);
        const d = await read(b, u, s); await pinOk(u, b.pin);
        try { const [made] = await Schedule.create([{ ...d, userId: u, clientRef, status: 'active', createdAt: now(), updatedAt: now(), rev: 0 }]); return { schedule: view(made) }; }
        catch (e) { if (e.code !== 11000) throw e; return { schedule: view(await Schedule.findOne({ userId: u, clientRef }).lean()), duplicate: true }; }
    });
    route('post', '/update', async (b, u, s) => { const old = await mine(b, u), d = await read(b, u, s, old); await pinOk(u, b.pin);
        const out = await change(old, { ...d, status: 'active', lowSince: null, remindedFor: null });
        await Run.deleteMany({ scheduleId: String(old._id), status: 'skipped', dueAt: { $gte: d.nextAt } }); // a skipped date chosen again must be payable
        return out; });
    // Stopping money never needs the PIN. Starting it again does.
    route('post', '/pause', async (b, u) => change(await mine(b, u), { status: 'paused', lowSince: null }));
    route('post', '/cancel', async (b, u) => change(await mine(b, u), { status: 'cancelled', nextAt: null, tryAt: null, lowSince: null }));
    route('post', '/resume', async (b, u) => {
        const d = await mine(b, u); if (d.status !== 'paused') return { schedule: view(d) };
        let next = d.nextAt; for (let i = 0; i < 1500 && next && next <= now(); i++) next = nextDue(next, d.cadence, d.anchorDay);
        if (!next || next <= now() || (d.endDate && dayText(next) > d.endDate)) throw stop(400, 'DATE_PASSED', 'That date has passed. Edit the schedule and choose a new date.');
        await pinOk(u, b.pin); return change(d, { status: 'active', nextAt: next, tryAt: next, lowSince: null });
    });
    route('post', '/skip', async (b, u) => {
        const d = await mine(b, u); if (d.status !== 'active') throw stop(400, 'PAUSED', 'This schedule is paused.');
        if (d.cadence === 'once') throw stop(400, 'ONCE', 'This schedule pays only once. Cancel it instead.');
        await ready; return closeDate(d, 'skipped', 'You skipped this date.');
    });

    // ---- paying ----
    function after(d) {
        const next = nextDue(d.nextAt, d.cadence, d.anchorDay), done = !next || (d.endDate && dayText(next) > d.endDate);
        return { nextAt: done ? null : next, tryAt: done ? null : next, status: done ? 'finished' : d.status, lowSince: null, updatedAt: now() };
    }
    // A date that is not paid (missed or skipped) is written down, and the schedule moves on.
    async function closeDate(d, status, note) {
        await inTransaction(async session => {
            const r = await Schedule.updateOne({ _id: d._id, rev: d.rev, status: 'active' }, { $set: after(d), $inc: { rev: 1 } }, { session });
            if (r.matchedCount !== 1) throw stop(409, 'CHANGED', 'That schedule just changed. Please open it again.');
            await Run.create([{ scheduleId: String(d._id), userId: d.userId, name: d.name, dueAt: d.nextAt, at: now(), status, note, items: [] }], { session });
        });
        return { schedule: view(await Schedule.findOne({ _id: d._id }).lean()) };
    }
    async function float() {
        if (!flwKey()) return null;
        try { const r = await flw('/balances/NGN'); const n = r.data && r.data.data && r.data.data.available_balance; return n === undefined || n === null || !Number.isFinite(Number(n)) ? null : Number(n); } catch (e) { return null; }
    }
    // People who can no longer be paid are left out and named in the result. Nobody else is held back.
    async function checked(d) {
        const ids = d.people.filter(p => p.kind === 'xame').map(p => p.to), ok = new Set();
        if (ids.length) {
            const [users, wallets] = await Promise.all([User().find({ xameId: { $in: ids } }).select('xameId suspended').lean(), Wallet.find({ xameId: { $in: ids } }).select('xameId currency').lean()]);
            const cur = new Map(wallets.map(w => [w.xameId, w])); for (const u of users) if (!u.suspended && isNaira(cur.get(u.xameId))) ok.add(u.xameId);
        }
        return d.people.map(p => p.kind === 'xame' && !ok.has(p.to) ? { ...p, bad: 'This XamePay account cannot receive money now.' } : p);
    }
    const wait = (d, ms, extra) => Schedule.updateOne({ _id: d._id, rev: d.rev, status: 'active' }, { $set: { tryAt: new Date(now().getTime() + ms), ...extra } });

    async function runOne(id, s, state) {
        const d = await Schedule.findOne({ _id: id, status: 'active' }).lean(), t = now();
        if (!d || !d.nextAt || d.nextAt > t || (d.tryAt && d.tryAt > t)) return 'not due';
        // Too little money: until the end of that day. A delay on our side: up to three days, but never into the next date.
        const next = nextDue(d.nextAt, d.cadence, d.anchorDay), limit = d.lowSince ? dayEnd(d.lowSince) : new Date(Math.min(d.nextAt.getTime() + 3 * DAY, next ? next.getTime() : Infinity));
        if (t >= limit) {
            await closeDate(d, 'missed', d.lowSince ? 'There was not enough money in your wallet.' : 'XamePay could not make this payment in time.');
            await tell([{ userId: d.userId, key: 'sched:' + d._id + ':missed:' + dayText(d.nextAt), title: 'Scheduled payment not made', body: d.name + ' for ' + nice(d.nextAt) + ' was not paid. ' + (d.lowSince ? 'Your wallet did not have enough money that day.' : 'The delay was on our side. We are sorry.') + ' No money was taken.' }]);
            return 'missed';
        }
        const sender = await User().findOne({ xameId: d.userId }).select('xameId firstName lastName suspended').lean();
        if (!canUse(s, d.userId) || !sender || sender.suspended) { await wait(d, HOUR); return 'off'; }
        const senderName = clean((sender.firstName || '') + ' ' + (sender.lastName || ''), 80) || d.userId, people = await checked(d);
        const w0 = await Wallet.findOne({ xameId: d.userId }).select('balance transactions.status transactions.ts').lean();
        // The wallet keeps its last 100 entries, and a refund needs the entry. Wait rather than push out one that is still pending.
        let deep = -1; ((w0 && w0.transactions) || []).forEach((x, i) => { if (x.status === 'Pending' && t - new Date(x.ts) < 7 * DAY) deep = i; });
        if (deep >= 0 && deep + people.length >= 100) { await wait(d, 4 * MIN); return 'busy'; }
        if (people.some(p => p.kind === 'bank')) {
            const g = plan(people, money(w0 ? w0.balance : 0), d.keep, rules(s));
            const need = g.ok ? money(g.items.reduce((a, x) => a + (people[x.n].kind === 'bank' && x.amount ? x.amount + 75 : 0), 0)) : 0;
            if (need) {
                if (state.float === undefined) state.float = await float();
                if (!flwKey() || (state.float !== null && state.float < need)) {
                    await wait(d, HOUR);
                    await tellStaff('float:' + dayText(t), 'Add money to Flutterwave', 'Scheduled payments are waiting because the Flutterwave balance is too low. One schedule needs ' + naira(need) + (state.float === null ? '' : ' and the balance is ' + naira(state.float)) + '. We try again every hour.');
                    return 'float';
                }
                if (state.float !== null) state.float -= need;
            }
        }
        const out = await inTransaction(async session => {
            const c = await Schedule.findOne({ _id: d._id, rev: d.rev, status: 'active' }).session(session).lean(); if (!c) return { changed: true };
            const w = await Wallet.findOne({ xameId: d.userId, currency: NGN }).session(session).lean(), balance = money(w ? w.balance : 0), p = plan(people, balance, d.keep, rules(s)), at = now();
            if (!p.ok) return { low: true, need: p.need, balance };
            const key = 'sched-' + d._id + '-' + dayText(d.nextAt).replace(/-/g, '') + '-', items = p.items.map(x => { const q = people[x.n]; return { n: x.n, kind: q.kind, to: q.to, bankCode: q.bankCode, bankName: q.bankName, name: q.name, label: q.label, amount: x.amount, fee: x.fee,
                reference: x.amount ? key + x.n : '', state: !x.amount ? 'notpaid' : q.kind === 'bank' ? 'queued' : 'paid', note: x.skip, at }; });
            const pay = items.filter(i => i.amount > 0);
            // XamePay payments first, so the bank entries, which may still need a refund, stay newest in the wallet history
            pay.sort((a, b) => (a.kind === 'bank') - (b.kind === 'bank') || a.n - b.n);
            await Run.create([{ scheduleId: String(d._id), userId: d.userId, name: d.name, dueAt: d.nextAt, at, status: 'paid', total: p.total, reduced: p.reduced, items }], { session });
            if (pay.length) {
                await Ledger.create(pay.map(i => ({ userId: d.userId, reference: i.reference, principal: i.amount, fee: i.fee, totalDebit: money(i.amount + i.fee), currency: CUR, accountBank: i.kind === 'bank' ? i.bankCode : 'p2p', accountNumber: i.to, recipientName: i.name,
                    requestFingerprint: crypto.createHash('sha256').update(JSON.stringify(i.kind === 'bank' ? [i.bankCode, i.to, i.amount, CUR, i.fee, i.name, i.bankName] : [d.userId, i.to, i.amount, CUR, i.fee])).digest('hex'),
                    status: i.kind === 'bank' ? 'reserved' : 'succeeded', settledAt: i.kind === 'bank' ? null : at, createdAt: at, updatedAt: at })), { session, ordered: true });
                const entries = pay.map(i => ({ id: i.reference, ref: i.reference, label: (i.kind === 'bank' ? 'Transfer to ' : 'Sent to ') + i.name + (i.kind === 'bank' && i.bankName ? ' (' + i.bankName + ')' : ''), icon: i.kind === 'bank' ? '🏦' : '💸', amount: money(i.amount + i.fee), principal: i.amount, fee: i.fee,
                    type: 'debit', status: i.kind === 'bank' ? 'Pending' : 'Completed', currency: CUR, ts: at, recipientName: i.name, bankName: i.bankName, accountNumber: i.kind === 'bank' ? i.to : '', source: 'schedule' })).reverse();
                const debit = await Wallet.updateOne({ xameId: d.userId, currency: NGN, balance: { $gte: p.total } }, { $inc: { balance: -p.total }, $set: { updatedAt: at }, $push: { transactions: { $each: entries, $position: 0, $slice: 100 } } }, { session });
                if (debit.matchedCount !== 1) throw new Error('the wallet changed');
                for (const i of pay.filter(x => x.kind === 'xame')) await Wallet.updateOne({ xameId: i.to }, { $setOnInsert: { xameId: i.to }, $inc: { balance: i.amount }, $set: { updatedAt: at },
                    $push: { transactions: { $each: [{ id: i.reference, ref: i.reference, label: 'Received from ' + senderName, icon: '💰', amount: i.amount, type: 'credit', status: 'Completed', currency: CUR, ts: at }], $position: 0, $slice: 100 } } }, { session, upsert: true, setDefaultsOnInsert: true });
                const fees = money(pay.reduce((a, i) => a + (i.kind === 'xame' ? i.fee : 0), 0));
                if (fees > 0) await Wallet.updateOne({ xameId: platformWalletId }, { $setOnInsert: { xameId: platformWalletId }, $inc: { balance: fees }, $set: { updatedAt: at },
                    $push: { transactions: { $each: [{ id: key + 'fee', ref: key + 'fee', label: 'P2P fee from ' + senderName + ' (scheduled)', icon: '🏦', amount: fees, type: 'credit', status: 'Completed', currency: CUR, ts: at }], $position: 0, $slice: 100 } } }, { session, upsert: true, setDefaultsOnInsert: true });
            }
            const moved = await Schedule.updateOne({ _id: d._id, rev: d.rev, status: 'active' }, { $set: after(d), $inc: { rev: 1 } }, { session });
            if (moved.matchedCount !== 1) throw new Error('the schedule changed');
            return { pay, left: items.filter(i => !i.amount), total: p.total, reduced: p.reduced };
        });
        if (out.changed) return 'changed';
        const day = dayText(d.nextAt);
        if (out.low) {
            const since = d.lowSince || t; await wait(d, HOUR, { lowSince: since, tryAt: new Date(Math.min(t.getTime() + HOUR, dayEnd(since).getTime())) });
            await tell([{ userId: d.userId, key: 'sched:' + d._id + ':low:' + day, title: 'Scheduled payment waiting', body: d.name + ' could not be paid. ' + (out.need ? 'It needs ' + naira(out.need) + ' and your wallet has ' + naira(out.balance) + '.' : 'Your wallet has too little money to share.') + ' Nobody has been paid. Add money today and we will pay it. We try every hour until midnight.' }]);
            return 'low';
        }
        const bank = out.pay.filter(i => i.kind === 'bank').length, n = out.pay.length;
        await tell([{ userId: d.userId, key: 'sched:' + d._id + ':done:' + day, title: n ? 'Scheduled payment made' : 'Scheduled payment not made', body: n ? d.name + ': ' + n + (n === 1 ? ' payment' : ' payments') + ', ' + naira(out.total) + ' with fees.' + (bank ? ' Bank payments are on their way.' : '') +
            (out.reduced ? ' The percentages were reduced so they fit your balance.' : '') + (out.left.length ? ' Not paid: ' + out.left.map(i => i.name || i.to).join(', ').slice(0, 200) + '.' : '') : d.name + ': nobody on the list can receive money now. No money was taken.' },
        ...out.pay.filter(i => i.kind === 'xame').map(i => ({ userId: i.to, key: 'sched-in:' + i.reference, title: 'Money received', body: senderName + ' sent you ' + naira(i.amount) + '.' }))]);
        for (const i of out.pay) if (i.kind === 'xame') { emitTo(i.to, 'wallet:receive', { senderId: d.userId, senderName, amount: i.amount, currency: CUR, reference: i.reference }); emitTo(d.userId, 'wallet:debit', { recipientId: i.to, recipientName: i.name, amount: i.amount, currency: CUR, reference: i.reference }); }
        return 'paid';
    }

    // Sends one saved bank payment. It is claimed first, so a second server copy or a restart can never send it again.
    const mark = (run, n, from, set) => Run.updateOne({ _id: run._id, items: { $elemMatch: { n, state: from } } }, { $set: Object.fromEntries(Object.entries({ ...set, at: now() }).map(([k, v]) => ['items.$.' + k, v])) });
    async function sendOne(run, i, senderName) {
        if ((await mark(run, i.n, 'queued', { state: 'sending' })).matchedCount !== 1) return;
        let r = null;
        try { r = await flw('/transfers', { account_bank: i.bankCode, account_number: i.to, amount: i.amount, currency: CUR, narration: 'XamePay|' + senderName, reference: i.reference }, 20000); } catch (e) { console.error(TAG + ' no clear answer from the bank:', e.message); }
        const x = r && r.data, id = String((x && x.data && x.data.id) || '');
        if (r && r.ok && x && x.status === 'success' && /^\d+$/.test(id)) {
            await transition(run.userId, i.reference, ['reserved'], { status: 'submitted', providerReference: id });
            return mark(run, i.n, 'sending', { state: 'sent' });
        }
        if (r) console.error(TAG + ' provider reply', r.status, x && x.status, String((x && x.message) || '').slice(0, 160));
        // A clear refusal means no transfer exists, so the money goes back at once. Anything unclear is left for checking and is never sent again.
        if (r && (r.status === 400 || r.status === 422) && x && x.status === 'error' && !id && !/reference|duplicate|exist/i.test(String(x.message || ''))) {
            try { const f = await finalize(run.userId, i.reference, 'refunded'); if (f && f.status === 'refunded') return mark(run, i.n, 'sending', { state: 'refunded', note: 'The bank transfer was refused. The money is back in your wallet.' }); } catch (e) { console.error(TAG + ' refund:', e.message); }
        }
        await transition(run.userId, i.reference, ['reserved', 'submitted'], { status: 'unknown' });
        return mark(run, i.n, 'sending', { state: 'sent' });
    }
    async function sendBanks(until) {
        const t = now();
        for (const run of await Run.find({ 'items.state': 'sending' }).limit(50).lean()) for (const i of run.items) if (i.state === 'sending' && t - new Date(i.at) > 10 * MIN) { // the server stopped while sending: unclear, so never again
            await transition(run.userId, i.reference, ['reserved'], { status: 'unknown' }); await mark(run, i.n, 'sending', { state: 'sent' });
        }
        if (!flwKey()) return;
        for (const run of await Run.find({ 'items.state': 'queued' }).sort({ at: 1 }).limit(100).lean()) {
            const u = await User().findOne({ xameId: run.userId }).select('firstName lastName').lean(), name = clean(((u && u.firstName) || '') + ' ' + ((u && u.lastName) || ''), 80) || run.userId, q = run.items.filter(i => i.state === 'queued');
            for (let i = 0; i < q.length; i += 4) { if (Date.now() > until) return; await Promise.all(q.slice(i, i + 4).map(x => sendOne(run, x, name).catch(e => console.error(TAG + ' send:', e.message)))); }
        }
    }

    // ---- the day before ----
    async function remind(s) {
        const t = now(), soon = await Schedule.find({ status: 'active', nextAt: { $gt: t, $lte: new Date(t.getTime() + DAY) }, $expr: { $ne: ['$remindedFor', '$nextAt'] } }).limit(300).lean();
        for (const d of soon) {
            if (!canUse(s, d.userId)) continue;
            await Schedule.updateOne({ _id: d._id, rev: d.rev }, { $set: { remindedFor: d.nextAt } });
            if (d.nextAt - new Date(d.updatedAt) < DAY && !(d.cadence === 'daily')) continue; // made or edited within the day: they have just seen it
            const p = await preview(d.people, d.keep, d.userId, s), n = d.people.length, body = p.ok ? d.name + ' pays ' + n + (n === 1 ? ' person' : ' people') + ' tomorrow at 8:00 am, ' + (d.people.some(x => x.type === 'percent') ? 'about ' : '') + naira(p.total) + ' with fees.'
                : d.name + ' is due tomorrow at 8:00 am. ' + (p.need ? 'It needs ' + naira(p.need) + ' and your wallet has ' + naira(p.balance) + '. Please add money.' : 'Your wallet has too little money to share. Please add money.');
            if (d.cadence === 'daily' && p.ok) continue; // a daily payment would be a message every day
            await tell([{ userId: d.userId, key: 'sched:' + d._id + ':soon:' + dayText(d.nextAt), title: p.ok ? 'Payment tomorrow' : 'Add money for tomorrow', body }]);
        }
        const today = dayText(t);
        if (s.staffDay === today || lagos(t).getUTCHours() < 9) return;
        await Setting.updateOne({ key: 'main' }, { $set: { staffDay: today } }, { upsert: true });
        let bank = 0, many = 0;
        for (const d of await Schedule.find({ status: 'active', nextAt: { $gt: t, $lte: new Date(t.getTime() + DAY) }, 'people.kind': 'bank' }).limit(2000).lean()) {
            if (!canUse(s, d.userId)) continue;
            const p = await preview(d.people, d.keep, d.userId, s); p.items.forEach((x, i) => { if (d.people[i].kind === 'bank' && x.amount) { bank = money(bank + x.amount); many++; } });
        }
        if (!many) return;
        const f = await float();
        await tellStaff('due:' + today, f !== null && f < bank ? 'Add money to Flutterwave today' : 'Scheduled bank payments tomorrow', many + (many === 1 ? ' bank payment' : ' bank payments') + ', about ' + naira(bank) + ', due tomorrow at 8:00 am. ' + (f === null ? 'The Flutterwave balance could not be read, so please check it.' : 'Flutterwave has ' + naira(f) + '.'));
    }

    async function runDue() {
        await ready;
        const began = Date.now(), until = began + 6 * MIN, seen = [], s = await getSettings(), state = {}, done = [];
        while (Date.now() < began + 3 * MIN) {
            const due = await Schedule.find({ _id: { $nin: seen }, status: 'active', nextAt: { $lte: now() }, tryAt: { $lte: now() } }).sort({ nextAt: 1 }).limit(100).select('_id').lean();
            if (!due.length) break;
            for (const x of due) { seen.push(x._id); try { done.push(await runOne(x._id, s, state)); } catch (e) { done.push('error'); console.error(TAG + ' run', String(x._id), e.message); } }
            if (seen.length > 5000) break;
        }
        await sendBanks(until);
        try { await remind(s); } catch (e) { console.error(TAG + ' reminders:', e.message); }
        return done;
    }
    const runJob = () => Promise.resolve(withJobLock('xamepay_schedules', 9 * MIN, 4 * MIN, runDue)).catch(e => console.error(TAG + ' job:', e.message));
    if (deps.startJob !== false) { setInterval(runJob, 5 * MIN).unref(); setTimeout(runJob, 60000).unref(); }

    // ---- admin ----
    const A = '/api/admin/xamepay/schedules', NUM = ['maxPeople', 'maxActive', 'minAmount', 'maxAmount'];
    async function adminView() {
        const t = now(), [settings, active, paused, week, runs, working] = await Promise.all([getSettings(), Schedule.countDocuments({ status: 'active' }), Schedule.countDocuments({ status: 'paused' }), Schedule.countDocuments({ status: 'active', nextAt: { $lte: new Date(t.getTime() + 7 * DAY) } }),
            Run.find({ at: { $gte: new Date(t - 30 * DAY) } }).select('status total items.state').limit(20000).lean(), Schedule.countDocuments({ status: 'active', lowSince: { $ne: null } })]);
        const paid = runs.filter(r => r.status === 'paid');
        delete settings.staffDay;
        return { success: true, settings, totals: { active, paused, week, waiting: working, paid: paid.length, missed: runs.filter(r => r.status === 'missed').length, money: money(paid.reduce((a, r) => a + r.total, 0)), refused: paid.reduce((a, r) => a + r.items.filter(i => i.state === 'refunded').length, 0) } };
    }
    app.get(A, async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { return res.json(await adminView()); } catch (e) { return res.status(500).json({ success: false, message: e.message }); } });
    app.post(A, async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, set = {}, no = m => res.status(400).json({ success: false, message: m });
            for (const k of NUM) if (b[k] !== undefined) { const n = Number(b[k]); if (!Number.isInteger(n) || n < 1) return no('Use whole numbers from 1.'); set[k] = n; }
            if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return no('enabled must be true or false.'); set.enabled = b.enabled; }
            if (b.testUserIds !== undefined) { if (!Array.isArray(b.testUserIds)) return no('testUserIds must be a list.'); set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50); }
            const n = { ...(await getSettings()), ...set };
            if (n.maxPeople > 50) return no('People per schedule can be 1 to 50.'); // one batch must fit the 100 entries a wallet keeps
            if (n.maxActive > 50) return no('Schedules per user can be 1 to 50.');
            if (n.minAmount < 100 || n.maxAmount < n.minAmount || n.maxAmount > 1e9) return no('The smallest amount must be 100 or more, and the largest must not be below it.');
            set.updatedAt = now(); await Setting.updateOne({ key: 'main' }, { $set: set }, { upsert: true });
            return res.json(await adminView());
        } catch (e) { return res.status(500).json({ success: false, message: e.message }); }
    });
    console.log(TAG + ' ready');
    return { runDue, sendBanks, getSettings };
};
Object.assign(module.exports, { plan, nextDue, dueAt, bankFee, dayEnd });
