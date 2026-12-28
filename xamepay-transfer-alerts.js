// XAMEPAY_TRANSFER_ALERTS_V1: tells the sender when a bank transfer failed and was refunded, and tells staff when transfers need attention.
// It only reads transfer records and sends messages. It never moves money and never changes a transfer.
'use strict';
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const money = (c, n) => (c === 'NGN' ? '₦' : c + ' ') + Number(n).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
// Plain words for the user. Problems on our side are never described as the user's or the bank's fault.
function why(message) {
    const m = String(message || '').toLowerCase();
    if (/timeout|timed out|waiting for response|no response|unavailable|inoperative|offline/.test(m)) return 'The receiving bank did not respond in time.';
    if (/invalid account|account.{0,20}(invalid|not found|closed|does not exist)|beneficiary|dormant|unable to locate|name mismatch/.test(m)) return 'The receiving bank could not accept that account.';
    return 'It could not be completed.';
}
module.exports = function installTransferAlerts(deps) {
    const { app, mongoose, Ledger, platformWalletId, readProvider, notify, staffIds, withJobLock } = deps, now = deps.now || (() => new Date());
    const State = mongoose.model('XamePayTransferAlertState', new mongoose.Schema({ key: { type: String, required: true, unique: true }, since: Date }, { versionKey: false }));
    const reasonOf = async t => { if (!/^\d+$/.test(String(t.providerReference || ''))) return ''; try { return String(await readProvider(t.providerReference) || '').slice(0, 160); } catch (e) { return ''; } };
    // The key makes this one message per transfer, however often it is asked for
    const tellSender = t => t.userId === platformWalletId ? 0 : notify([{ userId: t.userId, key: 'transfer-refunded:' + t.userId + ':' + t.reference, title: 'Transfer failed, money returned',
        body: async () => money(t.currency, t.principal) + (t.recipientName ? ' to ' + String(t.recipientName).slice(0, 60) : '') + ' did not go through. ' + why(await reasonOf(t)) + ' ' + money(t.currency, t.totalDebit) + ' is back in your wallet, and you can try again.' }]);
    const tellStaff = (key, title, body) => { const ids = staffIds(); if (!ids.length) { console.warn('XAMEPAY_TRANSFER_ALERTS_V1 no staff account is set: ' + body); return 0; } return notify(ids.map(userId => ({ userId, key: 'transfer-staff:' + key + ':' + userId, title, body }))); };

    app.locals.xamepayTransferRefunded = t => { Promise.resolve().then(() => tellSender(t)).catch(e => console.warn('XAMEPAY_TRANSFER_ALERTS_V1 sender:', e.message)); };

    // Every 10 minutes: catches a message missed in a restart, several failures close together, and transfers that nobody can settle automatically
    async function check() {
        const t = now(), first = await State.findOneAndUpdate({ key: 'main' }, { $setOnInsert: { since: t } }, { upsert: true, new: true }).lean();
        const from = new Date(Math.max(t - DAY, new Date(first.since) - HOUR)); // transfers from long before this was installed stay quiet
        const back = await Ledger.find({ status: 'refunded', settledAt: { $gte: from }, userId: { $ne: platformWalletId } }).sort({ settledAt: -1 }).limit(200).lean();
        for (const x of back) await tellSender(x);
        const recent = back.filter(x => t - new Date(x.settledAt) < HOUR);
        if (recent.length >= 3) {
            const reasons = new Map(); for (const x of recent.slice(0, 5)) { const r = (await reasonOf(x)) || 'no reason given'; reasons.set(r, (reasons.get(r) || 0) + 1); }
            await tellStaff('many:' + t.toISOString().slice(0, 13), recent.length + ' transfers failed', recent.length + ' transfers failed and were refunded in the last hour. Flutterwave says: ' + [...reasons].map(([r, n]) => r + ' (' + n + ')').join('; ') + '.');
        }
        const stuck = await Ledger.find({ status: { $in: ['reserved', 'submitted', 'unknown'] }, updatedAt: { $lte: new Date(t - 30 * MIN) }, createdAt: { $gte: new Date(t - 7 * DAY) } }).sort({ createdAt: 1 }).limit(20).lean();
        for (const x of stuck) {
            const known = /^\d+$/.test(String(x.providerReference || ''));
            await tellStaff('stuck:' + x.reference, 'A transfer needs checking', money(x.currency, x.principal) + ' from ' + (x.userId === platformWalletId ? 'the company payout' : x.userId) + ' has not finished after 30 minutes. ' +
                (known ? 'Flutterwave has it, but has given no final result that matches our record.' : 'Flutterwave never confirmed it, so it will not settle by itself.') + ' Find it in the Flutterwave dashboard by its reference: ' + x.reference);
        }
        return { refunded: back.length, stuck: stuck.length };
    }
    const runJob = () => Promise.resolve(withJobLock('xamepay_transfer_alerts', 5 * MIN, 9 * MIN, check)).catch(e => console.error('XAMEPAY_TRANSFER_ALERTS_V1 job failed:', e.message));
    if (deps.startJob !== false) { setInterval(runJob, 10 * MIN).unref(); setTimeout(runJob, 150000).unref(); }
    console.log('XAMEPAY_TRANSFER_ALERTS_V1 ready');
    return { check };
};
module.exports.why = why;
