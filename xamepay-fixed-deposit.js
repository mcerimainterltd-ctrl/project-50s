// XAMEPAY_FIXED_DEPOSIT_V1: fixed deposits for XamePay.
// Off until switched on in the settings record. Rates, durations and limits live in the database, so changing them
// needs no app release and no deploy. Each deposit keeps the rate it was opened with.
// Deposits already open are always paid at maturity, even when the feature is switched off.
'use strict';

const CURRENCY = 'NGN';
const DAY_MS = 24 * 3600 * 1000;
const OPEN = ['active', 'held'];
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const interestFor = (principal, ratePercent, days) => money(principal * (ratePercent / 100) * (days / 365));
const appError = (status, code, message) => Object.assign(new Error(message), { fdStatus: status, fdCode: code });

module.exports = function installFixedDeposit(deps) {
    const { app, mongoose, Wallet, requireWalletSessionOwner, verifyAdminSecret, convertCheckPin, withJobLock } = deps;

    // Models
    const depositSchema = new mongoose.Schema({
        userId:            { type: String, required: true },
        reference:         { type: String, required: true },
        name:              { type: String, default: '' }, // XAMEPAY_FIXED_DEPOSIT_NAMES_V1: chosen by the user
        currency:          { type: String, required: true, default: CURRENCY },
        principal:         { type: Number, required: true, min: 0.01 },
        days:              { type: Number, required: true, min: 1 },
        annualRatePercent: { type: Number, required: true, min: 0 },
        interest:          { type: Number, required: true, min: 0 },
        autoRenew:         { type: Boolean, default: false },
        status:            { type: String, enum: ['active', 'held', 'paid', 'renewed', 'withdrawn_early'], default: 'active' },
        startAt:           { type: Date, required: true },
        maturesAt:         { type: Date, required: true },
        settledAt:         { type: Date, default: null },
        paidToWallet:      { type: Number, default: 0 },
        heldReason:        { type: String, default: '' },
        nextTryAt:         { type: Date, default: null },
        renewedFrom:       { type: String, default: '' }
    }, { versionKey: false });
    depositSchema.index({ userId: 1, reference: 1 }, { unique: true, name: 'fixed_deposit_user_reference_unique' });
    depositSchema.index({ status: 1, maturesAt: 1 }, { name: 'fixed_deposit_due' });
    const Deposit = mongoose.model('XamePayFixedDeposit', depositSchema);

    const settingSchema = new mongoose.Schema({
        key:                  { type: String, required: true, unique: true },
        enabled:              { type: Boolean, default: false },
        testUserIds:          { type: [String], default: [] },
        custodianName:        { type: String, default: '' }, // licensed institution holding the funds, shown to users
        products:             [{ _id: false, days: Number, annualRatePercent: Number, minAmount: Number, maxAmount: Number, active: Boolean }],
        allowEarlyWithdrawal: { type: Boolean, default: true },
        maxOpenPerUser:       { type: Number, default: 5 },
        maxTotalPerUser:      { type: Number, default: 1000000 },
        updatedAt:            { type: Date, default: Date.now }
    }, { versionKey: false });
    const Setting = mongoose.model('XamePayFixedDepositSetting', settingSchema);

    async function getSettings() {
        const s = await Setting.findOne({ key: 'main' }).lean();
        return Object.assign({ enabled: false, testUserIds: [], custodianName: '', products: [],
            allowEarlyWithdrawal: true, maxOpenPerUser: 5, maxTotalPerUser: 1000000 }, s || {});
    }
    const canOpen = (s, userId) => s.enabled === true || (s.testUserIds || []).includes(userId);
    const liveProducts = s => (s.products || []).filter(p => p.active && p.annualRatePercent > 0)
        .sort((a, b) => a.days - b.days);

    // Helpers
    const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
    const handled = (res, err, label) => {
        if (err && err.fdCode) return fail(res, err.fdStatus, err.fdCode, err.message);
        console.error('XAMEPAY_FIXED_DEPOSIT_V1 ' + label + ' failed:', err && err.message);
        return fail(res, 500, 'FIXED_DEPOSIT_FAILED', 'Could not complete this right now. Check your deposits before trying again.');
    };
    const cleanName = v => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 30).join('').trim();
    const titled = (text, d) => text + (d.name ? ' · ' + d.name : '') + ' · ' + d.days + ' days';
    const view = d => ({ id: String(d._id), name: d.name || '', currency: d.currency, principal: d.principal, days: d.days,
        annualRatePercent: d.annualRatePercent, interest: d.interest, maturityAmount: money(d.principal + d.interest),
        autoRenew: Boolean(d.autoRenew), status: d.status, startAt: d.startAt, maturesAt: d.maturesAt,
        settledAt: d.settledAt, paidToWallet: d.paidToWallet });
    const entry = (id, label, amount, type, now) => ({ id, label, icon: '🏦', amount, principal: amount, fee: 0, type,
        status: 'Completed', ref: id, currency: CURRENCY, ts: now });
    const walletChange = (delta, item, now) => ({ $inc: { balance: delta }, $set: { updatedAt: now },
        $push: { transactions: { $each: [item], $position: 0, $slice: 100 } } });
    const walletMatch = userId => ({ xameId: userId, currency: { $in: [CURRENCY, '', null] } });

    async function inTransaction(fn) {
        const session = await mongoose.startSession();
        try {
            let out;
            await session.withTransaction(async () => { out = await fn(session); });
            return out;
        } finally { await session.endSession(); }
    }

    async function checkPin(userId, pin) {
        const w = await Wallet.findOne({ xameId: userId }).lean();
        if (!w) throw appError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
        if (!w.transactionPin || !w.pinEnabled) {
            throw appError(400, 'PIN_REQUIRED', 'Set and turn on your transaction PIN to use Fixed Deposit.');
        }
        const r = await convertCheckPin(w, pin);
        if (!r.ok) throw appError(r.status, r.code, r.message);
        return w;
    }

    // Settlement: marks the deposit first, then moves the money, all in one transaction
    async function settleMatured(id, now) {
        const s = await getSettings();
        try {
            return await inTransaction(async session => {
                const d = await Deposit.findOne({ _id: id, status: { $in: OPEN }, maturesAt: { $lte: now } }).session(session);
                if (!d) return null;
                const product = liveProducts(s).find(p => p.days === d.days);
                const renew = Boolean(d.autoRenew && canOpen(s, d.userId) && product &&
                    d.principal >= product.minAmount && d.principal <= product.maxAmount);
                const credit = renew ? d.interest : money(d.principal + d.interest);
                const done = await Deposit.findOneAndUpdate(
                    { _id: d._id, status: { $in: OPEN } },
                    { $set: { status: renew ? 'renewed' : 'paid', settledAt: now, paidToWallet: credit, heldReason: '' } },
                    { new: true, session });
                if (!done) return null;
                const label = renew ? titled('Fixed Deposit interest', d) + ' (renewed)' : titled('Fixed Deposit matured', d);
                if (credit > 0) {
                    const w = await Wallet.findOneAndUpdate(walletMatch(d.userId),
                        walletChange(credit, entry('fd-pay-' + d._id, label, credit, 'credit', now), now), { new: true, session });
                    if (!w) throw appError(409, 'PAYOUT_HELD', 'Wallet missing or not in ' + CURRENCY);
                }
                if (renew) {
                    await Deposit.create([{ userId: d.userId, reference: 'renew-' + d._id, name: d.name || '', currency: CURRENCY,
                        principal: d.principal, days: d.days, annualRatePercent: product.annualRatePercent,
                        interest: interestFor(d.principal, product.annualRatePercent, d.days), autoRenew: true,
                        startAt: now, maturesAt: new Date(now.getTime() + d.days * DAY_MS), renewedFrom: String(d._id) }], { session });
                }
                return done;
            });
        } catch (err) {
            if (!err || err.fdCode !== 'PAYOUT_HELD') throw err;
            // Never lost: stays open and is tried again every hour.
            await Deposit.updateOne({ _id: id, status: { $in: OPEN } },
                { $set: { status: 'held', heldReason: err.message, nextTryAt: new Date(now.getTime() + 3600 * 1000) } });
            console.error('XAMEPAY_FIXED_DEPOSIT_V1 payout held:', String(id), err.message);
            return null;
        }
    }

    async function settleDueOnce() {
        const now = new Date();
        const due = await Deposit.find({ status: { $in: OPEN }, maturesAt: { $lte: now },
            $or: [{ nextTryAt: null }, { nextTryAt: { $lte: now } }] }).sort({ maturesAt: 1 }).limit(500).select('_id').lean();
        for (const d of due) {
            try { await settleMatured(d._id, now); }
            catch (e) {
                console.error('XAMEPAY_FIXED_DEPOSIT_V1 settle failed:', String(d._id), e.message);
                await Deposit.updateOne({ _id: d._id, status: { $in: OPEN } },
                    { $set: { nextTryAt: new Date(now.getTime() + 15 * 60 * 1000) } }).catch(() => {});
            }
        }
    }
    const runJob = () => { withJobLock('xamepay_fixed_deposit', 9 * 60000, 4 * 60000, settleDueOnce)
        .catch(e => console.error('XAMEPAY_FIXED_DEPOSIT_V1 job failed:', e.message)); };
    setInterval(runJob, 5 * 60 * 1000).unref();
    setTimeout(runJob, 2 * 60 * 1000).unref();

    // A wallet with an open deposit keeps its currency, so the payout can always land
    app.post(['/api/wallet/convert/confirm', '/api/wallet/region'], async (req, res, next) => {
        let open = 0;
        const userId = String((req.body || {}).userId || '').trim();
        try { open = userId ? await Deposit.countDocuments({ userId, status: { $in: OPEN } }) : 0; } catch (_) { return next(); }
        if (!open) return next();
        try {
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            return fail(res, 409, 'FIXED_DEPOSIT_OPEN', 'You have an open Fixed Deposit. You can change this once it has been paid out.');
        } catch (err) { return handled(res, err, 'guard'); }
    });

    // An account with an open deposit cannot be deleted until the deposit has been paid out
    app.post('/api/admin/delete-account', async (req, res, next) => {
        const userId = String((req.body || {}).xameId || '').trim();
        if (!userId) return next();
        if (!verifyAdminSecret(req, res)) return;
        try {
            if (await Deposit.countDocuments({ userId, status: { $in: OPEN } })) {
                return fail(res, 409, 'FIXED_DEPOSIT_OPEN', 'This user has an open Fixed Deposit. It must be paid out before the account is deleted.');
            }
        } catch (err) { return handled(res, err, 'delete guard'); }
        return next();
    });

    // Self-service account deletion removes the wallet, so it also waits for open deposits.
    // The password is checked first, so nobody else can learn that a deposit exists.
    app.post('/api/account/delete', async (req, res, next) => {
        const b = req.body || {};
        const userId = String(b.userId || '').trim();
        if (!userId || !b.password) return next();
        try {
            if (!(await Deposit.countDocuments({ userId, status: { $in: OPEN } }))) return next();
            const user = await mongoose.model('User').findOne({ xameId: userId }).lean();
            if (!user || !(await require('bcryptjs').compare(String(b.password), String(user.password || '')))) return next();
            return fail(res, 409, 'FIXED_DEPOSIT_OPEN', 'You have an open Fixed Deposit. Withdraw it or wait until it is paid out before deleting your account.');
        } catch (err) { return handled(res, err, 'account delete guard'); }
    });

    // User routes
    app.get('/api/wallet/fixed-deposit', async (req, res) => {
        try {
            const userId = String(req.query.userId || '').trim();
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const [s, w, open, closed] = await Promise.all([getSettings(),
                Wallet.findOne({ xameId: userId }).select('balance currency pinEnabled').lean(),
                Deposit.find({ userId, status: { $in: OPEN } }).sort({ maturesAt: 1 }).lean(),
                Deposit.find({ userId, status: { $nin: OPEN } }).sort({ settledAt: -1 }).limit(50).lean()]);
            const inCurrency = Boolean(w && (!w.currency || w.currency === CURRENCY));
            const available = canOpen(s, userId) && inCurrency && liveProducts(s).length > 0;
            return res.json({ success: true, available, visible: available || open.length + closed.length > 0,
                currency: CURRENCY, custodianName: s.custodianName, allowEarlyWithdrawal: s.allowEarlyWithdrawal,
                maxTotalPerUser: s.maxTotalPerUser, pinEnabled: Boolean(w && w.pinEnabled), balance: w ? w.balance : 0,
                products: available ? liveProducts(s) : [], deposits: open.concat(closed).map(view) });
        } catch (err) { return handled(res, err, 'list'); }
    });

    app.post('/api/wallet/fixed-deposit/create', async (req, res) => {
        const b = req.body || {};
        const userId = String(b.userId || '').trim();
        try {
            if (!userId || !(await requireWalletSessionOwner(req, res, userId))) {
                if (!userId) fail(res, 400, 'BAD_REQUEST', 'Missing user.');
                return;
            }
            const reference = String(b.reference || '');
            if (!/^[A-Za-z0-9_-]{16,64}$/.test(reference) || reference.startsWith('renew-')) {
                return fail(res, 400, 'BAD_REFERENCE', 'Invalid request. Please try again.');
            }
            const prior = await Deposit.findOne({ userId, reference }).lean();
            if (prior) return res.json({ success: true, duplicate: true, deposit: view(prior) });

            const s = await getSettings();
            if (!canOpen(s, userId)) return fail(res, 403, 'FIXED_DEPOSIT_DISABLED', 'Fixed Deposit is not available yet.');
            const product = liveProducts(s).find(p => p.days === Number(b.days));
            if (!product) return fail(res, 400, 'BAD_DURATION', 'This duration is not available.');
            if (Number(b.annualRatePercent) !== product.annualRatePercent) {
                return fail(res, 409, 'RATE_CHANGED', 'The rate has changed. Please review the new rate and try again.');
            }
            const amount = Number(b.amount);
            if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount - money(amount)) > 1e-9) {
                return fail(res, 400, 'BAD_AMOUNT', 'Enter a valid amount.');
            }
            if (amount < product.minAmount || amount > product.maxAmount) {
                return fail(res, 400, 'AMOUNT_RANGE', 'Amount must be between ₦' + product.minAmount.toLocaleString('en-NG') +
                    ' and ₦' + product.maxAmount.toLocaleString('en-NG') + '.');
            }
            const name = cleanName(b.name);
            const w = await checkPin(userId, b.pin);
            if (w.currency && w.currency !== CURRENCY) return fail(res, 400, 'CURRENCY', 'Fixed Deposit is only available for NGN wallets.');

            let out;
            try {
                out = await inTransaction(async session => {
                    const now = new Date();
                    // Debit first: two requests at once then queue on this wallet, so the limits below cannot be passed.
                    const upd = await Wallet.findOneAndUpdate({ ...walletMatch(userId), balance: { $gte: amount } },
                        walletChange(-amount, entry('fd-open-' + reference, titled('Fixed Deposit opened', { name, days: product.days }), amount, 'debit', now), now),
                        { new: true, session });
                    if (!upd) throw appError(400, 'INSUFFICIENT_BALANCE', 'Insufficient balance.');
                    const open = await Deposit.find({ userId, status: { $in: OPEN } }).select('principal').session(session).lean();
                    if (open.length >= s.maxOpenPerUser) {
                        throw appError(400, 'DEPOSIT_COUNT_LIMIT', 'You can have up to ' + s.maxOpenPerUser + ' open deposits.');
                    }
                    if (money(open.reduce((t, d) => t + d.principal, 0) + amount) > s.maxTotalPerUser) {
                        throw appError(400, 'DEPOSIT_TOTAL_LIMIT', 'Your open deposits cannot be more than ₦' + s.maxTotalPerUser.toLocaleString('en-NG') + ' in total.');
                    }
                    const [d] = await Deposit.create([{ userId, reference, name, currency: CURRENCY, principal: amount, days: product.days,
                        annualRatePercent: product.annualRatePercent, interest: interestFor(amount, product.annualRatePercent, product.days),
                        autoRenew: b.autoRenew === true, startAt: now, maturesAt: new Date(now.getTime() + product.days * DAY_MS) }], { session });
                    return { deposit: d, balance: upd.balance };
                });
            } catch (err) {
                if (!err || err.code !== 11000) throw err;
                const d = await Deposit.findOne({ userId, reference }).lean();
                if (!d) throw err;
                return res.json({ success: true, duplicate: true, deposit: view(d) });
            }
            console.log('[XamePay fixed deposit] opened', userId, amount, product.days + 'd');
            return res.json({ success: true, deposit: view(out.deposit), balance: out.balance });
        } catch (err) { return handled(res, err, 'create'); }
    });

    app.post('/api/wallet/fixed-deposit/withdraw', async (req, res) => {
        const b = req.body || {};
        const userId = String(b.userId || '').trim();
        try {
            if (!userId || !mongoose.isValidObjectId(b.id)) return fail(res, 400, 'BAD_REQUEST', 'Deposit not found.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const d = await Deposit.findOne({ _id: String(b.id), userId }).lean();
            if (!d) return fail(res, 404, 'NOT_FOUND', 'Deposit not found.');
            if (!OPEN.includes(d.status)) return res.json({ success: true, duplicate: true, deposit: view(d) });
            if (d.maturesAt <= new Date()) return fail(res, 409, 'ALREADY_MATURED', 'This deposit has matured and is being paid with full interest.');
            const s = await getSettings();
            if (!s.allowEarlyWithdrawal) return fail(res, 403, 'EARLY_WITHDRAWAL_OFF', 'Early withdrawal is not available.');
            await checkPin(userId, b.pin);
            const out = await inTransaction(async session => {
                const now = new Date();
                const done = await Deposit.findOneAndUpdate({ _id: d._id, userId, status: 'active', maturesAt: { $gt: now } },
                    { $set: { status: 'withdrawn_early', settledAt: now, paidToWallet: d.principal } }, { new: true, session });
                if (!done) throw appError(409, 'DEPOSIT_CHANGED', 'This deposit has just changed. Please refresh.');
                const w = await Wallet.findOneAndUpdate(walletMatch(userId),
                    walletChange(d.principal, entry('fd-early-' + d._id, titled('Fixed Deposit withdrawn early', d), d.principal, 'credit', now), now),
                    { new: true, session });
                if (!w) throw appError(409, 'CURRENCY', 'Your wallet must be in NGN to receive this deposit.');
                return { deposit: done, balance: w.balance };
            });
            return res.json({ success: true, deposit: view(out.deposit), balance: out.balance });
        } catch (err) { return handled(res, err, 'withdraw'); }
    });

    app.post('/api/wallet/fixed-deposit/auto-renew', async (req, res) => {
        const b = req.body || {};
        const userId = String(b.userId || '').trim();
        try {
            if (!userId || !mongoose.isValidObjectId(b.id) || typeof b.autoRenew !== 'boolean') return fail(res, 400, 'BAD_REQUEST', 'Invalid request.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const d = await Deposit.findOneAndUpdate({ _id: String(b.id), userId, status: 'active' },
                { $set: { autoRenew: b.autoRenew } }, { new: true }).lean();
            if (!d) return fail(res, 404, 'NOT_FOUND', 'Deposit not found or already closed.');
            return res.json({ success: true, deposit: view(d) });
        } catch (err) { return handled(res, err, 'auto-renew'); }
    });

    app.post('/api/wallet/fixed-deposit/rename', async (req, res) => {
        const b = req.body || {};
        const userId = String(b.userId || '').trim();
        try {
            if (!userId || !mongoose.isValidObjectId(b.id) || typeof b.name !== 'string') return fail(res, 400, 'BAD_REQUEST', 'Invalid request.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const d = await Deposit.findOneAndUpdate({ _id: String(b.id), userId, status: { $in: OPEN } },
                { $set: { name: cleanName(b.name) } }, { new: true }).lean();
            if (!d) return fail(res, 404, 'NOT_FOUND', 'Deposit not found or already closed.');
            return res.json({ success: true, deposit: view(d) });
        } catch (err) { return handled(res, err, 'rename'); }
    });

    // Admin: settings and totals
    app.get('/api/admin/xamepay/fixed-deposit', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const [settings, totals, held] = await Promise.all([getSettings(),
                Deposit.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, principal: { $sum: '$principal' }, interest: { $sum: '$interest' } } }]),
                Deposit.find({ status: 'held' }).sort({ maturesAt: 1 }).limit(100).lean()]);
            return res.json({ success: true, settings, totals, held });
        } catch (err) { return handled(res, err, 'admin read'); }
    });

    app.post('/api/admin/xamepay/fixed-deposit', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {};
            const set = {};
            if (b.products !== undefined) {
                if (!Array.isArray(b.products)) return fail(res, 400, 'BAD_PRODUCTS', 'products must be a list.');
                set.products = b.products.map(p => ({ days: Number(p.days), annualRatePercent: Number(p.annualRatePercent),
                    minAmount: Number(p.minAmount), maxAmount: Number(p.maxAmount), active: p.active === true }));
                const bad = set.products.some(p => !Number.isInteger(p.days) || p.days < 1 || p.days > 3650 ||
                    !(p.annualRatePercent >= 0 && p.annualRatePercent <= 100) || !(p.minAmount > 0) || !(p.maxAmount >= p.minAmount));
                if (bad || new Set(set.products.map(p => p.days)).size !== set.products.length) {
                    return fail(res, 400, 'BAD_PRODUCTS', 'Check days, rate and amounts. Each duration can appear once.');
                }
            }
            for (const k of ['enabled', 'allowEarlyWithdrawal']) {
                if (b[k] === undefined) continue;
                if (typeof b[k] !== 'boolean') return fail(res, 400, 'BAD_VALUE', k + ' must be true or false.');
                set[k] = b[k];
            }
            for (const k of ['maxOpenPerUser', 'maxTotalPerUser']) {
                if (b[k] === undefined) continue;
                if (!(Number(b[k]) > 0)) return fail(res, 400, 'BAD_VALUE', k + ' must be above 0.');
                set[k] = Number(b[k]);
            }
            if (b.custodianName !== undefined) set.custodianName = String(b.custodianName).trim().slice(0, 120);
            if (b.testUserIds !== undefined) {
                if (!Array.isArray(b.testUserIds)) return fail(res, 400, 'BAD_VALUE', 'testUserIds must be a list.');
                set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50);
            }
            const next = Object.assign(await getSettings(), set);
            if (next.enabled && (!next.custodianName || !liveProducts(next).length)) {
                return fail(res, 400, 'NOT_READY', 'Before switching on for everyone, set custodianName and at least one active duration with a rate.');
            }
            set.updatedAt = new Date();
            const saved = await Setting.findOneAndUpdate({ key: 'main' }, { $set: set }, { new: true, upsert: true }).lean();
            return res.json({ success: true, settings: saved });
        } catch (err) { return handled(res, err, 'admin save'); }
    });

    console.log('XAMEPAY_FIXED_DEPOSIT_V1 ready');
    return { settleDueOnce, interestFor };
};
