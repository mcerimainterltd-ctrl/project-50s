// XAMEPAGE_SEND_LATER_V1: announcements that go out by themselves at a chosen time, and a private test to one XameID.
// Each one is claimed in the database before it is sent, so a restart or a second server cannot send it twice.
'use strict';
const crypto = require('crypto');
const MIN = 60000, HOUR = 60 * MIN, LATE = 6 * HOUR; // more than 6 hours late is not sent, because the moment has passed
const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const lagos = d => new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

module.exports = function installSendLater(deps) {
    const { app, mongoose, Announcement, User, push, toChat, verifyAdminSecret, withJobLock, alertStaff } = deps, now = deps.now || (() => new Date());
    const Later = mongoose.model('XamePageSendLater', new mongoose.Schema({
        postId: { type: String, required: true, unique: true }, post: { type: Object, required: true }, sendAt: { type: Date, required: true, index: true },
        status: { type: String, default: 'waiting', index: true }, // waiting, sending, sent, late, cancelled, check
        startedAt: Date, sentAt: Date, reached: { type: Number, default: 0 }, failed: { type: Number, default: 0 }, createdAt: { type: Date, default: Date.now }
    }, { versionKey: false }));

    function read(b) {
        const p = { title: text(b.title, 120), caption: text(b.caption, 1000), mediaUrl: text(b.mediaUrl, 2000), mediaType: b.mediaType === 'video' ? 'video' : 'image',
            actionUrl: text(b.downloadUrl, 2000), actionLabel: text(b.actionLabel, 60), version: text(b.version, 30), platform: 'both', ipaUrl: '' };
        if (!p.title || !p.mediaUrl) return { error: 'Title and media are required.' };
        if (!/^https:\/\/\S+$/.test(p.mediaUrl)) return { error: 'The media link must start with https://' };
        if (p.actionUrl && !/^https:\/\/\S+$/.test(p.actionUrl)) return { error: 'The action link must start with https://' };
        return { p };
    }
    const message = (p, id) => ({ android: { priority: 'high' }, notification: { title: `XamePage${p.version ? ' v' + p.version : ''}: ${p.title}`, body: p.caption || 'New announcement from XamePage.' },
        data: { type: 'announcement', postId: id, title: p.title, mediaUrl: p.mediaUrl, downloadUrl: p.actionUrl, version: p.version } });
    const ensurePost = x => Announcement.updateOne({ announcementId: x.postId }, { $setOnInsert: { announcementId: x.postId, ...x.post, ts: now() } }, { upsert: true });

    async function sendOne(x) {
        await ensurePost(x);
        let reached = 0, failed = 0, last = null;
        for (;;) { // in groups, so a large number of users does not overload the server
            const users = await User.find({ fcmToken: { $nin: ['', null] }, ...(last ? { _id: { $gt: last } } : {}) }).sort({ _id: 1 }).limit(200).select('fcmToken').lean();
            if (!users.length) break;
            last = users[users.length - 1]._id;
            await Promise.all(users.map(u => push({ token: u.fcmToken, ...message(x.post, x.postId) }).then(() => { reached++; }, () => { failed++; })));
        }
        await Later.updateOne({ postId: x.postId }, { $set: { status: 'sent', sentAt: now(), reached, failed } });
        console.log('XAMEPAGE_SEND_LATER_V1 sent', x.postId, reached, 'reached,', failed, 'failed');
    }

    async function runDue() {
        const t = now();
        for (const x of await Later.find({ status: 'waiting', sendAt: { $lte: t } }).sort({ sendAt: 1 }).limit(10).lean()) {
            const late = t - new Date(x.sendAt) > LATE;
            const mine = await Later.updateOne({ postId: x.postId, status: 'waiting' }, { $set: { status: late ? 'late' : 'sending', startedAt: t } });
            if (mine.modifiedCount !== 1) continue; // cancelled or taken a moment ago
            if (late) { alertStaff('"' + x.post.title + '" was not sent: the server was off at ' + lagos(x.sendAt) + ' and it is now too late.'); continue; }
            try { await sendOne(x); }
            catch (e) { console.error('XAMEPAGE_SEND_LATER_V1 send:', e.message); }
        }
        // Stopped half way, for example by a restart: the post is made sure of, but phones are not notified a second time.
        for (const x of await Later.find({ status: 'sending', startedAt: { $lt: new Date(t.getTime() - 15 * MIN) } }).limit(10).lean()) {
            await ensurePost(x);
            const r = await Later.updateOne({ postId: x.postId, status: 'sending' }, { $set: { status: 'check' } });
            if (r.modifiedCount === 1) alertStaff('"' + x.post.title + '" is in Discovery, but sending was interrupted, so some phones may not have been notified.');
        }
    }

    const run = (name, fn) => async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try { return await fn(req.body || {}, res); }
        catch (e) { console.error('XAMEPAGE_SEND_LATER_V1 ' + name + ':', e.message); return res.status(500).json({ success: false, message: 'That did not work. Please try again.' }); }
    };
    const list = async () => (await Later.find({}).sort({ createdAt: -1 }).limit(20).lean())
        .map(x => ({ id: x.postId, title: x.post.title, type: x.post.mediaType, when: lagos(x.sendAt), status: x.status, reached: x.reached, failed: x.failed }));

    app.post('/api/admin/send-later/list', run('list', async (b, res) => res.json({ success: true, items: await list() })));

    app.post('/api/admin/send-later/add', run('add', async (b, res) => {
        const { p, error } = read(b);
        if (error) return res.status(400).json({ success: false, message: error });
        // The time is typed as Nigeria time
        const at = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(String(b.at || '')) ? new Date(b.at + ':00+01:00') : null;
        if (!at || isNaN(at)) return res.status(400).json({ success: false, message: 'Choose the date and time.' });
        if (at <= now()) return res.status(400).json({ success: false, message: 'That time has already passed.' });
        if (at - now() > 366 * 24 * HOUR) return res.status(400).json({ success: false, message: 'Choose a time within a year.' });
        if (await Later.findOne({ status: 'waiting', sendAt: at, 'post.title': p.title }).lean()) return res.status(409).json({ success: false, message: 'This is already set for that time.' });
        await Later.create([{ postId: crypto.randomUUID(), post: p, sendAt: at, createdAt: now() }]);
        return res.json({ success: true, message: 'Set for ' + lagos(at) + ', Nigeria time.', items: await list() });
    }));

    app.post('/api/admin/send-later/cancel', run('cancel', async (b, res) => {
        const r = await Later.updateOne({ postId: String(b.id || ''), status: 'waiting' }, { $set: { status: 'cancelled' } });
        return r.modifiedCount === 1 ? res.json({ success: true, message: 'Cancelled.', items: await list() })
            : res.status(409).json({ success: false, message: 'It has already started or was cancelled.', items: await list() });
    }));

    app.post('/api/admin/send-later/test', run('test', async (b, res) => {
        const { p, error } = read(b), xameId = text(b.testId, 20);
        if (error) return res.status(400).json({ success: false, message: error });
        const u = /^\d{12}$/.test(xameId) ? await User.findOne({ xameId }).select('xameId fcmToken').lean() : null;
        if (!u) return res.status(404).json({ success: false, message: 'Enter your own XameID for the test.' });
        await toChat({ xameId, id: 'announce-test-' + crypto.randomUUID(), text: 'TEST, only you can see this\n\n' + p.title + (p.caption ? '\n' + p.caption : '') + (p.actionUrl ? '\n' + p.actionUrl : ''), media: p.mediaUrl, type: p.mediaType });
        let phone = 'No phone notification: this account has no phone registered for them.';
        if (u.fcmToken) phone = await push({ token: u.fcmToken, ...message({ ...p, title: 'TEST ' + p.title }, 'test') }).then(() => 'A phone notification was sent too.', () => 'The phone notification failed.');
        return res.json({ success: true, message: 'Test sent to ' + xameId + ' only. Open the XamePage chat to see it. ' + phone });
    }));

    setInterval(() => withJobLock('xamepage_send_later', 14 * MIN, 0, runDue).catch(e => console.error('XAMEPAGE_SEND_LATER_V1:', e.message)), 20000).unref();
    return { runDue };
};
