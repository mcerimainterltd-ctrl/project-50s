// XAMEPAY_SETTLEMENT_V1: XamePage's own margin accounts for Esusu, Fixed Deposit and Investors, set in the Admin Console.
// Works after users are paid, never before, so a problem here cannot delay or reduce a user's money.
'use strict';

const DAY_MS = 24 * 3600 * 1000, CURRENCY = 'NGN';
const PRODUCTS = { esusu: 'Esusu', fixedDeposit: 'Fixed Deposit', investors: 'Investors' };
const NAMES = Object.keys(PRODUCTS);
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const down = n => Math.floor(n * 100) / 100; // never more than the balance
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });

module.exports = function installSettlement(deps) {
    const { app, mongoose, Wallet, PlatformRevenue, platformWalletId, requireWalletSessionOwner, verifyAdminSecret, withJobLock } = deps;
    const crypto = require('crypto');
    const User = () => mongoose.model('User');

    const shape = { key: { type: String, required: true, unique: true }, alertUserId: String, partnerRatePercent: Number, investorsFeePercent: Number,
        interestSince: Date, updatedAt: Date };
    for (const p of NAMES) { shape[p + 'AccountId'] = String; shape[p + 'Move'] = Boolean; shape[p + 'Keep'] = Number; }
    const Setting = mongoose.model('XamePaySettlementSetting', new mongoose.Schema(shape, { versionKey: false }));
    const entrySchema = new mongoose.Schema({
        key: { type: String, required: true, unique: true }, product: String, type: { type: String }, // interest or move
        amount: Number, covered: { type: Number, default: 0 }, open: { type: Boolean, default: false }, createdAt: { type: Date, default: Date.now }
    }, { versionKey: false });
    entrySchema.index({ product: 1, open: 1, createdAt: 1 });
    const Entry = mongoose.model('XamePaySettlementEntry', entrySchema);

    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {};
        const out = { alertUserId: s.alertUserId || '', partnerRatePercent: s.partnerRatePercent || 0, investorsFeePercent: s.investorsFeePercent || 0, interestSince: s.interestSince || null };
        for (const p of NAMES) { out[p + 'AccountId'] = s[p + 'AccountId'] || ''; out[p + 'Move'] = s[p + 'Move'] === true; out[p + 'Keep'] = s[p + 'Keep'] || 0; }
        return out;
    }
    const isNaira = w => Boolean(w) && (!w.currency || w.currency === CURRENCY);
    const ids = async () => { const s = await getSettings(); return NAMES.map(p => s[p + 'AccountId']).filter(Boolean); };
    // Where a product's margin goes. The main XamePage account is used when none is set or it cannot take the money.
    async function account(product, session) {
        const id = (await getSettings())[product + 'AccountId'];
        return id && isNaira(await Wallet.findOne({ xameId: id }).session(session).lean()) ? id : platformWalletId;
    }
    app.locals.xamepaySettlement = { account, ids };

    async function inTransaction(fn) {
        const session = await mongoose.startSession();
        try {
            let out;
            await session.withTransaction(async () => { out = await fn(session); });
            return out;
        } finally { await session.endSession(); }
    }
    async function moveWallet(session, userId, delta, label, now) {
        const id = 'st-' + crypto.randomBytes(9).toString('hex'), q = { xameId: userId, currency: { $in: [CURRENCY, '', null] } };
        if (delta < 0) q.balance = { $gte: -delta };
        const w = await Wallet.findOneAndUpdate(q, { $inc: { balance: delta }, $set: { updatedAt: now }, $push: { transactions: { $each: [{
            id, ref: id, label, icon: '🏛️', amount: Math.abs(delta), principal: Math.abs(delta), fee: 0, type: delta < 0 ? 'debit' : 'credit',
            status: 'Completed', currency: CURRENCY, ts: now }], $position: 0, $slice: 100 } } }, { new: true, session });
        if (!w) throw new Error('settlement money not moved: ' + userId);
    }

    // Interest already paid to depositors is taken from the Fixed Deposit account, as far as its balance allows.
    async function chargeInterest(s, now) {
        const Deposit = mongoose.models.XamePayFixedDeposit;
        if (!Deposit || !s.fixedDepositAccountId || !s.interestSince) return;
        const from = new Date(Math.max(new Date(s.interestSince).getTime(), now.getTime() - 7 * DAY_MS));
        const paid = await Deposit.find({ status: { $in: ['paid', 'renewed'] }, settledAt: { $gte: from } }).select('interest').lean();
        const known = new Set((await Entry.find({ key: { $in: paid.map(d => 'fd:' + d._id) } }).select('key').lean()).map(e => e.key));
        for (const d of paid) {
            if (!(d.interest > 0) || known.has('fd:' + d._id)) continue;
            try { await Entry.create([{ key: 'fd:' + d._id, product: 'fixedDeposit', type: 'interest', amount: money(d.interest), open: true, createdAt: now }]); }
            catch (e) { if (e.code !== 11000) throw e; }
        }
        for (const e of await Entry.find({ product: 'fixedDeposit', open: true }).sort({ createdAt: 1 }).limit(500).lean()) {
            const more = await inTransaction(async session => {
                const x = await Entry.findOne({ _id: e._id, open: true }).session(session).lean();
                const w = await Wallet.findOne({ xameId: s.fixedDepositAccountId }).session(session).lean();
                if (!x) return true;
                const need = money(x.amount - x.covered), take = !isNaira(w) ? 0 : w.balance >= need ? need : down(w.balance);
                if (take <= 0) return false;
                await moveWallet(session, s.fixedDepositAccountId, -take, 'Fixed Deposit interest paid to a depositor', now);
                const covered = money(x.covered + take);
                await Entry.updateOne({ _id: x._id }, { $set: { covered, open: money(x.amount - covered) > 0 } }, { session });
                return true;
            });
            if (!more) break;
        }
    }

    async function interestNeeds(now) {
        const Deposit = mongoose.models.XamePayFixedDeposit;
        const soon = new Date(now.getTime() + 30 * DAY_MS);
        const [[d], unpaid] = await Promise.all([
            Deposit ? Deposit.aggregate([{ $match: { status: { $in: ['active', 'held'] } } }, { $group: { _id: null, count: { $sum: 1 }, principal: { $sum: '$principal' }, interest: { $sum: '$interest' },
                years: { $sum: { $multiply: ['$principal', { $divide: ['$days', 365] }] } }, due30: { $sum: { $cond: [{ $lte: ['$maturesAt', soon] }, '$interest', 0] } } } }]) : [],
            Entry.find({ product: 'fixedDeposit', open: true }).select('amount covered').lean()]);
        const t = d || { count: 0, principal: 0, interest: 0, years: 0, due30: 0 };
        return { count: t.count, principal: money(t.principal), interest: money(t.interest), due30: money(t.due30),
            uncovered: money(unpaid.reduce((a, e) => a + e.amount - e.covered, 0)), income: rate => money(t.years * rate / 100) };
    }

    // Once a day, sends what is above the amount to keep to the main XamePage account.
    async function moveMargins(s, now) {
        if (!NAMES.some(p => s[p + 'Move'])) return;
        const needs = await interestNeeds(now);
        for (const p of NAMES) {
            const id = s[p + 'AccountId'], key = 'move:' + p + ':' + now.toISOString().slice(0, 10);
            if (!s[p + 'Move'] || !id || await Entry.findOne({ key }).lean()) continue;
            const keep = s[p + 'Keep'] + (p === 'fixedDeposit' ? needs.due30 + needs.uncovered : 0);
            try {
                await inTransaction(async session => {
                    const w = await Wallet.findOne({ xameId: id }).session(session).lean();
                    const amount = isNaira(w) ? down(w.balance - keep) : 0;
                    if (amount < 1) return;
                    await Entry.create([{ key, product: p, type: 'move', amount, covered: amount, createdAt: now }], { session });
                    await moveWallet(session, id, -amount, PRODUCTS[p] + ' margin moved to the main XamePage account', now);
                    await moveWallet(session, platformWalletId, amount, PRODUCTS[p] + ' margin', now);
                });
            } catch (e) { if (e.code !== 11000) console.error('XAMEPAY_SETTLEMENT_V1 move failed:', p, e.message); }
        }
    }

    async function warnIfLow(s, now) {
        const send = app.locals.xamepayNotify;
        if (!send || !s.alertUserId || !s.fixedDepositAccountId) return;
        const needs = await interestNeeds(now);
        const w = await Wallet.findOne({ xameId: s.fixedDepositAccountId }).lean(), have = Math.max(0, (w && w.balance) || 0);
        if (needs.uncovered > 0) await send([{ userId: s.alertUserId, key: 'settle:short:' + now.toISOString().slice(0, 10), title: 'Fixed Deposit account is short',
            body: 'Depositors were paid in full, but the account still owes ' + naira(needs.uncovered) + ' of that interest. Please add money to it.' }]);
        else if (needs.due30 > have) await send([{ userId: s.alertUserId, key: 'settle:low:' + Math.floor(now.getTime() / (7 * DAY_MS)), title: 'Fixed Deposit account is low',
            body: naira(needs.due30) + ' interest is due within 30 days and the account has ' + naira(have) + '. Please add ' + naira(money(needs.due30 - have)) + '.' }]);
    }

    async function runOnce(at) {
        const now = at || new Date(), s = await getSettings();
        for (const step of [chargeInterest, moveMargins, warnIfLow]) {
            try { await step(s, now); } catch (e) { console.error('XAMEPAY_SETTLEMENT_V1 ' + step.name + ' failed:', e.message); }
        }
    }
    const runJob = () => { withJobLock('xamepay_settlement', 9 * 60000, 4 * 60000, () => runOnce()).catch(e => console.error('XAMEPAY_SETTLEMENT_V1 job failed:', e.message)); };
    setInterval(runJob, 5 * 60 * 1000).unref();
    setTimeout(runJob, 240 * 1000).unref();

    // An account in use here cannot be deleted or change currency
    const fail = (res, status, message) => res.status(status).json({ success: false, code: 'SETTLEMENT', message });
    const BUSY = 'XamePage uses this account for settlement. Remove it in the Admin Console first.';
    const guard = (paths, allowed) => app.post(paths, async (req, res, next) => {
        try {
            const b = req.body || {}, id = String(b.userId || b.xameId || '').trim();
            if (!id || !(await ids()).includes(id) || !(await allowed(req, res, id, b))) return res.headersSent ? undefined : next();
            return fail(res, 409, BUSY);
        } catch (e) { console.error('XAMEPAY_SETTLEMENT_V1 guard failed:', e.message); return fail(res, 500, 'Could not complete this right now. Please try again.'); }
    });
    guard(['/api/wallet/convert/confirm', '/api/wallet/region'], (req, res, id) => requireWalletSessionOwner(req, res, id));
    guard('/api/admin/delete-account', (req, res) => verifyAdminSecret(req, res));
    guard('/api/account/delete', async (req, res, id, b) => {
        const u = b.password && await User().findOne({ xameId: id }).lean();
        return Boolean(u) && require('bcryptjs').compare(String(b.password), String(u.password || ''));
    });

    // Admin: settings and figures
    async function report() {
        const now = new Date(), s = await getSettings(), needs = await interestNeeds(now), accounts = {};
        for (const p of [...NAMES, 'main']) {
            const id = p === 'main' ? platformWalletId : s[p + 'AccountId'];
            const [u, w] = id ? await Promise.all([User().findOne({ xameId: id }).select('preferredName firstName lastName').lean(), Wallet.findOne({ xameId: id }).select('balance').lean()]) : [];
            accounts[p] = { id, name: u ? u.preferredName || [u.firstName, u.lastName].filter(Boolean).join(' ') : '', balance: money((w && w.balance) || 0) };
        }
        const [fees, interest, moved, esusu, fd] = await Promise.all([
            PlatformRevenue.aggregate([{ $match: { type: 'esusu_fee' } }, { $group: { _id: null, total: { $sum: '$ourMargin' }, count: { $sum: 1 } } }]),
            Entry.aggregate([{ $match: { type: 'interest' } }, { $group: { _id: null, total: { $sum: '$covered' } } }]),
            Entry.aggregate([{ $match: { type: 'move' } }, { $group: { _id: '$product', total: { $sum: '$amount' } } }]),
            mongoose.models.XamePayEsusuSetting ? mongoose.models.XamePayEsusuSetting.findOne({ key: 'main' }).lean() : null,
            mongoose.models.XamePayFixedDepositSetting ? mongoose.models.XamePayFixedDepositSetting.findOne({ key: 'main' }).lean() : null]);
        const rates = ((fd && fd.products) || []).filter(x => x.active), partnerIncome = needs.income(s.partnerRatePercent);
        const warnings = [];
        for (const r of rates) if (s.partnerRatePercent > 0 && r.annualRatePercent >= s.partnerRatePercent) warnings.push(r.days + (r.days === 1 ? ' day' : ' days') + ': you pay users ' + r.annualRatePercent + '% but the partner pays you ' + s.partnerRatePercent + '%. No margin.');
        if (needs.count && !s.partnerRatePercent) warnings.push('Enter the rate the partner pays you, to see your margin.');
        if (needs.uncovered > 0) warnings.push('The Fixed Deposit account still owes ' + naira(needs.uncovered) + ' of interest already paid to depositors.');
        if (s.fixedDepositAccountId && needs.due30 > accounts.fixedDeposit.balance) warnings.push('Add ' + naira(money(needs.due30 - accounts.fixedDeposit.balance)) + ' to the Fixed Deposit account for interest due within 30 days.');
        return { settings: s, accounts, warnings, esusuFeePercent: (esusu && esusu.feePercent) || 0,
            esusu: { earned: money((fees[0] && fees[0].total) || 0), turns: (fees[0] && fees[0].count) || 0 },
            fixedDeposit: { open: needs.count, principal: needs.principal, interest: needs.interest, due30: needs.due30, uncovered: needs.uncovered,
                partnerIncome, margin: money(partnerIncome - needs.interest), interestPaid: money((interest[0] && interest[0].total) || 0) },
            moved: Object.fromEntries(moved.map(m => [m._id, money(m.total)])) };
    }
    app.get('/api/admin/xamepay/settlement', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try { return res.json({ success: true, ...(await report()) }); }
        catch (e) { console.error('XAMEPAY_SETTLEMENT_V1 read failed:', e.message); return fail(res, 500, 'Could not load the settlement accounts.'); }
    });
    app.post('/api/admin/xamepay/settlement', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, old = await getSettings(), set = {};
            for (const k of [...NAMES.map(p => p + 'AccountId'), 'alertUserId']) if (b[k] !== undefined) set[k] = String(b[k]).replace(/\s/g, '');
            for (const p of NAMES) if (b[p + 'Move'] !== undefined) {
                if (typeof b[p + 'Move'] !== 'boolean') return fail(res, 400, p + 'Move must be true or false.');
                set[p + 'Move'] = b[p + 'Move'];
            }
            const limits = { partnerRatePercent: [100, 'The partner rate'], investorsFeePercent: [20, 'The Investors fee'] };
            for (const p of NAMES) limits[p + 'Keep'] = [1e10, 'The amount to keep for ' + PRODUCTS[p]];
            for (const k of Object.keys(limits)) if (b[k] !== undefined) {
                const n = Number(b[k]);
                if (String(b[k]).trim() === '' || !(n >= 0 && n <= limits[k][0])) return fail(res, 400, limits[k][1] + ' must be between 0 and ' + limits[k][0] + '.');
                set[k] = n;
            }
            const next = { ...old, ...set }, used = NAMES.map(p => next[p + 'AccountId']).filter(Boolean);
            if (used.includes(platformWalletId)) return fail(res, 400, 'The main XamePage account cannot also be a settlement account.');
            if (new Set(used).size !== used.length) return fail(res, 400, 'Each product needs its own account.');
            for (const p of NAMES) {
                const id = next[p + 'AccountId'];
                if (id && id !== old[p + 'AccountId']) {
                    const [u, w] = await Promise.all([User().findOne({ xameId: id }).lean(), Wallet.findOne({ xameId: id }).lean()]);
                    if (!u) return fail(res, 400, PRODUCTS[p] + ': no account has the XameID ' + id + '.');
                    if (!w) return fail(res, 400, PRODUCTS[p] + ': open XamePay once on ' + id + ' so its wallet is created.');
                    if (!isNaira(w)) return fail(res, 400, PRODUCTS[p] + ': the wallet of ' + id + ' must be in NGN.');
                }
                if (next[p + 'Move'] && !id) return fail(res, 400, PRODUCTS[p] + ': enter its account before turning on daily moves.');
            }
            if (next.alertUserId && next.alertUserId !== old.alertUserId && !(await User().findOne({ xameId: next.alertUserId }).lean())) return fail(res, 400, 'No account has the XameID ' + next.alertUserId + ' for warnings.');
            if (next.fixedDepositAccountId && !old.interestSince) set.interestSince = new Date();
            set.updatedAt = new Date();
            await Setting.findOneAndUpdate({ key: 'main' }, { $set: set }, { new: true, upsert: true });
            return res.json({ success: true, ...(await report()) });
        } catch (e) { console.error('XAMEPAY_SETTLEMENT_V1 save failed:', e.message); return fail(res, 500, 'Could not save. Please try again.'); }
    });

    console.log('XAMEPAY_SETTLEMENT_V1 ready');
    return { runOnce };
};
