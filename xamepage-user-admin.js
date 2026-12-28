// XAMEPAGE_USER_DETAILS_V1: the Admin Console's Users tab. Finds a user, and corrects a real name or date of birth.
'use strict';
const TEAM_ID = '058000000001';
const plain = s => String(s == null ? '' : s).replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&#x2F;/g, '/').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function cleanName(v) {
    const s = String(v == null ? '' : v).normalize('NFC').replace(/[\u2018\u2019`]/g, "'").replace(/\s+/g, ' ').trim();
    return s.length <= 40 && /^\p{L}[\p{L}\p{M} .'-]*$/u.test(s) ? s : '';
}
function cleanDob(v, now) {
    const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v == null ? '' : v).trim()); if (!x) return '';
    const t = new Date(Date.UTC(+x[1], x[2] - 1, +x[3])), age = now.getUTCFullYear() - x[1];
    return t.getUTCMonth() === x[2] - 1 && t.getUTCDate() === +x[3] && t < now && age >= 1 && age <= 115 ? x[0] : '';
}
// What anyone may see when looking for a person to add. Sign-in keys, contacts, phone, email and date of birth never leave the server here.
function publicUser(u, online) {
    return { xameId: u.xameId, firstName: plain(u.firstName), lastName: plain(u.lastName), preferredName: u.hidePreferredName ? '' : (u.preferredName || ''),
        profilePic: u.hideProfilePicture ? '' : (u.profilePic || ''), hideProfilePicture: Boolean(u.hideProfilePicture), hidePreferredName: Boolean(u.hidePreferredName), isOnline: Boolean(online) };
}
module.exports = function installUserAdmin(deps) {
    const { app, User, Wallet, AdminLog, mongoose, consoleAuth, verifyAdminSecret, adminLog, isOnline } = deps, now = deps.now || (() => new Date());
    const bad = (res, message, extra) => res.status(400).json(Object.assign({ success: false, message }, extra));
    async function adminUser(u) {
        const w = await Wallet.findOne({ xameId: u.xameId }).select('virtualAccount').lean(), va = (w && w.virtualAccount) || {}, es = u.extraSecurity || {};
        const past = await AdminLog.find({ action: 'user-details', 'details.xameId': u.xameId }).sort({ at: -1 }).limit(5).lean();
        return { xameId: u.xameId, firstName: plain(u.firstName), lastName: plain(u.lastName), preferredName: u.preferredName || '', profilePic: u.profilePic || '', dob: u.dob, phone: u.phone || '',
            contacts: (u.contacts || []).map(() => 1), sessions: (u.sessions || []).map(s => ({ deviceInfo: s.deviceInfo, location: s.location, createdAt: s.createdAt, lastSeen: s.lastSeen })), // never the sign-in keys
            extraSecurity: { enabled: Boolean(es.enabled), email: es.email || '', phone: es.phone || '' }, fcmToken: u.fcmToken ? 'set' : '', hideProfilePicture: Boolean(u.hideProfilePicture), hidePreferredName: Boolean(u.hidePreferredName),
            createdAt: u.createdAt, suspended: Boolean(u.suspended), isOnline: isOnline(u.xameId),
            bank: va.accountNumber ? { name: va.accountName || '', bank: va.bankName || '', last4: String(va.accountNumber).slice(-4) } : null,
            corrections: past.map(p => ({ at: p.at, by: p.by, before: p.details.before, after: p.details.after, reason: p.details.reason })) };
    }
    app.post('/api/admin/user-search', consoleAuth, async (req, res) => {
        try {
            const q = String((req.body || {}).xameId || '').trim();
            if (!q || q.length > 60) return bad(res, 'Search query required.');
            const one = await User.findOne({ xameId: q }).lean();
            if (one) return res.json({ success: true, user: await adminUser(one), users: null });
            const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
            const list = await User.find({ $or: [{ firstName: rx }, { lastName: rx }, { preferredName: rx }] }).limit(20).lean();
            if (!list.length) return res.status(404).json({ success: false, message: 'No user found.' });
            const users = []; for (const u of list) users.push(await adminUser(u));
            return res.json(users.length === 1 ? { success: true, user: users[0], users: null } : { success: true, user: null, users });
        } catch (e) { console.error('XAMEPAGE_USER_DETAILS_V1 search:', e.message); res.status(500).json({ success: false, message: 'Server error.' }); }
    });
    app.post('/api/admin/user-details', async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, id = String(b.xameId || '').trim(), u = /^\w{6,20}$/.test(id) && await User.findOne({ xameId: id }).lean();
            if (!u) return res.status(404).json({ success: false, message: 'User not found.' });
            if (id === TEAM_ID) return bad(res, 'This is the official XamePage account. Its details cannot be changed here.');
            const firstName = cleanName(b.firstName), lastName = cleanName(b.lastName), dob = cleanDob(b.dob, now()), reason = String(b.reason || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 200);
            if (!firstName) return bad(res, 'Check the first name: letters, spaces, hyphens and apostrophes only, up to 40.');
            if (!lastName) return bad(res, 'Check the last name: letters, spaces, hyphens and apostrophes only, up to 40.');
            if (!dob && b.dob !== u.dob) return bad(res, 'Check the date of birth.');
            if (reason.length < 3) return bad(res, 'Write a short reason, for example: user asked, saw ID.');
            const before = {}, after = {}, want = { firstName, lastName, dob: dob || u.dob };
            for (const k of Object.keys(want)) if (want[k] !== (k === 'dob' ? u[k] : plain(u[k]))) { before[k] = plain(u[k]); after[k] = want[k]; }
            if (!Object.keys(after).length) return bad(res, 'Nothing has changed.');
            if ((after.firstName || after.lastName) && b.bankSeen !== true) {
                const w = await Wallet.findOne({ xameId: id }).select('virtualAccount').lean(), va = (w && w.virtualAccount) || {};
                if (va.accountNumber) return bad(res, 'This user has a XamePay bank account in the name "' + (va.accountName || '') + '" (ending ' + String(va.accountNumber).slice(-4) + '). The bank keeps that name. Transfers inside XamePay will show the new one.', { needsBank: true });
            }
            // Only if nobody else changed these details meanwhile
            const r = await User.updateOne({ xameId: id, firstName: u.firstName, lastName: u.lastName, dob: u.dob }, { $set: after });
            if (!r.matchedCount) return bad(res, 'These details changed a moment ago. Search the user again.');
            if (after.dob) { // a greeting planned for the old date makes way for the new one, unless something was already sent
                try { const idle = { $nin: ['sent', 'sending', 'unknown'] }; await mongoose.model('XamePageBirthdayGreeting').deleteMany({ xameId: id, 'sms.status': idle, 'email.status': idle, 'inapp.status': idle }); }
                catch (e) { console.warn('XAMEPAGE_USER_DETAILS_V1 greeting reset:', e.message); }
            }
            await adminLog(req, 'user-details', { xameId: id, before, after, reason });
            res.json({ success: true, message: 'Saved: ' + Object.keys(after).map(k => ({ firstName: 'first name', lastName: 'last name', dob: 'date of birth' }[k])).join(', ') + '.', user: await adminUser(await User.findOne({ xameId: id }).lean()) });
        } catch (e) { console.error('XAMEPAGE_USER_DETAILS_V1 save:', e.message); res.status(500).json({ success: false, message: 'Server error. Nothing was confirmed, search the user again.' }); }
    });
    console.log('XAMEPAGE_USER_DETAILS_V1 ready');
};
Object.assign(module.exports, { publicUser, cleanName, cleanDob });
