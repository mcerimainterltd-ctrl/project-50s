// XAMEPAY_NG_NETWORK_V1: the network a Nigerian mobile number was issued on, from the NCC number ranges.
// Only a backup for auto-select when the live lookup fails: a number moved to another network keeps its old range, so the user can still change it.
'use strict';
const RANGES = {
    MTN: '703 704 706 707 803 806 810 813 814 816 903 906 913 916 7025 7026',
    Airtel: '701 708 802 808 812 901 902 904 907 911 912',
    Glo: '705 805 807 811 815 905 915',
    '9mobile': '809 817 818 908 909'
};
const BY_RANGE = new Map(Object.entries(RANGES).flatMap(([name, list]) => list.split(' ').map(p => [p, name])));

module.exports = function ngNetwork(phone) {
    const d = String(phone || '').replace(/\D/g, '').replace(/^(?:00)?234/, '').replace(/^0/, '');
    if (d.length !== 10) return '';
    return BY_RANGE.get(d.slice(0, 4)) || BY_RANGE.get(d.slice(0, 3)) || '';
};
