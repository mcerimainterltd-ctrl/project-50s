// XAMEPAY_ESUSU_V1: Esusu (Ajo) contribution groups for XamePay. Members pay in each round and take turns receiving the pot.
// Off until switched on in the settings record. Each group keeps the terms its members agreed to when they joined.
// Every step moves wallet money and updates the group in one transaction, so money cannot be lost or counted twice.
'use strict';

const CURRENCY = 'NGN';
const DAY_MS = 24 * 3600 * 1000, HOUR_MS = 3600 * 1000;
const LIVE = ['forming', 'active'];
const FREQUENCIES = ['daily', 'weekly', 'monthly'];
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const appError = (status, code, message) => Object.assign(new Error(message), { esStatus: status, esCode: code });

// Due date of round n (1 = the start date).
function dueDate(startAt, frequency, n) {
    const d = new Date(startAt);
    if (frequency === 'daily') return new Date(d.getTime() + (n - 1) * DAY_MS);
    if (frequency === 'weekly') return new Date(d.getTime() + (n - 1) * 7 * DAY_MS);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + n - 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
    return d;
}

// XAMEPAY_ESUSU_CATCHUP_V1: the first payment is taken at the start; in groups made since, the rest are due at 9:00 am in Lagos.
function payDate(startAt, frequency, n, nine) {
    if (!nine || n === 1) return dueDate(startAt, frequency, n);
    const d = new Date(new Date(startAt).getTime() + HOUR_MS);
    return dueDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8)), frequency, n);
}

// XAMEPAY_ESUSU_TOGETHER_V1: payments that fit before the collection date; the last one is at least a day before it.
function countPayments(startAt, frequency, collectAt, nine) {
    let n = 0;
    while (n < 400 && payDate(startAt, frequency, n + 1, nine).getTime() <= new Date(collectAt).getTime() - DAY_MS) n++;
    return n;
}

module.exports = function installEsusu(deps) {
    const { app, mongoose, Wallet, PlatformRevenue, platformWalletId, requireWalletSessionOwner, verifyAdminSecret, convertCheckPin, withJobLock } = deps;
    const crypto = require('crypto');

    // Models
    const payment = { _id: false, userId: String, amount: Number, paid: { type: Number, default: 0 }, fromDeposit: { type: Number, default: 0 }, paidAt: { type: Date, default: null } };
    const groupSchema = new mongoose.Schema({
        reference:    { type: String, required: true },
        inviteCode:   { type: String, required: true, unique: true },
        organiserId:  { type: String, required: true },
        name:         { type: String, required: true },
        contribution: { type: Number, required: true, min: 1 },
        frequency:    { type: String, enum: FREQUENCIES, required: true },
        size:         { type: Number, required: true, min: 2 },
        order:        { type: String, enum: ['joined', 'random', 'chosen'], default: 'joined' },
        refillDeposit: { type: Boolean, default: false },         // XAMEPAY_ESUSU_TRUST_V1
        deposit:      { type: Number, required: true, min: 0 },   // security deposit per member
        graceDays:    { type: Number, required: true, min: 0 },
        feePercent:   { type: Number, required: true, min: 0 },
        status:       { type: String, enum: ['forming', 'active', 'completed', 'cancelled'], default: 'forming' },
        members:      [{ _id: false, userId: String, name: String, deposit: Number, joinedAt: Date,
                         saved: Number, missed: Number, paidOut: Number, fee: Number, collectedAt: Date }], // order = turn order
        rounds:       [{ _id: false, n: Number, recipientId: String, dueAt: Date, status: { type: String, default: 'open' },
                         paidOutAt: { type: Date, default: null }, paidOut: { type: Number, default: 0 }, fee: { type: Number, default: 0 }, payments: [payment] }],
        round:        { type: Number, default: 0 },
        held:         { type: Number, default: 0 },               // money the group holds now: deposits and unpaid-out contributions
        startAt:      { type: Date, default: null },
        nextActionAt: { type: Date, default: null },
        createdAt:    { type: Date, default: Date.now },
        cancelledAt:  { type: Date, default: null },              // XAMEPAY_CANCELLED_GROUPS_V1
        // XAMEPAY_ESUSU_TOGETHER_V1: rounds hold only the payments still open or just closed; savings are kept per member
        kind:         { type: String, enum: ['turns', 'together'], default: 'turns' },
        collectAt:    { type: Date, default: null },
        nine:         { type: Boolean, default: false },          // XAMEPAY_ESUSU_CATCHUP_V1
        keepTrying:   { type: Boolean, default: false },          // late payments are tried every hour until the collection date
        periods:      { type: Number, default: 0 },
        nextDueAt:    { type: Date, default: null },
        collectedAt:  { type: Date, default: null },
        exited:       [{ _id: false, userId: String, name: String, paidOut: Number, fee: Number, at: Date }],
        rev:          { type: Number, default: 0 }
    }, { versionKey: false });
    groupSchema.index({ organiserId: 1, reference: 1 }, { unique: true, name: 'esusu_organiser_reference_unique' });
    groupSchema.index({ 'members.userId': 1, status: 1 }, { name: 'esusu_member' });
    groupSchema.index({ nextActionAt: 1 }, { name: 'esusu_next_action' });
    const Group = mongoose.model('XamePayEsusuGroup', groupSchema);

    const settingSchema = new mongoose.Schema({
        key: { type: String, required: true, unique: true },
        enabled: Boolean, testUserIds: { type: [String], default: undefined }, custodianName: String,
        minContribution: Number, maxContribution: Number, maxMembers: Number, maxGroupsPerUser: Number,
        graceDays: Number, depositRounds: Number, feePercent: Number, togetherFeePercent: Number, updatedAt: Date
    }, { versionKey: false });
    const Setting = mongoose.model('XamePayEsusuSetting', settingSchema);
    const DEFAULTS = { enabled: false, testUserIds: [], custodianName: '', minContribution: 500, maxContribution: 100000,
        maxMembers: 12, maxGroupsPerUser: 3, graceDays: 3, depositRounds: 1, feePercent: 0, togetherFeePercent: 5 };
    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {};
        const out = {};
        for (const k of Object.keys(DEFAULTS)) out[k] = s[k] === undefined || s[k] === null ? DEFAULTS[k] : s[k];
        return out;
    }
    const canUse = (s, userId) => s.enabled === true || s.testUserIds.includes(userId);

    // Helpers
    const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
    const handled = (res, err, label) => {
        if (err && err.esCode) return fail(res, err.esStatus, err.esCode, err.message);
        console.error('XAMEPAY_ESUSU_V1 ' + label + ' failed:', err && err.message);
        return fail(res, 500, 'ESUSU_FAILED', 'Could not complete this right now. Check your groups before trying again.');
    };
    const cleanName = v => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 30).join('').trim();
    const naira = n => '₦' + Number(n).toLocaleString('en-NG');
    const newCode = () => Array.from(crypto.randomBytes(8), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

    async function inTransaction(fn) {
        const session = await mongoose.startSession();
        try {
            let out;
            await session.withTransaction(async () => { out = await fn(session); });
            return out;
        } finally { await session.endSession(); }
    }
    // Moves money in or out of a wallet. A debit returns null when the balance is too low.
    async function moveWallet(session, userId, delta, label, now) {
        if (!delta) return true;
        const id = 'es-' + crypto.randomBytes(9).toString('hex');
        const q = { xameId: userId, currency: { $in: [CURRENCY, '', null] } };
        if (delta < 0) q.balance = { $gte: -delta };
        return Wallet.findOneAndUpdate(q, { $inc: { balance: delta }, $set: { updatedAt: now }, $push: { transactions: { $each: [{
            id, ref: id, label, icon: '🤝', amount: Math.abs(delta), principal: Math.abs(delta), fee: 0, type: delta < 0 ? 'debit' : 'credit',
            status: 'Completed', currency: CURRENCY, ts: now }], $position: 0, $slice: 100 } } }, { new: true, session });
    }
    async function creditOrStop(session, userId, amount, label, now) {
        if (amount > 0 && !(await moveWallet(session, userId, amount, label, now))) throw new Error('wallet cannot be credited: ' + userId);
    }
    async function save(session, g) {
        const r = await Group.updateOne({ _id: g._id, rev: g.rev }, { $set: { status: g.status, members: g.members, rounds: g.rounds, round: g.round,
            held: money(g.held), startAt: g.startAt, nextActionAt: g.nextActionAt, cancelledAt: g.cancelledAt || null,
            periods: g.periods || 0, nextDueAt: g.nextDueAt || null, collectedAt: g.collectedAt || null, exited: g.exited || [] }, $inc: { rev: 1 } }, { session });
        if (r.matchedCount !== 1) throw appError(409, 'GROUP_CHANGED', 'This group has just changed. Please refresh.');
        g.rev++;
        return g;
    }
    const load = (session, id) => Group.findOne({ _id: id }).session(session).lean();

    async function checkPin(userId, pin) {
        const w = await Wallet.findOne({ xameId: userId }).lean();
        if (!w) throw appError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
        if (w.currency && w.currency !== CURRENCY) throw appError(400, 'CURRENCY', 'Esusu is only available for NGN wallets.');
        if (!w.transactionPin || !w.pinEnabled) throw appError(400, 'PIN_REQUIRED', 'Set and turn on your transaction PIN to use Esusu.');
        const r = await convertCheckPin(w, pin);
        if (!r.ok) throw appError(r.status, r.code, r.message);
    }
    async function displayName(userId) {
        const u = (await mongoose.model('User').findOne({ xameId: userId }).select('preferredName firstName lastName').lean()) || {};
        return cleanName(u.preferredName || [u.firstName, u.lastName].filter(Boolean).join(' ')) || 'Member';
    }

    const left = p => money(p.amount - p.paid);
    const owedBy = (g, userId) => money(g.rounds.reduce((t, r) => t + (r.status === 'paid' ? r.payments.filter(p => p.userId === userId).reduce((a, p) => a + left(p), 0) : 0), 0));

    // Brings one group up to date: late payments, the payments now due, the payout, and the end of the group.
    async function advance(id, now) {
        return inTransaction(async session => {
            const g = await load(session, id);
            if (!g || !['active', 'completed', 'forming'].includes(g.status)) return null;
            if (g.status === 'forming') { // not started within 30 days: everyone gets their deposit back
                if (!g.nextActionAt || g.nextActionAt > now) return null;
                return cancelInside(session, g, now);
            }
            if (g.kind === 'together') return g.status === 'active' ? advanceTogether(session, g, now) : null;
            const tag = r => g.name + ' · round ' + r.n + ' of ' + g.size;

            // Late payments from rounds already paid out go straight to the member who was short
            for (const r of g.rounds.filter(x => x.status === 'paid')) {
                for (const p of r.payments) {
                    const due = left(p);
                    if (due <= 0 || !(await moveWallet(session, p.userId, -due, 'Esusu late payment · ' + tag(r), now))) continue;
                    p.paid = p.amount; p.paidAt = now; r.paidOut = money(r.paidOut + due);
                    await creditOrStop(session, r.recipientId, due, 'Esusu late payment received · ' + tag(r), now);
                }
            }

            while (g.status === 'active' && g.rounds[g.round - 1].dueAt <= now) {
                const r = g.rounds[g.round - 1];
                for (const p of r.payments) {
                    const due = left(p);
                    if (due <= 0 || p.userId === r.recipientId) continue;
                    if (await moveWallet(session, p.userId, -due, 'Esusu payment · ' + tag(r), now)) { p.paid = p.amount; p.paidAt = now; g.held += due; }
                }
                const own = r.payments.find(p => p.userId === r.recipientId);
                const waiting = r.payments.some(p => p !== own && left(p) > 0);
                const grace = Math.min(g.graceDays, g.frequency === 'daily' ? 1 : g.graceDays) * DAY_MS;
                if (waiting && now.getTime() < r.dueAt.getTime() + grace) break;

                for (const p of r.payments) { // after the grace period, the security deposit covers what it can
                    const due = left(p);
                    if (due <= 0 || p === own) continue;
                    const m = g.members.find(x => x.userId === p.userId);
                    const use = Math.min(due, m.deposit);
                    if (use > 0) { m.deposit = money(m.deposit - use); p.paid = money(p.paid + use); p.fromDeposit = use; if (left(p) <= 0) p.paidAt = now; }
                }
                // The receiver's own payment, and anything they still owe from earlier rounds, is taken from the pot
                const cash = money(r.payments.reduce((t, p) => t + p.paid, 0));
                const ownDue = left(own);
                own.paid = own.amount; own.paidAt = now;
                const pot = money(cash + ownDue);
                const fee = Math.min(cash, money(pot * g.feePercent / 100));
                let net = money(cash - fee);
                for (const old of g.rounds.filter(x => x.status === 'paid')) {
                    const p = old.payments.find(x => x.userId === r.recipientId);
                    const take = Math.min(left(p), net);
                    if (take <= 0) continue;
                    p.paid = money(p.paid + take); if (left(p) <= 0) p.paidAt = now;
                    net = money(net - take); old.paidOut = money(old.paidOut + take);
                    await creditOrStop(session, old.recipientId, take, 'Esusu late payment received · ' + tag(old), now);
                }
                await creditOrStop(session, r.recipientId, net, 'Esusu payout · ' + tag(r), now);
                if (fee > 0) {
                    const settle = app.locals.xamepaySettlement; // XAMEPAY_SETTLEMENT_V1
                    await creditOrStop(session, settle ? await settle.account('esusu', session) : platformWalletId, fee, 'Esusu fee · ' + tag(r), now);
                    await PlatformRevenue.create([{ userId: r.recipientId, txRef: 'esusu-' + g._id + '-' + r.n, type: 'esusu_fee', amount: pot,
                        flwFee: 0, userFee: fee, ourMargin: fee, currency: CURRENCY }], { session });
                }
                g.held = money(g.held - cash);
                r.status = 'paid'; r.paidOutAt = now; r.paidOut = money(r.paidOut + net); r.fee = fee;
                if (g.round < g.size) { g.round++; continue; }
                g.status = 'completed';
                for (const m of g.members) {
                    await creditOrStop(session, m.userId, m.deposit, 'Esusu deposit returned · ' + g.name, now);
                    g.held = money(g.held - m.deposit); m.deposit = 0;
                }
            }
            // XAMEPAY_ESUSU_TRUST_V1
            const short = m => g.status === 'active' && g.refillDeposit === true ? money(g.deposit - m.deposit) : 0;
            for (const m of g.members) {
                const need = short(m);
                if (need <= 0 || owedBy(g, m.userId) > 0) continue;
                const now1 = g.rounds[g.round - 1];
                if (now1.dueAt <= now && now1.recipientId !== m.userId && now1.payments.some(p => p.userId === m.userId && left(p) > 0)) continue;
                if (await moveWallet(session, m.userId, -need, 'Esusu deposit refill · ' + g.name, now)) { m.deposit = money(m.deposit + need); g.held = money(g.held + need); }
            }
            const debt = g.members.some(m => short(m) > 0) || g.rounds.some(r => r.status === 'paid' && r.payments.some(p => left(p) > 0));
            const next = g.status === 'active' ? g.rounds[g.round - 1].dueAt : null;
            const retry = new Date(now.getTime() + HOUR_MS);
            g.nextActionAt = next && next <= now ? retry : (debt ? (next && next < retry ? next : retry) : next);
            return save(session, g);
        });
    }
    // XAMEPAY_ESUSU_TOGETHER_V1
    async function advanceTogether(session, g, now) {
        const grace = Math.min(g.graceDays, g.frequency === 'daily' ? 1 : g.graceDays) * DAY_MS, collect = g.collectAt <= now;
        while (g.round < g.periods && payDate(g.startAt, g.frequency, g.round + 1, g.nine) <= now) {
            g.round++;
            g.rounds.push({ n: g.round, recipientId: '', dueAt: payDate(g.startAt, g.frequency, g.round, g.nine), status: 'open', paidOutAt: null, paidOut: 0, fee: 0,
                payments: g.members.map(m => ({ userId: m.userId, amount: g.contribution, paid: 0, fromDeposit: 0, paidAt: null })) });
        }
        for (const r of g.rounds.filter(x => x.status === 'open')) {
            for (const p of r.payments) {
                const due = left(p);
                if (due <= 0 || !(await moveWallet(session, p.userId, -due, 'Esusu savings · ' + g.name + ' · payment ' + r.n + ' of ' + g.periods, now))) continue;
                p.paid = p.amount; p.paidAt = now; g.held = money(g.held + due);
                const m = g.members.find(x => x.userId === p.userId);
                m.saved = money((m.saved || 0) + due);
            }
            const unpaid = r.payments.filter(p => left(p) > 0);
            if (unpaid.length && !collect && (g.keepTrying === true || now.getTime() < new Date(r.dueAt).getTime() + grace)) continue;
            for (const p of unpaid) { const m = g.members.find(x => x.userId === p.userId); m.missed = (m.missed || 0) + 1; }
            r.status = 'closed'; r.paidOutAt = now;
        }
        g.rounds = g.rounds.filter(r => r.status === 'open' || now - new Date(r.paidOutAt) < 2 * DAY_MS);
        const retry = new Date(now.getTime() + HOUR_MS);
        if (collect) { // each member is paid on their own; one who cannot be paid yet is tried again and holds nobody up
            for (const m of g.members) if (!m.collectedAt && await payTogether(session, g, m, 'Esusu collection · ', now)) m.collectedAt = now;
            const done = g.members.every(m => m.collectedAt);
            if (done) { g.status = 'completed'; g.collectedAt = now; }
            g.nextDueAt = null; g.nextActionAt = done ? null : retry;
            return save(session, g);
        }
        g.nextDueAt = g.round < g.periods ? payDate(g.startAt, g.frequency, g.round + 1, g.nine) : null;
        g.nextActionAt = new Date(Math.min(new Date(g.collectAt).getTime(), g.nextDueAt ? g.nextDueAt.getTime() : Infinity, g.rounds.some(r => r.status === 'open') ? retry.getTime() : Infinity));
        return save(session, g);
    }
    // Pays one member their own savings, less the fee. False when the wallet cannot be credited.
    async function payTogether(session, g, m, label, now) {
        const saved = money(m.saved || 0), fee = money(saved * g.feePercent / 100), net = money(saved - fee);
        if (net > 0 && !(await moveWallet(session, m.userId, net, label + g.name, now))) return false;
        if (fee > 0) {
            const settle = app.locals.xamepaySettlement;
            await creditOrStop(session, settle ? await settle.account('esusu', session) : platformWalletId, fee, 'Esusu fee · ' + g.name, now);
            await PlatformRevenue.create([{ userId: m.userId, txRef: 'esusu-' + g._id + '-collect-' + m.userId, type: 'esusu_fee', amount: saved,
                flwFee: 0, userFee: fee, ourMargin: fee, currency: CURRENCY }], { session });
        }
        g.held = money(g.held - saved); m.paidOut = net; m.fee = fee;
        return true;
    }
    async function leaveTogether(session, g, m, now) {
        if (m.collectedAt || g.collectAt <= now) throw appError(409, 'COLLECTING', 'It is collection day. Your savings are on their way to your wallet.');
        if (!(await payTogether(session, g, m, 'Esusu savings returned · ', now))) throw appError(400, 'WALLET', 'Your wallet cannot receive this money right now.');
        g.exited = (g.exited || []).concat({ userId: m.userId, name: m.name, paidOut: m.paidOut, fee: m.fee, at: now });
        g.members = g.members.filter(x => x !== m);
        for (const r of g.rounds) r.payments = r.payments.filter(p => p.userId !== m.userId);
        if (!g.members.length) { g.status = 'completed'; g.nextActionAt = null; g.nextDueAt = null; g.rounds = []; }
        return save(session, g);
    }

    async function cancelInside(session, g, now) {
        for (const m of g.members) {
            await creditOrStop(session, m.userId, m.deposit, 'Esusu deposit returned · ' + g.name, now);
            g.held = money(g.held - m.deposit); m.deposit = 0;
        }
        g.status = 'cancelled'; g.nextActionAt = null; g.cancelledAt = now;
        return save(session, g);
    }

    async function runDueOnce(at) {
        const now = at || new Date();
        const due = await Group.find({ nextActionAt: { $lte: now } }).sort({ nextActionAt: 1 }).limit(300).select('_id').lean();
        for (const g of due) {
            try { await advance(g._id, now); }
            catch (e) {
                console.error('XAMEPAY_ESUSU_V1 group failed:', String(g._id), e.message);
                await Group.updateOne({ _id: g._id }, { $set: { nextActionAt: new Date(now.getTime() + 15 * 60 * 1000) } }).catch(() => {});
            }
        }
    }
    const runJob = () => { withJobLock('xamepay_esusu', 9 * 60000, 4 * 60000, () => runDueOnce())
        .catch(e => console.error('XAMEPAY_ESUSU_V1 job failed:', e.message)); };
    setInterval(runJob, 5 * 60 * 1000).unref();
    setTimeout(runJob, 150 * 1000).unref();

    // What a member may see: names and payment status, never other members' XameIDs.
    function togetherView(g, me) {
        const mine = g.rounds.filter(r => r.status === 'open').flatMap(r => r.payments.filter(p => me && p.userId === me.userId));
        const periods = g.startAt ? g.periods : countPayments(new Date(), g.frequency, g.collectAt, g.nine);
        return { collectAt: g.collectAt, keepTrying: g.keepTrying === true, periods, nextDueAt: g.nextDueAt || null, rounds: [], pot: money(g.contribution * periods),
            mySaved: me ? money(me.saved || 0) : 0, myMissed: me ? me.missed || 0 : 0, myLate: money(mine.reduce((a, p) => a + left(p), 0)),
            myPaidOut: me && me.collectedAt ? me.paidOut : 0, myFee: me && me.collectedAt ? me.fee : 0 };
    }
    function view(g, userId) {
        const nameOf = id => (g.members.find(m => m.userId === id) || (g.exited || []).find(m => m.userId === id) || {}).name || 'Member';
        const me = g.members.find(m => m.userId === userId);
        return { id: String(g._id), name: g.name, status: g.status, contribution: g.contribution, frequency: g.frequency, size: g.size, order: g.order, rev: g.rev, refillDeposit: g.refillDeposit === true,
            pot: money(g.contribution * g.size), depositPerMember: g.deposit, graceDays: g.frequency === 'daily' ? Math.min(1, g.graceDays) : g.graceDays, feePercent: g.feePercent,
            organiser: nameOf(g.organiserId), isOrganiser: g.organiserId === userId, isMember: Boolean(me), joined: g.members.length,
            inviteCode: g.status === 'forming' && me ? g.inviteCode : '', round: g.round, startAt: g.startAt,
            members: me ? g.members.map((m, i) => ({ turn: i + 1, name: m.name, me: m.userId === userId, owes: owedBy(g, m.userId) })) : [],
            rounds: me ? g.rounds.map(r => ({ n: r.n, receiver: nameOf(r.recipientId), mine: r.recipientId === userId, dueAt: r.dueAt, status: r.status, paidOut: r.paidOut,
                paidCount: r.payments.filter(p => left(p) <= 0).length, iPaid: r.payments.some(p => p.userId === userId && left(p) <= 0),
                unpaid: r.status === 'paid' || r.dueAt <= new Date() ? r.payments.filter(p => left(p) > 0).map(p => nameOf(p.userId)) : [] })) : [],
            myDeposit: me ? me.deposit : 0, iOwe: owedBy(g, userId), kind: g.kind || 'turns', ...(g.kind === 'together' ? togetherView(g, me) : {}) };
    }

    // An account or wallet currency cannot change while the user is in a group or still owes one
    async function busyGroup(userId) {
        if (await Group.countDocuments({ 'members.userId': userId, status: { $in: LIVE } })) return true;
        const done = await Group.find({ 'members.userId': userId, status: 'completed', nextActionAt: { $ne: null } }).lean();
        return done.some(g => owedBy(g, userId) > 0);
    }
    const BUSY = 'You are in an Esusu group. You can do this once the group has finished and nothing is owed.';
    app.post(['/api/wallet/convert/confirm', '/api/wallet/region'], async (req, res, next) => {
        const userId = String((req.body || {}).userId || '').trim();
        try {
            if (!userId || !(await busyGroup(userId))) return next();
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            return fail(res, 409, 'ESUSU_OPEN', BUSY);
        } catch (err) { return handled(res, err, 'currency guard'); }
    });
    app.post('/api/account/delete', async (req, res, next) => {
        const b = req.body || {}, userId = String(b.userId || '').trim();
        try {
            if (!userId || !b.password || !(await busyGroup(userId))) return next();
            const u = await mongoose.model('User').findOne({ xameId: userId }).lean();
            if (!u || !(await require('bcryptjs').compare(String(b.password), String(u.password || '')))) return next();
            return fail(res, 409, 'ESUSU_OPEN', BUSY);
        } catch (err) { return handled(res, err, 'delete guard'); }
    });
    app.post('/api/admin/delete-account', async (req, res, next) => {
        const userId = String((req.body || {}).xameId || '').trim();
        if (!userId) return next();
        if (!verifyAdminSecret(req, res)) return;
        try {
            if (await busyGroup(userId)) return fail(res, 409, 'ESUSU_OPEN', 'This user is in an Esusu group or still owes one.');
            return next();
        } catch (err) { return handled(res, err, 'admin delete guard'); }
    });

    // User routes
    app.get('/api/wallet/esusu', async (req, res) => {
        try {
            const userId = String(req.query.userId || '').trim();
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const [s, w, groups] = await Promise.all([getSettings(), Wallet.findOne({ xameId: userId }).select('balance currency pinEnabled').lean(),
                Group.find({ 'members.userId': userId, $or: [{ status: { $ne: 'cancelled' } }, { cancelledAt: { $gte: new Date(Date.now() - DAY_MS) } }] }).sort({ createdAt: -1 }).limit(50).lean()]);
            const available = canUse(s, userId) && Boolean(w && (!w.currency || w.currency === CURRENCY));
            return res.json({ success: true, available, visible: available || groups.length > 0, currency: CURRENCY, custodianName: s.custodianName,
                balance: w ? w.balance : 0, pinEnabled: Boolean(w && w.pinEnabled), minContribution: s.minContribution, maxContribution: s.maxContribution,
                maxMembers: s.maxMembers, graceDays: s.graceDays, depositRounds: s.depositRounds, feePercent: s.feePercent, togetherFeePercent: s.togetherFeePercent, frequencies: FREQUENCIES, terms: 4,
                groups: groups.map(g => view(g, userId)) });
        } catch (err) { return handled(res, err, 'list'); }
    });

    app.post('/api/wallet/esusu/create', async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim();
        try {
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const reference = String(b.reference || '');
            if (!/^[A-Za-z0-9_-]{16,64}$/.test(reference)) return fail(res, 400, 'BAD_REFERENCE', 'Invalid request. Please try again.');
            const prior = await Group.findOne({ organiserId: userId, reference }).lean();
            if (prior) return res.json({ success: true, duplicate: true, group: view(prior, userId) });
            const s = await getSettings();
            if (!canUse(s, userId)) return fail(res, 403, 'ESUSU_DISABLED', 'Esusu is not available yet.');
            const name = cleanName(b.name), contribution = Number(b.contribution), size = Number(b.size);
            if (!name) return fail(res, 400, 'BAD_NAME', 'Give the group a name.');
            if (!(contribution >= s.minContribution && contribution <= s.maxContribution) || contribution !== money(contribution)) {
                return fail(res, 400, 'BAD_AMOUNT', 'Each payment must be between ' + naira(s.minContribution) + ' and ' + naira(s.maxContribution) + '.');
            }
            if (!Number.isInteger(size) || size < 2 || size > s.maxMembers) return fail(res, 400, 'BAD_SIZE', 'A group can have 2 to ' + s.maxMembers + ' members.');
            if (!FREQUENCIES.includes(b.frequency)) return fail(res, 400, 'BAD_FREQUENCY', 'Choose daily, weekly or monthly.');
            const together = b.kind === 'together';
            let collectAt = null;
            if (together) {
                if (!(b.terms >= 3)) return fail(res, 409, 'UPDATE_APP', 'Please update XamePay to start this kind of group.');
                collectAt = /^\d{4}-\d{2}-\d{2}$/.test(String(b.collectOn)) ? new Date(b.collectOn + 'T09:00:00+01:00') : new Date(NaN); // 9:00 in Lagos
                if (!(collectAt.getTime() <= Date.now() + 368 * DAY_MS)) return fail(res, 400, 'BAD_DATE', 'Choose a collection date within the next 12 months.');
                if (countPayments(new Date(), b.frequency, collectAt, b.terms >= 4) < 2) return fail(res, 400, 'BAD_DATE', 'Choose a later collection date, so there are at least 2 payments.');
            }
            const deposit = together ? 0 : money(contribution * s.depositRounds);
            if (Number(b.deposit) !== deposit) return fail(res, 409, 'TERMS_CHANGED', 'The rules have changed. Please review them and try again.');
            await checkPin(userId, b.pin);
            const myName = await displayName(userId);
            const g = await inTransaction(async session => {
                const now = new Date();
                await takePlace(session, userId, deposit, name, s, now);
                const [doc] = await Group.create([{ reference, inviteCode: newCode(), organiserId: userId, name, contribution, frequency: b.frequency, size,
                    order: !together && (b.order === 'random' || (b.order === 'chosen' && b.terms >= 2)) ? b.order : 'joined', refillDeposit: !together && b.terms >= 2, nine: !together || b.terms >= 4, keepTrying: together && b.terms >= 4, deposit, graceDays: s.graceDays,
                    feePercent: together ? s.togetherFeePercent : s.feePercent, held: deposit, kind: together ? 'together' : 'turns', collectAt,
                    members: [{ userId, name: myName, deposit, joinedAt: now }], nextActionAt: new Date(Math.min(now.getTime() + 30 * DAY_MS, collectAt ? collectAt.getTime() : Infinity)), createdAt: now }], { session });
                return doc;
            });
            return res.json({ success: true, group: view(g, userId) });
        } catch (err) { return handled(res, err, 'create'); }
    });
    // Takes the security deposit first, so two requests at once queue on the wallet and cannot pass the group limit.
    async function takePlace(session, userId, deposit, name, s, now) {
        const mine = await Group.find({ 'members.userId': userId, status: { $in: ['active', 'completed'] }, nextActionAt: { $ne: null } }).session(session).lean();
        const owing = mine.find(x => owedBy(x, userId) > 0);
        if (owing) throw appError(409, 'ESUSU_OWING', 'You still owe ' + naira(owedBy(owing, userId)) + ' to ' + owing.name + '. Add money to your wallet; you can join a new group once it is paid.');
        if (!deposit) await Wallet.updateOne({ xameId: userId }, { $set: { updatedAt: now } }, { session }); // still queues two requests at once
        if (!(await moveWallet(session, userId, -deposit, 'Esusu security deposit · ' + name, now))) {
            throw appError(400, 'INSUFFICIENT_BALANCE', 'You need ' + naira(deposit) + ' in your wallet for the security deposit.');
        }
        if (await Group.countDocuments({ 'members.userId': userId, status: { $in: LIVE } }).session(session) >= s.maxGroupsPerUser) {
            throw appError(400, 'GROUP_LIMIT', 'You can be in up to ' + s.maxGroupsPerUser + ' groups at a time.');
        }
    }
    const byCode = code => Group.findOne({ inviteCode: String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '') });

    app.get('/api/wallet/esusu/preview', async (req, res) => {
        try {
            const userId = String(req.query.userId || '').trim();
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            if (!canUse(await getSettings(), userId)) return fail(res, 403, 'ESUSU_DISABLED', 'Esusu is not available yet.');
            const g = await byCode(req.query.code).lean();
            if (!g || g.status !== 'forming') return fail(res, 404, 'NOT_FOUND', 'No open group has this code.');
            return res.json({ success: true, group: view(g, userId) });
        } catch (err) { return handled(res, err, 'preview'); }
    });

    app.post('/api/wallet/esusu/join', async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim();
        try {
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const s = await getSettings();
            if (!canUse(s, userId)) return fail(res, 403, 'ESUSU_DISABLED', 'Esusu is not available yet.');
            const found = await byCode(b.code).lean();
            if (!found) return fail(res, 404, 'NOT_FOUND', 'No open group has this code.');
            if (found.members.some(m => m.userId === userId)) return res.json({ success: true, duplicate: true, group: view(found, userId) });
            if ((found.kind === 'together' && !(b.terms >= (found.keepTrying ? 4 : 3))) || ((found.refillDeposit || found.order === 'chosen') && !(b.terms >= 2))) return fail(res, 409, 'UPDATE_APP', 'Please update XamePay to join this group.');
            await checkPin(userId, b.pin);
            const myName = await displayName(userId);
            const g = await inTransaction(async session => {
                const now = new Date(), x = await load(session, found._id);
                if (x.members.some(m => m.userId === userId)) return x;
                if (x.status !== 'forming' || x.members.length >= x.size) throw appError(409, 'GROUP_FULL', 'This group is full or has already started.');
                await takePlace(session, userId, x.deposit, x.name, s, now);
                x.members.push({ userId, name: myName, deposit: x.deposit, joinedAt: now });
                x.held = money(x.held + x.deposit);
                return save(session, x);
            });
            return res.json({ success: true, group: view(g, userId) });
        } catch (err) { return handled(res, err, 'join'); }
    });

    // turns: the current turn numbers in their new order, for example [2, 1, 3]
    app.post('/api/wallet/esusu/arrange', async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim();
        try {
            if (!userId || !mongoose.isValidObjectId(b.id)) return fail(res, 400, 'BAD_REQUEST', 'Group not found.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const g = await inTransaction(async session => {
                const x = await load(session, String(b.id));
                if (!x || !x.members.some(m => m.userId === userId)) throw appError(404, 'NOT_FOUND', 'Group not found.');
                if (x.organiserId !== userId) throw appError(403, 'ORGANISER_ONLY', 'Only the organiser can do this.');
                if (x.status !== 'forming') throw appError(409, 'GROUP_STARTED', 'This group has already started or closed.');
                if (x.order !== 'chosen') throw appError(400, 'FIXED_ORDER', 'The turns in this group cannot be changed.');
                if (b.rev !== x.rev) throw appError(409, 'GROUP_CHANGED', 'This group has just changed. Please check the turns again.');
                const t = Array.isArray(b.turns) ? b.turns : [];
                if (t.length !== x.members.length || !x.members.every((m, i) => t.includes(i + 1))) throw appError(400, 'BAD_TURNS', 'Every member needs one turn.');
                x.members = t.map(n => x.members[n - 1]);
                return save(session, x);
            });
            return res.json({ success: true, group: view(g, userId) });
        } catch (err) { return handled(res, err, 'arrange'); }
    });

    // leave (member), cancel and start (organiser): only before the group starts
    for (const action of ['leave', 'cancel', 'start']) {
        app.post('/api/wallet/esusu/' + action, async (req, res) => {
            const b = req.body || {}, userId = String(b.userId || '').trim();
            try {
                if (!userId || !mongoose.isValidObjectId(b.id)) return fail(res, 400, 'BAD_REQUEST', 'Group not found.');
                if (!(await requireWalletSessionOwner(req, res, userId))) return;
                const now = new Date();
                const g = await inTransaction(async session => {
                    const x = await load(session, String(b.id));
                    const me = x && x.members.find(m => m.userId === userId);
                    if (!me) throw appError(404, 'NOT_FOUND', 'Group not found.');
                    const organiser = x.organiserId === userId;
                    if (action === 'leave' && x.kind === 'together' && x.status === 'active') return leaveTogether(session, x, me, now);
                    if (x.status !== 'forming') throw appError(409, 'GROUP_STARTED', 'This group has already started or closed.');
                    if (action === 'leave') {
                        if (organiser) throw appError(400, 'ORGANISER', 'As the organiser, you can cancel the group instead.');
                        await creditOrStop(session, userId, me.deposit, 'Esusu deposit returned · ' + x.name, now);
                        x.held = money(x.held - me.deposit);
                        x.members = x.members.filter(m => m !== me);
                        return save(session, x);
                    }
                    if (!organiser) throw appError(403, 'ORGANISER_ONLY', 'Only the organiser can do this.');
                    if (action === 'cancel') return cancelInside(session, x, now);
                    if (x.kind === 'together') {
                        if (x.members.length < 2) throw appError(400, 'NOT_FULL', 'At least 2 members must join before the group can start.');
                        x.periods = countPayments(now, x.frequency, x.collectAt, x.nine);
                        if (x.periods < 2) throw appError(400, 'BAD_DATE', 'The collection date is now too close. Cancel this group and start one with a later date.');
                        for (const m of x.members) { m.saved = 0; m.missed = 0; }
                        x.status = 'active'; x.round = 0; x.startAt = now; x.nextActionAt = now;
                        return save(session, x);
                    }
                    if (x.members.length !== x.size) throw appError(400, 'NOT_FULL', 'The group can start when all ' + x.size + ' members have joined.');
                    if (x.order === 'random') for (let i = x.members.length - 1; i > 0; i--) {
                        const j = crypto.randomInt(i + 1); [x.members[i], x.members[j]] = [x.members[j], x.members[i]];
                    }
                    x.rounds = x.members.map((m, i) => ({ n: i + 1, recipientId: m.userId, dueAt: payDate(now, x.frequency, i + 1, x.nine), status: 'open', paidOutAt: null, paidOut: 0, fee: 0,
                        payments: x.members.map(p => ({ userId: p.userId, amount: x.contribution, paid: 0, fromDeposit: 0, paidAt: null })) }));
                    x.status = 'active'; x.round = 1; x.startAt = now; x.nextActionAt = now;
                    return save(session, x);
                });
                let latest = g;
                if (action === 'start') {
                    try { latest = (await advance(g._id, new Date())) || g; } catch (e) { console.error('XAMEPAY_ESUSU_V1 first round will be retried:', String(g._id), e.message); }
                }
                return res.json({ success: true, group: view(latest, userId) });
            } catch (err) { return handled(res, err, action); }
        });
    }

    // XAMEPAY_INVITE_PAGE_V1: public page with a Copy button. No lookup, so it reveals nothing about the group.
    app.get('/group/:code', (req, res, next) => {
        const code = String(req.params.code || '').toUpperCase();
        if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) return next();
        res.set('Cache-Control', 'no-store').type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>XamePay group invite</title><meta property="og:title" content="XamePay group invite"><meta property="og:description" content="Tap to copy the invite code">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#04231B;color:#fff;font-family:system-ui,sans-serif}
main{width:100%;max-width:400px;background:#0A3327;border-radius:18px;padding:28px;text-align:center}h1{font-size:20px;margin:0 0 6px}p{color:#8FB5A5;margin:0 0 18px;line-height:1.5}
#code{color:#E6C978;font-size:34px;font-weight:800;letter-spacing:5px;margin:18px 0;user-select:all;overflow-wrap:anywhere}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#E6C978;color:#000;font-size:17px;font-weight:700}ol{text-align:left;color:#cfe3da;line-height:1.7;padding-left:20px;margin:22px 0 0}</style></head>
<body><main><h1>You're invited to a group</h1><p>XamePay Contribution Groups (Esusu)</p><div id="code">${code}</div>
<button id="copy">Copy code</button>
<ol><li>Copy the code</li><li>Open XamePay</li><li>Tap Contribution Groups (Esusu), then Join with a code</li><li>Paste the code and read the rules before you join</li></ol></main>
<script>document.getElementById('copy').onclick=async function(){var b=this,t=document.getElementById('code'),ok=false;
try{await navigator.clipboard.writeText(t.textContent);ok=true}catch(e){var r=document.createRange();r.selectNodeContents(t);var s=getSelection();s.removeAllRanges();s.addRange(r);try{ok=document.execCommand('copy')}catch(x){}}
b.textContent=ok?'Copied':'Press and hold the code to copy it'}</script></body></html>`);
    });

    // Admin: settings and totals
    app.get('/api/admin/xamepay/esusu', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const [settings, totals] = await Promise.all([getSettings(), Group.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, held: { $sum: '$held' } } }])]);
            return res.json({ success: true, settings, totals });
        } catch (err) { return handled(res, err, 'admin read'); }
    });
    app.post('/api/admin/xamepay/esusu', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, set = {};
            const limits = { minContribution: [1, 1e7], maxContribution: [1, 1e7], maxMembers: [2, 30], maxGroupsPerUser: [1, 50], graceDays: [0, 14], depositRounds: [0, 12], feePercent: [0, 10], togetherFeePercent: [0, 10] };
            for (const k of Object.keys(limits)) {
                if (b[k] === undefined) continue;
                const n = Number(b[k]), whole = !/Contribution|Percent/.test(k);
                if (b[k] === '' || !(n >= limits[k][0] && n <= limits[k][1]) || (whole && !Number.isInteger(n))) return fail(res, 400, 'BAD_VALUE', k + ' must be between ' + limits[k].join(' and ') + '.');
                set[k] = n;
            }
            if (b.enabled !== undefined) {
                if (typeof b.enabled !== 'boolean') return fail(res, 400, 'BAD_VALUE', 'enabled must be true or false.');
                set.enabled = b.enabled;
            }
            if (b.custodianName !== undefined) set.custodianName = String(b.custodianName).trim().slice(0, 120);
            if (b.testUserIds !== undefined) {
                if (!Array.isArray(b.testUserIds)) return fail(res, 400, 'BAD_VALUE', 'testUserIds must be a list.');
                set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50);
            }
            const next = Object.assign(await getSettings(), set);
            if (next.maxContribution < next.minContribution) return fail(res, 400, 'BAD_VALUE', 'The maximum payment is below the minimum.');
            if (next.enabled && !next.custodianName) return fail(res, 400, 'NOT_READY', 'Before switching on for everyone, enter the institution holding the money.');
            set.updatedAt = new Date();
            await Setting.findOneAndUpdate({ key: 'main' }, { $set: set }, { new: true, upsert: true });
            return res.json({ success: true, settings: await getSettings() });
        } catch (err) { return handled(res, err, 'admin save'); }
    });

    console.log('XAMEPAY_ESUSU_V1 ready');
    return { runDueOnce, dueDate };
};
