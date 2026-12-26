// XAMEPAY_REQUESTS_V1: money requests between XamePay users. Saved, shown with Pay and Decline, and paid at most once.
'use strict';
const DAY = 86400000, KEEP = 7 * DAY;
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

module.exports = function installRequests(deps) {
    const { app, mongoose, Wallet, WalletTransferLedger, platformWalletId, serviceFee, requireWalletSessionOwner, emitTo } = deps;
    const schema = new mongoose.Schema({
        fromId: { type: String, required: true }, toId: { type: String, required: true }, amount: { type: Number, required: true }, currency: { type: String, required: true },
        note: { type: String, default: '' }, status: { type: String, enum: ['pending', 'paid', 'declined'], default: 'pending' },
        createdAt: { type: Date, default: Date.now }, doneAt: { type: Date, default: null }
    }, { versionKey: false });
    schema.index({ toId: 1, status: 1, createdAt: -1 });
    schema.index({ fromId: 1, createdAt: -1 });
    const Request = mongoose.model('XamePayRequest', schema);

    const dflt = String(process.env.WALLET_DEFAULT_CURRENCY || 'NGN').toUpperCase();
    const curOf = w => String((w && w.currency) || dflt).toUpperCase();
    const curIs = c => ({ $in: c === dflt ? [c, '', null] : [c] });
    const show = (c, n) => (c === 'NGN' ? '₦' : c + ' ') + Number(n).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    const clean = v => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 100).join('');
    const fail = (res, st, code, message) => res.status(st).json({ success: false, code, message });
    const nameOf = async id => { const u = await mongoose.model('User').findOne({ xameId: id }).select('firstName lastName preferredName').lean();
        return u && (u.preferredName || ((u.firstName || '') + ' ' + (u.lastName || '')).trim() || id); };
    const tell = (userId, key, title, body) => { const f = app.locals.xamepayNotify; if (f) Promise.resolve(f([{ userId, key, title, body }])).catch(() => {}); };
    const costs = r => { const fee = money(r.amount * serviceFee); return { fee, total: money(r.amount + fee) }; };
    const fresh = () => ({ $gte: new Date(Date.now() - KEEP) });
    const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('XAMEPAY_REQUESTS_V1:', e.message); if (!res.headersSent) fail(res, 503, 'UNCONFIRMED', 'We could not confirm that. Please try again. You will not be charged twice.'); } };
    const idOf = b => /^[a-f0-9]{24}$/i.test(String(b.id || '')) ? String(b.id) : null;

    app.locals.xamepayRequestCreate = wrap(async (req, res) => {
        const b = req.body || {}, fromId = String(b.fromId || '').trim(), toId = String(b.toId || '').trim(), amount = money(b.amount);
        if (!(await requireWalletSessionOwner(req, res, fromId))) return;
        if (!toId || toId === fromId) return fail(res, 400, 'BAD_USER', 'Choose who to ask.');
        if (!(amount >= 1 && amount <= 1e7)) return fail(res, 400, 'BAD_AMOUNT', 'Enter a valid amount.');
        const [me, other, mine, theirs] = await Promise.all([nameOf(fromId), nameOf(toId), Wallet.findOne({ xameId: fromId }).select('currency').lean(), Wallet.findOne({ xameId: toId }).select('currency').lean()]);
        if (!me || !other || !mine) return fail(res, 404, 'NOT_FOUND', 'User not found.');
        if (!theirs) return fail(res, 404, 'NO_WALLET', other + ' does not have a XamePay wallet yet.');
        const currency = curOf(mine);
        if (curOf(theirs) !== currency) return fail(res, 400, 'CURRENCY', other + "'s wallet uses a different currency.");
        if (await Request.countDocuments({ fromId, toId, status: 'pending', createdAt: fresh() }) >= 3) return fail(res, 429, 'TOO_MANY', other + ' has not answered your earlier requests yet.');
        if (await Request.countDocuments({ fromId, createdAt: { $gte: new Date(Date.now() - DAY) } }) >= 50) return fail(res, 429, 'TOO_MANY', 'You have sent many requests today. Please try again tomorrow.');
        const note = clean(b.note), made = (await Request.create([{ fromId, toId, amount, currency, note, status: 'pending', createdAt: new Date() }]))[0];
        emitTo(toId, 'xamepay_request', { id: String(made._id) });
        tell(toId, 'rq:' + made._id + ':new', 'Money request', me + ' is asking for ' + show(currency, amount) + (note ? ' for "' + note + '"' : '') + '. Open XamePay to pay or decline.');
        return res.json({ success: true, id: String(made._id), message: 'Request sent.' });
    });

    app.get('/api/wallet/requests', wrap(async (req, res) => {
        const userId = String(req.query.userId || '').trim();
        if (!(await requireWalletSessionOwner(req, res, userId))) return;
        const rows = await Request.find({ toId: userId, status: 'pending', createdAt: fresh() }).sort({ createdAt: -1 }).limit(20).lean();
        const out = [];
        for (const r of rows) out.push({ id: String(r._id), fromId: r.fromId, fromName: (await nameOf(r.fromId)) || r.fromId, amount: r.amount, currency: r.currency, note: r.note, ...costs(r), at: r.createdAt });
        return res.json({ success: true, requests: out });
    }));

    app.post('/api/wallet/requests/decline', wrap(async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim(), id = idOf(b);
        if (!(await requireWalletSessionOwner(req, res, userId))) return;
        if (!id) return fail(res, 400, 'BAD_ID', 'That request was not found.');
        const r = await Request.findOneAndUpdate({ _id: id, toId: userId, status: 'pending' }, { $set: { status: 'declined', doneAt: new Date() } }, { new: true }).lean();
        if (r) tell(r.fromId, 'rq:' + id + ':no', 'Request declined', ((await nameOf(userId)) || userId) + ' declined your request for ' + show(r.currency, r.amount) + '.');
        return res.json({ success: true });
    }));

    app.post('/api/wallet/requests/pay', wrap(async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim(), id = idOf(b);
        if (!(await requireWalletSessionOwner(req, res, userId))) return;
        const r = id && await Request.findOne({ _id: id, toId: userId }).lean();
        if (!r) return fail(res, 404, 'NOT_FOUND', 'That request was not found.');
        const already = () => res.json({ success: true, duplicate: true, message: 'You have already paid this request.' });
        if (r.status === 'paid') return already();
        if (r.status !== 'pending' || Date.now() - new Date(r.createdAt) > KEEP) return fail(res, 409, 'CLOSED', 'This request is no longer open.');
        const { fee, total } = costs(r), reference = 'xame-req-' + id, now = new Date();
        const [payer, asker] = [(await nameOf(userId)) || userId, (await nameOf(r.fromId)) || r.fromId];
        await WalletTransferLedger.init();
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const claim = await Request.findOneAndUpdate({ _id: id, toId: userId, status: 'pending' }, { $set: { status: 'paid', doneAt: now } }, { new: true, session });
                if (!claim) throw Object.assign(new Error('closed'), { code: 'CLOSED' });
                const row = (label, icon, amount, type, extra) => ({ $push: { transactions: { $each: [{ id: reference, ref: reference, label, icon, amount, type, status: 'Completed', currency: r.currency, ts: now, ...extra }], $position: 0, $slice: 100 } }, $set: { updatedAt: now } });
                const debit = await Wallet.findOneAndUpdate({ xameId: userId, currency: curIs(r.currency), balance: { $gte: total } }, { $inc: { balance: -total }, ...row('Sent to ' + asker, '💸', total, 'debit', { principal: r.amount, fee }) }, { new: true, session });
                if (!debit) throw Object.assign(new Error('low'), { code: 'LOW' });
                const credit = await Wallet.findOneAndUpdate({ xameId: r.fromId, currency: curIs(r.currency) }, { $inc: { balance: r.amount }, ...row('Received from ' + payer, '💰', r.amount, 'credit') }, { new: true, session });
                if (!credit) throw Object.assign(new Error('wallet changed'), { code: 'CURRENCY' });
                if (fee > 0 && !(await Wallet.findOneAndUpdate({ xameId: platformWalletId, currency: curIs(r.currency) }, { $inc: { balance: fee }, ...row('P2P fee from ' + payer, '🏦', fee, 'credit') }, { new: true, session })) && r.currency === dflt) throw new Error('platform wallet missing');
                await WalletTransferLedger.create([{ userId, reference, requestFingerprint: 'request:' + id, principal: r.amount, fee, totalDebit: total, currency: r.currency,
                    accountBank: 'p2p', accountNumber: r.fromId, recipientName: asker, status: 'succeeded', settledAt: now, updatedAt: now }], { session });
            });
        } catch (e) {
            if (e.code === 'LOW') return fail(res, 400, 'LOW_BALANCE', 'Your wallet balance is too low. You need ' + show(r.currency, total) + ', including the ' + show(r.currency, fee) + ' fee.');
            if (e.code === 'CURRENCY') return fail(res, 409, 'CURRENCY', asker + "'s wallet changed currency. Ask them to send a new request.");
            if (e.code === 'CLOSED') { const n = await Request.findOne({ _id: id }).lean(); return n && n.status === 'paid' ? already() : fail(res, 409, 'CLOSED', 'This request is no longer open.'); }
            throw e;
        } finally { await session.endSession(); }
        emitTo(r.fromId, 'wallet:receive', { senderId: userId, senderName: payer, amount: r.amount, currency: r.currency, reference });
        emitTo(userId, 'wallet:debit', { recipientId: r.fromId, recipientName: asker, amount: r.amount, currency: r.currency, reference });
        tell(r.fromId, 'rq:' + id + ':paid', 'Paid ✅', payer + ' paid your request for ' + show(r.currency, r.amount) + '.');
        return res.json({ success: true, fee, total, reference, message: 'Paid.' });
    }));
    console.log('XAMEPAY_REQUESTS_V1 ready');
};
