// XAMEPAY_NOTICES_V1: tells users about Fixed Deposit and Contribution Group money: due tomorrow, late, received, matured.
// Reads the records and never moves money, so a problem here cannot affect a payment. Each message is sent once only.
'use strict';

const HOUR_MS = 3600 * 1000, DAY_MS = 24 * HOUR_MS;
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const day = d => new Date(d).toLocaleDateString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short' });

module.exports = function installNotices(deps) {
    const { app, mongoose, Wallet, firebase, requireWalletSessionOwner, withJobLock } = deps;

    const noticeSchema = new mongoose.Schema({
        userId: { type: String, required: true }, key: { type: String, required: true, unique: true },
        title: String, body: String, readAt: { type: Date, default: null }, createdAt: { type: Date, default: Date.now, expires: 90 * 24 * 3600 }
    }, { versionKey: false });
    noticeSchema.index({ userId: 1, createdAt: -1 });
    const Notice = mongoose.model('XamePayNotice', noticeSchema);
    const deviceSchema = new mongoose.Schema({
        token: { type: String, required: true, unique: true }, userId: { type: String, required: true, index: true }, updatedAt: { type: Date, default: Date.now }
    }, { versionKey: false });
    const Device = mongoose.model('XamePayDevice', deviceSchema);

    // Sends to the user's XamePay phones; without one, to their XamePage app.
    async function push(userId, title, body) {
        const fb = firebase();
        if (!fb || !fb.apps.length) return;
        const devices = await Device.find({ userId }).lean();
        if (!devices.length) {
            const u = await mongoose.model('User').findOne({ xameId: userId }).select('fcmToken').lean();
            if (u && u.fcmToken) await fb.messaging().send({ token: u.fcmToken, android: { priority: 'high' }, data: { type: 'message', senderName: 'XamePay', message: title + ': ' + body } });
            return;
        }
        for (const d of devices) {
            try {
                await fb.messaging().send({ token: d.token, notification: { title, body }, data: { type: 'xamepay_notice' },
                    android: { priority: 'high', notification: { channelId: 'xamepay_wallet_alerts' } }, apns: { payload: { aps: { sound: 'default' } } } });
            } catch (e) {
                if (/registration-token-not-registered|invalid-registration-token/.test(String(e.code))) await Device.deleteOne({ token: d.token });
                else console.warn('XAMEPAY_NOTICES_V1 push failed:', e.message);
            }
        }
    }

    // Saves the messages not sent before, then pushes them. The unique key stops a second copy.
    async function deliver(items) {
        if (!items.length) return 0;
        const seen = new Set((await Notice.find({ key: { $in: items.map(i => i.key) } }).select('key').lean()).map(n => n.key));
        let sent = 0;
        for (const i of items.filter(x => !seen.has(x.key))) {
            try {
                const body = typeof i.body === 'function' ? await i.body() : i.body;
                await Notice.create([{ userId: i.userId, key: i.key, title: i.title, body }]);
                sent++;
                await push(i.userId, i.title, body);
            } catch (e) { if (e.code !== 11000) console.warn('XAMEPAY_NOTICES_V1 notice failed:', i.key, e.message); }
        }
        return sent;
    }

    function groupItems(g, now) {
        const out = [], add = (userId, tag, title, body) => out.push({ userId, key: 'es:' + g._id + ':' + tag + ':' + userId, title, body });
        const left = p => money(p.amount - p.paid);
        if (g.status === 'cancelled') { // XAMEPAY_CANCELLED_GROUPS_V1
            for (const m of g.members) add(m.userId, 'cancelled', 'Group cancelled', g.name + ' was cancelled.' + (g.deposit > 0 ? ' Your ' + naira(g.deposit) + ' security deposit is back in your wallet.' : ''));
            return out;
        }
        if (g.status === 'forming') {
            if (g.members.length === g.size) add(g.organiserId, 'full', 'Your group is ready', 'All ' + g.size + ' members have joined ' + g.name + '. Open it to start.');
            return out;
        }
        const recent = d => d && now - new Date(d) < DAY_MS;
        if (g.kind === 'together') { // XAMEPAY_ESUSU_TOGETHER_V1
            if (g.status === 'completed') {
                if (recent(g.collectedAt)) for (const m of g.members) add(m.userId, 'collected', 'Collection day!', m.paidOut > 0 ? naira(m.paidOut) + ' from ' + g.name + ' is in your wallet.' : g.name + ' has finished. You had no savings in it.');
                return out;
            }
            if (recent(g.startAt)) for (const m of g.members) add(m.userId, 'started', g.name + ' has started', 'Your ' + naira(g.contribution) + ' payments will leave your wallet automatically. Everyone collects on ' + day(g.collectAt) + '.');
            const next = g.nextDueAt && new Date(g.nextDueAt);
            if (next && next > now && next - now <= DAY_MS) for (const m of g.members) add(m.userId, 'p' + (g.round + 1) + ':due', naira(g.contribution) + ' due ' + day(next), async () => {
                const w = await Wallet.findOne({ xameId: m.userId }).select('balance').lean(), short = money(g.contribution - ((w && w.balance) || 0));
                return short > 0 ? 'Your ' + g.name + ' payment is coming up and your wallet is ' + naira(short) + ' short. Please add money.' : 'Your ' + g.name + ' payment will leave your wallet automatically.';
            });
            for (const r of g.rounds) for (const p of r.payments.filter(x => left(x) > 0)) {
                const wait = Math.min(g.graceDays, g.frequency === 'daily' ? 1 : g.graceDays) * DAY_MS, end = new Date(Math.min(new Date(r.dueAt).getTime() + wait, new Date(g.collectAt).getTime()));
                if (r.status === 'open' && now - new Date(r.dueAt) > 10 * 60 * 1000) add(p.userId, 'p' + r.n + ':late', 'Payment not made', naira(left(p)) + ' for ' + g.name + ' could not be taken. ' + (g.keepTrying ? 'Add money and it will be saved for you. We try every hour until collection day, ' + day(g.collectAt) + '.' : 'Add money by ' + day(end) + ', or this payment is skipped and you collect less.'));
                if (r.status === 'closed' && recent(r.paidOutAt)) add(p.userId, 'p' + r.n + ':skipped', 'Payment skipped', 'Payment ' + r.n + ' for ' + g.name + ' was not made. Your savings so far are safe.');
            }
            const c = new Date(g.collectAt);
            if (c > now && c - now <= DAY_MS) for (const m of g.members) add(m.userId, 'soon', 'Collection day is ' + day(c), 'Your ' + g.name + ' savings will be paid into your wallet.');
            return out;
        }
        for (const r of g.rounds) {
            const tag = 'r' + r.n, due = new Date(r.dueAt);
            if (r.status === 'paid') {
                // XAMEPAY_ESUSU_TRUST_V1
                r.payments.forEach((p, i) => {
                    if (p.userId !== r.recipientId && left(p) <= 0 && recent(p.paidAt) && new Date(p.paidAt) > new Date(r.paidOutAt)) {
                        add(r.recipientId, tag + ':in' + i, 'Late payment received', 'The missing ' + naira(money(p.amount - (p.fromDeposit || 0))) + ' from round ' + r.n + ' of ' + g.name + ' has now been paid to you.');
                    }
                });
                if (!recent(r.paidOutAt)) continue;
                for (const p of r.payments) if (p.fromDeposit > 0) add(p.userId, tag + ':used', 'Your security deposit was used', naira(p.fromDeposit) + ' covered your ' + g.name + ' payment.' + (g.refillDeposit && g.status === 'active' ? ' Add money to your wallet and your deposit will be refilled automatically.' : ''));
                add(r.recipientId, tag + ':paid', 'It was your turn', naira(r.paidOut) + ' from ' + g.name + ' is in your wallet.');
                for (const p of r.payments) if (left(p) > 0) add(p.userId, tag + ':owe', 'You still owe ' + naira(left(p)), 'Add money to your wallet and it will be paid to ' + g.name + ' automatically.');
                continue;
            }
            if (g.status !== 'active' || r.n !== g.round) continue;
            if (due > now && due - now <= DAY_MS) {
                for (const p of r.payments) {
                    if (p.userId === r.recipientId) { add(p.userId, tag + ':turn', 'Your turn is next', 'You receive the ' + g.name + ' money on ' + day(due) + ', once everyone has paid.'); continue; }
                    add(p.userId, tag + ':due', naira(p.amount) + ' due ' + day(due), async () => {
                        const w = await Wallet.findOne({ xameId: p.userId }).select('balance').lean();
                        const short = money(p.amount - ((w && w.balance) || 0));
                        return short > 0 ? 'Your ' + g.name + ' payment is coming up and your wallet is ' + naira(short) + ' short. Please add money.' : 'Your ' + g.name + ' payment will leave your wallet automatically.';
                    });
                }
            } else if (now - due > 10 * 60 * 1000) {
                const grace = Math.min(g.graceDays, g.frequency === 'daily' ? 1 : g.graceDays) * DAY_MS, end = new Date(due.getTime() + grace);
                if (end > now) for (const p of r.payments) if (p.userId !== r.recipientId && left(p) > 0) {
                    add(p.userId, tag + ':late', 'Payment not made', naira(left(p)) + ' for ' + g.name + ' could not be taken. Add money by ' + day(end) + ', or your security deposit may be used.');
                }
            }
        }
        const last = g.rounds[g.rounds.length - 1];
        if (g.status === 'completed' && last && recent(last.paidOutAt)) for (const m of g.members) add(m.userId, 'done', g.name + ' has finished', 'Every turn has been paid. Any security deposit left is back in your wallet.');
        return out;
    }

    async function runOnce(at) {
        const now = at || new Date(), since = new Date(now.getTime() - DAY_MS);
        let sent = 0;
        const Deposit = mongoose.models.XamePayFixedDeposit, Group = mongoose.models.XamePayEsusuGroup;
        if (Deposit) {
            for await (const d of Deposit.find({ status: { $in: ['paid', 'renewed'] }, settledAt: { $gte: since } }).lean().cursor()) {
                const name = d.name ? ' "' + d.name + '"' : '';
                sent += await deliver([{ userId: d.userId, key: 'fd:' + d._id, title: 'Your Fixed Deposit has matured',
                    body: d.status === 'renewed' ? naira(d.interest) + ' interest is in your wallet. Your deposit' + name + ' of ' + naira(d.principal) + ' was renewed for ' + d.days + (d.days === 1 ? ' day.' : ' days.')
                        : naira(d.paidToWallet) + ' from your deposit' + name + ' is in your wallet.' }]);
            }
        }
        if (Group) {
            const q = { $or: [{ status: 'active', nextActionAt: { $lte: new Date(now.getTime() + DAY_MS) } }, { status: { $in: ['active', 'completed'] }, 'rounds.paidOutAt': { $gte: since } }, { status: { $in: ['active', 'completed'] }, 'rounds.payments.paidAt': { $gte: since } }, { status: 'forming' }, { status: 'cancelled', cancelledAt: { $gte: since } }, { status: 'active', startAt: { $gte: since } }, { status: 'completed', collectedAt: { $gte: since } }] };
            for await (const g of Group.find(q).lean().cursor()) sent += await deliver(groupItems(g, now));
        }
        return sent;
    }
    const runJob = () => { withJobLock('xamepay_notices', 9 * 60000, 4 * 60000, () => runOnce()).catch(e => console.error('XAMEPAY_NOTICES_V1 job failed:', e.message)); };
    setInterval(runJob, 5 * 60 * 1000).unref();
    setTimeout(runJob, 200 * 1000).unref();

    const route = (method, path, fn) => app[method](path, async (req, res) => {
        try {
            const userId = String((method === 'get' ? req.query : req.body || {}).userId || '').trim();
            if (!userId) return res.status(400).json({ success: false, message: 'Missing user.' });
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            return res.json({ success: true, ...(await fn(userId, req.body || {})) });
        } catch (e) { console.error('XAMEPAY_NOTICES_V1 failed:', e.message); return res.status(500).json({ success: false, message: 'Could not load your notifications.' }); }
    });
    route('get', '/api/wallet/notices', async userId => {
        const notices = await Notice.find({ userId }).sort({ createdAt: -1 }).limit(50).lean();
        return { unread: notices.filter(n => !n.readAt).length, notices: notices.map(n => ({ id: String(n._id), title: n.title, body: n.body, read: Boolean(n.readAt), at: n.createdAt })) };
    });
    route('post', '/api/wallet/notices/read', async userId => { await Notice.updateMany({ userId, readAt: null }, { $set: { readAt: new Date() } }); return {}; });
    route('post', '/api/wallet/push-token', async (userId, b) => {
        const token = String(b.token || '');
        if (!/^[A-Za-z0-9_:.-]{20,4096}$/.test(token)) return { saved: false };
        if (b.remove === true) await Device.deleteOne({ token, userId });
        else await Device.updateOne({ token }, { $set: { userId, updatedAt: new Date() } }, { upsert: true });
        return { saved: true };
    });

    app.locals.xamepayNotify = deliver; // XAMEPAY_SETTLEMENT_V1
    console.log('XAMEPAY_NOTICES_V1 ready');
    return { runOnce };
};
