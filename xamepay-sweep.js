// XAMEPAY_SWEEP_V2: daily payout of XamePage earnings to the company bank account.
// The schedule is kept in the database, so restarts change nothing. It checks Flutterwave's available balance before trying,
// and alerts staff when something stops it. One run a day: what could not be paid stays in the account for the next day.
'use strict';
const MIN = 60000, HOUR = 60 * MIN;
const fee = a => a <= 5000 ? 10 : (a <= 50000 ? 25 : 50);
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const lagos = d => new Date(d.getTime() + HOUR).toISOString(); // Nigeria is UTC+1 all year

module.exports = function installSweep(deps) {
    const { app, mongoose, Wallet, WalletTransferLedger, PlatformRevenue, platformWalletId, flwKey, reserve, transition, finalize, verifyAdminSecret, withJobLock, staffIds, pushStaff, say } = deps;
    const env = k => String(process.env[k] || '').trim(), num = (k, d) => { const n = parseInt(env(k), 10); return Number.isFinite(n) ? n : d; };
    const Doc = mongoose.model('XamePaySweep', new mongoose.Schema({
        key: { type: String, required: true, unique: true }, enabled: Boolean, time: String, min: Number, max: Number, reserve: Number, alertIds: { type: [String], default: undefined },
        note: String, noteAt: Date, handled: String, lowSince: Date, alerted: mongoose.Schema.Types.Mixed, updatedAt: Date, warn: Number,
        openedDay: String
    }, { versionKey: false }));
    const get = key => Doc.findOne({ key }).lean(), put = (key, set) => Doc.updateOne({ key }, { $set: set }, { upsert: true });
    async function settings() {
        const s = (await get('main')) || {}, d = { enabled: true, time: '09:00', min: Math.max(1000, num('XAMETEL_SWEEP_MIN', 5000)), max: num('XAMETEL_SWEEP_MAX', 50000), reserve: 1000, warn: 20000, alertIds: [] };
        for (const k of Object.keys(d)) if (s[k] !== undefined && s[k] !== null) d[k] = s[k];
        return d;
    }
    const live = () => env('XAMETEL_SWEEP_ENABLED').toLowerCase() === 'true';
    const bank = () => ({ code: env('XAMETEL_SWEEP_BANK_CODE'), acct: env('XAMETEL_SWEEP_ACCOUNT_NUMBER'), name: env('XAMETEL_SWEEP_ACCOUNT_NAME') });
    function problems() {
        const b = bank(), p = [];
        if (!/^\d{3,6}$/.test(b.code)) p.push('the bank code must be 3 to 6 digits (GTBank is 058)');
        if (!/^\d{10}$/.test(b.acct)) p.push('the account number must be exactly 10 digits');
        if (!b.name) p.push('the account name is empty');
        if (!flwKey()) p.push('the Flutterwave key is missing');
        return p;
    }
    async function flw(path, body) {
        const r = await fetch('https://api.flutterwave.com/v3/' + path, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20000),
            headers: { Authorization: 'Bearer ' + flwKey(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, ok: r.ok, j: await r.json().catch(() => null) };
    }
    async function payoutBalance() {
        const { ok, status, j } = await flw('balances/NGN'), a = j && j.data ? Number(j.data.available_balance) : NaN;
        if (!ok || !j.data || j.data.available_balance === null || !Number.isFinite(a)) throw new Error('Flutterwave did not give the balance (HTTP ' + status + ')');
        return { available: a, ledger: Number(j.data.ledger_balance) || 0 };
    }
    async function earnings() {
        const [w, h] = await Promise.all([Wallet.findOne({ xameId: platformWalletId }).select('balance currency').lean(),
            PlatformRevenue.aggregate([{ $match: { type: { $regex: '^xametel_pstn(?!_test)' }, reconciledAt: null, ourMargin: { $gt: 0 } } }, { $group: { _id: null, s: { $sum: '$ourMargin' } } }])]);
        const balance = w && String(w.currency || 'NGN').toUpperCase() === 'NGN' ? Number(w.balance || 0) : 0, held = Math.ceil((h[0] && h[0].s) || 0);
        return { balance, held, free: Math.max(0, Math.floor(balance) - held - Math.max(0, num('XAMETEL_SWEEP_KEEP', 0))) };
    }
    const ofDay = day => WalletTransferLedger.find({ userId: platformWalletId, reference: { $regex: '^xametel-sweep-' + day + '(-\\d+)?$' } }).sort({ createdAt: 1 }).lean();
    async function note(text) { say(text); await put('state', { note: text, noteAt: new Date() }); }
    // Tells staff once per subject in the given time, across restarts.
    async function alert(subject, text, every) {
        const s = (await get('state')) || {}, a = { ...(s.alerted || {}) };
        if (a[subject] && Date.now() - a[subject] < every) return;
        a[subject] = Date.now();
        await put('state', { alerted: a });
        const own = (await settings()).alertIds;
        await pushStaff(own.length ? own : staffIds(), text, subject + ':' + a[subject]);
    }

    // One run a day at the set time. Missed days need no list: their money is still in the account and goes with the next payout.
    async function tick(now = new Date()) {
        const s = await settings(), local = lagos(now), day = local.slice(0, 10);
        if (!live() || !s.enabled) return;
        const last = await WalletTransferLedger.findOne({ userId: platformWalletId, reference: { $regex: '^xametel-sweep-' } }).sort({ createdAt: -1 }).lean();
        if (last && !['succeeded', 'refunded'].includes(last.status) && now - new Date(last.createdAt) < 24 * HOUR) { // still moving: the transfer checker settles it
            if (now - new Date(last.createdAt) > 2 * HOUR) { await note('Payout of ' + naira(last.principal) + ' is still not confirmed by Flutterwave.'); await alert('unconfirmed', 'XamePage payout of ' + naira(last.principal) + ' is still not confirmed by Flutterwave. Please check it in their dashboard.', 24 * HOUR); }
            return;
        }
        const st = (await get('state')) || {};
        if (last && last.status === 'refunded' && st.handled !== last.reference) {
            let why = '';
            if (/^\d+$/.test(last.providerReference || '')) try { why = String(((await flw('transfers/' + last.providerReference)).j.data || {}).complete_message || ''); } catch (_) {}
            await put('state', { handled: last.reference });
            await note('Payout of ' + naira(last.principal) + ' failed and the money came back' + (why ? ': ' + why.slice(0, 150) : '.'));
            await alert('failed', 'XamePage payout of ' + naira(last.principal) + ' failed. The money is back in the platform account for the next daily payout. ' + why.slice(0, 120), 24 * HOUR);
        }
        if (local.slice(11, 16) < s.time || st.openedDay === day) return;
        await put('state', { openedDay: day });
        const later = ' Next try tomorrow at ' + s.time + '.';
        const bad = problems();
        if (bad.length) { await note('Stopped: ' + bad.join('; ') + '.'); return alert('settings', 'XamePage payout is stopped: ' + bad.join('; ') + '. Fix it in Render.', 24 * HOUR); }
        const e = await earnings(), want = Math.min(s.max, e.free - fee(Math.min(s.max, e.free)));
        if (want < s.min) return note('Not enough earnings yet: ' + naira(e.free) + ' free, ' + naira(s.min + fee(s.min)) + ' needed.' + later);
        let cash;
        try { cash = (await payoutBalance()).available; }
        catch (err) { await note(err.message + '.' + later); return alert('cash', 'XamePage payout of ' + naira(want) + ' did not go: ' + err.message + '.' + later, 24 * HOUR - 10 * MIN); }
        const room = Math.floor(cash - s.reserve), amount = Math.floor(Math.min(want, room - fee(Math.min(want, Math.max(0, room)))));
        if (amount < s.min) {
            await note('Flutterwave is too low: ' + naira(cash) + ' available, and ' + naira(s.reserve) + ' stays there.' + later);
            return alert('cash', 'XamePage payout of ' + naira(want) + ' did not go. Flutterwave has only ' + naira(cash) + ' available.' + later, 24 * HOUR - 10 * MIN);
        }
        const rows = await ofDay(day);
        const b = bank(), f = fee(amount), reference = 'xametel-sweep-' + day + (rows.length ? '-' + (rows.length + 1) : '');
        const print = require('crypto').createHash('sha256').update(JSON.stringify([b.code, b.acct, amount, 'NGN', f, b.name, reference])).digest('hex');
        const held = await reserve({ userId: platformWalletId, reference, requestFingerprint: print, principal: amount, fee: f, totalDebit: amount + f, currency: 'NGN', accountBank: b.code, accountNumber: b.acct, recipientName: b.name, label: 'XamePage earnings payout' });
        if (!held.created) return;
        await note('Paying out ' + naira(amount) + ' (' + reference + ').');
        let r;
        try { r = await flw('transfers', { account_bank: b.code, account_number: b.acct, amount, currency: 'NGN', narration: 'XamePage earnings', reference }); }
        catch (err) { await transition(platformWalletId, reference, ['reserved'], { status: 'unknown' }); return note('Payout of ' + naira(amount) + ' sent, waiting for Flutterwave to confirm.'); }
        const id = String((r.j && r.j.data && r.j.data.id) || ''), msg = String((r.j && r.j.message) || r.status).slice(0, 150);
        if (r.ok && r.j && r.j.status === 'success' && /^\d+$/.test(id)) return void await transition(platformWalletId, reference, ['reserved'], { status: 'submitted', providerReference: id });
        if ((r.status === 400 || r.status === 422) && r.j && r.j.status === 'error' && !id && !/reference|duplicate|exist/i.test(msg)) {
            await finalize(platformWalletId, reference, 'refunded');
            await put('state', { handled: reference });
            await note('Flutterwave refused the payout: ' + msg);
            return alert('failed', 'Flutterwave refused the XamePage payout of ' + naira(amount) + ': ' + msg + '.' + later, 24 * HOUR);
        }
        await transition(platformWalletId, reference, ['reserved', 'submitted'], { status: 'unknown' });
        await note('Payout of ' + naira(amount) + ' is not confirmed yet: ' + msg);
    }
    // Users' withdrawals need this money, so staff hear about a low balance even when the payout is off.
    async function watchCash() {
        if (!flwKey()) return;
        const s = await settings(), cash = (await payoutBalance()).available, st = (await get('state')) || {};
        if (cash < s.warn) { if (!st.lowSince) await put('state', { lowSince: new Date() }); return alert('low', 'Flutterwave has only ' + naira(cash) + ' available. Users\' bank withdrawals may fail. Please top it up.', 12 * HOUR); }
        if (st.lowSince) { const a = { ...(st.alerted || {}) }; delete a.low; await put('state', { lowSince: null, alerted: a }); }
    }
    const run = (name, lease, gap, fn) => withJobLock(name, lease, gap, async () => { try { await fn(); } catch (e) { say('Check failed: ' + e.message); } }).catch(() => {});
    setInterval(() => run('xametel_sweep', 3 * MIN, 50000, () => tick()), MIN).unref();
    setInterval(() => run('xamepay_cash_watch', 2 * MIN, 14 * MIN, watchCash), 5 * MIN).unref();

    const P = '/api/admin/xamepay/sweep';
    async function report() {
        const [s, st, e, payouts] = await Promise.all([settings(), get('state'), earnings(), WalletTransferLedger.find({ userId: platformWalletId, reference: /^xametel-sweep-/ }).sort({ createdAt: -1 }).limit(7).select('reference status principal createdAt').lean()]);
        let cash = null, cashError = ''; try { cash = await payoutBalance(); } catch (x) { cashError = x.message; }
        const own = s.alertIds.length ? s.alertIds : staffIds();
        return { success: true, settings: s, live: live(), problems: problems(), ...e, cash, cashError, note: (st && st.note) || '', noteAt: (st && st.noteAt) || null, alertsTo: own, payouts: payouts.map(p => ({ reference: p.reference, status: p.status, principal: p.principal, createdAt: p.createdAt })) };
    }
    const guard = fn => async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { await fn(req, res); } catch (e) { res.status(500).json({ success: false, message: e.message }); } };
    app.get(P, guard(async (req, res) => res.json(await report())));
    app.post(P, guard(async (req, res) => {
        const b = req.body || {}, no = m => res.status(400).json({ success: false, message: m }), whole = v => Number.isInteger(v) && v >= 0 && v <= 1e8;
        if (typeof b.enabled !== 'boolean') return no('Choose on or off.');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.time))) return no('Enter the time like 09:00.');
        if (!whole(b.min) || b.min < 1000) return no('The smallest payout must be at least ₦1,000.');
        if (!whole(b.max) || b.max < b.min) return no('The largest payout must not be below the smallest.');
        if (!whole(b.reserve) || !whole(b.warn)) return no('Enter the last two amounts as whole numbers.');
        if (!Array.isArray(b.alertIds) || b.alertIds.length > 10 || !b.alertIds.every(x => /^\d{6,20}$/.test(x))) return no('Check the XameIDs for alerts.');
        const known = await mongoose.model('User').find({ xameId: { $in: b.alertIds } }).select('xameId').lean(), missing = b.alertIds.filter(i => !known.some(u => u.xameId === i));
        if (missing.length) return no('No user with XameID ' + missing.join(', ') + '.');
        await put('main', { enabled: b.enabled, time: b.time, min: b.min, max: b.max, reserve: b.reserve, warn: b.warn, alertIds: b.alertIds, updatedAt: new Date() });
        console.log('XAMEPAY_SWEEP_V2 settings changed');
        return res.json(await report());
    }));
    console.log('XAMEPAY_SWEEP_V2 ready');
    return { tick, watchCash };
};
