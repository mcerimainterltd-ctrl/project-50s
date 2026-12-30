// XAMEPAY_RECENT_NUMBERS_V1: phone numbers a user has recharged before (airtime or data), so they can buy again with one tap.
// Only the signed-in owner can see or remove them. A number shows only after a purchase to it succeeded, and is deleted a year after its last use.
'use strict';
const SHOW = 10, KEEP = 30;

module.exports = function installRecentNumbers(deps) {
    const { app, mongoose, Ledger, User, hash, ngNetwork, requireWalletSessionOwner } = deps;
    const schema = new mongoose.Schema({
        userId: { type: String, required: true }, country: { type: String, required: true }, number: { type: String, required: true },
        network: { type: String, default: '' }, prints: { type: [String], default: [] }, lastAt: { type: Date, required: true }
    }, { versionKey: false });
    schema.index({ userId: 1, country: 1, number: 1 }, { unique: true });
    schema.index({ lastAt: 1 }, { expireAfterSeconds: 365 * 86400 });
    const Recent = mongoose.model('XamePayRecentNumber', schema);

    // One way of writing each number: 0801… for Nigeria, digits only elsewhere.
    function tidy(phone, country) {
        const d = String(phone || '').replace(/\D/g, '');
        if (country !== 'NG') return d.length >= 6 && d.length <= 16 ? d : '';
        const n = d.replace(/^(?:00)?234/, '').replace(/^0/, '');
        return n.length === 10 ? '0' + n : '';
    }
    const networkId = (id, number) => /^(MTN|AIRTEL|GLO|9MOBILE)-NG$/.test(String(id || '')) ? String(id) : (ngNetwork(number) ? ngNetwork(number).toUpperCase() + '-NG' : '');

    // Called when a purchase starts. It must never disturb the purchase, so problems are only logged.
    async function remember({ userId, country, phone, network }) {
        try {
            const number = tidy(phone, country);
            if (!number) return;
            await Recent.updateOne({ userId, country, number }, {
                $set: { network: country === 'NG' ? networkId(network, number) : '', lastAt: new Date() }, $addToSet: { prints: hash(phone) }
            }, { upsert: true });
            const old = await Recent.find({ userId, country }).sort({ lastAt: -1 }).skip(KEEP).select('_id').lean();
            if (old.length) await Recent.deleteMany({ _id: { $in: old.map(x => x._id) } });
        } catch (e) { console.error('XAMEPAY_RECENT_NUMBERS_V1 remember:', e.message); }
    }

    app.get('/api/wallet/recent-numbers', async (req, res) => {
        const userId = String(req.query.userId || '').trim(), country = String(req.query.country || 'NG').trim().toUpperCase();
        try {
            if (!/^[A-Z]{2}$/.test(country)) return res.status(400).json({ success: false, message: 'A valid country is required.' });
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const [list, user] = await Promise.all([
                Recent.find({ userId, country }).sort({ lastAt: -1 }).limit(KEEP).lean(),
                country === 'NG' ? User.findOne({ xameId: userId }).select('phone').lean() : null
            ]);
            const paid = list.length ? new Set(await Ledger.distinct('customerFingerprint', { userId, status: 'succeeded', serviceType: { $in: ['airtime', 'data'] },
                customerFingerprint: { $in: list.flatMap(x => x.prints) } })) : new Set();
            const mine = user && user.phone ? tidy(user.phone, 'NG') : '';
            const own = list.find(x => x.number === mine);
            const meNetwork = mine && ((own && own.network) || networkId('', mine));
            const numbers = list.filter(x => x.number !== mine && x.prints.some(p => paid.has(p))).slice(0, SHOW).map(x => ({ phone: x.number, network: x.network }));
            return res.json({ success: true, me: meNetwork ? { phone: mine, network: meNetwork } : null, numbers });
        } catch (e) {
            console.error('XAMEPAY_RECENT_NUMBERS_V1 list:', e.message);
            return res.status(500).json({ success: false, message: 'Could not load your recent numbers.' });
        }
    });

    app.post('/api/wallet/recent-numbers/remove', async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim(), country = String(b.country || 'NG').trim().toUpperCase();
        try {
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            await Recent.deleteOne({ userId, country, number: tidy(b.phone, country) });
            return res.json({ success: true });
        } catch (e) {
            console.error('XAMEPAY_RECENT_NUMBERS_V1 remove:', e.message);
            return res.status(500).json({ success: false, message: 'Could not remove that number.' });
        }
    });
    return { remember };
};
