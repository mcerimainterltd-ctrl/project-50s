// XAMEPAY_KOLO_V1: personal savings ("Kolo"). One user saves small amounts, manually or swept from their
// wallet daily/weekly/monthly, locked by their chosen rule, then cashed back. XamePay keeps a fee on each save.
// All money moves atomically through the same wallet path as Esusu; nothing can overdraw a wallet.
'use strict';
const crypto = require('crypto');
const CURRENCY = 'NGN';
const DAY = 86400000;
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const naira = n => '₦' + Number(n).toLocaleString('en-NG');
const MODES = ['anytime', 'date', 'target'];
const CADENCES = ['manual', 'daily', 'weekly', 'monthly'];

// XAMEPAY_KOLO_CATCHUP_V1: the next save day after `from`, at 9:00 am in Lagos (UTC+1 all year). A monthly Kolo keeps the day it was opened.
const HOUR = 3600000;
const lagosDay = d => new Date(new Date(d).getTime() + HOUR);
function nextSweep(from, cadence, openedAt) {
    const d = lagosDay(from), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
    if (cadence === 'daily') return new Date(Date.UTC(y, m, day + 1, 8));
    if (cadence === 'weekly') return new Date(Date.UTC(y, m, day + 7, 8));
    if (cadence === 'monthly') return new Date(Date.UTC(y, m + 1, Math.min(lagosDay(openedAt || from).getUTCDate(), new Date(Date.UTC(y, m + 2, 0)).getUTCDate()), 8));
    return null;
}

module.exports = function installKolo(deps) {
    const { app, mongoose, Wallet, PlatformRevenue, platformWalletId, requireWalletSessionOwner, verifyAdminSecret, convertCheckPin, withJobLock } = deps;

    const koloSchema = new mongoose.Schema({
        userId: { type: String, required: true, index: true },
        name: { type: String, default: 'My Kolo' },
        mode: { type: String, enum: MODES, default: 'anytime' },
        targetDate: { type: Date, default: null },
        targetAmount: { type: Number, default: 0 },
        cadence: { type: String, enum: CADENCES, default: 'manual' },
        sweepAmount: { type: Number, default: 0 },
        minSweep: { type: Number, default: 0 },
        maxSweep: { type: Number, default: 0 },
        balance: { type: Number, default: 0 },
        totalSaved: { type: Number, default: 0 },
        totalFees: { type: Number, default: 0 },
        status: { type: String, enum: ['active', 'closed'], default: 'active', index: true },
        nextSweepAt: { type: Date, default: null, index: true },
        lastSweepAt: { type: Date, default: null },
        missed: { type: Number, default: 0 },                      // saves still owed because the wallet was too low
        retryAt: { type: Date, default: null, index: true },
        createdAt: { type: Date, default: Date.now },
        updatedAt: { type: Date, default: Date.now },
        rev: { type: Number, default: 0 }
    }, { versionKey: false });
    const Kolo = mongoose.model('XamePayKolo', koloSchema);
    const Setting = mongoose.model('XamePayKoloSetting', new mongoose.Schema({
        key: { type: String, required: true, unique: true }, enabled: Boolean, testUserIds: { type: [String], default: undefined },
        feePercent: Number, minSweep: Number, maxSweep: Number, earlyBreakFeePercent: Number, maxActivePerUser: Number, updatedAt: Date
    }, { versionKey: false }));

    const D = { enabled: false, testUserIds: [], feePercent: 10, minSweep: 100, maxSweep: 1000000, earlyBreakFeePercent: 0, maxActivePerUser: 5 };
    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {};
        const out = {};
        for (const k of Object.keys(D)) out[k] = s[k] === undefined || s[k] === null ? D[k] : s[k];
        out.testUserIds = s.testUserIds || [];
        return out;
    }
    const isTester = (s, u) => s.testUserIds.includes(u);
    const canUse = (s, u) => s.enabled === true || isTester(s, u);
    const cleanName = v => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 30).join('').trim();
    const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

    async function inTransaction(fn) {
        const session = await mongoose.startSession();
        try { let out; await session.withTransaction(async () => { out = await fn(session); }); return out; }
        finally { await session.endSession(); }
    }
    async function moveWallet(session, userId, delta, label, now) {
        if (!delta) return true;
        const id = 'ko-' + crypto.randomBytes(9).toString('hex');
        const q = { xameId: userId, currency: { $in: [CURRENCY, '', null] } };
        if (delta < 0) q.balance = { $gte: -delta };
        return Wallet.findOneAndUpdate(q, { $inc: { balance: delta }, $set: { updatedAt: now }, $push: { transactions: { $each: [{
            id, ref: id, label, icon: '🐷', amount: Math.abs(delta), principal: Math.abs(delta), fee: 0, type: delta < 0 ? 'debit' : 'credit',
            status: 'Completed', currency: CURRENCY, ts: now }], $position: 0, $slice: 100 } } }, { new: true, session });
    }
    async function creditOrStop(session, userId, amount, label, now) {
        if (amount > 0 && !(await moveWallet(session, userId, amount, label, now))) throw new Error('wallet cannot be credited: ' + userId);
    }
    const feeAccount = async session => { const st = app.locals.xamepaySettlement; return st ? await st.account('kolo', session) : platformWalletId; };

    // One save into a Kolo: debit `amount` from the wallet, keep the fee, put the rest in the Kolo.
    // Returns {ok:true, net} or {ok:false, reason}. Never throws on insufficient funds (used by the sweep too).
    async function doSave(session, k, amount, s, label, now) {
        amount = money(amount);
        if (!(amount > 0)) return { ok: false, reason: 'amount' };
        if (!(await moveWallet(session, k.userId, -amount, label, now))) return { ok: false, reason: 'insufficient' };
        const fee = money(amount * s.feePercent / 100), net = money(amount - fee);
        if (fee > 0) {
            await creditOrStop(session, await feeAccount(session), fee, 'Kolo fee · ' + k.name, now);
            await PlatformRevenue.create([{ userId: k.userId, txRef: 'kolo-' + k._id + '-' + now.getTime() + '-' + crypto.randomBytes(4).toString('hex'),
                type: 'kolo_fee', amount, flwFee: 0, userFee: fee, ourMargin: fee, currency: CURRENCY }], { session });
        }
        const r = await Kolo.updateOne({ _id: k._id, rev: k.rev, status: 'active' }, {
            $inc: { balance: net, totalSaved: amount, totalFees: fee, rev: 1 }, $set: { updatedAt: now } }, { session });
        if (r.matchedCount !== 1) throw Object.assign(new Error('changed'), { status: 409 });
        k.balance = money(k.balance + net); k.rev++;
        return { ok: true, net, fee };
    }

    // Cash a Kolo back to the wallet and close it. `breakFee` only applies when a locked Kolo is ended early.
    async function doPayout(session, k, breakFeePct, now) {
        const amount = money(k.balance);
        const fee = money(amount * (breakFeePct || 0) / 100), net = money(amount - fee);
        if (net > 0) await creditOrStop(session, k.userId, net, 'Kolo cash-out · ' + k.name, now);
        if (fee > 0) {
            await creditOrStop(session, await feeAccount(session), fee, 'Kolo early-break fee · ' + k.name, now);
            await PlatformRevenue.create([{ userId: k.userId, txRef: 'kolobreak-' + k._id + '-' + now.getTime(),
                type: 'kolo_break_fee', amount, flwFee: 0, userFee: fee, ourMargin: fee, currency: CURRENCY }], { session });
        }
        const r = await Kolo.updateOne({ _id: k._id, rev: k.rev, status: 'active' }, {
            $set: { status: 'closed', balance: 0, updatedAt: now, nextSweepAt: null }, $inc: { rev: 1 } }, { session });
        if (r.matchedCount !== 1) throw Object.assign(new Error('changed'), { status: 409 });
        return { amount, fee, net };
    }

    const matured = (k, now) => k.mode === 'date' ? (k.targetDate && now >= new Date(k.targetDate))
        : k.mode === 'target' ? (k.targetAmount > 0 && k.balance >= k.targetAmount) : false;
    const view = (k, now = new Date()) => ({ id: String(k._id), name: k.name, mode: k.mode, targetDate: k.targetDate, targetAmount: k.targetAmount,
        cadence: k.cadence, sweepAmount: k.sweepAmount, minSweep: money(k.minSweep), maxSweep: money(k.maxSweep), balance: money(k.balance), totalSaved: money(k.totalSaved), totalFees: money(k.totalFees),
        status: k.status, nextSweepAt: k.nextSweepAt, missed: k.missed || 0, retryAt: k.retryAt || null, matured: k.status === 'active' && matured(k, now),
        canWithdraw: k.status === 'active' && (k.mode === 'anytime' || matured(k, now)) });

    // ---- user routes ----
    const own = async (req, res, body) => { const u = String(body.userId || '').trim(); if (!u) { fail(res, 400, 'BAD', 'Missing user.'); return null; }
        if (!(await requireWalletSessionOwner(req, res, u))) return null; return u; };

    app.get('/api/wallet/kolo', async (req, res) => {
        try {
            const u = await own(req, res, req.query); if (!u) return;
            const s = await getSettings();
            if (!canUse(s, u)) return res.json({ success: true, visible: false, kolos: [] });
            const now = new Date();
            const kolos = await Kolo.find({ userId: u, status: 'active' }).sort({ createdAt: -1 }).limit(50).lean();
            return res.json({ success: true, visible: true, feePercent: s.feePercent, minSweep: s.minSweep, maxSweep: s.maxSweep,
                earlyBreakFeePercent: s.earlyBreakFeePercent, maxActivePerUser: s.maxActivePerUser, kolos: kolos.map(k => view(k, now)) });
        } catch (e) { console.error('XAMEPAY_KOLO_V1 list:', e.message); return fail(res, 500, 'ERROR', 'Could not load your savings.'); }
    });

    app.post('/api/wallet/kolo/create', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const s = await getSettings();
            if (!canUse(s, u)) return fail(res, 403, 'KOLO_OFF', 'Personal savings is not available yet.');
            const name = cleanName(b.name) || 'My Kolo';
            if (!MODES.includes(b.mode)) return fail(res, 400, 'BAD_MODE', 'Choose how you will withdraw.');
            if (!CADENCES.includes(b.cadence)) return fail(res, 400, 'BAD_CADENCE', 'Choose how often to save.');
            const now = new Date(); const doc = { userId: u, name, mode: b.mode, cadence: b.cadence, balance: 0, totalSaved: 0, totalFees: 0, status: 'active', rev: 0, nextSweepAt: null, createdAt: now, updatedAt: now };
            if (b.mode === 'date') {
                const d = new Date(b.targetDate);
                if (isNaN(d) || d.getTime() < now.getTime() + DAY) return fail(res, 400, 'BAD_DATE', 'Choose a withdrawal date at least a day away.');
                if (d.getTime() > now.getTime() + 3660 * DAY) return fail(res, 400, 'BAD_DATE', 'Choose a date within 10 years.');
                doc.targetDate = d;
            } else if (b.mode === 'target') {
                const t = money(b.targetAmount);
                if (!(t >= s.minSweep && t <= 1e9)) return fail(res, 400, 'BAD_TARGET', 'Enter a target of ' + naira(s.minSweep) + ' or more.');
                doc.targetAmount = t;
            }
            if (b.cadence !== 'manual') {
                const mn = money(b.minSweep), mx = money(b.maxSweep);
                if (!(mn >= s.minSweep && mn <= s.maxSweep)) return fail(res, 400, 'BAD_MIN', 'Smallest auto-save must be between ' + naira(s.minSweep) + ' and ' + naira(s.maxSweep) + '.');
                if (!(mx >= mn && mx <= s.maxSweep)) return fail(res, 400, 'BAD_MAX', 'Largest auto-save must be between ' + naira(mn) + ' and ' + naira(s.maxSweep) + '.');
                doc.minSweep = mn; doc.maxSweep = mx; doc.sweepAmount = mn; doc.nextSweepAt = now; // due at once
            }
            if (await Kolo.countDocuments({ userId: u, status: 'active' }) >= s.maxActivePerUser)
                return fail(res, 409, 'TOO_MANY', 'You already have ' + s.maxActivePerUser + ' active savings. Close one first.');
            const k = await Kolo.create([doc]);
            let made = Array.isArray(k) ? k[0] : k;
            // XAMEPAY_KOLO_FIRST_SWEEP_V1: first save now. If this fails, it stays due and the background job picks it up.
            if (b.cadence !== 'manual') {
                try { await sweepOne(made._id, now, s); made = (await Kolo.findOne({ _id: made._id }).lean()) || made; }
                catch (e) { console.error('XAMEPAY_KOLO_V1 first sweep', String(made._id), e.message); }
            }
            return res.json({ success: true, kolo: view(made, now) });
        } catch (e) { console.error('XAMEPAY_KOLO_V1 create:', e.message); return fail(res, 500, 'ERROR', 'Could not create this savings.'); }
    });

    app.post('/api/wallet/kolo/update', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const s = await getSettings();
            const k = await Kolo.findOne({ _id: String(b.id || ''), userId: u, status: 'active' }).lean();
            if (!k) return fail(res, 404, 'NOT_FOUND', 'That savings was not found.');
            const set = { updatedAt: new Date() };
            if (b.name !== undefined) set.name = cleanName(b.name) || k.name;
            if (k.cadence !== 'manual' && (b.minSweep !== undefined || b.maxSweep !== undefined)) {
                const mn = money(b.minSweep !== undefined ? b.minSweep : (k.minSweep || k.sweepAmount));
                const mx = money(b.maxSweep !== undefined ? b.maxSweep : (k.maxSweep || k.sweepAmount));
                if (!(mn >= s.minSweep && mn <= s.maxSweep)) return fail(res, 400, 'BAD_MIN', 'Smallest auto-save must be between ' + naira(s.minSweep) + ' and ' + naira(s.maxSweep) + '.');
                if (!(mx >= mn && mx <= s.maxSweep)) return fail(res, 400, 'BAD_MAX', 'Largest auto-save must be between ' + naira(mn) + ' and ' + naira(s.maxSweep) + '.');
                set.minSweep = mn; set.maxSweep = mx; set.sweepAmount = mn;
            }
            await Kolo.updateOne({ _id: k._id, status: 'active' }, { $set: set, $inc: { rev: 1 } });
            const fresh = await Kolo.findOne({ _id: k._id }).lean();
            return res.json({ success: true, kolo: view(fresh, new Date()) });
        } catch (e) { console.error('XAMEPAY_KOLO_V1 update:', e.message); return fail(res, 500, 'ERROR', 'Could not update this savings.'); }
    });

    // The owner can drop the missed saves and carry on from the next normal day.
    app.post('/api/wallet/kolo/skip-missed', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const r = await Kolo.updateOne({ _id: String(b.id || ''), userId: u, status: 'active' }, { $set: { missed: 0, retryAt: null, updatedAt: new Date() }, $inc: { rev: 1 } });
            if (r.matchedCount !== 1) return fail(res, 404, 'NOT_FOUND', 'That savings was not found.');
            return res.json({ success: true });
        } catch (e) { console.error('XAMEPAY_KOLO_V1 skip:', e.message); return fail(res, 500, 'ERROR', 'Could not do that right now.'); }
    });

    app.post('/api/wallet/kolo/delete', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const k = await Kolo.findOne({ _id: String(b.id || ''), userId: u, status: 'active' }).lean();
            if (!k) return fail(res, 404, 'NOT_FOUND', 'That savings was not found.');
            if (money(k.balance) > 0) return fail(res, 400, 'HAS_MONEY', 'This savings still has money. Cash it out first.');
            await Kolo.updateOne({ _id: k._id, status: 'active' }, { $set: { status: 'closed', nextSweepAt: null, updatedAt: new Date() }, $inc: { rev: 1 } });
            return res.json({ success: true });
        } catch (e) { console.error('XAMEPAY_KOLO_V1 delete:', e.message); return fail(res, 500, 'ERROR', 'Could not delete this savings.'); }
    });

    app.post('/api/wallet/kolo/deposit', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const s = await getSettings();
            const amount = money(b.amount);
            if (!(amount >= 1 && amount <= s.maxSweep)) return fail(res, 400, 'BAD_AMOUNT', 'Enter an amount up to ' + naira(s.maxSweep) + '.');
            const out = await inTransaction(async session => {
                const k = await Kolo.findOne({ _id: String(b.id || ''), userId: u, status: 'active' }).session(session).lean();
                if (!k) return { err: [404, 'NOT_FOUND', 'That savings was not found.'] };
                const r = await doSave(session, k, amount, s, 'Kolo savings · ' + k.name, new Date());
                if (!r.ok) return { err: r.reason === 'insufficient' ? [400, 'LOW_BALANCE', 'Your wallet balance is too low.'] : [400, 'BAD_AMOUNT', 'Enter a valid amount.'] };
                return { net: r.net, fee: r.fee };
            });
            if (out.err) return fail(res, out.err[0], out.err[1], out.err[2]);
            return res.json({ success: true, saved: amount, fee: out.fee, added: out.net });
        } catch (e) { if (e.status === 409) return fail(res, 409, 'CHANGED', 'That savings just changed. Please try again.');
            console.error('XAMEPAY_KOLO_V1 deposit:', e.message); return fail(res, 500, 'ERROR', 'Could not save that right now.'); }
    });

    app.post('/api/wallet/kolo/withdraw', async (req, res) => {
        try {
            const b = req.body || {}, u = await own(req, res, b); if (!u) return;
            const s = await getSettings();
            const w = await Wallet.findOne({ xameId: u }).select('transactionPin pinEnabled').lean();
            const pin = await convertCheckPin(w, b.pin);
            if (!pin.ok) return fail(res, pin.status, pin.code, pin.message);
            const now = new Date();
            const out = await inTransaction(async session => {
                const k = await Kolo.findOne({ _id: String(b.id || ''), userId: u, status: 'active' }).session(session).lean();
                if (!k) return { err: [404, 'NOT_FOUND', 'That savings was not found.'] };
                const isMature = matured(k, now), locked = k.mode !== 'anytime';
                const breakPct = locked && !isMature ? s.earlyBreakFeePercent : 0;
                const r = await doPayout(session, k, breakPct, now);
                return { ...r, broke: breakPct > 0 };
            });
            if (out.err) return fail(res, out.err[0], out.err[1], out.err[2]);
            return res.json({ success: true, cashedOut: out.net, breakFee: out.fee });
        } catch (e) { if (e.status === 409) return fail(res, 409, 'CHANGED', 'That savings just changed. Please try again.');
            console.error('XAMEPAY_KOLO_V1 withdraw:', e.message); return fail(res, 500, 'ERROR', 'Could not cash out right now.'); }
    });

    // ---- background: sweeps and maturities ----
    // One save, in one transaction. Safe to call twice: the second call finds it no longer due.
    // A save that finds too little money is not lost: it is tried every hour, one save an hour, until none is owed.
    async function sweepOne(id, now, s) {
        const miss = await inTransaction(async session => {
            const k = await Kolo.findOne({ _id: id, status: 'active' }).session(session).lean();
            if (!k || !k.nextSweepAt || matured(k, now)) return null;
            const before = k.missed || 0;
            let next = new Date(k.nextSweepAt), owed = before;
            const due = next <= now;
            if (!due && !(before > 0 && (!k.retryAt || new Date(k.retryAt) <= now))) return null;
            for (let i = 0; i < 400 && next <= now; i++) { owed++; next = nextSweep(next, k.cadence, k.createdAt); }
            if (next <= now) next = nextSweep(now, k.cadence, k.createdAt);
            const w = await Wallet.findOne({ xameId: k.userId, currency: { $in: [CURRENCY, '', null] } }).session(session).lean();
            const bal = money(w ? w.balance : 0);
            const mn = money(k.minSweep || k.sweepAmount), mx = money(k.maxSweep || k.sweepAmount);
            const amt = Math.min(bal, mx);
            const r = (bal >= mn && amt >= 1) ? await doSave(session, k, amt, s, 'Kolo auto-save · ' + k.name, now) : { ok: false };
            if (r.ok) owed--;
            await Kolo.updateOne({ _id: k._id }, { $set: { nextSweepAt: next, missed: owed, retryAt: owed > 0 ? new Date(now.getTime() + HOUR) : null,
                lastSweepAt: r.ok ? now : k.lastSweepAt, updatedAt: now } }, { session });
            return !r.ok && before === 0 ? { userId: k.userId, name: k.name, min: mn, at: new Date(k.nextSweepAt).getTime() } : null;
        });
        if (miss && app.locals.xamepayNotify) await app.locals.xamepayNotify([{ userId: miss.userId, key: 'ko:' + id + ':miss:' + miss.at, title: 'Kolo save not made',
            body: 'Your wallet is below ' + naira(miss.min) + ', so ' + miss.name + ' could not save. Add money and we will save it for you. We try every hour until every missed save is made.' }])
            .catch(e => console.error('XAMEPAY_KOLO_V1 notice', e.message));
    }
    async function runDueOnce(at) {
        const now = at || new Date(), began = Date.now(), seen = [];
        const s = await getSettings();
        while (Date.now() - began < 4 * 60000) { // everyone is due at 9:00, so keep going until all are done
            const due = await Kolo.find({ _id: { $nin: seen }, status: 'active', cadence: { $ne: 'manual' }, nextSweepAt: { $ne: null }, $or: [{ nextSweepAt: { $lte: now } }, { missed: { $gt: 0 }, retryAt: { $lte: now } }] })
                .sort({ nextSweepAt: 1 }).limit(200).select('_id').lean();
            if (!due.length) break;
            for (const base of due) {
                seen.push(base._id);
                try { await sweepOne(base._id, now, s); }
                catch (e) { console.error('XAMEPAY_KOLO_V1 sweep', String(base._id), e.message); }
            }
        }
        // Auto cash-out matured locked savings.
        const ripe = await Kolo.find({ status: 'active', $or: [
            { mode: 'date', targetDate: { $ne: null, $lte: now } },
            { mode: 'target', targetAmount: { $gt: 0 }, $expr: { $gte: ['$balance', '$targetAmount'] } }
        ] }).limit(50).lean();
        for (const base of ripe) {
            try {
                await inTransaction(async session => {
                    const k = await Kolo.findOne({ _id: base._id, status: 'active' }).session(session).lean();
                    if (!k || !matured(k, now)) return;
                    await doPayout(session, k, 0, now);
                });
            } catch (e) { console.error('XAMEPAY_KOLO_V1 maturity', String(base._id), e.message); }
        }
    }
    const runJob = () => withJobLock('xamepay_kolo', 9 * 60000, 4 * 60000, () => runDueOnce()).catch(() => {});
    setInterval(runJob, 5 * 60 * 1000).unref();
    setTimeout(runJob, 45 * 1000).unref();

    // ---- admin ----
    const A = '/api/admin/xamepay/kolo';
    app.get(A, async (req, res) => { if (!verifyAdminSecret(req, res)) return;
        try { const [settings, totals] = await Promise.all([getSettings(),
            Kolo.aggregate([{ $match: { status: 'active' } }, { $group: { _id: null, count: { $sum: 1 }, balance: { $sum: '$balance' }, fees: { $sum: '$totalFees' } } }])]);
            return res.json({ success: true, settings, totals: totals[0] || { count: 0, balance: 0, fees: 0 } });
        } catch (e) { return res.status(500).json({ success: false, message: e.message }); } });
    app.post(A, async (req, res) => { if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, set = {};
            for (const k of ['feePercent', 'minSweep', 'maxSweep', 'earlyBreakFeePercent', 'maxActivePerUser']) if (b[k] !== undefined) {
                const n = Number(b[k]); if (!(n >= 0 && n <= 1e9) || n !== money(n)) return res.status(400).json({ success: false, message: 'Check the numbers.' });
                set[k] = n;
            }
            if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be true or false.' }); set.enabled = b.enabled; }
            if (b.testUserIds !== undefined) { if (!Array.isArray(b.testUserIds)) return res.status(400).json({ success: false, message: 'testUserIds must be a list.' });
                set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50); }
            const next = { ...(await getSettings()), ...set };
            if (next.feePercent > 100 || next.earlyBreakFeePercent > 100) return res.status(400).json({ success: false, message: 'A percentage cannot be above 100.' });
            if (next.maxSweep < next.minSweep) return res.status(400).json({ success: false, message: 'Maximum sweep must not be below the minimum.' });
            if (next.maxActivePerUser < 1 || next.maxActivePerUser > 50) return res.status(400).json({ success: false, message: 'Active savings per user must be 1 to 50.' });
            set.updatedAt = new Date();
            await Setting.findOneAndUpdate({ key: 'main' }, { $set: set }, { upsert: true });
            return res.json({ success: true, settings: await getSettings() });
        } catch (e) { return res.status(500).json({ success: false, message: e.message }); } });

    console.log('XAMEPAY_KOLO_V1 ready');
    return { runDueOnce, nextSweep };
};
