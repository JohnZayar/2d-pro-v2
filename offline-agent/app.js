/**
 * app.js — 2D Agent Offline v1.0.36
 * Fully offline: IndexedDB on this phone is the ONLY data store.
 * No server, no sync, nothing ever sent anywhere. License key + PIN
 * replaces login (same ECDSA P-256 scheme as 2D Master Offline v24,
 * app marker '2DA' — a Master key cannot open this app and vice versa).
 *
 * Frame: 2D Agent Pro v169 (home menu, POS entry, board, vouchers,
 * players, daily, weekly). Inside rebuilt: local sessions / players /
 * records / winning numbers; voucher-first (per-person only, All
 * voucher behind a button); two ledgers — ကြီးငယ် (big-small, ALWAYS
 * visible) and the usual 2D ledger — hidden completely until the
 * secret 6-digit code in Settings unlocks it PERMANENTLY (Pho Dec 8
 * 12:23 split: "ကြီးငယ် ပေါ်နေမယ်, 2D ပဲ ဖျောက်မယ်"; Dec 8 10:02
 * permanent rule: "ပင်ထည့်လိုက်ရင်ပွင့်ဆိုတာ ခုလိုပိတ်လိုက်ဖွင့်လိုက်
 * မဟုတ်ဘူး" — once opened it stays open for good, never re-hides;
 * no trace of the 2D ledger while locked, nothing that names it).
 *
 * Screens (home menu):
 *  - entry    : 📝 စာရင်းသွင်းရန် — v1 POS style (boxes + color keypad + numpad + ထည့်မည်)
 *  - records  : 📋 ဘောက်ချာ — per-person vouchers ONLY (All voucher behind a button)
 *  - players  : 👥 လူစာရင်း
 *  - bigsmall : 🔢 ကြီးငယ်လည်ဂျာ — list (zero-money cells excluded),
 *               copy by sheets (10/20/30) or whole sheet; sort toggle:
 *               လည်ဂျာ 00→99 (default) / ကြီးငယ် amount-first
 *  - daily    : 📅 တနေ့စာ
 *  - weekly   : 📊 တပတ်စာ
 *  - ledger2d : 📊 2D လည်ဂျာ — HIDDEN until the permanent secret-code unlock;
 *               Master-style big ledger: 10×10 grid, vertically scrollable,
 *               Limite shown (Pho Dec 8 10:03)
 *
 * Each ထည့်မည် press creates a new batch (No1, No2…) per player per session.
 * Batches keep entry order — never re-sorted — so they match what was sent.
 */

import * as db from './lib/db.js?v=23';
import { parseBoard, parseBoardReport, parseLine, boardLineGroups } from './lib/parser.js?v=65';
import { uid, formatMoney, formatDateStr, getWeekMonday, showToast, escHtml, debounce } from './lib/utils.js?v=23';

// Global safety net: log unhandled promise rejections instead of failing silently.
if (typeof window !== 'undefined') {
    window.addEventListener('unhandledrejection', (e) => {
        console.error('[agent-offline] Unhandled rejection:', e.reason);
    });
}

/* Null-safe listener (version-skew guard): stale cached HTML may lack a newer element. */
function on(id, ev, fn) { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); }

const APP_VERSION = '1.0.68';
const LS_AGENT_NAME = 'a2d_agent_name';
const LS_SESSION = 'a2d_session';

let agentName = null;
let currentSessionId = null;
const _agentRemind = { warned: {}, knownWins: {} };
let saveInFlight = false; // double-tap guard
let boardSaveInFlight = false; // Digital Board direct-save guard
let pendingEntries = []; // typed but NOT yet saved: [{player_name, number, amount, record_type}]

/** Add to pending, skipping exact duplicates (prevents double-add glitches).
 *  recordType is 'akan' when the picked person is a hedge bookie (Master:
 *  an akan person stages OUTGOING rows); 'pos' otherwise. */
function addPendingUnique(playerName, number, amount, fromFormula, formulaText, lineIdx, recordType) {
    const num = String(number).padStart(2, '0');
    const amt = Number(amount) || 0;
    // Pho: duplicates allowed (e.g. 55x500 then 55x2500) — user deletes mistakes manually
    // v1.0.9: stamp the session the entry was staged in — savePendingBatch
    // saves each entry into ITS OWN session (Pho Dec 8 14:40 — hedge
    // records landed where Pho couldn't find them when the picker moved).
    pendingEntries.push({ player_name: playerName, number: num, amount: amt, fromFormula: !!fromFormula, formula_text: formulaText || '', line_idx: lineIdx ?? -1, record_type: recordType === 'akan' ? 'akan' : 'pos', session: currentSessionId });
    return true;
}

/** Formula keywords: board lines containing these expand via formula
 *  — formula-derived numbers are EXCLUDED from hot-number limits.
 *  Exempt (Pho): ပါ/အပါ, ပူး/အပူး, ခွေ/အခွေ, ပတ်/အပတ်, နက္ခတ်/ထိုင်းနက္ခတ်,
 *  ပါဝါ/ထိုင်းပါဝါ, ဘရိတ်/ပွင့်, ညီအစ်ကို, စုံစုံ, မမ, စုံမ, မစုံ,
 *  ထိပ်, နောက်. Only pure direct numbers are capped. အာ is NOT exempt
 *  (explicit-list reverse counts as direct, Pho Oct 29 15:06). */
const FORMULA_KEYWORDS = ['ပါ', 'ပူး', 'ခွေ', 'ပတ်', 'နက္ခတ်', 'နတ်ခတ်', 'နက်ခတ်', 'နတ်ခက်', 'နက်ခ', 'ထိုင်းနက္ခတ်', 'ထိုင်းနတ်ခတ်', 'ညီအစ်ကို', 'စုံမ', 'မစုံ', 'ထိပ်', 'နောက်', 'ဘရိတ်', 'ပွင့်', 'ပါဝါ', 'စုံစုံ', 'မမ'];
function lineHasFormula(line) {
    const str = String(line || '');
    if (FORMULA_KEYWORDS.some((kw) => str.includes(kw))) return true;
    // Pho Dec 15 (v34): separator-free 3+ digit run + r/@/အာ = ခွေ shorthand
    // (427053r3000 = 30 perms), formula-exempt like explicit ခွေ. Separated
    // pairs (42.70.53r3000) and straight+reverse amounts
    // (427053=3000r1000 / 427053 3000r1000) stay direct, not exempt.
    const s = str.replace(/[၀-၉]/g, (d) => '0123456789'['၀၁၂၃၄၅၆၇၈၉'.indexOf(d)])
        .replace(/အာ|®|@/g, 'r');
    const re = /(^|[\s/*=,.\-_])(\d{3,})(?:[\s.]*[-.,*_][\s.]*|\s*)(?:r|ရ)\s*\d/gi;
    let m;
    while ((m = re.exec(s))) {
        const boundary = m[1];
        const before = s.slice(0, m.index).trimEnd();
        if (!boundary || boundary === '/' || boundary === '*') return true;
        if (/[.,\-_]$/.test(boundary)) {
            if (!/\d$/.test(before)) return true;
            continue;
        }
        // Space / '=' boundary: only a following complete bet is a new khwe
        // segment; otherwise the run is the straight amount before r.
        if (!before || /(?:r\s*\d+|=\s*\d+|\d+\s+\d+)$/i.test(before)) return true;
    }
    return false;
}

/* ================= OFFLINE AUTH (device license + PIN) ================= */
// License scheme (Pho Nov 3, same as 2D Master Offline v24): key =
// "deviceId|app|expiry.sig", ECDSA P-256 over the UTF-8 payload. Trial
// expiry is YYYYMMDD fixed from issue date; paid is NEVER. App marker
// '2DA' — a 2D Master key (marker '2D') cannot open this app.
// Binding is ANDROID_ID via the Java bridge (install-ID fallback only
// when the bridge is absent).
// ECDSA P-256 public key (SPKI DER, base64). The private key stays ONLY with Pho.
// Anyone reading this file cannot forge license keys.
// localStorage keys are 'a2d_*' (NOT 'off_*'): on the web this app shares
// an origin with 2D Master Offline, so the keys must not collide.
const OFF_PUBKEY_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAECmHe8rKGM3xv4VCKtrg1CyNkeCl0rZfWSbZDX9R1LgslGQqbWxEq10N8UaZI6meL3CXqrq78dgXN4+vqMZux6w==';
const OFF_LS = { installId: 'a2d_install_id', activated: 'a2d_activated', pinHash: 'a2d_pin_hash', license: 'a2d_license' };
const OFF_APP_MARKER = '2DA';

function offInstallId() {
    let id = null;
    try { id = localStorage.getItem(OFF_LS.installId); } catch (e) {}
    if (!id) {
        id = 'offa2d-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        try { localStorage.setItem(OFF_LS.installId, id); } catch (e) {}
    }
    return id;
}
/* Stable device ID: ANDROID_ID from the Java bridge survives app delete +
   reinstall on the same phone. Falls back to the persisted install ID when
   the bridge is absent (browser test). */
function offDeviceId() {
    try {
        if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.getDeviceId === 'function') {
            const d = window.DeviceBridge.getDeviceId();
            if (d) return String(d);
        }
    } catch (e) {}
    return offInstallId();
}
function offIsActivated() { try { return localStorage.getItem(OFF_LS.activated) === '1'; } catch (e) { return false; } }
function offHasPin() { try { return !!localStorage.getItem(OFF_LS.pinHash); } catch (e) { return false; } }
async function offSha256Hex(s) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
/* Padding-tolerant base64/base64url decoder (keygen may emit unpadded). */
function _b64ToBytes(b64) {
    let s = b64.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}
async function offVerifySig(payload, sigB64) {
    try {
        const pubKey = await crypto.subtle.importKey('spki', _b64ToBytes(OFF_PUBKEY_B64),
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        const sig = _b64ToBytes(sigB64);
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' },
            pubKey, sig, new TextEncoder().encode(payload));
    } catch (e) { return false; }
}
function offTodayYMD() {
    const n = new Date();
    return n.getFullYear() + String(n.getMonth() + 1).padStart(2, '0') + String(n.getDate()).padStart(2, '0');
}
/** Check a license string "payload.sig" — payload is "deviceId|app|expiry".
    expiry is YYYYMMDD (trial, fixed from issue date) or NEVER (paid).
    Returns { ok:true } or { ok:false, reason:'expired'|'mismatch'|'bad'|'none' }. */
async function offCheckLicense(stored) {
    if (!stored) return { ok: false, reason: 'none' };
    const dot = stored.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'bad' };
    const payload = stored.slice(0, dot);
    const sig = stored.slice(dot + 1);
    const parts = payload.split('|');
    if (parts.length !== 3) return { ok: false, reason: 'bad' };
    if (parts[1] !== OFF_APP_MARKER) return { ok: false, reason: 'mismatch' };
    if (parts[0] !== offDeviceId()) return { ok: false, reason: 'mismatch' };
    if (parts[2] !== 'NEVER') {
        if (!/^\d{8}$/.test(parts[2])) return { ok: false, reason: 'bad' };
        if (parts[2] < offTodayYMD()) return { ok: false, reason: 'expired' };
    }
    return (await offVerifySig(payload, sig)) ? { ok: true } : { ok: false, reason: 'bad' };
}
/* Gate screens (the card's innerHTML is swapped per step). */
function offRenderActivation(expired) {
    const id = offDeviceId();
    document.querySelector('.link-card').innerHTML =
        '<div class="app-logo">🎯</div>' +
        '<h1 class="app-title">2D Agent Offline</h1>' +
        '<p class="app-subtitle">v' + APP_VERSION + ' • 📴 Offline</p>' +
        '<p class="link-desc">' + (expired ? 'Key သက်တမ်းကုန်ပြီ — Key အသစ် ထည့်ပါ' : 'License Key နဲ့ activate လုပ်ပါ') + '</p>' +
        '<div class="small muted">Device ID (ဒါကို ရောင်းသူ့ဆီပို့ပါ)</div>' +
        '<div class="act-id" id="offActId">' + escHtml(id) + '</div>' +
        '<button class="btn small gray block" onclick="navigator.clipboard && navigator.clipboard.writeText(document.getElementById(\'offActId\').textContent).then(()=>showToast(\'ကူးပြီးပြီ\'))">📋 ID ကူးမယ်</button>' +
        '<input id="offKey" type="text" placeholder="License Key ထည့်ပါ" autocomplete="off" style="margin-top:10px">' +
        '<button class="btn-primary" onclick="window.offActivate()">Activate လုပ်မယ်</button>' +
        '<p id="linkError" class="error-msg" hidden></p>';
}
function offRenderSetPin() { offEnterAppLocal(); }
function offRenderPinEntry() { offEnterAppLocal(); }
function offRenderNameSetup() {
    document.querySelector('.link-card').innerHTML =
        '<div class="app-logo">🎯</div>' +
        '<h1 class="app-title">2D Agent Offline</h1>' +
        '<p class="app-subtitle">ကိုယ့်နာမည် ထည့်ပါ</p>' +
        '<p class="link-desc">ဘောက်ချာမှာ ပေါ်မယ့် Agent နာမည်</p>' +
        '<input id="offAgentName" type="text" placeholder="ကိုယ့်နာမည်" autocomplete="off">' +
        '<button class="btn-primary" onclick="window.offSaveName()">စတင်မည်</button>' +
        '<p id="linkError" class="error-msg" hidden></p>';
    const el = document.getElementById('offAgentName');
    if (el) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') window.offSaveName(); });
}
function offGateError(msg) {
    const err = document.getElementById('linkError');
    if (err) { err.textContent = msg; err.hidden = false; }
}
window.offActivate = async function () {
    const key = (document.getElementById('offKey') || {}).value || '';
    if (!key.trim()) { offGateError('License Key ထည့်ပါ'); return; }
    offGateError(''); document.getElementById('linkError').hidden = true;
    const r = await offCheckLicense(key.trim());
    if (!r.ok) { offGateError(r.reason === 'expired' ? 'Key သက်တမ်းကုန်နေပြီ — အသစ် တောင်းပါ' : 'Key မှားနေတယ် — ရောင်းသူ့ကို ပြန်မေးပါ'); return; }
    try { localStorage.setItem(OFF_LS.license, key.trim()); } catch (e) {}
    await offEnterAppLocal(); // v76/v1.0.43 (Pho Dec 15): no PIN lock
};
window.offSetPin = async function () { await offEnterAppLocal(); };
window.offUnlock = async function () { await offEnterAppLocal(); };
window.offSaveName = async function () {
    const name = (document.getElementById('offAgentName') || {}).value || '';
    if (!name.trim()) { offGateError('နာမည် ထည့်ပါ'); return; }
    agentName = name.trim();
    try { localStorage.setItem(LS_AGENT_NAME, agentName); } catch (e) {}
    await enterApp();
};
window.offChangePin = async function () { showToast('PIN လော့ခ် မရှိတော့ပါ'); };
async function offEnterAppLocal() {
    agentName = null;
    try { agentName = localStorage.getItem(LS_AGENT_NAME) || ''; } catch (e) {}
    if (!agentName) { showGateScreen(); offRenderNameSetup(); return; }
    await enterApp();
}
/* Device-license boot decision (Pho Nov 3, same as 2D Master Offline v24).
   A stored new license governs over the legacy flag, so an expired trial
   can never fall back to permanent access. Legacy installs without a
   stored license are grandfathered. Expiry never wipes data or PIN. */
async function offGateBoot() {
    let lic = null;
    try { lic = localStorage.getItem(OFF_LS.license); } catch (e) {}
    if (lic) {
        const r = await offCheckLicense(lic);
        if (r.ok) { await offEnterAppLocal(); return; }
        if (r.reason === 'expired') { offRenderActivation(true); return; }
        offRenderActivation(false); return;
    }
    if (offIsActivated()) { await offEnterAppLocal(); return; }
    offRenderActivation(false);
}

function showGateScreen() {
    const g = document.getElementById('gateScreen');
    const a = document.getElementById('appScreen');
    if (g) g.hidden = false;
    if (a) a.hidden = true;
}
function showApp() {
    const g = document.getElementById('gateScreen');
    const a = document.getElementById('appScreen');
    if (g) g.hidden = true;
    if (a) a.hidden = false;
    const hn = document.getElementById('headerAgentName');
    if (hn) hn.textContent = agentName || '—';
    const tn = document.getElementById('headerTenantName');
    if (tn) tn.textContent = '📴 Offline';
    const sc = document.getElementById('settingsAgentName');
    if (sc) sc.textContent = agentName || '—';
    const sv = document.getElementById('settingsAppVersion');
    if (sv) sv.textContent = 'v' + APP_VERSION;
}

/* ================= Boot ================= */

if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', init);
}

async function init() {
    if (typeof window !== 'undefined') window.appReady = true;
    // Service worker: cache the app shell on the web so repeat opens are
    // instant even on a slow link (first load still downloads once).
    // No-op in the APK WebView (file:// has no serviceWorker) and in jsdom.
    try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
            navigator.serviceWorker.register('./sw.js').catch(() => {});
        }
    } catch (e) {}
    bindUI();
    try { await db.openDB(); } catch (e) { console.error('IDB open failed', e); }
    // Offline gate: device-bound license -> agent name. No PIN (Pho Dec 15).
    showGateScreen();
    await offGateBoot();
    // The splash covered the screen until now — hide it on every boot path
    // (v1.0.0 never called hideSplash, so web + APK both sat on the splash forever).
    hideSplash();
}

async function enterApp() {
    showApp();
    currentSessionId = null;
    try { currentSessionId = localStorage.getItem(LS_SESSION) || ''; } catch (e) {}
    await ensureTodaySessions();
    await ensurePersonCodes();
    await restoreLedgerUnlock();
    await refreshSession();
    updateAgentReminders().catch(() => {});
    setInterval(() => { updateAgentReminders().catch(() => {}); }, 30000);
    refreshActiveScreen();
    if (window.__boardRestoreTry) window.__boardRestoreTry();
}

/* ================= Sessions (local) ================= */

function sessionLabel(s) {
    return (s.date || '') + ' ' + (s.timeType || '');
}
/** Session Limite (Pho Dec 8 10:03: the 2D ledger shows Limite like the
 *  Master ledger). v1.0.7 (Pho Dec 8 13:36): default 0 = NO limit
 *  (unlimited — the seller keeps all bets, no hedge needed), DELIBERATELY
 *  unlike Master (50000): the auto-50000 is removed; a Limite is entered
 *  only when needed, per session/day. Legacy sessions without a limit
 *  field read 0. Stored values (entered earlier) are kept as-is. */
function sessionLimit(s) {
    return Number(s && s.limit) || 0;
}
/* Today's AM + PM sessions, created locally if missing. Never duplicated:
   one session per (date, timeType). */
async function ensureTodaySessions() {
    const now = new Date();
    const dateStr = formatDateStr(now);
    const all = await db.getAll('sessions').catch(() => []);
    const have = new Set(all.map((s) => (s.date || '') + '|' + (s.timeType || '')));
    const mk = (timeType) => ({
        id: uid(), name: dateStr + ' ' + timeType, date: dateStr, timeType,
        is_open: true, closed: false, blocked_numbers: '[]', hot_open: true, blocked_limit: 0,
        limit: 0, created: Date.now()
    });
    for (const tt of ['မနက်ပိုင်း', 'ညနေပိုင်း']) {
        if (!have.has(dateStr + '|' + tt)) {
            try { await db.put('sessions', mk(tt)); } catch (e) { console.error('ensure session failed', e); }
        }
    }
}
/** All local sessions, newest first. Never two sessions for the same day-part. */
async function getAgentSessions() {
    const all = await db.getAll('sessions').catch(() => []);
    const groups = new Map();
    for (const s of all) {
        const key = (s.date || '') + '|' + (s.timeType || '');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(s);
    }
    const out = [];
    for (const grp of groups.values()) {
        if (grp.length === 1) { out.push(grp[0]); continue; }
        // Duplicate slipped in: keep the one holding this agent's records (tie: earliest created).
        let best = grp[0], bestCount = -1;
        for (const s of grp) {
            let cnt = 0;
            try { cnt = (await db.query('lottery_records', 'by_session', s.id)).length; } catch (e) {}
            if (cnt > bestCount || (cnt === bestCount && (s.created || 0) < (best.created || 0))) { best = s; bestCount = cnt; }
        }
        out.push(best);
    }
    return out.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
}

/** Pick the current session — NO automatic switching (Pho Dec 8 13:24:
 *  "အော်တိုဖြုတ်"). The old rule (before 12:00 → မနက်ပိုင်း, from 12:00 →
 *  ညနေပိုင်း) is DELETED: at noon it force-switched to PM before the AM
 *  winning number (အပေါက်) was entered, and everything went wrong.
 *  New rule:
 *    • The session stays exactly where it is until the USER changes it
 *      manually via the session picker (Date / entry session select).
 *    • On a new day the app opens today's AM session by default (the day
 *      starts with AM): if the stored session is not from today, pick
 *      today's မနက်ပိုင်း. Within the same day, reopening keeps the
 *      manually-selected session (even PM before noon, even AM after noon).
 *    • After that, no automatic switching ever, at any hour.
 *  The winning number (ပေါက်သီး) is recorded against the currently-
 *  selected session (saveWinningNumber), never a time-derived one.
 *  `now` is injectable for tests; callers pass nothing. */
async function refreshSession(now) {
    now = now || new Date();
    try {
        const sessions = await getAgentSessions();
        const todayStr = formatDateStr(now);
        const todaysAM = sessions.find((s) => (s.date || '') === todayStr && (s.timeType || '') === 'မနက်ပိုင်း') || null;
        const stored = currentSessionId ? sessions.find((s) => s.id === currentSessionId) : null;
        let pick = null;
        if (stored && (stored.date || '') === todayStr) {
            // Today's session — keep it exactly, whatever the hour.
            pick = stored;
        } else {
            // New day (or no stored session): the day starts with AM.
            pick = todaysAM || sessions[0] || null;
        }
        if (pick && pick.id !== currentSessionId) {
            currentSessionId = pick.id;
            try { localStorage.setItem(LS_SESSION, pick.id); } catch (e) {}
        }
        const banner = document.getElementById('sessionBannerText');
        if (pick) {
            let winHtml = '';
            try {
                const wins = await _getWins(pick.id);
                const _nw = newestWinNum(wins);
                if (_nw) {
                    winHtml = ' &nbsp;🏆 <b>' + escHtml(_nw) + '</b>';
                    if (!_agentRemind.knownWins[pick.id]) {
                        _agentRemind.knownWins[pick.id] = true;
                        showToast('🏆 ပေါက်သီး ထွက်ပြီ: ' + _nw);
                        try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch (e) {}
                    }
                }
            } catch (e) { /* ignore */ }
            if (banner) banner.innerHTML = '📌 <b>' + escHtml(pick.name || 'Session') + '</b>' + winHtml;
        } else {
            currentSessionId = null;
            try { localStorage.removeItem(LS_SESSION); } catch (e) {}
            if (banner) banner.textContent = 'Session မရှိသေးပါ';
        }
    } catch (e) {
        console.warn('[agent-offline] refreshSession failed', e);
    }
}
window.refreshSession = refreshSession; // harness + console can drive the pick with a fixed Date

/** ⏰ Session-close countdown banner — REMOVED v1.0.11 (Pho Dec 8 16:01:
 *  "၁၁:၅၅ / 3:55 ကြိုပိတ်ဖြုတ်မယ်"). The 11:55 / 15:55 clock cutoff is
 *  gone, so there is nothing to count down to. Kept as a hide-only no-op
 *  so the init + 30s-interval callers keep working; the bar never shows. */
async function updateAgentReminders() {
    const bar = document.getElementById('reminderBar');
    if (bar) bar.style.display = 'none';
}

/** Session lock (same rules as online Agent): manually closed → locked;
 *  winning number entered → locked. v1.0.11 (Pho Dec 8 16:01 — "၁၁:၅၅ /
 *  3:55 ကြိုပိတ်ဖြုတ်မယ်"): NO clock cutoff anymore — a session never
 *  locks just because the time passed 11:55 / 15:55. */
async function isAgentSessionLocked(sessionId) {
    if (!sessionId) return { locked: false };
    const [s, wins] = await Promise.all([
        db.get('sessions', sessionId).catch(() => null),
        _getWins(sessionId),
    ]);
    if (!s) return { locked: false };
    if (s.closed) return { locked: true, reason: 'အချိန်ပြည့်လို့ပိတ်သွားပါပြီ' };
    if (wins && wins.length) return { locked: true, reason: 'ပေါက်ဂဏန်း ထည့်ပြီးပြီ' };
    return { locked: false };
}

// Pho Nov 23 rule: winning number = NEWEST only, per session.
// _getWins returns all rows for the session; pick the row with the
// greatest `updated` (last write wins). `created` is the fallback.
// Returns the 2-digit number string, or null.
function newestWinNum(winList) {
    let best = null, bestKey = '';
    for (const w of winList || []) {
        const k = String(w.updated || w.created || '');
        if (!best || k >= bestKey) { best = w; bestKey = k; }
    }
    return best ? String(best.number).padStart(2, '0') : null;
}

async function _getWins(sessionId) {
    try {
        return await db.query('winning_numbers', 'by_session', sessionId);
    } catch (e) { return []; }
}

/** This agent's records in a session, entry order (oldest first). */
async function getSessionRecords(sessId) {
    try {
        const recs = await db.query('lottery_records', 'by_session', sessId);
        return recs.sort((a, b) => (a.created || 0) - (b.created || 0));
    } catch (e) {
        return [];
    }
}

async function getAgentRecords() {
    try {
        const all = await db.getAll('lottery_records');
        return all.sort((a, b) => (a.created || 0) - (b.created || 0));
    } catch (e) {
        return [];
    }
}

/* ================= Hot numbers (local, per session) ================= */
// Pho Oct 29 hot toggle: MY hot rule — open flag + single per-line cap.
// ပိတ် (open false/unset) = fully blocked; ဖွင့် + cap = per-line cap;
// ဖွင့် + no cap = unlimited. Fail-closed on read failure (blocked).
// Non-hot numbers are unlimited. Stored on the session row itself
// (no Master to fetch from): hot_open, blocked_limit, blocked_numbers.
async function getMyHotRule() {
    try {
        const s = currentSessionId ? await db.get('sessions', currentSessionId) : null;
        if (!s) return { open: false, cap: 0 };
        return { open: s.hot_open !== false, cap: Number(s.blocked_limit) || 0 };
    } catch (e) { return { open: false, cap: 0 }; }
}

/** Blocked numbers for a session (stored on the session row). */
async function getAgentBlocked(sessionId) {
    try {
        const s = sessionId ? await db.get('sessions', sessionId) : null;
        if (s && s.blocked_numbers) {
            const arr = JSON.parse(s.blocked_numbers);
            if (Array.isArray(arr)) return arr.filter((n) => /^\d{2}$/.test(n));
        }
    } catch (e) {}
    return [];
}

/* Blocked-numbers editor (entry screen 🚫 button): blocked list + cap +
   open/closed toggle for the current session. Saved on the session row. */
window.openBlockedEditor = async function openBlockedEditor() {
    if (!currentSessionId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    const s = await db.get('sessions', currentSessionId).catch(() => null);
    if (!s) { showToast('⚠️ Session မတွေ့ပါ'); return; }
    const blocked = await getAgentBlocked(currentSessionId);
    const m = document.getElementById('blockedModal');
    if (!m) return;
    document.getElementById('blockedListInput').value = blocked.join(', ');
    document.getElementById('blockedCapInput').value = Number(s.blocked_limit) || '';
    document.getElementById('blockedOpenInput').checked = s.hot_open !== false;
    m.hidden = false;
};
window.closeBlockedEditor = function closeBlockedEditor() {
    const m = document.getElementById('blockedModal');
    if (m) m.hidden = true;
};
window.saveBlockedEditor = async function saveBlockedEditor() {
    if (!currentSessionId) return;
    const raw = (document.getElementById('blockedListInput').value || '');
    const nums = [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter((x) => /^\d{2}$/.test(x)))];
    const capRaw = (document.getElementById('blockedCapInput').value || '').trim();
    const cap = capRaw === '' ? 0 : Math.max(0, parseInt(capRaw, 10) || 0);
    const open = !!document.getElementById('blockedOpenInput').checked;
    const s = await db.get('sessions', currentSessionId).catch(() => null);
    if (!s) return;
    s.blocked_numbers = JSON.stringify(nums);
    s.blocked_limit = cap;
    s.hot_open = open;
    await db.put('sessions', s);
    closeBlockedEditor();
    showToast('✅ ပိတ်ဂဏန်း သိမ်းပြီးပြီ');
};

/* ================= Screens (home menu navigation) ================= */

let activeScreen = 'home';

/** Open a feature screen. v1.0.5 (Pho Dec 8 12:23 split): ONLY the 2D
 *  ledger has no entry point while locked ("ကြီးငယ် ပေါ်နေမယ်, 2D ပဲ
 *  ဖျောက်မယ်" — big-small is ALWAYS visible and opens any time). The
 *  2D ledger stays hidden completely — no tab, no icon, no gesture,
 *  nothing naming it. Locked access is refused silently (no modal,
 *  no hint it exists). */
window.openScreen = function openScreen(name) {
    if (name === 'ledger2d' && !ledgerUnlocked) { return; }
    activeScreen = name;
    document.querySelectorAll('.screenpane').forEach((p) => { p.hidden = true; });
    const pane = document.getElementById('screen-' + name);
    if (pane) pane.hidden = false;
    window.scrollTo(0, 0);
    if (name === 'entry') hideEntryKeyboard(); // keypad hidden by default
    refreshActiveScreen();
};

/** Back to the home menu screen. The ledger never re-locks (Pho Dec 8
 *  10:02: the Admin-PIN unlock is PERMANENT — once opened it stays open
 *  across leave/restart; the old per-session re-hide is removed). */
window.goHome = function goHome() {
    hideEntryKeyboard();
    activeScreen = 'home';
    document.querySelectorAll('.screenpane').forEach((p) => { p.hidden = true; });
    document.getElementById('screen-home').hidden = false;
    window.scrollTo(0, 0);
    refreshActiveScreen();
};

/** Entry-screen keypad: hidden by default. It is a pure overlay layer —
 *  fixed to the phone bottom, never moves, never pushes content.
 *  Close it to scroll the records sheet underneath. */
function hideEntryKeyboard() {
    const kp = document.getElementById('entryKeypad');
    if (kp) kp.hidden = true;
    const btn = document.getElementById('entryKbToggle');
    if (btn) btn.classList.remove('active');
}

/** Toggle the entry-screen keypad (⌨️ button next to the player select). */
window.toggleEntryKeyboard = function toggleEntryKeyboard() {
    const kp = document.getElementById('entryKeypad');
    if (!kp) return;
    kp.hidden = !kp.hidden;
    const btn = document.getElementById('entryKbToggle');
    if (btn) btn.classList.toggle('active', !kp.hidden);
};

/** Floating scroll-to-top button. */
window.scrollToTop = function scrollToTop() {
    window.scrollTo({ top: 0, behavior: 'smooth' });
};

/** Re-render whichever screen is currently visible. */
async function refreshActiveScreen() {
    if (activeScreen === 'home') { updateMenuSubs(); }
    else if (activeScreen === 'entry') refreshEntryScreen();
    else if (activeScreen === 'records') renderRecordsView();
    else if (activeScreen === 'players') renderPlayers();
    else if (activeScreen === 'bigsmall') renderBigSmall();
    else if (activeScreen === 'daily') renderDaily();
    else if (activeScreen === 'weekly') renderWeekly();
    else if (activeScreen === 'ledger2d') renderLedger2d();
}

async function updateMenuSubs() {
    updateLedgerCard();
    try {
        const players = await getPlayers();
        const el = document.getElementById('menuPlayersSub');
        if (el) el.textContent = players.length ? players.length + ' ယောက်' : 'လူ ထည့်ရန်';
    } catch (e) { /* ignore */ }
}

/* ================= Players (လူစာရင်း) ================= */

let editingPlayerId = null;

async function getPlayers() {
    try {
        const all = await db.getAll('players');
        // v1.0.7 (Pho Dec 8 13:17): hedge bookies (အကန်) ALWAYS at the
        // bottom of EVERY people list — bettors first (name order), akan
        // last (their relative order kept). Same rule as the Football
        // Ledger people list. Every listing flows through here.
        return all.sort((a, b) => {
            const ak = (isAkanPerson(a) ? 1 : 0) - (isAkanPerson(b) ? 1 : 0);
            return ak || String(a.name || '').localeCompare(String(b.name || ''));
        });
    } catch (e) {
        console.warn('[agent-offline] getPlayers failed', e);
        return [];
    }
}

/* ================= အကန် (hedge bookie) — Pho Dec 8 10:08, Master mirror =====
 *  People carry person_type: 'player' (ထိုးသား, default) or 'akan'
 *  (အကန်ဒိုင် — hedge bookie), exactly like the Master (person_type
 *  agent/player/akan). An akan person stages OUTGOING rows: entries under
 *  them save with record_type 'akan', the ledger nets them out (pos − akan),
 *  and vouchers exclude them (a hedge is money sent OUT, not a sale).
 *  Akan names show ORANGE (v1.0.7 purple, Pho Dec 8 13:46; v1.0.12,
 *  Pho Dec 8 19:15 — purple became orange #fb923c, still
 *  distinct from gold / red / green / blue) with an (အကန်) suffix in
 *  lists; summaries show the name ONLY (no suffix) — the color
 *  already distinguishes them. */
function isAkanPerson(p) {
    return !!p && (p.person_type || 'player') === 'akan';
}
/** Record direction for a person name (records link by name, like players).
 *  Returns 'akan' for a hedge bookie, 'pos' for everyone else. */
async function personRecordType(name) {
    try {
        const players = await getPlayers();
        const p = players.find((x) => (x.name || '') === (name || ''));
        return isAkanPerson(p) ? 'akan' : 'pos';
    } catch (e) { return 'pos'; }
}
/** Option label for a person (Master style): akan names carry the suffix. */
function personOptionLabel(p) {
    return (p.name || '') + (isAkanPerson(p) ? ' (အကန်)' : '');
}

/** Paint a person <select> purple when an akan (hedge) person is selected
 *  (v1.0.7, Pho Dec 8 13:46). Native mobile pickers ignore <option>
 *  colors, so the select element itself carries the color — the closed
 *  select shows the picked name in purple on the phone. */
function paintPersonSelect(sel) {
    if (!sel) return;
    const opt = sel.options ? sel.options[sel.selectedIndex] : null;
    sel.style.color = (opt && opt.dataset && opt.dataset.akan === '1') ? '#fb923c' : '';
}

/* ================= Person 4-digit codes (Pho Dec 8 09:18/09:22) ============
   The app AUTO-assigns a unique 4-digit code (ကုတ်) to each person when the
   person is added — "App က သူ့အလိုလို ပေးမယ်". Same name → different code.
   The code has NOTHING to do with the voucher number (NO). Zero-padded
   (e.g. 0042). Stable once assigned; never changes; no editing UI. */
function _pickFreeCode(used) {
    for (let i = 0; i < 200; i++) {
        const c = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
        if (!used.has(c)) return c;
    }
    for (let n = 0; n < 10000; n++) {
        const c = String(n).padStart(4, '0');
        if (!used.has(c)) return c;
    }
    return null; // all 10,000 codes taken — practically unreachable
}
async function nextPersonCode() {
    const players = await db.getAll('players').catch(() => []);
    return _pickFreeCode(new Set(players.map((p) => p.code).filter(Boolean)));
}
/** Backfill: persons added before codes existed (e.g. Zz on Pho's phone)
 *  get one assigned on load, persisted. Never touches existing codes. */
async function ensurePersonCodes() {
    const players = await db.getAll('players').catch(() => []);
    const missing = players.filter((p) => !p.code);
    if (!missing.length) return;
    const used = new Set(players.map((p) => p.code).filter(Boolean));
    for (const p of missing) {
        const c = _pickFreeCode(used);
        if (!c) continue;
        used.add(c);
        try { await db.put('players', Object.assign({}, p, { code: c })); } catch (e) {}
    }
}
window.ensurePersonCodes = ensurePersonCodes;

window.openPlayerModal = function openPlayerModal(editId) {
    editingPlayerId = editId || null;
    document.getElementById('playerModalTitle').textContent = editId ? '✏️ လူ ပြင်မည်' : '👥 လူအသစ်';
    document.getElementById('playerNameInput').value = '';
    document.getElementById('playerPhoneInput').value = '';
    document.getElementById('playerCommInput').value = '';
    document.getElementById('playerMultInput').value = '';
    document.getElementById('playerTypeInput').value = 'player';
    if (editId) {
        db.get('players', editId).then((p) => {
            if (p) {
                document.getElementById('playerNameInput').value = p.name || '';
                document.getElementById('playerPhoneInput').value = p.phone || '';
                document.getElementById('playerCommInput').value = p.commission != null ? p.commission : '';
                document.getElementById('playerMultInput').value = p.multiplier != null ? p.multiplier : '';
                document.getElementById('playerTypeInput').value = (p.person_type || 'player');
            }
        }).catch(() => { /* deleted elsewhere: modal stays blank, save recreates */ });
    }
    document.getElementById('playerModal').hidden = false;
    setTimeout(() => document.getElementById('playerNameInput').focus(), 100);
};

window.closePlayerModal = function closePlayerModal() {
    document.getElementById('playerModal').hidden = true;
    editingPlayerId = null;
};

window.savePlayer = async function savePlayer() {
    const name = document.getElementById('playerNameInput').value.trim();
    const phone = document.getElementById('playerPhoneInput').value.trim();
    const commRaw = document.getElementById('playerCommInput').value.trim();
    const multRaw = document.getElementById('playerMultInput').value.trim();
    const commission = commRaw === '' ? 0 : parseFloat(commRaw) || 0;
    const multiplier = multRaw === '' ? 80 : parseFloat(multRaw) || 80;
    const personType = document.getElementById('playerTypeInput').value === 'akan' ? 'akan' : 'player';
    if (!name) { showToast('နာမည် ထည့်ပါ'); return; }
    try {
        if (editingPlayerId) {
            const existing = await db.get('players', editingPlayerId).catch(() => ({})) || {};
            await db.put('players', Object.assign({}, existing, {
                id: editingPlayerId, name, phone, commission, multiplier, person_type: personType
            }));
            showToast('✅ ပြင်ပြီးပြီ');
        } else {
            await db.put('players', {
                id: uid(), name, phone, commission, multiplier, person_type: personType,
                code: (await nextPersonCode()) || '', created: Date.now()
            });
            showToast('✅ လူ ထည့်ပြီးပြီ');
        }
        closePlayerModal();
        await renderPlayers();
    } catch (e) {
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    }
};

window.deletePlayer = async function deletePlayer(id) {
    const p = await db.get('players', id).catch(() => null);
    if (!p) return;
    // Pho Oct 26: refuse when the player still has records.
    // Records link players by player_name (text), not by id.
    try {
        const recs = await db.getAll('lottery_records').catch(() => []);
        const mine = recs.filter((r) => r && r.player_name === p.name);
        if (mine.length) { showToast('❌ စာရင်း ရှိသေးလို့ ဖျက်မရဘူး (' + mine.length + ' ကွက်) — စာရင်းတွေ အရင် ဖျက်ပါ'); return; }
    } catch (e) { /* check failed: fall through */ }
    if (!confirm('"' + p.name + '" ကို ဖျက်မှာလား?')) return;
    try {
        await db.del('players', id);
    } catch (e) {
        showToast('❌ ဖျက်မရပါ: ' + e.message);
        return;
    }
    await renderPlayers();
    showToast('✅ ဖျက်ပြီးပြီ');
};

async function renderPlayers() {
    const listEl = document.getElementById('playersList');
    const emptyEl = document.getElementById('playersEmpty');
    const [players, sessRecs, sessions] = await Promise.all([
        getPlayers(),
        currentSessionId ? getSessionRecords(currentSessionId) : Promise.resolve([]),
        getAgentSessions().catch(() => []),
    ]);
    // v1.0.10 (Pho Dec 8 16:00): the session is EXPLICIT — the totals
    // below are for THIS session (the working session, same as entry /
    // ledger / big-small). Before, the list showed e.g. 20,500 while the
    // PM voucher showed 251,000, with nothing saying which session.
    const totals = {};
    sessRecs.forEach((r) => {
        const k = r.player_name || '';
        totals[k] = totals[k] || { amount: 0, count: 0 };
        // Hedge (akan) records are money OUT — they subtract from the total.
        totals[k].amount += (Number(r.amount) || 0) * ((r.record_type || 'pos') === 'akan' ? -1 : 1);
        totals[k].count += 1;
    });

    if (!players.length) {
        listEl.innerHTML = '';
        emptyEl.hidden = false;
        return;
    }
    emptyEl.hidden = true;
    // v1.0.4 (Pho Dec 8 11:27): ONE person = ONE line — name + code +
    // session total + delete, all on the same row. 30+ people must be
    // scannable without scrolling through big cards. Phone is NOT shown
    // here (still editable in the person modal).
    listEl.innerHTML = players.map((p) => {
        const t = totals[p.name] || { amount: 0, count: 0 };
        return '<div class="player-row' + (isAkanPerson(p) ? ' akan-row' : '') + '">' +
            '<div class="player-info" onclick="openPlayerModal(\'' + p.id + '\')">' +
                // v1.0.9 (Pho Dec 8 14:40 — "..." names): the အကန်ဒိုင် tag
                // lives OUTSIDE the ellipsis-clipped name span, so it
                // always renders; the name span has a min-width (CSS) so
                // a long "..."-prefixed name can't collapse to bare dots.
                '<span class="player-name">👤 ' + escHtml(p.name) + '</span>' + (isAkanPerson(p) ? '<span class="akan-tag">🔄 အကန်ဒိုင်</span>' : '') +
                (p.code ? '<span class="player-code">ကုတ်: ' + escHtml(p.code) + '</span>' : '') +
                // v1.0.10: the session name now sits in the header above the
                // list, so the row shows just the amount — and a hedge row
                // shows ⬆️ + the POSITIVE amount (voucher convention), so
                // the value is never clipped off the edge behind the badge.
                '<span class="player-sess">' + (isAkanPerson(p) && t.amount ? '⬆️ ' + formatMoney(Math.abs(t.amount)) : formatMoney(t.amount)) + '</span>' +
            '</div>' +
            '<button class="rec-del" onclick="deletePlayer(\'' + p.id + '\')" title="ဖျက်မည်">×</button>' +
        '</div>';
    }).join('');
}

/* ================= ENTRY SCREEN (စာရင်းသွင်းရန်) ================= */

let activeBox = 'no'; // 'no' | 'amt' | 'rev'

function $(id) { return document.getElementById(id); }
function boxNo() { return $('boxNo'); }
function boxAmt() { return $('boxAmt'); }
function boxRev() { return $('boxRev'); }

window.setFocusBox = function setFocusBox(boxName) {
    activeBox = boxName;
    boxNo().classList.remove('active-box');
    boxAmt().classList.remove('active-box');
    boxRev().classList.remove('active-box');
    if (boxName === 'no') boxNo().classList.add('active-box');
    else if (boxName === 'amt') boxAmt().classList.add('active-box');
    else if (boxName === 'rev') boxRev().classList.add('active-box');
};

window.appendNum = function appendNum(val) {
    if (activeBox === 'no') boxNo().value += val;
    else if (activeBox === 'amt') boxAmt().value += val;
    else if (activeBox === 'rev') boxRev().value += val;
};

window.backspaceNum = function backspaceNum() {
    if (activeBox === 'no') boxNo().value = boxNo().value.slice(0, -1);
    else if (activeBox === 'amt') boxAmt().value = boxAmt().value.slice(0, -1);
    else if (activeBox === 'rev') boxRev().value = boxRev().value.slice(0, -1);
};

window.clearInputs = function clearInputs() {
    boxNo().value = ''; boxAmt().value = ''; boxRev().value = '';
    setFocusBox('no');
};

/**
 * Keyboard formula buttons (screenshot layout).
 * Labels insert into the ဂဏန်း box exactly as shown; known formulas
 * map to their parser spelling. Then focus moves to the ဒဲ့ box.
 */
const FORMULA_INSERT = {
    'ထိပ်': 'ထိပ်',
    'နောက်': 'နောက်',
    'ပတ်': 'ပတ်',
    'ပူး': 'ပူး',
    'ပါဝါ': 'ပါဝါ',
    'နက္ခတ်': 'နက္ခတ်',
    'ဘရိတ်': 'ဘရိတ်',
    'ခွေ': 'ခွေ',
    'ခွေပူးပါ': 'ခွေပူးပါ',
    'ညီအစ်ကို': 'ညီအစ်ကို',
    'စုံစုံ': 'စုံစုံ',
    'မမ': 'မမ',
    'စုံမ': 'စုံမ',
    'မစုံ': 'မစုံ'
};

window.applyFormula = function applyFormula(fName) {
    const insert = FORMULA_INSERT[fName] || fName;
    const cur = boxNo().value.trim();
    boxNo().value = cur ? cur + insert : insert;
    setFocusBox('amt');
};

window.toggleRVal = function toggleRVal() {
    boxRev().value = boxRev().value.trim() ? '' : 'R';
};

/** Refresh the entry screen: player select, session select, table, totals. */
async function refreshEntryScreen() {
    // Player select (preserve selection)
    const pSel = $('entryPlayerSelect');
    const prevPlayer = pSel.value;
    const [players, sessions] = await Promise.all([getPlayers(), getAgentSessions()]);
    pSel.innerHTML = '<option value="">-- ထိုးသား ရွေးပါ --</option>' +
        players.map((p) => '<option value="' + escHtml(p.name) + '"' + (isAkanPerson(p) ? ' data-akan="1" style="color:#fb923c"' : '') + '>' + escHtml(personOptionLabel(p)) + '</option>').join('') +
        '<option value="__new__">+ လူသစ်…</option>';
    if (prevPlayer && Array.from(pSel.options).some((o) => o.value === prevPlayer)) {
        pSel.value = prevPlayer;
    } else {
        const bv = ($('boardPlayer') || {}).value || '';
        if (bv && bv !== '__new__' && Array.from(pSel.options).some((o) => o.value === bv)) pSel.value = bv;
    }
    paintPersonSelect(pSel);

    await renderEntryTable();
    renderPlayerPanel('entry');
    syncEntryBoardPerson('entry');
}

/** Switch the WHOLE app's working session (v1.0.19, Pho Dec 9 18:40 —
 *  the home banner tap and the entry session select both come here).
 *  Every screen follows the picked session: ledger + big-small + records
 *  drop their own manual pick, the Daily date moves to the picked
 *  session's day, and the Weekly view moves to that session's week. */
async function switchWorkingSession(id) {
    if (!id) return false;
    currentSessionId = id;
    // v1.0.10 (Pho Dec 8 15:50 — ledger/big-small showed the OLD session):
    // switching the working session re-points every screen at it. A screen
    // keeps its own picked session ONLY while the user tapped that screen's
    // own session picker (ledger dropdown / big-small Date chip / records
    // dropdown); the next working-session switch follows the new one again.
    try { localStorage.setItem(LS_SESSION, id); } catch (e) {}
    const s = await db.get('sessions', id).catch(() => null);
    if (s) {
        const iso = sessDateISO(s);
        if (iso) {
            const monday = getWeekMonday(new Date(iso + 'T00:00:00'));
            const thisMonday = getWeekMonday(new Date());
            weekOffset = Math.round((monday - thisMonday) / (7 * 24 * 60 * 60 * 1000));
        }
        updateSessionBanner(s);
    }
    return true;
}

/** Header banner text for a session (+ winning number when entered). */
function updateSessionBanner(s) {
    const banner = document.getElementById('sessionBannerText');
    if (!s || !banner) return;
    banner.innerHTML = '📌 <b>' + escHtml(s.name || 'Session') + '</b>';
    _getWins(s.id).then((wins) => {
        const _nw = newestWinNum(wins);
        if (_nw && currentSessionId === s.id) banner.innerHTML = '📌 <b>' + escHtml(s.name || 'Session') + '</b> &nbsp;🏆 <b>' + escHtml(_nw) + '</b>';
    }).catch(() => {});
}

/** Home banner tap (v1.0.19): the whole app's AM/PM picker. Lists every
 *  session, newest first, the current one marked ✓. */
/* Session Hide (Pho Dec 15): picker/entry list only — records & history stay. */
function hiddenSessionIds() {
    try { return new Set(JSON.parse(localStorage.getItem('a2d_hidden_sessions') || '[]')); }
    catch (e) { return new Set(); }
}
window.hideHomeSession = function hideHomeSession(id) {
    if (!id || id === currentSessionId) return;
    const hidden = hiddenSessionIds(); hidden.add(id);
    try { localStorage.setItem('a2d_hidden_sessions', JSON.stringify(Array.from(hidden))); } catch (e) {}
    window.openSessionPicker(); refreshEntryScreen(); showToast('Hide ပြီးပြီ');
};
window.unhideAllSessions = function unhideAllSessions() {
    try { localStorage.removeItem('a2d_hidden_sessions'); } catch (e) {}
    window.openSessionPicker(); refreshEntryScreen(); showToast('Hide ပြန်ပြပြီးပြီ');
};
window.openSessionPicker = async function openSessionPicker() {
    const list = $('sessionPickerList');
    const modal = $('sessionPickerModal');
    if (!list || !modal) return;
    const allSessions = await getAgentSessions().catch(() => []);
    const hidden = hiddenSessionIds();
    const sessions = allSessions.filter((s) => s.id === currentSessionId || !hidden.has(s.id));
    if (!sessions.length) {
        list.innerHTML = '<div class="empty-state">Session မရှိသေးပါ</div>';
    } else {
        list.innerHTML = sessions.map((s) => {
            const cur = s.id === currentSessionId;
            return '<div class="session-picker-row' + (cur ? ' current' : '') + '"><button style="flex:1;text-align:left;background:none;border:none;color:inherit" onclick="pickHomeSession(\'' + s.id + '\')"><span>📌 ' + escHtml(s.name || 'Session') + '</span><span class="sp-check">' + (cur ? '✓' : '') + '</span></button>' + (cur ? '' : '<button class="btn small gray" onclick="hideHomeSession(\'' + s.id + '\')">Hide</button>') + '</div>';
        }).join('') + (hidden.size ? '<button class="session-picker-row" onclick="unhideAllSessions()"><span>Hide ပြန်ပြ (' + hidden.size + ')</span></button>' : '');
    }
    modal.hidden = false;
};

window.closeSessionPicker = function closeSessionPicker() {
    const modal = $('sessionPickerModal');
    if (modal) modal.hidden = true;
};

/** Pick a session from the home banner picker — the whole app follows. */
window.pickHomeSession = async function pickHomeSession(id) {
    if (!id) return;
    if (id === currentSessionId) { window.closeSessionPicker(); return; }
    const ok = await switchWorkingSession(id);
    window.closeSessionPicker();
    if (ok) {
        refreshActiveScreen();
        showToast('✅ Session ပြောင်းပြီးပြီ');
    }
};

/** Entry table: PENDING entries (typed, not saved yet).
 *  Press ထည့်မည် to add to this table; press 💾 Save (top) to store as a batch. */
/** v1.0.9: a staged entry that belongs to another session than the one
 *  currently picked shows its session name, so it is never a mystery
 *  where it will land on Save. */
function pendingSessTag(e, sessNameById) {
    if (!e.session || e.session === currentSessionId) return '';
    const name = sessNameById ? sessNameById[e.session] : '';
    return name ? ' <span class="pending-sess">' + escHtml(name) + '</span>' : '';
}

async function renderEntryTable() {
    const sessNameById = {};
    try { (await getAgentSessions()).forEach((s) => { sessNameById[s.id] = s.name || ''; }); } catch (e) {}
    const tbody = $('entryTableBody');
    const total = pendingEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    $('entryTotal').textContent = formatMoney(total);
    $('entryCount').textContent = pendingEntries.length;

    if (!pendingEntries.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">စာရင်း မရှိသေးပါ။</td></tr>';
        return;
    }
    // Group by (formula_text, line_idx) for compact display — each input line is its own row (Pho)
    const byF = {}; const fOrder = [];
    pendingEntries.forEach((e, idx) => {
        const ft = (e.formula_text || '').trim();
        const key = ft ? ft + '‖' + (e.line_idx ?? -1) : `__s__${idx}`;
        if (!byF[key]) { byF[key] = { indices: [], entries: [] }; fOrder.push(key); }
        byF[key].indices.push(idx);
        byF[key].entries.push(e);
    });
    tbody.innerHTML = fOrder.map((key) => {
        const g = byF[key];
        if (g.entries.length > 1) {
            const e0 = g.entries[0];
            const ft = (e0.formula_text || '').trim();
            const gTotal = g.entries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
            const idxList = g.indices.join(',');
            return '<tr>' +
                '<td' + (((e0.record_type || 'pos') === 'akan') ? ' class="akan-name"' : '') + '>' + ((e0.record_type || 'pos') === 'akan' ? '⬆️ ' : '') + escHtml(e0.player_name || 'ကိုယ်တိုင်') + pendingSessTag(e0, sessNameById) + '</td>' +
                '<td class="cell-no">' + escHtml(ft) + ' (' + g.entries.length + ')</td>' +
                '<td class="cell-amt">' + formatMoney(gTotal) + '</td>' +
                '<td class="cell-del"><button class="rec-del" onclick="deletePendingGroup(\'' + idxList + '\')" title="ဖျက်မည်">×</button></td>' +
            '</tr>';
        }
        const e = g.entries[0]; const i = g.indices[0];
        return '<tr>' +
            '<td' + (((e.record_type || 'pos') === 'akan') ? ' class="akan-name"' : '') + '>' + ((e.record_type || 'pos') === 'akan' ? '⬆️ ' : '') + escHtml(e.player_name || 'ကိုယ်တိုင်') + pendingSessTag(e, sessNameById) + '</td>' +
            '<td class="cell-no">' + escHtml(e.number) + '</td>' +
            '<td class="cell-amt">' + formatMoney(e.amount) + '</td>' +
            '<td class="cell-del"><button class="rec-del" onclick="deletePendingEntry(' + i + ')" title="ဖျက်မည်">×</button></td>' +
        '</tr>';
    }).join('');
}

/** Remove one pending (unsaved) entry. */
window.deletePendingEntry = function deletePendingEntry(i) {
    pendingEntries.splice(i, 1);
    renderEntryTable();
};

/** Remove a group of pending entries (by indices). */
window.deletePendingGroup = function deletePendingGroup(idxList) {
    const idxs = idxList.split(',').map((x) => parseInt(x, 10)).sort((a, b) => b - a);
    idxs.forEach((i) => pendingEntries.splice(i, 1));
    renderEntryTable();
};

/** Next batch number for (session, player). */
async function getNextBatchNo(playerName, preFetched) {
    const recs = preFetched || (currentSessionId ? await getSessionRecords(currentSessionId) : []);
    let max = 0;
    recs.forEach((r) => {
        if ((r.player_name || '') === (playerName || '')) {
            const b = Number(r.batch_no) || 0;
            if (b > max) max = b;
        }
    });
    return max + 1;
}

/**
 * ထည့်မည် — expand the number-box formula and add to the PENDING table.
 * Nothing is saved yet; press 💾 Save (top button) to store as a new batch.
 */
window.submitEntry = async function submitEntry() {
    // Lock-check failure here only stages pending entries — the save gate
    // (savePendingBatch) enforces the lock fail-closed, so proceed on error.
    let lkE = { locked: false };
    try { lkE = await isAgentSessionLocked(currentSessionId); } catch (e) { /* save gate enforces */ }
    if (lkE.locked) { showToast('🔒 ' + lkE.reason + ' — တင် မရပါ'); return; }
    const playerName = $('entryPlayerSelect').value || null;
    if (playerName === '__new__') { showToast('❌ လူသစ် နာမည် အရင် ထည့်ပါ'); return; }
    if (!playerName) { showToast('❌ အမည် ရွေးပါ (မရွေးရင် တင်မရ)'); return; }
    const noText = boxNo().value.trim();
    const amtText = boxAmt().value.trim().replace(/[^\d]/g, '');
    const revText = boxRev().value.trim();

    if (!noText) { showToast('❌ ဂဏန်း (သို့) ဖော်မြူလာ ထည့်ပါ'); setFocusBox('no'); return; }
    const mainAmt = parseInt(amtText, 10) || 0;
    if (mainAmt <= 0) { showToast('❌ ပမာဏ ထည့်ပါ'); setFocusBox('amt'); return; }

    let line = noText + '=' + mainAmt;
    if (revText) {
        if (/^r$/i.test(revText)) line += 'r' + mainAmt;
        else {
            const revAmt = parseInt(revText.replace(/[^\d]/g, ''), 10) || 0;
            if (revAmt > 0) line += 'r' + revAmt;
        }
    }

    const { items, invalidLines } = parseBoardReport(line);
    // Guard: the parser can echo unknown formula text into "numbers"
    // (e.g. 12ဖုံ → "12ဖုံ"). Only accept real 2-digit numbers with amount > 0.
    const validItems = items.filter((it) => /^\d{2}$/.test(String(it.number)) && (Number(it.amount) || 0) > 0);
    if (!validItems.length) {
        showToast('❌ ဖော်မြူလာ မသိပါ (ဂဏန်း မှားနေတယ်)' + (invalidLines.length ? ': ' + invalidLines[0] : ''));
        return;
    }

    // Pho Oct 29 hot toggle: session blocked (= hot) numbers follow my
    // hot_open switch — ပိတ် = fully blocked; ဖွင့် + cap = per-line cap;
    // ဖွင့် + no cap = unlimited. Non-hot numbers unlimited.
    const blockedSet = new Set(await getAgentBlocked(currentSessionId));
    const hotE = await getMyHotRule();
    const isFormulaLine = lineHasFormula(line);
    const blockedHit = [];
    const overHit = [];
    const allowedItems = validItems.filter((it) => {
        const nn = String(it.number).padStart(2, '0');
        if (isFormulaLine) return true;
        if (!blockedSet.has(nn)) return true;
        if (hotE.open && (hotE.cap === 0 || (Number(it.amount) || 0) <= hotE.cap)) return true;
        if (hotE.open) overHit.push(nn); else blockedHit.push(nn);
        return false;
    });
    if (!allowedItems.length) { clearInputs(); showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ'); return; }
    // Hedge direction follows the picked person (Master Oct 28 merged entry):
    // an အကန် person stages OUTGOING rows (record_type 'akan').
    const rTypeE = await personRecordType(playerName);
    let addedCount = 0;
    allowedItems.forEach((it) => {
        if (addPendingUnique(playerName, it.number, it.amount, isFormulaLine, undefined, undefined, rTypeE)) addedCount++;
    });
    // Pho: duplicates allowed — no safety-net dedup
    clearInputs();
    await renderEntryTable();
    const skipped = invalidLines.length + (items.length - validItems.length) + blockedHit.length;
    const blkParts = [];
    if (blockedHit.length) blkParts.push([...new Set(blockedHit)].join(',') + ' ပိတ်');
    if (overHit.length) blkParts.push([...new Set(overHit)].join(',') + ' တကွက် ' + formatMoney(hotE.cap) + ' ကျော်');
    const blkMsg = blkParts.length ? ' (🚫 ' + blkParts.join(' · ') + ')' : '';
    showToast('✅ ထည့်ပြီးပြီ' + (rTypeE === 'akan' ? ' (⬆️ အထွက်)' : '') +
        (skipped ? ' (⚠️ ' + skipped + ' လိုင်း ကျန်)' : '') + blkMsg);
};

/**
 * 💾 Save (top button) — persist all pending entries as NEW batches
 * (one batch number per player), then clear the table and reset the total.
 * Local IndexedDB is the store — no server, no rollback needed beyond
 * deleting the rows this attempt just wrote.
 */
window.savePendingBatch = async function savePendingBatch() {
    if (saveInFlight) return;
    // Pho Oct 18: set the guard SYNCHRONOUSLY before any await —
    // two rapid taps must not both pass.
    saveInFlight = true;
    if (!pendingEntries.length) { saveInFlight = false; showToast('စာရင်း မရှိသေးပါ'); return; }
    if (pendingEntries.some((e) => !(e.player_name || '').trim() || e.player_name === '__new__')) { saveInFlight = false; showToast('❌ အမည် မပါ တဲ့ စာရင်း ရှိ — ဖျက် ပြီး ပြန် ထည့်'); return; }
    // v1.0.9 (Pho Dec 8 14:40 — "အကန်စာရင်းသွင်းမရသေးပါ"): every staged
    // entry carries the session it was staged in (addPendingUnique stamps
    // it). Save each session's group into ITS OWN session — switching the
    // entry session picker between staging and Save no longer mis-files
    // the records into the wrong session, where Pho can't find them.
    // Pho Oct 29 limit redesign: no cumulative save gate — hot numbers are
    // capped per line at stage time by my hot rule.
    const bySess = {};
    const sessOrder = [];
    pendingEntries.forEach((e) => {
        const sid = e.session || currentSessionId;
        if (!sid) return;
        if (!bySess[sid]) { bySess[sid] = []; sessOrder.push(sid); }
        bySess[sid].push(e);
    });
    if (!sessOrder.length) { saveInFlight = false; showToast('⚠️ Session မရှိသေးပါ'); return; }
    const createdIds = [];
    const savedSess = new Set();
    let savedCount = 0;
    let savedAkan = false;
    let lockReason = '';
    let skippedMissing = false;
    try {
        for (const sid of sessOrder) {
            const sessCheck = await db.get('sessions', sid).catch(() => null);
            if (!sessCheck) { skippedMissing = true; continue; }
            const lkS = await isAgentSessionLocked(sid).catch(() => ({ locked: false }));
            if (lkS.locked) { if (!lockReason) lockReason = lkS.reason || 'ပိတ်သွားပါပြီ'; continue; }
            const sessRecs = await getSessionRecords(sid);
            // Group pending by player, preserving first-appearance order
            const order = [];
            const byPlayer = {};
            bySess[sid].forEach((e) => {
                const k = e.player_name || '';
                if (!byPlayer[k]) { byPlayer[k] = []; order.push(k); }
                byPlayer[k].push(e);
            });
            const batchNos = {};
            const bns = await Promise.all(order.map((k) => getNextBatchNo(k || null, sessRecs)));
            order.forEach((k, i) => { batchNos[k] = bns[i]; });
            const recs = [];
            for (const k of order) {
                for (const e of byPlayer[k]) {
                    recs.push({
                        id: uid(),
                        session: sid,
                        number: e.number,
                        amount: e.amount,
                        agent_name: agentName,
                        player_name: e.player_name,
                        record_type: (e.record_type || 'pos') === 'akan' ? 'akan' : 'pos',
                        batch_no: batchNos[k],
                        fromFormula: !!e.fromFormula,
                        formula_text: e.formula_text || '',
                        created: Date.now()
                    });
                }
            }
            for (const rec of recs) {
                await db.put('lottery_records', rec);
                createdIds.push(rec.id);
                savedCount++;
                if (rec.record_type === 'akan') savedAkan = true;
            }
            savedSess.add(sid);
        }
        // Keep the entries that did NOT save (locked / missing session)
        // queued-and-visible — never silently dropped (Pho Oct 31 close rule).
        pendingEntries = pendingEntries.filter((e) => !savedSess.has(e.session || currentSessionId));
        await renderEntryTable();
        if (savedCount > 0) {
            let t = '✅ သိမ်းပြီးပြီ' + (savedAkan ? ' (⬆️ အထွက်)' : '');
            if (lockReason) t += ' — 🔒 ' + lockReason;
            if (skippedMissing) t += ' — ⚠️ Session မတွေ့ပါ';
            showToast(t);
        } else if (lockReason) {
            showToast('🔒 ' + lockReason + ' — သိမ်း မရပါ');
        } else if (skippedMissing) {
            showToast('⚠️ Session မတွေ့ပါ — ပြန်ရွေးပါ');
        }
        return savedCount > 0;
    } catch (e) {
        console.error('[agent-offline] savePendingBatch failed', e);
        // Roll back this attempt's rows best-effort so a retry never duplicates them.
        await Promise.all(createdIds.map((rid) => db.del('lottery_records', rid).catch(() => {})));
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    } finally {
        saveInFlight = false;
    }
};

/* ================= RECORDS VIEW (ဘောက်ချာ — per-person ONLY) ================= */
// Pho Dec 8: this app is voucher-first. The records screen shows ONE
// person's voucher at a time (တစ်ဦးချင်းဘောက်ချာ သီးသန့်). The All
// voucher is hidden — it appears only when the "All ဘောက်ချာ" button
// is tapped (button only, NO PIN).

let lastVoucher = null; // for Copy/Print/Share
let batchDetailCtx = null; // {sessId, playerKey, batchNo} for the open detail modal
let voucherShowAll = false; // All-voucher toggle (button only, no PIN)

/**
 * Group records by number, preserving FIRST-APPEARANCE (entry) order.
 * Never numerically re-sorted — matches what was sent.
 */
function groupByNumberKeepOrder(recs) {
    const order = [];
    const map = {};
    recs.forEach((r) => {
        const n = String(r.number || '');
        if (!map[n]) { map[n] = { number: n, amount: 0, count: 0 }; order.push(n); }
        map[n].amount += Number(r.amount) || 0;
        map[n].count += 1;
    });
    return order.map((n) => map[n]);
}

function batchLabel(b) {
    return 'NO ' + (Number(b) || 0);
}

/** "02:28 PM" style timestamp for voucher batch headers (v1 format). */
function fmtTime12(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    let h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, '0');
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return String(h).padStart(2, '0') + ':' + m + ' ' + ap;
}

function playerLabel(key) {
    return key ? key : '🧍 ကိုယ်တိုင်';
}

/** All-voucher toggle: button only, NO PIN. */
window.toggleAllVoucher = async function toggleAllVoucher() {
    voucherShowAll = !voucherShowAll;
    await renderRecordsView();
};

/* ================= Secret 2D-ledger unlock (Pho Dec 8 11:37–11:41) =====
 *  The ledger-opening code is HIDDEN — there is NO Admin PIN field anywhere
 *  in Settings anymore (removed in v1.0.4). Instead the Settings ပေါက်သီး
 *  field does double duty: 2 digits = winning number (unchanged); the exact
 *  6-digit code below PERMANENTLY unlocks the ledger (persisted flag —
 *  opens the 2D ledger file, never closes again). A WRONG 6-digit entry
 *  unlocks nothing and is NOT saved as a win. The code lives ONLY here
 *  (app.js, the check itself) — never in docs, memory, or GOAL.md. */
const LEDGER_UNLOCK_CODE = '650669';

/** Save the winning number for the current session (manual — no Master
 *  to sync it from). v1.0.3 (Pho Dec 8 09:49): entered in SETTINGS, not on
 *  the voucher — the voucher/banner only DISPLAY it. Entering a win locks
 *  the session for further entry, same as the online rule.
 *  v1.0.4: the same field also takes the secret 6-digit ledger code —
 *  see LEDGER_UNLOCK_CODE above. */
window.saveWinningNumber = async function saveWinningNumber() {
    const sessId = currentSessionId;
    if (!sessId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    const raw = (($('winNumberInput') || {}).value || '').replace(/\D/g, '');
    // 6 digits = the secret ledger code, NOT a winning number.
    if (raw.length === 6) {
        const inp = $('winNumberInput');
        if (raw === LEDGER_UNLOCK_CODE) {
            await persistLedgerUnlock();
            if (inp) inp.value = '';
            await refreshWinSection();
            window.closeSettings();
            window.openScreen('ledger2d');
            showToast('✅ 2D လည်ဂျာ ဖွင့်ပြီးပြီ');
            return;
        }
        if (inp) inp.value = '';
        await refreshWinSection();
        showToast('❌ ကုတ် မှားနေတယ်');
        return;
    }
    const num = raw.slice(0, 2);
    if (num.length !== 2) { showToast('ဂဏန်း ၂ လုံး ထည့်ပါ'); return; }
    const existing = await _getWins(sessId);
    if (existing.length) {
        existing[0].number = num;
        existing[0].updated = Date.now();
        await db.put('winning_numbers', existing[0]);
    } else {
        await db.put('winning_numbers', { id: uid(), session: sessId, number: num, created: Date.now(), updated: Date.now() });
    }
    showToast('🏆 ပေါက်သီး ' + num + ' သိမ်းပြီးပြီ');
    await refreshWinSection();
    await renderRecordsView();
    await refreshSession();
};

/** Fill the Settings ပေါက်သီး section for the current session (v1.0.3):
 *  session name, saved win prefilled in the input, hint showing the
 *  saved state. Null-safe: older HTML has no win section at all. */
async function refreshWinSection() {
    const sessEl = $('winSettingsSession');
    const hintEl = $('winSettingsHint');
    const inp = $('winNumberInput');
    const sessId = currentSessionId;
    let sessName = '—';
    if (sessId) {
        try { const s = await db.get('sessions', sessId); if (s) sessName = s.name || sessName; } catch (e) {}
    }
    if (sessEl) sessEl.textContent = sessName;
    let nw = '';
    if (sessId) { try { nw = newestWinNum(await _getWins(sessId)); } catch (e) {} }
    if (inp) inp.value = nw || '';
    if (hintEl) hintEl.textContent = nw
        ? 'ပေါက်သီး ' + nw + ' သိမ်းပြီးသား — ပြန်ထည့်ရင် အစားထိုးမယ်'
        : 'မထည့်ရသေးပါ';
}


window.renderRecordsView = async function renderRecordsView() {
    const playerSel = $('recordsPlayer');
    const content = $('recordsViewContent');
    const allBtn = $('btnAllVoucher');
    if (allBtn) allBtn.textContent = voucherShowAll ? '👤 တစ်ဦးချင်း' : '📋 All ဘောက်ချာ';

    const [players, sessions] = await Promise.all([getPlayers(), getAgentSessions()]);

    const prevPlayer = playerSel.value;

    // Per-person ONLY: no "__all" option in the player select.
    // Option text shows the auto 4-digit code (same name → different code).
    // v1.0.9 (Pho Dec 8 14:40 — "ဘောက်ချာမှာရှာမတွေ့"): hedge (akan)
    // persons ARE in this dropdown now, at the bottom, purple + (အကန်)
    // suffix — picking one shows their HEDGE voucher (reversed, ⬆️).
    // The All voucher stays bettor-only (a hedge is money sent OUT).
    let pHtml = players.filter((p) => !isAkanPerson(p)).map((p) => '<option value="' + escHtml(p.name) + '">' + escHtml(p.name) + (p.code ? ' · ' + escHtml(p.code) : '') + '</option>').join('') +
        players.filter((p) => isAkanPerson(p)).map((p) => '<option value="' + escHtml(p.name) + '" data-akan="1" style="color:#fb923c">' + escHtml(p.name) + ' (အကန်)' + (p.code ? ' · ' + escHtml(p.code) : '') + '</option>').join('');
    playerSel.innerHTML = pHtml;
    if (prevPlayer && Array.from(playerSel.options).some((o) => o.value === prevPlayer)) {
        playerSel.value = prevPlayer;
    } else if (players.length) {
        playerSel.value = players[0].name;
    }
    paintPersonSelect(playerSel);

    // v1.0.9: an akan person never opens the All (bettor) voucher.
    const _selPerson = players.find((p) => p.name === playerSel.value);
    if (_selPerson && isAkanPerson(_selPerson)) voucherShowAll = false;
    const selPlayer = voucherShowAll ? '__all' : playerSel.value;
    const sessId = currentSessionId; // v1.0.66: home card date only
    // v1.0.3: the voucher only DISPLAYS the winning number (set in
    // Settings now) — no win-entry UI on this screen at all.
    if (!sessId) {
        lastVoucher = null;
        content.innerHTML = '<div class="empty-state">Session မရှိသေးပါ</div>';
        return;
    }

    let recs = await getSessionRecords(sessId);
    // Vouchers are bettor receipts only — hedge (akan) records are excluded,
    // EXCEPT when a hedge person is picked: then the voucher shows ONLY
    // their hedge records (v1.0.9, Pho Dec 8 14:40 — "ဘောက်ချာမှာရှာမတွေ့").
    const _selIsAkan = !!_selPerson && isAkanPerson(_selPerson) && selPlayer !== '__all';
    recs = recs.filter((r) => _selIsAkan ? ((r.record_type || 'pos') === 'akan') : ((r.record_type || 'pos') !== 'akan'));
    if (selPlayer !== '__all') {
        recs = recs.filter((r) => (r.player_name || '') === selPlayer);
    }
    if (!recs.length) {
        lastVoucher = null;
        content.innerHTML = '<div class="empty-state">စာရင်း မရှိသေးပါ</div>';
        return;
    }

    // Pho Nov 23 rule: NEWEST only — highlight just the newest number.
    const winsRes = await _getWins(sessId).catch(() => []);
    const _nw = newestWinNum(winsRes);
    let winNums = _nw ? new Set([_nw]) : new Set();

    // Group: player (entry order of first appearance) → batch_no asc → numbers keep order
    const playerOrder = [];
    const byPlayer = {};
    recs.forEach((r) => {
        const k = r.player_name || '';
        if (!byPlayer[k]) { byPlayer[k] = []; playerOrder.push(k); }
        byPlayer[k].push(r);
    });

    const sessName = (sessions.find((s) => s.id === sessId) || {}).name || 'Session';
    const voucherPlayers = [];
    let grandAmt = 0, grandCount = 0;
    // Name → code (first person with that name; records link by name).
    const codeByName = {};
    players.forEach((p) => { if (p.code && !codeByName[p.name]) codeByName[p.name] = p.code; });

    playerOrder.forEach((k) => {
        const pRecs = byPlayer[k]; // already entry order
        const batchOrder = [];
        const byBatch = {};
        pRecs.forEach((r) => {
            const b = Number(r.batch_no) || 0;
            if (!byBatch[b]) { byBatch[b] = []; batchOrder.push(b); }
            byBatch[b].push(r);
        });
        batchOrder.sort((a, b) => a - b);

        const batches = batchOrder.map((b) => {
            let items = byBatch[b]; // entry order — NEVER re-sorted, matches what was sent
            // Pho: NO dedup — duplicates are legitimate and must all show
            const tAmt = items.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            const t0 = items.length && items[0].created ? items[0].created : 0;
            return { no: b, label: batchLabel(b), items, totalAmt: tAmt, totalCount: items.length, time: fmtTime12(t0) };
        });
        const pAmt = batches.reduce((s, b) => s + b.totalAmt, 0);
        const pCount = batches.reduce((s, b) => s + b.totalCount, 0);
        grandAmt += pAmt;
        grandCount += pCount;
        const _pType = (players.find((p) => p.name === k) || {}).person_type || 'pos';
        // v1.0.18 (Pho Dec 9 15:12 — seller name on the voucher): the
        // seller is the agent whose name was stored on the records at
        // save time (agent_name); first non-empty record wins, falling
        // back to the current agentName for legacy records without one.
        const _seller = (pRecs.map((r) => (r.agent_name || '').trim()).find(Boolean)) || (agentName || '').trim();
        voucherPlayers.push({ key: k, type: _pType, label: _pType === 'akan' ? '⬆️ ' + playerLabel(k) + ' (အကန်)' : playerLabel(k), code: codeByName[k] || '', seller: _seller, batches, totalAmt: pAmt, totalCount: pCount });
    });

    lastVoucher = {
        players: voucherPlayers,
        playerFilter: selPlayer,
        sessId,
        sessionName: sessName,
        dateLabel: formatDateStr(new Date()),
        totalAmt: grandAmt,
        totalCount: grandCount
    };

    let html = '';
    // Receipt sheet header: which session this sheet belongs to, so a
    // photographed sheet is self-contained (Pho Dec 8 09:21 — receipt).
    const _isHedgeVoucher = voucherPlayers.length > 0 && voucherPlayers.every((p) => p.type === 'akan');
    html += '<div class="v-sheet-head">' + (_isHedgeVoucher ? '⬆️ အထွက် · ' : '🧾 ဘောက်ချာ · ') + escHtml(sessName) + '</div>';
    voucherPlayers.forEach((p, pIdx) => {
        if (pIdx > 0) html += '<div style="border-top:1px dashed #3b82f6;margin:12px 0;opacity:0.5"></div>';
        const up = p.type === 'akan' ? '⬆️ ' : '';
        html += '<div class="v-player-block">' +
            '<div class="v-player-name"><span>' + escHtml(p.label) + (p.code ? ' <span class="v-code">ကုတ် ' + escHtml(p.code) + '</span>' : '') + '</span>' + (p.seller ? '<span class="v-seller">' + escHtml(p.seller) + '</span>' : '') + '</div>';
        p.batches.forEach((b) => {
            html += '<div class="v-batch">' +
                '<div class="v-batch-head"><div class="v-batch-no" onclick="openBatchDetail(\'' + escHtml(p.key) + '\',' + b.no + ')" title="အသေးစိတ် ကြည့်ရန် (ပြင်/ဖျက်)">' + escHtml(b.label) + '</div>' +
                '<button type="button" class="v-batch-copy" onclick="event.stopPropagation();copyBatch(\'' + escHtml(p.key) + '\',' + b.no + ')" title="ဒီအစောင်ပဲ ကူးရန်">Copy</button></div>' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                (() => {
                    // Group by formula_text for compact display
                    const byF = {}; const fOrder = [];
                    b.items.forEach((r) => {
                        const ft = (r.formula_text || '').trim();
                        const key = ft || `__s__${r.id}`;
                        if (!byF[key]) { byF[key] = []; fOrder.push(key); }
                        byF[key].push(r);
                    });
                    return fOrder.map((key) => {
                        const grp = sortVoucherGroup(byF[key], (byF[key][0].formula_text || '').trim());
                        if (grp.length > 1) {
                            const ft = (grp[0].formula_text || '').trim();
                            const total = grp.reduce((s, r) => s + (Number(r.amount) || 0), 0);
                            const ids = grp.map((r) => r.id).join(',');
                            return '<tr data-rids="' + escHtml(ids) + '" data-pk="' + escHtml(p.key) + '" data-bno="' + b.no + '" onclick="toggleVoucherExpand(this)" style="user-select:none;-webkit-user-select:none;cursor:pointer"><td>' + escHtml(ft) + '</td><td>(' + grp.length + ') ' + up + formatMoney(total) + '</td></tr>' + voucherExpandRow(grp, winNums);
                        }
                        const r = grp[0];
                        const numStr = String(r.number).padStart(2, '0');
                        const isWin = winNums.has(numStr);
                        return '<tr data-rid="' + escHtml(r.id) + '" data-pk="' + escHtml(p.key) + '" data-bno="' + b.no + '" onclick="toggleVoucherExpand(this)" style="user-select:none;-webkit-user-select:none;cursor:pointer"' + (isWin ? ' class="win-row"' : '') + '><td' + (isWin ? ' class="win-cell"' : '') + '>' +
                            escHtml(r.number) + '</td><td' + (isWin ? ' class="win-cell"' : '') + '>' + up + formatMoney(r.amount) + '</td></tr>' + voucherExpandRow(grp, winNums);
                    }).join('');
                })() +
                '</tbody><tfoot><tr><td><span class="v-tfoot-actions">' +
                '<button type="button" class="v-tfoot-btn" onclick="shareBatch(\'' + escHtml(p.key) + '\',' + b.no + ')" aria-label="မျှဝေမည်" title="မျှဝေမည်">📤</button>' +
                '<button type="button" class="v-tfoot-btn" onclick="printBatch(\'' + escHtml(p.key) + '\',' + b.no + ')" aria-label="ပုံနှိပ်မည်" title="ပုံနှိပ်မည်">🖨️</button>' +
                '</span></td><td>Total ' + up + formatMoney(b.totalAmt) + '</td></tr></tfoot></table>' +
                '</div>';
        });
        html += '</div>';
    });
    html += '<div class="voucher-total"><span>စုစုပေါင်း</span><b>' + (_isHedgeVoucher ? '⬆️ ' : '') + formatMoney(grandAmt) +
        '</b></div>';
    content.innerHTML = html;
};

/* ================= Voucher actions: Copy / Print / Share ================= */

/** Voucher group order (Pho Nov 3): sort a formula group's records by their
 *  position in the parser expansion of the group's formula text, so the
 *  voucher shows numbers in pair order (05, 50, 16, 61, ...) instead of
 *  created order. Duplicates are kept: the k-th occurrence of a
 *  (number, amount) maps to the k-th expansion slot. Records with no
 *  expansion match (legacy/edited data) stay last in original order.
 *  Never drops or merges records. */
function sortVoucherGroup(records, formulaText) {
    const ft = (formulaText || '').trim();
    if (!ft || !records || records.length < 2) return records ? records.slice() : [];
    let expansion = [];
    try { expansion = parseBoard(ft) || []; } catch (e) { expansion = []; }
    if (!expansion.length) return records.slice();
    const slots = new Map();
    expansion.forEach((e, i) => {
        const key = String(e.number).padStart(2, '0') + '|' + Number(e.amount);
        if (!slots.has(key)) slots.set(key, []);
        slots.get(key).push(i);
    });
    const seen = new Map();
    const decorated = records.map((r, origIdx) => {
        const key = String(r.number).padStart(2, '0') + '|' + Number(r.amount);
        const q = slots.get(key);
        let idx;
        if (!q) {
            idx = Infinity;
        } else {
            const n = seen.get(key) || 0;
            seen.set(key, n + 1);
            idx = n < q.length ? q[n] : Infinity;
        }
        return { r, idx, origIdx };
    });
    decorated.sort((a, b) => {
        if (a.idx !== b.idx) return a.idx < b.idx ? -1 : 1;
        return a.origIdx - b.origIdx;
    });
    return decorated.map((d) => d.r);
}

function voucherExpandRow(grp, winNums) {
    // v1.0.13 — Master-style expansion (Pho Dec 8 20:38 "ဒီလိုထိ ဖြည်ပြတာ"):
    // one "NN - AMOUNT" line per number, pair order (sortVoucherGroup).
    // Each line is tappable: it reveals SMALL ပြင် / ဖျက် text buttons
    // for that one record — no trash-can icon, no giant sheet, no modal.
    const lines = grp.map((r) => {
        const ns = String(r.number).padStart(2, '0');
        return '<div class="vx-line' + (winNums.has(ns) ? ' win' : '') + '" data-rid="' + escHtml(r.id) + '" onclick="voucherExpandLineTap(this)">' +
            '<span class="vx-num">' + ns + ' - ' + formatMoney(r.amount) + '</span>' +
            '<span class="vx-acts" hidden>' +
            '<button type="button" class="vx-act" onclick="event.stopPropagation();openEditRecord(\'' + escHtml(r.id) + '\')">ပြင်</button>' +
            '<button type="button" class="vx-act vx-del" onclick="event.stopPropagation();deleteRecord(\'' + escHtml(r.id) + '\')">ဖျက်</button>' +
            '</span></div>';
    }).join('');
    return '<tr class="vx-row" hidden><td colspan="2" style="padding-bottom:12px"><div class="vx-grid" style="display:block">' + lines + '</div></td></tr>';
}

/** One batch's number lines + Total — shared by whole-sheet Copy and
 *  per-NO Copy (v1.0.18), so both carry the exact same lines. */
function batchTextLines(p, b) {
    const up = p.type === 'akan' ? '⬆️ ' : '';
    const lines = [];
    const byF = {}; const fOrder = [];
    b.items.forEach((r) => {
        const ft = (r.formula_text || '').trim();
        const key = ft || `__s__${r.id}`;
        if (!byF[key]) { byF[key] = []; fOrder.push(key); }
        byF[key].push(r);
    });
    fOrder.forEach((key) => {
        const grp = byF[key];
        if (grp.length > 1) {
            const ft = (grp[0].formula_text || '').trim();
            const total = grp.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            lines.push(`${ft} (${grp.length}) ${up}${total}`);
        } else {
            const r = grp[0];
            lines.push(r.number + ' ' + up + (Number(r.amount) || 0));
        }
    });
    lines.push('Total ' + up + b.totalAmt);
    return lines;
}

function buildVoucherText() {
    const v = lastVoucher;
    if (!v || !v.players.length) return '';
    const lines = [];
    v.players.forEach((p, pi) => {
        if (pi > 0) lines.push('');
        lines.push(p.label + (p.code ? ' [ကုတ် ' + p.code + ']' : '') + (p.seller ? ' · ' + p.seller : ''));
        p.batches.forEach((b, bi) => {
            if (bi > 0) lines.push('');
            lines.push(b.label);
            lines.push(...batchTextLines(p, b));
        });
    });
    return lines.join('\n');
}

/** Find one batch inside lastVoucher by player key + batch no. */
function findVoucherBatch(playerKey, batchNo) {
    const v = lastVoucher;
    if (!v) return null;
    const p = v.players.find((x) => x.key === String(playerKey));
    if (!p) return null;
    const b = p.batches.find((x) => x.no === Number(batchNo));
    return b ? { p, b } : null;
}

/** Copy text for ONE batch only — player line + NO + its lines + Total. */
function buildBatchText(playerKey, batchNo) {
    const f = findVoucherBatch(playerKey, batchNo);
    if (!f) return '';
    const { p, b } = f;
    return [p.label + (p.code ? ' [ကုတ် ' + p.code + ']' : '') + (p.seller ? ' · ' + p.seller : ''), b.label, ...batchTextLines(p, b)].join('\n');
}

async function copyTextToClipboard(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (e) {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return ok;
        } catch (e2) {
            return false;
        }
    }
}

window.copyBatch = async function copyBatch(playerKey, batchNo) {
    const text = buildBatchText(playerKey, batchNo);
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
};

window.copyVoucher = async function copyVoucher() {
    const text = buildVoucherText();
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
};

/** One batch's print table (label + rows + Total) — shared by the
 *  whole-sheet print and per-NO print (v1.0.18). */
function printBatchTableHtml(p, b) {
    const up = p.type === 'akan' ? '⬆️ ' : '';
    return '<div class="pr-batch">' + escHtml(b.label) +
        (b.time ? ' <span class="pr-time">' + escHtml(b.time) + '</span>' : '') + '</div>' +
        '<table class="pr-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
        b.items.map((r) =>
            '<tr><td>' + escHtml(r.number) + '</td><td>' + up + formatMoney(r.amount) + '</td></tr>'
        ).join('') +
        '</tbody><tfoot><tr><td>Total</td><td>' + up + formatMoney(b.totalAmt) + '</td></tr></tfoot></table>';
}

window.printBatch = function printBatch(playerKey, batchNo) {
    const f = findVoucherBatch(playerKey, batchNo);
    if (!f) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const { p, b } = f;
    const v = lastVoucher;
    const area = $('printArea');
    const up = p.type === 'akan' ? '⬆️ ' : '';
    area.innerHTML =
        '<div class="print-receipt">' +
            '<div class="pr-title">' + (p.type === 'akan' ? '⬆️ အထွက်' : '🧾 ဘောက်ချာ') + '</div>' +
            '<div class="pr-sub">' + escHtml(v.dateLabel) + ' | ' + escHtml(v.sessionName) + '</div>' +
            '<div class="pr-line"></div>' +
            '<div class="pr-player">' + escHtml(p.label) + (p.code ? ' <span class="pr-code">ကုတ် ' + escHtml(p.code) + '</span>' : '') + (p.seller ? ' <span class="pr-seller">· ' + escHtml(p.seller) + '</span>' : '') + '</div>' +
            printBatchTableHtml(p, b) +
            '<div class="pr-line"></div>' +
            '<div class="pr-total"><span>စုစုပေါင်း</span><span>' + up + formatMoney(b.totalAmt) + '</span></div>' +
        '</div>';
    window.print();
};

window.printVoucher = function printVoucher() {
    const v = lastVoucher;
    if (!v || !v.players.length) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const area = $('printArea');
    const isHedge = v.players.length > 0 && v.players.every((p) => p.type === 'akan');
    let body = '';
    v.players.forEach((p) => {
        body += '<div class="pr-player">' + escHtml(p.label) + (p.code ? ' <span class="pr-code">ကုတ် ' + escHtml(p.code) + '</span>' : '') + (p.seller ? ' <span class="pr-seller">· ' + escHtml(p.seller) + '</span>' : '') + '</div>';
        p.batches.forEach((b) => { body += printBatchTableHtml(p, b); });
    });
    area.innerHTML =
        '<div class="print-receipt">' +
            '<div class="pr-title">' + (isHedge ? '⬆️ အထွက်' : '🧾 ဘောက်ချာ') + '</div>' +
            '<div class="pr-sub">' + escHtml(v.dateLabel) + ' | ' + escHtml(v.sessionName) + '</div>' +
            '<div class="pr-line"></div>' + body +
            '<div class="pr-line"></div>' +
            '<div class="pr-total"><span>စုစုပေါင်း</span><span>' + (isHedge ? '⬆️ ' : '') + formatMoney(v.totalAmt) +
            '</span></div>' +
        '</div>';
    window.print();
};

/* v1.0.14 — Share order (Pho Dec 9 07:03: APK Share only copied, never
   opened Viber/Telegram — "စလုပ်တုန်းကရတယ် ပြင်ရင်းနဲ့
   အကုန်ကော်ပီဖြစ်ကုန်တာ"): (a) APK bridge DeviceBridge.shareText (native
   Android share sheet) FIRST — navigator.share does NOT exist in a bare
   file:// WebView, so the APK always took the copy fallback before;
   (b) Web Share (Chrome/https) — unchanged; (c) copy fallback with the
   existing toast. Copy and Print are untouched. */
async function shareTextBest(text, title) {
    if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.shareText === 'function') {
        try { window.DeviceBridge.shareText(text); return 'bridge'; } catch (e) { /* fall through to Web Share */ }
    }
    if (navigator.share) {
        try { await navigator.share({ title, text }); return 'web'; } catch (e) { return 'cancelled'; }
    }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ ကူးပြီးပြီ (share မရလို့)' : '❌ မျှဝေမရပါ');
    return 'copy';
}

window.shareBatch = async function shareBatch(playerKey, batchNo) {
    const text = buildBatchText(playerKey, batchNo);
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // Image first (same as the whole-sheet share), text as fallback.
    const model = buildBatchReceiptModel(playerKey, batchNo);
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', text, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(text, '🧾 ဘောက်ချာ');
};

window.shareVoucher = async function shareVoucher() {
    const text = buildVoucherText();
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // v1.0.15: image first, text as fallback (never a dead button).
    const model = buildVoucherReceiptModel();
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', text, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(text, '🧾 ဘောက်ချာ');
};

/* v1.0.15 — Share as a receipt IMAGE (Pho Dec 9 07:49: the plain-text
   share to Viber/Telegram looks messy — "ဒါမျိုးကြီးတော့ဘယ်ကြိုက်မလဲ" —
   it must look neat like a printed voucher, "print ထုတ်သလိုသေသေသတ်သတ်").
   The image mirrors the PRINT receipt (printVoucher): white background,
   black text, bordered receipt, header + player + code + session, one
   line per number with its amount, Total. Formula groups are expanded
   into per-number rows in pair order (sortVoucherGroup), exactly like the
   Master-style voucher expansion (v1.0.13) — same numbers, amounts and
   Total as the shared text, only the presentation changes. Fallback
   chain: image share -> existing text share (shareTextBest) -> copy
   fallback. If the canvas or the image share fails anywhere, Share still
   sends the old text. Copy and Print are untouched. */
/** One batch's receipt group (label + per-number rows + Total) —
 *  shared by the whole-sheet model and the per-NO model (v1.0.18). */
function batchReceiptGroup(p, b) {
    const up = p.type === 'akan' ? '⬆️ ' : '';
    const byF = {}; const fOrder = [];
    b.items.forEach((r) => {
        const ft = (r.formula_text || '').trim();
        const key = ft || `__s__${r.id}`;
        if (!byF[key]) { byF[key] = []; fOrder.push(key); }
        byF[key].push(r);
    });
    const rows = [];
    fOrder.forEach((key) => {
        const grp = sortVoucherGroup(byF[key], (byF[key][0].formula_text || '').trim());
        grp.forEach((r) => rows.push({ num: String(r.number), amt: up + formatMoney(r.amount) }));
    });
    return { label: b.label, rows, total: up + formatMoney(b.totalAmt) };
}

/** Receipt model for ONE batch only — same rows/total as the whole sheet. */
function buildBatchReceiptModel(playerKey, batchNo) {
    const v = lastVoucher;
    const f = findVoucherBatch(playerKey, batchNo);
    if (!v || !f) return null;
    const { p, b } = f;
    const up = p.type === 'akan' ? '⬆️ ' : '';
    return {
        title: p.type === 'akan' ? '⬆️ အထွက်' : '🧾 ဘောက်ချာ',
        sub: v.dateLabel + ' · ' + v.sessionName,
        sections: [{ head: p.label + (p.code ? ' [ကုတ် ' + p.code + ']' : '') + (p.seller ? ' · ' + p.seller : ''), groups: [batchReceiptGroup(p, b)] }],
        total: up + formatMoney(b.totalAmt),
    };
}

function buildVoucherReceiptModel() {
    const v = lastVoucher;
    if (!v || !v.players.length) return null;
    const isHedge = v.players.length > 0 && v.players.every((p) => p.type === 'akan');
    const sections = v.players.map((p) => {
        return {
            head: p.label + (p.code ? ' [ကုတ် ' + p.code + ']' : '') + (p.seller ? ' · ' + p.seller : ''),
            groups: p.batches.map((b) => batchReceiptGroup(p, b)),
        };
    });
    return {
        title: isHedge ? '⬆️ အထွက်' : '🧾 ဘောက်ချာ',
        sub: v.dateLabel + ' · ' + v.sessionName,
        sections,
        total: (isHedge ? '⬆️ ' : '') + formatMoney(v.totalAmt),
    };
}

/** Big-small sheet as a receipt model — same source as buildBsSheetText
 *  (the rendered sheet DOM), so the image carries the same numbers,
 *  amounts and Total as the shared sheet text. */
function buildBsReceiptModel(sheetIdx, pane) {
    const sheet = document.querySelector('.bs-sheet[data-pane="' + (pane || 'ledger') + '"][data-sheet="' + sheetIdx + '"]');
    if (!sheet) return null;
    const rows = Array.from(sheet.querySelectorAll('tbody tr')).map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim());
        return { num: cells[0] || '', amt: cells[1] || '' };
    });
    if (!rows.length) return null;
    const head = sheet.querySelector('.bs-sheet-head');
    const footTotal = rows.reduce((sum, r) => sum + (Number(String(r.amt).replace(/,/g, '')) || 0), 0);
    return {
        title: '📄 ကြီးငယ်',
        sub: head ? head.textContent.trim() : 'အစောင် ' + sheetIdx,
        sections: [{ head: '', groups: [{ label: '', rows, total: footTotal ? formatMoney(footTotal) : '' }] }],
        total: '',
    };
}

/** Draw a receipt model on a canvas and return a PNG data URL, or null
 *  when the canvas is unavailable (old WebView / jsdom) or rendering
 *  fails — the caller then falls back to the text share. Narrow
 *  receipt-strip proportions: 600px wide, height grows with the lines. */
function drawReceiptImage(model) {
    try {
        if (!model || typeof document === 'undefined') return null;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        const W = 600, PAD = 30, LW = W - PAD * 2;
        const fontTitle = 'bold 36px sans-serif';
        const fontSub = '26px sans-serif';
        const fontHead = 'bold 31px sans-serif';
        const fontLabel = '27px sans-serif';
        const fontRow = '30px monospace';
        const fontTotal = 'bold 33px sans-serif';
        const left = (text, y, font) => { ctx.font = font; ctx.textAlign = 'left'; ctx.fillText(text, PAD, y); };
        const right = (text, y, font) => { ctx.font = font; ctx.textAlign = 'right'; ctx.fillText(text, PAD + LW, y); };
        const center = (text, y, font) => { ctx.font = font; ctx.textAlign = 'center'; ctx.fillText(text, W / 2, y); };
        const sep = (y) => {
            ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
            if (ctx.setLineDash) ctx.setLineDash([8, 6]);
            ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(PAD + LW, y); ctx.stroke();
            if (ctx.setLineDash) ctx.setLineDash([]);
        };
        const lines = [];
        const add = (h, fn) => lines.push({ h, fn });
        // Player names are user-typed and unbounded — shrink the head font
        // to fit the strip instead of clipping a long name off the edge.
        const fitFont = (font, text, maxW) => {
            if (!ctx.measureText) return font;
            let f = font;
            const m = f.match(/(\d+)px/);
            let size = m ? parseInt(m[1], 10) : 30;
            ctx.font = f;
            while (size > 18 && ctx.measureText(text).width > maxW) {
                size -= 2;
                f = font.replace(/(\d+)px/, size + 'px');
                ctx.font = f;
            }
            return f;
        };
        add(48, (y) => center(model.title, y + 37, fontTitle));
        if (model.sub) add(36, (y) => center(model.sub, y + 28, fontSub));
        add(16, (y) => sep(y + 8));
        model.sections.forEach((sec, si) => {
            if (si > 0) add(16, (y) => sep(y + 8));
            if (sec.head) add(42, (y) => left(sec.head, y + 32, fitFont(fontHead, sec.head, LW)));
            sec.groups.forEach((g) => {
                if (g.label) add(36, (y) => left(g.label, y + 28, fontLabel));
                g.rows.forEach((r) => add(38, (y) => { left(r.num, y + 30, fontRow); right(r.amt, y + 30, fontRow); }));
                if (g.total) add(46, (y) => { sep(y + 6); left('Total', y + 36, fontTotal); right(g.total, y + 36, fontTotal); });
            });
        });
        if (model.total) {
            add(18, (y) => sep(y + 9));
            add(48, (y) => { left('စုစုပေါင်း', y + 37, fontTotal); right(model.total, y + 37, fontTotal); });
        }
        const H = PAD * 2 + lines.reduce((s, l) => s + l.h, 0);
        canvas.width = W; canvas.height = H;
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
        ctx.strokeStyle = '#000'; ctx.lineWidth = 3; ctx.strokeRect(6, 6, W - 12, H - 12);
        ctx.fillStyle = '#000';
        let y = PAD;
        lines.forEach((l) => { l.fn(y); y += l.h; });
        const url = canvas.toDataURL('image/png');
        return (typeof url === 'string' && url.indexOf('data:image/png') === 0 && url.length > 100) ? url : null;
    } catch (e) { return null; }
}

function dataUrlToBlob(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
}

/** Share a receipt PNG: (a) APK bridge DeviceBridge.shareImage (native
 *  share sheet, returns false when the native share fails) -> (b) Web
 *  Share with files (Chrome/Android) -> (c) the v1.0.14 text share
 *  (shareTextBest). A cancelled Web Share sheet returns 'cancelled'
 *  without falling through to text — the user chose not to share. */
async function shareImageBest(dataUrl, fileName, text, title) {
    if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.shareImage === 'function') {
        try { if (window.DeviceBridge.shareImage(dataUrl, fileName)) return 'bridge-image'; } catch (e) { /* fall through */ }
    }
    try {
        if (navigator.share && navigator.canShare) {
            const FileCtor = (typeof File !== 'undefined') ? File : (typeof window !== 'undefined' ? window.File : undefined);
            if (FileCtor) {
                const file = new FileCtor([dataUrlToBlob(dataUrl)], fileName, { type: 'image/png' });
                if (navigator.canShare({ files: [file] })) {
                    try { await navigator.share({ files: [file], title }); return 'web-image'; }
                    catch (e) { return 'cancelled'; }
                }
            }
        }
    } catch (e) { /* File construction failed — fall through to text share */ }
    return await shareTextBest(text, title);
}
window.buildVoucherText = buildVoucherText; // harness + console
window.buildBatchText = buildBatchText; // harness + console
window.buildBatchReceiptModel = buildBatchReceiptModel; // harness + console
window.buildVoucherReceiptModel = buildVoucherReceiptModel; // harness + console
window.buildBsReceiptModel = buildBsReceiptModel; // harness + console
window.drawReceiptImage = drawReceiptImage; // harness + console
window.shareImageBest = shareImageBest; // harness + console

/* ================= Batch detail (per-batch edit/delete) ================= */

// v1.0.13 REVISED item 3 (Pho Dec 8 20:38 "ဒီလိုထိ ဖြည်ပြတာ", Master
// Offline voucher NO 1 screenshot; SUPERSEDES the v1.0.12 giant sheet —
// Pho Dec 8 20:38 "ဒီလိုမဟုတ်ဘူး"): tapping a voucher row EXPANDS it in
// place, Master-style — the formula line stays on top, then each number
// on its own line as "NN - AMOUNT" (pair order via sortVoucherGroup),
// group by group. Tapping the header again collapses it. Tapping an
// expanded number row opens SMALL compact ပြင် / ဖျက် text buttons for
// that one record (no trash-can icon, no giant sheet, no modal covering
// the voucher). Long-press still toggles expansion (same guard as
// v1.0.12: a tap within 900ms of a long-press is ignored — the
// long-press already toggled it).
let voucherLpAt = 0;
window.toggleVoucherExpand = function toggleVoucherExpand(tr) {
    if (!tr) return;
    if (Date.now() - voucherLpAt < 900) return; // long-press just toggled it
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('vx-row')) next.hidden = !next.hidden;
};
window.voucherExpandLineTap = function voucherExpandLineTap(el) {
    if (!el) return;
    const acts = el.querySelector('.vx-acts');
    if (!acts) return;
    // Close any other open action strip in this voucher first.
    const scope = el.closest('#recordsViewContent') || document;
    scope.querySelectorAll('.vx-acts').forEach((a) => { if (a !== acts) a.hidden = true; });
    acts.hidden = !acts.hidden;
};
window.openBatchDetail = async function openBatchDetail(playerKey, batchNo) {
    const v = lastVoucher;
    if (!v) return;
    batchDetailCtx = { sessId: v.sessId, playerKey: String(playerKey), batchNo: Number(batchNo) };

    const recs = (await getSessionRecords(v.sessId))
        .filter((r) => (r.player_name || '') === batchDetailCtx.playerKey &&
                       (Number(r.batch_no) || 0) === batchDetailCtx.batchNo);

    $('batchDetailTitle').textContent = '🧾 ' + playerLabel(batchDetailCtx.playerKey) +
        ' (' + batchLabel(batchDetailCtx.batchNo) + ')';
    $('batchDetailList').innerHTML = recs.length ?
        '<table class="v-table v-table-edit"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th><th></th></tr></thead><tbody>' +
        recs.map((r) =>
        '<tr>' +
            '<td>' + escHtml(r.number) + '</td>' +
            '<td>' + (r.record_type === 'akan' ? '⬆️ ' : '') + formatMoney(r.amount) + '</td>' +
            '<td class="v-actions">' +
                '<button class="rec-edit" onclick="openEditRecord(\'' + r.id + '\')" title="ပြင်မည်">✏️</button>' +
                '<button class="rec-del" onclick="deleteRecord(\'' + r.id + '\')" title="ဖျက်မည်">×</button>' +
            '</td>' +
        '</tr>'
    ).join('') + '</tbody></table>' : '<div class="empty-state">စာရင်း မရှိပါ</div>';
    $('batchDetailModal').hidden = false;
};

window.closeBatchDetail = function closeBatchDetail() {
    $('batchDetailModal').hidden = true;
    batchDetailCtx = null;
};

async function refreshBatchDetail() {
    if (!$('batchDetailModal') || $('batchDetailModal').hidden || !batchDetailCtx) return;
    await openBatchDetail(batchDetailCtx.playerKey, batchDetailCtx.batchNo);
}

/* ================= Records: edit / delete ================= */

window.deleteRecord = async function deleteRecord(id) {
    let rec = null;
    try {
        rec = await db.get('lottery_records', id);
    } catch (e) { return; }
    if (!rec) return;
    if (!confirm(rec.number + ' (' + formatMoney(rec.amount) + ') ဖျက်မှာလား?')) return;
    try {
        await db.del('lottery_records', id);
    } catch (e) {
        showToast('❌ ဖျက်မရပါ: ' + e.message);
        return;
    }
    if (activeScreen === 'records') await renderRecordsView();
    await refreshBatchDetail();
    showToast('✅ ဖျက်ပြီးပြီ');
};

let editingRecordId = null;

window.openEditRecord = async function openEditRecord(id) {
    let rec = null;
    try {
        rec = await db.get('lottery_records', id);
    } catch (e) { return; }
    if (!rec) return;
    editingRecordId = id;
    $('editNumberInput').value = rec.number || '';
    $('editAmountInput').value = rec.amount || '';
    $('editModal').hidden = false;
    setTimeout(() => $('editAmountInput').focus(), 100);
};

window.closeEditModal = function closeEditModal() {
    $('editModal').hidden = true;
    editingRecordId = null;
};

window.saveEditRecord = async function saveEditRecord() {
    if (!editingRecordId) return;
    const num = $('editNumberInput').value.trim();
    const amt = Number($('editAmountInput').value);
    if (!/^\d{1,2}$/.test(num)) { showToast('နံပါတ် မှန်အောင်ထည့်ပါ (0-99)'); return; }
    if (!amt || amt <= 0) { showToast('ငွေ ထည့်ပါ'); return; }
    try {
        const existing = (await db.get('lottery_records', editingRecordId)) || {};
        await db.put('lottery_records', Object.assign({}, existing, {
            id: editingRecordId,
            number: num.padStart(2, '0'),
            amount: amt
        }));
        closeEditModal();
        if (activeScreen === 'records') await renderRecordsView();
        await refreshBatchDetail();
        showToast('✅ ပြင်ပြီးပြီ');
    } catch (e) {
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    }
};

/* ================= Digital board modal (paste/type alternative) ================= */

/** Formula notice board: tap 📖 to show, tap again (or ✕/outside) to hide. */
window.toggleFormulaSheet = function toggleFormulaSheet() {
    const m = document.getElementById('formulaSheet');
    if (m) m.hidden = !m.hidden;
};

window.openBoard = function openBoard() {
    if (!currentSessionId) {
        showToast('⚠️ Session မရှိသေးပါ');
        return;
    }
    populateBoardPlayer();
    const bp = $('boardPlayerPanel');
    if (bp) bp.style.display = 'none';
    _inlineShow('board', false);
    const bni = $('boardNewNameInput');
    if (bni) bni.value = '';
    // v1.0.19: the inline အဆ/ကော် inputs reset with the name on reopen,
    // so a stale value can never leak into the next new person.
    const bmi = $('boardNewMultInput');
    if (bmi) bmi.value = '';
    const bci = $('boardNewCommInput');
    if (bci) bci.value = '';
    clearScanPhoto();
    $('boardModal').hidden = false;
    $('boardPreview').hidden = true;
    const ta = $('boardTextarea');
    ta.value = '';
    setTimeout(() => ta.focus(), 100);
};

async function populateBoardPlayer() {
    const sel = $('boardPlayer');
    // v1.0.9 (Pho Dec 8 14:40 — "အကန်စာရင်းသွင်းမရသေးပါ"): keep the
    // last-picked person across board opens. It used to reset to the
    // first bettor every time, so a second hedge batch silently staged
    // as a NORMAL bet unless Pho re-picked the hedge person. Read the
    // previous pick BEFORE rebuilding the options (setting innerHTML
    // resets sel.value to the first option).
    const prevBoardPlayer = sel.value;
    const players = await getPlayers();
    sel.innerHTML = players.map((p) => '<option value="' + escHtml(p.name) + '"' + (isAkanPerson(p) ? ' data-akan="1" style="color:#fb923c"' : '') + '>' + escHtml(personOptionLabel(p)) + '</option>').join('') +
        '<option value="__new__">+ လူသစ်…</option>';
    const entryVal = ($('entryPlayerSelect') || {}).value || '';
    sel.value = [entryVal, prevBoardPlayer].find((v) => v && players.some((p) => p.name === v)) || (players.length ? players[0].name : '');
    paintPersonSelect(sel);
    renderPlayerPanel('board');
    syncEntryBoardPerson('board');
}


/* ============ INLINE NEW PERSON (Pho Oct 29, Agent v158) ============
   "+ လူသစ်…" in the betting dropdowns (typed entry + board) creates the
   person right there — no trip to the people page. Confirm creates with
   the people-page defaults (phone '', commission 0, multiplier 80) and
   selects the new name at once; a trimmed exact-match name selects the
   existing person instead of a duplicate. '__new__' can never stage or
   save as a player name (guards in submitEntry / saveBoard /
   savePendingBatch). */
let _inlinePrev = { entry: '', board: '' };

/** Pho Dec 15: upper (entry) and lower (Digital Board) person are ONE
 *  pick — SS above means SS on the board and the other way round. */
/** Pho Dec 15 12:40: staged rows were entered under TL, he changes the
 *  pick to SS — ALL staged rows follow the new pick (name + direction),
 *  so Save files them under SS, not TL. Explicit picks only; refresh /
 *  board-open sync never retargets. */
function retargetStagedPerson(name) {
    if (!name || name === '__new__' || !pendingEntries.length) return;
    const sel = $('entryPlayerSelect');
    const opt = sel ? Array.from(sel.options || []).find((o) => o.value === name) : null;
    const rType = (opt && opt.dataset && opt.dataset.akan === '1') ? 'akan' : 'pos';
    pendingEntries.forEach((e) => { e.player_name = name; e.record_type = rType; });
    renderEntryTable();
}

function syncEntryBoardPerson(which) {
    const src = _panelSel(which);
    const other = which === 'board' ? 'entry' : 'board';
    const dst = _panelSel(other);
    if (!src || !dst) return;
    const val = src.value || '';
    if (!val || val === '__new__') return;
    if (Array.from(dst.options || []).some((o) => o.value === val)) dst.value = val;
    _inlinePrev[other] = val;
    if (typeof paintPersonSelect === 'function') { paintPersonSelect(src); paintPersonSelect(dst); }
    renderPlayerPanel(other);
}

function _inlineShow(which, show) {
    const row = $(which === 'board' ? 'boardNewPlayerInline' : 'newPlayerInline');
    if (row) row.style.display = show ? 'flex' : 'none';
}

window.onEntryPlayerChange = function onEntryPlayerChange(sel) {
    paintPersonSelect(sel);
    if (sel.value === '__new__') {
        _inlineShow('entry', true);
        const inp = $('newPlayerNameInput');
        if (inp) inp.focus();
        return;
    }
    _inlinePrev.entry = sel.value || '';
    _inlineShow('entry', false);
    syncEntryBoardPerson('entry');
    retargetStagedPerson(sel.value);
    // v1.0.20 (Pho Dec 9 19:22): the ✕ cancel button is gone, so picking
    // another person is now the dismiss path — reset the inline inputs
    // here like ✕ did, so a stale name/အဆ/ကော် can never leak into the
    // next new person.
    const _ni = $('newPlayerNameInput'); if (_ni) _ni.value = '';
    const _mi = $('newPlayerMultInput'); if (_mi) _mi.value = '';
    const _ci = $('newPlayerCommInput'); if (_ci) _ci.value = '';
};

window.onBoardPlayerChange = function onBoardPlayerChange(sel) {
    paintPersonSelect(sel);
    if (sel.value === '__new__') {
        _inlineShow('board', true);
        const inp = $('boardNewNameInput');
        if (inp) inp.focus();
        return;
    }
    _inlinePrev.board = sel.value || '';
    _inlineShow('board', false);
    // v1.0.20 (Pho Dec 9 19:22): same dismiss-reset as the entry row —
    // the ✕ is gone, so picking another person must clear the inputs.
    const _bni = $('boardNewNameInput'); if (_bni) _bni.value = '';
    const _bmi = $('boardNewMultInput'); if (_bmi) _bmi.value = '';
    const _bci = $('boardNewCommInput'); if (_bci) _bci.value = '';
    // v1.0.7 (Pho Dec 8 13:55): switching the person re-marks the preview
    // (hedge ⬆️ vs normal) without waiting for the next keystroke.
    updateBoardPreview();
    syncEntryBoardPerson('board');
    retargetStagedPerson(sel.value);
};

window.cancelInlinePlayer = function cancelInlinePlayer(which) {
    const selId = which === 'board' ? 'boardPlayer' : 'entryPlayerSelect';
    const inputId = which === 'board' ? 'boardNewNameInput' : 'newPlayerNameInput';
    const multId = which === 'board' ? 'boardNewMultInput' : 'newPlayerMultInput';
    const commId = which === 'board' ? 'boardNewCommInput' : 'newPlayerCommInput';
    _inlineShow(which, false);
    const inp = $(inputId);
    if (inp) inp.value = '';
    const mi = $(multId);
    if (mi) mi.value = '';
    const ci = $(commId);
    if (ci) ci.value = '';
    const sel = $(selId);
    if (sel) sel.value = _inlinePrev[which] || '';
    renderPlayerPanel(which);
    syncEntryBoardPerson(which);
};

window.confirmInlinePlayer = async function confirmInlinePlayer(which) {
    const isBoard = which === 'board';
    const selId = isBoard ? 'boardPlayer' : 'entryPlayerSelect';
    const inputId = isBoard ? 'boardNewNameInput' : 'newPlayerNameInput';
    // v1.0.19 (Pho Dec 9 18:33–18:35): inline new-person takes အဆ/ကော် at
    // creation — blank အဆ = 80, blank ကော် = 0 (no commission), the same
    // rule as the People-page save. Bettor-only: bettors can't be
    // pre-created, they show up at bet time; hedge bookies are known in
    // advance and made in the People list, so the inline type choice is
    // gone (the v1.0.8 type select is removed in both inline rows).
    const multId = isBoard ? 'boardNewMultInput' : 'newPlayerMultInput';
    const commId = isBoard ? 'boardNewCommInput' : 'newPlayerCommInput';
    const multRaw = (($(multId) || {}).value || '').trim();
    const commRaw = (($(commId) || {}).value || '').trim();
    const multiplier = multRaw === '' ? 80 : parseFloat(multRaw) || 80;
    const commission = commRaw === '' ? 0 : parseFloat(commRaw) || 0;
    const personType = 'player';
    const name = ((($(inputId) || {}).value) || '').trim();
    if (!name) { showToast('နာမည် ထည့်ပါ'); return; }
    const sel0 = $(selId);
    const optNames = sel0 ? Array.from(sel0.options).map((o) => o.value).filter((v) => v && v !== '__new__') : [];
    let existing = optNames.includes(name) ? { name } : null;
    if (!existing && !optNames.length) {
        const players = await getPlayers();
        existing = players.find((p) => (p.name || '').trim() === name) || null;
    }
    // v1.0.21 (Pho Dec 9 19:43, option A): a duplicate name is NOT silently
    // selected anymore — warn only, the user retypes the name themselves.
    // The row stays open with the typed values kept, focused on the name.
    if (existing) {
        showToast('❌ ဒီနာမည် ရှိပြီးသား — နာမည် ပြောင်းပေးပါ');
        const dupInp = $(inputId);
        if (dupInp) dupInp.focus();
        return;
    }
    try {
        await db.put('players', {
            id: uid(), name, phone: '', commission, multiplier,
            person_type: personType,
            code: (await nextPersonCode()) || '', created: Date.now()
        });
    } catch (e) { showToast('❌ သိမ်းမရပါ: ' + e.message); return; }
    // Append the new name to both player selects when present (entry
    // + board share this agent's list), sorted like getPlayers sorts,
    // keeping '+ လူသစ်…' last. No server round trip.
    ['entryPlayerSelect', 'boardPlayer'].forEach((id) => {
        const s = $(id);
        if (!s) return;
        if (Array.from(s.options).some((o) => o.value === name)) return;
        const opt = document.createElement('option');
        opt.value = name;
        const opts = Array.from(s.options);
        // v1.0.19: inline is bettor-only, so a new name always inserts
        // among the bettors (name order), before any akan option.
        opt.textContent = name;
        const before = opts.find((o) => o.value && o.value !== '__new__' && !(o.dataset && o.dataset.akan) && name.localeCompare(o.value) < 0)
            || opts.find((o) => o.dataset && o.dataset.akan)
            || opts.find((o) => o.value === '__new__');
        if (before) s.insertBefore(opt, before); else s.appendChild(opt);
    });
    const sel = $(selId);
    if (sel) sel.value = name;
    renderPlayerPanel(which);
    syncEntryBoardPerson(which);
    retargetStagedPerson(name);
    if (!isBoard) await renderEntryTable();
    // v1.0.8: an akan person picked on the board re-marks the preview
    // (⬆️) at once, same as switching persons does.
    if (isBoard) updateBoardPreview();
    _inlinePrev[which] = name;
    _inlineShow(which, false);
    const inp = $(inputId);
    if (inp) inp.value = '';
    const mi = $(multId);
    if (mi) mi.value = '';
    const ci = $(commId);
    if (ci) ci.value = '';
    showToast('✅ လူ ထည့်ပြီးပြီ');
};


/* ============ PC-STYLE DROPDOWN PANELS (Pho Oct 29, TEST8) ============
   The betting person fields are custom drop-down panels (PC style): tap
   the field -> the list drops directly UNDER it (in-flow, scrollable)
   with a "+ လူသစ်…" row on top — not the phone's centered
   native-select popup. The hidden native <select> stays the single
   source of truth. */
function _panelSel(which) { return $(which === 'board' ? 'boardPlayer' : 'entryPlayerSelect'); }
function _panelField(which) { return $(which === 'board' ? 'boardPlayerField' : 'entryPlayerField'); }
function _panelEl(which) { return $(which === 'board' ? 'boardPlayerPanel' : 'entryPlayerPanel'); }

function renderPlayerPanel(which) {
    const sel = _panelSel(which);
    const field = _panelField(which);
    const panel = _panelEl(which);
    if (!sel || !field || !panel) return;
    const cur = sel.value || '';
    const curOpt = Array.from(sel.options).find((o) => o.value === cur);
    field.textContent = ((curOpt && curOpt.value !== '__new__' ? curOpt.textContent : '') || '-- ထိုးသား ရွေးပါ --') + ' \u25be';
    // v1.0.7 (Pho Dec 8 13:46): the picked name shows PURPLE when it is a
    // hedge bookie — the panel field is what the phone actually shows.
    field.style.color = (curOpt && curOpt.dataset && curOpt.dataset.akan) ? '#fb923c' : '';
    let html = '<div onclick="pickPanelNew(\'' + which + '\')" style="padding:10px 12px;border-bottom:1px solid #334155;cursor:pointer;font-weight:bold;color:#7dd3fc;">+ \u101c\u1030\u101e\u1005\u103a\u2026</div>';
    Array.from(sel.options).forEach((o, idx) => {
        if (!o.value || o.value === '__new__') return;
        const hl = o.value === cur ? 'background:#1e3a5f;font-weight:bold;' : '';
        // Akan (hedge) names show PURPLE (v1.0.7, Pho Dec 8 13:46) — they
        // can't be mistaken. Purple is distinct from gold (win), red
        // (over-limit), green (win/check) and blue (primary).
        const akan = o.dataset && o.dataset.akan ? 'color:#fb923c;' : '';
        html += '<div onclick="pickPanelPlayer(\'' + which + '\',' + idx + ')" style="padding:10px 12px;border-bottom:1px solid #1e293b;cursor:pointer;' + hl + akan + '">' + escHtml(o.textContent) + '</div>';
    });
    panel.innerHTML = html;
}

function togglePlayerPanel(which) {
    const panel = _panelEl(which);
    if (!panel) return;
    if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
    renderPlayerPanel(which);
    panel.style.display = 'block';
}
window.toggleEntryPlayerPanel = function toggleEntryPlayerPanel() { togglePlayerPanel('entry'); };
window.toggleBoardPlayerPanel = function toggleBoardPlayerPanel() { togglePlayerPanel('board'); };

window.pickPanelPlayer = function pickPanelPlayer(which, idx) {
    const sel = _panelSel(which);
    if (!sel || !sel.options[idx]) return;
    sel.value = sel.options[idx].value;
    if (which === 'board') onBoardPlayerChange(sel); else onEntryPlayerChange(sel);
    _panelEl(which).style.display = 'none';
    renderPlayerPanel(which);
};

window.pickPanelNew = function pickPanelNew(which) {
    const sel = _panelSel(which);
    if (!sel) return;
    sel.value = '__new__';
    if (which === 'board') onBoardPlayerChange(sel); else onEntryPlayerChange(sel);
    _panelEl(which).style.display = 'none';
};

window.closeBoard = function closeBoard() {
    clearScanPhoto();
    $('boardModal').hidden = true;
};

function showBoardPasteHint() {
    const ta = $('boardTextarea');
    if (ta) ta.focus();
    let hint = document.getElementById('boardPasteHint');
    if (!hint) {
        hint = document.createElement('div');
        hint.id = 'boardPasteHint';
        hint.style.cssText = 'font-size:12px;color:var(--muted);margin-top:6px;';
        const wrap = document.querySelector('.board-textarea-wrap');
        if (wrap) wrap.appendChild(hint);
        else if (ta && ta.parentNode) ta.parentNode.appendChild(hint);
    }
    hint.textContent = 'ဒီနေရာမှာ ဖိထားပြီး Paste နှိပ်ပါ';
    hint.style.display = '';
}
function hideBoardPasteHint() {
    const hint = document.getElementById('boardPasteHint');
    if (hint) hint.style.display = 'none';
}

/* v1.0.16 (TRIAL, Pho Dec 9 08:03 "စမ်းကြည့်လို့ရလား?"): the Paste
 * button reads the clipboard through the native bridge FIRST — the
 * APK's WebView never grants navigator.clipboard.readText(), so Paste
 * always failed there (it only works in Chrome/web). Order: (a) APK
 * bridge DeviceBridge.getClipboardText (native ClipboardManager, no
 * permission), (b) navigator.clipboard.readText() (web), (c) the
 * existing long-press hint. CRITICAL: the bridge is read ONLY when the
 * user taps Paste — opening the board, opening the app, or typing must
 * NEVER pull clipboard text on its own (Pho rejected auto-insert:
 * "တန်းထည့်တော့ ဘာဖြစ်ဖြစ် Paste မချလဲ ဝင်နေတာပဲ"). A bridge string
 * (even "") is authoritative — an empty clipboard pastes nothing and
 * does NOT fall through to readText; only a missing/throwing bridge
 * falls through. */
window.pasteToBoard = async function pasteToBoard() {
    try {
        let text = null;
        if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.getClipboardText === 'function') {
            try { text = window.DeviceBridge.getClipboardText(); } catch (e) { text = null; }
        }
        if (typeof text !== 'string') {
            text = await navigator.clipboard.readText();
        }
        const ta = $('boardTextarea');
        ta.value = (ta.value ? ta.value + '\n' : '') + text;
        updateBoardPreview();
    } catch (e) {
        showBoardPasteHint();
    }
};

/** Strict per-line check: parse must succeed AND every number must be 2-digit. Never guesses. */
function boardLineOk(line) {
    let parsed = [];
    try { parsed = parseLine(line); } catch (e) { parsed = []; }
    return parsed.length > 0 && parsed.every((p) => /^\d{2}$/.test(String(p.number)));
}

const updateBoardPreview = debounce(() => {
    const text = $('boardTextarea').value;
    const box = $('boardPreview');
    if (!text.trim()) { box.hidden = true; return; }
    // v1.0.7 (Pho Dec 8 13:55–13:56): HEDGE IS REVERSED OUTPUT — when an
    // akan person is picked, every preview line + the total are marked
    // outgoing (⬆️) so hedge amounts never read like normal bets.
    const bSel = $('boardPlayer');
    const bOpt = bSel && bSel.options ? bSel.options[bSel.selectedIndex] : null;
    const isHedge = !!(bOpt && bOpt.dataset && bOpt.dataset.akan === '1');
    let html = '';
    let totCount = 0, totMoney = 0;
    for (const _g of boardLineGroups(text)) { // v27: R-line / list continuation groups
        const line = _g.text;
        const ok = boardLineOk(line);
        let extra = '';
        if (ok) {
            try {
                const parsed = parseLine(line);
                const total = parsed.reduce((s, p) => s + (Number(p.amount) || 0), 0);
                totCount += parsed.length; totMoney += total;
                extra = ` <span class="muted">(${parsed.length}) ${isHedge ? '⬆️ ' : ''}${formatMoney(total)}</span>`;
            } catch (e) {}
        }
        html += `<div class="bline ${ok ? 'ok' : 'bad'}"><span class="mk">${ok ? '✅' : '❌'}</span><span class="tx">${escHtml(line.replace(/\n/g, ' / '))}${extra}</span></div>`;
    }
    // v1.0.38: rows scroll in .brows, Total fixed below it — never over a row.
    const totalHtml = totCount ? `<div class="bline total"><span class="tx">စုစုပေါင်း: ${totCount} ကွက် · ${isHedge ? '⬆️ ' : ''}${formatMoney(totMoney)}</span></div>` : '';
    html = '<div class="brows">' + html + '</div>' + totalHtml;
    box.hidden = false;
    box.innerHTML = html;
}, 400);

/** Board save → stages into the pending entry table (then 💾 Save stores it).
 *  Strict per-line: only fully-valid lines are entered. Bad lines stay
 *  on the board for fixing — never guess-entered. */
window.clearBoard = function clearBoard() {
    const ta = $('boardTextarea');
    if (ta) ta.value = '';
    const box = $('boardPreview');
    if (box) box.hidden = true;
    clearScanPhoto();
    updateBoardPreview();
};

window.saveBoard = async function saveBoard() {
    if (boardSaveInFlight || saveInFlight) return;
    boardSaveInFlight = true;
    try { return await saveBoardDirect(); } finally { boardSaveInFlight = false; }
};
async function saveBoardDirect() {
    saveInFlight = true;
    let lkB = { locked: false };
    try { lkB = await isAgentSessionLocked(currentSessionId); } catch (e) { /* save gate enforces */ }
    if (lkB.locked) { saveInFlight = false; showToast('🔒 ' + lkB.reason + ' — တင် မရပါ'); return; }
    const ta = $('boardTextarea');
    const text = ta.value;
    if (!text.trim()) { saveInFlight = false; showToast('စာရွက် လွတ်နေတယ်'); return; }
    if (!currentSessionId) { saveInFlight = false; showToast('⚠️ Session မရှိသေးပါ'); return; }
    const sessCheckB = await db.get('sessions', currentSessionId).catch(() => null);
    if (!sessCheckB) { saveInFlight = false; showToast('⚠️ Session မတွေ့ပါ — ပြန်ရွေးပါ'); currentSessionId = null; try { localStorage.removeItem(LS_SESSION); } catch (e) {} await refreshSession(); return; }

    try {
        const playerName = $('boardPlayer').value || null;
        if (playerName === '__new__') { saveInFlight = false; showToast('❌ လူသစ် နာမည် အရင် ထည့်ပါ'); return; }
        if (!playerName) { saveInFlight = false; showToast('❌ အမည် ရွေးပါ (မရွေးရင် တင်မရ)'); return; }
        const okItems = [];
        const badLines = [];
        for (const _g of boardLineGroups(text)) { // v27 groups
            const line = _g.text;
            if (!boardLineOk(line)) { badLines.push(line); continue; }
            let parsed = [];
            try { parsed = parseLine(line); } catch (e) { parsed = []; }
            const isF = lineHasFormula(line);
            for (const p of parsed) okItems.push({ ...p, _fromFormula: isF, formula_text: line.trim() });
        }
        if (!okItems.length) {
            showToast('❌ ဝင်မယ့် လိုင်း မရှိပါ');
            saveInFlight = false;
            return;
        }
        const blockedSetB = new Set(await getAgentBlocked(currentSessionId));
        const hotB = await getMyHotRule();
        const blockedHitB = [];
        const overHitB = [];
        const allowedBoard = okItems.filter((it) => {
            const nn = String(it.number).padStart(2, '0');
            if (it._fromFormula) return true;
            if (!blockedSetB.has(nn)) return true;
            if (hotB.open && (hotB.cap === 0 || (Number(it.amount) || 0) <= hotB.cap)) return true;
            if (hotB.open) overHitB.push(nn); else blockedHitB.push(nn);
            return false;
        });
        if (!allowedBoard.length) { saveInFlight = false; showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ'); return; }
        // Hedge direction follows the picked person (same as typed entry).
        const rTypeB = await personRecordType(playerName);
        // Pho Dec 15: ONE board — save DIRECTLY under board-picked person;
        // prior keyboard-staged rows preserved, not swept into this save.
        const priorPending = pendingEntries;
        pendingEntries = [];
        allowedBoard.forEach((it) => {
            addPendingUnique(playerName, it.number, it.amount, it._fromFormula, it.formula_text, it.line_idx, rTypeB);
        });
        saveInFlight = false; // final save owns the guard from here
        const directOk = await window.savePendingBatch();
        pendingEntries = priorPending;
        await renderEntryTable();
        if (!directOk) return; // board text untouched — retry Save here
        const blkPartsB = [];
        if (blockedHitB.length) blkPartsB.push([...new Set(blockedHitB)].join(',') + ' ပိတ်');
        if (overHitB.length) blkPartsB.push([...new Set(overHitB)].join(',') + ' တကွက် ' + formatMoney(hotB.cap) + ' ကျော်');
        const blkMsgB = blkPartsB.length ? ' (🚫 ' + blkPartsB.join(' · ') + ')' : '';
        if (badLines.length) {
            // Keep bad lines on the board for fixing; keep modal open.
            ta.value = badLines.join('\n');
            updateBoardPreview();
            showToast('✅ သိမ်းပြီး' + (rTypeB === 'akan' ? ' (⬆️ အထွက်)' : '') + ' · ❌ ' + badLines.length + ' လိုင်း ကျန် — ပြင်ပြီး Save ပြန်နှိပ်' + blkMsgB);
        } else {
            ta.value = '';
            closeBoard();
            if (blkMsgB) showToast('✅ သိမ်းပြီး' + blkMsgB);
        }
    } catch (e) {
        console.error('[agent-offline] saveBoard failed', e);
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    } finally {
        saveInFlight = false;
    }
};

/* ================= Settings ================= */

window.openSettings = async function openSettings() {
    const nm = document.getElementById('settingsAgentName');
    if (nm) nm.textContent = agentName || '—';
    const sv = document.getElementById('settingsAppVersion');
    if (sv) sv.textContent = 'v' + APP_VERSION;
    $('settingsModal').hidden = false;
    await refreshWinSection();
};

window.closeSettings = function closeSettings() {
    $('settingsModal').hidden = true;
};

/* ================= Daily (တနေ့စာ) ================= */

const BURMESE_DAYS = ['တနင်္ဂနွေ', 'တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ', 'စနေ'];

function pad2(n) { return String(n).padStart(2, '0'); }

function dateKey(ts) {
    let d;
    if (typeof ts === 'string' && isNaN(Number(ts))) {
        d = new Date(ts);
    } else {
        d = new Date(Number(ts) || 0);
    }
    if (isNaN(d.getTime())) d = new Date(0);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

// Session-date attribution (parity port Nov 3): a record belongs to its
// SESSION's day, not its created day — evening entries into next
// morning's session land on the session's day, matching Master/Offline.
// A record whose session is unknown/missing returns null and is excluded
// from Daily/Weekly totals, never summed back in.
function sessDateISO(s) {
    if (!s || !s.date) return null;
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(s.date).trim());
    if (!m) return null;
    return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
}
function recordDateKey(r, sessById) {
    const s = r && r.session ? sessById.get(r.session) : null;
    const iso = s ? sessDateISO(s) : null;
    return iso;
}

function toISODate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

window.renderDaily = async function renderDaily() {
    const playerSel = $('dailyPlayer');
    const content = $('dailyContent');
    // v1.0.66: daily follows the home-card selected date (both AM+PM).
    const _curSess = currentSessionId ? await db.get('sessions', currentSessionId).catch(() => null) : null;
    const key = (_curSess && sessDateISO(_curSess)) || toISODate(new Date());

    const [players, allRecs, sessions] = await Promise.all([getPlayers().catch(() => []), getAgentRecords(), getAgentSessions().catch(() => [])]);
    const sessById = new Map((sessions || []).map((s) => [s.id, s]));
    const prevVal = playerSel.value;
    let pHtml = '<option value="__all">-- အားလုံး --</option>';
    pHtml += players.map((p) => '<option value="' + escHtml(p.name) + '"' + (isAkanPerson(p) ? ' data-akan="1" style="color:#fb923c"' : '') + '>' + escHtml(personOptionLabel(p)) + '</option>').join('');
    playerSel.innerHTML = pHtml;
    if (prevVal && Array.from(playerSel.options).some((o) => o.value === prevVal)) {
        playerSel.value = prevVal;
    }
    paintPersonSelect(playerSel);

    let recs = allRecs.filter((r) => { const k = recordDateKey(r, sessById); return k !== null && k === key; });
    // v1.0.10 (Pho Dec 8 16:00 — "ကိုဦး ၁ ယောက်ပဲစာရင်းဝင်တယ်"): hedge
    // (akan) rows ARE in the sheet — signed (money OUT is negative, like
    // the people list) and purple. The old bettor-only filter hid them.
    const selPlayer = playerSel.value;
    if (selPlayer !== '__all') {
        recs = recs.filter((r) => (r.player_name || '') === selPlayer);
    }
    try {
        content.innerHTML = await renderDailyTable(recs, key);
    } catch (e) {
        showToast('❌ စာရင်း ဖတ်မရပါ');
    }
};

/**
 * Daily summary table: grouped by session (AM/PM), rows = Name | တက်ငွေ | အပေါက်
 */
async function renderDailyTable(recs, dateKeyStr) {
    if (!recs.length) return '<div class="empty-state">ဒီနေ့ စာရင်း မရှိပါ</div>';

    const [players, sessions] = await Promise.all([getPlayers().catch(() => []), getAgentSessions().catch(() => [])]);
    const playerInfo = {};
    players.forEach((p) => {
        playerInfo[p.name || ''] = {
            commission: Number(p.commission) || 0,
            multiplier: Number(p.multiplier) || 80
        };
    });
    const getInfo = (name) => playerInfo[name || ''] || { commission: 0, multiplier: 80 };
    // v1.0.10: hedge (akan) persons, for signed rows + purple names.
    const playerIsAkan = {};
    players.forEach((p) => { playerIsAkan[p.name || ''] = isAkanPerson(p); });

    const sessName = (id) => (sessions.find((s) => s.id === id) || {}).name || '';

    const sessIds = [...new Set(recs.map((r) => r.session).filter(Boolean))];
    const winLists = await Promise.all(sessIds.map((sid) => _getWins(sid).catch(() => [])));
    const winBySess = {};
    sessIds.forEach((sid, i) => {
        const _nw = newestWinNum(winLists[i]);
        winBySess[sid] = _nw ? new Set([_nw]) : new Set();
    });

    const bySess = {};
    const sessOrder = [];
    recs.forEach((r) => {
        const sid = r.session || '__nosess';
        if (!bySess[sid]) { bySess[sid] = []; sessOrder.push(sid); }
        bySess[sid].push(r);
    });

    let html = '';
    for (const sid of sessOrder) {
        const sRecs = bySess[sid];
        const sName = sessName(sid);
        const winNums = winBySess[sid] || new Set();

        const byPlayer = {};
        const pOrder = [];
        sRecs.forEach((r) => {
            const k = r.player_name || '';
            if (!byPlayer[k]) { byPlayer[k] = []; pOrder.push(k); }
            byPlayer[k].push(r);
        });
        // v1.0.12 (Pho Dec 8 19:20 — "အကန်အောက်ဆုံး"): hedge rows ALWAYS
        // at the bottom of the summary (stable sort — bettors keep their
        // first-seen relative order, hedges keep theirs).
        pOrder.sort((a, b) => (playerIsAkan[a] ? 1 : 0) - (playerIsAkan[b] ? 1 : 0));

        html += '<div class="day-section"><div class="day-head"><span>📅 ' + escHtml(sName || dateKeyStr) + '</span></div>';
        html += '<table class="v-table"><thead><tr><th>အမည်</th><th>တက်ငွေ</th><th>အပေါက်</th><th>ကျန်</th></tr></thead><tbody>';

        let sessBet = 0, sessWin = 0, sessNet = 0;
        for (const k of pOrder) {
            const pRecs = byPlayer[k];
            const info = getInfo(k);
            // v1.0.10 (Pho Dec 8 16:00): hedge rows are SIGNED — money OUT
            // is negative, like the people list — and the name is purple.
            const sgn = playerIsAkan[k] ? -1 : 1;
            const bet = sgn * pRecs.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            const win = sgn * pRecs
                .filter((r) => winNums.has(String(r.number).padStart(2, '0')))
                .reduce((s, r) => s + (Number(r.amount) || 0), 0);
            // ကျန် = bet×(1−commission%) − win×payout (Weekly netAmt logic)
            const net = bet * (1 - info.commission / 100) - win * info.multiplier;
            sessBet += bet;
            sessWin += win;
            sessNet += net;
            // v1.0.12 (Pho Dec 8 19:15): summary rows show the NAME ONLY —
            // no (အကန်) suffix (the orange color already distinguishes a
            // hedge row); name is one line with ellipsis; amounts never
            // break mid-number (sum-amt = nowrap).
            const nameCell = playerIsAkan[k]
                ? '<td><span class="sum-name" style="color:#fb923c">' + escHtml(playerLabel(k)) + '</span></td>'
                : '<td><span class="sum-name">' + escHtml(playerLabel(k)) + '</span></td>';
            html += '<tr>' + nameCell + '<td class="sum-amt">' + formatMoney(bet) + '</td><td class="sum-amt">' + formatMoney(win) + '</td><td class="sum-amt" style="color:' + (net >= 0 ? '#22c55e' : '#ef4444') + '">' + formatMoney(net) + '</td></tr>';
        }
        html += '</tbody><tfoot><tr><td>Total</td><td class="sum-amt">' + formatMoney(sessBet) + '</td><td class="sum-amt">' + formatMoney(sessWin) + '</td><td class="sum-amt">' + formatMoney(sessNet) + '</td></tr></tfoot></table>';
        html += '</div>';
    }
    return html;
}

/* ================= Weekly (တပတ်စာ) ================= */

let weekOffset = 0; // 0 = this week, -1 = last week, +1 = next week

window.changeWeek = function changeWeek(d) {
    weekOffset = (d === 0) ? 0 : weekOffset + d;
    renderWeekly();
};

window.renderWeekly = async function renderWeekly() {
    const label = $('weekLabel');
    const content = $('weeklyContent');

    const base = new Date();
    base.setDate(base.getDate() + weekOffset * 7);
    const monday = getWeekMonday(base);
    // v1.0.12 (Pho Dec 8 19:34 — "တပတ်စာမှာဒီအချုပ်လုပ်ပေးပါ"): the
    // weekly view is the MASTER-style day table (live 2D Offline Master
    // v24 renderWeekly, read from 2dapp.23ledger.com/offline/app.js):
    // one row per person, one column per session Mon AM -> Fri PM, each
    // cell "bet / win" for that session exactly as Master computes it,
    // plus a Total column. The old totals-only per-day table is replaced;
    // the Daily summary stays as-is. Hedge rows last, name only, orange
    // names, amounts never wrap (the wtable CSS is nowrap throughout).
    // NOT mirrored: Master's long-press cell override (woverride_
    // settings) — the Agent app has no override store and Pho did not
    // ask for it; cells are read-only here.
    const dayISOs = [];
    for (let i = 0; i < 5; i++) {
        const d = new Date(monday);
        d.setDate(d.getDate() + i);
        dayISOs.push(toISODate(d));
    }
    const friday = new Date(monday);
    friday.setDate(friday.getDate() + 4);
    label.textContent = formatDateStr(monday) + ' – ' + formatDateStr(friday);

    const [recsAll, players, sessions] = await Promise.all([getAgentRecords(), getPlayers().catch(() => []), getAgentSessions().catch(() => [])]);
    const sessById = new Map((sessions || []).map((s) => [s.id, s]));
    const playerInfo = {};
    players.forEach((p) => {
        playerInfo[p.name || ''] = {
            commission: Number(p.commission) || 0,
            multiplier: Number(p.multiplier) || 80
        };
    });
    const getInfo = (name) => playerInfo[name || ''] || { commission: 0, multiplier: 80 };
    const playerIsAkan = {};
    players.forEach((p) => { playerIsAkan[p.name || ''] = isAkanPerson(p); });

    const sessIds = [...new Set(recsAll.map((r) => r.session).filter(Boolean))];
    const winLists = await Promise.all(sessIds.map((sid) => _getWins(sid).catch(() => [])));
    const winBySess = {};
    sessIds.forEach((sid, i) => {
        const _nw = newestWinNum(winLists[i]);
        winBySess[sid] = _nw ? new Set([_nw]) : new Set();
    });

    // Aggregate per person per (day, am/pm) — Master shape:
    // perDay[5] -> { am: {bet, win, has}, pm: {...} }
    const agg = {};
    const rowOrder = [];
    const blankCell = () => ({ bet: 0, win: 0, has: false });
    for (const r of recsAll) {
        const sess = r && r.session ? sessById.get(r.session) : null;
        if (!sess) continue;
        const iso = sessDateISO(sess);
        const dayIdx = iso ? dayISOs.indexOf(iso) : -1;
        if (dayIdx < 0) continue; // not in this Mon-Fri week
        const isAM = (sess.timeType || '') === 'မနက်ပိုင်း';
        const k = r.player_name || '';
        const isAkan = !!playerIsAkan[k];
        if (!agg[k]) {
            agg[k] = { isAkan, label: playerLabel(k), perDay: [0, 1, 2, 3, 4].map(() => ({ am: blankCell(), pm: blankCell() })) };
            rowOrder.push(k);
        }
        const d = isAM ? agg[k].perDay[dayIdx].am : agg[k].perDay[dayIdx].pm;
        const amt = Number(r.amount) || 0;
        if (amt !== 0) d.has = true;
        d.bet += isAkan ? -amt : amt;
        const winNums = winBySess[r.session] || new Set();
        if (winNums.has(String(r.number).padStart(2, '0'))) {
            d.win += amt;
            d.has = true;
        }
    }

    if (!rowOrder.length) {
        content.innerHTML = '<div class="empty-state">စာရင်း မရှိပါ</div>';
        return;
    }

    // Compute nets; dayTotals[5] = {am, pm} nets — Master formula:
    // commAmt = round(bet x comm%) on the SIGNED bet; net = bet - commAmt
    // - winDeduct (bettor) / + winDeduct (hedge). Same as the Agent Daily
    // formula except Master rounds the commission per cell (at most a
    // 1-kyat difference from the Daily's unrounded figure).
    const dayTotals = [0, 1, 2, 3, 4].map(() => ({ am: 0, pm: 0 }));
    let grandTotal = 0;
    const rows = rowOrder.map((k) => {
        const e = agg[k];
        const info = getInfo(k);
        const cells = [];
        let rowTotal = 0;
        for (let i = 0; i < 5; i++) {
            for (const kk of ['am', 'pm']) {
                const d = e.perDay[i][kk];
                if (!d.has) { cells.push(null); continue; }
                const commAmt = Math.round(d.bet * info.commission / 100);
                const winDeduct = d.win * info.multiplier;
                const net = e.isAkan ? d.bet - commAmt + winDeduct : d.bet - commAmt - winDeduct;
                cells.push({ bet: d.bet, win: d.win, net });
                rowTotal += net;
                dayTotals[i][kk] += net;
            }
        }
        grandTotal += rowTotal;
        return { e, cells, rowTotal };
    });

    // Hedge rows ALWAYS at the bottom (Pho Dec 8 13:17 + Dec 8 19:20).
    rows.sort((a, b) => (a.e.isAkan ? 1 : 0) - (b.e.isAkan ? 1 : 0));

    const signMoney = (n) => {
        const v = Math.round(n * 10) / 10;
        const cls = v < 0 ? 'wneg' : (v > 0 ? 'wpos' : '');
        return '<span class="' + cls + '">' + (v < 0 ? '−' : '+') + formatMoney(Math.abs(v)) + '</span>';
    };
    const MM_DAY = ['တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ'];
    let html = '<table class="wtable"><tr><th>အမည်</th>';
    for (let i = 0; i < 5; i++) {
        html += '<th>' + MM_DAY[i] + ' နံနက်<br><span style="font-size:11px">' + signMoney(dayTotals[i].am) + '</span></th>';
        html += '<th>' + MM_DAY[i] + ' ညနေ<br><span style="font-size:11px">' + signMoney(dayTotals[i].pm) + '</span></th>';
    }
    html += '<th>Total<br><span style="font-size:11px">' + signMoney(grandTotal) + '</span></th></tr>';

    rows.forEach((r) => {
        const nameCell = r.e.isAkan
            ? '<td><span class="w-akan-name">' + escHtml(r.e.label) + '</span></td>'
            : '<td><b>' + escHtml(r.e.label) + '</b></td>';
        html += '<tr>' + nameCell;
        r.cells.forEach((c) => {
            html += c ? '<td>' + formatMoney(c.bet) + ' / ' + formatMoney(c.win) + '</td>' : '<td class="muted">-</td>';
        });
        html += '<td><b>' + signMoney(r.rowTotal) + '</b></td></tr>';
    });
    html += '</table>';
    content.innerHTML = html;
};

/* ================= BIG-SMALL LEDGER (ကြီးငယ် လည်ဂျာ) ================= */
// Pho Dec 8: ကြီးငယ် = the big-small ledger. Copy/share exactly like the
// paper sheet to send to the bookie (ဒိုင်) via message — the whole sheet
// lists EVERYTHING in the app for the selected session (all numbers with
// money; no-money cells excluded), "App ရှိသမျှ ဟာတွေ ချရေးထားတာ
// ဒိုင်ပြန်တင်ဖို့".
// Top row (v1.0.7, Pho Dec 8 13:11 annotated screenshot): [‹ ပင်မ | Date |
// အစောင်ခွဲ | ကြီးငယ်/လည်ဂျာ] — the h2 title is gone; NO Session dropdown
// and NO split/divide rows in the body anymore.
//   • Date: tap → session picker panel (same sessions as the old dropdown).
//   • အစောင်ခွဲ: tap → choose entries-per-sheet 10 / 20 / 30 (15 is gone,
//     30 is new — Pho Dec 8 13:14); choosing N chunks the DISPLAYED list
//     into sheets of N entries, with the sheet nav + per-sheet copy/share.
//   • ကြီးငယ်/လည်ဂျာ: tap-to-select SORT (Pho Dec 8 13:15–13:16). The
//     button shows the CURRENT order name; tapping switches to the other
//     order AND returns to the whole sheet (Pho Dec 8 13:14 "tapping
//     ကြီးငယ် any time returns to it"). Default = လည်ဂျာ.
//       – လည်ဂျာ order: numbers ascending 00→99 (v1.0.5 အစဥ်လိုက်).
//       – ကြီးငယ် order: biggest amount first ("ငွေအများဆုံး အရင်"),
//         ties broken by number ascending 00→99.
//   • Divide REMOVED ENTIRELY in v1.0.7 (Pho Dec 8 13:14: the divide
//     implementation was wrong, don't include it). No divide state,
//     toggle, pills, or column.
// The big-small ledger is computed from this session's records: rows are
// per-number totals (00–99); cells with NO money (total 0) are excluded,
// not shown (v1.0.5, Pho Dec 8 12:26). This list is the main view, always
// shown. One sheet = one group of N rows; each row shows number + amount.

let bsSplit = 20;          // entries per sheet in split view (10 / 20 / 30)
let bsWhole = true;        // whole-sheet view (default) — one sheet, no chunking
let bsOrder = 'ledger';    // 'ledger' = number asc 00→99 (default);
                           // 'bigsmall' = amount desc, ties number asc
let bsSessionId = null;    // session shown on the big-small screen

/** Hide the Date / split picker panels (called on any big-small action). */
function hideBsPanels() {
    const s = $('bsSplitPanel');
    if (s) s.hidden = true;
}

window.setBsSplit = function setBsSplit(n) {
    const v = [10, 20, 30].includes(Number(n)) ? Number(n) : 20;
    bsSplit = v;
    bsWhole = false;   // choosing a size switches to the split view
    hideBsPanels();
    renderBigSmall();
};

/** Tap the ကြီးငယ်/လည်ဂျာ button: switch sort order AND return to the
 *  whole sheet. The button label shows the CURRENT order name. */
window.toggleBsSort = function toggleBsSort() {
    bsOrder = (bsOrder === 'ledger') ? 'bigsmall' : 'ledger';
    bsWhole = true;
    hideBsPanels();
    renderBigSmall();
};



window.toggleBsSplitPanel = function toggleBsSplitPanel() {
    const s = $('bsSplitPanel');
    if (!s) return;
    s.hidden = !s.hidden;
};



/** Current big-small session (harness/debug helper). */
window.getBsSessionId = function getBsSessionId() { return bsSessionId; };


/** v1.0.66: Limit beside ကြီးငယ် title, live per digit (Master Offline
 *  canon; blank = 0 = unlimited). Saves on the shown session. */
window.setBsLimit = async function setBsLimit() {
    const inp = $('bsLimitInput');
    if (!inp || !bsSessionId) return;
    const v = Math.max(0, Math.floor(Number(String(inp.value || '').trim()) || 0));
    try {
        const s = await db.get('sessions', bsSessionId);
        if (s && sessionLimit(s) !== v) await db.put('sessions', Object.assign({}, s, { limit: v }));
    } catch (e) { console.error('bs limit save', e); }
    renderBigSmall();
};

window.renderBigSmall = async function renderBigSmall() {
    const content = $('bsContent');
    const sessions = await getAgentSessions();
    // Session (v1.0.10, Pho Dec 8 15:50): follow the WORKING session
    // (currentSessionId) unless the user tapped a session chip in THIS
    // screen's Date panel. The old "keep the first-picked session
    // forever" stuck on AM after the entry switch to PM, so the sheet
    // showed the wrong session's numbers.
    bsSessionId = currentSessionId; // v1.0.66 home-card date only
    // Pho Dec 30: အစောင်ခွဲ + လည်ဂျာ(sort) top buttons removed entirely.
    if (!bsSessionId) {
        content.innerHTML = '<div class="empty-state">Session မရှိသေးပါ</div>';
        return;
    }
    const sessId = bsSessionId;
    // v1.0.10 (Pho Dec 8 15:50 — "ကြီးငယ်တွေစာရင်းမနှုတ်ဘူး"): the sheet
    // shows the NET per number (bettor − hedge), then the Limite
    // deduction — the same rule as the 2D ledger. A number that nets to 0
    // is excluded (it carries nothing to send). The old bettor-only
    // filter is gone: it showed the GROSS and never subtracted the hedge.
    const recs = await getSessionRecords(sessId);
    const bsLimit = sessionLimit(sessions.find((s) => s.id === sessId) || null);
    const perNum = {};
    recs.forEach((r) => {
        const n = String(r.number || '').padStart(2, '0');
        if (!perNum[n]) perNum[n] = { gross: 0, hedge: 0 };
        if ((r.record_type || 'pos') === 'akan') perNum[n].hedge += Number(r.amount) || 0;
        else perNum[n].gross += Number(r.amount) || 0;
    });
    // v1.0.66 (Pho Dec 30 2026 "၂ခြမ်းခွဲတဲ့ပုံစံ"): two panes like
    // Master ကြီးငယ် — လည်ဂျာ capped at Limit | အကျွံ excess.
    // net = bettor - akan (already-hedged never added back). Limit 0 =
    // unlimited (Agent canon): လည်ဂျာ shows full net, အကျွံ empty.
    // Always All; no per-person view.
    const netRows = Object.keys(perNum)
        .map((n) => ({ number: n, net: perNum[n].gross - perNum[n].hedge }))
        .filter((t) => t.net > 0);
    const limInp = $('bsLimitInput');
    if (limInp && document.activeElement !== limInp) limInp.value = bsLimit || '';
    if (!netRows.length) {
        content.innerHTML = '<div class="empty-state">စာရင်း မရှိသေးပါ</div>';
        return;
    }
    const ledgerRows = netRows.map((t) => ({ number: t.number, amount: bsLimit > 0 ? Math.min(t.net, bsLimit) : t.net })).filter((t) => t.amount > 0);
    const overRows = bsLimit > 0 ? netRows.map((t) => ({ number: t.number, amount: Math.max(0, t.net - bsLimit) })).filter((t) => t.amount > 0) : [];
    const sortRows = (rows) => bsOrder === 'bigsmall'
        ? rows.sort((a, b) => (b.amount - a.amount) || (Number(a.number) - Number(b.number)))
        : rows.sort((a, b) => Number(a.number) - Number(b.number));
    sortRows(ledgerRows); sortRows(overRows);
    const sessName = (sessions.find((s) => s.id === sessId) || {}).name || 'Session';
    const paneHtml = (pane, title, rows) => {
        const sheets = bsWhole ? [rows] : [];
        if (!bsWhole) for (let i = 0; i < rows.length; i += bsSplit) sheets.push(rows.slice(i, i + bsSplit));
        if (!rows.length) sheets.length = 0;
        let h = '<div class="bs-pane bs-pane-' + pane + '"><div class="bs-pane-head">' + title + '</div>';
        if (!rows.length) h += '<div class="bs-pane-empty">စာရင်း မရှိသေးပါ</div>';
        sheets.forEach((srows, idx) => {
            // Pho Dec 30 marked: sheet-head date line removed entirely.
            h += '<div class="bs-sheet" data-pane="' + pane + '" data-sheet="' + (idx + 1) + '">' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                srows.map((t) => '<tr><td>' + escHtml(t.number) + '</td><td>' + formatMoney(t.amount) + '</td></tr>').join('') +
                '</tbody></table></div>'; // Pho Dec 30: inner Total removed, bottom pane Total only
        });
        const paneTotal = rows.reduce((s, t) => s + t.amount, 0);
        // Pho Dec 30: 'အကွက်က တက်ငွေကို လီမစ်နဲ့စားတဲ့အကွက်လေ' —
        // kwet = pane total money ÷ Limit (floor, Master canon); Limit 0 = 0.
        const kwet = bsLimit > 0 ? Math.floor(paneTotal / bsLimit) : 0;
        h += '<div class="voucher-total"><span>Total · ' + kwet + ' ကွက်</span><b>' + formatMoney(paneTotal) + '</b></div>';
        // Pho Dec 30: 'ကူးမယ် မျှမယ် အောက်ဆုံးမှာ တတန်းထဲ' — Copy+Share
        // side by side in ONE row at the very bottom of each pane.
        if (rows.length) h += '<div class="bs-sheet-actions">' +
            '<button class="btn-action" onclick="copyBsSheet(1,\'' + pane + '\')">📋 ကူးမယ်</button>' +
            '<button class="btn-action" onclick="shareBsSheet(1,\'' + pane + '\')">↗️ မျှဝေမယ်</button></div>';
        h += '</div>';
        return h;
    };
    content.innerHTML = '<div class="bs-panes">' +
        paneHtml('ledger', 'လည်ဂျာ', ledgerRows) +
        paneHtml('over', 'အကျွံ', overRows) + '</div>';
};

/** Plain text of one sheet, exactly like the paper sheet — for copy/share
 *  to the bookie (ဒိုင်) via message. */
function buildBsSheetText(sheetIdx, pane) {
    const sheet = document.querySelector('.bs-sheet[data-pane="' + (pane || 'ledger') + '"][data-sheet="' + sheetIdx + '"]');
    if (!sheet) return '';
    const rows = Array.from(sheet.querySelectorAll('tbody tr')).map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim());
        // v1.0.7 (Pho Dec 8 13:45): copy format is "NN = AMOUNT" — no
        // commas, '=' is the amount marker, one entry per line, so pasting
        // the copy back parses cleanly. Amounts are the post-Limite
        // displayed amounts (the table cells already hold them).
        return cells[0] + ' = ' + (cells[1] || '').replace(/,/g, '');
    });
    const head = sheet.querySelector('.bs-sheet-head');
    const footTotal = rows.reduce((sum, r) => sum + (Number(String(r.split(' = ')[1] || '').replace(/,/g, '')) || 0), 0);
    const lines = [head ? head.textContent.trim() : 'အစောင် ' + sheetIdx];
    lines.push(...rows);
    if (footTotal) lines.push('Total = ' + footTotal);
    return lines.join('\n');
}

window.copyBsSheet = async function copyBsSheet(sheetIdx, pane) {
    const text = buildBsSheetText(sheetIdx, pane);
    if (!text) { showToast('အစောင် မရှိပါ'); return; }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ အစောင် ' + sheetIdx + ' ကူးပြီးပြီ' : '❌ ကူးမရပါ');
};

/* v1.0.68 (Pho Dec 30: 'မျှဝေမယ် viberပို့ အကန်နှုတ်' / 'အကျွံသတ်သတ်
   လည်ဂျာ သတ်သတ်ပဲ Viberပို့ရင် ပြန်လာရင် နှုတ်မလား? နံမည်ရွေးOk'):
   each pane shares on its own. မျှဝေမယ် → pick a name (akan orange,
   bottom of list) → OK → that pane's text goes to Viber (native
   Viber-targeted intent in the APK, system share fallback) → on return
   to the app ask 'နှုတ်မလား?' → OK records akan deduct rows for the
   chosen name with exactly the sent numbers/amounts; cancel deducts
   nothing. ကူးမယ် (Copy) is unchanged and never deducts.
   One prompt per share: the pending share is cleared BEFORE deducting,
   so a second return/focus can never double-deduct. Pending survives
   in localStorage if the app is killed while in Viber. */
let bsPendingShare = null;
try { bsPendingShare = JSON.parse(localStorage.getItem('a2d_bs_pending_share') || 'null'); } catch (e) { bsPendingShare = null; }
function bsSavePending() {
    try {
        if (bsPendingShare) localStorage.setItem('a2d_bs_pending_share', JSON.stringify(bsPendingShare));
        else localStorage.removeItem('a2d_bs_pending_share');
    } catch (e) { /* storage full/blocked — in-memory pending still works */ }
}
window.getBsPendingShare = function getBsPendingShare() { return bsPendingShare; };

function buildBsSheetRows(sheetIdx, pane) {
    const sheet = document.querySelector('.bs-sheet[data-pane="' + (pane || 'ledger') + '"][data-sheet="' + sheetIdx + '"]');
    if (!sheet) return [];
    return Array.from(sheet.querySelectorAll('tbody tr')).map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim());
        return { number: String(cells[0] || '').padStart(2, '0'), amount: Number(String(cells[1] || '').replace(/,/g, '')) || 0 };
    }).filter((r) => r.amount > 0);
}

function bsShareModal(html) {
    let m = document.getElementById('bsShareModal');
    if (!m) { m = document.createElement('div'); m.id = 'bsShareModal'; m.className = 'bs-share-modal'; document.body.appendChild(m); }
    m.innerHTML = html; m.hidden = false;
    return m;
}
function bsCloseShareModal() { const m = document.getElementById('bsShareModal'); if (m) { m.hidden = true; m.innerHTML = ''; } }
window.bsCloseShareModal = bsCloseShareModal;

window.shareBsSheet = async function shareBsSheet(sheetIdx, pane) {
    pane = pane || 'ledger';
    const rows = buildBsSheetRows(sheetIdx, pane);
    const text = buildBsSheetText(sheetIdx, pane);
    if (!rows.length || !text) { showToast('အစောင် မရှိပါ'); return; }
    if (bsPendingShare) { showToast('⚠️ အရင်ပို့ထားတာ နှုတ်/မနှုတ် အရင်ဖြေပါ'); bsMaybePromptDeduct(); return; }
    const players = await getPlayers(); // akan already sorted to the bottom
    if (!players.length) { showToast('❌ လူစာရင်းမှာ အကန်အရင်ထည့်ပါ'); return; }
    const total = rows.reduce((s, r) => s + r.amount, 0);
    const paneTitle = pane === 'over' ? 'အကျွံ' : 'လည်ဂျာ';
    let picked = '';
    const m = bsShareModal(
        '<div class="bs-share-box"><div class="bs-share-title">နံမည်ရွေးပါ · ' + paneTitle + ' · ' + formatMoney(total) + '</div>' +
        '<div class="bs-share-list">' + players.map((p) =>
            '<button type="button" class="bs-share-name' + (isAkanPerson(p) ? ' akan' : '') + '" data-name="' + escHtml(p.name) + '">' +
            escHtml(personOptionLabel(p)) + '</button>').join('') + '</div>' +
        '<div class="bs-share-btns"><button type="button" class="btn-action" id="bsShareCancel">မပို့ဘူး</button>' +
        '<button type="button" class="btn-action bs-share-ok" id="bsShareOk" disabled>OK · Viber ပို့မယ်</button></div></div>');
    m.querySelectorAll('.bs-share-name').forEach((b) => b.addEventListener('click', () => {
        picked = b.dataset.name || '';
        m.querySelectorAll('.bs-share-name').forEach((x) => x.classList.toggle('picked', x === b));
        const ok = document.getElementById('bsShareOk'); if (ok) ok.disabled = !picked;
    }));
    const cancel = document.getElementById('bsShareCancel');
    if (cancel) cancel.addEventListener('click', bsCloseShareModal);
    const okBtn = document.getElementById('bsShareOk');
    if (okBtn) okBtn.addEventListener('click', async () => {
        if (!picked || bsPendingShare) return;
        bsPendingShare = { pane, name: picked, rows, total, sessionId: bsSessionId || currentSessionId, awaitingReturn: true, prompted: false, ts: Date.now() };
        bsSavePending();
        bsCloseShareModal();
        // Viber first (APK bridge targets com.viber.voip); any failure or
        // web → the existing system share. Either way the return prompt
        // fires when the user is back in the app.
        let sent = false;
        if (window.DeviceBridge && typeof window.DeviceBridge.shareTextToViber === 'function') {
            try { sent = !!window.DeviceBridge.shareTextToViber(text); } catch (e) { sent = false; }
        }
        if (!sent) {
            const r = await shareTextBest(text, '📄 ကြီးငယ် ' + paneTitle);
            // Web Share resolves only after its sheet closes = user is back.
            // Bridge chooser / copy: prompt on visibility return (copy = now).
            if (r === 'web' || r === 'cancelled' || r === 'copy') bsMaybePromptDeduct();
        }
    });
};

/** On return to the app: ask once 'နှုတ်မလား?' for the pending share. */
function bsMaybePromptDeduct() {
    const p = bsPendingShare;
    if (!p || !p.awaitingReturn || p.prompted) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    p.prompted = true; bsSavePending();
    const paneTitle = p.pane === 'over' ? 'အကျွံ' : 'လည်ဂျာ';
    const m = bsShareModal(
        '<div class="bs-share-box"><div class="bs-share-title">' + escHtml(p.name) + ' ကို ' + paneTitle + ' ' + formatMoney(p.total) + ' ပို့ပြီးပြီ</div>' +
        '<div class="bs-share-q">နှုတ်မလား?</div>' +
        '<div class="bs-share-btns"><button type="button" class="btn-action" id="bsDeductNo">မနှုတ်ဘူး</button>' +
        '<button type="button" class="btn-action bs-share-ok" id="bsDeductYes">နှုတ်မယ်</button></div></div>');
    const no = document.getElementById('bsDeductNo');
    if (no) no.addEventListener('click', () => { bsPendingShare = null; bsSavePending(); bsCloseShareModal(); showToast('မနှုတ်ပါ'); });
    const yes = document.getElementById('bsDeductYes');
    if (yes) yes.addEventListener('click', async () => {
        const pend = bsPendingShare;
        bsPendingShare = null; bsSavePending(); bsCloseShareModal(); // clear first: never double-deduct
        if (pend) await bsRecordAkanDeduct(pend);
    });
}
window.bsMaybePromptDeduct = bsMaybePromptDeduct;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(bsMaybePromptDeduct, 350); });
window.addEventListener('focus', () => setTimeout(bsMaybePromptDeduct, 350));
window.addEventListener('pageshow', () => setTimeout(bsMaybePromptDeduct, 350));
// App was killed while in Viber → pending restored above; ask on load.
if (bsPendingShare && bsPendingShare.awaitingReturn && !bsPendingShare.prompted) setTimeout(bsMaybePromptDeduct, 1200);

/** Record the deduct: akan rows for the chosen name, sent amounts. */
async function bsRecordAkanDeduct(p) {
    try {
        const lk = await isAgentSessionLocked(p.sessionId).catch(() => ({ locked: false }));
        if (lk.locked) { showToast('🔒 ' + lk.reason + ' — နှုတ် မရပါ'); return; }
        const sessRecs = await getSessionRecords(p.sessionId);
        const batchNo = await getNextBatchNo(p.name, sessRecs);
        for (const r of p.rows) {
            await db.put('lottery_records', {
                id: uid(), session: p.sessionId, number: r.number, amount: r.amount,
                agent_name: agentName, player_name: p.name, record_type: 'akan',
                batch_no: batchNo, fromFormula: false, formula_text: '', created: Date.now()
            });
        }
        showToast('✅ ' + p.name + ' အကန်နှုတ်ပြီးပြီ · ' + formatMoney(p.total));
        renderBigSmall();
    } catch (e) {
        console.error('[agent-offline] akan deduct failed', e);
        showToast('❌ နှုတ်မရပါ: ' + e.message);
    }
}

/* ================= LEDGERS (hidden — permanent SECRET-CODE unlock) ================= */
// Pho Dec 8 (CORRECTED 10:02 — supersedes the 08:32 per-session rule):
// BOTH ledgers — ကြီးငယ် AND the usual 2D ledger — are HIDDEN COMPLETELY
// by default. No trace anywhere: no tab/card/menu/drawer item, no ledger
// icon, no long-press gesture, nothing naming them. A user searching the
// app must not know a ledger is in it. The per-session open/close
// ("ပင်ထည့်လိုက်ရင်ပွင့်ဆိုတာ ခုလိုပိတ်လိုက်ဖွင့်လိုက်မဟုတ်ဘူး") is WRONG
// and removed — there is no re-lock, no lock button, no re-hide.
// v1.0.4 (Pho Dec 8 11:37–11:41): the unlock is SECRET — there is NO Admin
// PIN field anywhere in Settings anymore. The code is entered in the
// Settings ပေါက်သီး field (6 digits; see LEDGER_UNLOCK_CODE near
// saveWinningNumber). A correct code unlocks PERMANENTLY (persisted flag
// in app_settings): the 2D ledger stays visible across leave/restart and
// NEVER re-hides. Only a user who needs the ledger asks Pho for it
// ("ဆရာရေ လည်ဂျာ ပါမှ ကျွန်တော် အဆင်ပြေတာ") — then Pho opens it
// for good. No re-lock UI (Pho did not ask for one).
// v1.0.5 (Pho Dec 8 12:23 split): the code unlocks ONLY the 2D ledger —
// the big-small card is ALWAYS visible and needs no unlock at all.
// Pho Dec 8 10:03: the unlocked 2D ledger is the MASTER-style big ledger
// — 10×10 grid, vertically scrollable, Limite shown (see renderLedgerGrid).

let ledgerUnlocked = false;

/** Restore the permanent unlock at boot (enterApp). The flag survives
 *  leave/restart — only a full App Reset clears it (app_settings wipe). */
async function restoreLedgerUnlock() {
    try {
        const row = await db.get('app_settings', 'ledger_unlocked');
        ledgerUnlocked = !!(row && row.value === '1');
    } catch (e) { ledgerUnlocked = false; }
    updateLedgerCard();
}
window.restoreLedgerUnlock = restoreLedgerUnlock; // harness + console can drive it

/** Persist the permanent unlock (called on the correct secret code). */
async function persistLedgerUnlock() {
    try { await db.put('app_settings', { id: 'ledger_unlocked', value: '1' }); } catch (e) {}
    ledgerUnlocked = true;
    updateLedgerCard();
}

/** Show/hide the 2D-ledger home card ONLY (v1.0.5 split, Pho Dec 8 12:23:
 *  the big-small card is ALWAYS visible — updateLedgerCard never touches
 *  it. The 2D card is hidden by default and only exists once the secret
 *  code has permanently unlocked it). */
function updateLedgerCard() {
    const card2d = $('ledger2dCard');
    if (card2d) card2d.hidden = !ledgerUnlocked;
}

/** 2D ledger grid 00–99 — MASTER-style big ledger (Pho Dec 8 10:03):
 *  "မာစတာလိုလည်ဂျာ အကြီးအပေါ်အောက်ရွေ့ကြည့်ရတဲ့လည်ဂျာ Limiteပါတဲ့ဟာ".
 *  Per-number totals for the selected session in a 5×20 grid (Master layout:
 *  5 columns, 20 rows) inside a
 *  vertically scrollable container, with the session Limite shown above
 *  the grid (v1.0.7: limit 0 = unlimited by default, NOT Master's 50000), over-limit cells
 *  marked, the winning number marked, and Total + boxes (total ÷ Limite)
 *  below. Uses this app's own local session data. */
window.renderLedgerGrid = async function renderLedgerGrid() {
    const content = $('ledgerContent');
    const sessions = await getAgentSessions();
    const sessId = currentSessionId; // v1.0.66: home card date only
    if (!sessId) {
        content.innerHTML = '<div class="empty-state">Session မရှိသေးပါ</div>';
        return;
    }
    const sess = sessions.find((s) => s.id === sessId) || null;
    const limit = sessionLimit(sess);
    const recs = await getSessionRecords(sessId);
    // v1.0.9 (Pho Dec 8 14:40 — "လည်ဂျာမှာမလျော့"): keep the bettor GROSS
    // and the hedge separate per number, so a fully-hedged cell can show
    // plain "0" instead of looking like a never-bet cell. The NET
    // (gross − hedge) still drives every amount, red test and Total.
    // v1.0.10 refinement (Pho Dec 8 16:00): NO ⬆️ arrows in the grid.
    const perNum = {};
    recs.forEach((r) => {
        const n = String(r.number || '').padStart(2, '0');
        if (!perNum[n]) perNum[n] = { gross: 0, hedge: 0 };
        if ((r.record_type || 'pos') === 'akan') perNum[n].hedge += Number(r.amount) || 0;
        else perNum[n].gross += Number(r.amount) || 0;
    });
    const totals = {};
    for (const n of Object.keys(perNum)) totals[n] = perNum[n].gross - perNum[n].hedge;
    // v1.0.7 (Pho Dec 8 13:38): Limite DEDUCTION — each cell shows the
    // NET total minus Limite (floor 0), same rule as the big-small sheet.
    // The ledger Total below is the sum of SHOWN amounts. 'has'/'hot'
    // follow the shown amounts; over-limit still tests the NET total.
    const shown = {};
    for (const n of Object.keys(totals)) {
        shown[n] = Math.max(0, (totals[n] || 0) - limit);
    }
    const grand = Object.values(shown).reduce((s, v) => s + v, 0);
    const max = Math.max(0, ...Object.values(shown));
    let winNum = '';
    try { winNum = newestWinNum(await _getWins(sessId)) || ''; } catch (e) {}
    // v1.0.9 (Pho Dec 8 14:40 — "လီမစ်က ထိ ပြင်, Save တခါထဲ, နေရာမယူ,
    // မရှုပ်"): NO Limite input row anymore — the label itself is the
    // editor (tap → inline input → auto-save on Enter/blur, v1.0.12).
    let html = '<div class="ledger-meta"><span>' + escHtml(sess ? (sess.name || 'Session') : 'Session') +
        '</span><span id="ledgerLimitLabel" class="ledger-limit-tap" onclick="editLedgerLimit()" title="ထိပြီး ပြင်">Limite: <b>' + formatMoney(limit) + '</b></span></div>';
    html += '<div class="ledger-scroll"><table class="ledger-grid"><tbody>';
    // v1.0.8 (Pho Dec 8 14:08): Master grid — 5 columns x 20 rows.
    for (let row = 0; row < 20; row++) {
        html += '<tr>';
        for (let col = 0; col < 5; col++) {
            const n = String(row * 5 + col).padStart(2, '0');
            const net = totals[n] || 0;
            const amt = shown[n] || 0;
            const p = perNum[n] || { gross: 0, hedge: 0 };
            const cls = [];
            let amtHtml = '';
            // v1.0.10 refinement (Pho Dec 8 16:00 — "ဘာမြှားတွေလိုက်ထည့်ထားတာလဲ?"):
            // NO arrows in the grid — Pho never asked for them. A partial
            // hedge shows the plain net amount; a fully-hedged cell shows
            // plain "0" (never blank — money moved), not an arrow.
            if (amt) {
                cls.push(amt === max ? 'hot' : 'has');
                amtHtml = formatMoney(amt);
            } else if (p.gross > 0 && p.hedge > 0) {
                cls.push('hedged-zero');
                amtHtml = '0';
            }
            // v1.0.7: over = NET total > Limite (kept); limit 0 = UNLIMITED.
            if (limit > 0 && net > limit) cls.push('over');
            if (winNum && n === winNum) cls.push('win');
            html += '<td class="' + cls.join(' ') + '"><div class="lg-num">' + n + '</div>' +
                '<div class="lg-amt">' + amtHtml + '</div></td>';
        }
        html += '</tr>';
    }
    html += '</tbody></table></div>';
    html += '<div class="voucher-total"><span>စုစုပေါင်း</span><b>' + formatMoney(grand) +
        '</b><span class="ledger-boxes">အကွက် ' + (limit ? (grand / limit).toFixed(1) : '0') + '</span></div>';
    content.innerHTML = html;
};

/** Over-limit (အကျွံ) — Master mirror (calcOverlimit): net per-number
 *  totals (pos − akan); every number whose NET total is over the session
 *  Limite is over-limit, with excess = total − Limite. */
async function calcOverlimit(sessId) {
    const sessions = await getAgentSessions();
    const sess = sessions.find((s) => s.id === sessId) || null;
    const limit = sessionLimit(sess);
    const recs = await getSessionRecords(sessId);
    const agg = {};
    recs.forEach((r) => {
        const n = String(r.number || '').padStart(2, '0');
        agg[n] = (agg[n] || 0) + (Number(r.amount) || 0) * (((r.record_type || 'pos') === 'akan') ? -1 : 1);
    });
    const over = [];
    for (let i = 0; i < 100; i++) {
        const n = String(i).padStart(2, '0');
        const total = agg[n] || 0;
        // v1.0.7: limit 0 = UNLIMITED — nothing is over-limit.
        if (limit > 0 && total > limit) over.push({ number: n, total, excess: total - limit });
    }
    return { limit, over };
}
window.calcOverlimit = calcOverlimit; // harness + console can drive it

/** Save the session Limite from the ledger screen (Master-style limit
 *  edit, stored on the session row). The grid re-renders.
 *  v1.0.7 (Pho Dec 8 13:36): 0 is a REAL value = unlimited (no limit);
 *  a BLANK input saves nothing (never clobbers the saved Limite). */
/** v1.0.9 (Pho Dec 8 14:40 — "လီမစ်က ထိ ပြင်, Save တခါထဲ, နေရာမယူ,
 *  မရှုပ်"): the Limite label on the ledger screen IS the editor — tap
 *  it, type, ✔. No input row, no extra space. Same rules as before:
 *  0 = unlimited (auto default); a BLANK save never clobbers the saved
 *  Limite; the grid + အကျွံ section re-render.
 *  v1.0.12 (Pho Dec 8 19:29 — "Agentမှာဆိုလှုပ်တောင်မလှူပ်ဘူး
 *  ပြင်လိုက်တာနဲ့အော်တိုsaveသွားတယ် / ၀ာတွေမလိုဘူး"): like the ONLINE
 *  Agent — editing AUTO-SAVES on Enter/blur, NO ✔/✕ buttons at all, so
 *  the row NEVER shifts or wraps. Tap label → type → saved. */
window.editLedgerLimit = async function editLedgerLimit() {
    const label = $('ledgerLimitLabel');
    if (!label || label.dataset.editing === '1') return;
    const sessId = currentSessionId;
    if (!sessId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    const cur = await db.get('sessions', sessId).catch(() => null);
    const curLimit = cur ? sessionLimit(cur) : 0;
    label.dataset.editing = '1';
    label.innerHTML = 'Limite: <input type="number" id="ledgerLimitEditInput" class="ledger-limit-edit" inputmode="numeric" value="' + curLimit + '">';
    const inp = $('ledgerLimitEditInput');
    if (inp) {
        inp.focus();
        try { inp.select(); } catch (e) {}
        inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') window.saveLedgerLimitInline();
            if (e.key === 'Escape') window.cancelLedgerLimitEdit();
        });
        // v1.0.12: auto-save on blur (online-Agent behavior). Guard: only
        // save while THIS input is still the live editor — an Enter-save
        // re-renders first and removes it, so a trailing blur is a no-op.
        inp.addEventListener('blur', () => {
            if ($('ledgerLimitEditInput') === inp) window.saveLedgerLimitInline();
        });
    }
};
window.cancelLedgerLimitEdit = function cancelLedgerLimitEdit() {
    window.renderLedgerGrid();
};
window.saveLedgerLimitInline = async function saveLedgerLimitInline() {
    const sessId = currentSessionId;
    const inp = $('ledgerLimitEditInput');
    if (!sessId || !inp) return;
    const raw = String(inp.value || '').trim();
    if (raw === '') { await window.renderLedgerGrid(); return; } // blank never clobbers
    const v = Number(raw);
    if (!isFinite(v) || v < 0) { showToast('Limite ပမာဏ ထည့်ပါ'); await window.renderLedgerGrid(); return; }
    try {
        const s = await db.get('sessions', sessId);
        if (!s) { showToast('⚠️ Session မတွေ့ပါ'); return; }
        await db.put('sessions', Object.assign({}, s, { limit: Math.floor(v) }));
        await window.renderLedger2d();
        showToast(v === 0 ? '✅ Limite ဖြုတ်ပြီးပြီ (အကန့်အသတ်မရှိ)' : '✅ Limite ' + formatMoney(Math.floor(v)) + ' သိမ်းပြီးပြီ');
    } catch (e) {
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    }
};

/** Alias used by chunk-2 refreshActiveScreen for the 'ledger2d' pane:
 *  the big grid AND the separate အကျွံ section. */
window.renderLedger2d = async function renderLedger2d() {
    await window.renderLedgerGrid(); // Pho Dec 30: bottom အကျွံ section removed
};

/* ================= App Reset (Settings) ================= */

/** App Reset: clears ALL local data (records, sessions, people, PINs,
 *  licence) and returns to the key-entry screen. Two-tap confirm. */
window.resetApp = async function resetApp() {
    if (!confirm('⚠️ အချက်အလက်အားလုံး ဖျက်မှာလား? (စာရင်း၊ လူ၊ PIN၊ လိုင်စင် အားလုံး ပျက်မယ်)')) return;
    if (!confirm('သေချာပြီလား? ပြန်မရတော့ဘူး။')) return;
    try {
        const stores = ['sessions', 'lottery_records', 'winning_numbers', 'players', 'agents', 'app_settings', 'tenants', 'sync_queue'];
        for (const st of stores) {
            try { await db.clear(st); } catch (e) { /* store may not exist yet */ }
        }
    } catch (e) { /* continue with localStorage clearing */ }
    try {
        Object.keys(localStorage).forEach((k) => {
            if (k.indexOf('a2d_') === 0 || k.indexOf('offa2d-') === 0) localStorage.removeItem(k);
        });
    } catch (e) {}
    ledgerUnlocked = false;
    location.reload();
};

/* ================= Navigation ================= */

/** Alias for chunk-2 openScreen (screenpane system). 'ledger' maps to the
 *  hidden 'ledger2d' pane. No re-lock on leave — the unlock is permanent. */
function showScreen(name) {
    window.openScreen(name === 'ledger' ? 'ledger2d' : name);
}
window.showScreen = showScreen;

/* ================= Init ================= */

function hideSplash() {
    const sp = $('splash');
    if (sp) sp.classList.add('hidden');
}

/** Static UI wiring — called by chunk-1 init() at boot (before the gate).
 *  Wiring ONLY: no data loading here (enterApp handles sessions/entry;
 *  each screen renders itself on open via refreshActiveScreen).
 *  No drawer exists in this app (chunk-2 frame = home-menu cards +
 *  header ⚙️ + entry-screen 🚫 button, all inline-onclick or wired here).
 *  Keypad buttons use inline onclick (appendNum/backspaceNum/applyFormula/
 *  toggleRVal/clearInputs/setFocusBox/toggleEntryKeyboard) — frame parity
 *  with live Agent v169. */
function bindUI() {
    // Entry screen
    on('btnEntrySubmit', 'click', () => window.submitEntry());
    on('btnSavePending', 'click', () => window.savePendingBatch());
    on('btnClearPending', 'click', () => { pendingEntries = []; renderEntryTable(); });
    // Board modal
    on('btnOpenBoard', 'click', () => window.openBoard());
    on('closeBoardBtn', 'click', () => window.closeBoard());
    on('boardClearBtn', 'click', () => window.clearBoard());
    on('boardSaveBtn', 'click', () => window.saveBoard());
    on('boardPasteBtn', 'click', () => window.pasteToBoard());
    on('boardTextarea', 'input', () => { hideBoardPasteHint(); updateBoardPreview(); });
    // Records (voucher) screen
    on('btnAllVoucher', 'click', () => window.toggleAllVoucher());
    on('recordsPlayer', 'change', () => window.renderRecordsView());
    // Daily / Weekly
    on('dailyPlayer', 'change', () => window.renderDaily());
    // Big-small ledger (v1.0.7 top row: Date / အစောင်ခွဲ / ကြီးငယ်·လည်ဂျာ)
    on('bsLimitInput', 'input', () => window.setBsLimit());
    // Hidden 2D ledger (tab appears only after the secret-code unlock)
    on('ledger2dCard', 'click', () => window.openScreen('ledger2d'));
    // Home menu cards
    on('entryCard', 'click', () => window.openScreen('entry'));
    on('recordsCard', 'click', () => window.openScreen('records'));
    on('playersCard', 'click', () => window.openScreen('players'));
    on('bsCard', 'click', () => window.openScreen('bigsmall'));
    on('dailyCard', 'click', () => window.openScreen('daily'));
    on('weeklyCard', 'click', () => window.openScreen('weekly'));
    // Long-press on voucher rows toggles the per-group expansion.
    document.addEventListener('pointerdown', (e) => {
        const tr = e.target.closest ? e.target.closest('tr[data-rids]') : null;
        if (!tr) return;
        const t = setTimeout(() => {
            voucherLpAt = Date.now(); // a tap right after a long-press must NOT toggle the expansion again
            const next = tr.nextElementSibling;
            if (next && next.classList.contains('vx-row')) next.hidden = !next.hidden;
        }, 600);
        const clear = () => { clearTimeout(t); };
        ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) =>
            document.addEventListener(ev, clear, { once: true }));
    });
}

/* Bare-identifier aliases for window-assigned functions that other chunks
 * call without the `window.` prefix (refreshActiveScreen, toggleAllVoucher,
 * saveWinningNumber, deleteRecord, saveEditRecord, saveBoard, showScreen).
 * These MUST stay after every window.* assignment above — they capture the
 * final function values. Calls happen only after module evaluation, so
 * there is no TDZ issue. */
const renderRecordsView = window.renderRecordsView;
const openBatchDetail = window.openBatchDetail;
const closeBoard = window.closeBoard;
const renderBigSmall = window.renderBigSmall;
const renderDaily = window.renderDaily;
const renderWeekly = window.renderWeekly;
const renderLedgerGrid = window.renderLedgerGrid;
const renderLedger2d = window.renderLedger2d;
const openScreen = window.openScreen;
const goHome = window.goHome;
const openBlockedEditor = window.openBlockedEditor;
const openSettings = window.openSettings;
const resetApp = window.resetApp;
const savePendingBatch = window.savePendingBatch;
const submitEntry = window.submitEntry;
/* Second batch (found by static scan + jsdom run, Dec 8): window-assigned
 * functions called BARE from real JS code (not just inline-onclick HTML
 * strings, where window.* is reachable as a global). Without these,
 * savePlayer throws on closePlayerModal, submitEntry throws on
 * clearInputs, and the keypad throws on setFocusBox. */
const clearInputs = window.clearInputs;
const setFocusBox = window.setFocusBox;
const closePlayerModal = window.closePlayerModal;
const closeBlockedEditor = window.closeBlockedEditor;
const closeEditModal = window.closeEditModal;
const onEntryPlayerChange = window.onEntryPlayerChange;
const onBoardPlayerChange = window.onBoardPlayerChange;
/* Aliased too for uniformity (called from generated-HTML onclick strings,
 * where they already resolve as globals — harmless to bind as well). */
const copyBsSheet = window.copyBsSheet;
const shareBsSheet = window.shareBsSheet;
const setBsSplit = window.setBsSplit;
const deletePendingEntry = window.deletePendingEntry;
const deletePendingGroup = window.deletePendingGroup;
const deletePlayer = window.deletePlayer;
const deleteRecord = window.deleteRecord;
const openEditRecord = window.openEditRecord;
const openPlayerModal = window.openPlayerModal;
const pickPanelNew = window.pickPanelNew;
const pickPanelPlayer = window.pickPanelPlayer;
const saveWinningNumber = window.saveWinningNumber;
/* NOTE: the single DOMContentLoaded -> init listener lives in chunk 1
 * (guarded `if (typeof document !== 'undefined')`); do NOT add another
 * here — init would run twice and double-register every handler. */

/* Scan original photo RIGHT side: after a successful scan the slip photo
   (the 1280px compressed JPEG sent to /scan — never the full-res original,
   low-memory) shows right of the textarea (~55/45) for side-by-side check.
   Tap photo = enlarge overlay. Cleared on clear/close/open and on full
   Save success (close path); partial save keeps it for fixing bad lines.
   Null-safe throughout: stale cached HTML without these elements = no-op. */
function showScanPhoto(b64) {
    try {
        var wrap = document.getElementById('boardScanPhotoWrap');
        var img = document.getElementById('boardScanPhoto');
        var split = document.getElementById('boardScanSplit');
        if (!wrap || !img || !b64) return false;
        img.src = 'data:image/jpeg;base64,' + b64;
        wrap.hidden = false; wrap.style.display = 'block'; wrap.scrollTop = 0;
        if (split) split.classList.add('has-scan-photo');
        return true;
    } catch (e) { return false; }
}
function clearScanPhoto() {
    try {
        var wrap = document.getElementById('boardScanPhotoWrap');
        var img = document.getElementById('boardScanPhoto');
        var big = document.getElementById('boardScanPhotoBig');
        var ov = document.getElementById('boardScanPhotoOverlay');
        var split = document.getElementById('boardScanSplit');
        if (img) img.removeAttribute('src');
        if (big) big.removeAttribute('src');
        if (wrap) { wrap.hidden = true; wrap.style.display = 'none'; }
        if (split) split.classList.remove('has-scan-photo');
        if (ov) { ov.hidden = true; ov.style.display = 'none'; }
    } catch (e) { /* never block board actions */ }
}
function hideScanPhotoOverlay() {
    var ov = document.getElementById('boardScanPhotoOverlay');
    if (ov) { ov.hidden = true; ov.style.display = 'none'; }
}
if (typeof window !== 'undefined') { window.showScanPhoto = showScanPhoto; window.clearScanPhoto = clearScanPhoto; }
on('boardScanPhoto', 'click', function () {
    var img = document.getElementById('boardScanPhoto');
    var big = document.getElementById('boardScanPhotoBig');
    var ov = document.getElementById('boardScanPhotoOverlay');
    if (!img || !big || !ov || !img.getAttribute('src')) return;
    big.src = img.getAttribute('src');
    ov.hidden = false; ov.style.display = 'block'; ov.scrollTop = 0;
});
on('boardScanPhotoOverlay', 'click', hideScanPhotoOverlay);
on('boardScanPhotoClose', 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); hideScanPhotoOverlay(); });

/* ===== 📷 Scan (Dec 14 2026, offline trio): photo -> POST /scan -> lines
   fill the board EDITABLE + preview + written-total cross-check.
   NEVER auto-save: user edits, then taps Save/သိမ်းမည် himself.
   Scan is the ONLY network use in this offline app. ===== */
(function () {
  var SCAN_APP = '2d';
  function scanSay(msg) {
    var el = document.getElementById('scanStatus');
    if (el) { el.textContent = msg; el.style.display = msg ? 'block' : 'none'; }
    try { if (typeof showToast === 'function' && msg) showToast(msg); } catch (e) {}
  }
  function scanOffline() { return typeof navigator !== 'undefined' && navigator.onLine === false; }
  var OFFLINE_MSG = '📴 internet မရှိပါ — Scan မရပါ';
  function hideScanChoice() { var c = document.getElementById('scanChoice'); if (c) c.style.display = 'none'; }
  on('scanBtn', 'click', function () {
    if (scanOffline()) { scanSay(OFFLINE_MSG); return; }
    var c = document.getElementById('scanChoice');
    if (!c) { var sf0 = document.getElementById('scanFile'); if (sf0) sf0.click(); return; }
    var open = c.style.display !== 'flex';
    c.style.display = open ? 'flex' : 'none';
  });
  on('scanCamBtn', 'click', function () { hideScanChoice(); openScanCamera(); }); // in-page only; never the external capture input
  on('scanPhotoBtn', 'click', function () { hideScanChoice(); var sf = document.getElementById('scanFile'); if (sf) sf.click(); });
  on('scanChoiceClose', 'click', hideScanChoice);

  async function scanCompress(file) {
    // Low-memory (Dec 14): scaled decode first — never hold a full-res
    // bitmap + canvas + dataURL at once (camera photos OOM low-RAM phones).
    // On failure throw (tagged scanCompress) — NEVER base64 the original file.
    var bmp = null, img = null, url = null, canvas = null;
    try {
      if (typeof createImageBitmap === 'function') {
        try { bmp = await createImageBitmap(file, { resizeWidth: 1280, resizeQuality: 'medium' }); }
        catch (e) { bmp = null; }
        if (!bmp) { try { bmp = await createImageBitmap(file); } catch (e) { bmp = null; } }
      }
      if (!bmp) {
        url = URL.createObjectURL(file);
        img = new Image();
        await new Promise(function (res, rej) { img.onload = res; img.onerror = rej; img.src = url; });
      }
      var src = bmp || img;
      var w0 = src.naturalWidth || src.width, h0 = src.naturalHeight || src.height;
      if (!w0 || !h0) throw new Error('no size');
      var scale = Math.min(1, 1280 / Math.max(w0, h0));
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w0 * scale));
      canvas.height = Math.max(1, Math.round(h0 * scale));
      canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
      if (bmp && bmp.close) bmp.close(); bmp = null;
      if (img) { img.src = ''; img = null; }
      if (url) { URL.revokeObjectURL(url); url = null; }
      var b64 = null;
      if (typeof canvas.toBlob === 'function') {
        var blob = await new Promise(function (res) {
          try { canvas.toBlob(res, 'image/jpeg', 0.8); } catch (e) { res(null); }
        });
        if (blob) {
          b64 = await new Promise(function (res, rej) {
            var fr = new FileReader();
            fr.onload = function () {
              var s = String(fr.result || ''), i = s.indexOf(',');
              if (i >= 0) res(s.slice(i + 1)); else rej(new Error('no jpeg'));
            };
            fr.onerror = function () { rej(new Error('read')); };
            fr.readAsDataURL(blob);
          });
        }
      }
      if (!b64) {
        var dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        if (!dataUrl || dataUrl.indexOf(',') < 0) throw new Error('no jpeg');
        b64 = dataUrl.split(',')[1];
      }
      return b64;
    } catch (e) {
      if (e && typeof e === 'object') e.scanCompress = true;
      throw e;
    } finally {
      if (bmp && bmp.close) { try { bmp.close(); } catch (e) {} }
      if (img) { try { img.src = ''; } catch (e) {} }
      if (url) { try { URL.revokeObjectURL(url); } catch (e) {} }
      if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
  }
  function scanNum(v) {
    if (v == null || v === '') return null;
    var map = {'၀':'0','၁':'1','၂':'2','၃':'3','၄':'4','၅':'5','၆':'6','၇':'7','၈':'8','၉':'9'};
    var s = String(v).replace(/[၀-၉]/g, function (c) { return map[c]; }).replace(/[^0-9.]/g, '');
    var n = Number(s); return isFinite(n) ? n : null;
  }
  function scanFmt(n) { var s = String(Math.round(Number(n) || 0)); var out = ''; while (s.length > 3) { out = ',' + s.slice(-3) + out; s = s.slice(0, -3); } return s + out; }
  function scanParsedTotal(lines) {
    var count = 0, total = 0, bad = 0;
    try {
      boardLineGroups(lines.join('\n')).forEach(function (g) {
        var parsed = [];
        try { parsed = parseLine(g.text); } catch (e) { parsed = []; }
        if (!parsed.length) { bad++; return; }
        parsed.forEach(function (p) { count++; total += Number(p.amount) || 0; });
      });
    } catch (e) {}
    return { count: count, total: total, bad: bad };
  }
  function scanApplyResult(data, b64) {
    var lines = [];
    if (data && Array.isArray(data.lines)) lines = data.lines.map(function (x) { return String(x).trim(); }).filter(Boolean);
    else if (data && typeof data.text === 'string') lines = data.text.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (!lines.length) { scanSay('⚠️ Scan မှာ လိုင်း မတွေ့ပါ — ပုံ ပြန်ရိုက်ကြည့်ပါ'); return false; }
    var ta = document.getElementById('boardTextarea');
    if (!ta) return false;
    if (b64) showScanPhoto(b64); // original photo right side for compare
    ta.value = (ta.value && ta.value.trim() ? ta.value.replace(/\n*$/, '\n') : '') + lines.join('\n');
    updateBoardPreview();
    var chk = scanParsedTotal(lines);
    var written = scanNum(data.written_total);
    // One concise line below check board (Pho Dec 14 23:16).
    var msg = '📷 ' + chk.count + ' ကွက် · ' + scanFmt(chk.total);
    if (written != null) {
      msg += (Math.round(written) === Math.round(chk.total))
        ? ' ✅ တူ'
        : ' ⚠️ မတူ ' + scanFmt(written) + ' စစ်ပါ';
    }
    if (data.uncertain && data.uncertain.length) msg += ' · ⚠️ မသေချာ: ' + data.uncertain.join(', ');
    if (chk.bad) msg += ' · ❌ ' + chk.bad + ' လိုင်း ပြင်ပါ';
    msg = '⚠️ မူရင်းစစ်ပြီး Save ပါ · '+msg;
    scanSay(msg);
    return true;
  }

/* Scan speed (Dec 14 measurements): binary JPEG upload (no base64 +33%),
   90s timeout, one fast-fail retry, adaptive shrink only >140KB.
   Falls back to legacy JSON if an old server answers 400. */
function scanSpdB64ToBlob(b64){try{var bin=atob(b64),bytes=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);return new Blob([bytes],{type:'image/jpeg'});}catch(e){return null;}}
function scanSpdBlobToB64(blob){return new Promise(function(res,rej){var fr=new FileReader();fr.onload=function(){var s=String(fr.result||''),i=s.indexOf(',');res(i>=0?s.slice(i+1):s);};fr.onerror=rej;fr.readAsDataURL(blob);});}
function scanSpdMaybeShrink(blob){
  if(!blob||blob.size<=140*1024||typeof createImageBitmap!=='function')return Promise.resolve(blob);
  return createImageBitmap(blob).then(function(bmp){
    return new Promise(function(res){
      try{
        var sc=Math.min(1,1024/Math.max(bmp.width,bmp.height));
        var cv=document.createElement('canvas');
        cv.width=Math.max(1,Math.round(bmp.width*sc));cv.height=Math.max(1,Math.round(bmp.height*sc));
        cv.getContext('2d').drawImage(bmp,0,0,cv.width,cv.height);
        if(bmp.close)bmp.close();
        if(cv.toBlob)cv.toBlob(function(b){cv.width=cv.height=0;res(b&&b.size<blob.size?b:blob);},'image/jpeg',0.72);
        else res(blob);
      }catch(e){res(blob);}
    });
  }).catch(function(){return blob;});
}
function scanSpdPost(blob,app,headers,onRetry){
  var base=(typeof window!=='undefined'&&window.SCAN_URL)||'https://bot.23ledger.com/scan';
  var t0=Date.now();
  function attempt(n,useJson){
    var ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
    var timer=ctrl?setTimeout(function(){ctrl.abort();},90000):null;
    var h={},k;for(k in (headers||{}))h[k]=headers[k];
    var bodyP;
    if(useJson){h['Content-Type']='application/json';bodyP=scanSpdBlobToB64(blob).then(function(b64){return JSON.stringify({image_b64:b64,app:app});});}
    else{h['Content-Type']='image/jpeg';bodyP=Promise.resolve(blob);}
    return bodyP.then(function(body){
      return fetch(useJson?base:base+(base.indexOf('?')>=0?'&':'?')+'app='+app,{method:'POST',headers:h,body:body,signal:ctrl?ctrl.signal:undefined});
    }).then(function(res){
      if(timer)clearTimeout(timer);
      return res.json().catch(function(){return null;}).then(function(d){
        if(res.ok&&d&&Array.isArray(d.lines))return d;
        if(!useJson&&res.status===400)return attempt(n,true);
        var err=new Error('scan-service');err.scanStatus=res.status;
        err.scanCode=d&&d.code;err.scanMsg=d&&d.error;
        err.scanTransient=(res.status===422&&(!err.scanCode||err.scanCode==='transient'));
        throw err;
      });
    }).catch(function(e){
      if(timer)clearTimeout(timer);
      if(e&&e.name==='AbortError'){var te=new Error('scan-timeout');te.scanMsg='❌ Scan ကြာနေတယ် — လိုင်းနှေးလို့ ဖြစ်နိုင်တယ်၊ ပြန်ကြိုးစားပါ';throw te;}
      var transient=e&&(e.scanTransient||!e.scanStatus);
      if(transient&&n===0&&Date.now()-t0<25000){
        if(onRetry)try{onRetry();}catch(_){}
        return new Promise(function(r){setTimeout(r,1200);}).then(function(){return attempt(1,useJson);});
      }
      if(e&&!e.scanMsg)e.scanMsg='❌ Scan မရပါ — လိုင်းစစ်ပြီး ပြန်ကြိုးစားပါ';
      throw e;
    });
  }
  return attempt(0,false);
}

  function scanHandleFile(file, presetB64) {
    // presetB64: in-page camera frame, already canvas max1280 JPEG 0.8.
    if (!file && !presetB64) return Promise.resolve(false);
    if (scanOffline()) { scanSay(OFFLINE_MSG); return Promise.resolve(false); }
    scanSay('📷 Scan လုပ်နေတယ်… ခဏ စောင့်ပါ');
    var scanB64 = null;
    return (presetB64 ? Promise.resolve(presetB64) : scanCompress(file)).then(function (b64) { scanB64 = b64;
      var blob = scanSpdB64ToBlob(b64);
      if (!blob) throw new Error('scan-read');
      return scanSpdMaybeShrink(blob).then(function (b) {
        if (b !== blob) return scanSpdBlobToB64(b).then(function (nb) { scanB64 = nb; return b; });
        return b;
      }).then(function (b) {
        return scanSpdPost(b, SCAN_APP, {}, function () { scanSay('⏳ လိုင်းနှေးနေတယ် — ပြန်ကြိုးစားနေတယ်…'); });
      });
    }).then(function (data) { return scanApplyResult(data, scanB64); })
    .catch(function (e) {
      scanSay(scanOffline() ? OFFLINE_MSG : (e && e.scanMsg) ? e.scanMsg : (e && e.scanCompress ? '❌ ပုံကြီးလွန်းတယ် — Photo ကနေ ရွေးပါ' : '❌ Scan မရပါ — internet စစ်ပြီး ပြန်ကြိုးစားပါ'));
      return false;
    });
  }
  function onScanFileChange() { var f = this.files && this.files[0]; this.value = ''; scanHandleFile(f); }
  on('scanFile', 'change', onScanFileChange);
  on('scanCam', 'change', onScanFileChange);
  window.scanApplyResult = scanApplyResult; // harness + console
  window.scanHandleFile = scanHandleFile;
  window.scanHandleB64 = function (b64) { return scanHandleFile(null, b64); };
/* In-page camera (Dec 14 2026): 📷 ကင်မရာ opens getUserMedia INSIDE the
   page — the capture=environment intent launches the camera app and
   MIUI kills low-memory Chrome behind it, losing the photo (gallery
   worked). Frame -> canvas max 1280 JPEG 0.8 -> the same scan flow as
   a picked file. getUserMedia missing/denied, or stale cached HTML
   without the modal, falls back to the old capture input with a
   Burmese note. Tracks stop on capture AND on ပိတ်မည်. Null-safe on(). */
var scanCamStream = null;
var scanCamBusy = false;
function scanCamShotBtn(enabled) {
    var b = document.getElementById('scanCamShot');
    if (b) b.disabled = !enabled;
}
function scanCamStop() {
    if (scanCamStream) {
        try { scanCamStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} }); } catch (e) {}
        scanCamStream = null;
    }
    var v = document.getElementById('scanCamVideo');
    if (v) { try { v.pause(); } catch (e) {} try { v.srcObject = null; } catch (e) {} }
    var m = document.getElementById('scanCamModal');
    if (m) { m.hidden = true; m.style.display = 'none'; }
    scanCamShotBtn(false);
}
function scanCamFallback() {
    // Low-memory fix (Dec 15): NEVER fall back to the external capture
    // input — MIUI kills Chrome behind the camera app and the photo is
    // lost. Stay in-page; Pho allows Camera or uses Photo instead.
    scanCamStop();
    scanSay('⚠️ ကင်မရာ မရပါ — Camera Allow လုပ်ပြီး ပြန်နှိပ်ပါ၊ ဒါမှမဟုတ် Photo ရွေးပါ');
}
async function openScanCamera() {
    if (scanCamBusy || scanCamStream) return;
    var modal = document.getElementById('scanCamModal');
    var video = document.getElementById('scanCamVideo');
    if (!modal || !video || typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') { scanCamFallback(); return; }
    scanCamBusy = true;
    var stream = null;
    // Capped stream (less RAM on low-memory phones); plain-video retry
    // if the capped/back-camera request is rejected. Permission or
    // no-camera errors do not retry.
    var camTries = [
        { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280, max: 1920 }, height: { ideal: 720, max: 1080 } }, audio: false },
        { video: true, audio: false }
    ];
    for (var ci = 0; ci < camTries.length && !stream; ci++) {
        try { stream = await navigator.mediaDevices.getUserMedia(camTries[ci]); }
        catch (e) {
            stream = null;
            if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError')) break;
        }
    }
    scanCamBusy = false;
    if (!stream) { scanCamFallback(); return; }
    scanCamStream = stream;
    scanCamShotBtn(false); // enabled on canplay, once frames really flow
    modal.hidden = false; modal.style.display = 'flex';
    try { video.srcObject = stream; } catch (e) {}
    try { var p = video.play(); if (p && p.catch) p.catch(function () {}); } catch (e) {}
}
async function scanCamTakeShot() {
    var video = document.getElementById('scanCamVideo');
    var w0 = video ? (video.videoWidth || 0) : 0;
    var h0 = video ? (video.videoHeight || 0) : 0;
    if (!video || !w0 || !h0) return; // shot stays disabled until canplay
    scanCamShotBtn(false);
    var scale = Math.min(1, 1280 / Math.max(w0, h0));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    var b64 = null;
    try {
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        if (typeof canvas.toBlob === 'function') {
            var blob = await new Promise(function (res) { try { canvas.toBlob(res, 'image/jpeg', 0.8); } catch (e) { res(null); } });
            if (blob) b64 = await new Promise(function (res) {
                var fr = new FileReader();
                fr.onload = function () { var s = String(fr.result || ''), i = s.indexOf(','); res(i >= 0 ? s.slice(i + 1) : null); };
                fr.onerror = function () { res(null); };
                fr.readAsDataURL(blob);
            });
        }
        if (!b64) { var du = canvas.toDataURL('image/jpeg', 0.8); if (du && du.indexOf(',') >= 0) b64 = du.split(',')[1]; }
    } catch (e) { b64 = null; }
    canvas.width = 0; canvas.height = 0;
    scanCamStop(); // tracks off before the scan POST — never held open
    if (!b64) { scanSay('❌ ပုံရိုက်မရပါ — ပြန်ကြိုးစားပါ'); return; }
    window.scanHandleB64(b64);
}
on('scanCamVideo', 'canplay', function () { if (scanCamStream) scanCamShotBtn(true); });
on('scanCamShot', 'click', scanCamTakeShot);
on('scanCamClose', 'click', scanCamStop);
if (typeof window !== 'undefined') { window.openScanCamera = openScanCamera; window.scanCamStop = scanCamStop; }

})();


/* Autofill off (Pho Dec 15 22:38): Android Chrome "Auto-fill" bubble must not
   appear on entry/board fields. Genuine credential fields (username /
   current-password / new-password) keep their autocomplete so login works.
   Dynamic fields are covered by the observer + focusin guard. */
(function(){try{
  var KEEP={username:1,'current-password':1,'new-password':1};
  function fix(el){if(!el||!el.getAttribute)return;var a=(el.getAttribute('autocomplete')||'').toLowerCase();if(!KEEP[a])el.setAttribute('autocomplete','off');}
  function scan(root){if(!root||!root.querySelectorAll)return;root.querySelectorAll('input,textarea,select').forEach(fix);}
  scan(document);
  if(window.MutationObserver&&document.body){new MutationObserver(function(ms){ms.forEach(function(m){if(m.addedNodes)m.addedNodes.forEach(function(n){if(n.nodeType===1){fix(n);scan(n);}});});}).observe(document.body,{childList:true,subtree:true});}
  document.addEventListener('focusin',function(e){fix(e.target);},true);
}catch(e){}})();

/* Board restore (Pho Dec 16): board/entry open -> Viber copy -> return.
   If Android killed the tab meanwhile, reopening lands back on the same
   board (same session + person + unsaved text) ready to Paste. Draft is
   kept ONLY while board/entry is open; leaving it, logout/reset, another
   account, another current session, or 12h expiry discards it. */
(function () {
  try {
    var KEY = 'boardRestore_2dAgentOffline_v1', TTL = 12 * 60 * 60 * 1000;
    var restoring = false, restoreDone = false, cancelled = false, lastCore = '';
    function el(id) { return document.getElementById(id); }
    function hash(s) { s = String(s || ''); var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
    function owner() { try { return hash((localStorage.getItem('a2d_install_id') || 'local') + '|' + (agentName || '')); } catch (e) { return ''; } }
    function read() { try { var r = JSON.parse(localStorage.getItem(KEY) || 'null'); return (r && r.v === 1) ? r : null; } catch (e) { return null; } }
    function clearSaved() { lastCore = ''; try { localStorage.removeItem(KEY); } catch (e) {} }
    function capture() { var app = el('appScreen');
      if (!app || app.hidden) return null;
      var boardOpen = !!(el('boardModal') && !el('boardModal').hidden);
      var entryOpen = !!(el('screen-entry') && !el('screen-entry').hidden);
      if (!boardOpen && !entryOpen) return null;
      return {
        view: boardOpen ? 'board' : 'entry',
        session: currentSessionId || '',
        person: boardOpen ? ((el('boardPlayer') || {}).value || '') : ((el('entryPlayerSelect') || {}).value || ''),
        text: boardOpen ? ((el('boardTextarea') || {}).value || '') : ''
      }; }
    function persist() {
      if (restoring || !restoreDone) return;
      var c = null;
      try { c = capture(); } catch (e) { c = null; }
      if (!c || !c.session) { if (read()) clearSaved(); return; }
      if (c.person === '__new__') c.person = '';
      c.text = String(c.text || '').slice(0, 500000);
      c.v = 1; c.at = Date.now(); c.owner = owner();
      var core = JSON.stringify([c.view, c.session, c.person, c.text, c.owner]);
      if (core === lastCore) return;
      lastCore = core;
      try { localStorage.setItem(KEY, JSON.stringify(c)); } catch (e) {}
    }
    function schedule() { setTimeout(persist, 0); setTimeout(persist, 400); }
    document.addEventListener('input', schedule, true);
    document.addEventListener('change', schedule, true);
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('#logoutBtn,#resetAppBtn,#resetBtn,#nuclearWipeBtn,#serverLogoutBtn,[onclick*="disconnectAgent"]')) clearSaved();
      if (!restoreDone && !restoring && t && t.closest &&
          t.closest('[data-go],.back-btn,[onclick*="switchTab"],[onclick*="openScreen"],[onclick*="goHome"]')) {
        cancelled = true; restoreDone = true;
      }
      schedule();
    }, true);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') persist(); });
    window.addEventListener('pagehide', persist);
    setInterval(persist, 1000);
    function finish() { restoreDone = true; lastCore = ''; persist(); }
    function tryRestore() {
      if (restoreDone || cancelled) return;
      var saved = read();
      if (!saved) { restoreDone = true; return; }
      var shared = '';
      try { shared = new URLSearchParams(location.search).get('text') || ''; } catch (e) {}
      if (shared.trim()) { restoreDone = true; return; } // share target wins; persist overwrites
      if (!saved.at || Date.now() - saved.at > TTL) { clearSaved(); restoreDone = true; return; }
      var own = owner();
      if (saved.owner && own && saved.owner !== own) { clearSaved(); restoreDone = true; return; }
      restoring = true;
      var done = function (ok) {
        restoring = false;
        if (ok === 'discard') clearSaved();
        finish();
      };
      try {
        var r = (async function () {
        if (!currentSessionId || currentSessionId !== saved.session) return 'discard';
        window.openScreen('entry');
        await refreshEntryScreen();
        if (currentSessionId !== saved.session) return 'discard';
        var person = saved.person || '';
        var entrySel = el('entryPlayerSelect');
        var hasPerson = !!(person && entrySel && Array.from(entrySel.options).some(function (o) { return o.value === person; }));
        if (hasPerson) { entrySel.value = person; window.onEntryPlayerChange(entrySel); }
        if (saved.view === 'board') {
          window.openBoard();
          await populateBoardPlayer();
          var boardSel = el('boardPlayer');
          if (hasPerson && boardSel && Array.from(boardSel.options).some(function (o) { return o.value === person; })) {
            boardSel.value = person;
            window.onBoardPlayerChange(boardSel);
          }
          var ta = el('boardTextarea');
          if (ta) { ta.value = saved.text || ''; ta.setAttribute('inputmode', 'none'); }
          updateBoardPreview();
        }
        return true;
      })();
        if (r && typeof r.then === 'function') r.then(done, function () { done(false); });
        else done(r);
      } catch (e) { done(false); }
    }
    window.__boardRestoreTry = tryRestore;
    window.__boardRestore = { persist: persist, clear: clearSaved, read: read, tryRestore: tryRestore };
    
  } catch (e) {}
})();

