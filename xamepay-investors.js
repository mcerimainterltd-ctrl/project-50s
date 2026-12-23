// XAMEPAY_INVESTORS_V1: Investor opportunities. Shows what a registered partner offers and records who is interested.
// It takes no money: there is no wallet access in this file.
'use strict';

const RISKS = ['Low', 'Medium', 'High'], STATUSES = ['draft', 'published', 'closed'];
const TEXTS = { title: 80, provider: 120, secNumber: 60, summary: 200, details: 4000, returns: 200, riskNote: 1000, duration: 60 };
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const clean = (v, max) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[ ]+/g, ' ').trim()).slice(0, max).join('');
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });

module.exports = function installInvestors(deps) {
    const { app, mongoose, requireWalletSessionOwner, verifyAdminSecret } = deps;

    // XAMEPAY_INVESTORS_PIN_V1: pinned items are listed first
    const shape = { pinned: { type: Boolean, default: false }, minAmount: { type: Number, default: 0 }, risk: { type: String, enum: RISKS, default: 'High' }, status: { type: String, enum: STATUSES, default: 'draft' },
        closesAt: { type: Date, default: null }, createdAt: { type: Date, default: Date.now }, updatedAt: Date };
    for (const k of Object.keys(TEXTS)) shape[k] = { type: String, default: '' };
    const Item = mongoose.model('XamePayOpportunity', new mongoose.Schema(shape, { versionKey: false }));
    const interestSchema = new mongoose.Schema({
        opportunityId: { type: String, required: true }, userId: { type: String, required: true }, amount: { type: Number, required: true },
        contacted: { type: Boolean, default: false }, createdAt: { type: Date, default: Date.now }
    }, { versionKey: false });
    interestSchema.index({ opportunityId: 1, userId: 1 }, { unique: true, name: 'investor_interest_unique' });
    interestSchema.index({ userId: 1 }, { name: 'investor_interest_user' });
    const Interest = mongoose.model('XamePayInvestorInterest', interestSchema);
    const Setting = mongoose.model('XamePayInvestorSetting', new mongoose.Schema({
        key: { type: String, required: true, unique: true }, enabled: Boolean, testUserIds: { type: [String], default: undefined },
        partnerName: String, partnerSecNumber: String, updatedAt: Date }, { versionKey: false }));

    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {};
        return { enabled: s.enabled === true, testUserIds: s.testUserIds || [], partnerName: s.partnerName || '', partnerSecNumber: s.partnerSecNumber || '' };
    }
    const fail = (res, status, message) => res.status(status).json({ success: false, code: 'INVESTORS', message });
    const broke = (res, label, e) => { console.error('XAMEPAY_INVESTORS_V1 ' + label + ' failed:', e.message); return fail(res, 500, 'Could not complete this right now. Please try again.'); };
    const isTester = (s, userId) => s.testUserIds.includes(userId);
    // The public only ever sees offers that carry the provider's SEC registration number.
    const mayOpen = (s, userId) => isTester(s, userId) || (s.enabled && Boolean(s.partnerName && s.partnerSecNumber));
    const maySee = (s, userId, x) => isTester(s, userId) || Boolean(x.secNumber);
    const open = (x, now) => x.status === 'published' && (!x.closesAt || new Date(x.closesAt) > now);
    const view = x => ({ id: String(x._id), title: x.title, provider: x.provider, secNumber: x.secNumber, summary: x.summary, details: x.details, returns: x.returns,
        risk: x.risk, riskNote: x.riskNote, duration: x.duration, minAmount: x.minAmount, closesAt: x.closesAt });

    // User routes
    const user = (method, path, fn) => app[method](path, async (req, res) => {
        try {
            const b = method === 'get' ? req.query : req.body || {}, userId = String(b.userId || '').trim();
            if (!userId) return fail(res, 400, 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            return await fn(userId, b, res, await getSettings());
        } catch (e) { return broke(res, path, e); }
    });
    user('get', '/api/wallet/investors', async (userId, b, res, s) => {
        if (!mayOpen(s, userId)) return res.json({ success: true, visible: false, items: [] });
        const now = new Date();
        const [items, mine] = await Promise.all([Item.find({ status: 'published' }).sort({ pinned: -1, createdAt: -1 }).limit(50).lean(), Interest.find({ userId }).lean()]);
        const amounts = new Map(mine.map(i => [i.opportunityId, i.amount]));
        return res.json({ success: true, visible: true, partnerName: s.partnerName, partnerSecNumber: s.partnerSecNumber,
            items: items.filter(x => open(x, now) && maySee(s, userId, x)).map(x => ({ ...view(x), myAmount: amounts.get(String(x._id)) || 0 })) });
    });
    user('post', '/api/wallet/investors/interest', async (userId, b, res, s) => {
        if (!mayOpen(s, userId)) return fail(res, 403, 'This section is not available yet.');
        const x = mongoose.isValidObjectId(b.id) ? await Item.findOne({ _id: String(b.id) }).lean() : null;
        if (!x || !open(x, new Date()) || !maySee(s, userId, x)) return fail(res, 404, 'This opportunity is no longer open.');
        const id = String(x._id);
        if (b.remove === true) { await Interest.deleteOne({ opportunityId: id, userId }); return res.json({ success: true, myAmount: 0 }); }
        const amount = Number(b.amount), least = Math.max(1, x.minAmount);
        if (!(amount >= least && amount <= 1e9) || amount !== money(amount)) return fail(res, 400, 'Enter an amount of ' + naira(least) + ' or more.');
        const before = await Interest.findOne({ opportunityId: id, userId }).lean();
        await Interest.updateOne({ opportunityId: id, userId }, { $set: { amount }, $setOnInsert: { contacted: false, createdAt: new Date() } }, { upsert: true });
        if (!before) alertStaff(x, amount).catch(e => console.warn('XAMEPAY_INVESTORS_V1 alert failed:', e.message));
        return res.json({ success: true, myAmount: amount });
    });
    // Tells the person who receives the low-balance warnings. No customer name or XameID is sent.
    async function alertStaff(x, amount) {
        const S = mongoose.models.XamePaySettlementSetting, send = app.locals.xamepayNotify;
        const to = S && ((await S.findOne({ key: 'main' }).lean()) || {}).alertUserId;
        if (!to || !send) return;
        const count = await Interest.countDocuments({ opportunityId: String(x._id) });
        await send([{ userId: to, key: 'inv:' + x._id + ':' + count, title: 'New interest: ' + x.title, body: 'Someone is interested in ' + naira(amount) + '. ' + count + ' so far. See the Investors tab in the Admin Console.' }]);
    }

    // Admin routes
    const admin = (method, path, fn) => app[method](path, async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try { return await fn(req.body || {}, res, req); } catch (e) { return broke(res, path, e); }
    });
    const A = '/api/admin/xamepay/investors';
    const everything = async () => {
        const [settings, items, counts] = await Promise.all([getSettings(), Item.find({}).sort({ pinned: -1, createdAt: -1 }).limit(200).lean(),
            Interest.aggregate([{ $group: { _id: '$opportunityId', people: { $sum: 1 }, total: { $sum: '$amount' } } }])]);
        const by = new Map(counts.map(c => [String(c._id), c])), now = new Date();
        return { success: true, settings, items: items.map(x => { const c = by.get(String(x._id)) || { people: 0, total: 0 };
            return { ...view(x), pinned: x.pinned === true, status: x.status, expired: x.status === 'published' && !open(x, now), people: c.people, total: money(c.total) }; }) };
    };
    admin('get', A, async (b, res) => res.json(await everything()));
    admin('post', A, async (b, res) => {
        const set = {};
        for (const k of ['partnerName', 'partnerSecNumber']) if (b[k] !== undefined) set[k] = clean(b[k], 120).replace(/\n/g, ' ');
        if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return fail(res, 400, 'enabled must be true or false.'); set.enabled = b.enabled; }
        if (b.testUserIds !== undefined) {
            if (!Array.isArray(b.testUserIds)) return fail(res, 400, 'testUserIds must be a list.');
            set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50);
        }
        const next = { ...(await getSettings()), ...set };
        if (next.enabled && !(next.partnerName && next.partnerSecNumber)) return fail(res, 400, 'Before showing this to everyone, enter the SEC-registered partner and its registration number.');
        set.updatedAt = new Date();
        await Setting.findOneAndUpdate({ key: 'main' }, { $set: set }, { new: true, upsert: true });
        return res.json(await everything());
    });
    admin('post', A + '/item', async (b, res) => {
        const set = {};
        for (const k of Object.keys(TEXTS)) set[k] = clean(b[k], TEXTS[k]);
        set.minAmount = b.minAmount === '' || b.minAmount == null ? 0 : Number(b.minAmount);
        if (!(set.minAmount >= 0 && set.minAmount <= 1e9) || set.minAmount !== money(set.minAmount)) return fail(res, 400, 'Enter a valid lowest amount.');
        if (!RISKS.includes(b.risk)) return fail(res, 400, 'Choose the risk: Low, Medium or High.');
        if (!STATUSES.includes(b.status)) return fail(res, 400, 'Choose draft, published or closed.');
        if (b.pinned !== undefined) set.pinned = b.pinned === true;
        set.risk = b.risk; set.status = b.status; set.closesAt = null;
        if (b.closesOn) {
            const d = /^\d{4}-\d{2}-\d{2}$/.test(String(b.closesOn)) ? new Date(b.closesOn + 'T23:59:59+01:00') : new Date(NaN); // end of that day in Lagos
            if (isNaN(d)) return fail(res, 400, 'Enter a valid closing date.');
            set.closesAt = d;
        }
        if (!set.title) return fail(res, 400, 'Enter a title.');
        if (set.status === 'published') {
            for (const [k, name] of [['provider', 'who offers it'], ['summary', 'a short summary'], ['details', 'the details'], ['riskNote', 'what could go wrong']]) if (!set[k]) return fail(res, 400, 'Before publishing, enter ' + name + '.');
            const words = [set.title, set.summary, set.details, set.returns, set.riskNote].join(' ').replace(/\b(not|never|no|isn't|aren't)\s+(\w+\s+)?guarantee[ds]?/gi, '');
            if (/guarantee|risk[- ]?free|no risk|cannot lose|can't lose/i.test(words)) return fail(res, 400, 'Remove words like "guaranteed" or "risk-free" before publishing. The SEC warns the public about offers that promise returns.');
        }
        set.updatedAt = new Date();
        if (b.id) {
            const r = mongoose.isValidObjectId(b.id) ? await Item.updateOne({ _id: String(b.id) }, { $set: set }) : { matchedCount: 0 };
            if (r.matchedCount !== 1) return fail(res, 404, 'That opportunity was not found.');
        } else await Item.create([set]);
        return res.json(await everything());
    });
    admin('get', A + '/people', async (b, res, req) => {
        const id = String(req.query.id || ''), list = await Interest.find({ opportunityId: id }).sort({ createdAt: -1 }).limit(500).lean();
        const users = await mongoose.model('User').find({ xameId: { $in: list.map(i => i.userId) } }).select('xameId preferredName firstName lastName').lean();
        const names = new Map(users.map(u => [u.xameId, u.preferredName || [u.firstName, u.lastName].filter(Boolean).join(' ')]));
        return res.json({ success: true, people: list.map(i => ({ userId: i.userId, name: names.get(i.userId) || (names.has(i.userId) ? 'No name' : 'Account closed'), amount: i.amount, contacted: i.contacted, at: i.createdAt })) });
    });
    admin('post', A + '/contacted', async (b, res) => {
        if (typeof b.contacted !== 'boolean') return fail(res, 400, 'contacted must be true or false.');
        const r = await Interest.updateOne({ opportunityId: String(b.id || ''), userId: String(b.userId || '') }, { $set: { contacted: b.contacted } });
        return r.matchedCount === 1 ? res.json({ success: true }) : fail(res, 404, 'That person was not found.');
    });

    console.log('XAMEPAY_INVESTORS_V1 ready');
    return { getSettings };
};
