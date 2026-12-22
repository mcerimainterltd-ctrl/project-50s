// XAMEPAY_FUNDS_CHECK_V1: money held at the providers compared with money owed to users. Report only; moves no money.
'use strict';
const round = n => Math.round(Number(n || 0) * 100) / 100;
const number = v => { const n = v === null || v === undefined || v === '' ? NaN : Number(v); if (!Number.isFinite(n)) throw new Error('No balance in the reply'); return n; };

module.exports = function installFundsCheck(deps) {
    const { app, mongoose, Wallet, WalletTransferLedger, platformWalletId, verifyAdminSecret, flwKey, squadKey, monnifyToken } = deps;

    async function getJson(url, headers) {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j) throw new Error('HTTP ' + r.status + ' ' + String((j && (j.message || j.responseMessage)) || '').slice(0, 100));
        return j;
    }
    const providers = {
        Flutterwave: async () => {
            if (!flwKey()) throw new Error('Key not set in Render');
            const j = await getJson('https://api.flutterwave.com/v3/balances/NGN', { Authorization: 'Bearer ' + flwKey() });
            return { available: number(j.data && j.data.available_balance), ledger: j.data.ledger_balance };
        },
        Squad: async () => {
            if (!squadKey()) throw new Error('Key not set in Render');
            const base = process.env.SQUAD_BASE_URL || 'https://api-d.squadco.com';
            if (/sandbox/.test(base)) throw new Error('SQUAD_BASE_URL points to the test system');
            const j = await getJson(base + '/merchant/balance?currency_id=NGN', { Authorization: 'Bearer ' + squadKey() });
            return { available: number(j.data && j.data.balance) / 100 }; // Squad replies in kobo
        },
        Monnify: async () => {
            const base = process.env.MONNIFY_BASE_URL || '', acct = process.env.MONNIFY_WALLET_ACCOUNT_NUMBER || '';
            if (!base || /sandbox/.test(base)) throw new Error('MONNIFY_BASE_URL is not set to the live system');
            if (!acct) throw new Error('Add MONNIFY_WALLET_ACCOUNT_NUMBER in Render');
            const token = await monnifyToken();
            if (typeof token !== 'string' || !token) throw new Error('Could not sign in');
            const j = await getJson(base + '/api/v2/disbursements/wallet-balance?accountNumber=' + encodeURIComponent(acct), { Authorization: 'Bearer ' + token });
            return { available: number(j.responseBody && j.responseBody.availableBalance), ledger: j.responseBody.ledgerBalance };
        }
    };

    async function fundsCheck() {
        const held = await Promise.all(Object.keys(providers).map(async name => {
            try { const b = await providers[name](); return { name, ok: true, available: round(b.available), ledger: b.ledger === undefined ? null : round(b.ledger) }; }
            catch (e) { return { name, ok: false, error: e.message }; }
        }));
        const Deposit = mongoose.models.XamePayFixedDeposit;
        const own = [platformWalletId, ...(app.locals.xamepaySettlement ? await app.locals.xamepaySettlement.ids() : [])]; // XAMEPAY_SETTLEMENT_V1
        const cur = { $toUpper: { $cond: [{ $in: [{ $ifNull: ['$currency', ''] }, ['']] }, 'NGN', '$currency'] } };
        const [wallets, platform, deposits, moving] = await Promise.all([
            Wallet.aggregate([{ $match: { xameId: { $nin: own } } }, { $group: { _id: cur, users: { $sum: { $cond: [{ $gt: ['$balance', 0] }, 1, 0] } },
                owed: { $sum: { $cond: [{ $gt: ['$balance', 0] }, '$balance', 0] } }, below: { $sum: { $cond: [{ $lt: ['$balance', 0] }, '$balance', 0] } } } }]),
            Wallet.find({ xameId: { $in: own } }).select('balance').lean(),
            Deposit ? Deposit.aggregate([{ $match: { status: { $in: ['active', 'held'] } } }, { $group: { _id: null, principal: { $sum: '$principal' }, interest: { $sum: '$interest' } } }]) : [],
            WalletTransferLedger.aggregate([{ $match: { status: { $in: ['reserved', 'submitted', 'unknown'] }, currency: 'NGN' } }, { $group: { _id: null, total: { $sum: '$totalDebit' }, count: { $sum: 1 } } }])
        ]);
        const Esusu = mongoose.models.XamePayEsusuGroup;
        const groups = Esusu ? await Esusu.aggregate([{ $group: { _id: null, held: { $sum: '$held' } } }]) : [];
        const esusu = round(groups[0] && groups[0].held);
        const ngn = wallets.find(w => w._id === 'NGN') || { users: 0, owed: 0, below: 0 };
        const d = deposits[0] || { principal: 0, interest: 0 }, m = moving[0] || { total: 0, count: 0 };
        const have = round(held.reduce((a, p) => a + (p.ok ? p.available : 0), 0));
        const owe = round(ngn.owed + d.principal + d.interest + m.total + esusu);
        const complete = held.every(p => p.ok);
        return { checkedAt: new Date(), providers: held, have, owe, difference: round(have - owe),
            status: have >= owe ? 'covered' : (complete ? 'short' : 'incomplete'),
            owed: { wallets: round(ngn.owed), walletUsers: ngn.users, deposits: round(d.principal), interest: round(d.interest), esusu, transfersInProgress: round(m.total), transferCount: m.count },
            belowZero: round(ngn.below), platformProfit: round(platform.reduce((a, w) => a + (w.balance || 0), 0)),
            otherCurrencies: wallets.filter(w => w._id !== 'NGN' && w.owed > 0).map(w => ({ currency: w._id, owed: round(w.owed), users: w.users })) };
    }

    app.get('/api/admin/xamepay/funds-check', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try { return res.json({ success: true, ...(await fundsCheck()) }); }
        catch (e) { console.error('XAMEPAY_FUNDS_CHECK_V1 failed:', e.message); return res.status(500).json({ success: false, message: 'Money check failed: ' + e.message }); }
    });
    console.log('XAMEPAY_FUNDS_CHECK_V1 ready');
    return { fundsCheck };
};
