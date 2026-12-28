// XAMEPAY_REWARDS_PAID_V1: XameCoins withdrawals are paid from the company's Rewards wallet, in one step with the user's credit.
// Nothing is paid that the Rewards wallet cannot cover. Coins are given back by never being taken.
'use strict';
const crypto = require('crypto');
const NAIRA = { $in: ['NGN', '', null] }, MIN = 60000;
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });

module.exports = function installRewards(deps) {
    const { app, mongoose, Wallet, getWallet, RewardAccount, RewardTransaction, RewardWithdrawal, creditCoins, rewardsWalletId, coinRate, minCoins, requireWalletSessionOwner, staffIds, withJobLock } = deps;
    const stop = message => Object.assign(new Error(message), { say: message });
    async function warn(key, body) {
        try {
            const s = mongoose.models.XamePaySweep ? await mongoose.models.XamePaySweep.findOne({ key: 'main' }).select('alertIds').lean() : null; // the alert list in Admin Console, Settlement
            const ids = s && s.alertIds && s.alertIds.length ? s.alertIds : staffIds();
            if (app.locals.xamepayNotify) await app.locals.xamepayNotify(ids.map(userId => ({ userId, key: 'rewards:' + key + ':' + new Date().toISOString().slice(0, 10) + ':' + userId, title: 'Rewards account', body })));
        }
        catch (e) { console.error('XAMEPAY_REWARDS_PAID_V1 alert:', e.message); }
    }

    // XAMEPAY_REWARDS_BACK_V1: users who were refused are told, oldest first, once the Rewards wallet can cover them.
    const Waiting = mongoose.model('XamePayRewardWait', new mongoose.Schema({ userId: { type: String, required: true, unique: true }, since: Date, notifiedAt: { type: Date, default: null } }, { versionKey: false }));
    async function tellWaiting(at) {
        const now = at || new Date(), list = await Waiting.find({}).sort({ since: 1 }).limit(500).lean();
        if (!list.length || !app.locals.xamepayNotify) return 0;
        const w = await Wallet.findOne({ xameId: rewardsWalletId, currency: NAIRA }).select('balance').lean();
        let room = (w && w.balance) || 0, told = 0;
        const due = [];
        for (const x of list) {
            const a = await RewardAccount.findOne({ userId: x.userId }).select('coinBalance').lean(), coins = (a && a.coinBalance) || 0;
            if (coins < minCoins || (x.notifiedAt && now - new Date(x.notifiedAt) > 24 * 60 * MIN)) { await Waiting.deleteOne({ userId: x.userId, since: x.since }); continue; }
            if (x.notifiedAt) room -= money(coins * coinRate); // told already: their money is kept in mind for a day
            else due.push({ ...x, amount: money(coins * coinRate) });
        }
        for (const x of due) {
            if (x.amount > room) continue;
            room -= x.amount;
            await app.locals.xamepayNotify([{ userId: x.userId, key: 'rewards:back:' + x.userId + ':' + new Date(x.since).getTime(), title: 'Your rewards are ready', body: 'You can withdraw your XameCoins now, worth ' + naira(x.amount) + '. Open XamePay, then Rewards, and tap Withdraw.' }]);
            await Waiting.updateOne({ userId: x.userId, since: x.since }, { $set: { notifiedAt: now } });
            told++;
        }
        return told;
    }
    setInterval(() => withJobLock('xamepay_rewards_back', 9 * MIN, 4 * MIN, () => tellWaiting()).catch(e => console.error('XAMEPAY_REWARDS_BACK_V1:', e.message)), 5 * MIN).unref();

    app.post('/api/rewards/withdraw', async (req, res) => {
        const b = req.body || {}, userId = String(b.userId || '').trim(), coins = Number(b.coins);
        try {
            if (!userId || !(await requireWalletSessionOwner(req, res, userId))) return userId ? undefined : res.json({ success: false, message: 'Missing user.' });
            if (!Number.isSafeInteger(coins) || coins < minCoins) return res.json({ success: false, message: 'Minimum withdrawal is ' + minCoins.toLocaleString('en-NG') + ' coins' });
            if (userId === rewardsWalletId) return res.json({ success: false, message: 'The Rewards account cannot withdraw coins.' });
            const amount = money(coins * coinRate), ref = 'reward-' + crypto.randomBytes(9).toString('hex'), now = new Date();
            await getWallet(userId);
            const entry = (type, label) => ({ $inc: { balance: type === 'debit' ? -amount : amount }, $set: { updatedAt: now }, $push: { transactions: { $each: [{ id: ref, ref, label, icon: '🪙', amount, type, status: 'Completed', currency: 'NGN', ts: now }], $position: 0, $slice: 100 } } });
            const session = await mongoose.startSession();
            let left = 0;
            try {
                await session.withTransaction(async () => {
                    const took = await RewardAccount.updateOne({ userId, coinBalance: { $gte: coins } }, { $inc: { coinBalance: -coins, totalWithdrawn: coins } }, { session });
                    if (took.matchedCount !== 1) throw stop('You do not have enough coins.');
                    // Read after the coins are taken, so two taps at once are handled one after the other.
                    if (await RewardWithdrawal.findOne({ userId, coins, ts: { $gte: new Date(now.getTime() - MIN) } }).session(session).lean()) throw stop('You have just withdrawn this amount. Check your wallet, or wait a minute to withdraw again.');
                    const paid = await Wallet.findOneAndUpdate({ xameId: rewardsWalletId, currency: NAIRA, balance: { $gte: amount } }, entry('debit', 'Rewards paid to ' + userId), { new: true, session });
                    if (!paid) throw Object.assign(stop('Rewards are being topped up. Your coins are safe. We will notify you when you can withdraw.'), { low: true });
                    if (!(await Wallet.findOneAndUpdate({ xameId: userId, currency: NAIRA }, entry('credit', 'XameCoins withdrawal'), { new: true, session }))) throw stop('Rewards can only be paid into a naira wallet.');
                    await RewardTransaction.create([{ userId, type: 'withdrawal', coins: -coins, description: 'Withdrawal · ' + naira(amount), referenceId: ref, ts: now }], { session });
                    await RewardWithdrawal.create([{ userId, coins, amount, status: 'completed', ts: now }], { session });
                    left = money(paid.balance);
                });
            } catch (e) {
                if (e.low) await Waiting.updateOne({ userId }, { $set: { since: now, notifiedAt: null } }, { upsert: true }).catch(x => console.error('XAMEPAY_REWARDS_BACK_V1:', x.message));
                if (e.low) await warn('short', userId + ' could not withdraw ' + naira(amount) + ' of rewards because the Rewards account (' + rewardsWalletId + ') is too low. Please add money to it.');
                throw e;
            } finally { await session.endSession(); }
            await Waiting.deleteOne({ userId }).catch(() => {});
            if (left < Math.max(1000, money(minCoins * coinRate))) await warn('low', 'The Rewards account (' + rewardsWalletId + ') has only ' + naira(left) + ' left. Add money so users can withdraw their coins.');
            return res.json({ success: true, amount, message: naira(amount) + ' credited to your XamePay wallet' });
        } catch (e) {
            if (e.say) return res.json({ success: false, message: e.say });
            console.error('XAMEPAY_REWARDS_PAID_V1 withdraw:', e.message);
            return res.status(500).json({ success: false, message: 'Could not withdraw right now. Check your wallet before trying again.' });
        }
    });

    // Coins for sending money: only the signed-in sender, and once for each real transfer found in their wallet.
    app.post('/api/rewards/wallet-send', async (req, res) => {
        const userId = String((req.body || {}).userId || '').trim();
        try {
            if (!userId || !(await requireWalletSessionOwner(req, res, userId))) return userId ? undefined : res.json({ success: false });
            const w = await Wallet.findOne({ xameId: userId }).select('transactions').lean();
            const sent = ((w && w.transactions) || []).slice(0, 5).find(t => t.type === 'debit' && t.icon === '💸' && Date.now() - new Date(t.ts) < 10 * MIN);
            const id = sent && String(sent.ref || sent.id || '');
            if (!id || await RewardTransaction.findOne({ userId, type: 'wallet_send', referenceId: id }).lean()) return res.json({ success: true, coins: 0 });
            return res.json({ success: true, coins: await creditCoins(userId, 10, 'wallet_send', 'Wallet payment sent', id) });
        } catch (e) { console.error('XAMEPAY_REWARDS_PAID_V1 send:', e.message); return res.status(500).json({ success: false }); }
    });
    console.log('XAMEPAY_REWARDS_PAID_V1 ready');
    return { tellWaiting };
};
