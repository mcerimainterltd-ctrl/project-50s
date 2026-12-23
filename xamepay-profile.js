// XAMEPAY_PROFILE_V1: the signed-in user's own photo and name for XamePay. It can change only that user's photo.
'use strict';

const MAX = 3 * 1024 * 1024;
// The file type is read from the photo itself, never from its name.
function typeOf(b) {
    if (b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
    if (b.length > 100 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (b.length > 100 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    return '';
}

module.exports = function installProfile(deps) {
    const { app, mongoose, requireWalletSessionOwner, upload, announce } = deps;
    const FIELDS = 'xameId firstName lastName preferredName profilePic hideProfilePicture hidePreferredName';
    const User = () => mongoose.model('User');
    const fail = (res, status, message) => res.status(status).json({ success: false, code: 'PROFILE', message });
    const view = u => ({ success: true, xameId: u.xameId, name: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.preferredName || '', photo: u.profilePic || '' });

    app.get('/api/wallet/profile', async (req, res) => {
        try {
            const userId = String(req.query.userId || '').trim();
            if (!userId) return fail(res, 400, 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            const u = await User().findOne({ xameId: userId }).select(FIELDS).lean();
            return u ? res.json(view(u)) : fail(res, 404, 'User not found.');
        } catch (e) { console.error('XAMEPAY_PROFILE_V1 read failed:', e.message); return fail(res, 500, 'Could not load your profile.'); }
    });

    app.post('/api/wallet/profile/photo', async (req, res) => {
        try {
            const b = req.body || {}, userId = String(b.userId || '').trim();
            if (!userId) return fail(res, 400, 'Missing user.');
            if (!(await requireWalletSessionOwner(req, res, userId))) return;
            let url = '';
            if (b.remove !== true) {
                if (typeof b.photo !== 'string' || !b.photo) return fail(res, 400, 'Choose a photo.');
                if (b.photo.length > MAX * 4 / 3 + 4) return fail(res, 413, 'That photo is too large. Choose one under 3 MB.');
                const bytes = Buffer.from(b.photo, 'base64'), type = typeOf(bytes);
                if (!type) return fail(res, 400, 'Choose a JPG, PNG or WebP photo.');
                url = await upload(bytes, 'profile_' + userId + '_' + Date.now() + '.' + type);
                if (!/^https:\/\//.test(String(url || ''))) throw new Error('no address returned for the photo');
            }
            const u = await User().findOneAndUpdate({ xameId: userId }, { $set: { profilePic: url } }, { new: true }).select(FIELDS).lean();
            if (!u) return fail(res, 404, 'User not found.');
            // The same message XamePage already sends, so contacts there see the new photo.
            try {
                announce({ userId, profilePic: u.hideProfilePicture ? '' : url, preferredName: u.hidePreferredName ? userId : u.preferredName,
                    hideProfilePicture: u.hideProfilePicture, hidePreferredName: u.hidePreferredName });
            } catch (e) { console.warn('XAMEPAY_PROFILE_V1 announce failed:', e.message); }
            return res.json(view(u));
        } catch (e) { console.error('XAMEPAY_PROFILE_V1 photo failed:', e.message); return fail(res, 500, 'Could not save your photo. Please try again.'); }
    });

    console.log('XAMEPAY_PROFILE_V1 ready');
};
