/**
 * app.js — 2D Agent Pro v2 (server-direct, v1-style entry)
 *
 * Screens (home menu):
 *  - entry   : 📝 စာရင်းသွင်းရန် — v1 POS style (boxes + color keypad + numpad + ထည့်မည်)
 *  - records : 📋 စာရင်းများ — voucher batches by player (No1, No2… in entry order)
 *  - players : 👥 လူစာရင်း
 *  - daily   : 📅 တနေ့စာ
 *  - weekly  : 📊 တပတ်စာ
 *
 * Each ထည့်မည် press creates a new batch (No1, No2…) per player per session.
 * Batches keep entry order — never re-sorted — so they match what was sent.
 */

import * as pb from '../shared/pb.js?v=5';
import * as direct from '../shared/direct.js?v=1';
import { parseBoard, parseBoardReport, parseLine, boardLineGroups } from '../shared/parser.js?v=49';

// Global safety net: log unhandled promise rejections instead of failing silently.
if (typeof window !== 'undefined') {
    window.addEventListener('unhandledrejection', (e) => {
        console.error('[agent] Unhandled rejection:', e.reason);
    });
}
import { uid, formatMoney, formatDateStr, getWeekMonday, showToast, escHtml, debounce, agentEmailFor, agentPasswordFor, agentEmailForNum, agentPasswordForNum, parseAgentCode } from '../shared/utils.js?v=7';

const LS_TENANT = 'v2_agent_tenant';
const LS_AGENT_NAME = 'v2_agent_name';
const LS_SESSION = 'v2_agent_session';

let tenantId = null;
let agentName = null;
let currentSessionId = null;
// Seen winning numbers (toast on first sighting)
const _agentRemind = { knownWins: {} };
let saveInFlight = false; // double-tap guard
let boardSaveInFlight = false; // Digital Board direct-save guard
let pendingEntries = []; // typed but NOT yet saved: [{player_name, number, amount}]

/** Add to pending, skipping exact duplicates (prevents double-add glitches). */
function addPendingUnique(playerName, number, amount, fromFormula, formulaText, lineIdx) {
    const num = String(number).padStart(2, '0');
    const amt = Number(amount) || 0;
    // Pho: duplicates allowed (e.g. 55x500 then 55x2500) — user deletes mistakes manually
    pendingEntries.push({ player_name: playerName, number: num, amount: amt, fromFormula: !!fromFormula, formula_text: formulaText || '', line_idx: lineIdx ?? -1 });
    return true;
}

/** Formula keywords: board lines containing these expand via formula
 *  — formula-derived numbers are EXCLUDED from hot-number limits.
 *  Exempt (Pho): ပါ/အပါ, ပူး/အပူး, ခွေ/အခွေ, ပတ်/အပတ်, နက္ခတ်/ထိုင်းနက္ခတ်,
 *  ပါဝါ/ထိုင်းပါဝါ, ဘရိတ်/ပွင့်, ညီအစ်ကို, စုံစုံ, မမ, စုံမ, မစုံ,
 *  ထိပ်, နောက်. Only pure direct numbers are capped. အာ is NOT exempt
 *  (explicit-list reverse counts as direct, Pho Oct 29 15:06). */
const FORMULA_KEYWORDS = ['ပါ', 'ပူး', 'ခွေ', 'ပတ်', 'နက္ခတ်', 'နတ်ခတ်', 'နက်ခတ်', 'နတ်ခက်', 'နက်ခ', 'ထိုင်းနက္ခတ်', 'ထိုင်းနတ်ခတ်', 'ညီအစ်ကို', 'စုံမ', 'မစုံ', 'ထိပ်', 'နောက်', 'ဘရိတ်', 'ပွင့်', 'ပါဝါ', 'စုံစုံ', 'မမ']; // Pho Nov 6: နတ်ခတ် = နက္ခတ်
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

/* Pho Oct 29 hot toggle: MY hot rule — open flag + single per-line cap.
   ပိတ် (open false/unset) = fully blocked; ဖွင့် + cap = per-line cap;
   ဖွင့် + no cap = unlimited. Fail-closed on fetch failure (blocked).
   Non-hot numbers are unlimited. */
async function getMyHotRule() {
    try {
        const agents = await direct.withRetry(() => direct.directList('agents', tenantId));
        const me = (agents || []).find((a) => (a.name || '') === agentName);
        return { open: !!(me && me.hot_open), cap: Number(me && me.blocked_limit) || 0 };
    } catch (e) { return { open: false, cap: 0 }; }
}

/** Get blocked numbers for a session (synced from Master via PocketBase). */
async function getAgentBlocked(sessionId) {
    try {
        const s = await direct.withRetry(() => direct.directGet('sessions', sessionId));
        if (s && s.blocked_numbers) {
            const arr = JSON.parse(s.blocked_numbers);
            if (Array.isArray(arr)) return arr.filter((n) => /^\d{2}$/.test(n));
        }
    } catch (e) {}
    return [];
}

/** Session lock: 11:59 AM / 3:59 PM cutoff + lock after winning numbers. */
// Server-direct (Pho Oct 27): this MUST throw on a failed read, not fail open.
// The old local-first catch-all ({locked:false} on any error) was never exercised
// locally, but server reads fail on line blips — and a failed lock check must
// never silently pass. Callers handle the throw: savePendingBatch blocks the
// save (fail-closed, the enforcement point); submitEntry/saveBoard only stage
// pending entries, so they proceed and let the save gate enforce.
// Pho Oct 29 speed (TEST15): session + wins in parallel (was sequential).
async function isAgentSessionLocked(sessionId, sessP) {
    const [s, wins] = await Promise.all([
        sessP || direct.withRetry(() => direct.directGet('sessions', sessionId)),
        _getWins(sessionId),
    ]);
    if (!s) return { locked: false };
    // manually closed by bookie → locked
    if (s.closed) return { locked: true, reason: 'အချိန်ပြည့်လို့ပိတ်သွားပါပြီ' };
    if (wins && wins.length) return { locked: true, reason: 'ပေါက်ဂဏန်း ထည့်ပြီးပြီ' };
    if (s.date) {
        const isAM = (s.timeType || '') === 'မနက်ပိုင်း';
        const [hh, mm] = isAM ? [11, 59] : [15, 59];
        // s.date is DD.MM.YYYY — parse properly (new Date("08.10.2026T11:59:00") is Invalid)
        const parts = String(s.date).split('.');
        let cutoff;
        if (parts.length === 3) {
            cutoff = new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]), hh, mm, 0);
        } else {
            cutoff = new Date(s.date + `T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`);
        }
        if (!isNaN(cutoff.getTime()) && new Date() > cutoff) return { locked: true, reason: 'ထိုးခွင့် ပိတ်ပြီ' };
    }
    return { locked: false };
}

/* ================= Boot ================= */

document.addEventListener('DOMContentLoaded', init);

/** Server-direct winning-number lookup: session id IS the server id
 * (no _pbId fallback needed — that was a local-first artifact). */
// Pho Nov 23 rule: winning number = NEWEST only, per session.
// _getWins returns all rows for the session; pick the row with the
// greatest `updated` (last write wins) — never rely on list order, never
// on `created`, never on "earliest": saveWinning updates the OLDEST row,
// so after a correction the newest number lives in the oldest row; and a
// session-id change can create a newer row instead. `updated` is stamped
// by PocketBase on every save and is right in BOTH cases. `created` is
// the fallback. Returns the 2-digit number string, or null.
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
        return await direct.withRetry(() => direct.directList('winning_numbers', tenantId, { filter: `session = "${sessionId}"` }));
    } catch (e) { return []; }
}

/**
 * Login as the tenant-specific agent account.
 * Each buyer (tenant) has their own agent account for data isolation.
 * Credentials are derived from the link code (tenant PB ID).
 */
async function loginAsTenantAgent() {
    const code = localStorage.getItem(LS_TENANT) || '';
    if (!code) return; // No link code yet — user needs to connect first
    const parsed = parseAgentCode(code);
    if (!parsed) return;
    const { tenantId, agentNum, secret } = parsed;
    const email = agentEmailForNum(tenantId, agentNum);
    // If already logged in as the correct agent, skip
    const current = pb.getUser();
    if (current && current.email === email && pb.isLoggedIn()) return;
    // v193 (Pho Dec 15): do NOT logout first — a failed login (no line)
    // used to destroy the good token and ask for the code again.
    // pb.login overwrites the token on success; failure keeps the old one.
    await pb.login(email, agentPasswordForNum(tenantId, agentNum, secret));
}

/** Check if current agent is disabled; if so, log out. */
async function checkAgentDisabled() {
    try {
        const u = pb.getUser();
        if (!u || !u.id || !pb.isLoggedIn()) return false;
        const rec = await pb.getOne('users', u.id);
        if (rec && rec.disabled) {
            pb.logout();
            showToast('🔴 Disabled — Admin က ပိတ်ထားတယ်');
            // Reload to show login screen
            setTimeout(() => location.reload(), 1500);
            return true;
        }
    } catch (e) { /* ignore - don't block on check failure */ }
    return false;
}

async function init() {
    window.appReady = true; // Pho Oct 18: signals app.js loaded (for offline screen)
    pb.loadBaseUrl(); // custom server URL override (if Pho set one)
    pb.loadAuth();
    // Auto-login as the tenant-specific agent account (if link code is saved)
    // Each buyer has their own agent account for tenant isolation.
    // Pho Oct 19: If a code is saved but login fails, show the link screen
    // with the error (not the app with silent "Local only").
    let autoLoginFailed = false;
    let autoLoginError = '';
    try {
        await loginAsTenantAgent();
    } catch (e) {
        const code = localStorage.getItem(LS_TENANT);
        const parsed = code ? parseAgentCode(code) : null;
        const cur = pb.getUser();
        const wrongUser = !!(parsed && cur && cur.email && cur.email !== agentEmailForNum(parsed.tenantId, parsed.agentNum));
        const authDead = e && (e.code === 400 || e.code === 401 || e.code === 403);
        if (code && (authDead || wrongUser)) {
            autoLoginFailed = true;
            autoLoginError = e.message || String(e);
        }
        // else: no line / server hiccup with a saved code — enter the app
        // anyway (Pho Dec 15: never ask again); login retries on
        // reconnect / foreground below.
    }
    // Server-direct (Pho Oct 27): no local DB to open — PocketBase is the source of truth.
    const savedCode = localStorage.getItem(LS_TENANT) || '';
    const parsedCode = parseAgentCode(savedCode);
    tenantId = parsedCode ? parsedCode.tenantId : savedCode;
    agentName = localStorage.getItem(LS_AGENT_NAME) || '';
    currentSessionId = localStorage.getItem(LS_SESSION) || '';

    if (tenantId && agentName && !autoLoginFailed) {
        showApp();
        await refreshSession();
        // Realtime: winning numbers / session / record / player changes arrive
        // in ~1-2s and refresh only the visible view (no poll, no sync queue).
        // pb.js fires onEvent with no arguments, so the handler is
        // collection-agnostic by design — refreshCurrentTab decides by view.
        try {
            direct.directSubscribe(
                ['winning_numbers', 'sessions', 'lottery_records', 'players'],
                () => { refreshCurrentTab(); }
            );
        } catch (e) { /* realtime optional — visibility/online refresh covers it */ }
        // Pho Dec 22: reminder bar removed (အနှောက်အယှက်ဖြစ်လို့) — no countdown.
        refreshActiveScreen();
        if (window.__boardRestoreTry) window.__boardRestoreTry();
    } else {
        showLinkScreen();
        // Pho Oct 19: If auto-login failed, pre-fill the dead code and show the error
        if (autoLoginFailed) {
            const deadCode = localStorage.getItem(LS_TENANT) || '';
            const deadName = localStorage.getItem(LS_AGENT_NAME) || '';
            try {
                document.getElementById('tenantCodeInput').value = deadCode;
                document.getElementById('agentNameInput').value = deadName;
            } catch (e) {}
            setTimeout(() => showLinkError('Auto-login မရပါ: ' + autoLoginError + ' — Code ပြန်စစ်ပါ'), 300);
        }
    }
    updateSyncPill();
    // Server-direct backups (no polling): line back + foreground return
    // refresh the current view so stale data doesn't linger.
    window.addEventListener('online', async () => {
        try { await loginAsTenantAgent(); } catch (e) { /* retry next time */ }
        if (pb.isLoggedIn()) refreshCurrentTab();
    });
    window.addEventListener('offline', updateSyncPill);
    // Phone sleep → foreground: refresh immediately
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            (async () => {
                try { await loginAsTenantAgent(); } catch (e) { /* keep app, retry later */ }
                if (!pb.isLoggedIn()) return;
                const disabled = await checkAgentDisabled();
                if (!disabled) refreshCurrentTab();
            })();
        }
    });
}

function showLinkScreen() {
    document.getElementById('linkScreen').hidden = false;
    document.getElementById('appScreen').hidden = true;
}

function showApp() {
    document.getElementById('linkScreen').hidden = true;
    document.getElementById('appScreen').hidden = false;
    document.getElementById('headerAgentName').textContent = agentName;
    document.getElementById('headerTenantName').textContent = '🔗 ' + tenantId;
    // Pho Oct 28: replace the cryptic tenant id with the shop name when it
    // can be read — the tenant's buyer user row carries name = shop name
    // (agent users list is tenant-scoped, so this stays inside the tenant).
    // Fail-silent: the id stays if the lookup fails. Non-blocking.
    (async () => {
        try {
            const users = await direct.directList('users', tenantId);
            const rows = users.items || users || [];
            const buyer = rows.find(u => {
                const em = (u.email || '');
                const nm = (u.name || '').trim();
                return em && !em.includes('agent_') && nm && !nm.toLowerCase().startsWith('agent ');
            });
            const el = document.getElementById('headerTenantName');
            if (buyer && buyer.name && el) el.textContent = '🏪 ' + buyer.name.trim();
        } catch (e) { /* keep id */ }
    })();
    // Pho Oct 18: show FULL link code (with -N-SECRET), not just tenantId
    document.getElementById('settingsTenantCode').textContent = localStorage.getItem(LS_TENANT) || tenantId;
    document.getElementById('settingsAgentName').textContent = agentName;
}

/* ================= Connect via link code ================= */

window.connectAgent = async function connectAgent() {
    const code = document.getElementById('tenantCodeInput').value.trim();
    const name = document.getElementById('agentNameInput').value.trim();

    if (!code) return showLinkError('Link Code ထည့်ပါ');
    if (!name) return showLinkError('နာမည် ထည့်ပါ');

    const btn = document.getElementById('connectBtn');
    btn.disabled = true;
    btn.textContent = 'ချိတ်နေတယ်…';

    try {
        // Parse agent code: "<tenantId>-<n>" or legacy "<tenantId>"
        const parsed = parseAgentCode(code);
        if (!parsed) return showLinkError('Code မှားနေတယ်');
        const tid = parsed.tenantId;
        // Server-direct: no local tenant cache to verify against. Login
        // below IS the verification — a bad code fails login and is removed,
        // exactly as before (the old 'Main (xxxx…)' display name was unused).
        tenantId = tid;
        agentName = name;
        // Pho Oct 19: Save code optimistically for loginAsTenantAgent() to read,
        // but REMOVE it if login fails (don't leave bad code saved).

        // Login as this tenant's agent account for isolated sync
        // Pho Oct 19: MUST succeed — if login fails, show the error and stop.
        // (Previously the failure was swallowed and app lied "ချိတ်ပြီးပြီ".)
        localStorage.setItem(LS_TENANT, code);
        localStorage.setItem(LS_AGENT_NAME, name);
        try {
            await loginAsTenantAgent();
        } catch (e) {
            localStorage.removeItem(LS_TENANT);
            localStorage.removeItem(LS_AGENT_NAME);
            btn.disabled = false;
            btn.textContent = 'ချိတ်မယ်';
            return showLinkError('Login မရပါ: ' + (e.message || e));
        }
        // Verify login actually worked
        if (!pb.isLoggedIn()) {
            localStorage.removeItem(LS_TENANT);
            localStorage.removeItem(LS_AGENT_NAME);
            btn.disabled = false;
            btn.textContent = 'ချိတ်မယ်';
            return showLinkError('Login မဝင်ပါ — Code မှားနေနိုင်တယ်');
        }
        // Login succeeded — code stays saved

        showApp();
        try {
            direct.directSubscribe(
                ['winning_numbers', 'sessions', 'lottery_records', 'players'],
                () => { refreshCurrentTab(); }
            );
        } catch (e) { /* realtime optional — visibility/online refresh covers it */ }
        await refreshSession();
        refreshCurrentTab();
        if (window.__boardRestoreTry) window.__boardRestoreTry();
        showToast('✅ ချိတ်ဆက်ပြီးပြီ');
    } catch (e) {
        showLinkError('ချိတ်မရပါ: ' + e.message);
    } finally {
        btn.disabled = false;
        btn.textContent = 'ချိတ်ဆက်မည်';
    }
};

function showLinkError(msg) {
    const errEl = document.getElementById('linkError');
    errEl.textContent = msg;
    errEl.hidden = false;
}

window.disconnectAgent = async function disconnectAgent() {
    if (!confirm('ထွက်မှာလား?')) return;
    localStorage.removeItem(LS_TENANT);
    localStorage.removeItem(LS_AGENT_NAME);
    localStorage.removeItem(LS_SESSION);
    // Server-direct (Pho Oct 27): do NOT touch the shared '2dProV2' IndexedDB —
    // the live agent app on the same origin still uses it, and this app reads
    // nothing from it. Next login reads its own tenant data from the server.
    location.reload();
};

/* ================= Sessions ================= */

/** Pick the latest open session for this tenant (local-first). */
async function refreshSession() {
    try {
        const sessions = await getAgentSessions();
        // Fetch failed (line blip) — keep the previous session, do NOT clear.
        if (_sessionsFetchFailed) return;
        const open = sessions.filter((s) => s.is_open !== false);
        const pick = open[0] || sessions[0] || null;

        // H2 fix (Oct 28): never move the working session while unsaved
        // pending entries exist — a realtime flip must not redirect a batch
        // the agent typed for another session. (The banner still shows pick,
        // the newest session; only the save target is preserved.)
        if (pick && pick.id !== currentSessionId && !pendingEntries.length) {
            currentSessionId = pick.id;
            localStorage.setItem(LS_SESSION, pick.id);
        }
        const banner = document.getElementById('sessionBannerText');
        if (pick) {
            // Prominent winning-number display: 🏆 67 — so agents see it the moment it syncs in.
            let winHtml = '';
            try {
                const wins = await _getWins(pick.id);
                // Pho Nov 23 rule: NEWEST only — show just the newest number,
                // never a stale duplicate alongside it.
                const _nw = newestWinNum(wins);
                if (_nw) {
                    winHtml = ' &nbsp;🏆 <b>' + escHtml(_nw) + '</b>';
                    // 🔔 NEW winning number alert (first sighting only)
                    if (!_agentRemind.knownWins[pick.id]) {
                        _agentRemind.knownWins[pick.id] = true;
                        showToast('🏆 ပေါက်သီး ထွက်ပြီ: ' + _nw);
                        try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch (e) {}
                    }
                }
            } catch (e) { /* ignore */ }
            banner.innerHTML = '📌 <b>' + escHtml(pick.name || 'Session') + '</b>' + winHtml;
        } else {
            currentSessionId = null;
            localStorage.removeItem(LS_SESSION);
            banner.textContent = 'Session မရှိသေးပါ — Main ဖွင့်မှ ပေါ်မယ်';
        }
    } catch (e) {
        console.warn('[agent] refreshSession failed', e);
    }
}

// Server-direct guard (Oct 27 rebuild): server reads can fail on line blips
// where local reads almost never did. When a fetch fails, refreshSession
// must NOT treat the result as "no sessions" and clear the agent's session.
let _sessionsFetchFailed = false;
// H5: last-known-good archived set. On an archive-read blip, dropdowns
// reuse this instead of showing archived sessions (fail-OPEN before).
let _lastArchivedSet = null;

async function getAgentSessions() {
    _sessionsFetchFailed = false;
    try {
        // Pho Oct 27 / Dec 15: Master Hide (archived) sessions never appear in Agent lists; no file-delete in Agent.
        // Archive rows read from the server (app_settings key 'archived_<sessionId>').
        // Pho Oct 28 speed (Agent v157, Master v211 pattern): the archive
        // list and the sessions list are independent — fetch in parallel.
        // H5 fail-CLOSED semantics preserved exactly: an archive-read blip
        // reuses the last-known-good filter, or shows nothing with no prior
        // good read; a sessions-read failure still returns [] via the outer
        // catch (the parallel fetch fires both, the failed result is dropped).
        const [archRes, sessRes] = await Promise.all([
            direct.withRetry(() => direct.directList('app_settings', tenantId)).catch(() => null),
            direct.withRetry(() => direct.directList('sessions', tenantId)).catch(() => null),
        ]);
        let archived = new Set();
        if (archRes) {
            for (const r of archRes) {
                if (r.key && r.key.indexOf('archived_') === 0) archived.add(r.key.slice(9));
            }
            _lastArchivedSet = archived;
        } else {
            _sessionsFetchFailed = true;
            // H5 fail-CLOSED: never render a list that may contain archived
            // sessions. Reuse the last-known-good filter; with no prior good
            // read, show nothing (refreshSession keeps the current session).
            if (_lastArchivedSet) { archived = new Set(_lastArchivedSet); }
            else { return []; }
        }
        if (!sessRes) throw new Error('sessions fetch failed');
        const sessions = sessRes.filter((s) => !archived.has(s.id));
        // Pho Oct 21: NEVER show two sessions for the same day-part.
        // If a duplicate ever slips in, keep the one holding this agent's
        // records (tie: the earliest created) and hide the twin.
        const groups = new Map();
        for (const s of sessions) {
            const key = (s.date || '') + '|' + (s.timeType || '');
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(s);
        }
        const out = [];
        for (const grp of groups.values()) {
            if (grp.length === 1) { out.push(grp[0]); continue; }
            let best = grp[0], bestCount = -1;
            for (const s of grp) {
                let cnt = 0;
                try { cnt = (await direct.withRetry(() => direct.directList('lottery_records', tenantId, { filter: `session = "${s.id}"` }))).length; } catch (e) { _sessionsFetchFailed = true; }
                if (cnt > bestCount || (cnt === bestCount && (s.created || 0) < (best.created || 0))) { best = s; bestCount = cnt; }
            }
            out.push(best);
        }
        // PB created is an ISO string: subtraction = NaN (no-op sort), so the
        // banner auto-pick took the oldest session. String compare orders
        // newest first, so the banner picks the newest open session.
        return out.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
    } catch (e) {
        _sessionsFetchFailed = true;
        return [];
    }
}

/** PB filter fragment for this agent only (server-side, so list downloads
 * carry just this agent's rows instead of the whole tenant/session).
 * Client-side agent filters stay as-is — same predicate, defense in depth. */
function agentNameFilter() {
    return 'agent_name = "' + String(agentName || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** This agent's records in a session, entry order (oldest first). */
async function getSessionRecords(sessId) {
    try {
        const recs = await direct.withRetry(() => direct.directList('lottery_records', tenantId, { filter: `session = "${sessId}" && ${agentNameFilter()}`, sort: 'created' }));
        return recs
            .filter((r) => (r.agent_name || '') === agentName)
            .sort((a, b) => (a.created || 0) - (b.created || 0));
    } catch (e) {
        return [];
    }
}

/* ================= Screens (home menu navigation) ================= */

let activeScreen = 'home';

/** Open a feature screen. */
window.openScreen = function openScreen(name) {
    activeScreen = name;
    document.querySelectorAll('.screenpane').forEach((p) => { p.hidden = true; });
    const pane = document.getElementById('screen-' + name);
    if (pane) pane.hidden = false;
    window.scrollTo(0, 0);
    if (name === 'entry') hideEntryKeyboard(); // keypad hidden by default
    refreshActiveScreen();
};

/** Back to the home menu screen. */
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

/** Toggle the entry-screen keypad (⌨️ button next to the player select).
 *  The keypad is a fixed bottom overlay: it sticks to the screen bottom
 *  and stays dead still (never moves when records are added);
 *  closing it hides it completely (display:none). */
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

window.addEventListener('scroll', () => {
    const btn = document.getElementById('scrollTopBtn');
    if (btn) btn.hidden = window.scrollY < 300;
}, { passive: true });

/** Server-direct (Pho Oct 27): on a realtime event, refresh the session
 *  banner + ONLY the currently visible view — never a full sync, never a
 *  reload. Burst-coalesced: while a refresh runs, further events queue
 *  exactly one follow-up run. Entry view keeps typed input safe:
 *  refreshEntryScreen never touches the number/amount boxes, and a failed
 *  sessions read skips the entry rebuild so a line blip cannot blank the
 *  session dropdown (memory state stays intact either way).
 *  TOP-LEVEL on purpose: connectAgent calls this too, and a function nested
 *  inside init() would be invisible there (the old app's autoSyncRefresh had
 *  exactly that latent first-link bug — see report). */
let _rtRunning = false, _rtPending = false;
async function refreshCurrentTab() {
    if (_rtRunning) { _rtPending = true; return; }
    _rtRunning = true;
    try {
        // Pho Oct 28 speed: on home, the banner refresh and the menu
        // subtitle (players count) are independent — run in parallel.
        // Other screens keep the sequential order (entry depends on the
        // refreshed session via the H2 guard below).
        if (activeScreen === 'home') {
            await Promise.all([refreshSession(), updateMenuSubs()]);
        } else {
            await refreshSession();
        }
        if (activeScreen !== 'home') {
            if (activeScreen === 'entry') { if (!_sessionsFetchFailed) await refreshEntryScreen(); }
            else if (activeScreen === 'records') { await renderRecordsView(); }
            else if (activeScreen === 'players') { await renderPlayers(); }
            else if (activeScreen === 'daily') { await renderDaily(); }
            else if (activeScreen === 'weekly') { await renderWeekly(); }
        }
    } finally {
        _rtRunning = false;
        if (_rtPending) { _rtPending = false; refreshCurrentTab(); }
    }
}

/** Re-render whichever screen is currently visible. */
function refreshActiveScreen() {
    if (activeScreen === 'home') { updateMenuSubs(); }
    else if (activeScreen === 'entry') refreshEntryScreen();
    else if (activeScreen === 'records') renderRecordsView();
    else if (activeScreen === 'players') renderPlayers();
    else if (activeScreen === 'daily') renderDaily();
    else if (activeScreen === 'weekly') renderWeekly();
}

async function updateMenuSubs() {
    try {
        const players = await getPlayers();
        const el = document.getElementById('menuPlayersSub');
        if (el) el.textContent = players.length ? players.length + ' ယောက်' : 'လူ ထည့်ရန်';
    } catch (e) { /* ignore */ }
}

/* ================= Players (လူစာရင်း) ================= */

let editingPlayerId = null;

// Server-direct fetch-failure flag (Oct 27 rebuild): getPlayers keeps its
// catch → [] contract for its callers, but views that must not blank on a
// failed read (renderPlayers) check this flag instead of trusting [].
let _playersFetchFailed = false;

async function getPlayers() {
    _playersFetchFailed = false;
    try {
        const all = await direct.withRetry(() => direct.directList('players', tenantId, { filter: agentNameFilter() }));
        return all
            .filter((p) => (p.agent_name || '') === agentName)
            .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    } catch (e) {
        _playersFetchFailed = true;
        console.warn('[agent] getPlayers failed', e);
        return [];
    }
}

window.openPlayerModal = function openPlayerModal(editId) {
    editingPlayerId = editId || null;
    document.getElementById('playerModalTitle').textContent = editId ? '✏️ လူ ပြင်မည်' : '👥 လူအသစ်';
    document.getElementById('playerNameInput').value = '';
    document.getElementById('playerPhoneInput').value = '';
    document.getElementById('playerCommInput').value = '';
    document.getElementById('playerMultInput').value = '';
    if (editId) {
        direct.directGet('players', editId).then((p) => {
            if (p) {
                document.getElementById('playerNameInput').value = p.name || '';
                document.getElementById('playerPhoneInput').value = p.phone || '';
                document.getElementById('playerCommInput').value = p.commission != null ? p.commission : '';
                document.getElementById('playerMultInput').value = p.multiplier != null ? p.multiplier : '';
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

// Server-direct (Pho Oct 27): PocketBase returns field-level validation
// detail in e.data.data (e.g. {phone: {message: '...'}}) but its top-level
// message is just the generic 'Failed to create record.' — surface the
// field detail so a failed save says WHICH field broke, not just that it did.
function pbFieldDetail(e) {
    const fields = e && e.data && e.data.data;
    if (!fields || typeof fields !== 'object') return '';
    return Object.keys(fields).map((f) => {
        const v = fields[f];
        return f + ': ' + ((v && v.message) ? v.message : 'invalid');
    }).join(', ');
}

window.savePlayer = async function savePlayer() {
    const name = document.getElementById('playerNameInput').value.trim();
    const phone = document.getElementById('playerPhoneInput').value.trim();
    const commRaw = document.getElementById('playerCommInput').value.trim();
    const multRaw = document.getElementById('playerMultInput').value.trim();
    const commission = commRaw === '' ? 0 : parseFloat(commRaw) || 0;
    const multiplier = multRaw === '' ? 80 : parseFloat(multRaw) || 80;
    if (!name) { showToast('နာမည် ထည့်ပါ'); return; }
    try {
        if (editingPlayerId) {
            // Server-direct: fetch the server row, merge the form fields, save.
            // Fallback keeps tenant/agent_name so a 404-recreate stays scoped.
            const existing = await direct.withRetry(() => direct.directGet('players', editingPlayerId))
                .catch(() => ({ tenant: tenantId, agent_name: agentName }));
            await direct.withRetry(() => direct.directSave('players', Object.assign({}, existing, {
                id: editingPlayerId, name, phone, commission, multiplier
            })));
            showToast('✅ ပြင်ပြီးပြီ');
        } else {
            // created is dropped by directCreate (PB owns it) — field set otherwise exact.
            const playerId = uid(); // M2: mint ONCE outside withRetry
            await direct.withRetry(() => direct.directCreate('players', {
                id: playerId,
                tenant: tenantId,
                agent_name: agentName,
                name, phone, commission, multiplier
            }));
            showToast('✅ လူ ထည့်ပြီးပြီ');
        }
        closePlayerModal();
        await renderPlayers();
        updateSyncPill();
    } catch (e) {
        showToast('❌ သိမ်းမရပါ: ' + (pbFieldDetail(e) || e.message));
    }
};

window.deletePlayer = async function deletePlayer(id) {
    const p = await direct.directGet('players', id).catch(() => null);
    if (!p) return;
    // Pho Oct 26: refuse when the player still has records — the server
    // rejects such deletes (required relation).
    // Records link players by player_name (text), not by id.
    try {
        const recs = await direct.withRetry(() => direct.directList('lottery_records', tenantId)).catch(() => []);
        const mine = recs.filter(r => r && r.player_name === p.name && (!p.tenant || !r.tenant || r.tenant === p.tenant));
        if (mine.length) { showToast('❌ စာရင်း ရှိသေးလို့ ဖျက်မရဘူး (' + mine.length + ' ကွက်) — စာရင်းတွေ အရင် ဖျက်ပါ'); return; }
    } catch (e) { /* check failed: fall through — directDelete errors toast below */ }
    if (!confirm('"' + p.name + '" ကို ဖျက်မှာလား?')) return;
    try {
        await direct.withRetry(() => direct.directDelete('players', id));
    } catch (e) {
        showToast('❌ ဖျက်မရပါ: ' + e.message);
        return;
    }
    await renderPlayers();
    showToast('🗑️ ဖျက်ပြီးပြီ');
};

async function renderPlayers() {
    const listEl = document.getElementById('playersList');
    const emptyEl = document.getElementById('playersEmpty');
    // Pho Oct 28 speed: players list + current-session records are
    // independent — fetch in parallel. The failed-read guard stays: a
    // failed players read still keeps the previous list.
    const [players, sessRecs] = await Promise.all([
        getPlayers(),
        currentSessionId ? getSessionRecords(currentSessionId) : Promise.resolve([]),
    ]);
    // Server-direct: a failed players read must not blank the list.
    if (_playersFetchFailed) { showToast('❌ ဆာဗာ ဆက်မရပါ'); return; }
    const totals = {};
    sessRecs.forEach((r) => {
        const k = r.player_name || '';
        totals[k] = totals[k] || { amount: 0, count: 0 };
        totals[k].amount += Number(r.amount) || 0;
        totals[k].count += 1;
    });

    if (!players.length) {
        listEl.innerHTML = '';
        emptyEl.hidden = false;
        return;
    }
    emptyEl.hidden = true;
    listEl.innerHTML = players.map((p) => {
        const t = totals[p.name] || { amount: 0, count: 0 };
        return '<div class="player-row">' +
            '<div class="player-info" onclick="openPlayerModal(\'' + p.id + '\')">' +
                '<div class="player-name">👤 ' + escHtml(p.name) + '</div>' +
                (p.phone ? '<div class="player-phone">📞 ' + escHtml(p.phone) + '</div>' : '') +
                '<div class="player-sess">ဒီ session: ' + formatMoney(t.amount) + '</div>' +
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
    // Pho Oct 28 speed: player list + session list are independent.
    const [players, sessions] = await Promise.all([getPlayers(), getAgentSessions()]);
    pSel.innerHTML = '<option value="">-- ထိုးသား ရွေးပါ --</option>' +
        players.map((p) => '<option value="' + escHtml(p.name) + '">' + escHtml(p.name) + '</option>').join('') +
        '<option value="__new__">+ လူသစ်…</option>';
    if (prevPlayer && Array.from(pSel.options).some((o) => o.value === prevPlayer)) {
        pSel.value = prevPlayer;
    } else {
        const bv = ($('boardPlayer') || {}).value || '';
        if (bv && bv !== '__new__' && Array.from(pSel.options).some((o) => o.value === bv)) pSel.value = bv;
    }

    // Session select — the dropdown must always show the session saves go
    // to (currentSessionId). Restoring a stale previous value let the
    // dropdown and the save target disagree after a realtime flip (H2).
    const sSel = $('entrySessionSelect');
    sSel.innerHTML = sessions.map((s) =>
        '<option value="' + s.id + '">' + escHtml(s.name || 'Session') + '</option>').join('') ||
        '<option value="">Session မရှိပါ</option>';
    if (currentSessionId) {
        sSel.value = currentSessionId;
    }

    await renderEntryTable();
    renderPlayerPanel('entry');
    syncEntryBoardPerson('entry');
}

window.onEntrySessionChange = function onEntrySessionChange(sel) {
    if (!sel.value) return;
    currentSessionId = sel.value;
    localStorage.setItem(LS_SESSION, currentSessionId);
    refreshEntryScreen();
};

/** Entry table: PENDING entries (typed, not saved yet).
 *  Press ထည့်မည် to add to this table; press 💾 Save (top) to store as a batch. */
async function renderEntryTable() {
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
                '<td>' + escHtml(e0.player_name || 'ကိုယ်တိုင်') + '</td>' +
                '<td class="cell-no">' + escHtml(ft) + ' (' + g.entries.length + ')</td>' +
                '<td class="cell-amt">' + formatMoney(gTotal) + '</td>' +
                '<td class="cell-del"><button class="rec-del" onclick="deletePendingGroup(\'' + idxList + '\')" title="ဖျက်မည်">×</button></td>' +
            '</tr>';
        }
        const e = g.entries[0]; const i = g.indices[0];
        return '<tr>' +
            '<td>' + escHtml(e.player_name || 'ကိုယ်တိုင်') + '</td>' +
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

/** Next batch number for (agent, session, player). */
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
    let addedCount = 0;
    allowedItems.forEach((it) => {
        if (addPendingUnique(playerName, it.number, it.amount, isFormulaLine)) addedCount++;
    });
    // Pho: duplicates allowed — no safety-net dedup
    clearInputs();
    await renderEntryTable();
    const skipped = invalidLines.length + (items.length - validItems.length) + blockedHit.length;
    const blkParts = [];
    if (blockedHit.length) blkParts.push([...new Set(blockedHit)].join(',') + ' ပိတ်');
    if (overHit.length) blkParts.push([...new Set(overHit)].join(',') + ' တကွက် ' + formatMoney(hotE.cap) + ' ကျော်');
    const blkMsg = blkParts.length ? ' (🚫 ' + blkParts.join(' · ') + ')' : '';
    showToast('✅ ထည့်ပြီးပြီ' +
        (skipped ? ' (⚠️ ' + skipped + ' လိုင်း ကျန်)' : '') + blkMsg);
};

/**
 * 💾 Save (top button) — persist all pending entries as NEW batches
 * (one batch number per player), then clear the table and reset the total.
 */
/* Pho Oct 29 speed: PocketBase batch create — up to 50 records in ONE
   HTTP request (POST /api/batch). The batch runs transactionally on the
   server (all-or-nothing), so a failed batch leaves nothing behind and
   the caller can safely fall back to single creates. Throws on any HTTP
   failure, unexpected response shape, or any subrequest status >= 400.
   Auth header format matches pb.js _req (raw token, no Bearer prefix);
   15s timeout per chunk like _req. Lives here, NOT in shared/direct.js,
   so the live apps' pinned direct.js is untouched (agent2 imports shared
   files from the live tree). */
async function createRecordsBatch(recs, timeoutMs) {
    const token = pb.getToken();
    const base = pb.getBaseUrl();
    const out = [];
    for (let i = 0; i < recs.length; i += 50) {
        const chunk = recs.slice(i, i + 50);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs || 15000);
        let res;
        try {
            res = await fetch(base + '/api/batch', {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'Authorization': token } : {}),
                body: JSON.stringify({ requests: chunk.map((rec) => ({ method: 'POST', url: '/api/collections/lottery_records/records', body: rec })) }),
                signal: controller.signal
            });
        } catch (e) {
            clearTimeout(timeoutId);
            const err = new Error(e.name === 'AbortError' ? 'Request timed out' : 'Network unreachable: ' + e.message);
            err.code = e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
            throw err;
        }
        clearTimeout(timeoutId);
        if (!res.ok) throw new Error('batch HTTP ' + res.status);
        const arr = await res.json();
        if (!Array.isArray(arr) || arr.length !== chunk.length) throw new Error('batch shape');
        for (let j = 0; j < arr.length; j++) {
            const st = arr[j] && arr[j].status;
            if (!(st >= 200 && st < 300)) throw new Error('batch subrequest ' + st);
            out.push(chunk[j].id);
        }
    }
    return out;
}

window.savePendingBatch = async function savePendingBatch() {
    if (saveInFlight) return;
    // Pho Oct 18: set the guard SYNCHRONOUSLY before any await —
    // two rapid taps must not both pass.
    saveInFlight = true;
    // Pho Oct 29 speed (TEST16): local checks first — no fetch when
    // there is nothing valid to save.
    if (!pendingEntries.length) { saveInFlight = false; showToast('စာရင်း မရှိသေးပါ'); return; }
    if (pendingEntries.some((e) => !(e.player_name || '').trim() || e.player_name === '__new__')) { saveInFlight = false; showToast('❌ အမည် မပါ တဲ့ စာရင်း ရှိ — ဖျက် ပြီး ပြန် ထည့်'); return; }
    if (!currentSessionId) { saveInFlight = false; showToast('⚠️ Session မရှိသေးပါ'); return; }
    // Pho Oct 29 speed: the three pre-flight reads are independent — run
    // them together instead of one-by-one. Decisions are evaluated in the
    // OLD order (disabled -> session -> lock -> limits) so every toast
    // and fail-closed outcome is identical; only the waiting shrinks.
    // (Old code let a disabled-check throw stick the guard; a failed
    // read now fails closed with the guard reset instead.)
    // Pho Oct 29 speed (TEST15): one shared session fetch feeds both the
    // session check and the lock check (was two identical session gets).
    const sessP = direct.withRetry(() => direct.directGet('sessions', currentSessionId));
    // Pho Oct 29 speed (TEST16): session records join the pre-flight
    // Promise.all (was a separate hop after it) — 1 hop saved.
    const [disabledRes, sessRes, lockRes, sessRecsRes] = await Promise.all([
        checkAgentDisabled().then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
        sessP.then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
        isAgentSessionLocked(currentSessionId, sessP).then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
        getSessionRecords(currentSessionId).then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
    ]);
    if (!disabledRes.ok) { saveInFlight = false; showToast('❌ ဆာဗာ ဆက်မရပါ: ' + disabledRes.e.message); return; }
    if (disabledRes.v) { saveInFlight = false; return; }
    // Session result from the parallel pre-flights above (Pho Oct 19
    // Option B semantics kept: 404 = genuinely missing, other errors fail
    // closed). A throw here must never leave saveInFlight stuck.
    let sessCheck = null;
    if (!sessRes.ok) {
        const se = sessRes.e;
        if (se && (se.code === 404 || /not found/i.test(se.message || ''))) {
            sessCheck = null; // genuinely missing → the !sessCheck path below
        } else {
            console.error('[agent] savePendingBatch session check failed', se);
            saveInFlight = false;
            showToast('❌ ဆာဗာ ဆက်မရပါ: ' + se.message);
            return;
        }
    } else {
        sessCheck = sessRes.v;
    }
    if (!sessCheck) { saveInFlight = false; showToast('⚠️ Session မတွေ့ပါ — ပြန်ရွေးပါ'); currentSessionId = null; localStorage.removeItem(LS_SESSION); await refreshSession(); return; }
    if (!lockRes.ok) {
        console.error('[agent] savePendingBatch pre-flight failed', lockRes.e);
        saveInFlight = false;
        showToast('❌ ဆာဗာ ဆက်မရပါ: ' + lockRes.e.message);
        return;
    }
    const lkS = lockRes.v;
    if (lkS.locked) { saveInFlight = false; showToast('🔒 ' + lkS.reason + ' — သိမ်း မရပါ'); return; }
    // Pho Oct 29 limit redesign: no cumulative save gate — hot numbers are
    // capped per line at stage time by my hot rule. The single
    // sessRecs came from the parallel pre-flight fetch above (batch numbers).
    const sessRecs = sessRecsRes.v;

    const createdIds = [];
    try {
        // Group pending by player, preserving first-appearance order
        const order = [];
        const byPlayer = {};
        pendingEntries.forEach((e) => {
            const k = e.player_name || '';
            if (!byPlayer[k]) { byPlayer[k] = []; order.push(k); }
            byPlayer[k].push(e);
        });
        // Pho Oct 29 speed: batch numbers come from the single sessRecs
        // fetch above (no per-player download). Records are built once
        // (same fields, same ids) then created via one batch request per
        // 50 (fallback: chunks of 5): same rows, same batch numbers,
        // same rollback set — only the wait shrinks.
        const batchNos = {};
        const bns = await Promise.all(order.map((k) => getNextBatchNo(k || null, sessRecs)));
        order.forEach((k, i) => { batchNos[k] = bns[i]; });
        const recs = [];
        for (const k of order) {
            for (const e of byPlayer[k]) {
                recs.push({
                    id: uid(),
                    tenant: tenantId,
                    session: currentSessionId,
                    number: e.number,
                    amount: e.amount,
                    agent_name: agentName,
                    player_name: e.player_name,
                    record_type: 'pos',
                    batch_no: batchNos[k],
                    fromFormula: !!e.fromFormula,
                    formula_text: e.formula_text || '',
                    created: Date.now()
                });
            }
        }
        // Pho Oct 29 speed: try the batch path first; ANY batch failure
        // (endpoint off, bad shape, a subrequest 4xx) falls back to the
        // proven chunked path — client ids make it duplicate-safe.
        let batchOk = false;
        try {
            // Pho Oct 29 speed (TEST15): one batch attempt, 8s timeout,
            // no retries — any throw falls back to chunks immediately.
            const batchIds = await createRecordsBatch(recs, 8000);
            batchIds.forEach((id) => createdIds.push(id));
            batchOk = true;
        } catch (be) {
            console.warn('[agent] batch create failed, falling back to chunks', be);
        }
        if (!batchOk) {
            for (let i = 0; i < recs.length; i += 5) {
                const chunk = recs.slice(i, i + 5);
                const results = await Promise.all(chunk.map((rec) =>
                    direct.withRetry(() => direct.directCreate('lottery_records', rec))
                        .then(() => ({ ok: true, id: rec.id }))
                        .catch((e) => ({ ok: false, e }))));
                for (const r of results) {
                    if (r.ok) createdIds.push(r.id);
                    else throw r.e;
                }
            }
        }
        pendingEntries = [];
        await renderEntryTable();
        updateSyncPill();
        showToast('✅ သိမ်းပြီးပြီ');
        return true;
    } catch (e) {
        console.error('[agent] savePendingBatch failed', e);
        // Roll back this attempt's rows best-effort so a retry never
        // duplicates them; pending is kept for the retry.
        await Promise.all(createdIds.map((rid) =>
            direct.withRetry(() => direct.directDelete('lottery_records', rid)).catch(() => { /* best-effort */ })));
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    } finally {
        saveInFlight = false;
    }
};

/* ================= RECORDS VIEW (စာရင်းများ — batches) ================= */

let lastVoucher = null; // for Copy/Print/Share
let batchDetailCtx = null; // {sessId, playerKey, batchNo} for the open detail modal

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

/* v217 (Pho Dec 22, like 2D Master Online v284): voucher person file
   cards (name + ဘောက်ချာ N စောင် pill + တက်ငွေ/ကော် %/ကျန်ငွေ, akan
   orange at the very bottom) -> tap card -> ALL NO sheets stacked at
   once (no NO-list step), Copy pill per sheet top-right, Total row
   LEFT Share/Print icons RIGHT Total amount. Own bettors only
   (getSessionRecords/getPlayers are agent_name-filtered server-side +
   client-side). ကော် = that bettor's own registry % (players list);
   ကျန်ငွေ = တက်ငွေ − ကော်. Ok badge, winning highlight and long-press
   edit/delete (data-rid/data-rids rows) unchanged. Session select
   stays (Agent has no header session); person select + top
   Copy/Print/Share removed from index.html — code below is null-safe
   for stale cached HTML that still carries them. */
let voucherNav = { person: null, sessId: null }; // person = player key ('' = self)

// v217 voucher taps (delegated; on() null-safe vs stale HTML).
on('recordsViewContent', 'click', (e) => {
    const t = e && e.target && typeof e.target.closest === 'function' ? e.target : null;
    if (!t) return;
    const vCopy = t.closest('[data-vcopy-batch]');
    if (vCopy) { window.copyVoucher(Number(vCopy.getAttribute('data-vcopy-batch'))); return; }
    const vShare = t.closest('[data-vshare-batch]');
    if (vShare) { window.shareVoucher(Number(vShare.getAttribute('data-vshare-batch'))); return; }
    const vPrint = t.closest('[data-vprint-batch]');
    if (vPrint) { window.printVoucher(Number(vPrint.getAttribute('data-vprint-batch'))); return; }
    const batchBtn = t.closest('[data-vbatch-detail]');
    if (batchBtn) { window.openBatchDetail(batchBtn.getAttribute('data-vbatch-detail'), Number(batchBtn.getAttribute('data-vbatch-no'))); return; }
    const personBtn = t.closest('[data-vnav-person]');
    if (personBtn) { voucherNav.person = personBtn.getAttribute('data-vnav-person'); window.renderRecordsView(); return; }
    const backBtn = t.closest('[data-vnav-back]');
    if (backBtn) { voucherNav.person = null; window.renderRecordsView(); }
});

window.renderRecordsView = async function renderRecordsView() {
    const sessSel = $('recordsSession');
    const content = $('recordsViewContent');
    if (!content) return;

    // Pho Oct 28 speed: player list + session list are independent.
    const [players, sessions] = await Promise.all([getPlayers(), getAgentSessions()]);

    const prevSess = sessSel ? sessSel.value : '';
    if (sessSel) {
        sessSel.innerHTML = sessions.map((s) =>
            '<option value="' + s.id + '">' + escHtml(s.name || 'Session') + '</option>').join('');
        if (prevSess && Array.from(sessSel.options).some((o) => o.value === prevSess)) {
            sessSel.value = prevSess;
        } else if (currentSessionId) {
            sessSel.value = currentSessionId;
        }
    }

    const sessId = sessSel ? sessSel.value : (currentSessionId || '');
    if (sessId !== voucherNav.sessId) voucherNav = { person: null, sessId };
    if (!sessId) {
        lastVoucher = null;
        content.innerHTML = '<div class="empty-state">Session မရှိသေးပါ</div>';
        return;
    }

    const recs = await getSessionRecords(sessId); // own bettors only (agent_name filter)
    if (!recs.length) {
        lastVoucher = null;
        voucherNav.person = null;
        content.innerHTML = '<div class="empty-state">စာရင်း မရှိသေးပါ</div>';
        return;
    }

    // Pho Oct 28 speed: wins + Master acks are independent (both keyed
    // only by sessId) — fetch in parallel; each failure still degrades
    // to its own empty set exactly as before.
    const [winsRes, ackRes] = await Promise.all([
        _getWins(sessId).catch(() => []),
        pb.list('batch_acks', { perPage: 200 }).catch(() => null),
    ]);
    // Pho Nov 23 rule: NEWEST only — highlight just the newest number.
    const _nw = newestWinNum(winsRes);
    let winNums = _nw ? new Set([_nw]) : new Set();

    // Play a soft beep when Ok appears (Pho's request)
    const playOkSound = () => {
        try {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const o = ctx.createOscillator();
            const g = ctx.createGain();
            o.connect(g); g.connect(ctx.destination);
            o.frequency.value = 880; o.type = 'sine';
            g.gain.setValueAtTime(0.15, ctx.currentTime);
            g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
            o.start(ctx.currentTime); o.stop(ctx.currentTime + 0.3);
        } catch (e) { /* ignore */ }
    };

    // Master acks (for "Ok" badges) - TRUE confirmation only, fetched above.
    let ackedBatches = new Set();
    if (ackRes) {
        for (const a of (ackRes.items || ackRes)) {
            if (a.batch_key) ackedBatches.add(a.batch_key);
        }
    }
    const isBatchAcked = (agentName, playerName, batchNo) => {
        const prefix = [agentName, playerName || '', batchNo].join('|') + '|';
        for (const ak of ackedBatches) {
            if (ak.startsWith(prefix)) return true;
        }
        return false;
    };

    // ကော် % from this agent's own bettor registry (getPlayers, agent-filtered)
    const commByName = {};
    (players || []).forEach((p) => { commByName[p.name || ''] = Number(p.commission) || 0; });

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
            const acked = items.length > 0 && isBatchAcked(items[0].agent_name, k, b);
            return { no: b, label: batchLabel(b), items, totalAmt: tAmt, totalCount: items.length, time: fmtTime12(t0), acked };
        });
        const pAmt = batches.reduce((s, b) => s + b.totalAmt, 0);
        const pCount = batches.reduce((s, b) => s + b.totalCount, 0);
        grandAmt += pAmt;
        grandCount += pCount;
        // Agent records are 'pos' (own bettors); akan check is defensive
        // parity with Master — if such rows ever appear they sort last, orange.
        const isAkan = pRecs.length > 0 && pRecs.every((r) => r.record_type === 'akan');
        voucherPlayers.push({ key: k, label: playerLabel(k), batches, totalAmt: pAmt, totalCount: pCount, isAkan, commission: commByName[k] || 0 });
    });

    // Cards A-Z, akan orange at the very bottom (Master v284).
    const byLabel = (a, b) => String(a.label).localeCompare(String(b.label));
    const sortedPlayers = voucherPlayers.filter((p) => !p.isAkan).sort(byLabel)
        .concat(voucherPlayers.filter((p) => p.isAkan).sort(byLabel));

    lastVoucher = {
        players: sortedPlayers,
        sessId,
        sessionName: sessName,
        dateLabel: formatDateStr(new Date()),
        totalAmt: grandAmt,
        totalCount: grandCount
    };

    const cur = sortedPlayers.find((p) => p.key === voucherNav.person) || null;
    if (!cur) {
        voucherNav.person = null;
        content.innerHTML = sortedPlayers.map((p) => {
            const pct = Number(p.commission) || 0;
            const comm = Math.round(p.totalAmt * pct / 100);
            return '<button type="button" class="vnav-card" data-vnav-person="' + escHtml(p.key) + '">' +
                '<span class="vnav-head"><span class="vnav-name' + (p.isAkan ? ' akan' : '') + '">' +
                (p.isAkan ? '⬆️ ' : '') + escHtml(p.label) + (p.isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</span>' +
                '<span class="vnav-count">ဘောက်ချာ ' + p.batches.length + ' စောင်</span></span>' +
                '<span class="vnav-nums">' +
                '<div class="vnav-num stake"><small>တက်ငွေ</small><b>' + formatMoney(p.totalAmt) + '</b></div>' +
                '<div class="vnav-num comm"><small>ကော် ' + pct + '%</small><b>' + formatMoney(comm) + '</b></div>' +
                '<div class="vnav-num remain"><small>ကျန်ငွေ</small><b>' + formatMoney(p.totalAmt - comm) + '</b></div>' +
                '</span></button>';
        }).join('');
        return;
    }

    // Person file: ALL NO sheets stacked (Master v284), Copy pill per
    // sheet, Total row LEFT Share/Print RIGHT Total amount.
    let html = '';
    let hasOk = false;
    html += '<div class="v-player-block">' +
        '<div class="v-player-name' + (cur.isAkan ? ' akan' : '') + '">' +
        (cur.isAkan ? '⬆️ ' : '') + escHtml(cur.label) +
        (cur.isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</div>';
    cur.batches.forEach((b, bi) => {
        const bOkBadge = b.acked ? ' <span style="color:#4ade80;font-size:13px">✅ Ok</span>' : '';
        if (b.acked) hasOk = true;
        html += '<div class="v-batch">' +
            '<div class="v-batch-head"><span class="v-batch-no" data-vbatch-detail="' + escHtml(cur.key) + '" data-vbatch-no="' + b.no + '" title="အသေးစိတ် ကြည့်ရန် (ပြင်/ဖျက်)">' + escHtml(b.label) + bOkBadge + '</span>' +
            '<button type="button" class="v-copy-pill" data-vcopy-batch="' + bi + '">Copy</button></div>' +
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
                        return '<tr data-rids="' + escHtml(ids) + '" style="user-select:none;-webkit-user-select:none;"><td>' + escHtml(ft) + '</td><td>(' + grp.length + ') ' + formatMoney(total) + '</td></tr>' + voucherExpandRow(grp, winNums);
                    }
                    const r = grp[0];
                    const numStr = String(r.number).padStart(2, '0');
                    const isWin = winNums.has(numStr);
                    return '<tr data-rid="' + escHtml(r.id) + '" style="user-select:none;-webkit-user-select:none;"' + (isWin ? ' class="win-row"' : '') + '><td' + (isWin ? ' class="win-cell"' : '') + '>' +
                        escHtml(numStr) + '</td><td' + (isWin ? ' class="win-cell"' : '') + '>' + formatMoney(r.amount) + '</td></tr>';
                }).join('');
            })() +
            '</tbody><tfoot><tr><td class="v-total-actions">' +
            '<button type="button" class="v-icon-btn" data-vshare-batch="' + bi + '" aria-label="Share">📤</button>' +
            '<button type="button" class="v-icon-btn" data-vprint-batch="' + bi + '" aria-label="Print">🖨️</button></td>' +
            '<td>Total ' + formatMoney(b.totalAmt) + '</td></tr></tfoot></table>' +
            '</div>';
    });
    html += '</div>';
    if (hasOk) playOkSound();
    content.innerHTML = '<button type="button" class="vnav-back" data-vnav-back="people">‹ ' + escHtml(cur.label) + ' ဘောက်ချာများ</button>' + html;
};

/* ================= Voucher actions: Copy / Print / Share ================= */

/** Voucher formula-group expansion row (စာရင်းဖြေ): the group's numbers, hidden until the formula row is tapped. */
/** Voucher group order (Pho Nov 3): sort a formula group's records by their
 *  position in the parser expansion of the group's formula text, so the
 *  voucher shows numbers in pair order (05, 50, 16, 61, ...) instead of
 *  server-created order. Duplicates are kept: the k-th occurrence of a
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
    const lines = grp.map((r) => {
        const ns = String(r.number).padStart(2, '0');
        return '<span class="vx-chip' + (winNums.has(ns) ? ' win' : '') + '" style="display:block">' + ns + '&nbsp;&nbsp;&nbsp;&nbsp;-&nbsp;&nbsp;&nbsp;&nbsp;' + formatMoney(r.amount) + '</span>';
    }).join('');
    return '<tr class="vx-row" hidden><td colspan="2" style="padding-bottom:12px"><div class="vx-grid" style="display:block">' + lines + '</div></td></tr>';
}

/* v217 Copy/Share text (Master v284): name / session / NO + expanded
   lines `25=500`, duplicates kept, formula groups in pair order
   (sortVoucherGroup), Total per sheet. batchIdx = index into the open
   person's batches (per-sheet Copy pill); no index = open person (or
   every own bettor from the cards view / stale top buttons). */
function voucherTextPlayers(batchIdx) {
    const v = lastVoucher;
    if (!v || !v.players.length) return null;
    const cur = v.players.find((p) => p.key === voucherNav.person) || null;
    if (typeof batchIdx === 'number' && cur && cur.batches[batchIdx]) {
        return [{ key: cur.key, label: cur.label, isAkan: cur.isAkan, batches: [cur.batches[batchIdx]] }];
    }
    return cur ? [cur] : v.players;
}

function buildVoucherText(batchIdx) {
    const v = lastVoucher;
    const players = voucherTextPlayers(batchIdx);
    if (!v || !players) return '';
    const lines = [];
    players.forEach((p, pi) => {
        p.batches.forEach((b, bi) => {
            if (pi > 0 || bi > 0) lines.push('');
            lines.push((p.isAkan ? '⬆️ ' : '') + p.label);
            if (v.sessionName) lines.push(v.sessionName);
            lines.push(b.label);
            const byF = {}; const fOrder = [];
            b.items.forEach((r) => {
                const ft = (r.formula_text || '').trim();
                const key = ft || `__s__${r.id}`;
                if (!byF[key]) { byF[key] = []; fOrder.push(key); }
                byF[key].push(r);
            });
            let bTotal = 0;
            fOrder.forEach((key) => {
                const grp = sortVoucherGroup(byF[key], (byF[key][0].formula_text || '').trim());
                grp.forEach((r) => {
                    const amt = Number(r.amount) || 0;
                    bTotal += amt;
                    lines.push(String(r.number).padStart(2, '0') + '=' + amt);
                });
            });
            lines.push('Total ' + bTotal);
        });
    });
    return lines.join('\n');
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

window.copyVoucher = async function copyVoucher(batchIdx) {
    const text = buildVoucherText(batchIdx);
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
};

window.printVoucher = function printVoucher(batchIdx) {
    const v = lastVoucher;
    const players = voucherTextPlayers(batchIdx);
    if (!v || !players) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const area = $('printArea');
    let body = '';
    let printTotal = 0;
    players.forEach((p) => {
        body += '<div class="pr-player">' + escHtml(p.label) + '</div>';
        p.batches.forEach((b) => {
            printTotal += b.totalAmt;
            body += '<div class="pr-batch">' + escHtml(b.label) +
                (b.time ? ' <span class="pr-time">' + escHtml(b.time) + '</span>' : '') + '</div>' +
                '<table class="pr-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                b.items.map((r) =>
                    '<tr><td>' + escHtml(String(r.number).padStart(2, '0')) + '</td><td>' + formatMoney(r.amount) + '</td></tr>'
                ).join('') +
                '</tbody><tfoot><tr><td>Total</td><td>' + formatMoney(b.totalAmt) + '</td></tr></tfoot></table>';
        });
    });
    area.innerHTML =
        '<div class="print-receipt">' +
            '<div class="pr-title">🧾 ဘောက်ချာ</div>' +
            '<div class="pr-sub">' + escHtml(v.dateLabel) + ' | ' + escHtml(v.sessionName) + '</div>' +
            '<div class="pr-line"></div>' + body +
            '<div class="pr-line"></div>' +
            '<div class="pr-total"><span>စုစုပေါင်း</span><span>' + formatMoney(printTotal) +
            '</span></div>' +
        '</div>';
    window.print();
};

/* v170 — Share as a receipt IMAGE (Pho Dec 9 13:20: same standard as
   Agent Offline v1.0.17 / Football Ledger v2.64 — the plain-text share
   to Viber/Telegram looks messy, it must look neat like a printed
   voucher). The image mirrors the PRINT receipt (printVoucher): white
   background, black text, bordered receipt, header + player + session,
   one line per number with its amount, Total. Formula groups are
   expanded into per-number rows in pair order (sortVoucherGroup),
   exactly like the Master-style voucher expansion — same numbers,
   amounts and Total as the shared text, only the presentation changes.
   Fallback chain: image share -> text share (shareTextBest) -> copy
   fallback. If the canvas or the image share fails anywhere, Share
   still sends text. A cancelled share sheet returns without falling
   through. Web-only: no DeviceBridge — this app runs in Chrome as a
   PWA, navigator.share exists here. */
function buildVoucherReceiptModel(batchIdx) {
    const v = lastVoucher;
    const players = voucherTextPlayers(batchIdx);
    if (!v || !players) return null;
    const sections = players.map((p) => {
        return {
            head: p.label,
            groups: p.batches.map((b) => {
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
                    grp.forEach((r) => rows.push({ num: String(r.number), amt: formatMoney(r.amount) }));
                });
                return { label: b.label, rows, total: formatMoney(b.totalAmt) };
            }),
        };
    });
    return {
        title: '🧾 ဘောက်ချာ',
        sub: v.dateLabel + ' · ' + v.sessionName,
        sections,
        total: formatMoney(players.reduce((s, p) => s + p.batches.reduce((x, b) => x + b.totalAmt, 0), 0)),
    };
}

/** Draw a receipt model on a canvas and return a PNG data URL, or null
 *  when the canvas is unavailable or rendering fails — the caller then
 *  falls back to the text share. Narrow receipt-strip proportions:
 *  600px wide, height grows with the lines. (Verbatim from Agent
 *  Offline v1.0.15 drawReceiptImage.) */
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

/** Text share (Web Share API, Chrome) with copy fallback. A cancelled
 *  share sheet returns 'cancelled' without falling through to copy —
 *  the user chose not to share. */
async function shareTextBest(text, title) {
    if (navigator.share) {
        try { await navigator.share({ title, text }); return 'web'; } catch (e) { return 'cancelled'; }
    }
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '✅ ကူးပြီးပြီ (share မရလို့)' : '❌ မျှဝေမရပါ');
    return 'copy';
}

/** Share a receipt PNG: (a) Web Share with files (Chrome/Android) ->
 *  (b) the text share (shareTextBest). A cancelled Web Share sheet
 *  returns 'cancelled' without falling through to text — the user
 *  chose not to share. */
async function shareImageBest(dataUrl, fileName, text, title) {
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

window.shareVoucher = async function shareVoucher(batchIdx) {
    const text = buildVoucherText(batchIdx);
    if (!text) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // v170: image first, text as fallback (never a dead button).
    const model = buildVoucherReceiptModel(batchIdx);
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', text, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(text, '🧾 ဘောက်ချာ');
};
window.buildVoucherReceiptModel = buildVoucherReceiptModel; // harness + console
window.drawReceiptImage = drawReceiptImage; // harness + console
window.shareImageBest = shareImageBest; // harness + console
window.shareTextBest = shareTextBest; // harness + console

/* ================= Batch detail (per-batch edit/delete) ================= */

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
            '<td>' + formatMoney(r.amount) + '</td>' +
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
        rec = await direct.withRetry(() => direct.directGet('lottery_records', id));
    } catch (e) { return; }
    if (!rec) return;
    if (!confirm(rec.number + ' (' + formatMoney(rec.amount) + ') ဖျက်မှာလား?')) return;
    try {
        await direct.withRetry(() => direct.directDelete('lottery_records', id));
    } catch (e) {
        showToast('❌ ဖျက်မရပါ: ' + e.message);
        return;
    }
    if (activeScreen === 'records') await renderRecordsView();
    await refreshBatchDetail();
    showToast('🗑️ ဖျက်ပြီးပြီ');
};

let editingRecordId = null;

window.openEditRecord = async function openEditRecord(id) {
    let rec = null;
    try {
        rec = await direct.withRetry(() => direct.directGet('lottery_records', id));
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
        const existing = (await direct.withRetry(() => direct.directGet('lottery_records', editingRecordId))) || {};
        // Explicit field pick: server records carry system fields
        // (collectionId, created, updated) that must not go back in an update.
        await direct.withRetry(() => direct.directSave('lottery_records', {
            id: editingRecordId,
            tenant: existing.tenant || tenantId,
            session: existing.session,
            number: num.padStart(2, '0'),
            amount: amt,
            agent_name: existing.agent_name,
            player_name: existing.player_name,
            record_type: existing.record_type,
            batch_no: existing.batch_no,
            fromFormula: existing.fromFormula,
            formula_text: existing.formula_text
        }));
        closeEditModal();
        if (activeScreen === 'records') await renderRecordsView();
        await refreshBatchDetail();
        updateSyncPill();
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
    clearScanPhoto();
    $('boardModal').hidden = false;
    $('boardPreview').hidden = true;
    const ta = $('boardTextarea');
    ta.value = '';
    ta.setAttribute('inputmode', 'none'); // v172: keyboard only on double-tap, no autofocus
};

async function populateBoardPlayer() {
    const sel = $('boardPlayer');
    const players = await getPlayers();
    const prevBoard = sel.value;
    const entryVal = ($('entryPlayerSelect') || {}).value || '';
    sel.innerHTML = players.map((p) => '<option value="' + escHtml(p.name) + '">' + escHtml(p.name) + '</option>').join('') +
        '<option value="__new__">+ လူသစ်…</option>';
    sel.value = [entryVal, prevBoard].find((v) => v && players.some((p) => p.name === v)) || (players.length ? players[0].name : '');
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
   savePendingBatch). Agent only — Master untouched. */
let _inlinePrev = { entry: '', board: '' };

/** Pho Dec 15: upper (entry) and lower (Digital Board) person are ONE
 *  pick — SS above means SS on the board and the other way round. */
/** Pho Dec 15 12:40: staged rows were entered under TL, he changes the
 *  pick to SS — ALL staged rows follow the new pick, so Save files them
 *  under SS, not TL. Explicit picks only; refresh / board-open sync
 *  never retargets. */
function retargetStagedPerson(name) {
    if (!name || name === '__new__' || !pendingEntries.length) return;
    pendingEntries.forEach((e) => { e.player_name = name; });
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
};

window.onBoardPlayerChange = function onBoardPlayerChange(sel) {
    if (sel.value === '__new__') {
        _inlineShow('board', true);
        const inp = $('boardNewNameInput');
        if (inp) inp.focus();
        return;
    }
    _inlinePrev.board = sel.value || '';
    _inlineShow('board', false);
    syncEntryBoardPerson('board');
    retargetStagedPerson(sel.value);
};

window.cancelInlinePlayer = function cancelInlinePlayer(which) {
    const selId = which === 'board' ? 'boardPlayer' : 'entryPlayerSelect';
    const inputId = which === 'board' ? 'boardNewNameInput' : 'newPlayerNameInput';
    _inlineShow(which, false);
    const inp = $(inputId);
    if (inp) inp.value = '';
    const sel = $(selId);
    if (sel) sel.value = _inlinePrev[which] || '';
    renderPlayerPanel(which);
    syncEntryBoardPerson(which);
};

window.confirmInlinePlayer = async function confirmInlinePlayer(which) {
    const isBoard = which === 'board';
    const selId = isBoard ? 'boardPlayer' : 'entryPlayerSelect';
    const inputId = isBoard ? 'boardNewNameInput' : 'newPlayerNameInput';
    const name = ((($(inputId) || {}).value) || '').trim();
    if (!name) { showToast('နာမည် ထည့်ပါ'); return; }
    // Pho Oct 29 speed: no server re-fetch — this agent's player list is
    // already in the select (loaded when the screen opened). Only when the
    // select is empty (never loaded, or genuinely no players yet) fetch
    // once, fail-closed, exactly like before.
    const sel0 = $(selId);
    const optNames = sel0 ? Array.from(sel0.options).map((o) => o.value).filter((v) => v && v !== '__new__') : [];
    let existing = optNames.includes(name) ? { name } : null;
    if (!existing && !optNames.length) {
        const players = await getPlayers();
        if (_playersFetchFailed) { showToast('❌ လူစာရင်း ဖတ်မရပါ — ပြန်စမ်းပါ'); return; }
        existing = players.find((p) => (p.name || '').trim() === name) || null;
    }
    if (!existing) {
        try {
            await direct.withRetry(() => direct.directCreate('players', {
                id: uid(), tenant: tenantId, agent_name: agentName,
                name, phone: '', commission: 0, multiplier: 80
            }));
        } catch (e) { showToast('❌ သိမ်းမရပါ: ' + (pbFieldDetail(e) || e.message)); return; }
    }
    if (!existing) {
        // Append the new name to both player selects when present (entry
        // + board share this agent's list), sorted like getPlayers sorts,
        // keeping '+ လူသစ်…' last. No server round trip.
        ['entryPlayerSelect', 'boardPlayer'].forEach((id) => {
            const s = $(id);
            if (!s) return;
            if (Array.from(s.options).some((o) => o.value === name)) return;
            const opt = document.createElement('option');
            opt.value = name; opt.textContent = name;
            const opts = Array.from(s.options);
            const before = opts.find((o) => o.value && o.value !== '__new__' && name.localeCompare(o.value) < 0)
                || opts.find((o) => o.value === '__new__');
            if (before) s.insertBefore(opt, before); else s.appendChild(opt);
        });
    }
    const sel = $(selId);
    if (sel) sel.value = existing ? existing.name : name;
    renderPlayerPanel(which);
    syncEntryBoardPerson(which);
    retargetStagedPerson(existing ? existing.name : name);
    if (!isBoard) await renderEntryTable();
    _inlinePrev[which] = existing ? existing.name : name;
    _inlineShow(which, false);
    const inp = $(inputId);
    if (inp) inp.value = '';
    showToast(existing ? '✅ ရှိပြီးသား လူကို ရွေးပြီးပြီ' : '✅ လူ ထည့်ပြီးပြီ');
};


/* ============ PC-STYLE DROPDOWN PANELS (Pho Oct 29, TEST8) ============
   The betting person fields are custom drop-down panels (PC style): tap
   the field -> the list drops directly UNDER it (in-flow, scrollable)
   with a "+ လူသစ်…" row on top — not the phone's centered
   native-select popup. The hidden native <select> stays the single
   source of truth: every existing reader (submitEntry, savePendingBatch
   guards, refreshEntryScreen, populateBoardPlayer) keeps working
   untouched. Panel rows only set the select's value and call the
   existing onEntry/onBoardPlayerChange handler. */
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
    let html = '<div onclick="pickPanelNew(\'' + which + '\')" style="padding:10px 12px;border-bottom:1px solid #334155;cursor:pointer;font-weight:bold;color:#7dd3fc;">+ \u101c\u1030\u101e\u1005\u103a\u2026</div>';
    Array.from(sel.options).forEach((o, idx) => {
        if (!o.value || o.value === '__new__') return;
        const hl = o.value === cur ? 'background:#1e3a5f;font-weight:bold;' : '';
        html += '<div onclick="pickPanelPlayer(\'' + which + '\',' + idx + ')" style="padding:10px 12px;border-bottom:1px solid #1e293b;cursor:pointer;' + hl + '">' + escHtml(o.textContent) + '</div>';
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

document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    ['entry', 'board'].forEach((which) => {
        const panel = _panelEl(which);
        const field = _panelField(which);
        if (panel && panel.style.display === 'block' && !panel.contains(t) && field && !field.contains(t)) {
            panel.style.display = 'none';
        }
    });
});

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
        hint.style.cssText = 'font-size:13px;color:var(--muted);margin-top:6px;';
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

window.pasteToBoard = async function pasteToBoard() {
    try {
        const text = await navigator.clipboard.readText();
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
                extra = ` <span class="muted">(${parsed.length}) ${formatMoney(total)}</span>`;
            } catch (e) {}
        }
        html += `<div class="bline ${ok ? 'ok' : 'bad'}"><span class="mk">${ok ? '✅' : '❌'}</span><span class="tx">${escHtml(line.replace(/\n/g, ' / '))}${extra}</span></div>`;
    }
    // v188: rows scroll in .brows, Total fixed below it — never over a row.
    const totalHtml = totCount ? `<div class="bline total"><span class="tx">စုစုပေါင်း: ${totCount} ကွက် · ${formatMoney(totMoney)}</span></div>` : '';
    html = '<div class="brows">' + html + '</div>' + totalHtml;
    box.hidden = false;
    box.innerHTML = html;
}, 400);

document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'boardTextarea') { hideBoardPasteHint(); updateBoardPreview(); }
});
// v172 (Pho Dec 12): phone keyboard only on DOUBLE-tap of the board
// box — a single tap must not raise it. inputmode=none suppresses
// the keyboard (long-press Paste still works); double-tap removes
// it and refocuses; blur restores it for the next open.
(function () {
    const ta = $('boardTextarea');
    if (!ta) return;
    let lastTap = 0, kbArmed = false;
    ta.addEventListener('click', () => {
        const now = Date.now();
        if (now - lastTap < 400) {
            kbArmed = true;
            ta.removeAttribute('inputmode');
            ta.blur();
            setTimeout(() => { ta.focus(); kbArmed = false; }, 50);
        }
        lastTap = now;
    });
    ta.addEventListener('blur', () => {
        if (kbArmed) { kbArmed = false; return; }
        ta.setAttribute('inputmode', 'none');
    });
})();



/** Board save → one new batch for the selected player. */
/**
 Board clear-all (Pho Nov 4): one tap clears the whole board text + preview. No confirm. No draft exists in Agent. */
window.clearBoard = function clearBoard() {
    const ta = $('boardTextarea');
    if (ta) ta.value = '';
    const box = $('boardPreview');
    if (box) box.hidden = true;
    clearScanPhoto();
    hideScanInfo();
    updateBoardPreview();
};

window.saveBoard = async function saveBoard() {
    if (boardSaveInFlight || saveInFlight) return;
    boardSaveInFlight = true;
    try { return await saveBoardDirect(); } finally { boardSaveInFlight = false; }
};
async function saveBoardDirect() {
    // Pho Oct 18: set the guard SYNCHRONOUSLY before any await.
    saveInFlight = true;
    // Lock-check failure here only stages pending entries — the save gate
    // (savePendingBatch) enforces the lock fail-closed, so proceed on error.
    let lkB = { locked: false };
    try { lkB = await isAgentSessionLocked(currentSessionId); } catch (e) { /* save gate enforces */ }
    if (lkB.locked) { saveInFlight = false; showToast('🔒 ' + lkB.reason + ' — တင် မရပါ'); return; }
    const ta = $('boardTextarea');
    const text = ta.value;
    if (!text.trim()) { saveInFlight = false; showToast('စာရွက် လွတ်နေတယ်'); return; }
    if (!currentSessionId) { saveInFlight = false; showToast('⚠️ Session မရှိသေးပါ'); return; }
    // Server-direct (Pho Oct 27): verify the session exists on the server.
    // directGet throws on 404 — map it to the same missing-session path.
    // Any other read failure fails closed (guard reset + toast) so the
    // in-flight guard can never get stuck by a throw here.
    let sessCheckB = null;
    try {
        sessCheckB = await direct.withRetry(() => direct.directGet('sessions', currentSessionId));
    } catch (e) {
        if (e && (e.code === 404 || /not found/i.test(e.message || ''))) {
            sessCheckB = null;
        } else {
            saveInFlight = false;
            showToast('❌ ဆာဗာ ဆက်မရပါ: ' + e.message);
            return;
        }
    }
    if (!sessCheckB) { saveInFlight = false; showToast('⚠️ Session မတွေ့ပါ — ပြန်ရွေးပါ'); currentSessionId = null; localStorage.removeItem(LS_SESSION); await refreshSession(); return; }

    try {
        const playerName = $('boardPlayer').value || null;
        if (playerName === '__new__') { saveInFlight = false; showToast('❌ လူသစ် နာမည် အရင် ထည့်ပါ'); return; }
        if (!playerName) { saveInFlight = false; showToast('❌ အမည် ရွေးပါ (မရွေးရင် တင်မရ)'); return; }
        // Strict per-line: only fully-valid lines are entered. Bad lines stay
        // on the board for fixing — never guess-entered.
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
        // Pho Oct 29 hot toggle: session blocked (= hot) numbers follow my
        // hot_open switch — ပိတ် = fully blocked; ဖွင့် + cap = per-line cap;
        // ဖွင့် + no cap = unlimited. Non-hot numbers unlimited.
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
        // Pho Dec 15: ONE board — save DIRECTLY under board-picked person;
        // prior keyboard-staged rows preserved, not swept into this save.
        const priorPending = pendingEntries;
        pendingEntries = [];
        allowedBoard.forEach((it) => {
            addPendingUnique(playerName, it.number, it.amount, it._fromFormula, it.formula_text, it.line_idx);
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
            showToast('✅ သိမ်းပြီး · ❌ ' + badLines.length + ' လိုင်း ကျန် — ပြင်ပြီး Save ပြန်နှိပ်' + blkMsgB);
        } else {
            ta.value = '';
            closeBoard();
            if (blkMsgB) showToast('✅ သိမ်းပြီး' + blkMsgB);
        }
    } catch (e) {
        console.error('[agent] saveBoard failed', e);
        showToast('❌ သိမ်းမရပါ: ' + e.message);
    } finally {
        saveInFlight = false;
    }
};

/* ================= Settings & sync ================= */

window.openSettings = function openSettings() {
    // Server-direct: sync.isOnline() was exactly navigator.onLine !== false.
    $('settingsSyncState').textContent =
        pb.isLoggedIn() ? '✅ ' + (navigator.onLine !== false ? 'Online' : 'Offline') : '📴 Local only';
    $('settingsModal').hidden = false;
};

window.closeSettings = function closeSettings() {
    $('settingsModal').hidden = true;
};

/** Server-direct manual refresh (Settings "အခု Sync လုပ်မည်" button):
 *  session + current view straight from the server. The ↑/↓ counts are
 *  gone with the queue — the success/failure toasts keep their wording. */
window.syncNowManual = async function syncNowManual() {
    updateSyncPill('working');
    try {
        await refreshSession();
        refreshActiveScreen();
        showToast('🔄 Sync ပြီးပြီ');
    } catch (e) {
        showToast('❌ Sync မရပါ: ' + e.message);
    }
    updateSyncPill();
};

/** Server-direct (Pho Oct 27): no sync queue, no pill state. Every
 *  existing caller stays harmless — the pills are simply hidden. */
function updateSyncPill(force) {
    const pill = $('syncPill');
    if (pill) pill.hidden = true;
    const entryPill = $('entrySyncPill');
    if (entryPill) entryPill.hidden = true;
}

// Close modals on backdrop tap
document.addEventListener('click', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('modal')) {
        e.target.hidden = true;
    }
});

/* ================= Daily (တနေ့စာ) ================= */

const BURMESE_DAYS = ['တနင်္ဂနွေ', 'တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ', 'စနေ'];

function pad2(n) { return String(n).padStart(2, '0'); }

function dateKey(ts) {
    let d;
    if (typeof ts === 'string' && isNaN(Number(ts))) {
        // ISO string from server (e.g., "2026-10-07T08:39:11.876Z")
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
// Complete-delete (Nov 4): NO created-date fallback. A record whose
// session is unknown/missing returns null and is excluded from Daily/
// Weekly totals, never summed back in. sessById comes from
// getAgentSessions(), which already excludes Master-archived sessions,
// so archived-session records also resolve to null here.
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

// Server-direct fetch-failure flag (Oct 27 rebuild): getAgentRecords keeps its
// catch → [] contract, but daily/weekly views check this flag so a failed read
// never renders as "no records". sort 'created' keeps entry order, which the
// views' first-appearance grouping depends on.
let _agentRecordsFetchFailed = false;

async function getAgentRecords() {
    _agentRecordsFetchFailed = false;
    try {
        const all = await direct.withRetry(() => direct.directList('lottery_records', tenantId, { filter: agentNameFilter(), sort: 'created' }));
        return all.filter((r) => (r.agent_name || '') === agentName);
    } catch (e) {
        _agentRecordsFetchFailed = true;
        return [];
    }
}

window.renderDaily = async function renderDaily() {
    const dateInput = $('dailyDate');
    const playerSel = $('dailyPlayer');
    const content = $('dailyContent');
    if (!dateInput.value) dateInput.value = toISODate(new Date());
    const key = dateInput.value;

    // Populate person dropdown
    // Pho Oct 28 speed: dropdown players + all records are independent.
    const [players, allRecs, sessions] = await Promise.all([getPlayers().catch(() => []), getAgentRecords(), getAgentSessions().catch(() => [])]);
    const sessById = new Map((sessions || []).map((s) => [s.id, s]));
    const prevVal = playerSel.value;
    let pHtml = '<option value="__all">-- အားလုံး --</option>';
    pHtml += players.map((p) => '<option value="' + escHtml(p.name) + '">' + escHtml(p.name) + '</option>').join('');
    playerSel.innerHTML = pHtml;
    if (prevVal && Array.from(playerSel.options).some((o) => o.value === prevVal)) {
        playerSel.value = prevVal;
    }

    // Complete-delete: explicit null guard (null === key is already
    // false, but do not rely on that) — session-less and archived-
    // session records (null key) never enter Daily totals.
    let recs = allRecs.filter((r) => { const k = recordDateKey(r, sessById); return k !== null && k === key; });
    // Server-direct: a failed records read must not render as "no records".
    if (_agentRecordsFetchFailed) { showToast('❌ ဆာဗာ ဆက်မရပါ'); return; }
    const selPlayer = playerSel.value;
    if (selPlayer !== '__all') {
        recs = recs.filter((r) => (r.player_name || '') === selPlayer);
    }
    try {
        content.innerHTML = await renderDailyTable(recs, key);
    } catch (e) {
        // renderDailyTable throws only when its players read fails, so the
        // commission math never silently runs on default rates.
        showToast('❌ ဆာဗာ ဆက်မရပါ');
    }
};

/**
 * Daily summary table: grouped by session (AM/PM), rows = Name | တက်ငွေ | အပေါက်
 */
async function renderDailyTable(recs, dateKeyStr) {
    if (!recs.length) return '<div class="empty-state">ဒီနေ့ စာရင်း မရှိပါ</div>';

    // Player info for commission/multiplier
    // Pho Oct 28 speed: players + sessions are independent.
    const [players, sessions] = await Promise.all([getPlayers().catch(() => []), getAgentSessions().catch(() => [])]);
    // Server-direct: a failed players read must not silently run the totals
    // on default commission/multiplier rates — the caller toasts and keeps
    // the previous content instead.
    if (_playersFetchFailed) throw new Error('players fetch failed');
    const playerInfo = {};
    players.forEach((p) => {
        playerInfo[p.name || ''] = {
            commission: Number(p.commission) || 0,
            multiplier: Number(p.multiplier) || 80
        };
    });
    const getInfo = (name) => playerInfo[name || ''] || { commission: 0, multiplier: 80 };

    // Sessions for names (fetched above, in parallel with players)
    const sessName = (id) => (sessions.find((s) => s.id === id) || {}).name || '';

    // Winning numbers per session
    const sessIds = [...new Set(recs.map((r) => r.session).filter(Boolean))];
    // Pho Oct 28 speed: one wins lookup per session, all in parallel.
    const winLists = await Promise.all(sessIds.map((sid) => _getWins(sid).catch(() => [])));
    const winBySess = {};
    sessIds.forEach((sid, i) => {
        // Pho Nov 23 rule: NEWEST only, per session — the Set holds at most one number.
        const _nw = newestWinNum(winLists[i]);
        winBySess[sid] = _nw ? new Set([_nw]) : new Set();
    });

    // Group by session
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

        // Group by player within session
        const byPlayer = {};
        const pOrder = [];
        sRecs.forEach((r) => {
            const k = r.player_name || '';
            if (!byPlayer[k]) { byPlayer[k] = []; pOrder.push(k); }
            byPlayer[k].push(r);
        });

        html += '<div class="day-section"><div class="day-head"><span>📅 ' + escHtml(sName || dateKeyStr) + '</span></div>';
        html += '<table class="v-table"><thead><tr><th>အမည်</th><th>တက်ငွေ</th><th>အပေါက်</th><th>ကျန်</th></tr></thead><tbody>';

        let sessBet = 0, sessWin = 0, sessNet = 0;
        for (const k of pOrder) {
            const pRecs = byPlayer[k];
            const info = getInfo(k);
            const bet = pRecs.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            const win = pRecs
                .filter((r) => winNums.has(String(r.number).padStart(2, '0')))
                .reduce((s, r) => s + (Number(r.amount) || 0), 0);
            // ကျန် = bet×(1−commission%) − win×payout (Weekly netAmt logic)
            const net = pRecs.reduce((s, r) => s + (Number(r.amount) || 0) * (1 - info.commission / 100), 0) - win * info.multiplier;
            sessBet += bet;
            sessWin += win;
            sessNet += net;
            html += '<tr><td>' + escHtml(playerLabel(k)) + '</td><td>' + formatMoney(bet) + '</td><td>' + formatMoney(win) + '</td><td style="color:' + (net >= 0 ? '#22c55e' : '#ef4444') + '">' + formatMoney(net) + '</td></tr>';
        }
        html += '</tbody><tfoot><tr><td>Total</td><td>' + formatMoney(sessBet) + '</td><td>' + formatMoney(sessWin) + '</td><td>' + formatMoney(sessNet) + '</td></tr></tfoot></table>';
        html += '</div>';
    }
    return html;
}

/**
 * Records grouped by player → per-player number groups (entry order) + totals.
 * Shared by daily & weekly views.
 * Applies per-player commission: net = amount × (1 - commission/100).
 */
async function renderPlayerGroups(recs, emptyMsg) {
    if (!recs.length) return '<div class="empty-state">' + escHtml(emptyMsg || 'စာရင်း မရှိပါ') + '</div>';

    // Check which batches Master has confirmed (via batch_acks)
    // Ok shows ONLY when Master has truly received the batch
    // Note: ack uses SERVER session ID, local records use local ID - map via _pbId
    let ackedBatches = new Set();
    try {
        const ackRes = await pb.list('batch_acks', { perPage: 200 });
        for (const a of (ackRes.items || ackRes)) {
            if (a.batch_key) ackedBatches.add(a.batch_key);
        }
    } catch (e) { /* ignore */ }
    // Match ack by (agent|player|batch) prefix - session-independent
    // This avoids local/server session ID mismatch issues
    const batchKeyPrefixFor = (r) => {
        return [r.agent_name, r.player_name || '', r.batch_no].join('|') + '|';
    };
    const isAcked = (r) => {
        const prefix = batchKeyPrefixFor(r);
        for (const ak of ackedBatches) {
            if (ak.startsWith(prefix)) return true;
        }
        return false;
    };

    // Build player info map: name → {commission, multiplier}
    const players = await getPlayers().catch(() => []);
    // Server-direct: same guard as renderDailyTable — never run totals on
    // default rates after a failed players read (no callers today, but the
    // function must stay correct if reactivated).
    if (_playersFetchFailed) throw new Error('players fetch failed');
    const playerInfo = {};
    players.forEach((p) => {
        playerInfo[p.name || ''] = {
            commission: Number(p.commission) || 0,
            multiplier: Number(p.multiplier) || 80
        };
    });
    const getInfo = (name) => playerInfo[name || ''] || { commission: 0, multiplier: 80 };
    const netAmt = (r) => {
        const info = getInfo(r.player_name);
        return (Number(r.amount) || 0) * (1 - info.commission / 100);
    };

    // Get winning numbers for sessions in these records
    const sessIds = [...new Set(recs.map((r) => r.session).filter(Boolean))];
    // Pho Nov 23 rule: NEWEST only, per session — a stale duplicate must
    // never count its number as a win.
    const winNums = new Set();
    for (const sid of sessIds) {
        try {
            const wins = await _getWins(sid);
            const _nw = newestWinNum(wins);
            if (_nw) winNums.add(_nw);
        } catch (e) { /* ignore */ }
    }
    const isWin = (r) => winNums.has(String(r.number).padStart(2, '0'));

    const byPlayer = {};
    const order = [];
    recs.forEach((r) => {
        const k = r.player_name || '';
        if (!byPlayer[k]) { byPlayer[k] = []; order.push(k); }
        byPlayer[k].push(r);
    });

    let grandAmt = 0;
    let html = '';

    for (const k of order) {
        const pRecs = byPlayer[k];
        const info = getInfo(k);
        const pBet = pRecs.reduce((s, r) => s + netAmt(r), 0);
        const pWinRaw = pRecs.filter(isWin).reduce((s, r) => s + (Number(r.amount) || 0), 0);
        const pPayout = pWinRaw * info.multiplier;
        const pTotal = pBet - pPayout;
        grandAmt += pTotal;
        // group by batch_no, entry order of first appearance
        const byBatch = {};
        const batchOrder = [];
        pRecs.forEach((r) => {
            const b = Number(r.batch_no) || 0;
            if (!byBatch[b]) { byBatch[b] = []; batchOrder.push(b); }
            byBatch[b].push(r);
        });
        batchOrder.sort((a, b) => a - b);
        html += '<div class="player-group">' +
            '<div class="player-group-name">' + escHtml(playerLabel(k)) + '</div>';
        batchOrder.forEach((b) => {
            const bAmt = byBatch[b].reduce((s, r) => s + netAmt(r), 0);
            const firstR = byBatch[b][0];
            const acked = firstR && isAcked(firstR);
            const okBadge = acked ? ' <span style="color:#4ade80;font-size:13px">✅ Ok</span>' : '';
            html += '<div class="v-batch">' +
                '<div class="v-batch-no">' + escHtml(batchLabel(b)) + okBadge + '</div>' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                byBatch[b].map((r) =>
                    '<tr><td>' + escHtml(r.number) + '</td><td>' + formatMoney(netAmt(r)) + '</td></tr>'
                ).join('') +
                '</tbody><tfoot><tr><td>Total</td><td>' + formatMoney(bAmt) + '</td></tr></tfoot></table>' +
                '</div>';
        });
        // Summary: ထိုးငွေပေါင်း | အပေါက် | Total
        html += '<div class="player-summary" style="display:flex;gap:8px;margin:8px 0;font-size:15px">' +
            '<span>ထိုးငွေ: <b>' + formatMoney(pBet) + '</b></span>' +
            '<span>အပေါက်: <b>' + formatMoney(pWinRaw) + '</b></span>' +
            '<span>Total: <b style="color:' + (pTotal >= 0 ? '#22c55e' : '#ef4444') + '">' + formatMoney(pTotal) + '</b></span>' +
            '</div>';
        html += '</div>';
    }

    html += '<div class="voucher-total"><span>စုစုပေါင်း</span><b>' + formatMoney(grandAmt) +
        '</b></div>';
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
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);

    label.textContent = formatDateStr(monday) + ' – ' + formatDateStr(sunday);

    // Pho Oct 28 speed: records + players are independent.
    const [recs, players, sessions] = await Promise.all([getAgentRecords(), getPlayers().catch(() => []), getAgentSessions().catch(() => [])]);
    const sessById = new Map((sessions || []).map((s) => [s.id, s]));
    // Server-direct: a failed records read must not render as "no records".
    if (_agentRecordsFetchFailed) { showToast('❌ ဆာဗာ ဆက်မရပါ'); return; }
    // Player info for commission/multiplier
    // Server-direct: a failed players read must not silently run the totals
    // on default commission/multiplier rates.
    if (_playersFetchFailed) { showToast('❌ ဆာဗာ ဆက်မရပါ'); return; }
    const playerInfo = {};
    players.forEach((p) => {
        playerInfo[p.name || ''] = {
            commission: Number(p.commission) || 0,
            multiplier: Number(p.multiplier) || 80
        };
    });
    const getInfo = (name) => playerInfo[name || ''] || { commission: 0, multiplier: 80 };
    // Winning numbers per session
    const sessIds = [...new Set(recs.map((r) => r.session).filter(Boolean))];
    // Pho Oct 28 speed: one wins lookup per session, all in parallel.
    const winLists = await Promise.all(sessIds.map((sid) => _getWins(sid).catch(() => [])));
    const winBySess = {};
    sessIds.forEach((sid, i) => {
        // Pho Nov 23 rule: NEWEST only, per session — the Set holds at most one number.
        const _nw = newestWinNum(winLists[i]);
        winBySess[sid] = _nw ? new Set([_nw]) : new Set();
    });
    const byDay = {};
    // Complete-delete: filter nulls BEFORE grouping — a null group must
    // never render or be summed. Null = session unknown/missing or
    // Master-archived (sessById comes from getAgentSessions(), which
    // already excludes archived sessions).
    recs.forEach((r) => {
        const k = recordDateKey(r, sessById);
        if (k === null) return;
        (byDay[k] = byDay[k] || []).push(r);
    });

    let weekBet = 0, weekWin = 0, weekTotal = 0;
    let html = '';
    let shownDays = 0;

    for (let i = 0; i < 7; i++) {
        const d = new Date(monday);
        d.setDate(d.getDate() + i);
        const key = toISODate(d);
        const dayRecs = byDay[key] || [];
        if (!dayRecs.length) continue;
        shownDays++;

        const dayName = BURMESE_DAYS[d.getDay()];
        html += '<div class="day-section">' +
            '<div class="day-head"><span>📅 ' + dayName + ' <span class="muted-sm">' + formatDateStr(d) + '</span></span></div>';

        const perPlayer = {};
        const pOrder = [];
        dayRecs.forEach((r) => {
            const k = r.player_name || '';
            if (!perPlayer[k]) { perPlayer[k] = { bet: 0, win: 0 }; pOrder.push(k); }
            // Columns show RAW entered amounts; commission is applied only inside Total.
            perPlayer[k].bet += Number(r.amount) || 0;
            const winNums = winBySess[r.session] || new Set();
            if (winNums.has(String(r.number).padStart(2, '0'))) {
                perPlayer[k].win += Number(r.amount) || 0;
            }
        });
        html += '<table class="v-table"><thead><tr><th>အမည်</th><th>တက်ငွေ</th><th>အပေါက်</th><th>Total</th></tr></thead><tbody>';
        let dayBet = 0, dayWin = 0, dayTotal = 0;
        pOrder.forEach((k) => {
            const info = getInfo(k);
            const bet = perPlayer[k].bet;
            const win = perPlayer[k].win;
            const total = (win * info.multiplier) - (bet * (1 - info.commission / 100));
            dayBet += bet; dayWin += win; dayTotal += total;
            html += '<tr><td>' + escHtml(playerLabel(k)) + '</td><td>' + formatMoney(bet) + '</td><td>' + formatMoney(win) +
                '</td><td style="color:' + (total >= 0 ? '#22c55e' : '#ef4444') + '">' + formatMoney(total) + '</td></tr>';
        });
        html += '</tbody><tfoot><tr><td>Total</td><td>' + formatMoney(dayBet) + '</td><td>' + formatMoney(dayWin) +
            '</td><td>' + formatMoney(dayTotal) + '</td></tr></tfoot></table>';
        html += '</div>';
        weekBet += dayBet; weekWin += dayWin; weekTotal += dayTotal;
    }

    if (!shownDays) {
        html = '<div class="empty-state">စာရင်း မရှိပါ</div>';
    } else {
        html += '<div class="voucher-total"><span>📊 တပတ် စုစုပေါင်း</span><b>' + formatMoney(weekTotal) +
            '</b></div>';
    }
    content.innerHTML = html;
};

/* 🔄 App Reset: clear all local data and reload */
window.resetAgentApp = async function resetAgentApp() {
    if (!confirm('App data အကုန် ရှင်း မလား? (code ပြန် ထည့် ရ မယ်)')) return;
    // Server-direct (Pho Oct 27): no local DB to wipe — storage clear +
    // reload is the whole reset (login screen, nothing remains). Stale
    // IndexedDB bytes, if any, stay on disk unread by this app.
    try { localStorage.clear(); } catch (e) { /* ignore */ }
    try { sessionStorage.clear(); } catch (e) { /* ignore */ }
    location.reload();
};

/** Long-press Edit/Delete for voucher rows (Pho's spec: nothing shows until long-press) */
(function() {
    let pressTimer = null;
    let pressTarget = null;

    const clearPress = () => {
        if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
        pressTarget = null;
    };

    let startX = 0, startY = 0;
    const onPressStart = (e) => {
        let tgt = e.target;
        // Handle text nodes
        if (tgt && tgt.nodeType === 3) tgt = tgt.parentElement;
        if (!tgt || !tgt.closest) return;
        const trG = tgt.closest('tr[data-rids]');
        if (trG) {
            pressTarget = trG;
            const tg = e.touches ? e.touches[0] : e;
            startX = tg.clientX || 0; startY = tg.clientY || 0;
            pressTimer = setTimeout(() => {
                showGroupMenu(pressTarget.getAttribute('data-rids'), e);
                clearPress();
            }, 600);
            return;
        }
        const tr = tgt.closest('tr[data-rid]');
        if (!tr) return;
        pressTarget = tr;
        const t = e.touches ? e.touches[0] : e;
        startX = t.clientX || 0; startY = t.clientY || 0;
        pressTimer = setTimeout(() => {
            showEditDeleteMenu(pressTarget.getAttribute('data-rid'), e);
            clearPress();
        }, 600);
    };
    const onPressMove = (e) => {
        if (!pressTimer) return;
        const t = e.touches ? e.touches[0] : e;
        const dx = Math.abs((t.clientX || 0) - startX);
        const dy = Math.abs((t.clientY || 0) - startY);
        if (dx > 10 || dy > 10) clearPress();
    };

    document.addEventListener('touchstart', onPressStart, { passive: true });
    document.addEventListener('touchend', clearPress);
    document.addEventListener('touchmove', onPressMove, { passive: true });
    // Use contextmenu (long-press) as primary trigger - more reliable on Android
    document.addEventListener('contextmenu', (e) => {
        let tgt = e.target;
        if (tgt && tgt.nodeType === 3) tgt = tgt.parentElement;
        if (tgt && tgt.closest) {
            const trG = tgt.closest('tr[data-rids]');
            if (trG) {
                e.preventDefault();
                clearPress();
                showGroupMenu(trG.getAttribute('data-rids'), e);
                return;
            }
            const tr = tgt.closest('tr[data-rid]');
            if (tr) {
                e.preventDefault();
                clearPress();
                showEditDeleteMenu(tr.getAttribute('data-rid'), e);
            }
        }
    });
    document.addEventListener('mousedown', (e) => { if (e.button === 0) onPressStart(e); });
    document.addEventListener('mouseup', clearPress);
    document.addEventListener('mousemove', (e) => { if (pressTimer && e.buttons === 0) clearPress(); });

    window.showEditDeleteMenu = function(rid, e) {
        closeEditDeleteMenu();
        const menu = document.createElement('div');
        menu.id = 'editDeleteMenu';
        menu.style.cssText = 'position:fixed;z-index:9999;background:#1e293b;border:1px solid #3b82f6;border-radius:8px;padding:8px;box-shadow:0 4px 12px rgba(0,0,0,0.5);';
        const x = (e.changedTouches ? e.changedTouches[0].clientX : e.clientX) || window.innerWidth/2;
        const y = (e.changedTouches ? e.changedTouches[0].clientY : e.clientY) || window.innerHeight/2;
        menu.style.left = Math.min(x, window.innerWidth - 140) + 'px';
        menu.style.top = Math.min(y, window.innerHeight - 100) + 'px';
        menu.innerHTML =
            '<button onclick="openEditRecord(\'' + rid + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#3b82f6;color:white;border:none;border-radius:4px;">✏️ ပြင်</button>' +
            '<button onclick="deleteRecord(\'' + rid + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#ef4444;color:white;border:none;border-radius:4px;">× ဖျက်</button>';
        document.body.appendChild(menu);
        setTimeout(() => {
            document.addEventListener('click', closeEditDeleteMenu, { once: true });
        }, 100);
    };

    window.closeEditDeleteMenu = function() {
        const m = document.getElementById('editDeleteMenu');
        if (m) m.remove();
        const em = document.getElementById('editRecordModal');
        if (em) em.remove();
    };

    window.openEditRecord = async function(rid) {
        closeEditDeleteMenu();
        try {
            let r = null;
            try {
                r = await direct.withRetry(() => direct.directGet('lottery_records', rid));
            } catch (ge) {
                if (ge && ge.code === 404) { alert('မတွေ့ပါ'); return; }
                throw ge;
            }
            if (!r) { alert('မတွေ့ပါ'); return; }
            const modal = document.createElement('div');
            modal.id = 'editRecordModal';
            modal.style.cssText = 'position:fixed;z-index:9999;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;';
            modal.innerHTML =
                '<div style="background:#1e293b;border:1px solid #3b82f6;border-radius:12px;padding:20px;min-width:280px;">' +
                '<h3 style="color:white;margin:0 0 16px;">ပြင်</h3>' +
                '<label style="color:#94a3b8;display:block;margin-bottom:8px;">ဂဏန်း</label>' +
                '<input id="editNum" type="text" value="' + escHtml(r.number) + '" style="width:100%;padding:8px;margin-bottom:12px;background:#0f172a;color:white;border:1px solid #334155;border-radius:4px;">' +
                '<label style="color:#94a3b8;display:block;margin-bottom:8px;">ပမာဏ</label>' +
                '<input id="editAmt" type="number" value="' + r.amount + '" style="width:100%;padding:8px;margin-bottom:16px;background:#0f172a;color:white;border:1px solid #334155;border-radius:4px;">' +
                '<div style="display:flex;gap:8px;">' +
                '<button onclick="saveEditRecord(\'' + rid + '\')" style="flex:1;padding:10px;background:#3b82f6;color:white;border:none;border-radius:4px;">သိမ်း</button>' +
                '<button onclick="closeEditDeleteMenu()" style="flex:1;padding:10px;background:#475569;color:white;border:none;border-radius:4px;">ပိတ်</button>' +
                '</div></div>';
            document.body.appendChild(modal);
        } catch (e) { alert('Error: ' + e.message); }
    };

    window.saveEditRecord = async function(rid) {
        const num = document.getElementById('editNum').value.trim();
        const amt = Number(document.getElementById('editAmt').value);
        if (!num || !(amt > 0)) { alert('မှန်ကန်စွာ ဖြည့်ပါ'); return; }
        try {
            const r = await direct.withRetry(() => direct.directGet('lottery_records', rid));
            if (!r) return;
            // Explicit field pick: server records carry system fields
            // (collectionId, created, updated) that must not go back in an update.
            // NOTE: no number padding here — preserved exactly as before.
            await direct.withRetry(() => direct.directSave('lottery_records', {
                id: rid,
                tenant: r.tenant || tenantId,
                session: r.session,
                number: num,
                amount: amt,
                agent_name: r.agent_name,
                player_name: r.player_name,
                record_type: r.record_type,
                batch_no: r.batch_no,
                fromFormula: r.fromFormula,
                formula_text: r.formula_text
            }));
            closeEditDeleteMenu();
            if (window.renderRecordsView) await window.renderRecordsView();
        } catch (e) { alert('Error: ' + e.message); }
    };

    window.deleteRecord = async function(rid) {
        closeEditDeleteMenu();
        if (!confirm('ဖျက်မလား?')) return;
        try {
            await direct.withRetry(() => direct.directDelete('lottery_records', rid));
            if (window.renderRecordsView) await window.renderRecordsView();
        } catch (e) { alert('Error: ' + e.message); }
    };

    // Pho Oct 20: Long-press on GROUPED formula rows — edit/delete the whole group.
    // Grouped rows carry data-rids (all record IDs in the formula group).
    let _grpIds = [];
    const _grpRefresh = async () => {
        if (window.renderRecordsView) await window.renderRecordsView();
    };
    window.showGroupMenu = function(ridsStr, e) {
        closeEditDeleteMenu();
        const menu = document.createElement('div');
        menu.id = 'editDeleteMenu';
        menu.style.cssText = 'position:fixed;z-index:9999;background:#1e293b;border:1px solid #3b82f6;border-radius:8px;padding:8px;box-shadow:0 4px 12px rgba(0,0,0,0.5);';
        const x = (e.changedTouches ? e.changedTouches[0].clientX : e.clientX) || window.innerWidth/2;
        const y = (e.changedTouches ? e.changedTouches[0].clientY : e.clientY) || window.innerHeight/2;
        menu.style.left = Math.min(x, window.innerWidth - 140) + 'px';
        menu.style.top = Math.min(y, window.innerHeight - 100) + 'px';
        menu.innerHTML =
            '<button onclick="openEditGroup(\'' + ridsStr + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#3b82f6;color:white;border:none;border-radius:4px;">✏️ ပြင်</button>' +
            '<button onclick="deleteRecordGroup(\'' + ridsStr + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#ef4444;color:white;border:none;border-radius:4px;">× အကုန် ဖျက်</button>';
        document.body.appendChild(menu);
        setTimeout(() => {
            document.addEventListener('click', closeEditDeleteMenu, { once: true });
        }, 100);
    };
    window.openEditGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        _grpIds = ridsStr.split(',').filter(Boolean);
        await renderGroupModal();
    };
    async function renderGroupModal() {
        const old = document.getElementById('editRecordModal');
        if (old) old.remove();
        const recs = [];
        for (const id of _grpIds) {
            let r = null;
            try {
                r = await direct.withRetry(() => direct.directGet('lottery_records', id));
            } catch (e) { /* missing → skipped, as before */ }
            if (r) recs.push(r);
        }
        _grpIds = recs.map((r) => r.id);
        if (!recs.length) { closeEditDeleteMenu(); await _grpRefresh(); return; }
        const ft = (recs[0].formula_text || '').trim();
        let rows = '';
        for (const r of recs) {
            rows += '<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">' +
                '<input id="gNum_' + r.id + '" type="text" value="' + escHtml(r.number) + '" style="width:56px;padding:6px;background:#0f172a;color:white;border:1px solid #334155;border-radius:4px;">' +
                '<input id="gAmt_' + r.id + '" type="number" value="' + r.amount + '" style="flex:1;padding:6px;background:#0f172a;color:white;border:1px solid #334155;border-radius:4px;">' +
                '<button onclick="deleteOneInGroup(\'' + r.id + '\')" style="padding:6px 10px;background:#ef4444;color:white;border:none;border-radius:4px;">ဖျက်</button></div>';
        }
        const modal = document.createElement('div');
        modal.id = 'editRecordModal';
        modal.style.cssText = 'position:fixed;z-index:9999;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;';
        modal.innerHTML =
            '<div style="background:#1e293b;border:1px solid #3b82f6;border-radius:12px;padding:20px;min-width:300px;max-width:92vw;max-height:84vh;display:flex;flex-direction:column;">' +
            '<h3 style="color:white;margin:0 0 6px;">ပြင် — ' + escHtml(ft) + '</h3>' +
            '<div style="color:#94a3b8;margin-bottom:12px;">' + recs.length + ' ကွက်</div>' +
            '<div style="overflow-y:auto;">' + rows + '</div>' +
            '<div style="display:flex;gap:8px;margin-top:12px;">' +
            '<button onclick="saveEditGroup()" style="flex:1;padding:10px;background:#3b82f6;color:white;border:none;border-radius:4px;">သိမ်း</button>' +
            '<button onclick="closeEditDeleteMenu()" style="flex:1;padding:10px;background:#475569;color:white;border:none;border-radius:4px;">ပိတ်</button>' +
            '</div></div>';
        document.body.appendChild(modal);
    }
    window.saveEditGroup = async function() {
        try {
            for (const id of _grpIds) {
                const numEl = document.getElementById('gNum_' + id);
                const amtEl = document.getElementById('gAmt_' + id);
                if (!numEl || !amtEl) continue;
                const num = numEl.value.trim();
                const amt = Number(amtEl.value);
                if (!num || !(amt > 0)) { alert('မှန်ကန်စွာ ဖြည့်ပါ'); return; }
                let r = null;
                try {
                    r = await direct.withRetry(() => direct.directGet('lottery_records', id));
                } catch (e) { continue; }
                if (!r) continue;
                if (String(r.number) !== num || Number(r.amount) !== amt) {
                    // NOTE: no number padding here — preserved exactly as before.
                    await direct.withRetry(() => direct.directSave('lottery_records', {
                        id,
                        tenant: r.tenant || tenantId,
                        session: r.session,
                        number: num,
                        amount: amt,
                        agent_name: r.agent_name,
                        player_name: r.player_name,
                        record_type: r.record_type,
                        batch_no: r.batch_no,
                        fromFormula: r.fromFormula,
                        formula_text: r.formula_text
                    }));
                }
            }
            closeEditDeleteMenu();
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteOneInGroup = async function(rid) {
        if (!confirm('ဒီ ၁ ကွက် ဖျက်မလား?')) return;
        try {
            await direct.withRetry(() => direct.directDelete('lottery_records', rid));
            _grpIds = _grpIds.filter((x) => x !== rid);
            if (!_grpIds.length) { closeEditDeleteMenu(); await _grpRefresh(); }
            else await renderGroupModal();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteRecordGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        const ids = ridsStr.split(',').filter(Boolean);
        // Pho Oct 29 speed: totals + deletes run in parallel, not one by
        // one (a 20-line batch was 40+ sequential trips). Same confirm
        // text, same totals; a failed delete still alerts (all deletes
        // are attempted first, unlike before where one failure stopped
        // the rest).
        let total = 0;
        const rs = await Promise.all(ids.map((id) =>
            direct.withRetry(() => direct.directGet('lottery_records', id)).catch(() => null)));
        rs.forEach((r) => { if (r) total += Number(r.amount) || 0; });
        if (!confirm(ids.length + ' ကွက် လုံး ဖျက်မလား? (စုစုပေါင်း ' + total + ')')) return;
        try {
            const dels = await Promise.all(ids.map((id) =>
                direct.withRetry(() => direct.directDelete('lottery_records', id)).then(() => ({ ok: true })).catch((e) => ({ ok: false, e }))));
            const failed = dels.find((d) => !d.ok);
            if (failed) throw failed.e;
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
})();



/* Tap a voucher formula row -> toggle its စာရင်းဖြေ expansion.
   A long-press (>500ms) still opens the group menu and must NOT toggle. */
(function () {
    let downAt = 0, downRow = null;
    const mark = (e) => {
        const tr = e.target && e.target.closest ? e.target.closest('tr[data-rids]') : null;
        if (tr) { downAt = Date.now(); downRow = tr; }
    };
    document.addEventListener('touchstart', mark, { passive: true });
    document.addEventListener('mousedown', mark);
    document.addEventListener('click', (e) => {
        const tr = e.target && e.target.closest ? e.target.closest('tr[data-rids]') : null;
        if (!tr) return;
        if (tr === downRow && Date.now() - downAt > 500) return;
        const nx = tr.nextElementSibling;
        if (nx && nx.classList.contains('vx-row')) nx.hidden = !nx.hidden;
    });
})();

/* ================= 📷 Scan (v178, DESIGN.md Dec 14) =================
   Chooser -> camera/gallery -> compress max 1280px JPEG (low-memory scaled decode) -> POST /scan ->
   lines APPEND to board textarea (editable) + written-total cross-check.
   NEVER auto-saves: user checks/edits, taps save himself. */
/** Null-safe listener (version-skew guard): stale cached HTML may lack a newer element. */
function on(id, ev, fn) { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); }
function scanInfoEl() { return document.getElementById('boardScanInfo'); }
function showScanInfo(text) {
    const el = scanInfoEl();
    if (el) { el.textContent = text; el.hidden = false; el.style.display = ''; }
}
function hideScanInfo() {
    const el = scanInfoEl();
    if (el) { el.hidden = true; el.style.display = 'none'; }
}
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

function scanSetBusy(busy) {
    const btn = document.getElementById('boardScan');
    if (btn) { btn.disabled = !!busy; btn.textContent = busy ? '⏳ Scan…' : '📷 Scan'; }
}
async function scanCompressToB64(file) {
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

async function boardScanFile(file, presetB64) {
    // presetB64: in-page camera frame, already canvas max1280 JPEG 0.8.
    if (!file && !presetB64) return;
    if (file && file.type && file.type.indexOf('image/') !== 0) { showScanInfo('❌ ပုံမဟုတ်ပါ'); return; }
    scanSetBusy(true);
    showScanInfo('⏳ Scan ဖတ်နေတယ်…');
    try {
        let image_b64 = presetB64 || await scanCompressToB64(file);
        const headers = { 'Content-Type': 'application/json' };
        try {
            const tok = (pb && typeof pb.getToken === 'function') ? pb.getToken() : null;
            if (tok) headers['Authorization'] = tok; // raw PB token, same as pb.js _req
        } catch (e) { /* no token — server decides */ }
        let data = null;
        try {
            let blob = scanSpdB64ToBlob(image_b64);
            if (blob) { const shrunk = await scanSpdMaybeShrink(blob); if (shrunk !== blob) { blob = shrunk; image_b64 = await scanSpdBlobToB64(blob); } }
            if (!blob) throw new Error('no jpeg');
            data = await scanSpdPost(blob, '2d', headers, function () { showScanInfo('⏳ လိုင်းနှေးနေတယ် — ပြန်ကြိုးစားနေတယ်…'); });
        } catch (e) { showScanInfo((e && e.scanMsg) || '❌ Scan မရပါ — လိုင်းစစ်ပါ'); return; }
        const lines = (data && Array.isArray(data.lines))
            ? data.lines.map((s) => String(s).trim()).filter(Boolean) : [];
        if (!lines.length) { showScanInfo('❌ စာမတွေ့ပါ — ပြန်ရိုက်ပါ'); return; }
        const ta = document.getElementById('boardTextarea');
        if (!ta) { showScanInfo('❌ Board မတွေ့ပါ'); return; }
        showScanPhoto(image_b64); // original photo right side for compare
        // Append (never replace, never auto-save) — user edits then saves himself.
        ta.value = (ta.value && ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' : '') + lines.join('\n');
        try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
        try { updateBoardPreview(); } catch (e) {}
        // Written-total cross-check: slip total vs parsed total of scanned lines.
        let scanTotal = 0, parsedAny = false;
        for (const line of lines) {
            try {
                const parsed = parseLine(line);
                if (parsed && parsed.length) {
                    parsedAny = true;
                    scanTotal += parsed.reduce((s, p) => s + (Number(p.amount) || 0), 0);
                }
            } catch (e) { /* red line shows in preview; total is best-effort */ }
        }
        const fmt = (n) => { try { return formatMoney(n); } catch (e) { return String(n); } };
        const wt = (data && data.written_total != null && data.written_total !== '')
            ? Number(data.written_total) : null;
        // One concise line below check board (Pho Dec 14 23:16).
        let msg;
        if (wt != null && isFinite(wt)) {
            msg = (parsedAny && wt === scanTotal)
                ? '✅ စုစုပေါင်း တူ ' + fmt(wt)
                : '⚠️ စုစုပေါင်း မတူ ' + fmt(wt) + '≠' + fmt(scanTotal) + ' စစ်ပါ';
        } else {
            msg = '📷 Scan ' + fmt(scanTotal);
        }
        const unc = (data && Array.isArray(data.uncertain)) ? data.uncertain.filter(Boolean) : [];
        if (unc.length) msg += ' · ⚠️ မသေချာ: ' + unc.join(', ');
        showScanInfo('⚠️ မူရင်းစစ်ပြီး Save ပါ · '+msg);
    } catch (e) {
        showScanInfo(e && e.scanCompress ? '❌ ပုံကြီးလွန်းတယ် — Photo ကနေ ရွေးပါ' : '❌ ပုံဖတ်မရပါ — ပြန်ကြိုးစားပါ');
    } finally {
        scanSetBusy(false);
    }
}
if (typeof window !== 'undefined') { window.boardScanFile = boardScanFile; window.boardScanB64 = function (b64) { return boardScanFile(null, b64); }; }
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
    showScanInfo('⚠️ ကင်မရာ မရပါ — Camera Allow လုပ်ပြီး ပြန်နှိပ်ပါ၊ ဒါမှမဟုတ် Photo ရွေးပါ');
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
    if (!b64) { showScanInfo('❌ ပုံရိုက်မရပါ — ပြန်ကြိုးစားပါ'); return; }
    window.boardScanB64(b64);
}
on('scanCamVideo', 'canplay', function () { if (scanCamStream) scanCamShotBtn(true); });
on('scanCamShot', 'click', scanCamTakeShot);
on('scanCamClose', 'click', scanCamStop);
if (typeof window !== 'undefined') { window.openScanCamera = openScanCamera; window.scanCamStop = scanCamStop; }

// Null-safe wiring (version-skew guard): stale cached HTML may lack these.
on('boardScan', 'click', () => {
    const ch = document.getElementById('boardScanChooser');
    if (ch) { ch.hidden = !ch.hidden; ch.style.display = ch.hidden ? 'none' : ''; }
});
on('boardScanCamera', 'click', () => {
    const ch = document.getElementById('boardScanChooser');
    if (ch) { ch.hidden = true; ch.style.display = 'none'; }
    openScanCamera(); // in-page only; never the external capture input
});
on('boardScanGallery', 'click', () => {
    const ch = document.getElementById('boardScanChooser');
    if (ch) { ch.hidden = true; ch.style.display = 'none'; }
    const inp = document.getElementById('boardScanGalleryInput');
    if (inp) inp.click();
});
on('boardScanCameraInput', 'change', (e) => {
    const f = e.target && e.target.files && e.target.files[0];
    if (e.target) e.target.value = '';
    boardScanFile(f);
});
on('boardScanGalleryInput', 'change', (e) => {
    const f = e.target && e.target.files && e.target.files[0];
    if (e.target) e.target.value = '';
    boardScanFile(f);
});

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
    var KEY = 'boardRestore_2dAgent_v1', TTL = 12 * 60 * 60 * 1000;
    var restoring = false, restoreDone = false, cancelled = false, lastCore = '';
    function el(id) { return document.getElementById(id); }
    function hash(s) { s = String(s || ''); var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
    function owner() { try { return hash((tenantId || '') + '|' + (agentName || '')); } catch (e) { return ''; } }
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

