// XAME_LINK_V1: anyone can pay a XamePay user from a web page, without the app or an account.
// The visitor pays on Flutterwave's own page (card, bank transfer or USSD). We never see card details.
// Who receives the money is fixed when the payment starts. The webhook, the return page and a check every 10 minutes all use the same settle(),
// which asks Flutterwave itself and credits through creditWalletOnce, so a payment is never credited twice or to somebody else.
'use strict';
const crypto = require('crypto');
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, TAG = 'XAME_LINK_V1', CUR = 'NGN', PRE = 'xamelink-';
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const esc = v => String(v == null ? '' : v).replace(/[&<>"'`]/g, c => '&#' + c.charCodeAt(0) + ';');
const clean = (v, n) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/(https?:\/\/|www\.)\S*/gi, ' ').replace(/\s+/g, ' ').trim()).slice(0, n).join('').trim();
const STORE = 'https://xamepage.com';

// What the receiver gets and what XamePay keeps. The provider's cost never comes out of XamePay's pocket:
// if it is higher than our fee (a foreign card), the difference comes off the amount received.
function share(paid, fee, cost) {
    const take = Math.max(money(fee), money(cost)), credit = money(Math.max(0, paid - take));
    return { credit, margin: credit > 0 ? money(Math.max(0, take - cost)) : 0 };
}

const CSS = `*{margin:0;padding:0;box-sizing:border-box}body{background:#04231B;color:#F2F7F4;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px}
.card{background:#0A3327;border:1px solid rgba(230,201,120,.25);border-radius:22px;padding:28px 22px;max-width:400px;width:100%}.c{text-align:center}
.pic{width:84px;height:84px;border-radius:50%;object-fit:cover;border:3px solid #E6C978;display:block;margin:0 auto 12px}.ini{display:flex;align-items:center;justify-content:center;background:#0FA66F;font-size:34px;font-weight:800}
h1{font-size:21px;line-height:1.3}.sub{color:#8FB5A5;font-size:14px;margin-top:4px;line-height:1.5}label{display:block;font-size:14px;color:#C9DDD4;margin:16px 0 6px;font-weight:600}
input{width:100%;background:#04231B;border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:14px;color:#fff;font-size:16px;font-family:inherit}input:focus{outline:2px solid #E6C978}
.amt{position:relative}.amt span{position:absolute;left:14px;top:13px;font-size:18px}.amt input{padding-left:36px;font-size:20px;font-weight:700}
.btn{display:block;width:100%;margin-top:18px;padding:15px;border:0;border-radius:12px;background:#E6C978;color:#10231b;font-size:16px;font-weight:800;text-align:center;text-decoration:none;cursor:pointer;font-family:inherit}.btn:disabled{opacity:.6}
.line{background:transparent;border:1px solid #E6C978;color:#E6C978}.sum{margin-top:14px;font-size:14px;color:#C9DDD4;min-height:20px}.err{color:#FFB0A8;font-size:14px;margin-top:12px;min-height:18px}
.row{display:flex;justify-content:space-between;gap:14px;padding:10px 0;border-bottom:1px solid rgba(255,255,255,.08);font-size:14px}.row b{text-align:right;word-break:break-word}.row span{color:#8FB5A5}.big{font-size:32px;font-weight:800;margin:10px 0 4px}.ico{font-size:46px}.foot{margin-top:16px;font-size:12px;color:#8FB5A5;text-align:center;line-height:1.6}.foot a{color:#E6C978}
@media print{body{background:#fff;color:#000}.card{background:#fff;border-color:#999}.row span,.sub,.foot{color:#444}.np{display:none}}`;
const page = (title, body, o = {}) => `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="robots" content="noindex">
${o.desc ? `<meta name="description" content="${esc(o.desc)}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(o.desc)}">` : ''}${o.refresh ? `<meta http-equiv="refresh" content="${o.refresh}">` : ''}<style>${CSS}</style></head><body>${body}
<div class="foot">XamePay by Mcerima International Limited<br><a href="${STORE}">xamepage.com</a></div></body></html>`;
const simple = (ico, title, text, extra = '') => page(title, `<div class="card c"><div class="ico">${ico}</div><h1>${esc(title)}</h1><p class="sub">${esc(text)}</p>${extra}</div>`);
const getApp = `<a class="btn np" href="${STORE}">Get XamePay free</a>`;

module.exports = function installXameLink(deps) {
    const { app, mongoose, Wallet, platformWalletId, creditWalletOnce, requireWalletSessionOwner, verifyAdminSecret, withJobLock, emitTo, flwKey, baseUrl } = deps;
    const now = deps.now || (() => new Date()), http = deps.fetch || ((...a) => fetch(...a)), User = () => mongoose.model('User');
    const schema = new mongoose.Schema({
        ref: { type: String, required: true, unique: true }, toId: { type: String, required: true }, toName: String,
        amount: { type: Number, required: true }, fee: { type: Number, required: true }, charge: { type: Number, required: true },
        fromName: String, note: { type: String, default: '' }, ipKey: String, status: { type: String, enum: ['pending', 'paid', 'failed', 'expired'], default: 'pending' },
        payments: [{ _id: false, id: String, paid: Number, credit: Number, margin: Number, done: { type: Boolean, default: false }, at: Date }],
        checks: { type: Number, default: 0 }, checkAt: Date, createdAt: Date, paidAt: Date
    }, { versionKey: false });
    schema.index({ toId: 1, createdAt: -1 }); schema.index({ status: 1, checkAt: 1 }); schema.index({ ipKey: 1, createdAt: -1 });
    const Pay = mongoose.model('XameLinkPayment', schema);
    const Setting = mongoose.model('XameLinkSetting', new mongoose.Schema({ key: { type: String, required: true, unique: true }, enabled: Boolean, testUserIds: { type: [String], default: undefined }, feePercent: Number, minAmount: Number, maxAmount: Number, updatedAt: Date }, { versionKey: false }));
    const ready = Pay.init(); ready.catch(e => console.error(TAG + ' indexes:', e.message));
    const D = { enabled: false, feePercent: 2.5, minAmount: 100, maxAmount: 200000 };
    async function getSettings() {
        const s = (await Setting.findOne({ key: 'main' }).lean()) || {}, out = { testUserIds: s.testUserIds || [] };
        for (const k of Object.keys(D)) out[k] = s[k] === undefined || s[k] === null ? D[k] : s[k];
        return out;
    }
    const canUse = (s, u) => s.enabled === true || s.testUserIds.includes(u);
    const feeOf = (a, s) => Math.ceil(Math.round(a * s.feePercent * 1e6) / 1e8); // whole naira, paid by the visitor on top
    const html = (res, st, body) => res.status(st).set({ 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }).send(body);

    async function receiver(id) {
        if (!/^[A-Za-z0-9_-]{4,40}$/.test(String(id || ''))) return null;
        const [u, w] = await Promise.all([User().findOne({ xameId: id }).select('xameId firstName lastName profilePic suspended').lean(), Wallet.findOne({ xameId: id }).select('currency').lean()]);
        if (!u || u.suspended) return null;
        return { id: u.xameId, name: clean((u.firstName || '') + ' ' + (u.lastName || ''), 80) || u.xameId, pic: /^https:\/\/[^\s"'<>]+$/.test(u.profilePic || '') ? u.profilePic : '', naira: !w || !w.currency || String(w.currency).toUpperCase() === CUR };
    }

    // ---- the page a visitor opens ----
    app.get('/web/pay/:xameId', async (req, res) => {
        try {
            const r = await receiver(req.params.xameId), s = await getSettings();
            if (!r) return html(res, 404, simple('🔍', 'Page not found', 'This payment link does not exist. Please check it with the person who sent it.'));
            if (!r.naira || !canUse(s, r.id)) return html(res, 200, simple('🛠️', 'Not available yet', 'Paying ' + r.name + ' from the web is not available yet. You can pay from the XamePay app.', getApp));
            const q = Number(req.query.amount), set = Number.isFinite(q) && q >= s.minAmount && q <= s.maxAmount ? money(q) : '', note = clean(req.query.note, 80);
            return html(res, 200, page('Pay ' + r.name, `<div class="card"><div class="c">${r.pic ? `<img class="pic" src="${esc(r.pic)}" alt="">` : `<div class="pic ini">${esc(Array.from(r.name)[0].toUpperCase())}</div>`}
<h1>Pay ${esc(r.name)}</h1><p class="sub">XameID ${esc(r.id)}<br>No app or account needed</p></div>
<form id="f"><label for="a">Amount</label><div class="amt"><span>₦</span><input id="a" type="number" inputmode="decimal" min="${s.minAmount}" max="${s.maxAmount}" step="0.01" value="${set}" placeholder="0" required></div>
<label for="n">Your name</label><input id="n" maxlength="60" autocomplete="name" required><label for="e">Your email, for the bank receipt</label><input id="e" type="email" maxlength="120" autocomplete="email" required>
<label for="t">What is it for? (optional)</label><input id="t" maxlength="80" value="${esc(note)}"><div class="sum" id="s" aria-live="polite"></div><div class="err" id="x" role="alert"></div><button class="btn" id="b">Continue</button></form>
<p class="foot">You pay on Flutterwave's secure page by card, bank transfer or USSD. Check that the name above is right, because a payment cannot be taken back. Cards from outside Nigeria cost more, and that is taken from the amount received.</p></div>
<script>(function(){var g=function(i){return document.getElementById(i)},p=${Number(s.feePercent)},lo=${Number(s.minAmount)},hi=${Number(s.maxAmount)},m=function(v){return '₦'+Number(v).toLocaleString('en-NG',{maximumFractionDigits:2})};
function sum(){var a=Number(g('a').value);if(!a){g('s').textContent='';return}if(a<lo||a>hi){g('s').textContent='Enter between '+m(lo)+' and '+m(hi)+'.';return}var f=Math.ceil(Math.round(a*p*1e6)/1e8);g('s').textContent='Fee '+m(f)+'. You pay '+m(a+f)+' in total.'}
g('a').addEventListener('input',sum);sum();window.addEventListener('pageshow',function(){g('b').disabled=false;g('b').textContent='Continue'});
g('f').addEventListener('submit',function(ev){ev.preventDefault();g('x').textContent='';g('b').disabled=true;g('b').textContent='Please wait…';
fetch('/api/web/pay/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({to:${JSON.stringify(r.id)},amount:Number(g('a').value),name:g('n').value,email:g('e').value,note:g('t').value})}).then(function(r){return r.json()}).then(function(d){if(d.success&&d.link){location.href=d.link;return}throw new Error(d.message||'')}).catch(function(e){g('x').textContent=e.message&&e.message.indexOf('fetch')<0?e.message:'Could not start the payment. Please try again.';g('b').disabled=false;g('b').textContent='Continue'})})})()</script>`,
                { desc: 'Pay ' + r.name + ' by card, bank transfer or USSD. No app needed.' }));
        } catch (e) { console.error(TAG + ' page:', e.message); return html(res, 503, simple('⏳', 'Please try again', 'This page could not open just now. Please try again in a minute.')); }
    });

    app.post('/api/web/pay/start', async (req, res) => {
        const no = (st, message) => res.status(st).json({ success: false, message });
        try {
            const b = req.body || {}, s = await getSettings(), r = await receiver(b.to), amount = money(b.amount), name = clean(b.name, 60), email = String(b.email || '').trim().toLowerCase();
            if (!r || !r.naira || !canUse(s, r.id)) return no(404, 'This person cannot be paid from the web right now.');
            if (typeof b.amount !== 'number' || !(amount >= s.minAmount && amount <= s.maxAmount)) return no(400, 'Enter an amount between ' + naira(s.minAmount) + ' and ' + naira(s.maxAmount) + '.');
            if (name.length < 2) return no(400, 'Enter your name.');
            if (!/^[^\s@<>"']{1,64}@[^\s@<>"']{1,60}\.[a-z]{2,20}$/.test(email)) return no(400, 'Enter a valid email address.');
            if (!flwKey()) return no(503, 'Payments are not available right now.');
            const t = now(), ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim(), ipKey = crypto.createHash('sha256').update('xl:' + ip).digest('hex').slice(0, 20), since = new Date(t - HOUR);
            if (await Pay.countDocuments({ ipKey, createdAt: { $gt: since } }) >= 15 || await Pay.countDocuments({ toId: r.id, createdAt: { $gt: since } }) >= 300) return no(429, 'Too many tries. Please wait a while and try again.');
            await ready;
            const ref = PRE + crypto.randomBytes(12).toString('hex'), fee = feeOf(amount, s), charge = money(amount + fee);
            await Pay.create([{ ref, toId: r.id, toName: r.name, amount, fee, charge, fromName: name, note: clean(b.note, 80), ipKey, status: 'pending', createdAt: t, checkAt: new Date(t.getTime() + 4 * MIN) }]);
            let d = null;
            try {
                const x = await http('https://api.flutterwave.com/v3/payments', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + flwKey(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tx_ref: ref, amount: charge, currency: CUR, redirect_url: baseUrl() + '/web/pay-return', payment_options: 'card,banktransfer,ussd', customer: { email, name }, customizations: { title: 'XamePay', description: 'Payment to ' + r.name }, meta: { xameLink: ref } }) });
                d = await x.json(); if (!x.ok) d = null;
            } catch (e) { console.error(TAG + ' checkout:', e.message); }
            const link = d && d.status === 'success' && d.data && d.data.link;
            if (!/^https:\/\//.test(String(link || ''))) { await Pay.updateOne({ ref }, { $set: { status: 'failed' } }); return no(502, 'The payment page could not open. Please try again.'); }
            return res.json({ success: true, link, ref });
        } catch (e) { console.error(TAG + ' start:', e.message); return no(503, 'Could not start the payment. Please try again.'); }
    });

    // ---- money ----
    async function ask(path) {
        const r = await http('https://api.flutterwave.com/v3' + path, { headers: { Authorization: 'Bearer ' + flwKey() }, signal: AbortSignal.timeout(10000) });
        const j = await r.json().catch(() => null);
        return { ok: r.ok && j && j.status === 'success', status: r.status, data: j && j.data };
    }
    // true: dealt with. false: try again later. Only what Flutterwave itself confirms counts.
    async function settle(id) {
        if (!flwKey() || !/^\d+$/.test(String(id || ''))) return false;
        const a = await ask('/transactions/' + id + '/verify'); if (!a.ok || !a.data) return false;
        return apply(a.data);
    }
    async function apply(t) {
        const id = String(t.id || ''), ref = String(t.tx_ref || ''), paid = money(t.amount);
        if (!/^\d+$/.test(id) || !/^xamelink-[a-f0-9]{24}$/.test(ref)) return true;
        const p = await Pay.findOne({ ref }).lean();
        if (!p) { console.error(TAG + ' payment without a record:', id); return true; }
        if (t.status === 'failed') { await Pay.updateOne({ ref, status: 'pending' }, { $set: { status: 'failed' } }); return true; }
        if (t.status !== 'successful') return false;
        if (String(t.currency || '').toUpperCase() !== CUR || !(paid > 0)) { console.error(TAG + ' currency or amount not expected, please check:', id); return true; }
        // The split is written down once, before any credit, so every later try uses the same figures
        if (!(p.payments || []).some(x => x.id === id)) {
            const net = Number(t.amount_settled), cost = Number.isFinite(net) && net > 0 && net <= paid ? money(paid - net) : Math.max(0, Number(t.app_fee) || 0);
            await Pay.updateOne({ ref, 'payments.id': { $ne: id } }, { $push: { payments: { id, paid, ...share(paid, p.fee, cost), done: false, at: now() } } });
        }
        const x = ((await Pay.findOne({ ref }).lean()).payments || []).find(y => y.id === id);
        if (!x) return false;
        if (x.done) return true;
        if (x.credit > 0) {
            const c = await creditWalletOnce('flutterwave', id, p.toId, x.credit, 'From ' + p.fromName + ' · Xame Link', '🔗', CUR, { source: 'xame_link', senderName: p.fromName, note: p.note });
            if (c.credited) {
                emitTo(p.toId, 'wallet:funded', { amount: x.credit, balance: c.wallet && c.wallet.balance });
                try { if (app.locals.xamepayNotify) await app.locals.xamepayNotify([{ userId: p.toId, key: 'xamelink:' + id, title: 'Money received', body: p.fromName + ' paid you ' + naira(x.credit) + ' with your Xame Link.' + (p.note ? ' For: ' + p.note : '') }]); } catch (e) { console.error(TAG + ' notice:', e.message); }
            }
        }
        if (x.margin > 0 && platformWalletId) await creditWalletOnce('flutterwave', id + '-fee', platformWalletId, x.margin, 'Xame Link fee', '🔗', CUR, { source: 'xame_link_fee' });
        await Pay.updateOne({ ref, payments: { $elemMatch: { id } } }, { $set: { 'payments.$.done': true, status: 'paid', paidAt: now() } });
        return true;
    }
    // Both Flutterwave webhooks hand over our payments here and answer with this number.
    app.locals.xameLinkWebhook = async id => { try { return (await settle(id)) ? 200 : 503; } catch (e) { console.error(TAG + ' webhook:', e.message); return 503; } };

    app.get('/web/pay-return', async (req, res) => {
        const ref = String(req.query.tx_ref || '');
        if (!/^xamelink-[a-f0-9]{24}$/.test(ref)) return res.redirect('/payment-pending');
        try { if (req.query.transaction_id) await settle(req.query.transaction_id); else if (req.query.status === 'cancelled') await Pay.updateOne({ ref, status: 'pending' }, { $set: { status: 'failed' } }); } catch (e) { console.error(TAG + ' return:', e.message); }
        return res.redirect('/web/receipt/' + ref);
    });
    app.get('/web/receipt/:ref', async (req, res) => {
        try {
            const ref = String(req.params.ref), p = /^xamelink-[a-f0-9]{24}$/.test(ref) && await Pay.findOne({ ref }).lean();
            if (!p) return html(res, 404, simple('🔍', 'Receipt not found', 'Please check the link.'));
            const again = `<a class="btn line np" href="/web/pay/${esc(p.toId)}">Pay again</a>`;
            if (p.status === 'failed') return html(res, 200, simple('✖️', 'Payment not completed', 'The payment to ' + p.toName + ' did not go through. If money left your account, keep this page: we check again by ourselves.', again));
            if (p.status !== 'paid') return html(res, 200, page('Checking your payment', `<div class="card c"><div class="ico">⏳</div><h1>Checking your payment</h1><p class="sub">This page updates by itself. A bank transfer can take a few minutes. Please do not pay twice.</p></div>`, { refresh: now() - p.createdAt < 30 * MIN ? 8 : 0 }));
            const paid = money(p.payments.reduce((a, x) => a + x.paid, 0)), got = money(p.payments.reduce((a, x) => a + x.credit, 0)), row = (a, b) => `<div class="row"><span>${a}</span><b>${esc(b)}</b></div>`;
            return html(res, 200, page('Receipt', `<div class="card"><div class="c"><div class="ico">✅</div><h1>Payment successful</h1><div class="big">${naira(got)}</div><p class="sub">received by ${esc(p.toName)}</p></div><div style="margin-top:16px">${row('From', p.fromName)}${row('To', p.toName)}${p.note ? row('For', p.note) : ''}${row('You paid', naira(paid))}${row('Fee', naira(money(paid - got)))}${row('Date', new Date(p.paidAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' }))}${row('Reference', p.ref)}</div>
<button class="btn line np" onclick="print()">Save or print receipt</button><p class="sub c np" style="margin-top:20px">Want to receive money like this? Get your own free Xame Link.</p>${getApp}</div>`));
        } catch (e) { return html(res, 503, simple('⏳', 'Please try again', 'The receipt could not open just now. Your payment is not affected.')); }
    });
    // Where the app's own card payments end. These pages were missing.
    const back = 'You can close this page and go back to XamePay.';
    app.get('/payment-success', (req, res) => html(res, 200, simple('✅', 'Payment received', 'The money is in your wallet. ' + back)));
    app.get('/payment-failed', (req, res) => html(res, 200, simple('✖️', 'Payment not completed', 'No money was added to your wallet. ' + back)));
    app.get('/payment-pending', (req, res) => html(res, 200, simple('⏳', 'Checking your payment', 'We are still waiting for the bank. Your wallet updates by itself. Please do not pay twice. ' + back)));

    // ---- finds payments whose message never arrived ----
    async function sweep() {
        if (!flwKey()) return 0;
        const t = now(), list = await Pay.find({ status: { $in: ['pending', 'failed'] }, checkAt: { $lte: t } }).sort({ checkAt: 1 }).limit(40).lean();
        for (const p of list) {
            const age = t - p.createdAt, next = age > 2 * DAY ? null : new Date(t.getTime() + Math.min(12 * HOUR, 10 * MIN * Math.pow(2, p.checks)));
            await Pay.updateOne({ ref: p.ref }, { $set: { checkAt: next }, $inc: { checks: 1 } });
            try { const a = await ask('/transactions/verify_by_reference?tx_ref=' + p.ref); if (a.ok && a.data) await apply(a.data); } catch (e) { console.error(TAG + ' check:', e.message); }
            if (!next) await Pay.updateOne({ ref: p.ref, status: 'pending' }, { $set: { status: 'expired' } });
        }
        return list.length;
    }
    const job = () => Promise.resolve(withJobLock('xame_link_sweep', 8 * MIN, 9 * MIN, sweep)).catch(e => console.error(TAG + ' job:', e.message));
    if (deps.startJob !== false) { setInterval(job, 10 * MIN).unref(); setTimeout(job, 2 * MIN).unref(); }

    // ---- for the XamePay app ----
    app.get('/api/wallet/xame-link', async (req, res) => {
        try {
            const u = String(req.query.userId || '').trim(); if (!(await requireWalletSessionOwner(req, res, u))) return;
            const s = await getSettings(), r = await receiver(u);
            if (!r || !r.naira || !canUse(s, u)) return res.json({ success: true, visible: false });
            const l = await Pay.find({ toId: u, status: 'paid' }).sort({ createdAt: -1 }).limit(20).lean();
            return res.json({ success: true, visible: true, url: baseUrl() + '/web/pay/' + encodeURIComponent(u), name: r.name, feePercent: s.feePercent, minAmount: s.minAmount, maxAmount: s.maxAmount,
                payments: l.map(p => ({ from: p.fromName, note: p.note, amount: money(p.payments.reduce((a, x) => a + x.credit, 0)), date: p.paidAt })) });
        } catch (e) { return res.status(503).json({ success: false, message: 'Please try again shortly.' }); }
    });

    // ---- admin ----
    async function adminView() {
        const l = await Pay.find({ createdAt: { $gte: new Date(now() - 30 * DAY) } }).select('status payments').limit(20000).lean(), y = l.filter(p => p.status === 'paid').flatMap(p => p.payments), n = k => l.filter(p => p.status === k).length;
        return { success: true, settings: await getSettings(), totals: { started: l.length, paid: n('paid'), pending: n('pending'), failed: n('failed') + n('expired'), received: money(y.reduce((a, x) => a + x.credit, 0)), earned: money(y.reduce((a, x) => a + x.margin, 0)) } };
    }
    const A = '/api/admin/xamepay/xame-link';
    app.get(A, async (req, res) => { if (!verifyAdminSecret(req, res)) return; try { return res.json(await adminView()); } catch (e) { return res.status(500).json({ success: false, message: e.message }); } });
    app.post(A, async (req, res) => {
        if (!verifyAdminSecret(req, res)) return;
        try {
            const b = req.body || {}, set = {}, no = m => res.status(400).json({ success: false, message: m });
            for (const k of ['feePercent', 'minAmount', 'maxAmount']) if (b[k] !== undefined) { const n = Number(b[k]); if (b[k] === null || b[k] === '' || !Number.isFinite(n)) return no('Fill in every number.'); set[k] = money(n); }
            if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return no('enabled must be true or false.'); set.enabled = b.enabled; }
            if (b.testUserIds !== undefined) { if (!Array.isArray(b.testUserIds)) return no('testUserIds must be a list.'); set.testUserIds = b.testUserIds.map(x => String(x).trim()).filter(Boolean).slice(0, 50); }
            const n = { ...(await getSettings()), ...set };
            if (n.feePercent < 0 || n.feePercent > 10) return no('The fee can be 0 to 10 percent.');
            if (n.minAmount < 100 || n.maxAmount < n.minAmount || n.maxAmount > 5000000) return no('The smallest amount must be 100 or more, and the largest up to 5,000,000.');
            await Setting.updateOne({ key: 'main' }, { $set: { ...set, updatedAt: now() } }, { upsert: true });
            return res.json(await adminView());
        } catch (e) { return res.status(500).json({ success: false, message: e.message }); }
    });
    console.log(TAG + ' ready');
    return { settle, sweep, getSettings };
};
Object.assign(module.exports, { share, esc });
