// XAMEPAY_UPDATE_CHECK_V1: tells the XamePay app which approved build is newest, and only when its file can really be downloaded.
'use strict';
module.exports = function installUpdateCheck({ app, getApproved, resolveAsset, baseUrl, now = Date.now }) {
    const KEEP = 5 * 60000, saved = {};
    app.get('/api/xamepay/version', async (req, res) => {
        const ios = String(req.query.platform || '').toLowerCase() === 'ios', key = ios ? 'ios' : 'android';
        try {
            // Every phone asks when it opens, so one answer is shared for 5 minutes
            if (!saved[key] || now() - saved[key].at > KEEP) {
                const work = (async () => {
                    const v = await getApproved();
                    if (!v) return { success: true, available: false };
                    const file = await resolveAsset(`v${v.version}-build${v.buildNumber}${ios ? '-ios' : ''}`, ios ? '.ipa' : '.apk');
                    return file ? { success: true, available: true, version: v.version, buildNumber: v.buildNumber, url: baseUrl + '/api/xamepay/download/' + key }
                        : { success: true, available: false };
                })();
                saved[key] = { at: now(), work };
                work.catch(() => { delete saved[key]; });
            }
            res.set('Cache-Control', 'no-store');
            return res.json(await saved[key].work);
        } catch (e) {
            console.error('XAMEPAY_UPDATE_CHECK_V1:', e.message);
            return res.status(503).json({ success: false, message: 'Could not check for updates.' });
        }
    });
};
