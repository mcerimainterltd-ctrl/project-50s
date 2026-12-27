// XAMEPAY_PIN_FORGOT_V1: a forgotten transaction PIN is replaced with a code sent to the owner, then bank and overseas transfers wait 24 hours.
'use strict';
const crypto = require('crypto');
const MIN = 60000, DAY = 86400000;

module.exports = function installPin(deps) {
    const { app, mongoose, Wallet, requireWalletSessionOwner, sendSms, sendEmail } = deps; // sendSms and sendEmail are null when not set up
    const Reset = mongoose.model('XamePayPinReset', new mongoose.Schema({
        userId: { type: String, required: true, unique: true }, codeHash: { type: String, default: '' }, expires: { type: Date, default: null }, attempts: { type: Number, default: 0 },
        sentAt: { type: Date, default: null }, dayStart: { type: Date, default: null }, dayCount: { type: Number, default: 0 }, pausedUntil: { type: Date, default: null }
    }, { versionKey: false }));
    const hash = (userId, code) => crypto.createHash('sha256').update(userId + ':' + code).digest('hex');
    const fail = (res, st, code, message) => res.status(st).json({ success: false, code, message });
    const when = d => new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const route = (path, fn) => app.post(path, async (req, res) => {
        try {
            const userId = String((req.body && req.body.userId) || '').trim();
            if (!userId) return fail(res, 400, 'BAD_REQUEST', 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            await fn(req.body, res, userId);
        } catch (e) { console.error('XAMEPAY_PIN_FORGOT_V1:', e.message); if (!res.headersSent) fail(res, 503, 'TRY_AGAIN', 'That did not work. Please try again shortly.'); }
    });

    // Says why bank and overseas transfers must wait, or null. If the check itself fails, transfers are refused, not let through.
    app.locals.xamepayPinPause = async userId => {
        const r = await Reset.findOne({ userId: String(userId || '') }).select('pausedUntil').lean();
        return r && r.pausedUntil && new Date(r.pausedUntil) > new Date()
            ? 'Your PIN was reset recently. To keep your money safe, bank and overseas transfers open again on ' + when(r.pausedUntil) + ' (Nigerian time).' : null;
    };

    route('/api/wallet/pin/forgot', async (b, res, userId) => {
        const now = new Date(), [u, w] = await Promise.all([mongoose.model('User').findOne({ xameId: userId }).select('phone extraSecurity').lean(), Wallet.findOne({ xameId: userId }).select('transactionPin').lean()]);
        if (!w || !w.transactionPin) return fail(res, 400, 'NO_PIN', 'You have no PIN yet. Turn on Transaction PIN in Settings to set one.');
        const es = (u && u.extraSecurity) || {}, phone = (u && u.phone) || es.phone || '', email = es.email || '';
        const bySms = sendSms && phone, byEmail = !bySms && sendEmail && email;
        if (!bySms && !byEmail) return fail(res, 400, 'NO_CONTACT', 'There is no phone number or email on your account to send a code to. Please contact XamePay support.');
        const r = (await Reset.findOne({ userId }).lean()) || {}, sameDay = r.dayStart && now - new Date(r.dayStart) < DAY;
        if (r.sentAt && now - new Date(r.sentAt) < MIN) return fail(res, 429, 'WAIT', 'A code was just sent. Please wait a minute before asking for another.');
        if (sameDay && r.dayCount >= 5) return fail(res, 429, 'TOO_MANY', 'Too many codes today. Please try again tomorrow, or contact XamePay support.');
        const code = String(crypto.randomInt(100000, 1000000));
        await Reset.updateOne({ userId }, { $set: { codeHash: hash(userId, code), expires: new Date(now.getTime() + 10 * MIN), attempts: 0, sentAt: now,
            dayStart: sameDay ? r.dayStart : now, dayCount: (sameDay ? r.dayCount : 0) + 1 } }, { upsert: true });
        const text = 'Your XamePay PIN reset code is ' + code + '. It lasts 10 minutes. Never share it, not even with XamePay staff.';
        try { await (bySms ? sendSms(phone, text) : sendEmail(email, 'Your XamePay PIN reset code', text)); }
        catch (e) {
            console.error('XAMEPAY_PIN_FORGOT_V1 send failed:', e.message);
            await Reset.updateOne({ userId }, { $set: { codeHash: '', sentAt: null } });
            return fail(res, 502, 'NOT_SENT', 'The code could not be sent. Please try again shortly.');
        }
        return res.json({ success: true, message: 'We sent a code to ' + (bySms ? 'the number ending ' + phone.replace(/\D/g, '').slice(-3) : email.slice(0, 1) + '***@' + email.split('@')[1]) + '.' });
    });

    route('/api/wallet/pin/reset', async (b, res, userId) => {
        const code = String(b.code || '').trim(), newPin = String(b.newPin || ''), now = new Date();
        if (!/^\d{4,6}$/.test(newPin)) return fail(res, 400, 'BAD_PIN', 'Your new PIN must be 4 to 6 digits.');
        if (!/^\d{6}$/.test(code)) return fail(res, 400, 'BAD_CODE', 'Enter the 6-digit code.');
        // Counts the try first, so many tries at once cannot get past the limit.
        const r = await Reset.findOneAndUpdate({ userId, codeHash: { $ne: '' }, expires: { $gt: now }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { new: true }).lean();
        if (!r) return fail(res, 400, 'NO_CODE', 'That code has expired or was tried too many times. Please ask for a new one.');
        if (!crypto.timingSafeEqual(Buffer.from(r.codeHash), Buffer.from(hash(userId, code)))) return fail(res, 400, 'BAD_CODE', 'That code is not right. ' + (5 - r.attempts) + ' tries left.');
        const pinHash = await require('bcryptjs').hash(newPin, 10), pausedUntil = new Date(now.getTime() + DAY);
        // The pause starts before the PIN changes, and the code works once.
        const used = await Reset.findOneAndUpdate({ userId, codeHash: r.codeHash }, { $set: { codeHash: '', pausedUntil } }, { new: true }).lean();
        if (!used) return fail(res, 400, 'NO_CODE', 'That code was already used.');
        await Wallet.updateOne({ xameId: userId }, { $set: { transactionPin: pinHash, pinEnabled: true, pinAttempts: 0, pinLockedUntil: null } });
        console.log('XAMEPAY_PIN_FORGOT_V1 reset for', userId);
        const tell = app.locals.xamepayNotify;
        if (tell) Promise.resolve(tell([{ userId, key: 'pin:' + userId + ':' + now.getTime(), title: 'Your PIN was reset',
            body: 'Your transaction PIN was changed with a code. Bank and overseas transfers open again on ' + when(pausedUntil) + '. If this was not you, contact XamePay support now.' }])).catch(() => {});
        return res.json({ success: true, message: 'Your new PIN is set. Bank and overseas transfers open again on ' + when(pausedUntil) + '.' });
    });
    console.log('XAMEPAY_PIN_FORGOT_V1 ready');
};
