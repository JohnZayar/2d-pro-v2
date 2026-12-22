/**
 * app.js — 2D Master Offline v50
 * Fully offline: IndexedDB on this phone is the ONLY data store.
 * No server, no sync. Activation key + PIN replaces login.
 * Forked from 2D Master Pro v2 (online) — that app is untouched.
 */
import * as db from './lib/db.js';
import * as pb from './lib/pb.js';
import * as sync from './lib/sync.js';
import { parseBoard, parseBoardReport, parseLine, boardLineGroups } from './lib/parser.js?v=v109';
import {
    formatMoney, formatDateStr, getWeekMondayStr, remainingDigits,
    uid, showToast, escHtml, extractDigits, agentEmailFor, agentPasswordFor,
    agentEmailForNum, agentPasswordForNum, agentCodeFor, parseAgentCode, generateAgentSecret
} from './lib/utils.js';

// Global safety net: log unhandled promise rejections instead of failing silently.
if (typeof window !== 'undefined') {
    window.addEventListener('unhandledrejection', (e) => {
        console.error('[master] Unhandled rejection:', e.reason);
    });
}

const MM_DAYS = ['တနင်္ဂနွေ', 'တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ', 'စနေ'];

const state = {
    user: null,
    tenantId: null,     // local tenant id
    tenantPbId: null,   // PocketBase tenant id (used in relation fields)
    sessions: [],
    agents: [],
    activeSessionId: localStorage.getItem('v2_active_session') || null,
    editingAgentId: null,
    voucherSessionId: null,
    weeklyOffset: 0,
    lastVoucherText: '',
    voucherBatchTexts: [], // v27 — one plain-text voucher per batch (render order)
    entryStaged: [], // v44 — quick-entry staged rows (ထည့်မည် + Digital board modal Save); saved by the main Save
    lastOverText: '',
    syncTimer: null,
};

const $ = (id) => document.getElementById(id);
/** Null-safe listener (version-skew guard): stale cached HTML may lack a newer element. */
function on(id, ev, fn) { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); }

/* ================= OFFLINE AUTH (device license + PIN) ================= */
// License scheme (Pho Nov 3): key = "deviceId|app|expiry.sig", ECDSA P-256
// over the UTF-8 payload. Trial expiry is YYYYMMDD fixed from issue date;
// paid is NEVER. Binding is ANDROID_ID via the Java bridge (install-ID
// fallback only when the bridge is absent).
// ECDSA P-256 public key (SPKI DER, base64). The private key stays ONLY with Pho.
// Anyone reading this file cannot forge activation keys.
const OFF_PUBKEY_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAECmHe8rKGM3xv4VCKtrg1CyNkeCl0rZfWSbZDX9R1LgslGQqbWxEq10N8UaZI6meL3CXqrq78dgXN4+vqMZux6w==';
const OFF_LS = { installId: 'off_install_id', activated: 'off_activated', pinHash: 'off_pin_hash', license: 'off_license' };

function offInstallId() {
    let id = null;
    try { id = localStorage.getItem(OFF_LS.installId); } catch (e) {}
    if (!id) {
        id = 'off-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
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
    if (parts[1] !== '2D') return { ok: false, reason: 'mismatch' };
    if (parts[0] !== offDeviceId()) return { ok: false, reason: 'mismatch' };
    if (parts[2] !== 'NEVER') {
        if (!/^\d{8}$/.test(parts[2])) return { ok: false, reason: 'bad' };
        if (parts[2] < offTodayYMD()) return { ok: false, reason: 'expired' };
    }
    return (await offVerifySig(payload, sig)) ? { ok: true } : { ok: false, reason: 'bad' };
}
/* Login-card screens (the card's innerHTML is swapped per step). */
function offRenderActivation(expired) {
    const id = offDeviceId();
    document.querySelector('.login-card').innerHTML =
        '<h1>📴 2D Master</h1><p class="sub">Offline — ' + (expired ? 'Key သက်တမ်းကုန်ပြီ — Key အသစ် ထည့်ပါ' : 'activate လုပ်ပါ') + '</p>' +
        '<div class="small muted">Device ID (ဒါကို ရောင်းသူ့ဆီပို့ပါ)</div>' +
        '<div class="act-id" id="offActId">' + escHtml(id) + '</div>' +
        '<button class="btn small gray block" onclick="navigator.clipboard && navigator.clipboard.writeText(document.getElementById(\'offActId\').textContent).then(()=>showToast(\'ကူးပြီးပြီ\'))">📋 ID ကူးမယ်</button>' +
        '<input id="offKey" type="text" placeholder="License Key ထည့်ပါ" autocomplete="off" style="margin-top:10px">' +
        '<button class="btn block" onclick="window.offActivate()">Activate လုပ်မယ်</button>' +
        '<div id="loginError"></div>';
}
function offRenderSetPin() { offEnterAppLocal(); }
function offRenderPinEntry() { offEnterAppLocal(); }
window.offActivate = async function () {
    const key = ($('offKey') || {}).value || '';
    const err = $('loginError');
    if (!key.trim()) { err.textContent = 'License Key ထည့်ပါ'; return; }
    err.textContent = 'စစ်နေတယ်…';
    const r = await offCheckLicense(key.trim());
    if (!r.ok) { err.textContent = r.reason === 'expired' ? 'Key သက်တမ်းကုန်နေပြီ — အသစ် တောင်းပါ' : 'Key မှားနေတယ် — ရောင်းသူ့ကို ပြန်မေးပါ'; return; }
    try { localStorage.setItem(OFF_LS.license, key.trim()); } catch (e) {}
    await offEnterAppLocal(); // v76/v1.0.43 (Pho Dec 15): no PIN lock
};
window.offSetPin = async function () { await offEnterAppLocal(); };
window.offUnlock = async function () { await offEnterAppLocal(); };
async function offEnterAppLocal() {
    state.user = { id: 'local', email: 'local', name: 'Offline User' };
    pb.setLocalSession(state.user);
    await enterApp();
}
window.offChangePin = async function () { showToast('PIN လော့ခ် မရှိတော့ပါ'); };

/* Device-license boot decision (Pho Nov 3). A stored new license governs
   over the legacy flag, so an expired trial can never fall back to
   permanent access. Legacy installs without a stored license are
   grandfathered. Expiry never wipes data or PIN. */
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

/* ================= BOOT ================= */

document.addEventListener('DOMContentLoaded', init);

/** Robust winning-number lookup: matches by local session ID or server _pbId, no index dependency. */
async function _getWins(sessionId) {
    try {
        const all = await db.getAll('winning_numbers');
        let pbId = null;
        try { const s = await db.get('sessions', sessionId); if (s) pbId = s._pbId; } catch (e) {}
        // Also check if sessionId itself is a _pbId (session pulled from server)
        return all.filter((w) => w.session === sessionId || (pbId && w.session === pbId) || w.session === (pbId || ''));
    } catch (e) { return []; }
}

async function init() {
    bindUI();
    await db.openDB().catch((e) => console.error('IDB open failed', e));
    // Offline gate: device-bound license only — no PIN (Pho Dec 15).
    showPage('page-login');
    await offGateBoot();
}

function showPage(id) {
    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    $(id).classList.add('active');
}

function bindUI() {
    // Offline: login card content is rendered by offRender* — no static loginBtn/loginPass.

    $('fabSession').addEventListener('click', openSessionModal);
    $('nsSave').addEventListener('click', saveSession);

    // v47 (Pho Dec 10 11:50–11:51 — entry like the Agent picture): the
    // main entry screen has NO textarea anymore — text entry lives in the
    // 📋 Digital board modal. The modal textarea is an editable typing
    // surface BY DESIGN (like Agent's); it has NO focus listener here, so
    // tapping it never changes the keyboard target — the app keyboard
    // serves ONLY the three boxes on the main screen (v45), and the modal
    // covers the fixed keypad while it is open (like Agent).
    // v44: tap a staged row's × to delete ONLY that row (no confirm).
    // Delegated (the tbody re-renders, so the listener lives on it):
    // only buttons carrying data-sidx delete — anything else does nothing.
    on('entryStagedBody', 'click', (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-sidx]') : null;
        if (!b) return;
        deleteEntryStagedRow(Number(b.getAttribute('data-sidx')));
    });
    // v47: Digital board modal — picker panel (delegated) + live preview
    // on every textarea input (like Agent's board). The modal textarea is
    // editable by design; no focus listener, no keyboard routing to it.
    on('boardPlayerPanel', 'click', (e) => {
        const newRow = e.target && e.target.closest ? e.target.closest('[data-new]') : null;
        if (newRow) { openBoardNewPerson(); return; }
        const row = e.target && e.target.closest ? e.target.closest('[data-pidx]') : null;
        if (!row) return;
        pickBoardPanelPlayer(Number(row.getAttribute('data-pidx')));
    });
    on('boardTextarea', 'input', boardPhoneInput);
    // v96 (Pho Dec 17 22:51 "ကြိုပြမှာ", 22:54 "စာမလိုဘူး ထိဖျက်"):
    // tap a preview (ကြိုပြ) line -> delete THAT line IMMEDIATELY.
    // No menu, no confirm text. Delegated: preview re-renders on
    // every keystroke. Total row has no data-pv-idx.
    on('boardPreview', 'click', (e) => {
        const row = e.target && e.target.closest ? e.target.closest('[data-pv-idx]') : null;
        if (!row) return;
        deletePreviewLine(Number(row.getAttribute('data-pv-idx')));
    });
    document.addEventListener('click', (e) => {
        const panel = $('boardPlayerPanel');
        if (!panel || panel.style.display !== 'block') return;
        if (e.target && e.target.closest && e.target.closest('#boardPlayerFieldWrap')) return;
        panel.style.display = 'none';
    });
    // Refit open modal sheets when the phone keyboard opens/closes.
    if (window.visualViewport) window.visualViewport.addEventListener('resize', fitOpenSheets);
    document.querySelectorAll('[data-close]').forEach((b) => {
        b.addEventListener('click', () => {
            const m = b.closest('.modal');
            if (!m) return;
            m.classList.remove('open');
            // v39: the × button is the agent modal's cancel path — it
            // bypasses closeModal, so clear the picker-return flag here.
            // v43: also leave quick mode (class + flag) on this path.
            if (m.id === 'boardModal') clearScanPhoto();
            if (m.id === 'modal-agent') {
                state.agentModalReturnToEntry = false;
                state.agentModalQuick = false;
                m.classList.remove('quick');
            }
        });
    });

    $('winSave').addEventListener('click', saveWinning);
    $('limitSave').addEventListener('click', saveLimit);
    // v98: ledger အကွက် Limit dialog — live per keystroke, same as ကြီးငယ်.
    $('limitInput').addEventListener('input', (e) => applyAppLimitLive(e.target.value));
    $('limitInput').addEventListener('blur', (e) => {
        flushLimitMirror();
        if (String(e.target.value).trim() === '') e.target.value = '0';
    });
    $('addAgentBtn').addEventListener('click', () => openAgentModal(null));
    $('agSave').addEventListener('click', saveAgent);

    // Offline: no sync button, no buyer/agent-login management, PIN replaces password.
    const logoutBtn = $('logoutBtn');
    if (logoutBtn) logoutBtn.addEventListener('click', doLogout);
    const resetBtn = $('resetAppBtn');
    if (resetBtn) resetBtn.addEventListener('click', resetApp);
    const pinChangeBtn = $('pinChangeBtn');
    if (pinChangeBtn) pinChangeBtn.addEventListener('click', () => window.offChangePin());

    // vouchers / overlimit
    // v91: no voucher session selector — header session is the one session.
    $('homeDailyDate').addEventListener('change', (e) => { _homeDailyDate = e.target.value; renderHomeDaily(); });
    // v27 — per-voucher Total-row buttons (Pho Dec 9 13:31/13:33:
    // under EACH voucher sheet, in the Total row). The buttons are
    // re-rendered with every renderVoucherContent(), so one delegated
    // listener on #voucherContent routes each tap to its own batch.
    // v28 — Pho Dec 9 13:52 phone check: v27 put the icons in the AMOUNT
    // (right) cell and they WRAPPED below the amount. Icons now live in
    // the LEFT (label) cell, immediately after "Total", same line.
    // v29 — Pho Dec 9 13:57, 3D screenshot model ("အခုလိုပဲအကုန်လုပ်လိုက်တော့"):
    // header "NO n" + "Copy" TEXT button (gold pill); Total row left = Share
    // + Print icons ONLY (no text, no Copy); right = "Total {amount}".
    on('voucherContent', 'click', onVoucherContentClick);
    on('savedVoucherContent', 'click', onSavedVoucherClick); // v85 overlay
    $('wkPrev').addEventListener('click', () => { state.weeklyOffset = (state.weeklyOffset || 0) - 1; renderWeekly(); });
    $('wkNext').addEventListener('click', () => { state.weeklyOffset = (state.weeklyOffset || 0) + 1; renderWeekly(); });
    $('overCopyBtn').addEventListener('click', copyOverlimit);
    $('overToAkanBtn').addEventListener('click', sendOverToAkan);
    // v30 — the over card has its OWN bookie picker (overBookieSelect).
    // v35: it is the ONLY bookie picker left (the akandain tab is gone) —
    // changing it while a share-confirm is up voids that confirm.
    on('overBookieSelect', 'change', () => onBookiePick());
    // v35: merged pickers — an akan pick shows the ⬆️ အထွက် badge + orange
    // tint (entry). v37: the entry picker is a custom button + panel
    // (Agent Offline pattern) — the hidden select still owns the state.
    on('entryPlayerSelect', 'change', () => { onEntryPersonPicked(); syncEntryBoardPerson('entry'); retargetStagedPerson($('entryPlayerSelect').value); });
    // v37: tapping a panel row picks that person; tapping anywhere outside
    // the field wrap closes the open panel.
    // v39: the gold "+ လူသစ်…" row (data-new) opens the agent modal
    // instead — it is never a person pick.
    on('entryPlayerPanel', 'click', (e) => {
        const newRow = e.target && e.target.closest ? e.target.closest('[data-new]') : null;
        if (newRow) { openEntryNewPerson(); return; }
        const row = e.target && e.target.closest ? e.target.closest('[data-pidx]') : null;
        if (!row) return;
        pickEntryPanelPlayer(Number(row.getAttribute('data-pidx')));
    });
    document.addEventListener('click', (e) => {
        const panel = $('entryPlayerPanel');
        if (!panel || panel.style.display !== 'block') return;
        if (e.target && e.target.closest && e.target.closest('#entryPlayerFieldWrap')) return;
        panel.style.display = 'none';
    });
    // v30 — confirm bar on the over screen (null-safe: stale HTML may lack it).
    on('overChunk10', 'click', () => toggleOverChunkSize(10));
    on('overChunk20', 'click', () => toggleOverChunkSize(20));
    on('overChunk30', 'click', () => toggleOverChunkSize(30));
    on('overConfirmYes', 'click', confirmOverDeduct);
    on('overConfirmNo', 'click', discardOverConfirm);
    // Server URL UI removed (hardcoded to https://2d.skylinkvpn.stream)
}

/* ================= AUTH ================= */

/* ================= OFFLINE AUTH (lock, not logout) ================= */
// "Logout" on the offline app just locks the screen — data stays on the phone.
async function doLogout() {
    // v76 (Pho Dec 15): no lock anymore — entering never asks again.
    showToast('လော့ခ် မရှိတော့ပါ');
}

/* ============ BUYER ACCOUNT CREATION (Option 2) ============ */
async function createBuyerAccount() {
    // Seller-only: buyers cannot create sub-buyers
    if (!state.user || state.user.email !== 'johnzyt7@gmail.com') {
        showToast('ခွင့်မရှိပါ');
        return;
    }
    const emailEl = $('buyerEmail');
    const shopEl = $('buyerShop');
    const resultEl = $('buyerResult');
    const btn = $('buyerCreateBtn');
    const email = (emailEl.value || '').trim().toLowerCase();
    const shopName = (shopEl.value || '').trim();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        showToast('Email မှန်အောင်ရိုက်ပါ');
        return;
    }
    if (!shopName) {
        showToast('ဆိုင်နာမည် ရိုက်ပါ');
        return;
    }
    if (!pb.isLoggedIn() || !sync.isOnline()) {
        showToast('အင်တာနက် လိုတယ်');
        return;
    }
    btn.disabled = true;
    btn.textContent = 'လုပ်နေတယ်…';
    resultEl.style.display = 'none';
    try {
        // Generate temp password: 8 chars, letters + digits
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
        let tmp = '';
        const rnd = new Uint8Array(8);
        crypto.getRandomValues(rnd);
        for (let i = 0; i < 8; i++) tmp += chars[rnd[i] % chars.length];
        // 1. Create tenant
        const tenant = await pb.create('tenants', { name: shopName });
        // 2. Create user linked to tenant
        // Note: verified/emailVisibility omitted — PocketBase restricts these on API create by non-admins
        await pb.create('users', {
            email: email,
            password: tmp,
            passwordConfirm: tmp,
            name: shopName,
            tenant: tenant.id
        });
        // 3. Create per-tenant agent account #1 (for Agent app sync, tenant-isolated)
        // Buyer can add up to 4 more via Agent management (5 total max)
        const agentEmail = agentEmailForNum(tenant.id, 1);
        const agentSecret1 = generateAgentSecret();
        const agentPass = agentPasswordForNum(tenant.id, 1, agentSecret1);
        const agentCode1 = agentCodeFor(tenant.id, 1, agentSecret1);
        await pb.create('users', {
            email: agentEmail,
            password: agentPass,
            passwordConfirm: agentPass,
            name: `Agent 1 (${shopName})`,
            tenant: tenant.id
        });
        resultEl.style.display = '';
        resultEl.innerHTML =
            '<div style="background:#052e16;border:1px solid #16a34a;border-radius:8px;padding:10px;margin-top:8px">' +
            '<div style="color:#4ade80;font-weight:bold">✅ Buyer account ရပြီ</div>' +
            '<div class="mt">Email: <b>' + escHtml(email) + '</b></div>' +
            '<div>Temp password: <b style="font-size:16px;letter-spacing:1px">' + escHtml(tmp) + '</b></div>' +
            '<div class="small muted mt">Buyer ကို ပို့ပေးပါ — သူ Settings မှာ password ချိန်းရမယ်</div>' +
            '<div class="mt" style="border-top:1px solid #16a34a;padding-top:8px">Agent 1 Code: <b style="font-size:14px;letter-spacing:1px">' + escHtml(agentCode1) + '</b><div class="small muted">ကူးယူထားပါ — နောက်မှ ပြန်မရဘူး</div></div>' +
            '</div>';
        emailEl.value = '';
        shopEl.value = '';
        showToast('✅ Buyer ထုတ်ပြီးပြီ');
    } catch (e) {
        console.warn('buyer create failed', e);
        let msg = 'မရဘူး: ' + (e.message || 'error');
        if (/already|exists|unique/i.test(e.message || '')) msg = 'ဒီ email ရှိနေပြီးသား';
        showToast(msg);
    } finally {
        btn.disabled = false;
        btn.textContent = 'ထုတ်မယ်';
    }
}

async function renderBuyerList() {
    const box = $('buyerList');
    if (!box) return;
    box.innerHTML = '<div class="muted">တင်နေတယ်…</div>';
    try {
        // Fetch all users, filter in JS by name (email is hidden by PocketBase for other users)
        // Agents are named "Agent N" or "Agent N (Shop)"; buyers have shop names; exclude Pho himself
        const users = await pb.list('users', { perPage: 100 });
        const allUsers = (users.items || users);
        const myEmail = (state.user && state.user.email || '').toLowerCase();
        const buyers = allUsers.filter((u) => {
            const name = (u.name || '').trim();
            const email = (u.email || '').toLowerCase();
            if (email === 'johnzyt7@gmail.com' || email === myEmail) return false;
            if (name.toLowerCase().startsWith('agent ')) return false;
            return true;
        });
        if (!buyers.length) {
            box.innerHTML = '<div class="muted">Buyer မရှိသေးပါ</div>';
            return;
        }
        // Fetch agent limits for all buyers in one query (fast)
        let limitMap = {};
        try {
            const limRes = await pb.list('app_settings', { filter: 'key ~ "agent_limit_"', perPage: 100 });
            for (const r of (limRes.items || limRes)) {
                const tid = (r.key || '').replace('agent_limit_', '');
                limitMap[tid] = parseInt(r.value, 10) || 5;
            }
        } catch (e) { /* ignore */ }
        let html = '<div style="overflow-x:auto"><table class="v-table"><thead><tr><th>Email</th><th>ဆိုင်</th><th>Agent</th><th>အခြေအနေ</th><th></th></tr></thead><tbody>';
        for (const b of buyers) {
            const disabled = !!b.disabled;
            const tenantId = typeof b.tenant === 'string' ? b.tenant : (b.tenant && b.tenant.id);
            const limit = limitMap[tenantId] || 5;
            html += '<tr>' +
                '<td>' + escHtml(b.email) + '</td>' +
                '<td>' + escHtml(b.name || '') + '</td>' +
                '<td><button class="btn small gray" onclick="editAgentLimit(\'' + (tenantId || '') + '\',' + limit + ')">' + limit + ' ✏️</button></td>' +
                '<td>' + (disabled ? '<span style="color:#ef4444">🔴 ပိတ်</span>' : '<span style="color:#4ade80">🟢 ဖွင့်</span>') + '</td>' +
                '<td style="white-space:nowrap"><button class="btn small ' + (disabled ? 'gray' : 'red') + '" style="padding:4px 8px;font-size:12px" onclick="toggleBuyerDisabled(\'' + b.id + '\',' + (!disabled) + ')">' + (disabled ? 'ဖွင့်' : 'ပိတ်') + '</button>' +
                '<button class="btn small" style="padding:4px 8px;font-size:12px;background:#374151;color:#fca5a5;border:1px solid #4b5563;margin-left:4px" onclick="deleteBuyerAccount(\'' + b.id + '\',\'' + escHtml(b.email).replace(/'/g, "\\'") + '\')">×</button></td>' +
                '</tr>';
        }
        html += '</tbody></table></div>';
        box.innerHTML = html;
    } catch (e) {
        box.innerHTML = '<div class="muted">မရဘူး: ' + escHtml(e.message || 'error') + '</div>';
    }
}

window.toggleBuyerDisabled = async function toggleBuyerDisabled(userId, disable) {
    const action = disable ? 'ပိတ်' : 'ဖွင့်';
    if (!confirm('ဒီ buyer ကို ' + action + 'မလား? (agent လည်း ' + action + 'မယ်)')) return;
    try {
        await pb.update('users', userId, { disabled: disable });
        // Also disable/enable the tenant's agent account
        try {
            const buyer = await pb.getOne('users', userId);
            const tenantId = buyer.tenant;
            if (tenantId) {
                // Disable/enable all of this tenant's agent accounts (up to 5)
                for (let n = 1; n <= 5; n++) {
                    try {
                        const agentEmail = agentEmailForNum(tenantId, n);
                        const agents = await pb.list('users', { filter: `email="${agentEmail}"`, perPage: 1 });
                        const agent = (agents.items || agents)[0];
                        if (agent) {
                            await pb.update('users', agent.id, { disabled: disable });
                        }
                    } catch (e) { /* agent n may not exist */ }
                }
            }
        } catch (e) {
            console.warn('Agent toggle failed:', e.message);
        }
        showToast(disable ? '🔴 ပိတ်ပြီးပြီ' : '🟢 ဖွင့်ပြီးပြီ');
        renderBuyerList();
    } catch (e) {
        showToast('❌ ' + (e.message || 'error'));
    }
}

/** Delete a buyer account permanently (seller only). Also deletes their agents. */
window.deleteBuyerAccount = async function deleteBuyerAccount(userId, email) {
    if (!confirm('"' + email + '" ကို အပြီးဖျက်မလား? (agent တွေလည်း ပျက်မယ်, ပြန်မရဘူး)')) return;
    if (!confirm('သေချာလား? နောက်ဆုံး အကြိမ် မေးတာ')) return;
    try {
        try {
            const buyer = await pb.getOne('users', userId);
            const tenantId = buyer.tenant;
            if (tenantId) {
                const prefix = 'agent_' + tenantId + '_';
                const res = await pb.list('users', { filter: 'email ~ "' + prefix + '"', perPage: 100 });
                const agents = (res.items || res);
                for (const a of agents) {
                    try { await pb.del('users', a.id); } catch (e) {}
                }
            }
        } catch (e) { console.warn('Agent cleanup failed:', e.message); }
        await pb.del('users', userId);
        showToast('🗑️ ဖျက်ပြီးပြီ');
        renderBuyerList();
    } catch (e) {
        showToast('❌ ' + (e.message || 'error'));
    }
};

/* ============ PASSWORD CHANGE (disabled offline — PIN is used instead) ============ */
async function changePassword() { /* offline: unreachable */ }


async function enterApp() {
    // OFFLINE: no sync, no server. Local IndexedDB is everything.
    showPage('page-main');
    const sessionList = $('sessionList');
    if (sessionList) sessionList.innerHTML = '<div class="empty">⏳ တင်နေတယ်… ခနစောင့်ပါ</div>';
    state.tenantId = 'local';
    state.tenantPbId = 'local';
    updateSyncPill();
    await loadSessions();
    await loadAgents();
    await backfillDates().catch((e) => console.warn('backfillDates failed:', e.message));
    await sweepOrphanRecords().catch((e) => console.warn('sweepOrphanRecords failed:', e.message));
    await loadSettingsIntoUI();
    renderSessions();
    renderAgents();
    if (state.activeSessionId) renderLedger();
    updateSyncPill();
    // Reminders: session-close countdown + winning-number nudge, every 30s.
    clearInterval(state.remindTimer);
    updateReminders().catch(() => {});
    state.remindTimer = setInterval(() => { updateReminders().catch(() => {}); }, 30000);
    // Web Share Target still works offline (Viber share -> board).
    handleSharedText();
    if (window.__boardRestoreTry) window.__boardRestoreTry();
}

/**
 * If the app was opened via Web Share Target (e.g. Viber message shared),
 * open the digital board with the shared text pre-filled.
 */
function handleSharedText() {
    let text = '';
    try { text = new URLSearchParams(location.search).get('text') || ''; } catch (e) {}
    if (!text.trim()) return;
    // Clean the URL so a refresh doesn't re-trigger.
    try { history.replaceState(null, '', location.pathname); } catch (e) {}
    const sid = state.activeSessionId || (state.sessions[0] && state.sessions[0].id);
    if (!sid) { showToast('⚠️ Session အရင် ဖွင့်ပါ'); return; }
    // v47: the entry tab has no textarea anymore — the shared text goes
    // into the Digital board modal (the entry board now), pre-filled with
    // the live preview already run.
    openEntry(sid);
    window.openBoard();
    const ta = $('boardTextarea');
    if (ta) {
        ta.value = text.trim();
        updateBoardPreview();
        showToast('📋 Viber စာရင်း ထည့်ပြီးပြီ — စစ်ပြီး သိမ်းပါ');
    }
}

/* ================= REMINDERS ================= */
// Session-close countdown + winning-number nudge. Runs every 30s while the app is open.
const _remindState = { warned: {} };

async function updateReminders() {
    const bar = $('reminderBar');
    if (!bar) return;
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const todayStr = `${dd}.${mm}.${now.getFullYear()}`;
    let html = '', cls = '', tap = null;

    for (const s of state.sessions) {
        if (!s || s.date !== todayStr || s.closed) continue;
        const isAM = (s.timeType || '') === 'မနက်ပိုင်း';
        const [hh, mi] = isAM ? [11, 55] : [15, 55];
        const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mi, 0);
        let wins = [];
        try { wins = await _getWins(s.id) || []; } catch (e) {}
        const hasWin = wins.length > 0;
        const msLeft = cutoff.getTime() - now.getTime();
        const label = sessionLabel(s);

        // Offline v22 (Pho Nov 23): NO auto-close, so no "closing soon"
        // countdown. The nudge below (enter the winning number) stays.
        if (!hasWin && msLeft <= 0) {
            // 🏆 closed but no winning number yet — nudge to enter it
            html = `🏆 ပေါက်သီး ထည့်ပါ — ${escHtml(label)}`;
            cls = 'win';
            tap = () => switchTab('winning');
            break;
        }
    }

    if (html) {
        bar.className = 'reminder-bar ' + cls;
        bar.innerHTML = html;
        bar.style.display = '';
        bar.onclick = tap || (() => {});
    } else {
        bar.style.display = 'none';
        bar.onclick = null;
    }
}

/* ================= TENANT ================= */

async function ensureTenant() {
    // OFFLINE: single local tenant.
    state.tenantId = 'local';
    state.tenantPbId = 'local';
    return { id: 'local' };
}


/* Copy the Agent link code to clipboard */
function copyLinkCode() {
    const code = state.tenantPbId || '';
    if (!code) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(() => alert('ကူးပြီးပါပြီ ✅')).catch(() => fallbackCopy(code));
    } else {
        fallbackCopy(code);
    }
}
function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); alert('ကူးပြီးပါပြီ ✅'); } catch (e) { alert('ကူးမရပါ: ' + text); }
    document.body.removeChild(ta);
}
window.copyLinkCode = copyLinkCode;

/* ================= SYNC ================= */

function serverPayload(obj) {
    const out = {};
    for (const k of Object.keys(obj || {})) {
        if (k === 'id' || k === '_pbId' || k === '_updated' || k === '_deleted') continue;
        out[k] = obj[k];
    }
    return out;
}

/** Create: save locally + queue. Immediate server sync ONLY for sessions (need server ID for refs).
 *  Records save instantly to phone — background sync pushes to server without blocking. */
async function createRecord(collection, data) {
    const obj = Object.assign({ id: uid(), _updated: Date.now() }, data);
    obj.tenant = state.tenantPbId;
    await db.put(collection, obj);

    // Sessions need immediate server ID (records reference it) — keep blocking sync here.
    // All other collections (lottery_records etc.) go through background queue only → instant save.
    if (collection === 'sessions' && pb.isLoggedIn() && sync.isOnline()) {
        try {
            const created = await pb.create(collection, serverPayload(obj));
            const oldId = obj.id;
            obj.id = created.id;
            obj._pbId = created.id;
            obj._updated = Date.now();
            await db.del(collection, oldId);
            await db.put(collection, obj);
            await remapSessionRefs(oldId, created.id);
            updateSyncPill();
            return obj;
        } catch (e) {
            if (e.code !== 'NETWORK_ERROR' && !(e.code >= 400 && e.code < 500)) throw e;
            // fall through → queue
        }
    }
    await sync.queueOp({ op: 'create', collection, localId: obj.id, data: obj });
    updateSyncPill();
    return obj;
}

async function updateRecord(collection, obj) {
    obj._updated = Date.now();
    await db.put(collection, obj);
    if (pb.isLoggedIn() && sync.isOnline() && obj._pbId) {
        try {
            await pb.update(collection, obj._pbId, serverPayload(obj));
            updateSyncPill();
            return obj;
        } catch (e) { /* fall through → queue */ }
    }
    await sync.queueOp({ op: obj._pbId ? 'update' : 'create', collection, localId: obj.id, data: obj });
    updateSyncPill();
    return obj;
}

async function deleteRecord(collection, obj) {
    await db.del(collection, obj.id);
    await sync.queueOp({ op: 'delete', collection, localId: obj.id, data: obj });
    updateSyncPill();
}

/** Point children at the new session id (after server created it). */
async function remapSessionRefs(oldId, newId) {
    if (oldId === newId) return;
    for (const coll of ['lottery_records', 'winning_numbers']) {
        const kids = await db.query(coll, 'by_session', oldId);
        for (const k of kids) {
            k.session = newId;
            k._updated = Date.now();
            await db.put(coll, k);
        }
    }
    if (state.activeSessionId === oldId) {
        state.activeSessionId = newId;
        localStorage.setItem('v2_active_session', newId);
    }
}

/**
 * Before pushing, resolve queued child ops whose session has since
 * received a server id (offline-created sessions). Prevents 400 poison-drops.
 */
async function resolvePendingRelations() {
    if (!pb.isLoggedIn() || !sync.isOnline()) return false;
    let fixed = false;
    const queue = await db.getAll('sync_queue');
    for (const e of queue) {
        if (e.op !== 'create') continue;
        if (e.collection !== 'lottery_records' && e.collection !== 'winning_numbers') continue;
        const sessId = e.data && e.data.session;
        if (!sessId) continue;
        const s = await db.get('sessions', sessId);
        if (!s) continue;
        if (!s._pbId) {
            try {
                const created = await pb.create('sessions', serverPayload(s));
                const oldId = s.id;
                s._pbId = created.id; s._updated = Date.now();
                await db.put('sessions', s);
                await remapSessionRefs(oldId, created.id);
                // drop the session's own queued create (already on server)
                const q2 = await db.getAll('sync_queue');
                for (const se of q2) {
                    if (se.collection === 'sessions' && se.op === 'create' && se.localId === oldId) {
                        await db.del('sync_queue', se.id);
                    }
                }
                fixed = true;
            } catch (err) { continue; }
        }
        const sNow = await db.get('sessions', sessId === s.id ? s.id : sessId);
        const pbSid = (sNow && sNow._pbId) || (s._pbId);
        if (pbSid && e.data.session !== pbSid) {
            e.data.session = pbSid;
            await db.put('sync_queue', e);
            const local = await db.get(e.collection, e.localId);
            if (local && local.session !== pbSid) {
                local.session = pbSid;
                local._updated = Date.now();
                await db.put(e.collection, local);
            }
            fixed = true;
        }
    }
    return fixed;
}

/** Auto-ack batches for Agent "Ok" display. Runs after sync. Writes to batch_acks. */
async function writeBatchAcks() {
    // OFFLINE: no Agent app, no server acks.
}


async function fullSync(manual) {
    // OFFLINE: no server to sync with.
    return { ok: true, offline: true };
}


async function updateSyncPill(force, text) {
    // v85: the Offline pill is removed from the header (Pho Dec 17 —
    // session picker sits in its place); callers stay, this is a no-op
    // when the pill element is absent (also stale-HTML safe).
    const pill = $('syncPill');
    if (!pill) return;
    if (force) { pill.className = force; pill.textContent = text; return; }
    const pending = await db.count('sync_queue').catch(() => 0);
    if (!sync.isOnline()) { pill.className = 'off'; pill.textContent = '🔴 Offline'; }
    else if (pending > 0) { pill.className = 'busy'; pill.textContent = `🟡 ${pending} ကျန်`; }
    else { pill.className = 'ok'; pill.textContent = '🟢 Synced'; }
}

/** Tap the sync pill: manual sync + show what's stuck in the queue (diagnostic). */
window.syncNowManual = async function syncNowManual() {
    showToast('📴 Offline app — ဒေတာက ဒီဖုန်းထဲမှာပဲ ရှိတယ်');
    updateSyncPill();
};

/** Disaster recovery: push all local records to the (wiped) server. */
async function doRepushAll() {
    if (!confirm('ဖုန်း ထဲ က data အကုန် server ကို ပြန် တင်မလား?\n(Server data ပျက်သွားလို့ ပြန် တင်တာ)')) return;
    showToast('📤 ပြန် တင်နေ ပြီ…');
    updateSyncPill('busy', '⏳ Upload…');
    try {
        const res = await sync.repushAll();
        const msg = `📤 ${res.queued} တင်, ✅ ${res.pushed} ရောက်` +
            (res.failed ? `, ❌ ${res.failed} မရ` : '') +
            (res.errors.length ? '\n' + res.errors.slice(0, 3).join('\n') : '');
        showToast(msg);
    } catch (e) {
        showToast('❌ ပြန် တင် မရပါ: ' + e.message);
    }
    updateSyncPill();
}

/** Repush only sessions (safe, no duplication risk for records). */
async function doRepushSessions() {
    if (!confirm('Sessions တွေ ကို server ကို ပြန် တင်မလား?')) return;
    showToast('📤 Sessions တင်နေ ပြီ…');
    updateSyncPill('busy', '⏳ Upload…');
    try {
        const res = await sync.repushAll(['sessions']);
        const msg = `📤 ${res.queued} တင်, ✅ ${res.pushed} ရောက်` +
            (res.failed ? `, ❌ ${res.failed} မရ` : '') +
            (res.errors.length ? '\n' + res.errors.slice(0, 3).join('\n') : '');
        showToast(msg);
    } catch (e) {
        showToast('❌ တင် မရပါ: ' + e.message);
    }
    updateSyncPill();
}

async function getSetting(key, fallback) {
    const all = await db.getAll('app_settings');
    const matches = all.filter((r) => r.key === key);
    if (!matches.length) return fallback;
    matches.sort((a, b) => (b._updated || 0) - (a._updated || 0));
    const v = matches[0].value;
    return v === undefined ? fallback : v;
}

async function setSetting(key, value) {
    const all = await db.getAll('app_settings');
    const matches = all.filter((r) => r.key === key);
    matches.sort((a, b) => (b._updated || 0) - (a._updated || 0));
    let rec = matches[0];
    if (rec) { rec.value = String(value); await updateRecord('app_settings', rec); }
    else await createRecord('app_settings', { key, value: String(value) });
}

async function loadSettingsIntoUI() {
    const urlInput = $('serverUrlInput');
    if (urlInput) {
        const cur = pb.getBaseUrl();
        const def = pb.getDefaultBaseUrl();
        urlInput.value = cur === def ? '' : cur;
        urlInput.placeholder = def;
    }
    // Buyer creation: only Pho (seller) can see it — buyers cannot create sub-buyers
    const buyerCard = $('buyerCard');
    const buyerListCard = $('buyerListCard');
    const isSeller = state.user && state.user.email === 'johnzyt7@gmail.com';
    if (buyerCard) {
        buyerCard.style.display = isSeller ? '' : 'none';
    }
    if (buyerListCard) {
        buyerListCard.style.display = isSeller ? '' : 'none';
        if (isSeller) renderBuyerList();
    }
}

/* ================= TABS & MODALS ================= */

/* ---- Header back-button navigation history ---- */
let navStack = [];
let currentTab = 'home';
function updateBackBtn() {
    const b = $('backBtn');
    if (b) b.style.display = (currentTab === 'home' || !navStack.length) ? 'none' : '';
}
function goBack() {
    const prev = navStack.pop();
    switchTab(prev || 'home', { noPush: true });
}
window.goBack = goBack;

function switchTab(name, opts) {
    const noPush = opts && opts.noPush;
    // v30: leaving the over-limit screen without confirming drops the pending confirm.
    if (name !== 'akan' && currentTab === 'akan') discardOverConfirm();
    if (name !== currentTab) {
        if (!noPush) {
            navStack.push(currentTab);
            if (navStack.length > 30) navStack.shift();
        }
        currentTab = name;
    }
    document.querySelectorAll('.tabpane').forEach((p) => p.classList.remove('active'));
    $('tab-' + name).classList.add('active');
    // The entry keypad is a fixed overlay — hide it whenever leaving the entry tab.
    if (name !== 'entry') hideEntryKeyboard();
    if (name === 'ledger') renderLedger();
    if (name === 'entry') renderEntry();
    if (name === 'agents') renderAgents();
    if (name === 'vouchers') renderVouchers();
    if (name === 'akan') renderOverlimit();
    if (name === 'winning') renderWinningHome();
    if (name === 'weekly') renderWeekly();
    if (name === 'daily') renderHomeDaily();
    updateBackBtn();
}
window.switchTab = switchTab;

/* ================= SIDE DRAWER (v1 style) ================= */

function toggleDrawer() {
    $('sidebar').classList.toggle('open');
    $('drawerBackdrop').classList.toggle('show');
}
function closeDrawer() {
    $('sidebar').classList.remove('open');
    $('drawerBackdrop').classList.remove('show');
}
function goDrawer(name) {
    closeDrawer();
    switchTab(name);
}
window.toggleDrawer = toggleDrawer;
window.closeDrawer = closeDrawer;
window.goDrawer = goDrawer;
window.doLogout = doLogout;

/** Keep an open modal sheet above the phone keyboard (Pho Oct 26 — with the
 * keyboard open, the board's chips + Save were hidden behind it). Uses the
 * truly visible area, so it works whether the window resizes or only pans. */
function fitOpenSheets() {
    if (!window.visualViewport) return;
    const h = Math.floor(window.visualViewport.height * 0.92);
    // v90 (Pho Dec 17 20:19 "အောက်အပြည့်ဆင်းမယ်လေ"): the ကြီးငယ်
    // fullscreen sheet must reach the bottom edge — the 92% cap left a
    // gap with the page peeking behind. Skip it, clear any stale cap.
    document.querySelectorAll('.modal.open .sheet').forEach((sh) => {
        if (sh.closest('.bs-fullscreen')) { sh.style.maxHeight = ''; return; }
        sh.style.maxHeight = h + 'px';
    });
}

function openModal(id) {
    // The formula keypads are fixed overlays (z-index 900) that would cover the
    // modal sheet — hide them whenever any modal opens (e.g. 🏆 ပေါက်သီး).
    hideEntryKeyboard();
    $(id).classList.add('open');
    fitOpenSheets();
}
function closeModal(id) {
    if (id === 'boardModal') clearScanPhoto();
    const _m = $(id); if (_m) { _m.classList.remove('open'); _m.classList.remove('bs-fullscreen'); }
    // v39: closing the agent modal WITHOUT saving cancels the picker
    // return (the × button closes via data-close, not via closeModal —
    // see bindUI — so both paths must clear the flag).
    // v43: also leave quick mode (class + flag) on any close.
    if (id === 'modal-agent') {
        state.agentModalReturnToEntry = false;
        state.agentModalQuick = false;
        if (_m) _m.classList.remove('quick');
    }
}

function openGeneric(title, html, cls) {
    // v88: cls 'bs-fullscreen' makes the generic sheet full-height
    // (ကြီးငယ် စခရင်အပြည့်); other callers keep the bottom sheet.
    const m = $('modal-generic');
    if (m) m.classList.toggle('bs-fullscreen', cls === 'bs-fullscreen');
    $('genTitle').textContent = title;
    $('genBody').innerHTML = html;
    openModal('modal-generic');
}

/* ================= LIMIT — ONE app-wide value (Pho Dec 17 19:23:
   "Limiteက Appတခုလုံးဘယ်နေရာမှာပြောင်းပြောင်းအတူတူ") =================
   Single source of truth: localStorage 'v2_app_limit', mirrored onto every
   session record on save. Every screen (ledger, ကြီးငယ်, အကျွံ) reads via
   sessionLimit(), so changing it anywhere changes it everywhere at once.
   Separate concepts NOT this Limit: per-person hot cap (blocked_limit)
   and buyer agent-count limit (agent_limit_*). */
function appLimit() {
    try {
        const v = localStorage.getItem('v2_app_limit');
        if (v !== null) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }
    } catch (e) {}
    return null; // never set yet — fall back to the session's stored value
}

function sessionLimit(s) {
    const a = appLimit();
    if (a !== null) return a;
    // v58 (Pho Dec 12): Limit 0 is valid — keep 0 per number, hedge all.
    const v = Number(s && s.limit);
    return Number.isFinite(v) && v > 0 ? v : 0;
}

function lastSessionLimit() {
    const a = appLimit();
    if (a !== null) return a;
    // v59: new session carries the most recently updated session's Limit.
    const s0 = (state.sessions || [])[0];
    const v = s0 ? Number(s0.limit) || 0 : 0;
    return v > 0 ? v : 0;
}

async function openLimitDialog() {
    const s = state.sessions.find((x) => x.id === state.activeSessionId);
    $('limitInput').value = sessionLimit(s);
    openModal('modal-limit');
}
window.openLimitDialog = openLimitDialog;

async function applyAppLimit(v) {
    // v87: ONE app-wide Limit — persist the single value and mirror it onto
    // EVERY session, so no screen/session can show a different Limit.
    v = Math.max(0, Number(v) || 0); // Limit 0 is valid (hedge all)
    try { localStorage.setItem('v2_app_limit', String(v)); } catch (e) {}
    for (const s of (state.sessions || [])) {
        if (Number(s.limit) !== v) {
            s.limit = v;
            s._updated = Date.now();
            await updateRecord('sessions', s);
        }
    }
    _limitMirrored = v;
    await loadSessions();
    // Refresh every screen that shows/uses Limit, immediately.
    renderLedger();
    if ($('overContent')) renderOverlimit();
    return v;
}

/* v98 (Pho Dec 17 23:15): Limit applies LIVE on every digit typed or
   deleted — no Enter, no Save ("Saveစရာမလိုဘူး ဂဏန်းတလုံးစီထည့်တာနဲ့
   Saveပြီးသားလို့အကုန်လိုက်ပြောင်းနေတာ"). Partial values apply as-is
   (typing 5 -> 50 -> 500 -> 5000 re-splits at each step; deleting
   5000 -> 500 applies 500); blank = 0. The single app-wide value is
   persisted to localStorage on EVERY keystroke; the per-session record
   mirror is coalesced (500ms) so typing does not spam sync queue ops. */
function limitFromRaw(raw) {
    const t = String(raw == null ? '' : raw).trim();
    if (t === '') return 0; // blank = 0, live
    const v = Number(t);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

let _limitMirrorTimer = null;
let _limitMirrored = null; // last value written onto session records
function flushLimitMirror() {
    if (_limitMirrorTimer) { clearTimeout(_limitMirrorTimer); _limitMirrorTimer = null; }
    const v = appLimit();
    if (v === null || v === _limitMirrored) return;
    _limitMirrored = v;
    for (const s of (state.sessions || [])) {
        s.limit = v;
        s._updated = Date.now();
        Promise.resolve(updateRecord('sessions', s)).catch(() => {});
    }
}

function applyAppLimitLive(raw) {
    const v = limitFromRaw(raw);
    // Persisted every keystroke — this is the app-wide source of truth.
    try { localStorage.setItem('v2_app_limit', String(v)); } catch (e) {}
    for (const s of (state.sessions || [])) s.limit = v; // in-memory mirror now
    if (_limitMirrorTimer) clearTimeout(_limitMirrorTimer);
    _limitMirrorTimer = setTimeout(flushLimitMirror, 500);
    // Refresh every screen that shows/uses Limit, immediately.
    renderLedger();
    if ($('overContent')) renderOverlimit();
    return v;
}

async function saveLimit() {
    // v98: the dialog input already applied live per keystroke; the
    // button only closes (label ပိတ်မည်). Flush the session mirror now.
    flushLimitMirror();
    const s0 = state.sessions.find((x) => x.id === state.activeSessionId);
    const v = sessionLimit(s0);
    closeModal('modal-limit');
    showToast('🚫 Limit ' + formatMoney(v) + ' သိမ်းပြီးပြီ');
    if ($('bigsmallList') && window._bsSessionId) openBigSmall(window._bsSessionId);
}

/* ================= SESSIONS ================= */

async function loadSessions() {
    const all = await db.query('sessions', 'by_tenant', state.tenantPbId);
    const local = await db.getAll('sessions');
    const map = new Map();
    for (const s of all.concat(local)) {
        if (!map.has(s.id)) map.set(s.id, s);
    }
    state.sessions = Array.from(map.values())
        .sort((a, b) => (b._updated || 0) - (a._updated || 0));
}

function sessionLabel(s) {
    return s.name || s.date || 'ပွဲ';
}

/** v85 top one row: the header session picker (in the old Offline pill's
 * place) shows the active session; tap goes to the session list.
 * Null-safe for stale HTML without the picker. */
function updateHdrSessionLabel() {
    const el = $('entrySessionLabel');
    if (!el) return;
    const s = (state.sessions || []).find((x) => x.id === state.activeSessionId);
    el.textContent = s ? sessionLabel(s) : 'ပွဲရွေးရန်';
}

async function renderSessions() {
    updateHdrSessionLabel();
    const box = $('sessionList');
    if (!state.sessions.length) {
        box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ<br>“+” နှိပ်ပြီး အသစ်ဖန်တီးပါ</div>';
        return;
    }
    const hidden = hiddenSessionIds();
    const visible = state.sessions.filter((s) => !hidden.has(s.id));
    let html = '';
    const bulkable = bulkHideableSessions(hidden);
    if (bulkable.length) html += `<button class="btn small gray" id="bulkHideBtn">အဟောင်းတွေ Hide (${bulkable.length})</button>`;
    if (hidden.size) html += `<button class="btn small gray" id="unhideAllBtn">Hide ပြန်ပြ (${hidden.size})</button>`;
    if (!visible.length) html += '<div class="empty">ပွဲတွေ Hide ထားပါတယ်</div>';
    for (const s of visible) {
        const recs = await db.query('lottery_records', 'by_session', s.id);
        const total = recs.reduce((t, r) => t + (Number(r.amount) || 0), 0);
        html += `<div class="card session-card">
            <div class="sname">${escHtml(sessionLabel(s))}</div>
            <div class="smeta">${recs.length} မှတ်တမ်း · စုစုပေါင်း ${formatMoney(total)}</div>
            <!-- v84 (Pho Dec 17 compact): no ပေါက်သီး here (drawer 🎯 tab keeps it — was 2 places), no 🔴 ပိတ်; 🔓 ဖွင့် only if already closed. ဒိုင်ပိတ် untouched. -->
            <div class="btn-grid">
                <button class="btn small" data-act="board" data-id="${s.id}">📝 ထိုးကွက်</button>
                <button class="btn small gray" data-act="ledger" data-id="${s.id}">📊 လယ်ဂျာ</button>
                <button class="btn small gray" data-act="daily" data-id="${s.id}">📑 Daily</button>
                <button class="btn small gray" data-act="vouchers" data-id="${s.id}">🧾 ဘောက်ချာများ</button>
                <button class="btn small gray" data-act="overlimit" data-id="${s.id}">🔴 အကျွံ</button>
                <button class="btn small gray" data-act="bigsmall" data-id="${s.id}">⚖️ ကြီးငယ်</button>
                <button class="btn small gray" data-act="blocked" data-id="${s.id}">🚫 ဒိုင်ပိတ်</button>
                ${s.closed ? `<button class="btn small gray" data-act="toggleclose" data-id="${s.id}">🔓 ဖွင့်</button>` : ''}
                <button class="btn small gray" data-act="hide" data-id="${s.id}">Hide</button>
            </div>
        </div>`;
    }
    box.innerHTML = html;
    const bulkBtn = $('bulkHideBtn'); if (bulkBtn) bulkBtn.addEventListener('click', bulkHideOldSessions);
    const unBtn = $('unhideAllBtn'); if (unBtn) unBtn.addEventListener('click', unhideAllSessions);
    box.querySelectorAll('button[data-act]').forEach((b) => {
        b.addEventListener('click', () => sessionAction(b.dataset.act, b.dataset.id));
    });
}

async function sessionAction(act, id) {
    if (act === 'board') openEntry(id);
    else if (act === 'ledger') { setActiveSession(id); switchTab('ledger'); }
    else if (act === 'win') openWinning(id);
    else if (act === 'daily') openDaily(id);
    else if (act === 'copy') copyTotal(id);
    else if (act === 'remain') openRemaining();
    else if (act === 'vouchers') { setActiveSession(id); switchTab('vouchers'); }
    else if (act === 'overlimit') { setActiveSession(id); switchTab('akan'); }
    else if (act === 'bigsmall') { setActiveSession(id); openBigSmall(id); }
    else if (act === 'blocked') { setActiveSession(id); openBlocked(id); }
    else if (act === 'alltotal') { setActiveSession(id); openAllTotal(id); }
    else if (act === 'toggleclose') toggleSessionClose(id);
    else if (act === 'hide') hideSession(id);
}

async function toggleSessionClose(id) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s) return;
    const newClosed = !s.closed;
    const action = newClosed ? 'ပိတ်' : 'ဖွင့်';
    if (!confirm(`ဒီပွဲကို ${action}မလား?`)) return;
    try {
        await sync.mutate('update', 'sessions', Object.assign({}, s, { closed: newClosed }));
        s.closed = newClosed;
        showToast(newClosed ? '🔴 ပိတ်ပြီးပြီ' : '🔓 ဖွင့်ပြီးပြီ');
        renderSessions();
    } catch (e) {
        showToast('❌ ' + e.message);
    }
}

function setActiveSession(id) {
    state.activeSessionId = id;
    localStorage.setItem('v2_active_session', id);
    updateHdrSessionLabel();
    // v91: voucher/ledger follow header session immediately if on screen.
    if (typeof currentTab !== 'undefined' && currentTab === 'vouchers') renderVouchers();
    if (typeof currentTab !== 'undefined' && currentTab === 'ledger') renderLedger();
}

function openSessionModal() {
    $('nsDate').value = formatDateStr(new Date()).split('.').reverse().join('-'); // yyyy-mm-dd
    openModal('modal-session');
}

async function saveSession() {
    const dv = $('nsDate').value; // yyyy-mm-dd
    const timeType = $('nsTime').value;
    if (!dv) { showToast('နေ့ ရွေးပါ'); return; }
    const [y, m, d] = dv.split('-');
    const dateStr = `${d}.${m}.${y}`;
    const dt = new Date(Number(y), Number(m) - 1, Number(d));
    const name = `${dateStr} ${MM_DAYS[dt.getDay()]} (${timeType})`;
    const s = await createRecord('sessions', {
        name, date: dateStr, timeType, is_open: true, limit: lastSessionLimit(),
    });
    closeModal('modal-session');
    setActiveSession(s.id);
    await loadSessions();
    renderSessions();
    showToast('✅ ပွဲ ဖန်တီးပြီးပြီ');
}

/** Session Hide (Pho Dec 15 12:59): card only hides — session, records,
 * winnings and Daily/Weekly history all stay (a week's records must never
 * vanish to tidy the screen). Whole-file delete removed. Hidden ids are
 * phone-local; "Hide ပြန်ပြ" restores every card. */
function hiddenSessionIds() {
    try { return new Set(JSON.parse(localStorage.getItem('v2_hidden_sessions') || '[]')); }
    catch (e) { return new Set(); }
}
function saveHiddenSessionIds(set) {
    try { localStorage.setItem('v2_hidden_sessions', JSON.stringify(Array.from(set))); } catch (e) { /* ignore */ }
}
function bulkHideableSessions(hidden) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return state.sessions.filter((s) => {
        if (s.id === state.activeSessionId || hidden.has(s.id) || !s.date) return false;
        const parts = String(s.date).split('.');
        if (parts.length !== 3) return false;
        const d = new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]));
        return !isNaN(d.getTime()) && d < today;
    });
}
function hideSession(id) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s) return;
    if (!confirm(`"${sessionLabel(s)}" Hide မှာလား?\nကဒ်ပဲ ပျောက်မယ် — စာရင်း၊ ပေါက်သီး၊ အချုပ်တွေ ကျန်မယ်။`)) return;
    const hidden = hiddenSessionIds(); hidden.add(id); saveHiddenSessionIds(hidden);
    if (state.activeSessionId === id) { state.activeSessionId = null; localStorage.removeItem('v2_active_session'); }
    renderSessions(); showToast('Hide ပြီးပြီ');
}
function bulkHideOldSessions() {
    const hidden = hiddenSessionIds();
    const targets = bulkHideableSessions(hidden);
    if (!targets.length) { showToast('Hide စရာ မရှိပါ'); return; }
    if (!confirm(`ပွဲ ${targets.length} ခု Hide မှာလား?\nကဒ်ပဲ ပျောက်မယ် — စာရင်း၊ အချုပ်တွေ ကျန်မယ်။`)) return;
    targets.forEach((s) => hidden.add(s.id)); saveHiddenSessionIds(hidden);
    renderSessions(); showToast(`${targets.length} ပွဲ Hide ပြီးပြီ`);
}
function unhideAllSessions() {
    saveHiddenSessionIds(new Set());
    renderSessions(); showToast('Hide ပြန်ပြပြီးပြီ');
}

/** v36 (Pho Dec 10 07:10 — entry Paste on the entry tab, like 3D's one
 *  board): clipboard read SHARED by the board Paste and the entry Paste.
 *  Read ONLY on tap — never on open/render (Pho Dec 9 no-auto-read rule:
 *  "တန်းထည့်တော့ ဘာဖြစ်ဖြစ် Paste မချလဲ ဝင်နေတာပဲ"). Order: (a) APK
 *  bridge DeviceBridge.getClipboardText (native ClipboardManager, no
 *  permission — the APK's WebView never grants
 *  navigator.clipboard.readText()), (b) navigator.clipboard.readText()
 *  (web), (c) the long-press hint toast. A bridge string (even "") is
 *  authoritative — an empty clipboard pastes nothing and does NOT fall
 *  through to readText; only a missing/throwing bridge falls through.
 *  Returns the text string, or null on failure (toast already shown). */
async function readClipboardOnTap() {
    let text = null;
    try {
        if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.getClipboardText === 'function') {
            try { text = window.DeviceBridge.getClipboardText(); } catch (e) { text = null; }
        }
        if (typeof text !== 'string') {
            text = await navigator.clipboard.readText();
        }
    } catch (e) {
        showToast('📋 Paste မရပါ — စာသားကို ဖိထားပြီး Paste နှိပ်ပါ');
        return null;
    }
    return text;
}

/** v36: board-line parse SHARED by the 📋 board Save and the entry Paste —
 *  one parser, never two. Strict per-line: only fully-valid lines enter;
 *  bad lines are returned for the caller to keep/show, never
 *  guess-entered. Returns {okItems, badLines}. */
function parseBoardLines(text) {
    const okItems = [];
    const badLines = [];
    for (const _g of boardLineGroups(String(text || ''))) { // v27 groups
        const line = _g.text;
        if (!boardLineOk(line)) { badLines.push(line); continue; }
        let parsed = [];
        try { parsed = parseLine(line); } catch (e) { parsed = []; }
        for (const p of parsed) okItems.push({...p, formula_text: line.trim(), _fromFormula: lineHasFormula(line)});
    }
    return { okItems, badLines };
}

/** v36: hot/blocked filter SHARED by the board Save and the entry Paste
 *  (Pho Oct 29 hot rule): session blocked numbers follow this person's
 *  hot_open — ပိတ် = fully blocked; ဖွင့် + cap = per-line cap; ဖွင့် +
 *  no cap = unlimited. Formula lines exempt; non-hot unlimited; akan
 *  persons exempt. Returns {allowed, blkMsg}. */
function filterBoardItems(okItems, agent, sessionId) {
    const blockedSet = new Set(getBlocked(sessionId));
    const hotOpen = !!(agent && agent.hot_open);
    const cap = Number(agent && agent.blocked_limit) || 0;
    const blockedHit = [];
    const overHit = [];
    const allowed = okItems.filter((it) => {
        const nn = String(it.number).padStart(2, '0');
        if (it._fromFormula) return true;
        if (agent && (agent.person_type || 'agent') === 'akan') return true;
        if (!blockedSet.has(nn)) return true;
        if (hotOpen && (cap === 0 || (Number(it.amount) || 0) <= cap)) return true;
        if (hotOpen) overHit.push(nn); else blockedHit.push(nn);
        return false;
    });
    const parts = [];
    if (blockedHit.length) parts.push([...new Set(blockedHit)].join(', ') + ' ပိတ်');
    if (overHit.length) parts.push([...new Set(overHit)].join(', ') + ' တကွက် ' + formatMoney(cap) + ' ကျော်');
    return { allowed, blkMsg: parts.length ? ' (🚫 ' + parts.join(' · ') + ')' : '' };
}

/* v25 (Pho Dec 9 12:26 — Paste + Share + Print, exactly like Agent Offline
 * v1.0.17 / Football Ledger v2.64): the board Paste button reads the
 * clipboard through the native bridge FIRST — the APK's WebView never
 * grants navigator.clipboard.readText(), so Paste always failed there (it
 * only works in Chrome/web). v36: the read moved into readClipboardOnTap()
 * (shared with the entry Paste); this button only appends to the board. */


/** Strict per-line check: parse must succeed AND every number must be 2-digit
 *  AND every parsed item must carry an amount > 0. Never guesses.
 *  v42 (Pho Dec 10 09:43 — phone check of v41: vouchers NO 3 "56", NO 4
 *  "88", NO 5 "98" all saved with amount 0, Total 0): parseLine("56")
 *  returns [{number:"56", amount:0}] and the old check never looked at
 *  the amount, so a bare number line showed ✅ and saved at 0. A line
 *  with no amount is now ❌ — it stays on the board like any bad line
 *  (3D parity) and Save skips it. No inheritance is added here (the Nov 1
 *  slip convention was never in this board's save path); no migration or
 *  auto-delete for the already-saved amount-0 records — Pho deletes those
 *  himself in the app. */
function boardLineOk(line) {
    let parsed = [];
    try { parsed = parseLine(line); } catch (e) { parsed = []; }
    return parsed.length > 0 && parsed.every((p) => /^\d{2}$/.test(String(p.number))) && parsed.every((p) => Number(p.amount) > 0);
}

/** Per-line formula check: ✅/❌ per line + per-line ကွက်/ငွေ + total (Pho Oct 26:
 * the old ✅/❌-only board could not be verified). Never guesses. */
/**
 Board clear-all (Pho Nov 4): one tap clears the whole board text + preview + stored draft, so reopening the board does NOT restore cleared text. No confirm. */


/* ================= ENTRY SCREEN (ထိုးကွက် — Agent quick-entry board, v47) ================= */
// v47 (Pho Dec 10 11:50–11:51, "ဒီအတိုင်းပဲပြန်ထားလိုက်တော့"): the entry
// screen is EXACTLY the 2D Agent Offline picture — person bar → staged
// table → fixed keyboard. NO textarea on the main screen (v46's stacked
// table + big empty textarea was "မသေမသပ်နဲ့"). Text entry lives in the
// 📋 Digital board modal (see the BOARD MODAL section below).
// v44 (Pho Dec 10 10:30–10:45 — the 3D keyboard copy was WRONG for 2D;
// "2D ကီးဘုတ်ကဒါ / အမြန်ထိုးဘုတ်", mockup approved 10:45): the keyboard
// is the 2D Agent Offline quick-entry board. The keyboard types into three
// boxes (ဂဏန်း/ဒဲ့/အပြန်); ထည့်မည် expands the number-box formula and
// stages rows into the table; Save stores the staged rows in ONE batch.
// The v35 merge stays: the picker lists everyone (bettors first, akan
// last); an akan pick saves outgoing.
let entrySaveInFlight = false;
let entryBatchSeq = 0;
// v44: the keyboard's current target — 'no' (ဂဏန်း box, default), 'amt'
// (ဒဲ့ box), or 'rev' (အပြန် box). Tapping a box focuses it (Agent
// setFocusBox pattern). v45: 'board' is GONE — the textarea was readonly
// and could never be the keyboard target (Pho Dec 10 11:12 focus bug).
// v47: the main screen has NO textarea at all; the Digital board modal's
// textarea is editable by design but is never a keyboard target.
let entryFocusTarget = 'no';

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

const ENTRY_FORMULA_INSERT = {
    'ထိပ်': 'ထိပ်', 'နောက်': 'နောက်', 'ပတ်': 'ပတ်', 'ပူး': 'ပူး',
    'ပါဝါ': 'ပါဝါ', 'နက္ခတ်': 'နက္ခတ်', 'ဘရိတ်': 'ဘရိတ်',
    'ခွေ': 'ခွေ', 'ခွေပူးပါ': 'ခွေပူးပါ', 'ခွေပူးမပါ': 'ခွေပူးမပါ', 'ညီအစ်ကို': 'ညီအစ်ကို', 'အပူး': 'အပူး',
    'စုံစုံ': 'စုံစုံ', 'မမ': 'မမ', 'စုံမ': 'စုံမ', 'မစုံ': 'မစုံ'
};

/* v44 — quick-entry boxes (2D Agent Offline pattern): the keyboard types
 *  into the FOCUSED box. The boxes are readonly (the phone keyboard
 *  never opens); tapping one focuses it (inline onclick →
 *  setEntryFocusBox). v45: the textarea was readonly too and could never
 *  be the keyboard target — tapping it changed nothing (Pho Dec 10
 *  11:12 focus bug). v47: the main screen has NO textarea; the Digital
 *  board modal's textarea is editable by design and is never a keyboard
 *  target. */
function entryBoxNo() { return $('entryBoxNo'); }
function entryBoxAmt() { return $('entryBoxAmt'); }
function entryBoxRev() { return $('entryBoxRev'); }

/** Focus one of the three quick-entry boxes (Agent setFocusBox pattern):
 *  moves the blue .active-box border; the keyboard types into the focused
 *  box. (v45: 'board' is gone — no call site passes it anymore.) */
window.setEntryFocusBox = function setEntryFocusBox(boxName) {
    entryFocusTarget = boxName;
    syncEntryBoxFocus();
};
function syncEntryBoxFocus() {
    const boxes = { no: entryBoxNo(), amt: entryBoxAmt(), rev: entryBoxRev() };
    for (const k of ['no', 'amt', 'rev']) {
        const el = boxes[k];
        if (el && el.classList) el.classList.toggle('active-box', entryFocusTarget === k);
    }
}

/** The box the numpad / ⌫ act on (ဂဏန်း by default). */
function entryFocusedBox() {
    if (entryFocusTarget === 'amt') return entryBoxAmt();
    if (entryFocusTarget === 'rev') return entryBoxRev();
    return entryBoxNo();
}

/** Clear the three quick-entry boxes and focus the ဂဏန်း box (Agent clearInputs). */
function entryClearBoxes() {
    const no = entryBoxNo(), amt = entryBoxAmt(), rev = entryBoxRev();
    if (no) no.value = '';
    if (amt) amt.value = '';
    if (rev) rev.value = '';
    setEntryFocusBox('no');
}

/** v84 one-board keyboard (Pho Dec 17): every key types INTO the one
 *  board at the cursor — formula row, digits, = . / space ↵, R, ⌫.
 *  Inserting fires the same preview + Save gate as typing/pasting. */
/* v85 amount auto-zeros (Pho Dec 17 14:57-14:58): typing an amount
 * shows two zeros at once — 5 -> 500, 10 -> 1000, 15 -> 1500,
 * 65 -> 6500 — cursor stays stuck right after the zeros, so one
 * backspace drops one zero: 6500 -> 650. While the auto zeros are
 * live, the next digit goes in BEFORE them (1|00 then 5 -> 15|00 =
 * 1500) and the cursor returns to right after the zeros.
 * Starts ONLY in a clear amount position — right after = r R @ အာ
 * or an amount formula (အပူး ပူး ပါဝါ နက္ခတ် စုံစုံ မမ စုံမ မစုံ
 * ညီအစ်ကို ခွေပူးပါ ခွေပူးမပါ) — never in a number position
 * (45 46 stays 45 46; ထိပ်/နောက်/ပတ်/ဘရိတ်/ခွေ take a digit or
 * digits first, so they never start it). Any other key, a cursor
 * move, or phone-keyboard typing ends it; the zeros already shown
 * are real text and stay. */
let boardAutoZeros = null; /* { pos, count: 2|1, digits, tentative?, zeroKeys? } */
const BOARD_AMOUNT_FORMULAS = ['ခွေပူးမပါ', 'ခွေပူးပါ', 'ညီအစ်ကို', 'နက္ခတ်', 'အပူး', 'စုံစုံ', 'စုံမ', 'မစုံ', 'ပါဝါ', 'ပူး', 'မမ'];
function boardAmountStart(before) {
    if (/[=rR@]$/.test(before) || before.endsWith('အာ')) return true;
    return BOARD_AMOUNT_FORMULAS.some(f => before.endsWith(f));
}
/* v99 (Pho Dec 17 23:25-23:29): space is ONLY a pair separator —
 * "45 56 78" stays clean, no zeros ever stick after a space.
 * Amount is written with / or = : "45/5" -> "45/500",
 * "45 /5" -> "45 /500", "45 =5" -> "45 =500" (= already covered
 * by boardAmountStart). Slash amount starts only when the line
 * carries no amount yet and the token before / is a pair / pair
 * list / formula — so a completed bet's next entry after /
 * (55-2000/76@5000) never gets zeros on its pair. */
function boardSlashAmountStart(before) {
    /* v100: tolerate "/ " (slash then space) and Myanmar digits in the
     * pair token; judge only the CURRENT entry segment (after the last
     * /), so 55-2000/76/5 gets zeros on its amount while the pair 76
     * after a completed bet never does. */
    const m = before.match(/\/\s*$/);
    if (!m) return false;
    const line = before.slice(before.lastIndexOf('\n') + 1, before.length - m[0].length).trimEnd();
    if (!line) return false;
    const seg = line.split('/').pop().trim();
    /* pair list typed with = separators (56=67=78/5): slash amount */
    const segNorm = seg.replace(/[၀-၉]/g, d => '၀၁၂၃၄၅၆၇၈၉'.indexOf(d));
    if (/^\d{2}([=.\- ]\d{2})*$/.test(segNorm)) return true;
    if (!seg || /[=@]/.test(seg) || /(^|[^0-9])r[0-9]/.test(seg)) return false;
    if (/\d\s*-\s*\d{3,}/.test(seg)) return false; /* seg already a completed bet */
    const tok = seg.split(/\s+/).pop()
        .replace(/[၀-၉]/g, d => '၀၁၂၃၄၅၆၇၈၉'.indexOf(d));
    if (/^\d{2}([.\-]\d{2})*$/.test(tok)) return true;
    if (/^(\d{2}){2,}$/.test(tok)) return true;
    if (BOARD_AMOUNT_FORMULAS.some(f => tok.endsWith(f))) return true;
    return /\d(ထိပ်|နောက်|ပတ်|ဘရိတ်|ခွေ)$/.test(tok);
}
/* v100 amend (Pho Dec 17 23:45-23:46): pairs are also typed with =
 * separators — "56=67=78=79" — while numbers are still being entered,
 * so zeros started after = or / are TENTATIVE. If the token is a
 * 2-digit pair and the next key is a separator (= / . space -), the
 * zeros drop and the pair stays clean. Typing the amount in full
 * (78 then 0,0 or the 00 key) confirms the zeros instead: 7800.
 * Enter/Save keep the zeros (45=5 stays 45=500). */
function boardAutoTentativeStart(before) {
    return /=$/.test(before) || boardSlashAmountStart(before);
}
function boardAutoLive(ta) {
    if (!boardAutoZeros) return false;
    const st = ta.selectionStart, en = ta.selectionEnd;
    const zeros = '0'.repeat(boardAutoZeros.count);
    if (st !== boardAutoZeros.pos || en !== st ||
        ta.value.slice(st - boardAutoZeros.count, st) !== zeros) {
        boardAutoZeros = null;
        return false;
    }
    return true;
}
function insertBoardText(t) {
    const ta = $('boardTextarea');
    if (!ta) return;
    const st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const en = ta.selectionEnd == null ? st : ta.selectionEnd;
    const isDigitKey = /^[0-9]$/.test(t) || t === '00';
    if (st === en && boardAutoLive(ta) && boardAutoZeros.tentative &&
        boardAutoZeros.digits === 2 && /^[=\/. -]$/.test(t)) {
        /* separator after a tentative pair: zeros drop, pair stays */
        const at = st - boardAutoZeros.count;
        ta.value = ta.value.slice(0, at) + t + ta.value.slice(st);
        boardAutoZeros = null;
        try { ta.focus({ preventScroll: true }); } catch (e) { try { ta.focus(); } catch (_) {} }
        try { ta.selectionStart = ta.selectionEnd = at + t.length; } catch (e) {}
        updateBoardPreview();
        syncEntrySaveGate();
        return;
    }
    if (st === en && boardAutoLive(ta) && boardAutoZeros.tentative &&
        boardAutoZeros.digits >= 2 && boardAutoZeros.count === 2 &&
        (t === '0' || t === '00') && (boardAutoZeros.zeroKeys || 0) < 2) {
        /* amount typed in full (78 then 0,0 / 00 key): zeros confirm,
         * text already reads 7800 — do not add more zeros */
        boardAutoZeros.zeroKeys = Math.min(2, (boardAutoZeros.zeroKeys || 0) + t.length);
        if (boardAutoZeros.zeroKeys >= 2) boardAutoZeros.tentative = false;
        try { ta.focus({ preventScroll: true }); } catch (e) { try { ta.focus(); } catch (_) {} }
        try { ta.selectionStart = ta.selectionEnd = boardAutoZeros.pos; } catch (e) {}
        updateBoardPreview();
        syncEntrySaveGate();
        return;
    }
    if (isDigitKey && st === en && boardAutoLive(ta)) {
        /* digit goes before the auto zeros; cursor back after them */
        const at = st - boardAutoZeros.count;
        ta.value = ta.value.slice(0, at) + t + ta.value.slice(at);
        boardAutoZeros.pos = st + t.length;
        boardAutoZeros.digits = (boardAutoZeros.digits || 1) + t.length;
        boardAutoZeros.zeroKeys = 0;
        try { ta.focus({ preventScroll: true }); } catch (e) { try { ta.focus(); } catch (_) {} }
        try { ta.selectionStart = ta.selectionEnd = boardAutoZeros.pos; } catch (e) {}
        updateBoardPreview();
        syncEntrySaveGate();
        return;
    }
    boardAutoZeros = null;
    const after = ta.value.slice(en);
    const before = ta.value.slice(0, st);
    const startZeros = /^[1-9]$/.test(t) && st === en &&
        (after === '' || /^[\s]/.test(after)) &&
        (boardAmountStart(before) || boardSlashAmountStart(before));
    const ins = startZeros ? t + '00' : t;
    ta.value = ta.value.slice(0, st) + ins + ta.value.slice(en);
    try { ta.focus({ preventScroll: true }); } catch (e) { try { ta.focus(); } catch (_) {} }
    try { ta.selectionStart = ta.selectionEnd = st + ins.length; } catch (e) {}
    if (startZeros) boardAutoZeros = { pos: st + ins.length, count: 2, digits: 1,
        tentative: boardAutoTentativeStart(before), zeroKeys: 0 };
    updateBoardPreview();
    syncEntrySaveGate();
}
window.entryBoardKey = function entryBoardKey(t) { insertBoardText(t); };
window.entryBoardBackspace = function entryBoardBackspace() {
    const ta = $('boardTextarea');
    if (!ta) return;
    const st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const en = ta.selectionEnd == null ? st : ta.selectionEnd;
    if (st === en && st === 0) return;
    const from = st === en ? st - 1 : st;
    /* backspace with auto zeros live drops ONE zero (6500 -> 650);
     * dropping the last one ends the auto state. */
    const wasAuto = st === en && boardAutoLive(ta);
    ta.value = ta.value.slice(0, from) + ta.value.slice(en);
    try { ta.focus({ preventScroll: true }); } catch (e) { try { ta.focus(); } catch (_) {} }
    try { ta.selectionStart = ta.selectionEnd = from; } catch (e) {}
    if (wasAuto) {
        boardAutoZeros.count -= 1;
        boardAutoZeros.pos = from;
        boardAutoZeros.zeroKeys = Math.max(0, (boardAutoZeros.zeroKeys || 0) - 1);
        if (boardAutoZeros.count <= 0) boardAutoZeros = null;
    } else boardAutoZeros = null;
    updateBoardPreview();
    syncEntrySaveGate();
};
/* v100 (Pho Dec 17 23:42 "ဖုန်ကီးဘုတ်နဲ့လဲမရဘူး"): phone-keyboard
 * typing gets the same auto-zeros as the in-app keyboard. Only a
 * SINGLE typed character (inputType insertText, one digit) can start
 * or continue it — Paste/Scan/programmatic sets never fire this path
 * (paste reports insertFromPaste; Scan sets .value directly), so a
 * pasted slip is never rewritten. Next typed digit goes before the
 * zeros, phone backspace drops one zero, anything else ends it. */
function boardPhoneInput(e) {
    const ta = $('boardTextarea');
    if (!ta || (e && e.isComposing)) { updateBoardPreview(); syncEntrySaveGate(); return; }
    const type = e && e.inputType;
    const data = e && e.data;
    const st = ta.selectionStart, en = ta.selectionEnd;
    if (type === 'insertText' && typeof data === 'string' && data.length === 1 &&
        /^[=\/. -]$/.test(data) && st != null && st === en && boardAutoZeros &&
        boardAutoZeros.tentative && boardAutoZeros.digits === 2 &&
        st - 1 === boardAutoZeros.pos &&
        ta.value.slice(boardAutoZeros.pos - boardAutoZeros.count, boardAutoZeros.pos) ===
            '0'.repeat(boardAutoZeros.count)) {
        /* phone separator after a tentative pair: zeros drop */
        const at = boardAutoZeros.pos - boardAutoZeros.count;
        ta.value = ta.value.slice(0, at) + data + ta.value.slice(st);
        boardAutoZeros = null;
        try { ta.selectionStart = ta.selectionEnd = at + 1; } catch (_) {}
    } else if (type === 'insertText' && typeof data === 'string' && data.length === 1 &&
        /^[0-9၀-၉]$/.test(data) && st != null && st === en && st >= 1 &&
        ta.value[st - 1] === data) {
        const before = ta.value.slice(0, st - 1);
        const after = ta.value.slice(st);
        if (boardAutoZeros && boardAutoZeros.tentative &&
            boardAutoZeros.digits >= 2 && boardAutoZeros.count === 2 &&
            /^[0၀]$/.test(data) && (boardAutoZeros.zeroKeys || 0) < 2 &&
            st - 1 === boardAutoZeros.pos &&
            ta.value.slice(boardAutoZeros.pos - boardAutoZeros.count, boardAutoZeros.pos) ===
                '0'.repeat(boardAutoZeros.count)) {
            /* amount typed in full on phone keyboard: zero confirms */
            ta.value = ta.value.slice(0, st - 1) + ta.value.slice(st);
            boardAutoZeros.zeroKeys = (boardAutoZeros.zeroKeys || 0) + 1;
            if (boardAutoZeros.zeroKeys >= 2) boardAutoZeros.tentative = false;
            try { ta.selectionStart = ta.selectionEnd = boardAutoZeros.pos; } catch (_) {}
        } else if (boardAutoZeros && st - 1 === boardAutoZeros.pos &&
            ta.value.slice(boardAutoZeros.pos - boardAutoZeros.count, boardAutoZeros.pos) ===
                '0'.repeat(boardAutoZeros.count)) {
            /* digit landed after the zeros: move it before them */
            const at = boardAutoZeros.pos - boardAutoZeros.count;
            ta.value = ta.value.slice(0, at) + data +
                ta.value.slice(at, st - 1) + ta.value.slice(st);
            boardAutoZeros.pos += 1;
            boardAutoZeros.digits = (boardAutoZeros.digits || 1) + 1;
            boardAutoZeros.zeroKeys = 0;
            try { ta.selectionStart = ta.selectionEnd = boardAutoZeros.pos; } catch (_) {}
        } else if (/^[1-9၁-၉]$/.test(data) && (after === '' || /^\s/.test(after)) &&
            (boardAmountStart(before) || boardSlashAmountStart(before))) {
            ta.value = ta.value.slice(0, st) + '00' + after;
            boardAutoZeros = { pos: st + 2, count: 2, digits: 1,
                tentative: boardAutoTentativeStart(before), zeroKeys: 0 };
            try { ta.selectionStart = ta.selectionEnd = boardAutoZeros.pos; } catch (_) {}
        } else boardAutoZeros = null;
    } else if (type === 'deleteContentBackward' && boardAutoZeros &&
        st != null && st === en && st === boardAutoZeros.pos - 1 &&
        ta.value.slice(st - (boardAutoZeros.count - 1), st) ===
            '0'.repeat(boardAutoZeros.count - 1)) {
        boardAutoZeros.count -= 1;
        boardAutoZeros.pos = st;
        boardAutoZeros.zeroKeys = Math.max(0, (boardAutoZeros.zeroKeys || 0) - 1);
        if (boardAutoZeros.count <= 0) boardAutoZeros = null;
    } else boardAutoZeros = null;
    updateBoardPreview();
    syncEntrySaveGate();
}
window.entryApplyFormula = function entryApplyFormula(fName) {
    insertBoardText(ENTRY_FORMULA_INSERT[fName] || fName);
};
/* Stale-HTML aliases: old cached index may still call these names. */
window.entryAppendNum = function entryAppendNum(val) { insertBoardText(val); };
window.entryBackspace = function entryBackspace() { window.entryBoardBackspace(); };
window.entryToggleR = function entryToggleR() { insertBoardText('r'); };

/** The Save gate (v46, kept in v47): the top Save is DISABLED whenever the
 *  staged table is empty and ENABLED once a row is staged. Called from
 *  renderEntryStagedTable (every render path) and directly where the table
 *  is not re-rendered. */
function syncEntrySaveGate() {
    const topBtn = $('entrySaveTopBtn');
    if (!topBtn) return;
    const ta = $('boardTextarea');
    const hasText = !!(ta && ta.value.trim());
    topBtn.disabled = !(hasText || (state.entryStaged || []).length);
}

/** Render the staged (pending) table — one row per staged item (Agent
 *  table shape, no formula grouping: a formula expands to its
 *  numbers, one row each). Akan rows show ⬆️ + orange name. The × on a
 *  row deletes ONLY that row (delegated in bindUI via data-sidx). */
function renderEntryStagedTable() {
    const body = $('entryStagedBody');
    const staged = state.entryStaged || [];
    const wrap = $('entryStagedWrap');
    if (wrap) wrap.style.display = staged.length ? '' : 'none';
    if (!body) { syncEntrySaveGate(); return; }
    if (!staged.length) {
        body.innerHTML = '<tr><td colspan="4" class="empty-cell">စာရင်း မရှိသေးပါ။</td></tr>';
    } else {
        body.innerHTML = staged.map((e, i) => {
            const akan = (e.record_type || 'pos') === 'akan';
            return '<tr>' +
                '<td' + (akan ? ' class="akan-name"' : '') + '>' + (akan ? '⬆️ ' : '') + escHtml(e.person_name || '') + '</td>' +
                '<td class="cell-no">' + escHtml(e.number) + '</td>' +
                '<td class="cell-amt">' + formatMoney(e.amount) + '</td>' +
                '<td class="cell-del"><button class="rec-del" data-sidx="' + i + '" title="ဖျက်မည်">×</button></td>' +
                '</tr>';
        }).join('');
    }
    syncEntrySaveGate();
}

/** Delete ONE staged row by index (no confirm) and re-render the table
 *  + Save enablement. Out-of-range index → no-op. */
function deleteEntryStagedRow(i) {
    const staged = state.entryStaged || [];
    if (i < 0 || i >= staged.length) return;
    staged.splice(i, 1);
    renderEntryStagedTable();
    syncEntrySaveGate();
}
window.deleteEntryStagedRow = deleteEntryStagedRow; // harness + console

/** ထည့်မည် — expand the number-box formula and stage rows into the
 *  pending table (Agent submitEntry, same shape). Nothing is saved yet;
 *  Save stores the staged rows in ONE batch.
 *  Amount-0 rule (v42) applies here too: no amount → toast, nothing staged. */
window.submitEntryStage = async function submitEntryStage() {
    const selId = $('entryPlayerSelect') ? $('entryPlayerSelect').value : null;
    const selAgent = selId ? (state.agents || []).find((a) => a.id === selId) : null;
    if (!selAgent) { showToast('❌ အမည် ရွေးပါ — အရင် လူ ရွေးပါ'); return; }
    if (!state.activeSessionId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    // Lock-check failure here only stages rows — the save gate enforces
    // the lock fail-closed, so proceed on error (Agent pattern).
    let lk = { locked: false };
    try { lk = await isSessionLocked(state.activeSessionId); } catch (e) { /* save gate enforces */ }
    if (lk.locked) { showToast('🔒 ' + lk.reason + ' — တင် မရပါ'); return; }
    const noText = entryBoxNo() ? (entryBoxNo().value || '').trim() : '';
    const amtText = entryBoxAmt() ? (entryBoxAmt().value || '').trim().replace(/[^\d]/g, '') : '';
    const revText = entryBoxRev() ? (entryBoxRev().value || '').trim() : '';
    if (!noText) { showToast('❌ ဂဏန်း (သို့) ဖော်မြူလာ ထည့်ပါ'); setEntryFocusBox('no'); return; }
    const mainAmt = parseInt(amtText, 10) || 0;
    if (mainAmt <= 0) { showToast('❌ ပမာဏ ထည့်ပါ'); setEntryFocusBox('amt'); return; }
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
    // Pho Oct 29 hot rule (same filter as the board Save): session blocked
    // numbers follow this person's hot_open; formula lines exempt.
    const isFormulaLine = lineHasFormula(line);
    const { allowed, blkMsg } = filterBoardItems(
        validItems.map((it) => ({ ...it, _fromFormula: isFormulaLine, formula_text: line })),
        selAgent, state.activeSessionId);
    if (!allowed.length) { entryClearBoxes(); showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ' + blkMsg); return; }
    // Hedge direction follows the picked person (v35 merge): an အကန်
    // person stages OUTGOING rows (record_type 'akan').
    const rType = isAkanPerson(selAgent) ? 'akan' : 'pos';
    const staged = state.entryStaged || (state.entryStaged = []);
    for (const it of allowed) {
        staged.push({
            person_id: selAgent.id, person_name: selAgent.name || '',
            number: String(it.number).padStart(2, '0'), amount: Number(it.amount) || 0,
            formula_text: line, fromFormula: isFormulaLine,
            record_type: rType, session: state.activeSessionId,
        });
    }
    entryClearBoxes();
    renderEntryStagedTable();
    syncEntrySaveGate();
    const skipped = invalidLines.length + (items.length - validItems.length) + (validItems.length - allowed.length);
    showToast('✅ ထည့်ပြီးပြီ' + (rType === 'akan' ? ' (⬆️ အထွက်)' : '') +
        (skipped ? ' (⚠️ ' + skipped + ' လိုင်း ကျန်)' : '') + blkMsg);
};

/** v84: ⌨ toggles the app keyboard under the one board. While it is
 *  open the board gets inputmode="none" so the Android keyboard never
 *  covers it (cursor still moves by tap); closing it restores normal
 *  editing/paste with the phone keyboard. No auto-focus either way —
 *  the phone keyboard appears only when Pho taps the board himself. */
function hideEntryKeyboard() {
    const kp = $('entryKeypad');
    if (kp) kp.hidden = true;
    const btn = $('entryKbToggle');
    if (btn) btn.classList.remove('active');
    const tab = $('tab-entry');
    if (tab) { tab.style.paddingBottom = ''; tab.classList.remove('kb-open'); }
    const ta = $('boardTextarea');
    if (ta) ta.removeAttribute('inputmode');
}
window.toggleEntryKeyboard = function toggleEntryKeyboard() {
    const kp = $('entryKeypad');
    if (!kp) return;
    if (!kp.hidden) { hideEntryKeyboard(); return; }
    kp.hidden = false;
    const btn = $('entryKbToggle');
    if (btn) btn.classList.add('active');
    const tab = $('tab-entry');
    if (tab) {
        tab.classList.add('kb-open'); // v85: board/preview shrink, entered lines stay visible
        tab.style.paddingBottom = ((kp.offsetHeight || 0) + 8) + 'px';
    }
    const ta = $('boardTextarea');
    if (ta) {
        ta.setAttribute('inputmode', 'none');
        if (document.activeElement === ta) ta.blur();
    }
    // v85 (Pho: "အပေါ်ကထိုးထားတာသေချာမမြင်ရလို့"): pull the person bar +
    // board top up under the sticky header so what he entered is in view
    // above the keyboard, never hidden behind it.
    try {
        const bar = $('entryPlayerbar');
        if (bar && bar.getBoundingClientRect && window.scrollTo) {
            const y = bar.getBoundingClientRect().top + (window.scrollY || 0) - 64;
            if (y > 0) window.scrollTo(0, y);
        }
    } catch (e) { /* scroll is cosmetic — never block the keyboard */ }
};

/* ---------- custom person picker (2D Agent Offline pattern, v37) ----------
 *  Pho Dec 10 07:54: the native <select> popup on his phone renders as a
 *  WHITE sheet with radio circles and IGNORES per-option colors — "ASai
 *  (အကန်)" showed orange in Agent Offline but "ချက်စု (အကန်)" showed BLACK
 *  in v36 Master. Agent Offline hides the native select and shows a BUTTON
 *  + custom panel (real HTML rows), so the akan orange renders in the OPEN
 *  list. The hidden select still owns the state; the panel mirrors it.
 *  v39 (Pho Dec 10 08:36 — "လူသစ် စာရင်းဖွင့်ဖိူ့မပါ"): the panel ends
 *  with a GOLD "+ လူသစ်…" row (LAST, like 3D v2.26) that opens the
 *  EXISTING agent modal — it is a panel-only row (data-new="1", never a
 *  select option) and can never be picked as a person.
 *  v43 (Pho Dec 10 10:21 — "လူသစ်ကအမြန်စာရင်းသွင်းမှာမို့
 *  အပေါ်ဆုံးမှာထားမယ်", new people are entered in a hurry so it goes
 *  at the very top): the gold "+ လူသစ်…" row is FIRST now, before the
 *  person options. It opens the QUICK form (Name / payout / commission
 *  only — see openAgentModal quick mode), not the full modal. */
/** Pho Dec 15: upper (entry) and lower (Digital Board) person are ONE
 *  pick — SS above means SS on the board and the other way round. */
/** Pho Dec 15 12:40: staged rows were entered under TL, he changes the
 *  pick to SS — ALL staged rows follow the new pick (name/id/direction),
 *  so Save files them under SS, not TL. Explicit picks only; refresh /
 *  board-open sync never retargets. */
function retargetStagedPerson(id) {
    const person = (state.agents || []).find((a) => a.id === id);
    const staged = state.entryStaged || [];
    if (!person || !staged.length) return;
    const rType = isAkanPerson(person) ? 'akan' : 'pos';
    staged.forEach((e) => { e.person_id = person.id; e.person_name = person.name || ''; e.record_type = rType; });
    renderEntryStagedTable();
    syncEntrySaveGate();
}

function syncEntryBoardPerson(source) {
    const entry = $('entryPlayerSelect');
    const board = $('boardPlayerSelect');
    if (!entry || !board) return;
    const src = source === 'board' ? board : entry;
    const dst = source === 'board' ? entry : board;
    const val = src.value || '';
    if (val && dst.querySelector && dst.querySelector(`option[value="${CSS.escape(val)}"]`)) dst.value = val;
    renderEntryPlayerPanel();
    renderBoardPlayerPanel();
    syncAkanSelectPicked();
    if (source === 'board') { syncEntryOutBadge(); syncEntrySaveGate(); updateEntryLast(); }
    else updateBoardPreview();
}

function renderEntryPlayerPanel() {
    const sel = $('entryPlayerSelect');
    const field = $('entryPlayerField');
    const panel = $('entryPlayerPanel');
    if (!sel || !field || !panel) return;
    const cur = sel.value || '';
    const curOpt = Array.from(sel.options || []).find((o) => o.value === cur);
    field.textContent = ((curOpt && curOpt.value ? curOpt.textContent : '') || '-- ထိုးသား ရွေးပါ --') + ' ▾';
    field.style.color = (curOpt && curOpt.dataset && curOpt.dataset.akan === '1') ? '#fb923c' : '';
    // v43: "+ လူသစ်…" FIRST (Pho: new people are entered in a hurry).
    let html = '<div class="panel-row new" data-new="1">+ လူသစ်…</div>';
    Array.from(sel.options || []).forEach((o, idx) => {
        if (!o.value) return; // skip the placeholder option
        const hl = o.value === cur ? ' cur' : '';
        const akan = (o.dataset && o.dataset.akan === '1') ? ' akan' : '';
        html += '<div class="panel-row' + hl + akan + '" data-pidx="' + idx + '">' + escHtml(o.textContent) + '</div>';
    });
    panel.innerHTML = html;
}

/** "+ လူသစ်…" row in the entry picker panel (v39, Pho Dec 10 08:36):
 *  closes the panel and opens the agent modal in QUICK mode (v43, Pho
 *  Dec 10 10:21 — new people are entered in a hurry: Name / payout /
 *  commission only). After saveAgent() creates the person, the flag
 *  makes the new person the SELECTED entry person; closing the modal
 *  without saving clears the flag (closeModal / the × button), so the
 *  previous person stays. */
function openEntryNewPerson() {
    const panel = $('entryPlayerPanel');
    if (panel) panel.style.display = 'none';
    state.agentModalReturnToEntry = true;
    openAgentModal(null, true);
}
window.openEntryNewPerson = openEntryNewPerson;

/** After creating a person from the entry picker (v39): re-render the
 *  entry picker options and select the new person, with the normal
 *  pick refresh (badge, tints, line check, Last). */
async function selectNewEntryPerson(id) {
    await renderEntryPersonOptions();
    const sel = $('entryPlayerSelect');
    if (!sel) return;
    sel.value = id;
    onEntryPersonPicked();
    renderEntryPlayerPanel();
    syncEntryBoardPerson('entry');
    retargetStagedPerson(id);
}

window.toggleEntryPlayerPanel = function toggleEntryPlayerPanel() {
    const panel = $('entryPlayerPanel');
    if (!panel) return;
    if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
    renderEntryPlayerPanel();
    panel.style.display = 'block';
};

window.pickEntryPanelPlayer = function pickEntryPanelPlayer(idx) {
    const sel = $('entryPlayerSelect');
    if (!sel || !sel.options[idx]) return;
    sel.value = sel.options[idx].value;
    const panel = $('entryPlayerPanel');
    if (panel) panel.style.display = 'none';
    onEntryPersonPicked();
    renderEntryPlayerPanel();
    syncEntryBoardPerson('entry');
    retargetStagedPerson(sel.value);
};

/** One place for everything a person pick must refresh: the ⬆️ badge +
 *  orange tints, the live line check (Save enablement depends on the
 *  person), and the Last amount for the newly picked person. */
function onEntryPersonPicked() {
    syncEntryOutBadge();
    syncAkanSelectPicked();
    syncEntrySaveGate();
    updateEntryLast();
}

/** Last = the picked person's most recent batch total in the active
 *  session (3D's lastTotal, same meaning). 0 when they have no batch. */
async function updateEntryLast() {
    const el = $('entryLast');
    if (!el) return;
    const selId = $('entryPlayerSelect') ? $('entryPlayerSelect').value : null;
    const selAgent = selId ? (state.agents || []).find((a) => a.id === selId) : null;
    if (!selAgent || !state.activeSessionId) { el.textContent = '0'; return; }
    let recs = [];
    try { recs = await db.query('lottery_records', 'by_session', state.activeSessionId); } catch (e) { recs = []; }
    const key = voucherPersonKey({ person_id: selAgent.id, agent_name: selAgent.name, player_name: selAgent.name });
    const mine = recs.filter((r) => voucherPersonKey(r) === key);
    if (!mine.length) { el.textContent = '0'; return; }
    const order = [];
    const byBatch = {};
    mine.forEach((r) => {
        const b = String(r.batch_no);
        if (!byBatch[b]) { byBatch[b] = []; order.push(b); }
        byBatch[b].push(r);
    });
    const lastBatch = byBatch[order[order.length - 1]];
    const total = lastBatch.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    el.textContent = formatMoney(total);
}

/** Open the entry board for a session. The textarea keeps its text across
 *  tab switches (it is the staging surface now, like 3D's board). */
async function openEntry(sessionId) {
    setActiveSession(sessionId);
    await renderEntry();
    switchTab('entry');
}

/** Refresh entry screen: session label, person picker + panel, line check, Last. */
async function renderEntry() {
    updateHdrSessionLabel();

    await renderEntryPersonOptions();
    renderEntryPlayerPanel();
    updateBoardPreview();
    syncEntrySaveGate();
    renderEntryStagedTable();
    await updateEntryLast();
}

/** Name picker: EVERYONE in one place (v35, Pho Dec 10: no separate
 *  akandain board — "ထိုးကွက်မှာပဲ အထိုးရော အကန်ရော ထည့်မယ်").
 *  Agent Offline model (Pho's Dec 10 06:45 screenshot): bettors A-B-C
 *  first, then akan A-B-C last, orange, with ' (အကန်)' suffix; the
 *  placeholder stays '-- ထိုးသား ရွေးပါ --'. The picked person's role
 *  decides the row direction (akan → record_type 'akan', outgoing). */
async function renderEntryPersonOptions() {
    const pSel = $('entryPlayerSelect');
    const prev = pSel.value;
    // Pho Oct 18: options keyed by agent ID (not name) so same-name persons stay separate.
    // If duplicate names exist, show phone to distinguish.
    const people = sortPeopleForList((state.agents || []).filter((a) => (a.name || '').trim()));
    const nameCount = {};
    people.forEach((a) => {
        const n = (a.name || '').trim();
        if (n) nameCount[n] = (nameCount[n] || 0) + 1;
    });
    let opts = '';
    people.forEach((a) => {
        const n = (a.name || '').trim();
        if (!n) return;
        const akan = isAkanPerson(a);
        const label = (nameCount[n] > 1 && a.phone) ? `${n} (${a.phone})` : n;
        opts += `<option value="${escHtml(a.id)}"${akan ? ' data-akan="1" style="color:' + AKAN_ORANGE + '" ' : ''}>${escHtml(label)}${akan ? ' (အကန်)' : ''}</option>`;
    });
    const ph = '-- ထိုးသား ရွေးပါ --';
    pSel.innerHTML = '<option value="">' + escHtml(ph) + '</option>' + opts;
    if (prev && pSel.querySelector(`option[value="${CSS.escape(prev)}"]`)) pSel.value = prev;
    else {
        const bv = ($('boardPlayerSelect') || {}).value || '';
        if (bv && pSel.querySelector(`option[value="${CSS.escape(bv)}"]`)) pSel.value = bv;
    }
    // v36: the picker refreshes the outgoing badge after (re)building.
    syncEntryOutBadge();
    if (pSel.value) syncEntryBoardPerson('entry');
}

/** Rows already staged keep their OWN (person, record_type) — switching
 *  the picker never re-types or drops them. */
function syncEntryOutBadge() {
    const pSel = $('entryPlayerSelect');
    const agent = (pSel && pSel.value) ? (state.agents || []).find((a) => a.id === pSel.value) : null;
    const isAkan = isAkanPerson(agent);
    const badge = $('entryOutBadge');
    if (badge) badge.style.display = isAkan ? '' : 'none';
    const bar = $('entryPlayerbar');
    if (bar && bar.classList) bar.classList.toggle('outgoing', isAkan);
}

/** Session lock (Offline v22, Pho Nov 23): NO time cutoff — the 11:55 /
    15:55 auto-close is REMOVED (single user, Pho's own phone). A session
    locks only when the bookie closes it manually, or once winning
    numbers are entered. */
async function isSessionLocked(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    if (!s) return { locked: false };
    // manually closed by bookie → locked
    if (s.closed) return { locked: true, reason: 'ဒိုင်က ပိတ်လိုက်ပြီ' };
    // winning numbers entered → locked
    const wins = await _getWins(sessionId);
    if (wins && wins.length) return { locked: true, reason: 'ပေါက်ဂဏန်း ထည့်ပြီးပြီ' };
    return { locked: false };
}

/** v47 (Pho Dec 10 11:50-11:51 - entry like the Agent picture): Main
 *  Save stores STAGED ROWS ONLY in one batch (one NO). The textarea-lines
 *  merge is GONE - text entry lives in the Digital board modal and its
 *  Save already stages everything into the table (bad lines stay in the
 *  modal). Staged rows carry their own person (stamped at stage time), so
 *  Save works even when the picker is now empty. record_type follows the
 *  staged row (bettor -> 'pos', akan -> 'akan'). The toast shows the voucher
 *  number ("NO n သိမ်းပြီး"). */
/* v85: the batches the last entry Save just wrote — showSavedVoucher()
   renders exactly those as the check-before-close voucher overlay. */
let lastSavedVoucher = null;
let savedVoucherTexts = [];
let savedVoucherKbWasOpen = false;
window.saveEntryBatch = async function saveEntryBatch() {
    if (entrySaveInFlight) return;
    lastSavedVoucher = null;
    // v44: staged rows carry their person (stamped at stage time, and
    // retargeted when Pho changes the pick — Dec 15), so a Save with
    // staged rows works even when the picker is now empty.
    const staged = state.entryStaged || [];
    if (!staged.length) { showToast('ထည့်တာ မမှန်ပါ — စစ်ပါ'); return; }
    if (!state.activeSessionId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    const lk = await isSessionLocked(state.activeSessionId);
    if (lk.locked) { showToast('🔒 ' + lk.reason + ' — သိမ်း မရပါ'); return; }

    entrySaveInFlight = true;
    try {
        // v44: one batch per (session, person) - staged rows keep their
        // session (Agent savePendingBatch grouping); person follows the
        // current pick after a Dec 15 retarget.
        const groups = new Map();
        const sessOf = (sessId) => state.sessions.find((x) => x.id === sessId);
        for (const e of staged) {
            const sessId = e.session || state.activeSessionId;
            const k = sessId + '|' + e.person_id;
            if (!groups.has(k)) groups.set(k, { session: sessId, personId: e.person_id, personName: e.person_name, items: [] });
            groups.get(k).items.push({ number: e.number, amount: e.amount, formula_text: e.formula_text || '', record_type: e.record_type || 'pos' });
        }
        const createdIds = [];
        const savedGroups = [];
        try {
        for (const g of groups.values()) {
            const batchNo = 'B' + Date.now().toString(36) + (entryBatchSeq++).toString(36);
            savedGroups.push({ session: g.session, personId: g.personId, personName: g.personName, batchNo });
            const sess = sessOf(g.session);
            for (const it of g.items) {
                const _recId = uid(); createdIds.push(_recId);
                await createRecord('lottery_records', {
                    id: _recId,
                    session: g.session,
                    session_date: sess ? sess.date : null,
                    session_timeType: sess ? sess.timeType : null,
                    number: String(it.number).padStart(2, '0'),
                    amount: Number(it.amount) || 0,
                    formula_text: it.formula_text || '',
                    agent_name: g.personName || '',
                    player_name: g.personName || '',
                    person_id: g.personId || '',
                    record_type: it.record_type,
                    batch_no: batchNo,
                });
            }
        }
        } catch (e) {
            for (const _id of createdIds) { try { await deleteRecord('lottery_records', { id: _id }); } catch (_) {} }
            throw e;
        }
        // NO number for the toast = the primary person's batch count in
        // the active session now (the first staged person - the voucher
        // numbers batches per person in first-appearance order, so the
        // batch just saved is the last).
        const primaryId = staged[0] ? staged[0].person_id : null;
        const primaryName = staged[0] ? staged[0].person_name : '';
        const primaryAkan = staged.length > 0 && (staged[0].record_type || 'pos') === 'akan';
        let noNum = 1;
        try {
            const recs = await db.query('lottery_records', 'by_session', state.activeSessionId);
            const key = voucherPersonKey({ person_id: primaryId, agent_name: primaryName, player_name: primaryName });
            const batches = new Set();
            recs.forEach((r) => { if (voucherPersonKey(r) === key) batches.add(String(r.batch_no)); });
            noNum = batches.size || 1;
        } catch (e) { noNum = 1; }
        // v47: the staged table clears (the gate disables Save again via
        // renderEntryStagedTable); there is no textarea to keep bad lines in.
        state.entryStaged = [];
        renderEntryStagedTable();
        syncEntrySaveGate();
        await updateEntryLast();
        const panel = $('entryPlayerPanel');
        if (panel) panel.style.display = 'none';
        lastSavedVoucher = { groups: savedGroups, noNum, akan: primaryAkan };
        // v85: the saved voucher itself is the confirmation — the NO toast
        // only shows when the overlay cannot (stale cached HTML).
        if (!$('modal-saved-voucher')) {
            showToast('NO ' + noNum + ' သိမ်းပြီး' + (primaryAkan ? ' (⬆️ အထွက်)' : ''));
        }
        var _directOk = true;
        await loadSessions();
        renderSessions();
        renderLedger();
        return true;
    } catch (e) {
        showToast('သိမ်း မရပါ: ' + e.message);
        return !!_directOk;
    } finally {
        entrySaveInFlight = false;
    }
};



/* ================= 📋 DIGITAL BOARD MODAL (ဒီဂျစ်တယ်ဘုတ် — v47) ================= */
// v47 (Pho Dec 10 11:50-11:51 — "ဒီအတိုင်းပဲပြန်ထားလိုက်တော့" +
// "သူ့ဒီဂျစ်တယ်ဘုတ်ထဲပဲပေါ်လို့မရဘူးလား 3Dလို"): text entry moved OUT of
// the main entry screen into a Digital board modal, copied from the 2D
// Agent Offline pattern (#boardModal, opened by the 📋 button, onclick
// openBoard()). Own person picker (akan orange + inline new-person,
// bettor-only like Agent) + editable textarea + live ✅/❌ preview + total
// + buttons အကုန်ဖျက် | Paste | 💾 Save. Modal Save parses the textarea
// lines and stages valid items into the staged table (same staging rules
// as ထည့်မည်: amount-0 blocked, session hot-number filter, akan direction
// from the picked person, formula expansion); bad lines stay in the modal
// textarea for fixing. Modal Paste is tap-only, native bridge first.
// The modal textarea is an editable typing surface BY DESIGN (like
// Agent's) — the app keyboard still serves only the three boxes on the
// main screen; the modal covers the fixed keypad while open (like Agent),
// and there is NO focus listener routing keys to the textarea.
let boardSaveInFlight = false;

/** Open the Digital board modal (📋 button). Resets the modal textarea +
 *  preview, (re)builds the modal picker, closes its panel + inline row. */
window.openBoard = function openBoard() {
    if (!state.activeSessionId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    populateBoardPlayer();
    if (currentTab !== 'entry') switchTab('entry');
    updateBoardPreview();
    syncEntrySaveGate();
    // v84: board text is NEVER cleared here (typed/pasted/scanned lines
    // stay until Save or အကုန်ဖျက်). No auto-focus: phone keyboard only
    // when Pho taps the board himself.
};
window.closeBoard = function closeBoard() { /* one board: nothing to close */ };

/** Build the modal picker's hidden select: placeholder first, then
 *  bettors A-B-C, then akan A-B-C (orange + (အကန်) suffix). Mirrors
 *  renderEntryPersonOptions; keeps the previous board pick when it still
 *  exists, else falls back to the entry pick, else the first person. */
function populateBoardPlayer() {
    const sel = $('boardPlayerSelect');
    if (!sel) return;
    const prev = sel.value;
    const entrySel = $('entryPlayerSelect');
    const entryId = entrySel ? entrySel.value : null;
    // Same people, same order, same labels as renderEntryPersonOptions
    // (bettors A-B-C, akan last; duplicate names show the phone).
    const people = sortPeopleForList((state.agents || []).filter((a) => (a.name || '').trim()));
    const nameCount = {};
    people.forEach((a) => { const n = (a.name || '').trim(); if (n) nameCount[n] = (nameCount[n] || 0) + 1; });
    let opts = '';
    people.forEach((a) => {
        const n = (a.name || '').trim();
        if (!n) return;
        const akan = isAkanPerson(a);
        const label = (nameCount[n] > 1 && a.phone) ? n + ' (' + a.phone + ')' : n;
        opts += '<option value="' + escHtml(a.id) + '"' + (akan ? ' data-akan="1" style="color:' + AKAN_ORANGE + '"' : '') + '>' + escHtml(label) + (akan ? ' (အကန်)' : '') + '</option>';
    });
    sel.innerHTML = '<option value="" disabled>-- ထိုးသား ရွေးပါ --</option>' + opts;
    const ids = people.map((a) => a.id);
    const pick = ids.includes(entryId) ? entryId : (ids.includes(prev) ? prev : (ids[0] || ''));
    sel.value = pick;
    syncAkanSelectPicked();
    renderBoardPlayerPanel();
    if (pick) syncEntryBoardPerson('board');
}
window.populateBoardPlayer = populateBoardPlayer;

/** Render the modal picker's custom panel (like renderEntryPlayerPanel):
 *  gold "+ လူသစ်…" FIRST (v43 order), then bettors A-B-C, then akan
 *  A-B-C orange with (အကန်) suffix. The closed field tints orange when
 *  an akan is picked. */
function renderBoardPlayerPanel() {
    const sel = $('boardPlayerSelect');
    const field = $('boardPlayerField');
    const panel = $('boardPlayerPanel');
    if (!sel || !field || !panel) return;
    const cur = sel.value || '';
    const curOpt = Array.from(sel.options || []).find((o) => o.value === cur);
    field.textContent = ((curOpt && curOpt.value ? curOpt.textContent : '') || '-- ထိုးသား ရွေးပါ --') + ' ▾';
    field.style.color = (curOpt && curOpt.dataset && curOpt.dataset.akan === '1') ? '#fb923c' : '';
    // v43 order: "+ လူသစ်…" FIRST (new people are entered in a hurry).
    let html = '<div class="panel-row new" data-new="1">+ လူသစ်…</div>';
    Array.from(sel.options || []).forEach((o, idx) => {
        if (!o.value) return; // skip the placeholder option
        const hl = o.value === cur ? ' cur' : '';
        const akan = (o.dataset && o.dataset.akan === '1') ? ' akan' : '';
        html += '<div class="panel-row' + hl + akan + '" data-pidx="' + idx + '">' + escHtml(o.textContent) + '</div>';
    });
    panel.innerHTML = html;
}
window.renderBoardPlayerPanel = renderBoardPlayerPanel;

/** Toggle the modal picker panel (📋 field tap). */
window.toggleBoardPlayerPanel = function toggleBoardPlayerPanel() {
    const panel = $('boardPlayerPanel');
    if (!panel) return;
    if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
    populateBoardPlayer();
    panel.style.display = 'block';
};

/** Pick a person from the modal panel (data-pidx = the OPTION index,
 *  exactly like pickEntryPanelPlayer: 0 = placeholder, 1.. = people).
 *  Hides the inline new-person row + clears it (Agent dismiss-by-picking). */
function pickBoardPanelPlayer(idx) {
    const sel = $('boardPlayerSelect');
    if (!sel || !sel.options[idx]) return;
    const row = $('boardNewPlayerInline');
    if (row) row.style.display = 'none';
    ['boardNewNameInput', 'boardNewMultInput', 'boardNewCommInput'].forEach((id) => { const el = $(id); if (el) el.value = ''; });
    sel.value = sel.options[idx].value;
    const panel = $('boardPlayerPanel');
    if (panel) panel.style.display = 'none';
    onBoardPlayerPicked();
    renderBoardPlayerPanel();
    syncEntryBoardPerson('board');
    retargetStagedPerson(sel.value);
}

/** After a modal-picker pick: sync the orange tint + refresh the preview
 *  (the preview's ⬆️ depends on the picked person's direction). */
function onBoardPlayerPicked() {
    syncAkanSelectPicked();
    updateBoardPreview();
}

/** Show the modal's inline new-person row (bettor-only, like Agent's
 *  inline row): Name + payout rate + commission %, nothing else. */
window.openBoardNewPerson = function openBoardNewPerson() {
    const panel = $('boardPlayerPanel');
    if (panel) panel.style.display = 'none';
    const row = $('boardNewPlayerInline');
    if (!row) return;
    row.style.display = 'flex';
    const nm = $('boardNewNameInput');
    if (nm) setTimeout(() => { try { nm.focus(); } catch (e) {} }, 60);
};

/** Confirm the modal's inline new-person row (bettor-only, quick form:
 *  Name + payout (blank → 80) + commission % (blank → 0); later edits
 *  happen in the People list). Duplicate name warns and keeps the row
 *  open; blank name toasts and creates nothing. After save, the new
 *  person is auto-selected in the modal picker. */
window.confirmBoardInlinePerson = async function confirmBoardInlinePerson() {
    const nm = $('boardNewNameInput');
    const multEl = $('boardNewMultInput');
    const commEl = $('boardNewCommInput');
    const name = nm ? nm.value.trim() : '';
    if (!name) { showToast('အမည် ထည့်ပါ'); return; }
    if ((state.agents || []).some((a) => (a.name || '').trim() === name)) {
        showToast('❌ ဒီနာမည် ရှိပြီးသား — နာမည် ပြောင်းပေးပါ');
        if (nm) setTimeout(() => { try { nm.focus(); } catch (e) {} }, 60);
        return;
    }
    const payout = multEl && multEl.value.trim() !== '' ? Number(multEl.value) : 80;
    const comm = commEl && commEl.value.trim() !== '' ? Number(commEl.value) : 0;
    const created = await createRecord('agents', {
        name, type: 'agent', phone: '', hot: 'closed', limit: 0,
        payoutRate: payout, comm,
    });
    await loadAgents();
    await renderEntryPersonOptions();
    renderEntryPlayerPanel();
    populateBoardPlayer();
    const sel = $('boardPlayerSelect');
    if (sel && created && created.id) {
        sel.value = created.id;
        onBoardPlayerPicked();
        renderBoardPlayerPanel();
        syncEntryBoardPerson('board');
        retargetStagedPerson(created.id);
    }
    const row = $('boardNewPlayerInline');
    if (row) row.style.display = 'none';
    ['boardNewNameInput', 'boardNewMultInput', 'boardNewCommInput'].forEach((id) => { const el = $(id); if (el) el.value = ''; });
    showToast('✅ ' + name + ' ထည့်ပြီး');
};

/** Live preview for the modal textarea (like Agent's updateBoardPreview):
 *  one ✅/❌ row per non-empty line (ကွက် + ငွေ per line, ⬆️ when the
 *  picked person is an akan) + a total row. Empty textarea hides the box. */
function updateBoardPreview() {
    const ta = $('boardTextarea');
    const box = $('boardPreview');
    if (!ta || !box) return;
    const text = ta.value;
    if (!text.trim()) { box.style.display = 'none'; box.innerHTML = ''; return; }
    const eSel = $('entryPlayerSelect');
    const eAgent = eSel && eSel.value ? (state.agents || []).find((a) => a.id === eSel.value) : null;
    const bSel = $('boardPlayerSelect');
    const bOpt = bSel && bSel.options ? bSel.options[bSel.selectedIndex] : null;
    const isHedge = eAgent ? isAkanPerson(eAgent)
        : !!(bOpt && bOpt.dataset && bOpt.dataset.akan === '1');
    let html = '';
    let totCount = 0, totMoney = 0;
    let _pvIdx = 0;
    for (const _g of boardLineGroups(text)) { // v27 groups
        const line = _g.text;
        const pvIdx = _pvIdx++;
        const ok = boardLineOk(line);
        let extra = '';
        if (ok) {
            try {
                const parsed = parseLine(line);
                const total = parsed.reduce((s, p) => s + (Number(p.amount) || 0), 0);
                totCount += parsed.length;
                totMoney += total;
                extra = ' <span class="bd">(' + parsed.length + ') ' + (isHedge ? '⬆️ ' : '') + formatMoney(total) + '</span>';
            } catch (e) {}
        }
        // v96: data-pv-idx = tap target for delete-this-line (green AND red).
        html += '<div class="bline ' + (ok ? 'ok' : 'bad') + '" data-pv-idx="' + pvIdx + '" style="cursor:pointer"><span class="mk">' + (ok ? '✅' : '❌') + '</span><span class="tx">' + escHtml(line.replace(/\n/g, ' / ')) + extra + '</span></div>';
    }
    // v71: rows scroll in .brows, Total fixed below it — never over a row.
    const totalHtml = totCount ? '<div class="bline total"><span class="tx">စုစုပေါင်း: ' + totCount + ' ကွက် · ' + (isHedge ? '⬆️ ' : '') + formatMoney(totMoney) + '</span></div>' : '';
    html = '<div class="brows">' + html + '</div>' + totalHtml;
    box.style.display = '';
    box.innerHTML = html;
}

/* v96 (Pho Dec 17 22:51 "ကြိုပြမှာ", 22:54 "စာမလိုဘူး ထိဖျက်"):
 * tap a ✅/❌ preview row -> that line deletes IMMEDIATELY, no menu,
 * no confirm. Removes exactly that preview group's physical board
 * lines (a multiline group goes whole), other lines untouched,
 * preview/total re-render, red lines deletable too.
 * Voucher line-delete (with its menu/confirm) stays as is. */

/** Pure: remove preview group `idx` from board text. Returns
 *  {text, removed, start, removedLen} or null when idx is stale.
 *  `start`/`removedLen` are char offsets of the removed span in the
 *  ORIGINAL text (for cursor fix-up). Blank lines elsewhere survive;
 *  a board left with only blanks becomes empty. */
function deleteBoardPreviewGroup(text, idx) {
    const src = String(text || '');
    const groups = boardLineGroups(src);
    const g = groups[idx];
    if (!g || !g.lineIdxs || !g.lineIdxs.length) return null;
    const lines = src.split('\n');
    const drop = new Set(g.lineIdxs);
    // Char span covering the dropped lines incl. their newlines.
    let start = 0;
    for (let i = 0; i < g.lineIdxs[0]; i++) start += lines[i].length + 1;
    let removedLen = 0;
    for (const i of g.lineIdxs) removedLen += (lines[i] || '').length + 1;
    const kept = lines.filter((_, i) => !drop.has(i));
    let out = kept.join('\n');
    if (!out.trim()) out = '';
    else out = out.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
    return { text: out, removed: g.text, start, removedLen };
}

/** Tap on a preview row: delete that ONE line from the board right
 *  away — no menu, no confirm text (Pho 22:54). Cursor kept
 *  consistent; input event fired so the board-restore draft + Save
 *  gate follow the new text. Stale idx = no delete, just refresh. */
window.deletePreviewLine = function deletePreviewLine(idx) {
    const ta = $('boardTextarea');
    if (!ta) return;
    const r = deleteBoardPreviewGroup(ta.value, idx);
    if (!r) { updateBoardPreview(); return; }
    const wasFocused = document.activeElement === ta;
    let cur = ta.selectionStart;
    if (typeof cur === 'number') {
        if (cur >= r.start + r.removedLen) cur -= r.removedLen;
        else if (cur > r.start) cur = r.start;
        cur = Math.max(0, Math.min(cur, r.text.length));
    }
    boardAutoZeros = null;
    ta.value = r.text;
    if (wasFocused && typeof cur === 'number') {
        try { ta.setSelectionRange(cur, cur); } catch (err) {}
    }
    updateBoardPreview();
    syncEntrySaveGate();
    try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (err) {}
};

/** Modal Paste (tap-only): bridge first via readClipboardOnTap, appends
 *  into the modal textarea + updates the preview. Nothing is saved yet. */
window.pasteToBoard = async function pasteToBoard() {
    const text = await readClipboardOnTap();
    if (text === null) return;
    if (!text || !text.trim()) { showToast('📋 ကူးထားတာ မရှိပါ'); return; }
    const ta = $('boardTextarea');
    if (!ta) return;
    ta.value = (ta.value ? ta.value + '\n' : '') + text.trim();
    updateBoardPreview();
    syncEntrySaveGate();
};

/** Clear the modal textarea + preview (အကုန်ဖျက်). No confirm. */
window.clearBoard = function clearBoard() {
    const ta = $('boardTextarea');
    if (ta) ta.value = '';
    clearScanPhoto();
    updateBoardPreview();
    syncEntrySaveGate();
};

/** Modal Save (💾): parse the modal textarea lines and STAGE the valid
 *  items into the staged table (same staging rules as ထည့်မည်: amount-0
 *  blocked, session hot-number filter, akan direction from the picked
 *  person, formula expansion). Bad lines stay in the modal textarea for
 *  fixing; when every line is good the modal closes to the table showing
 *  the rows. Nothing is saved to records yet — the main 💾 Save does that. */
window.saveBoard = async function saveBoard() {
    if (boardSaveInFlight) return;
    if (!state.activeSessionId) { showToast('⚠️ Session မရှိသေးပါ'); return; }
    const lk = await isSessionLocked(state.activeSessionId);
    if (lk.locked) { showToast('🔒 ' + lk.reason + ' — တင် မရပါ'); return; }
    const ta = $('boardTextarea');
    const text = ta ? ta.value : '';
    if (!text.trim()) { showToast('စာရွက် လွတ်နေတယ်'); return; }
    // v84 one board: the ONE visible entry picker is the authority —
    // no name picked = nothing saved (never default to first person).
    const selId = $('entryPlayerSelect') ? $('entryPlayerSelect').value : null;
    const selAgent = selId ? (state.agents || []).find((a) => a.id === selId) : null;
    if (!selAgent) { showToast('❌ အမည် ရွေးပါ — အရင် လူ ရွေးပါ'); return; }
    populateBoardPlayer();
    const _bSel = $('boardPlayerSelect');
    if (_bSel) _bSel.value = selId;
    boardSaveInFlight = true;
    try {
        const { okItems, badLines } = parseBoardLines(text);
        if (!okItems.length) { showToast('❌ ဝင်မယ့် လိုင်း မရှိပါ'); return; }
        const { allowed, blkMsg } = filterBoardItems(okItems, selAgent, state.activeSessionId);
        if (!allowed.length) { showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ' + blkMsg); return; }
        const rType = isAkanPerson(selAgent) ? 'akan' : 'pos';
        // Pho Dec 15: ONE board — save DIRECTLY under board-picked person;
        // prior keyboard-staged rows preserved, not swept into this save.
        const priorStaged = state.entryStaged || [];
        const staged = state.entryStaged = [];
        for (const it of allowed) {
            staged.push({
                person_id: selAgent.id, person_name: selAgent.name || '',
                number: String(it.number).padStart(2, '0'), amount: Number(it.amount) || 0,
                formula_text: it.formula_text || '', fromFormula: !!it._fromFormula,
                record_type: rType, session: state.activeSessionId,
            });
        }
        const directOk = await saveEntryBatch();
        state.entryStaged = priorStaged;
        renderEntryStagedTable();
        syncEntrySaveGate();
        if (!directOk) return; // board text untouched — retry Save here
        if (badLines.length) {
            ta.value = badLines.join('\n');
            updateBoardPreview();
            syncEntrySaveGate();
            showToast('✅ သိမ်းပြီး' + (rType === 'akan' ? ' (⬆️ အထွက်)' : '') + ' · ❌ ' + badLines.length + ' လိုင်း ကျန် — ပြင်ပြီး Save ပြန်နှိပ်' + blkMsg);
        } else {
            ta.value = '';
            updateBoardPreview();
            syncEntrySaveGate();
            clearScanPhoto();
            if (blkMsg) showToast('✅ သိမ်းပြီး' + blkMsg);
        }
        // v85: show the just-saved voucher for checking; closing it returns
        // to this board (bad lines, if any, are still here to fix).
        await showSavedVoucher();
    } finally {
        boardSaveInFlight = false;
    }
};

/** v84 top Save: board text saves directly (saveBoard, one tap);
 *  legacy staged rows (pre-v84) save via saveEntryBatch when the
 *  board is empty, so nothing staged can ever be stranded. */
window.saveOneBoard = async function saveOneBoard() {
    const ta = $('boardTextarea');
    if (ta && ta.value.trim()) { await window.saveBoard(); return; }
    if ((state.entryStaged || []).length) {
        const ok = await saveEntryBatch();
        if (ok) await showSavedVoucher();
        return;
    }
    showToast('စာရွက် လွတ်နေတယ်');
};

/* ================= LEDGER ================= */

let _ledgerPerson = '__all'; // '__all' or voucherPersonKey

async function renderLedger() {
    const head = $('ledgerHead');
    const grid = $('ledgerGrid');
    const s = state.sessions.find((x) => x.id === state.activeSessionId);
    if (!s) {
        head.innerHTML = '<div class="empty">ပွဲ ရွေးပါ — 📋 ပွဲများ tab ကနေ လယ်ဂျာ နှိပ်ပါ</div>';
        grid.innerHTML = '';
        $('ledgerTotal').textContent = '0';
        $('ledgerBoxes').textContent = '0';
        return;
    }
    const limit = sessionLimit(s);
    const recs = await db.query('lottery_records', 'by_session', s.id);
    const wins = await _getWins(s.id);
    // Pho Nov 23 rule: NEWEST only — highlight just the newest number.
    const _nw = newestWinRow(wins);
    const winNums = _nw ? new Set([String(_nw.number).padStart(2, '0')]) : new Set();

    // person filter list (grouped: agent-synced under agent name)
    const persons = [];
    const seen = new Set();
    for (const r of recs) {
        const k = voucherPersonKey(r) || '(အမည် မရှိ)';
        if (!seen.has(k)) { seen.add(k); persons.push(k); }
    }
    persons.sort();

    // filter by selected person
    const filtered = _ledgerPerson === '__all'
        ? recs
        : recs.filter((r) => (voucherPersonKey(r) || '(အမည် မရှိ)') === _ledgerPerson);

    // aggregate pos - akan
    const agg = {};
    for (const r of filtered) {
        const n = String(r.number).padStart(2, '0');
        const amt = Number(r.amount) || 0;
        agg[n] = (agg[n] || 0) + (r.record_type === 'akan' ? -amt : amt);
    }
    let total = 0;
    let cells = '';
    for (let i = 0; i < 100; i++) {
        const n = String(i).padStart(2, '0');
        const a = agg[n] || 0;
        total += a;
        const cls = ['lcell'];
        if (a) cls.push('has'); else cls.push('blank'); // v92: NOT 'empty' — global .empty{padding:36px} made rows with blank cells double-height
        if (a > limit) cls.push('over');
        if (winNums.has(n)) cls.push('win');
        cells += `<div class="${cls.join(' ')}"><span class="n">${n}</span><span class="a">${a ? formatMoney(a) : ''}</span></div>`;
    }
    const personOpts = `<option value="__all">👥 All</option>` +
        persons.map((p) => `<option value="${escHtml(p)}"${p === _ledgerPerson ? ' selected' : ''}>${escHtml(voucherPersonLabel(p))}</option>`).join('');
    // v91 (Pho Dec 17 20:34): no day/date label here — header picker already
    // shows the chosen session. Person filter + board button stay.
    head.innerHTML = `<div class="ledger-tools">
        <select id="ledgerPersonSel" class="input" style="max-width:160px">${personOpts}</select>
        <button class="btn small" id="ledgerBoardBtn">📝 ထိုးကွက်</button></div>`;
    $('ledgerBoardBtn').addEventListener('click', () => openEntry(s.id));
    $('ledgerPersonSel').addEventListener('change', (e) => {
        _ledgerPerson = e.target.value;
        renderLedger();
    });
    grid.innerHTML = cells;
    $('ledgerTotal').textContent = formatMoney(total);
    $('ledgerBoxes').textContent = limit ? (total / limit).toFixed(1) : '0';
}

/* ================= WINNING NUMBERS ================= */

let _winSessionId = null;
function openWinning(sessionId) {
    _winSessionId = sessionId;
    const s = state.sessions.find((x) => x.id === sessionId);
    $('winTitle').textContent = '🏆 ပေါက်သီး — ' + (s ? sessionLabel(s) : '');
    $('winNumber').value = '';
    openModal('modal-winning');
}

async function saveWinning() {
    const btn = $('winSave');
    if (btn && btn.disabled) return; // Already saving — prevent double-tap
    if (btn) { btn.disabled = true; btn.textContent = 'သိမ်းနေတယ်…'; }
    try {
        let num = $('winNumber').value.replace(/\D/g, '').slice(0, 2);
        if (num.length !== 2) { showToast('ဂဏန်း ၂ လုံး ထည့်ပါ'); return; }
        const sessionId = _winSessionId;
        const weekMonday = getWeekMondayStr(new Date());
        // Denormalize date/timeType so history views survive session deletion.
        const _ws = state.sessions.find((x) => x.id === sessionId);
        const _wDate = _ws ? _ws.date : null;
        const _wTT = _ws ? (_ws.timeType || '') : '';
        // Re-check for existing (another tap may have created one)
        const existing = await _getWins(sessionId);
        if (existing.length) {
            existing[0].number = num;
            existing[0].week_monday = weekMonday;
            if (_wDate && !existing[0].date) existing[0].date = _wDate;
            if (_wTT && !existing[0].timeType) existing[0].timeType = _wTT;
            await updateRecord('winning_numbers', existing[0]);
        } else {
            await createRecord('winning_numbers', { session: sessionId, number: num, week_monday: weekMonday, date: _wDate, timeType: _wTT });
        }
        closeModal('modal-winning');
        showToast('🏆 ပေါက်သီး ' + num + ' သိမ်းပြီးပြီ');
        renderLedger();
        if ($('tab-winning') && $('tab-winning').classList.contains('active')) renderWinningHome();
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'သိမ်းမယ်'; }
    }
}

/** Home 🎯 ပေါက်သီး tab: every session with its winning number + ထည့်/ပြင် button.
 *  Winning numbers of deleted sessions are shown as read-only date rows. */
async function renderWinningHome() {
    const box = $('winHomeList');
    const sess = (state.sessions || []).slice().sort((a, b) =>
        String(b.created || '').localeCompare(String(a.created || '')));
    const sessIds = new Set(sess.map((s) => s.id));
    const rows = [];
    for (const s of sess) {
        const wins = await _getWins(s.id);
        const _nw = newestWinRow(wins);
        const num = _nw ? String(_nw.number).padStart(2, '0') : null;
        rows.push('<div class="agent-row"><div><div class="nm">' + escHtml(sessionLabel(s)) + '</div>' +
            '<div class="ph">' + (num
                ? '🏆 ပေါက်သီး <b style="color:var(--green)">' + escHtml(num) + '</b>'
                : 'ပေါက်သီး မထည့်ရသေး') + '</div></div>' +
            '<div class="acts"><button class="btn small green" onclick="openWinning(\'' + s.id + '\')">' +
            (num ? 'ပြင်မယ်' : 'ထည့်မယ်') + '</button></div></div>');
    }
    // Orphaned winning numbers (session deleted): date row, read-only.
    const allWins = await db.getAll('winning_numbers');
    const orphans = allWins
        .filter((w) => w && w.number != null && String(w.number) !== '' && !sessIds.has(w.session))
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    for (const w of orphans) {
        const label = w.date ? (w.date + (w.timeType ? ' (' + w.timeType + ')' : '')) : '…';
        const num = String(w.number).padStart(2, '0');
        rows.push('<div class="agent-row"><div><div class="nm">' + escHtml(label) + '</div>' +
            '<div class="ph">🏆 ပေါက်သီး <b style="color:var(--green)">' + escHtml(num) + '</b></div></div></div>');
    }
    if (!rows.length) { box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>'; return; }
    box.innerHTML = rows.join('');
}
window.openWinning = openWinning;

/* ================= AGENTS ================= */

async function loadAgents() {
    const all = await db.query('agents', 'by_tenant', state.tenantPbId);
    const local = await db.getAll('agents');
    const map = new Map();
    for (const a of all.concat(local)) {
        if (!map.has(a.id)) map.set(a.id, a);
    }
    state.agents = Array.from(map.values()).sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || '')));
}

/** Person type label: agent (default) / player (ထိုးသား) / akan (အကန်ဒိုင်). */
function personTypeLabel(a) {
    const t = (a && a.person_type) || 'agent';
    return t === 'player' ? 'ထိုးသား' : t === 'akan' ? 'အကန်ဒိုင်' : 'Agent';
}

/** v33 (Pho Dec 9 22:10–22:11): akan = orange #fb923c + bottom + A-B-C.
 *  The Agent စာရင်း showed the ထိုးသား and အကန်ဒိုင် pills in the SAME
 *  blue — they blended together ("ရောနေလို့"). Akan rows/options are
 *  orange and sort last; inside each group names sort A-B-C. Burmese
 *  consonants sit in traditional order in Unicode (က U+1000 < တ U+1010
 *  < န U+1014 < မ U+1019 …), so plain comparison orders Pho's names
 *  correctly — proven in §I with his screenshot set (ကိုကိုချစ်, တုတ်ကြီး,
 *  နော်မွေး, မမချစ်, then ချက်စု). */
const AKAN_ORANGE = '#fb923c';
function isAkanPerson(a) { return ((a && a.person_type) || 'agent') === 'akan'; }
function nameCmp(x, y) { const a = (x || '').trim(), b = (y || '').trim(); return a < b ? -1 : a > b ? 1 : 0; }
function sortPeopleForList(list) {
    // Stable partition: bettors (name A-B-C) then akan (name A-B-C).
    // Array.prototype.sort is stable — equal names keep insertion order.
    return (list || []).slice().sort((a, b) => {
        const ka = isAkanPerson(a) ? 1 : 0, kb = isAkanPerson(b) ? 1 : 0;
        return (ka - kb) || nameCmp(a.name, b.name);
    });
}
/** Tint a bookie/person <select> orange while an akan is picked (the closed
 *  select shows the picked name in orange; the placeholder / a bettor pick
 *  stays the default color). Native phone dropdowns ignore per-option
 *  colors, so the select tint is the reliable signal there; options also
 *  carry inline orange so desktop/web dropdowns show it too. */
function syncAkanSelectPicked() {
    // Akan-only pickers: any picked value is an akan person.
    ['overBookieSelect'].forEach((id) => {
        const s = $(id);
        if (!s || !s.classList) return;
        s.classList.toggle('akan-picked', !!(s.value || '').trim());
    });
    // Merged pickers (v35: entry takes everyone; v37: the entry picker is
    // a custom button + panel — the hidden select still owns the state;
    // v47: the Digital board modal picker is merged the same way): tint
    // only when the picked OPTION is an akan person (data-akan="1",
    // Agent Offline's paintPersonSelect pattern — native phone dropdowns
    // ignore per-option colors, so the closed select carries the orange).
    ['entryPlayerSelect', 'boardPlayerSelect'].forEach((id) => {
        const s = $(id);
        if (!s || !s.classList) return;
        const opt = s.options ? s.options[s.selectedIndex] : null;
        s.classList.toggle('akan-picked', !!(opt && opt.dataset && opt.dataset.akan === '1'));
    });
    const vp = $('voucherPerson');
    if (vp && vp.classList) vp.classList.toggle('akan-picked', !!voucherAkanKeys[vp.value]);
}

function renderAgents() {
    const box = $('agentList');
    if (!state.agents.length) {
        box.innerHTML = '<div class="empty">လူ မရှိသေးပါ</div>';
        return;
    }
    // v33: bettors A-B-C first, akan A-B-C last (stable partition); akan rows orange.
    box.innerHTML = sortPeopleForList(state.agents).map((a) => `
        <div class="agent-row${isAkanPerson(a) ? ' akan' : ''}">
            <div><div class="nm">${escHtml(a.name)} <span class="ptype">${escHtml(personTypeLabel(a))}</span></div>
            <div class="ph">${escHtml(a.phone || '')} · ကော် ${a.commission || 0}% · အလျော် ${a.payout_rate || 80}${!a.hot_open ? ' · ဟော့ ပိတ်' : ((Number(a.blocked_limit) || 0) > 0 ? ' · ဟော့ ' + formatMoney(a.blocked_limit) : ' · ဟော့ ဖွင့်')}</div></div>
            <div class="acts">
                <button class="btn small gray" data-edit="${a.id}">✏️</button>
                <button class="btn small red" data-delag="${a.id}">×</button>
            </div>
        </div>`).join('');
    box.querySelectorAll('[data-edit]').forEach((b) =>
        b.addEventListener('click', () => openAgentModal(b.dataset.edit)));
    box.querySelectorAll('[data-delag]').forEach((b) =>
        b.addEventListener('click', () => deleteAgent(b.dataset.delag)));
}

/** v43 (Pho Dec 10 10:21 — quick new person from the entry picker):
 *  quick=true opens the modal in QUICK mode — ONLY Name / payout rate /
 *  commission are shown (the type / phone / hot / limit rows are hidden
 *  by the #modal-agent.quick CSS rule). Choosing payout + commission is
 *  allowed; blank means 80 + no commission (saveAgent defaults). The
 *  People-list add path and the edit path call this WITHOUT quick, so
 *  they still open the FULL modal with all fields. */
function openAgentModal(id, quick) {
    state.editingAgentId = id;
    state.agentModalQuick = !!quick;
    const modalEl = $('modal-agent');
    if (modalEl) modalEl.classList.toggle('quick', !!quick);
    const a = id ? state.agents.find((x) => x.id === id) : null;
    $('agentModalTitle').textContent = a ? 'လူ ပြင်မယ်' : 'လူအသစ်';
    $('agName').value = a ? a.name : '';
    // v55 (Pho Dec 12: ပိုနေတာတွေ ဖြုတ်): Agent type option removed —
    // new people are ထိုးသား (default) or အကန်ဒိုင် only. An EXISTING
    // agent-type person keeps a temporary Agent option while editing so
    // their type displays and saves unchanged.
    const agTypeEl = $('agType');
    const curType = a ? (a.person_type || 'agent') : 'player';
    const staleOpt = agTypeEl.querySelector('option[value="agent"]');
    if (curType === 'agent' && !staleOpt) {
        const o = document.createElement('option');
        o.value = 'agent'; o.textContent = 'Agent';
        agTypeEl.insertBefore(o, agTypeEl.firstChild);
    } else if (curType !== 'agent' && staleOpt) {
        staleOpt.remove();
    }
    agTypeEl.value = curType;
    $('agPhone').value = a ? (a.phone || '') : '';
    $('agComm').value = a ? (a.commission || 0) : 0;
    $('agPayout').value = a ? (a.payout_rate || 80) : 80;
    if ($('agHotOpen')) $('agHotOpen').value = (a && a.hot_open) ? '1' : '';
    $('agLimitAmt').value = a ? (a.blocked_limit || '') : '';
    openModal('modal-agent');
}


async function saveAgent() {
    const name = $('agName').value.trim();
    if (!name) { showToast('အမည် ထည့်ပါ'); return; }
    // v43: quick mode (entry picker only) forces the bettor side — the
    // type / phone / hot / limit rows are hidden there, so a quick
    // person is always a bettor with no phone, no hot, no limit.
    // Hedge bookies are still made in the People list (full form).
    // Capture the flag BEFORE closeModal clears it (same as returnToEntry).
    const quick = state.agentModalQuick === true;
    const data = {
        name,
        person_type: (quick && !state.editingAgentId) ? 'agent' : ($('agType').value || 'agent'),
        phone: (quick && !state.editingAgentId) ? '' : $('agPhone').value.trim(),
        commission: Number($('agComm').value) || 0,
        payout_rate: Number($('agPayout').value) || 80,
        hot_open: (quick && !state.editingAgentId) ? false : (($('agHotOpen') && $('agHotOpen').value === '1') || false),
        blocked_limit: (quick && !state.editingAgentId) ? 0 : (Number($('agLimitAmt').value) || 0),
    };
    // v39 (Pho Dec 10 08:36): opened from the entry picker's "+ လူသစ်…"
    // row → the NEW person becomes the selected entry person after save.
    // Capture + clear the flag BEFORE closeModal (closeModal also clears
    // it on cancel). Only a CREATE can carry the flag (the picker path
    // always opens with null); an edit never auto-selects.
    const returnToEntry = state.agentModalReturnToEntry === true;
    state.agentModalReturnToEntry = false;
    let createdId = null;
    if (state.editingAgentId) {
        const a = state.agents.find((x) => x.id === state.editingAgentId);
        Object.assign(a, data);
        delete a.limits; // abolished Oct 16 per-number limits — never read again
        await updateRecord('agents', a);
    } else {
        const created = await createRecord('agents', data);
        createdId = created && created.id;
    }
    closeModal('modal-agent');
    await loadAgents();
    renderAgents();
    showToast('✅ သိမ်းပြီးပြီ');
    if (returnToEntry && createdId) await selectNewEntryPerson(createdId);
}

async function deleteAgent(id) {
    const a = state.agents.find((x) => x.id === id);
    if (!a) return;
    if (!confirm(`Agent "${a.name}" ဖျက်မှာလား?`)) return;
    await deleteRecord('agents', a);
    await loadAgents();
    renderAgents();
    showToast('🗑️ ဖျက်ပြီးပြီ');
}

/* ================= DAILY SUMMARY ================= */

async function openDaily(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    const wins = await _getWins(sessionId);
    const _nw = newestWinRow(wins);
    const winNum = _nw ? String(_nw.number).padStart(2, '0') : null;

    // per-person aggregation: incoming and outgoing (akan) shown as separate rows
    const per = {};
    const pLabel = {};
    for (const r of recs) {
        const isAkan = r.record_type === 'akan';
        const pkey = voucherPersonKey(r) || '(အမည် မရှိ)';
        const key = (isAkan ? 'akan:' : 'pos:') + pkey;
        if (!per[key]) { per[key] = { bet: 0, win: 0, winDeduct: 0, isAkan, cnt: 0 }; pLabel[key] = voucherPersonLabel(pkey); }
        const amt = Number(r.amount) || 0;
        per[key].bet += isAkan ? -amt : amt;
        per[key].cnt += 1; // each record = 1 ကွက် bet line (Pho Oct 26: Daily must show ကွက်)
        // ပေါက် column DISPLAYS the raw winning amount only.
        // Behind the scenes ("နောက်ကွယ်ကတွက်မယ်") the net uses win × payout (80).
        // Bettors: Pho PAYS winnings (deduct). Akan: bookie PAYS Pho (add).
        if (winNum && String(r.number).padStart(2, '0') === winNum) {
            const ag0 = state.agents.find((a) => a.name === pLabel[key]);
            const payout = ag0 ? (Number(ag0.payout_rate) || 80) : 80;
            per[key].win += amt;
            per[key].winDeduct += amt * payout;
        }
    }
    let rows = '', tBet = 0, tWin = 0, tComm = 0, tWinDeductPos = 0, tWinDeductAkan = 0, tNet = 0, tCnt = 0;
    for (const [key, v] of Object.entries(per)) {
        const label = pLabel[key];
        const ag = state.agents.find((a) => a.name === label);
        const comm = ag ? (Number(ag.commission) || 0) : 0;
        const commAmt = Math.round(v.bet * comm / 100);
        // Bettors: ကျန် = ထိုးငွေ − ကော် − (အပေါက် × 80). Pho pays winners.
        // Akan: ကျန် = ထိုးငွေ − ကော် + (အပေါက် × 80). Bookie pays Pho.
        const net = v.isAkan ? v.bet - commAmt + v.winDeduct : v.bet - commAmt - v.winDeduct;
        tBet += v.bet; tWin += v.win; tComm += commAmt; tNet += net; tCnt += v.cnt;
        if (v.isAkan) tWinDeductAkan += v.winDeduct; else tWinDeductPos += v.winDeduct;
        const nameHtml = v.isAkan
            ? `<span style="color:var(--red);font-weight:700">⬆️ ${escHtml(label)}</span>`
            : escHtml(label);
        rows += `<tr><td>${nameHtml}</td><td style="text-align:center">${v.cnt}</td><td>${formatMoney(v.bet)}</td><td>${formatMoney(v.win)}</td><td>${formatMoney(net)}</td></tr>`;
    }
    // Total deducts commission and the background (win × 80), not the displayed raw win.
    // tNet is the sum of row nets (handles both bettor and akan directions).
    const html = `
        <div class="muted small" style="margin-bottom:8px">${escHtml(s ? sessionLabel(s) : '')}
        ${winNum ? ` · 🏆 ပေါက်သီး <b style="color:var(--green)">${winNum}</b>` : ' · ပေါက်သီး မထည့်ရသေး'}</div>
        <table class="data"><tr><th>ထိုးသား</th><th>ကွက်</th><th>ထိုးငွေ</th><th>ပေါက်</th><th>ကျန်</th></tr>
        ${rows || '<tr><td colspan="5" class="muted">မှတ်တမ်း မရှိ</td></tr>'}
        </table>
        <div class="card" style="margin-top:10px"><div style="font-weight:700;margin-bottom:6px">📊 အချုပ်</div>
        <table class="data">
        <tr><td>ကွက် စုစုပေါင်း</td><td style="text-align:right">${tCnt}</td></tr>
        <tr><td>ထိုးငွေ စုစုပေါင်း</td><td style="text-align:right">${formatMoney(tBet)}</td></tr>
        <tr class="total"><td>ကျန်</td><td style="text-align:right">${(tNet < 0 ? '−' : '+') + formatMoney(Math.abs(tNet))}</td></tr>
        </table></div>`;
    openGeneric('📑 Daily စာရင်းချုပ်', html);
}

/* ================= HOME DAILY — whole day (morning + evening) ================= */

let _homeDailyDate = null;

async function dailySessionAgg(sessionId) {
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    const wins = await _getWins(sessionId);
    const _nw = newestWinRow(wins);
    const winNum = _nw ? String(_nw.number).padStart(2, '0') : null;
    return dailyAggFromRecords(recs, winNum);
}

/** Aggregate daily stats from a list of records (for persistent history). */
function dailyAggFromRecords(recs, winNum) {
    const per = {};
    const pLabel = {};
    for (const r of recs) {
        const isAkan = r.record_type === 'akan';
        const pkey = voucherPersonKey(r) || '(အမည် မရှိ)';
        const key = (isAkan ? 'akan:' : 'pos:') + pkey;
        if (!per[key]) { per[key] = { bet: 0, win: 0, winDeduct: 0, isAkan, cnt: 0 }; pLabel[key] = voucherPersonLabel(pkey); }
        const amt = Number(r.amount) || 0;
        per[key].bet += isAkan ? -amt : amt;
        per[key].cnt += 1; // each record = 1 ကွက် bet line (Pho Oct 26: Daily must show ကွက်)
        if (winNum && String(r.number).padStart(2, '0') === winNum) {
            per[key].win += amt;
            const ag0 = state.agents.find((a) => a.name === pLabel[key]);
            const payout = ag0 ? (Number(ag0.payout_rate) || 80) : 80;
            per[key].winDeduct += amt * payout;
        }
    }
    let rows = '', tBet = 0, tWin = 0, tNet = 0, tCnt = 0;
    for (const [key, v] of Object.entries(per)) {
        const label = pLabel[key];
        const ag = state.agents.find((a) => a.name === label);
        const comm = ag ? (Number(ag.commission) || 0) : 0;
        const commAmt = Math.round(v.bet * comm / 100);
        const net = v.isAkan ? v.bet - commAmt + v.winDeduct : v.bet - commAmt - v.winDeduct;
        tBet += v.bet; tWin += v.win; tNet += net; tCnt += v.cnt;
        const nameHtml = v.isAkan
            ? `<span style="color:var(--red);font-weight:700">⬆️ ${escHtml(label)}</span>`
            : escHtml(label);
        rows += `<tr><td>${nameHtml}</td><td style="text-align:center">${v.cnt}</td><td>${formatMoney(v.bet)}</td><td>${formatMoney(v.win)}</td><td>${formatMoney(net)}</td></tr>`;
    }
    return { rows, tBet, tWin, tNet, winNum, tCnt };
}

async function renderHomeDaily() {
    const dateInput = $('homeDailyDate');
    if (!_homeDailyDate) {
        const today = new Date();
        _homeDailyDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    }
    if (dateInput && !dateInput.value) dateInput.value = _homeDailyDate;

    const [y, m, d] = _homeDailyDate.split('-');
    const ds = `${d}.${m}.${y}`; // match session.date format DD.MM.YYYY

    // Get ALL records for this date (works even after session deletion)
    const liveSessionIds = new Set((state.sessions || []).map((s) => s.id));
    const allRecs = await db.getAll('lottery_records');
    const dayRecs = allRecs.filter((r) => {
        // Complete-delete guard: exclude records whose session is dead.
        if (isDeadSessionRecord(r, liveSessionIds)) return false;
        // New records have session_date; old records: look up via session
        if (r.session_date) {
            if (r.session_date !== ds) return false;
            // Tenant isolation: skip records from other tenants (defense in depth)
            if (r.tenant && state.tenantPbId && r.tenant !== state.tenantPbId) return false;
            return true;
        }
        const sess = state.sessions.find((s) => s.id === r.session);
        return sess && sess.date === ds;
    });

    // Get winning numbers for this date (prefer denormalized w.date so
    // deleted sessions don't hide them)
    const allWins = await db.getAll('winning_numbers');
    // Pho Nov 23 rule: NEWEST only, per period — newestWinRow picks the
    // greatest write stamp, so Daily and Weekly can never disagree.
    const dayWins = {};
    for (const tt of ['မနက်ပိုင်း', 'ညနေပိုင်း']) {
        const matches = allWins.filter((w) => {
            const sess = state.sessions.find((s) => s.id === w.session);
            const wDate = w.date || (sess ? sess.date : null);
            const wTT = w.timeType || (sess ? sess.timeType : '') || '';
            return wDate === ds && wTT === tt;
        });
        const best = newestWinRow(matches);
        if (best) dayWins[tt] = String(best.number).padStart(2, '0');
    }

    let html = '';
    let gBet = 0, gWin = 0, gNet = 0;

    for (const [timeType, title] of [['မနက်ပိုင်း', '🌅 မနက်ပိုင်း'], ['ညနေပိုင်း', '🌇 ညနေပိုင်း']]) {
        const sessRecs = dayRecs.filter((r) => {
            if (r.session_timeType) return r.session_timeType === timeType;
            const sess = state.sessions.find((s) => s.id === r.session);
            return sess && (sess.timeType || '') === timeType;
        });
        if (!sessRecs.length) {
            html += `<div class="muted small" style="margin:8px 0"><b>${title}</b> — ပွဲ မရှိပါ</div>`;
            continue;
        }
        const winNum = dayWins[timeType] || null;
        const agg = dailyAggFromRecords(sessRecs, winNum);
        gBet += agg.tBet; gWin += agg.tWin; gNet += agg.tNet;
        html += `<div style="font-weight:700;margin:10px 0 6px"><b>${title}</b> ${agg.winNum ? `· 🏆 <b style="color:var(--green)">${agg.winNum}</b>` : ''}</div>
        <table class="data"><tr><th>ထိုးသား</th><th>ကွက်</th><th>ထိုးငွေ</th><th>ပေါက်</th><th>ကျန်</th></tr>
        ${agg.rows || '<tr><td colspan="5" class="muted">မှတ်တမ်း မရှိ</td></tr>'}
        </table>`;
    }

    html += `<div class="card" style="margin-top:10px"><div style="font-weight:700;margin-bottom:6px">📊 တစ်နေ့ကုန် အချုပ်</div>
        <table class="data">
        <tr><td>ထိုးငွေ စုစုပေါင်း</td><td style="text-align:right">${formatMoney(gBet)}</td></tr>
        <tr><td>ပေါက် စုစုပေါင်း</td><td style="text-align:right">${formatMoney(gWin)}</td></tr>
        <tr class="total"><td>ကျန်</td><td style="text-align:right">${(gNet < 0 ? '−' : '+') + formatMoney(Math.abs(gNet))}</td></tr>
        </table></div>`;

    $('homeDailyBody').innerHTML = html;
}

/* ================= WEEKLY SUMMARY (v1 cross-tab) ================= */

function parseSessionDate(ds) {
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(ds || '');
    if (!m) return null;
    return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
}

function mondayOf(d) {
    const diff = (d.getDay() + 6) % 7; // days since Monday
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff);
}

function dsOf(d) {
    return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

const WK_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

function shortTimeType(tt) {
    if (tt === 'မနက်ပိုင်း') return 'မနက်';
    if (tt === 'ညနေပိုင်း') return 'ညနေ';
    return tt || '';
}

// Offline v23 (Pho Nov 23): Weekly MUST resolve the winning number exactly
// like renderHomeDaily — the NEWEST matching row. Weekly used .find()
// (FIRST row), so when a stale duplicate win row existed (Pho's phone:
// old 85 + new 58 for 23.11.2026 AM), Weekly counted wins against the
// WRONG number (TL win 500 instead of 5,250; SS 4,000 instead of 4,500)
// while Daily was right. Iterating and overwriting keeps the last row;
// db.getAll() returns rows in key (insertion) order, so last = newest.
// Also adds Daily's session fallback for rows missing date/timeType.
// Pho Nov 23 rule: winning number = NEWEST only. The row with the greatest
// write stamp wins — `_updated` (ms, stamped on every local create/update),
// else PB `updated`, else `created`. Never rely on getAll order, never on
// `created`, never on "earliest": saveWinning updates the OLDEST row
// (existing[0]), so after a correction the newest number lives in the
// oldest row; and a session-id change can create a newer row instead.
// The stamp is right in BOTH cases. (v23 used last-in-getAll-order — same
// result for current data, wrong after a correction; v24 fixes that.)
function winStamp(w) {
    if (typeof w._updated === 'number' && isFinite(w._updated)) return w._updated;
    const t = Date.parse(String(w.updated || w.created || ''));
    return isNaN(t) ? -Infinity : t;
}
function newestWinRow(rows) {
    let best = null;
    for (const w of rows || []) {
        if (!best || winStamp(w) >= winStamp(best)) best = w;
    }
    return best;
}

function latestWinNum(allWins, ds, tt) {
    const matches = allWins.filter((x) => {
        const xs = state.sessions.find((s) => s.id === x.session);
        const xDate = x.date || (xs ? xs.date : null);
        const xTT = x.timeType || (xs ? xs.timeType : '') || '';
        return xDate === ds && xTT === tt;
    });
    const best = newestWinRow(matches);
    return best ? String(best.number).padStart(2, '0') : null;
}

async function renderWeekly() {
    const box = $('weeklyContent');
    const offset = state.weeklyOffset || 0;
    const mon = mondayOf(new Date());
    mon.setDate(mon.getDate() + offset * 7);
    const days = [];
    for (let i = 0; i < 5; i++) {
        const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i);
        days.push({ ds: dsOf(d), name: WK_DAYS[i] });
    }
    $('wkLabel').textContent = `${days[0].ds} – ${days[4].ds}`;
    state.weeklyMonday = days[0].ds;
    // NOTE: iterate dates (not sessions) so deleted sessions don't hide history.
    // Records/winning numbers carry denormalized session_date/date (see backfillDates).
    const liveSessionIds = new Set((state.sessions || []).map((s) => s.id));
    const allRecs = await db.getAll('lottery_records');
    const allWins = await db.getAll('winning_numbers');

    // agg key: (akan? 'akan:':'pos:') + pkey
    // perDay[5] -> { am: {bet,win,winDeduct,has}, pm: {...} }
    const agg = {};
    const rowOrder = [];
    const blankCell = () => ({ bet: 0, win: 0, winDeduct: 0, has: false });
    for (let dayIdx = 0; dayIdx < 5; dayIdx++) {
        const ds = days[dayIdx].ds;
        for (const tt of ['မနက်ပိုင်း', 'ညနေပိုင်း']) {
        const isAM = tt === 'မနက်ပိုင်း';
        const recs = allRecs.filter((r) => r.session_date === ds && (r.session_timeType || '') === tt && !isDeadSessionRecord(r, liveSessionIds));
        const winNum = latestWinNum(allWins, ds, tt);
        for (const r of recs) {
            const isAkan = r.record_type === 'akan';
            const pkey = voucherPersonKey(r) || '(အမည် မရှိ)';
            const rk = (isAkan ? 'akan:' : 'pos:') + pkey;
            if (!agg[rk]) {
                agg[rk] = {
                    isAkan, label: voucherPersonLabel(pkey), pkey,
                    perDay: [0, 1, 2, 3, 4].map(() => ({ am: blankCell(), pm: blankCell() })),
                };
                rowOrder.push(rk);
            }
            const d = isAM ? agg[rk].perDay[dayIdx].am : agg[rk].perDay[dayIdx].pm;
            const amt = Number(r.amount) || 0;
            if (amt !== 0) d.has = true;
            d.bet += isAkan ? -amt : amt;
            if (winNum && String(r.number).padStart(2, '0') === winNum) {
                const ag0 = state.agents.find((a) => a.name === agg[rk].label);
                const payout = ag0 ? (Number(ag0.payout_rate) || 80) : 80;
                d.win += amt;
                d.winDeduct += amt * payout;
                d.has = true;
            }
        }
        } // end timeType loop
    } // end day loop

    if (!rowOrder.length) {
        box.innerHTML = '<div class="empty">ဒီအပတ် မှတ်တမ်း မရှိသေးပါ</div>';
        return;
    }

    // Compute nets; dayTotals[5] = {am, pm} nets
    const dayTotals = [0, 1, 2, 3, 4].map(() => ({ am: 0, pm: 0 }));
    let grandTotal = 0;
    const rows = rowOrder.map((rk) => {
        const e = agg[rk];
        const ag = state.agents.find((a) => a.name === e.label);
        const comm = ag ? (Number(ag.commission) || 0) : 0;
        const cells = []; // 10 cells: [day0am, day0pm, day1am, ...]
        let rowTotal = 0;
        for (let i = 0; i < 5; i++) {
            for (const k of ['am', 'pm']) {
                const d = e.perDay[i][k];
                if (!d.has) { cells.push(null); continue; }
                const commAmt = Math.round(d.bet * comm / 100);
                const net = e.isAkan ? d.bet - commAmt + d.winDeduct : d.bet - commAmt - d.winDeduct;
                cells.push({ bet: d.bet, win: d.win, net });
                rowTotal += net;
                dayTotals[i][k] += net;
            }
        }
        grandTotal += rowTotal;
        return { e, cells, rowTotal };
    });

    // apply manual overrides
    for (const r of rows) {
        const e = r.e;
        for (let di = 0; di < 5; di++) {
            for (const ampm of ['am', 'pm']) {
                const ci = di * 2 + (ampm === 'am' ? 0 : 1);
                const c = r.cells[ci];
                if (!c) continue;
                const key = `woverride_${state.weeklyMonday}_${e.pkey}_${days[di].ds}_${ampm}`;
                const ov = await getSetting(key, null);
                if (ov) {
                    const ag = state.agents.find((a) => a.name === e.label);
                    const comm = ag ? (Number(ag.commission) || 0) : 0;
                    const payout = ag ? (Number(ag.payout_rate) || 80) : 80;
                    const bet = Number(ov.bet) || 0;
                    const win = Number(ov.win) || 0;
                    const winDeduct = win * payout;
                    const commAmt = Math.round(bet * comm / 100);
                    const net = e.isAkan ? bet - commAmt + winDeduct : bet - commAmt - winDeduct;
                    dayTotals[di][ampm] += (net - c.net);
                    grandTotal += (net - c.net);
                    r.rowTotal += (net - c.net);
                    r.cells[ci] = { bet, win, net, overridden: true };
                }
            }
        }
    }

    // akan (red) rows always at the bottom
    rows.sort((a, b) => (a.e.isAkan ? 1 : 0) - (b.e.isAkan ? 1 : 0));

    const signMoney = (n) => {
        const v = Math.round(n * 10) / 10;
        const cls = v < 0 ? 'wneg' : (v > 0 ? 'wpos' : '');
        return `<span class="${cls}">${(v < 0 ? '−' : '+') + formatMoney(Math.abs(v))}</span>`;
    };
    const MM_DAY = ['တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ'];
    let html = '<table class="wtable"><tr><th>အမည်</th>';
    days.forEach((d, i) => {
        html += `<th>${MM_DAY[i]} နံနက်<br><span style="font-size:11px">${signMoney(dayTotals[i].am)}</span></th>`;
        html += `<th>${MM_DAY[i]} ညနေ<br><span style="font-size:11px">${signMoney(dayTotals[i].pm)}</span></th>`;
    });
    html += `<th>Total<br><span style="font-size:11px">${signMoney(grandTotal)}</span></th></tr>`;

    rows.forEach((r, ri) => {
        const nameHtml = (r.e.isAkan ? '⬆️ ' : '') + escHtml(r.e.label);
        const nameCell = r.e.isAkan
            ? `<td><span style="color:var(--red);font-weight:700">${nameHtml}</span></td>`
            : `<td><b>${nameHtml}</b></td>`;
        html += `<tr>${nameCell}`;
        r.cells.forEach((c, ci) => {
            const isAM = ci % 2 === 0;
            const dayIdx = Math.floor(ci / 2);
            const cellAttr = c ? ` data-wcell="${ri}:${dayIdx}:${isAM ? 'am' : 'pm'}" style="cursor:pointer"` : '';
            const ovMark = c && c.overridden ? ' ✏️' : '';
            html += c ? `<td${cellAttr}>${formatMoney(c.bet)} / ${formatMoney(c.win)}${ovMark}</td>` : '<td class="muted">-</td>';
        });
        html += `<td><b>${signMoney(r.rowTotal)}</b></td></tr>`;
    });
    html += '</table>';
    box.innerHTML = html;
    box.querySelectorAll('[data-wcell]').forEach((td) => {
        let lpTimer = null;
        const startLp = (e) => {
            lpTimer = setTimeout(() => {
                lpTimer = null;
                const [ri, di, ampm] = td.getAttribute('data-wcell').split(':');
                const rri = Number(ri), ddi = Number(di);
                const ci = ddi * 2 + (ampm === 'am' ? 0 : 1);
                openWeeklyCell(_weeklyRows[rri], _weeklyDays[ddi], ampm, _weeklyRows[rri].cells[ci]);
                if (e && e.preventDefault) e.preventDefault();
            }, 550);
        };
        const cancelLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
        td.addEventListener('touchstart', startLp, { passive: true });
        td.addEventListener('touchend', cancelLp);
        td.addEventListener('touchmove', cancelLp);
        td.addEventListener('mousedown', startLp);
        td.addEventListener('mouseup', cancelLp);
        td.addEventListener('mouseleave', cancelLp);
    });
    _weeklyRows = rows;
    _weeklyDays = days;
}

let _weeklyRows = [];
let _weeklyDays = [];

async function openWeeklyCell(row, day, ampm, cellData) {
    const e = row.e;
    const key = `woverride_${state.weeklyMonday}_${e.pkey}_${day.ds}_${ampm}`;
    const ov = await getSetting(key, null);
    const curBet = ov ? ov.bet : cellData.bet;
    const curWin = ov ? ov.win : cellData.win;
    let html = `<div style="font-weight:700;margin-bottom:8px">${escHtml(e.label)} (${ampm === 'am' ? 'နံနက်' : 'ညနေ'}) — ${escHtml(day.name)}</div>`;
    html += `<div style="margin-bottom:8px;color:var(--muted)">လက်ရှိ: ${formatMoney(curBet)} / ${formatMoney(curWin)}${ov ? ' (ပြင်ထားပြီး)' : ''}</div>`;
    html += `<div class="field"><label>ထိုးငွေ ပေါင်း ပြင်ရန်</label><input id="wcorrBet" type="number" inputmode="numeric" value="${curBet}"></div>`;
    html += `<div class="field"><label>ပေါက် ပြင်ရန်</label><input id="wcorrWin" type="number" inputmode="numeric" value="${curWin}"></div>`;
    html += `<button class="btn block green" id="wcorrSave">သိမ်းမည်</button>`;
    if (ov) html += `<button class="btn block" id="wcorrClear" style="margin-top:8px">မူလ အတိုင်း ပြန်ထား</button>`;
    $('wcellBody').innerHTML = html;
    openModal('modal-wcell');
    $('wcorrSave').addEventListener('click', async () => {
        const b = Number($('wcorrBet').value) || 0;
        const w = Number($('wcorrWin').value) || 0;
        await setSetting(key, { bet: b, win: w });
        closeModal('modal-wcell');
        renderWeekly();
        showToast('ပြင်ပြီးပြီ');
    });
    const clr = $('wcorrClear');
    if (clr) clr.addEventListener('click', async () => {
        await setSetting(key, null);
        closeModal('modal-wcell');
        renderWeekly();
        showToast('မူလ အတိုင်း ပြန်ထားပြီ');
    });
}
window.openWeeklyCell = openWeeklyCell;

/* ================= COPY TOTAL ================= */

async function copyTotal(sessionId) {
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    const agg = {};
    for (const r of recs) {
        const n = String(r.number).padStart(2, '0');
        const amt = Number(r.amount) || 0;
        agg[n] = (agg[n] || 0) + (r.record_type === 'akan' ? -amt : amt);
    }
    const lines = [];
    for (let i = 0; i < 100; i++) {
        const n = String(i).padStart(2, '0');
        if (agg[n]) lines.push(`${n} - ${formatMoney(agg[n])},`);
    }
    if (!lines.length) { showToast('ကူးစရာ မရှိပါ'); return; }
    const text = lines.join('\n');
    try {
        await navigator.clipboard.writeText(text);
        showToast(`📋 ${lines.length} ကွက် ကူးပြီးပြီ`);
    } catch (e) {
        openGeneric('📋 Copy Total', `<textarea class="field" style="width:100%;min-height:200px;background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:10px;font-family:monospace" readonly>${escHtml(text)}</textarea>`);
    }
}

/* ================= ကျန်ဂဏန်း (REMAINING DIGITS) ================= */

// Auto-delete lottery records older than 2 weeks (for Daily/Weekly history)
async function cleanupOldRecords() {
    try {
        const all = await db.getAll('lottery_records');
        const twoWeeksAgo = new Date();
        twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);
        for (const r of all) {
            let rDate = null;
            if (r.session_date) {
                // DD.MM.YYYY format
                const [d, m, y] = r.session_date.split('.').map(Number);
                rDate = new Date(y, m - 1, d);
            } else if (r.created) {
                rDate = new Date(r.created);
            }
            if (rDate && rDate < twoWeeksAgo) {
                await deleteRecord('lottery_records', r);
            }
        }
    } catch (e) { console.warn('cleanupOldRecords failed:', e.message); }
}

/**
 * One-time backfill: stamp date/timeType directly onto winning_numbers and
 * session_date/session_timeType onto lottery_records, so Daily/Weekly/ကျန်ဂဏန်း
 * keep working after their session is deleted. Uses the session when still
 * present, otherwise falls back to the record's own timestamps.
 * Local-only (no sync churn); idempotent.
 */
async function backfillDates() {
    const sessById = new Map((state.sessions || []).map((s) => [s.id, s]));
    const dateOf = (ts) => {
        if (!ts) return null;
        const d = new Date(ts);
        return isNaN(d.getTime()) ? null : dsOf(d);
    };
    // winning_numbers
    const wins = await db.getAll('winning_numbers');
    for (const w of wins) {
        if (w.date) continue;
        const sess = sessById.get(w.session);
        let d = sess ? sess.date : null;
        let tt = sess ? (sess.timeType || '') : '';
        if (!d) d = dateOf(w.created || w._updated);
        if (d) {
            w.date = d;
            if (!w.timeType) w.timeType = tt;
            await db.put('winning_numbers', w);
        }
    }
    // lottery_records missing session_date (old records)
    const recs = await db.getAll('lottery_records');
    for (const r of recs) {
        if (r.session_date) continue;
        const sess = sessById.get(r.session);
        let d = sess ? sess.date : null;
        let tt = sess ? (sess.timeType || '') : '';
        if (!d) d = dateOf(r.created || r._updated);
        if (d) {
            r.session_date = d;
            if (!r.session_timeType) r.session_timeType = tt;
            await db.put('lottery_records', r);
        }
    }
}

/**
 * Orphan predicate (Nov 4, complete-delete rule): a record is orphaned when
 * its r.session is truthy but no live session row has that id. Records with
 * a falsy r.session cannot be attributed and are NOT orphaned.
 */
function isDeadSessionRecord(r, liveIds) {
    return Boolean(r.session) && !liveIds.has(r.session);
}

/**
 * Orphan sweep (Nov 4): delete every orphaned lottery_records row (leftovers
 * of the old card-only delete, which kept records). Idempotent: re-runs find
 * zero. Toasts the deleted count only when > 0. NEVER touches
 * winning_numbers rows (Remaining Digits runs on them).
 */
async function sweepOrphanRecords() {
    const liveIds = new Set((state.sessions || []).map((s) => s.id));
    const recs = await db.getAll('lottery_records');
    let n = 0;
    for (const r of recs) {
        if (isDeadSessionRecord(r, liveIds)) {
            try { await db.del('lottery_records', r.id); n++; } catch (e) { /* ignore */ }
        }
    }
    if (n > 0) showToast('🗑️ ကျန်နေတဲ့ မှတ်တမ်း ' + n + ' ခု ဖျက်ပြီးပြီ');
    return n;
}

// Auto-delete winning numbers older than 10 weeks
async function cleanupOldWinnings() {
    try {
        const all = await db.getAll('winning_numbers');
        const tenWeeksAgo = new Date();
        tenWeeksAgo.setDate(tenWeeksAgo.getDate() - 70);
        const cutoff = tenWeeksAgo.getTime();
        for (const w of all) {
            let wTime = null;
            const wm = w.week_monday;
            if (wm) {
                // week_monday is DD.MM.YYYY (from formatDateStr); parse it correctly.
                const m = String(wm).match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
                if (m) {
                    wTime = new Date(parseInt(m[3]), parseInt(m[2]) - 1, parseInt(m[1])).getTime();
                } else {
                    // Fallback: try ISO YYYY-MM-DD
                    const t = Date.parse(wm);
                    if (!isNaN(t)) wTime = t;
                }
            } else if (w.created) {
                wTime = typeof w.created === 'number' ? w.created : Date.parse(w.created);
            }
            if (wTime && wTime < cutoff) {
                await deleteRecord('winning_numbers', w);
            }
        }
    } catch (e) { console.warn('cleanupOldWinnings failed:', e.message); }
}

async function openRemaining() {
    await cleanupOldWinnings();

    const all = await db.query('winning_numbers', 'by_tenant', state.tenantPbId);
    const local = await db.getAll('winning_numbers');
    const map = new Map();
    for (const w of all.concat(local)) if (!map.has(w.id)) map.set(w.id, w);
    const wins = Array.from(map.values());

    if (!wins.length) {
        openGeneric('🔢 ကျန်ဂဏန်း', '<div class="empty">ပေါက်သီး မှတ်တမ်း မရှိသေးပါ</div>');
        return;
    }

    // Group by date: prefer denormalized w.date (survives session deletion),
    // fall back to session lookup for very old records.
    const byDate = {};
    for (const w of wins) {
        const sess = state.sessions.find((s) => s.id === w.session);
        const dateKey = w.date || (sess && sess.date);
        if (!dateKey) continue;
        if (!byDate[dateKey]) byDate[dateKey] = { am: null, pm: null };
        const tt = w.timeType || (sess && sess.timeType) || '';
        const isAM = tt === 'မနက်ပိုင်း';
        const num = String(w.number).padStart(2, '0');
        if (isAM) byDate[dateKey].am = num;
        else byDate[dateKey].pm = num;
    }

    const sortedDates = Object.keys(byDate).sort((a, b) => {
        const [da, ma, ya] = a.split('.').map(Number);
        const [db, mb, yb] = b.split('.').map(Number);
        return new Date(yb, mb - 1, db) - new Date(ya, ma - 1, da);
    });

    if (!sortedDates.length) {
        openGeneric('🔢 ကျန်ဂဏန်း', '<div class="empty">ပေါက်သီး မှတ်တမ်း မရှိသေးပါ</div>');
        return;
    }

    const dayNames = ['တနင်္ဂနွေ', 'တနင်္လာ', 'အင်္ဂါ', 'ဗုဒ္ဓဟူး', 'ကြာသပတေး', 'သောကြာ', 'စနေ'];
    // Pho Oct 29 week-split: ကျန်ဂဏန်း = single digits missing from ONE
    // week's 5 days of winning numbers — never the 70-day window.
    // Top (coloured): last week's remainder; below: this week's remainder
    // (draws so far). Lines show ONLY the current week (Mon-Fri),
    // always; older weeks never appear as lines.
    // Mon-Fri ONLY, always: Sat/Sun never shown and never counted; a
    // weekday missing from a week is a holiday (no draw that day).
    const thisMon = mondayOf(new Date());
    const lastMon = new Date(thisMon.getFullYear(), thisMon.getMonth(), thisMon.getDate() - 7);
    const thisMonDs = dsOf(thisMon);
    const lastMonDs = dsOf(lastMon);
    const lastNums = [];
    const thisNums = [];
    for (const dateKey of Object.keys(byDate)) {
        const pd = parseSessionDate(dateKey);
        if (!pd) continue;
        const wd = pd.getDay();
        if (wd === 0 || wd === 6) continue; // Mon-Fri only
        const wk = dsOf(mondayOf(pd));
        const d = byDate[dateKey];
        const nums = [];
        if (d.am) nums.push(d.am);
        if (d.pm) nums.push(d.pm);
        if (wk === lastMonDs) lastNums.push(...nums);
        else if (wk === thisMonDs) thisNums.push(...nums);
    }
    const remLast = remainingDigits(lastNums);
    const remThis = remainingDigits(thisNums);
    const prevChipStyle = 'background:rgba(212,175,55,.18);border-color:#c9a227;color:#d4af37;';
    let html = `<div class="small muted" style="margin:6px 0">ယခင်အပတ်ကျန် (${remLast.length})</div>
        <div class="digit-chips">${remLast.map((d) => `<span class="dchip" style="${prevChipStyle}">${d}</span>`).join('')}</div>
        <div class="small muted" style="margin:10px 0 6px">ယခုအပတ်ကျန် (${remThis.length})</div>
        <div class="digit-chips">${remThis.map((d) => `<span class="dchip">${d}</span>`).join('')}</div>`;
    // Lines: current week only (newest first, as before). The header
    // names the week Mon-Fri; a missing weekday is a holiday.
    const thisFri = new Date(thisMon.getFullYear(), thisMon.getMonth(), thisMon.getDate() + 4);
    html += `<div class="small muted" style="margin:10px 0 2px">တပတ် ${thisMonDs} – ${dsOf(thisFri)}</div>`;
    let thisWeekLines = 0;
    for (const dateKey of sortedDates) {
        const d = byDate[dateKey];
        if (!d.am && !d.pm) continue;
        const pd = parseSessionDate(dateKey);
        if (pd && (pd.getDay() === 0 || pd.getDay() === 6)) continue; // Mon-Fri only
        const wk = pd ? dsOf(mondayOf(pd)) : null;
        if (wk !== thisMonDs) continue;
        const [dd, mm, yy] = dateKey.split('.').map(Number);
        const dayName = dayNames[new Date(yy, mm - 1, dd).getDay()];
        html += `<div class="dayline">${dayName} Am ${d.am || '--'} Pm ${d.pm || '--'}</div>`;
        thisWeekLines++;
    }
    if (!thisWeekLines) html += `<div class="small muted">ဒီအပတ် ပေါက်သီး မရှိသေးပါ</div>`;

    openGeneric('🔢 ကျန်ဂဏန်း', `<div class="digit-week card">${html}</div>`);
}

/* ================= ⚖️ ကြီးငယ် (BIG / SMALL) ================= */

async function openBigSmall(sessionId) {
    window._bsSessionId = sessionId;
    const s = state.sessions.find((x) => x.id === sessionId);
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    // per-person (including akan bookies), first-appearance order — same as vouchers
    const order = [];
    const seen = {};
    recs.forEach((r) => {
        const k = voucherPersonKey(r);
        if (!seen[k]) { seen[k] = 1; order.push(k); }
    });
    const label = escHtml(s ? sessionLabel(s) : '');
    // v88 (Pho Dec 17 19:58 marked screenshot): top block removed —
    // no date line, no လူရွေးရန်, no အားလုံး/person dropdown. Full-screen
    // panes; computation is always အားလုံး (bettors − akan). Per-person
    // branch below kept harmless but has no UI selector anymore.
    openGeneric('⚖️ ကြီးငယ်', `<div id="bigsmallList" class="bs-full"></div>`, 'bs-fullscreen');
    let bsRows = [];
    let bsPerson = 'အားလုံး';
    let bsSplit = null; // v87 All view halves {limit, ledger:[{n,a}], over:[{n,a}]}
    // v97 (Pho Dec 17 23:04 "လည်ဂျာကိုလဲကြီးငယ်ပဲစီပေးပါ"): BOTH panes
    // ကြီးငယ် (amount descending, ties number ascending), skip zero.
    // Limit = 0 keeps his 22:02 canon: လည်ဂျာ ONLY စဆုံး အစဉ်လိုက်
    // (sequential 00-99 complete, no skipping); အကျွံ descending skip zero.
    const bsOrdered = (list, which, limit) => {
        if (which === 'ledger' && !limit) return list;
        return list.filter((r) => r.a !== 0)
            .slice().sort((x, y) => (y.a - x.a) || (x.n < y.n ? -1 : 1));
    };
    const renderBigSmall = (keepInput) => {
        const sel = '__all'; // v88: no person selector — always အားလုံး
        // v50: အားလုံး = ledger remaining (bettors − akan deducted), same
        // netting as calcOverlimit — already-hedged amounts must not show
        // again or they get hedged twice (Pho Dec 11). Per-person = stake as-is.
        const isAll = sel === '__all';
        const prs = isAll ? recs : recs.filter((r) => voucherPersonKey(r) === sel);
        // aggregate per number, sort big -> small
        const agg = {};
        for (const r of prs) {
            const n = String(r.number).padStart(2, '0');
            const amt = Number(r.amount) || 0;
            agg[n] = (agg[n] || 0) + (isAll && r.record_type === 'akan' ? -amt : amt);
        }
        const rows = Object.keys(agg)
            .filter((n) => agg[n] !== 0)
            .map((n) => ({ n, a: agg[n] }))
            .sort((x, y) => y.a - x.a); // by AMOUNT desc: largest to smallest
        bsRows = rows;
        bsPerson = isAll ? 'အားလုံး' : voucherPersonLabel(sel);
        if (isAll) {
            // v87 (Pho Dec 17 19:22 screenshot): ကြီးငယ် split in 2 halves —
            // left လည်ဂျာ = kept in ledger up to Limit, right အကျွံ = excess
            // over Limit. Same net as calcOverlimit (bettors − akan deducted);
            // ledger + over = net per number. Limit/break is the same number.
            const limit = sessionLimit(s);
            const ledger = [], over = [];
            for (let i = 0; i < 100; i++) {
                const n = String(i).padStart(2, '0');
                const net = agg[n] || 0;
                const kept = net > limit ? limit : net; // negative net stays in ledger
                const excess = net > limit ? net - limit : 0;
                ledger.push({ n, a: kept });
                over.push({ n, a: excess });
            }
            bsSplit = { limit, ledger, over };
            const half = (cls, title, list, act) => {
                const shown = list.filter((r) => r.a !== 0);
                const total = shown.reduce((x, r) => x + r.a, 0);
                // Pho Dec 17 19:24: အကွက်ရေ = တက်ငွေစုစုပေါင်း ÷ Limit
                // (not a row count). 1 decimal, same as ledger အကွက် box.
                const boxes = limit ? (total / limit).toFixed(1) : '0';
                return '<div class="bs-half ' + cls + '">' +
                    '<div class="bs-half-head">' + title + '</div>' +
                    '<div class="bs-scroll"><table><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr>' +
                    bsOrdered(list, act, limit).map((r) => '<tr><td>' + r.n + '</td><td class="bs-amt">' +
                        (r.a !== 0 ? formatMoney(r.a) : '') + '</td></tr>').join('') +
                    '</table></div>' +
                    '<div class="bs-foot"><div class="bs-total">' +
                    '<div class="bs-trow"><span>TOTAL</span><span>' + formatMoney(total) + '</span></div>' +
                    // v92 (Pho Dec 17 20:52): အကျွံ/အကန် pane has no အကွက်ရေ row
                    // (မလိုလို) — TOTAL + buttons only. လည်ဂျာ keeps it.
                    (act === 'over' ? '' :
                    '<div class="bs-trow"><span>အကွက်ရေ</span><span>' + boxes + ' ကွက်</span></div>') +
                    '</div>' +
                    '<div class="bs-actions">' +
                    '<button type="button" data-bsact="copy-' + act + '">Copy</button>' +
                    // v97 amend (Pho Dec 17 23:06): အကန် pane Share label = တင်
                    '<button type="button" data-bsact="share-' + act + '">' + (act === 'over' ? 'တင်' : 'Share') + '</button>' +
                    (act === 'over' ? '<button type="button" class="bs-deduct" data-bsact="deduct-over">နှုတ်</button>' : '') +
                    '</div></div></div>';
            };
            // v91 amend (Pho Dec 17 20:39-20:40): Limit box INSIDE the
            // ကြီးငယ် panel, ledger sumbox style, type the number directly
            // (no pencil/dialog text).
            // v98 (Pho Dec 17 23:15): LIVE per keystroke — every digit
            // typed/deleted applies + saves at once, panes re-split
            // immediately, no Enter/Save. Re-render touches ONLY the
            // panes (.bs-split), never the input, so focus/cursor stay.
            const splitHtml = half('ledger', 'လည်ဂျာ', ledger, 'ledger') +
                half('over', 'အကျွံ', over, 'over');
            const splitEl = keepInput ? document.querySelector('#bigsmallList .bs-split') : null;
            if (splitEl && $('bsLimitInput')) {
                splitEl.innerHTML = splitHtml;
                return;
            }
            $('bigsmallList').innerHTML =
                '<div class="bs-panel">' +
                '<label class="bs-limit-box"><span>Limit</span>' +
                '<input id="bsLimitInput" type="number" inputmode="numeric" min="0" autocomplete="off" value="' + limit + '"></label>' +
                '<div class="bs-split">' + splitHtml + '</div></div>';
            const bsLim = $('bsLimitInput');
            if (bsLim) {
                bsLim.addEventListener('input', () => {
                    applyAppLimitLive(bsLim.value); // blank = 0, partial applies
                    renderBigSmall(true); // panes only — cursor stays put
                });
                bsLim.addEventListener('keydown', (e) => { if (e.key === 'Enter') bsLim.blur(); });
                bsLim.addEventListener('blur', () => {
                    flushLimitMirror();
                    if (String(bsLim.value).trim() === '') bsLim.value = '0';
                });
            }
            return;
        }
        bsSplit = null;
        $('bigsmallList').innerHTML = (rows.length
            ? rows.map((r) =>
                `<div class="voucher-row"><span class="v-no">${r.n}</span><span class="v-amt">${formatMoney(r.a)}</span></div>`).join('')
            : '<div class="muted small">စာရင်း မရှိသေးပါ</div>') +
            '<div class="over-btnrow" style="margin:10px 0 0">' +
            '<button class="btn gold" id="bigsmallCopy" type="button">Copy</button>' +
            '<button class="btn gold" id="bigsmallShare" type="button">Share</button></div>';
        wireBsCopyShare();
    };
    // v56 (Pho Dec 12): Copy/Share the shown list as-is (per-person = stake).
    const bsText = () => [label ? (s ? sessionLabel(s) : '') : '', bsPerson]
        .filter(Boolean)
        .concat(bsRows.map((r) => r.n + ' = ' + r.a)).join('\n');
    function wireBsCopyShare() {
        on('bigsmallCopy', 'click', async () => {
            if (!bsRows.length) { showToast('စာရင်း မရှိသေးပါ'); return; }
            const ok = await copyTextHelper(bsText());
            showToast(ok ? '✅ ကြီးငယ် ကူးပြီးပြီ' : '❌ ကူးမရပါ');
        });
        on('bigsmallShare', 'click', async () => {
            if (!bsRows.length) { showToast('စာရင်း မရှိသေးပါ'); return; }
            await shareTextBest(bsText(), '⚖️ ကြီးငယ်');
        });
    }
    // v97 (Pho Dec 17 23:04): per-half Copy/Share only — Print removed both panes.
    const bsHalfText = (which) => {
        if (!bsSplit) return '';
        const list = bsOrdered(bsSplit[which], which, bsSplit.limit);
        const total = bsSplit[which].filter((r) => r.a !== 0).reduce((x, r) => x + r.a, 0);
        return [s ? sessionLabel(s) : '', (which === 'ledger' ? 'လည်ဂျာ' : 'အကျွံ') + ' · Limit ' + bsSplit.limit]
            .filter(Boolean)
            .concat(list.map((r) => r.n + ' = ' + r.a))
            // v92: share/copy text matches screen — အကျွံ has no အကွက်ရေ line.
            .concat(which === 'over' ? ['TOTAL ' + total]
                : ['TOTAL ' + total, 'အကွက်ရေ ' + (bsSplit.limit ? (total / bsSplit.limit).toFixed(1) : '0')]).join('\n');
    };
    on('bigsmallList', 'click', async (e) => {
        const btn = e && e.target && typeof e.target.closest === 'function'
            ? e.target.closest('[data-bsact]') : null;
        if (!btn || !bsSplit) return;
        const [act, which] = btn.getAttribute('data-bsact').split('-');
        if (act === 'deduct') {
            // v88 (Pho Dec 17 19:59) + v91 amend (20:42): အကျွံ pane နှုတ်.
            // Native prompt() name-typing replaced — Pho: "ဒီဟာလူ
            // အကန်ဒိုင်ကရွေးမရ" (cannot SELECT the akan dealer). In-app
            // picker panel: akan people orange, tap to select, then in-app
            // confirm (TOTAL/count). No native prompt/alert in this flow.
            // Deduct semantics unchanged: stage akan rows, confirmOverDeduct
            // fresh-recomputes + caps, saveAkanEntries (session-lock guard).
            if (btn.disabled) return;
            btn.disabled = true;
            try {
                const { over } = await calcOverlimit(sessionId);
                if (!over.length) { showToast('အကျွံ မရှိပါ — နှုတ်စရာ မရှိ'); return; }
                const total = over.reduce((x, o) => x + o.excess, 0);
                // akan names: registered အကန်ဒိုင် persons + prior akan
                // record names + over-screen picker options (same sources
                // as renderAkanBookieOptions), A-B-C, orange rows.
                const seen = new Set(); const names = [];
                const addName = (k) => { k = (k || '').trim(); if (k && !seen.has(k)) { seen.add(k); names.push(k); } };
                (state.agents || []).forEach((a) => { if ((a.person_type || 'agent') === 'akan') addName(a.name); });
                recs.forEach((r) => { if (r.record_type === 'akan') addName(r.player_name || r.agent_name); });
                const selEl = $('overBookieSelect');
                if (selEl) Array.from(selEl.options || []).forEach((o) => addName(o.value));
                names.sort(nameCmp);
                const panel = $('bigsmallList') && $('bigsmallList').querySelector('.bs-panel');
                if (!panel) return;
                const oldPick = panel.querySelector('.bs-picker');
                if (oldPick) oldPick.remove();
                const pick = document.createElement('div');
                pick.className = 'bs-picker';
                pick.innerHTML = '<div class="bs-picker-card">' +
                    '<div class="bs-picker-title">အကန်ဒိုင် ရွေးပါ</div>' +
                    '<div class="bs-picker-sub">အကျွံ ' + over.length + ' ကွက် · TOTAL ' + formatMoney(total) + '</div>' +
                    (names.length
                        ? '<div class="bs-picker-list">' + names.map((k) =>
                            '<button type="button" class="bs-picker-row" data-bsbookie="' + escHtml(k) + '">' + escHtml(k) + ' <span>(အကန်)</span></button>').join('') + '</div>'
                        : '<div class="bs-picker-empty">အကန်ဒိုင် မရှိသေးပါ — လူစာရင်းမှာ အကန်ဒိုင် အရင် ထည့်ပါ</div>') +
                    '<button type="button" class="bs-picker-cancel" data-bspick="cancel">✕ ပိတ်မည်</button></div>';
                panel.appendChild(pick);
                pick.addEventListener('click', async (ev) => {
                    const t = ev.target;
                    if (t === pick || (t.closest && t.closest('[data-bspick="cancel"]'))) { pick.remove(); return; }
                    const row = t.closest ? t.closest('[data-bsbookie]') : null;
                    if (row) {
                        const bookie = row.getAttribute('data-bsbookie');
                        pick.querySelector('.bs-picker-card').innerHTML =
                            '<div class="bs-picker-title">' + escHtml(bookie) + ' ဆီ နှုတ်မလား?</div>' +
                            '<div class="bs-picker-sub">အကျွံ ' + over.length + ' ကွက် · TOTAL ' + formatMoney(total) + '</div>' +
                            '<div class="bs-picker-btns">' +
                            '<button type="button" class="bs-picker-yes" data-bspick="yes">✅ နှုတ်မယ်</button>' +
                            '<button type="button" class="bs-picker-no" data-bspick="cancel">✕ မနှုတ်ဘူး</button></div>';
                        pick.querySelector('[data-bspick="yes"]').addEventListener('click', async (e2) => {
                            e2.currentTarget.disabled = true;
                            pick.remove();
                            over.forEach((o) => addAkanUnique(bookie, o.number, o.excess));
                            const items = akanPending.filter((en) =>
                                (en.player_name || '') === bookie &&
                                over.some((o) => String(o.number).padStart(2, '0') === String(en.number).padStart(2, '0') &&
                                    (Number(o.excess) || 0) === (Number(en.amount) || 0)));
                            if (!items.length) { showToast('အကျွံ မရှိပါ'); return; }
                            overConfirm = { sessionId, bookie, items, total: items.reduce((x, en) => x + (Number(en.amount) || 0), 0) };
                            await confirmOverDeduct();
                            await openBigSmall(sessionId); // refresh: over empties, ledger stays
                        });
                    }
                });
            } finally { btn.disabled = false; }
            return;
        }
        const text = bsHalfText(which);
        if (!text) { showToast('စာရင်း မရှိသေးပါ'); return; }
        if (act === 'copy') {
            const ok = await copyTextHelper(text);
            showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
        } else if (act === 'share') await shareTextBest(text, which === 'over' ? 'အကျွံ' : 'လည်ဂျာ'); // v88: အကျွံ Share = over-only list for Viber
    });
    renderBigSmall();
}

/* ================= 🚫 ဒိုင်ပိတ်ဂဏန်း (BLOCKED NUMBERS) ================= */

function blockedKey(sessionId) { return 'v2_blocked_' + sessionId; }

function getBlocked(sessionId) {
    try {
        const raw = localStorage.getItem(blockedKey(sessionId));
        const arr = raw ? JSON.parse(raw) : [];
        if (Array.isArray(arr) && arr.length) return arr.filter((n) => /^\d{2}$/.test(n));
    } catch (e) {}
    // fallback to PocketBase-synced field
    try {
        const s = state.sessions.find((x) => x.id === sessionId);
        if (s && s.blocked_numbers) {
            const arr2 = JSON.parse(s.blocked_numbers);
            if (Array.isArray(arr2)) return arr2.filter((n) => /^\d{2}$/.test(n));
        }
    } catch (e) {}
    return [];
}

async function setBlocked(sessionId, arr) {
    const clean = Array.from(new Set(arr.map((n) => String(n).padStart(2, '0'))))
        .filter((n) => /^\d{2}$/.test(n)).sort();
    localStorage.setItem(blockedKey(sessionId), JSON.stringify(clean));
    // sync to PocketBase so Agent can also block
    const s = state.sessions.find((x) => x.id === sessionId);
    if (s) {
        s.blocked_numbers = JSON.stringify(clean);
        s._updated = Date.now();
        try { await updateRecord('sessions', s); } catch (e) { console.warn('blocked sync failed', e); }
    }
    return clean;
}

function openBlocked(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    const list = getBlocked(sessionId);
    const chips = list.length
        ? list.map((n) => `<span class="dchip" data-blocked="${n}">${n} <b data-unblock="${n}" style="cursor:pointer;color:var(--red)">×</b></span>`).join('')
        : '<div class="muted small">ပိတ်ထားတဲ့ ဂဏန်း မရှိသေးပါ</div>';
    const html = `
        <div class="muted small" style="margin-bottom:8px">${escHtml(s ? sessionLabel(s) : '')} · ဒိုင်က မရောင်းဘူးဆိုပြီး ပိတ်ထားတဲ့ ဂဏန်းများ</div>
        <div class="row" style="margin-bottom:10px">
            <input id="blockedInput" class="field" type="text" inputmode="numeric" maxlength="2"
                placeholder="ဂဏန်း ၂ လုံး" style="flex:1;min-width:0">
            <button class="btn small" id="blockedAdd">+ ထည့်မယ်</button>
        </div>
        <div class="digit-chips" id="blockedChips">${chips}</div>
        <div class="row" style="margin-top:10px">
            <button class="btn small gray" id="blockedCopy">📋 ကူးရန်</button>
        </div>`;
    openGeneric('🚫 ဒိုင်ပိတ်ဂဏန်း', html);

    const refresh = () => {
        const cur = getBlocked(sessionId);
        $('blockedChips').innerHTML = cur.length
            ? cur.map((n) => `<span class="dchip">${n} <b data-unblock="${n}" style="cursor:pointer;color:var(--red)">×</b></span>`).join('')
            : '<div class="muted small">ပိတ်ထားတဲ့ ဂဏန်း မရှိသေးပါ</div>';
        bindUnblock();
    };
    const bindUnblock = () => {
        $('blockedChips').querySelectorAll('[data-unblock]').forEach((b) => {
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                const cur = getBlocked(sessionId).filter((n) => n !== b.dataset.unblock);
                setBlocked(sessionId, cur);
                refresh();
                showToast('🗑️ ဖြုတ်ပြီးပြီ');
            });
        });
    };
    const addNum = () => {
        const v = $('blockedInput').value.replace(/\D/g, '').slice(-2).padStart(2, '0');
        if (!/^\d{2}$/.test(v)) { showToast('ဂဏန်း ၂ လုံး ထည့်ပါ'); return; }
        const cur = getBlocked(sessionId);
        if (cur.includes(v)) { showToast('ထည့်ပြီးသား ဖြစ်နေပါတယ်'); return; }
        setBlocked(sessionId, cur.concat([v]));
        $('blockedInput').value = '';
        refresh();
        showToast(`🚫 ${v} ပိတ်ပြီးပြီ`);
    };
    $('blockedAdd').addEventListener('click', addNum);
    $('blockedInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addNum(); });
    $('blockedCopy').addEventListener('click', async () => {
        const cur = getBlocked(sessionId);
        if (!cur.length) { showToast('ကူးစရာ မရှိပါ'); return; }
        try {
            await navigator.clipboard.writeText(cur.join(' '));
            showToast(`📋 ${cur.length} ကွက် ကူးပြီးပြီ`);
        } catch (e) { showToast(cur.join(' ')); }
    });
    bindUnblock();
}

/* ================= 💰 ALL Total ================= */

async function openAllTotal(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    const wins = await _getWins(sessionId);
    const _nw = newestWinRow(wins);
    const winNum = _nw ? String(_nw.number).padStart(2, '0') : null;

    // per-person: incoming and akan, grouped by voucherPersonKey (agent grouped)
    // Akan amounts are SUBTRACTED (Pho pays out to hedge bookies)
    const per = {};
    let tBet = 0, tWin = 0;
    for (const r of recs) {
        const isAkan = r.record_type === 'akan';
        const pkey = voucherPersonKey(r) || '(အမည် မရှိ)';
        if (!per[pkey]) per[pkey] = { bet: 0, win: 0, isAkan };
        const amt = Number(r.amount) || 0;
        const signedAmt = isAkan ? -amt : amt;
        per[pkey].bet += signedAmt;
        tBet += signedAmt;
        if (winNum && String(r.number).padStart(2, '0') === winNum) {
            per[pkey].win += signedAmt;
            tWin += signedAmt;
        }
    }
    let rows = '';
    for (const [name, v] of Object.entries(per)) {
        rows += `<tr><td>${v.isAkan ? '⬆️ ' : ''}${escHtml(voucherPersonLabel(name))}</td><td>${formatMoney(v.bet)}</td><td>${formatMoney(v.win)}</td></tr>`;
    }
    const html = `
        <div class="muted small" style="margin-bottom:8px">${escHtml(s ? sessionLabel(s) : '')}
        ${winNum ? ` · 🏆 ပေါက်သီး <b style="color:var(--green)">${winNum}</b>` : ' · ပေါက်သီး မထည့်ရသေး'}</div>
        <table class="data">
            <tr><th>တက်ငွေ စုစုပေါင်း</th><td style="font-weight:700">${formatMoney(tBet)}</td></tr>
            <tr><th>အပေါက် စုစုပေါင်း</th><td style="font-weight:700">${formatMoney(tWin)}</td></tr>
        </table>
        <details style="margin-top:10px">
            <summary style="cursor:pointer;font-weight:700;padding:6px 0">👤 တဦးချင်း ▼</summary>
            <table class="data" style="margin-top:6px">
                <tr><th>အမည်</th><th>တက်ငွေ</th><th>အပေါက်</th></tr>
                ${rows || '<tr><td colspan="3" class="muted">စာရင်း မရှိပါ</td></tr>'}
            </table>
        </details>
        <div class="row" style="margin-top:10px">
            <button class="btn small gray" id="allTotalCopy">📋 ကူးရန်</button>
        </div>`;
    openGeneric('💰 ALL Total', html);
    $('allTotalCopy').addEventListener('click', async () => {
        const text = `တက်ငွေ စုစုပေါင်း: ${formatMoney(tBet)}\nအပေါက် စုစုပေါင်း: ${formatMoney(tWin)}`;
        try {
            await navigator.clipboard.writeText(text);
            showToast('📋 ကူးပြီးပြီ');
        } catch (e) { showToast('ကူးမရပါ'); }
    });
}

/* ================= 🧾 ဘောက်ချာများ (VOUCHERS) ================= */

/** Session records in saved order (never re-sorted beyond entry order). */
async function sessionRecordsOrdered(sessionId) {
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    return recs.slice().sort((a, b) =>
        (a.created || a._updated || 0) - (b.created || b._updated || 0));
}

function voucherPersonKey(r) {
    // Pho Oct 18: group by person_id when present (same-name persons stay separate).
    if (r.person_id) return 'id:' + r.person_id;
    // Agent-synced: group under agent_name only (hide individual player names in Master)
    if (r.agent_name && r.player_name && r.agent_name !== r.player_name) return r.agent_name;
    return r.player_name || r.agent_name || '';
}
function voucherPersonLabel(k) {
    // Pho Oct 18: 'id:xxx' keys resolve to the agent's name for display.
    if (k && k.startsWith('id:')) {
        const a = (state.agents || []).find((x) => x.id === k.slice(3));
        return (a && a.name) || 'ကိုယ်တိုင်';
    }
    return k || 'ကိုယ်တိုင်';
}

function fillSessionSelect(sel, selectedId) {
    sel.innerHTML = state.sessions.map((s) =>
        `<option value="${escHtml(s.id)}"${s.id === selectedId ? ' selected' : ''}>${escHtml(sessionLabel(s))}</option>`
    ).join('');
}

// v33: which voucher-person keys are akan (set by renderVouchers) — drives the
// orange tint of the voucher person select; renderVoucherContent re-applies it
// on every pick change. Only renderVouchers writes it.
let voucherAkanKeys = {};

/* v87 (Pho Dec 17 19:18): voucher nav in 3 steps, no dropdown, not all
   expanded at once — person cards (တက်ငွေ/ကော်/ကျန်ငွေ/ဘောက်ချာအရွက်ရေ)
   -> tap person = NO list -> tap NO = current voucher detail.
   Commission = that person's own % setting; ကျန်ငွေ = တက်ငွေ − ကော်
   (mockup canon). Akan orange + bottom, same order as before. */
let voucherNav = { person: null, batch: null }; // batch = index into person's batches

function voucherCommissionPct(key, label) {
    let ag = null;
    if (key && key.startsWith('id:')) ag = (state.agents || []).find((a) => a.id === key.slice(3));
    if (!ag) ag = (state.agents || []).find((a) => a.name === label);
    return ag ? (Number(ag.commission) || 0) : 0;
}

async function renderVouchers() {
    // v91 (Pho Dec 17 20:34): session already chosen in header picker —
    // vouchers always follow it, no second day/date selector.
    const sid = state.activeSessionId;
    if (sid !== state.voucherSessionId) voucherNav = { person: null, batch: null };
    state.voucherSessionId = sid;
    if (!sid) {
        $('voucherContent').innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>';
        state.lastVoucherText = '';
        return;
    }
    await renderVoucherContent();
}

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
        // Inline win colour (offline style.css has no .vx-chip.win rule and
        // its pin stays untouched, so no new stylesheet dependency).
        const winStyle = winNums.has(ns) ? ';color:#f5c542;font-weight:700' : '';
        // v96 (Pho Dec 17 22:47): tap an expanded number = delete that
        // one line only (confirm first, closed session blocked).
        return '<span class="vx-chip" data-vx-rid="' + escHtml(r.id) + '" onclick="deleteOneVoucherNumber(\'' + r.id + '\')" title="ထိ၍ ဒီတကြောင်းပဲ ဖျက်" style="display:block;cursor:pointer' + winStyle + '">' + ns + '&nbsp;&nbsp;&nbsp;&nbsp;-&nbsp;&nbsp;&nbsp;&nbsp;' + formatMoney(r.amount) + '</span>';
    }).join('');
    return '<tr class="vx-row" hidden><td colspan="2" style="padding-bottom:12px"><div class="vx-grid" style="display:block">' + lines + '</div></td></tr>';
}

async function renderVoucherContent() {
    const sid = state.activeSessionId; // v91: header session only
    state.voucherSessionId = sid;
    const box = $('voucherContent');
    state.voucherBatchTexts = [];
    if (!sid) { box.innerHTML = ''; state.lastVoucherText = ''; return; }

    let recs = await sessionRecordsOrdered(sid);
    if (!recs.length) {
        box.innerHTML = '<div class="empty">စာရင်း မရှိသေးပါ</div>';
        state.lastVoucherText = '';
        return;
    }

    // Winning numbers for yellow highlight
    const wins = await _getWins(sid);
    // Pho Nov 23 rule: NEWEST only — highlight just the newest number.
    const _nw = newestWinRow(wins);
    const winNums = _nw ? new Set([String(_nw.number).padStart(2, '0')]) : new Set();

    // Group: player (first-appearance order) → batch (first-appearance order) → entry order
    const playerOrder = [];
    const byPlayer = {};
    recs.forEach((r) => {
        const k = voucherPersonKey(r);
        if (!byPlayer[k]) { byPlayer[k] = []; playerOrder.push(k); }
        byPlayer[k].push(r);
    });

    const players = playerOrder.map((k) => {
        const pRecs = byPlayer[k];
        const batchOrder = [];
        const byBatch = {};
        pRecs.forEach((r) => {
            const b = (r.batch_no === undefined || r.batch_no === null) ? '__none__' : String(r.batch_no);
            if (!byBatch[b]) { byBatch[b] = []; batchOrder.push(b); }
            byBatch[b].push(r);
        });
        const batches = batchOrder.map((b, i) => {
            // Pho: NO dedup — duplicates are legitimate and must all show
            const items = byBatch[b];
            return { label: 'NO ' + (i + 1), items };
        });
        const isAkan = pRecs.length > 0 && pRecs.every((r) => r.record_type === 'akan');
        return { key: k, label: voucherPersonLabel(k), batches, isAkan };
    });

    // v87 nav level 1: person cards. Bettors A-Z first, akan orange last.
    const byLabel = (a, b) => nameCmp(a.label, b.label);
    const sortedPlayers = players.filter((p) => !p.isAkan).sort(byLabel)
        .concat(players.filter((p) => p.isAkan).sort(byLabel));
    voucherAkanKeys = {};
    players.forEach((p) => { if (p.isAkan) voucherAkanKeys[p.key] = true; });
    const cur = sortedPlayers.find((p) => p.key === voucherNav.person) || null;
    if (!cur) {
        voucherNav = { person: null, batch: null };
        box.innerHTML = sortedPlayers.map((p) => {
            const total = p.batches.reduce((sum, b) => sum + b.items.reduce((x, r) => x + (Number(r.amount) || 0), 0), 0);
            const pct = voucherCommissionPct(p.key, p.label);
            const comm = Math.round(total * pct / 100);
            return '<button type="button" class="vnav-card" data-vnav-person="' + escHtml(p.key) + '">' +
                '<span class="vnav-head"><span class="vnav-name' + (p.isAkan ? ' akan' : '') + '">' +
                (p.isAkan ? '⬆️ ' : '') + escHtml(p.label) + (p.isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</span>' +
                '<span class="vnav-count">ဘောက်ချာ ' + p.batches.length + ' စောင်</span></span>' +
                '<span class="vnav-nums">' +
                '<div class="vnav-num stake"><small>တက်ငွေ</small><b>' + formatMoney(total) + '</b></div>' +
                '<div class="vnav-num comm"><small>ကော် ' + pct + '%</small><b>' + formatMoney(comm) + '</b></div>' +
                '<div class="vnav-num remain"><small>ကျန်ငွေ</small><b>' + formatMoney(total - comm) + '</b></div>' +
                '</span></button>';
        }).join('');
        state.lastVoucherText = '';
        return;
    }
    // v87 nav level 2: this person's NO list only.
    if (voucherNav.batch === null || !cur.batches[voucherNav.batch]) {
        voucherNav.batch = null;
        box.innerHTML = '<button type="button" class="vnav-back" data-vnav-back="people">‹ လူစာရင်း</button>' +
            '<div class="v-player-name' + (cur.isAkan ? ' akan' : '') + '">' + (cur.isAkan ? '⬆️ ' : '') + escHtml(cur.label) + '</div>' +
            cur.batches.map((b, i) => {
                const bTotal = b.items.reduce((x, r) => x + (Number(r.amount) || 0), 0);
                return '<button type="button" class="vnav-no" data-vnav-batch="' + i + '"><b>' + escHtml(b.label) + '</b>' +
                    '<small>' + b.items.length + ' ကွက်</small><span>' + formatMoney(bTotal) + '</span></button>';
            }).join('');
        state.lastVoucherText = '';
        return;
    }
    // v87 nav level 3: current voucher detail, one batch only (existing HTML below).
    const detailPlayers = [{ key: cur.key, label: cur.label, isAkan: cur.isAkan, batches: [cur.batches[voucherNav.batch]] }];
    let vBatchIdx = 0; // v27 — per-batch index for the Total-row action buttons
    let html = '<button type="button" class="vnav-back" data-vnav-back="batches">‹ ' + escHtml(cur.label) + ' ဘောက်ချာများ</button>';
    detailPlayers.forEach((p) => {
        html += '<div class="v-player-block"><div class="v-player-name">' +
            (p.isAkan ? '⬆️ ' : '') + escHtml(p.label) +
            (p.isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</div>';
        p.batches.forEach((b) => {
            const bidx = vBatchIdx++;
            state.voucherBatchTexts.push(voucherBatchText(p, b));
            const bTotal = b.items.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            // Group by formula_text for compact display (e.g. "အပူး 500" (10) 5000);
            // records without a formula show as single rows.
            const byFormula = {};
            const formulaOrder = [];
            b.items.forEach((r) => {
                const ft = (r.formula_text || '').trim();
                const key = ft || `__single__${r.id}`;
                if (!byFormula[key]) { byFormula[key] = []; formulaOrder.push(key); }
                byFormula[key].push(r);
            });
            const rowsHtml = formulaOrder.map((key) => {
                const grp = sortVoucherGroup(byFormula[key], (byFormula[key][0].formula_text || '').trim());
                if (grp.length > 1) {
                    const ft = (grp[0].formula_text || '').trim();
                    const cnt = grp.length;
                    const total = grp.reduce((s, r) => s + (Number(r.amount) || 0), 0);
                    const ids = grp.map((r) => r.id).join(',');
                    return '<tr data-rids="' + escHtml(ids) + '" style="user-select:none;-webkit-user-select:none;"><td>' + escHtml(ft) + '</td>' +
                        '<td>(' + cnt + ') ' + formatMoney(total) + '</td></tr>' + voucherExpandRow(grp, winNums);
                } else {
                    const r = grp[0];
                    const numStr = String(r.number).padStart(2, '0');
                    const isWin = winNums.has(numStr);
                    return '<tr data-rid="' + escHtml(r.id) + '"' + (isWin ? ' class="win-row"' : '') + '><td' + (isWin ? ' class="win-cell"' : '') + '>' +
                        escHtml(numStr) + '</td>' +
                        '<td' + (isWin ? ' class="win-cell"' : '') + '>' + formatMoney(r.amount) + '</td></tr>';
                }
            }).join('');
            // v29 (Pho Dec 9 13:57, 3D screenshot model): header "NO n" + "Copy"
            // TEXT button (gold pill, right); Total row left = Share + Print
            // icons ONLY (no text, no Copy); right = "Total {amount}".
            html += '<div class="v-batch"><div class="v-batch-no"><span>' + escHtml(b.label) + '</span>' +
                '<button type="button" class="v-batch-copy" data-vact="copy" data-bidx="' + bidx + '" aria-label="ကူးရန်" title="ကူးရန်">Copy</button></div>' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                rowsHtml +
                '</tbody><tfoot><tr><td><span class="v-tfoot-actions">' +
                '<button type="button" class="v-tfoot-btn" data-vact="share" data-bidx="' + bidx + '" aria-label="Share" title="Share">📤</button>' +
                '<button type="button" class="v-tfoot-btn" data-vact="print" data-bidx="' + bidx + '" aria-label="Print" title="Print">🖨️</button>' +
                '</span></td><td>Total ' + formatMoney(bTotal) + '</td></tr></tfoot></table></div>';
        });
        html += '</div>';
    });
    box.innerHTML = html;

    // Plain text (Pho's format: name → NO X → "55 500" lines → Total per batch)
    const lines = [];
    detailPlayers.forEach((p, pi) => {
        if (pi > 0) lines.push('');
        lines.push((p.isAkan ? '⬆️ ' : '') + p.label);
        p.batches.forEach((b, bi) => {
            if (bi > 0) lines.push('');
            lines.push(b.label);
            let bTotal = 0;
            const byF = {};
            const fOrder = [];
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
                    bTotal += total;
                    lines.push(`${ft} (${grp.length}) ${total}`);
                } else {
                    const r = grp[0];
                    const amt = Number(r.amount) || 0;
                    bTotal += amt;
                    lines.push(String(r.number).padStart(2, '0') + ' ' + amt);
                }
            });
            lines.push('Total ' + bTotal);
        });
    });
    state.lastVoucherText = lines.join('\n');
}

async function copyTextHelper(text) {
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
        } catch (e2) { return false; }
    }
}


/* v27 — per-voucher actions (Pho Dec 9 13:31/13:33: under EACH voucher
 * sheet, in the Total row). Each button acts on ITS OWN batch only.
 * Batch texts are built in renderVoucherContent() into
 * state.voucherBatchTexts (render order). */
function voucherBatchText(p, b) {
    // Standalone text for ONE batch: player label -> NO n -> lines -> Total.
    // Same line format as the whole-view text (renderVoucherContent), so
    // the receipt model parses it identically.
    const lines = [];
    lines.push((p.isAkan ? '⬆️ ' : '') + p.label);
    lines.push(b.label);
    let bTotal = 0;
    const byF = {};
    const fOrder = [];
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
            bTotal += total;
            lines.push(`${ft} (${grp.length}) ${total}`);
        } else {
            const r = grp[0];
            const amt = Number(r.amount) || 0;
            bTotal += amt;
            lines.push(String(r.number).padStart(2, '0') + ' ' + amt);
        }
    });
    lines.push('Total ' + bTotal);
    return lines.join('\n');
}

async function copyVoucherBatch(idx) {
    const t = (state.voucherBatchTexts || [])[idx];
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextHelper(t);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
}

function printVoucherBatch(idx) {
    const t = (state.voucherBatchTexts || [])[idx];
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    printVoucherText(t);
}

async function shareVoucherBatch(idx) {
    const t = (state.voucherBatchTexts || [])[idx];
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // v25: image first, text as fallback (never a dead button).
    const model = buildVoucherReceiptModel(t);
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', t, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(t, '🧾 ဘောက်ချာ');
}

function onVoucherContentClick(e) {
    const t = e && e.target;
    if (t && typeof t.closest === 'function') {
        const navP = t.closest('[data-vnav-person]');
        if (navP) { voucherNav = { person: navP.getAttribute('data-vnav-person'), batch: null }; renderVoucherContent(); return; }
        const navB = t.closest('[data-vnav-batch]');
        if (navB) { voucherNav.batch = Number(navB.getAttribute('data-vnav-batch')); renderVoucherContent(); return; }
        const navBack = t.closest('[data-vnav-back]');
        if (navBack) {
            if (navBack.getAttribute('data-vnav-back') === 'people') voucherNav = { person: null, batch: null };
            else voucherNav.batch = null;
            renderVoucherContent(); return;
        }
    }
    const btn = (t && typeof t.closest === 'function') ? t.closest('[data-vact]') : null;
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-bidx'));
    if (!Number.isFinite(idx)) return;
    const act = btn.getAttribute('data-vact');
    if (act === 'copy') copyVoucherBatch(idx);
    else if (act === 'print') printVoucherBatch(idx);
    else if (act === 'share') shareVoucherBatch(idx);
}

/* v85 (Pho Dec 17 14:43 — "Saveလိုက်ရင် စာရင်းဝင်သွားတယ်။
   ဘောက်ချာမှာသွားရှာကြည့်နေရတယ်။ Saveလိုက်ရင် အဲ့ဘောက်ချာ
   ပြပေးပါ။ မှန်မှားစစ်ပြီးမှ ပိတ်မယ်"): after an entry Save, the
   just-saved batch(es) render HERE as a closable voucher overlay —
   same table/Copy/Share/Print as the voucher tab, formula rows tap to
   expand, long-press edit/delete still works. Closing returns to the
   entry board (keyboard restored if it was open). Null-safe: stale
   cached HTML without the modal = no-op, toast already covered it. */
async function showSavedVoucher() {
    const modal = $('modal-saved-voucher');
    const box = $('savedVoucherContent');
    const info = lastSavedVoucher;
    if (!modal || !box || !info || !info.groups || !info.groups.length) return false;
    try {
        savedVoucherTexts = [];
        let html = '';
        for (const g of info.groups) {
            const recs = await sessionRecordsOrdered(g.session);
            const key = voucherPersonKey({ person_id: g.personId, agent_name: g.personName, player_name: g.personName });
            const mine = recs.filter((r) => voucherPersonKey(r) === key);
            const batchOrder = [];
            const byBatch = {};
            mine.forEach((r) => {
                const b = (r.batch_no === undefined || r.batch_no === null) ? '__none__' : String(r.batch_no);
                if (!byBatch[b]) { byBatch[b] = []; batchOrder.push(b); }
                byBatch[b].push(r);
            });
            const items = byBatch[String(g.batchNo)] || [];
            if (!items.length) continue;
            const bIdx = batchOrder.indexOf(String(g.batchNo));
            const wins = await _getWins(g.session);
            const nw = newestWinRow(wins);
            const winNums = nw ? new Set([String(nw.number).padStart(2, '0')]) : new Set();
            const isAkan = items.every((r) => r.record_type === 'akan');
            const p = { key, label: voucherPersonLabel(key), isAkan };
            const b = { label: 'NO ' + ((bIdx >= 0 ? bIdx : batchOrder.length - 1) + 1), items };
            const tIdx = savedVoucherTexts.length;
            savedVoucherTexts.push(voucherBatchText(p, b));
            const bTotal = items.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            const byFormula = {};
            const formulaOrder = [];
            items.forEach((r) => {
                const ft = (r.formula_text || '').trim();
                const fk = ft || ('__single__' + r.id);
                if (!byFormula[fk]) { byFormula[fk] = []; formulaOrder.push(fk); }
                byFormula[fk].push(r);
            });
            const rowsHtml = formulaOrder.map((fk) => {
                const grp = sortVoucherGroup(byFormula[fk], (byFormula[fk][0].formula_text || '').trim());
                if (grp.length > 1) {
                    const ft = (grp[0].formula_text || '').trim();
                    const total = grp.reduce((s, r) => s + (Number(r.amount) || 0), 0);
                    const ids = grp.map((r) => r.id).join(',');
                    return '<tr data-rids="' + escHtml(ids) + '" style="user-select:none;-webkit-user-select:none;"><td>' + escHtml(ft) + '</td>' +
                        '<td>(' + grp.length + ') ' + formatMoney(total) + '</td></tr>' + voucherExpandRow(grp, winNums);
                }
                const r = grp[0];
                const numStr = String(r.number).padStart(2, '0');
                const isWin = winNums.has(numStr);
                return '<tr data-rid="' + escHtml(r.id) + '"' + (isWin ? ' class="win-row"' : '') + '><td' + (isWin ? ' class="win-cell"' : '') + '>' +
                    escHtml(numStr) + '</td><td' + (isWin ? ' class="win-cell"' : '') + '>' + formatMoney(r.amount) + '</td></tr>';
            }).join('');
            html += '<div class="v-player-block"><div class="v-player-name">' +
                (isAkan ? '⬆️ ' : '') + escHtml(p.label) +
                (isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</div>' +
                '<div class="v-batch"><div class="v-batch-no"><span>' + escHtml(b.label) + '</span>' +
                '<button type="button" class="v-batch-copy" data-svact="copy" data-bidx="' + tIdx + '" aria-label="ကူးရန်" title="ကူးရန်">Copy</button></div>' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                rowsHtml +
                '</tbody><tfoot><tr><td><span class="v-tfoot-actions">' +
                '<button type="button" class="v-tfoot-btn" data-svact="share" data-bidx="' + tIdx + '" aria-label="Share" title="Share">📤</button>' +
                '<button type="button" class="v-tfoot-btn" data-svact="print" data-bidx="' + tIdx + '" aria-label="Print" title="Print">🖨️</button>' +
                '</span></td><td>Total ' + formatMoney(bTotal) + '</td></tr></tfoot></table></div></div>';
            state.voucherSessionId = g.session; // print subtitle + voucher tab follow
        }
        if (!html) return false;
        box.innerHTML = html;
        const kp = $('entryKeypad');
        savedVoucherKbWasOpen = !!(kp && !kp.hidden);
        openModal('modal-saved-voucher'); // hides the keypad while checking
        const sheet = modal.querySelector ? modal.querySelector('.sheet') : null;
        if (sheet) sheet.scrollTop = 0;
        return true;
    } catch (e) {
        showToast('NO ' + (info.noNum || '') + ' သိမ်းပြီး');
        return false;
    }
}
window.showSavedVoucher = showSavedVoucher;

/** Close the saved-voucher overlay; restore the app keyboard if it was
    open before Save, so the next entry continues without re-tapping ⌨. */
window.closeSavedVoucher = function closeSavedVoucher() {
    const m = $('modal-saved-voucher');
    if (m) m.classList.remove('open');
    if (savedVoucherKbWasOpen) {
        savedVoucherKbWasOpen = false;
        const kp = $('entryKeypad');
        if (kp && kp.hidden && currentTab === 'entry') window.toggleEntryKeyboard();
    }
};

function onSavedVoucherClick(e) {
    const t = e && e.target;
    const btn = (t && typeof t.closest === 'function') ? t.closest('[data-svact]') : null;
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-bidx'));
    const text = Number.isFinite(idx) ? (savedVoucherTexts || [])[idx] : null;
    if (!text) return;
    const act = btn.getAttribute('data-svact');
    if (act === 'copy') {
        copyTextHelper(text).then((ok) => showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ'));
    } else if (act === 'print') {
        printVoucherText(text);
    } else if (act === 'share') {
        (async () => {
            const model = buildVoucherReceiptModel(text);
            const dataUrl = model ? drawReceiptImage(model) : null;
            if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', text, '🧾 ဘောက်ချာ'); return; }
            await shareTextBest(text, '🧾 ဘောက်ချာ');
        })();
    }
}

async function copyVoucher() {
    const t = state.lastVoucherText;
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextHelper(t);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
}

/* v27 — print any voucher text (whole view or one batch). */
function printVoucherText(t) {
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const esc = escHtml(t);
    const s = state.sessions.find((x) => x.id === state.voucherSessionId);
    $('printArea').innerHTML =
        '<div class="print-receipt">' +
        '<div class="pr-title">🧾 ဘောက်ချာ</div>' +
        '<div class="pr-sub">' + escHtml(s ? sessionLabel(s) : '') + '</div>' +
        '<div class="pr-line"></div>' +
        '<pre class="pr-pre">' + esc + '</pre>' +
        '<div class="pr-line"></div>' +
        '</div>';
    window.print();
}

function printVoucher() { printVoucherText(state.lastVoucherText); }

/* v25 — Share order (Pho Dec 9 12:26, exactly like Agent Offline v1.0.15–
 * v1.0.17): (a) receipt IMAGE first — the plain-text share to
 * Viber/Telegram looks messy, it must look neat like a printed voucher;
 * (b) text share (bridge / Web Share); (c) copy fallback. Never a dead
 * button. A cancelled share sheet returns without falling through. */
async function shareTextBest(text, title) {
    if (typeof window !== 'undefined' && window.DeviceBridge && typeof window.DeviceBridge.shareText === 'function') {
        try { window.DeviceBridge.shareText(text); return 'bridge'; } catch (e) { /* fall through to Web Share */ }
    }
    if (navigator.share) {
        try { await navigator.share({ title, text }); return 'web'; } catch (e) { return 'cancelled'; }
    }
    const ok = await copyTextHelper(text);
    showToast(ok ? '✅ ကူးပြီးပြီ (share မရလို့)' : '❌ မျှဝေမရပါ');
    return 'copy';
}

function dataUrlToBlob(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
}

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

/* v25 — Receipt model for the Share PNG: built by parsing the voucher
 * TEXT (state.lastVoucherText), so the image carries exactly the same
 * numbers, amounts and per-batch Totals as the shared text — only the
 * presentation changes. Format (renderVoucherContent): player label →
 * "NO n" → "55 500" lines or "formula (n) total" lines → "Total n" per
 * batch; players/batches separated by blank lines. */
function buildVoucherReceiptModel(text) {
    // v27 — text param: per-batch text for Total-row Share; defaults to
    // the whole-view text (state.lastVoucherText) when omitted.
    const t = (text === undefined || text === null) ? state.lastVoucherText : text;
    if (!t || !t.trim()) return null;
    const s = state.sessions.find((x) => x.id === state.voucherSessionId);
    const sections = [];
    let sec = null, grp = null, prevBlank = false;
    const newGroup = () => {
        grp = { label: '', rows: [], total: '' };
        if (!sec) { sec = { head: '', groups: [] }; sections.push(sec); }
        sec.groups.push(grp);
    };
    for (const raw of t.split('\n')) {
        const line = raw.trim();
        if (!line) { prevBlank = true; continue; }
        const totalM = line.match(/^Total\s+([\d,]+)$/);
        if (totalM) {
            if (!grp) newGroup();
            grp.total = totalM[1];
            prevBlank = false;
            continue;
        }
        if (/^NO\s+\d+$/.test(line)) {
            newGroup();
            grp.label = line;
            prevBlank = false;
            continue;
        }
        // A non-batch line after a blank line that follows a closed batch
        // (Total already set) starts a new player section.
        if (prevBlank && grp && grp.total) {
            sec = { head: line, groups: [] };
            sections.push(sec);
            grp = null;
            prevBlank = false;
            continue;
        }
        if (!sec) {
            sec = { head: line, groups: [] };
            sections.push(sec);
            prevBlank = false;
            continue;
        }
        if (!grp) newGroup();
        // Row: trailing number is the amount ("55 500", "6ထိပ် (10) 7000").
        const rowM = line.match(/^(.*\S)\s+([\d,]+)$/);
        if (rowM) grp.rows.push({ num: rowM[1], amt: rowM[2] });
        else grp.rows.push({ num: line, amt: '' });
        prevBlank = false;
    }
    if (!sections.length) return null;
    return {
        title: '🧾 ဘောက်ချာ',
        sub: s ? sessionLabel(s) : '',
        sections,
        total: '',
    };
}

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

async function shareVoucher() {
    const t = state.lastVoucherText;
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // v25: image first, text as fallback (never a dead button).
    const model = buildVoucherReceiptModel();
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', t, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(t, '🧾 ဘောက်ချာ');
}
window.readClipboardOnTap = readClipboardOnTap; // harness + console (v36)
window.parseBoardLines = parseBoardLines; // harness + console (v36)
window.filterBoardItems = filterBoardItems; // harness + console (v36)
window.updateBoardPreview = updateBoardPreview; // harness + console (v47)
/* window.openBoard already set above */ // harness + console (v47)
/* window.saveBoard already set above */ // harness + console (v47)
/* window.pasteToBoard already set above */ // harness + console (v47)
/* window.clearBoard already set above */ // harness + console (v47)
/* window.closeBoard already set above */ // harness + console (v47)
window.renderEntryPlayerPanel = renderEntryPlayerPanel; // harness + console (v37)
window.onEntryPersonPicked = onEntryPersonPicked; // harness + console (v37)
window.updateEntryLast = updateEntryLast; // harness + console (v37)
window.renderEntryPersonOptions = renderEntryPersonOptions; // harness + console (v37)
window.buildVoucherReceiptModel = buildVoucherReceiptModel; // harness + console
window.drawReceiptImage = drawReceiptImage; // harness + console
window.shareImageBest = shareImageBest; // harness + console
window.shareTextBest = shareTextBest; // harness + console
window.copyVoucherBatch = copyVoucherBatch; // harness + console
window.printVoucherBatch = printVoucherBatch; // harness + console
window.shareVoucherBatch = shareVoucherBatch; // harness + console
window.printVoucherText = printVoucherText; // harness + console
window.onVoucherContentClick = onVoucherContentClick; // harness + console
window.voucherBatchText = voucherBatchText; // harness + console

/* ================= 🔴 အကျွံဂဏန်းများ (OVER-LIMIT) ================= */

async function calcOverlimit(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    const limit = sessionLimit(s);
    const recs = await db.query('lottery_records', 'by_session', sessionId);
    const agg = {};
    for (const r of recs) {
        const n = String(r.number).padStart(2, '0');
        const amt = Number(r.amount) || 0;
        agg[n] = (agg[n] || 0) + (r.record_type === 'akan' ? -amt : amt);
    }
    const over = [];
    for (let i = 0; i < 100; i++) {
        const n = String(i).padStart(2, '0');
        const total = agg[n] || 0;
        if (total > limit) over.push({ number: n, total, excess: total - limit });
    }
    return { limit, over, agg };
}


/* ================= v56 — အကျွံ chunking 10/20/30 + မျှ (Pho Dec 12) =================
 * Ported from Master online v232: pills are small reversible toggles
 * (tap again = whole list), default 10. Each chunk card has ONE မျှ
 * control, CLOSED by default; opening shows [2]/[3] and the chunk as
 * No1/No2(/No3) sub-vouchers with divided amounts. Share is per chunk /
 * per sub-voucher; ✅ deducts ONLY what was shared. */
let overChunkSize = 10;
let overChunkDivides = {};

function chunkOverRows(over, size) {
    if (!size || size <= 0) return [over.slice()];
    const out = [];
    for (let i = 0; i < over.length; i += size) out.push(over.slice(i, i + size));
    return out.length ? out : [[]];
}

/** Split amount into parts; remainder 1s to earliest parts; sums exact. */
function splitAmount(amount, parts) {
    const amt = Math.max(0, Math.floor(Number(amount) || 0));
    const n = Math.max(1, Math.floor(Number(parts) || 1));
    const base = Math.floor(amt / n);
    const rem = amt - base * n;
    const out = [];
    for (let i = 0; i < n; i++) out.push(base + (i < rem ? 1 : 0));
    return out;
}

function overGridHtml(rows) {
    return '<table class="over-grid"><tr><th>ဂဏန်း</th><th>အကျွံ</th></tr>' +
        rows.map((o) => '<tr class="over-row"><td>' + escHtml(o.number) + '</td>' +
            '<td class="over-excess"><b>' + formatMoney(o.excess) + '</b></td></tr>').join('') +
        '</table>';
}

function renderOverChunksHtml(over) {
    const chunks = chunkOverRows(over, overChunkSize);
    return chunks.map((ch, ci) => {
        const div = overChunkDivides[ci] || 0;
        const start = overChunkSize ? ci * overChunkSize + 1 : 1;
        const end = start + ch.length - 1;
        let head = '<div class="over-chunk-head"><span>အစောင် ' + (ci + 1) +
            ' · ' + start + '–' + end + '</span><span class="over-chunk-ctl">' +
            '<button class="mini-pill' + (div ? ' on' : '') + '" type="button" onclick="toggleOverChunkDivide(' + ci + ')">မျှ</button>';
        if (div) {
            head += [2, 3].map((p) =>
                '<button class="divide-pill' + (p === div ? ' on' : '') + '" type="button" onclick="setOverChunkDivideParts(' + ci + ', ' + p + ')">' + p + '</button>').join('');
        }
        head += '</span>';
        if (!div) {
            head += '<button class="btn small gold mini-share" type="button" onclick="shareOverChunk(' + ci + ')">📤 Share</button>';
        }
        head += '</div>';
        if (!div) return '<div class="over-chunk">' + head + overGridHtml(ch) + '</div>';
        const subs = [];
        for (let m = 0; m < div; m++) {
            const rows = ch.map((o) => ({ number: o.number, excess: splitAmount(o.excess, div)[m] }))
                .filter((o) => o.excess > 0);
            subs.push('<div class="over-sub"><div class="over-chunk-head"><span>အစောင် ' + (ci + 1) +
                ' No' + (m + 1) + '</span>' +
                '<button class="btn small gold mini-share" type="button" onclick="shareOverChunkPart(' + ci + ', ' + m + ')">📤 Share</button></div>' +
                overGridHtml(rows) + '</div>');
        }
        return '<div class="over-chunk">' + head + subs.join('') + '</div>';
    }).join('');
}

function toggleOverChunkSize(size) {
    overChunkSize = (overChunkSize === size) ? null : size;
    overChunkDivides = {};
    document.querySelectorAll('.chunk-pill').forEach((b) => {
        b.classList.toggle('on', Number(b.textContent) === overChunkSize);
    });
    renderOverlimit();
}
function toggleOverChunkDivide(ci) {
    if (overChunkDivides[ci]) delete overChunkDivides[ci];
    else overChunkDivides[ci] = 2;
    renderOverlimit();
}
function setOverChunkDivideParts(ci, parts) {
    if (overChunkDivides[ci] === parts) delete overChunkDivides[ci];
    else overChunkDivides[ci] = parts;
    renderOverlimit();
}
window.chunkOverRows = chunkOverRows;
window.splitAmount = splitAmount;
window.toggleOverChunkSize = toggleOverChunkSize;
window.toggleOverChunkDivide = toggleOverChunkDivide;
window.setOverChunkDivideParts = setOverChunkDivideParts;
window.renderOverChunksHtml = renderOverChunksHtml;

async function renderOverlimit() {
    // v34 (Pho Dec 10): NO session picker on this screen — the over list
    // ALWAYS follows the active session (picked where the session was
    // opened). The v30 "over session" concept is gone: no viewing another
    // session's over list here, no deducting in another session.
    const sid = state.activeSessionId;
    // v30: a pending share-confirm belongs to the session it was shared for —
    // switching sessions without confirming drops it (nothing is deducted).
    if (overConfirm && overConfirm.sessionId !== sid) discardOverConfirm();
    // v35: the over card's bookie picker options (the only bookie picker left).
    await renderAkanBookieOptions();
    const box = $('overContent');
    if (!sid) {
        box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>';
        state.lastOverText = '';
        return;
    }
    // Pho Dec 17 20:15: no Limit button on the အကျွံ screen — Limit is
    // edited in ကြီးငယ် / လယ်ဂျာ box only (one app-wide value).
    const { over } = await calcOverlimit(sid);

    if (!over.length) {
        box.innerHTML = '<div class="empty">✅ အကျွံ မရှိပါ</div>';
        state.lastOverText = '';
        return;
    }

    // v56: chunked cards (10/20/30, default 10). Whole-list Copy below
    // stays undivided; whole-list Share shows only when chunking is off
    // (deselected = one whole chunk, shared per-chunk instead).
    box.innerHTML = renderOverChunksHtml(over);
    const wholeShare = $('overToAkanBtn');
    if (wholeShare) wholeShare.style.display = overChunkSize ? 'none' : '';
    document.querySelectorAll('.chunk-pill').forEach((b) => {
        b.classList.toggle('on', Number(b.textContent) === overChunkSize);
    });

    state.lastOverText = over.map((o) => o.number + ' ' + o.excess).join('\n');
}

async function copyOverlimit() {
    const t = state.lastOverText;
    if (!t) { showToast('အကျွံ မရှိပါ'); return; }
    const ok = await copyTextHelper(t);
    showToast(ok ? '✅ အကျွံစာရင်း ကူးပြီးပြီ' : '❌ ကူးမရပါ');
    // v89 (Pho Dec 17 20:07): Copy path gets the same deduct prompt as
    // Share, in its proper place (sticky bar above the list) — he used to
    // copy the list and deduct manually because the prompt was buried at
    // the bottom. Only when a bookie is picked; copy itself never blocks.
    if (!ok) return;
    const bookie = (($('overBookieSelect') && $('overBookieSelect').value) || '').trim() || null;
    const sid = state.activeSessionId;
    if (!bookie || !sid) return;
    const { over } = await calcOverlimit(sid);
    if (over.length) stageOverConfirm(bookie, over, null, sid);
}

/** v30 — over-limit share text (Pho Dec 9 21:15): bookie name on top, then
 *  the session date + AM/PM, then number+excess lines in the existing copy
 *  format. NO Total line (Pho Dec 9 21:27: "စုစုပေါင်းမပြဘူးဖြုတ်မယ်
 *  ဂဏန်းငွေပဲပြမယ်"). v32 (Pho Dec 9 22:03): the "ဒိုင်ကန်ရန်" header is
 *  GONE — it goes directly to the bookie, no unnecessary words
 *  ("ဒီမှာလဲဒါရိုက်ဒိုင်ကိုပို့မှာမို့ မလိုတာတွေမထည့်ပါနဲ့"); the date
 *  line stays (Pho did not mark it), the name line stays. */
function buildOverShareText(bookie, sess, over, partLabel) {
    const datePart = (sess && sess.date) || '';
    const tt = (sess && sess.timeType) ? ' (' + sess.timeType + ')' : '';
    const lines = [bookie];
    if (datePart) lines.push(datePart + tt);
    if (partLabel) lines.push(partLabel);
    over.forEach((o) => lines.push(o.number + ' ' + o.excess));
    return lines.join('\n');
}

/** v30 — pending share-confirm (option B, Pho Dec 9 21:21): {sessionId,
 *  bookie, items (refs into akanPending), total} while the gold bar is up.
 *  Nothing is deducted until ✅ is tapped. */
let overConfirm = null;

function showOverConfirmBar() {
    const b = $('overConfirmBar');
    if (b) b.style.display = '';
}
function hideOverConfirmBar() {
    const b = $('overConfirmBar');
    if (b) b.style.display = 'none';
}

/** v30 — share the over-limit list to the picked hedge bookie, then ask ON
 *  THIS SCREEN whether to deduct (option B). Sharing alone saves nothing —
 *  the old flow staged rows for a manual Save that was easy to forget
 *  (hedged outside, ledger still counts it). */
async function shareOverRows(rows, partLabel) {
    const bookie = (($('overBookieSelect') && $('overBookieSelect').value) || '').trim() || null;
    if (!bookie) { showToast('❌ ဒိုင် နာမည် ရွေးပါ'); return; }
    const sid = state.activeSessionId;
    if (!sid || !rows || !rows.length) { showToast('အကျွံ မရှိပါ'); return; }
    const sess = state.sessions.find((x) => x.id === sid);
    const text = buildOverShareText(bookie, sess, rows, partLabel);
    const res = await shareTextBest(text, '🔄 အကန်ဒိုင်');
    // Cancelled share stages nothing (bridge cannot report cancel — the
    // confirm bar's ✕ covers that path, as before).
    if (res === 'cancelled') { showToast('❌ မျှဝေမရပါ — မပို့ရသေးပါ'); return; }
    stageOverConfirm(bookie, rows, partLabel, sid);
}

/** v89: stage exactly these rows for the deduct prompt and show the bar
 *  (sticky above the chunk list — visible without scrolling). Shared by
 *  Share and Copy; nothing is deducted until ✅ နှုတ်မယ်. */
function stageOverConfirm(bookie, rows, partLabel, sid) {
    rows.forEach((o) => addAkanUnique(bookie, o.number, o.excess));
    const items = akanPending.filter((e) =>
        (e.player_name || '') === bookie &&
        rows.some((o) =>
            String(o.number).padStart(2, '0') === String(e.number).padStart(2, '0') &&
            (Number(o.excess) || 0) === (Number(e.amount) || 0)));
    if (!items.length) { showToast('အကျွံ မရှိပါ'); return false; }
    const total = items.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    overConfirm = { sessionId: sid, bookie, items, total };
    const sub = $('overConfirmSub');
    if (sub) sub.textContent = bookie + (partLabel ? ' · ' + partLabel : '') +
        ' · ' + formatMoney(total) + ' · ' + items.length + ' ကွက်';
    showOverConfirmBar();
    return true;
}

async function sendOverToAkan() {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    // Fresh recompute — double-send guard: already-hedged rows vanish.
    const { over } = await calcOverlimit(sid);
    if (!over.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(over);
}

/** v56: share ONE chunk (fresh recompute so rows are current). */
async function shareOverChunk(idx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    const { over } = await calcOverlimit(sid);
    const chunk = chunkOverRows(over, overChunkSize)[idx];
    if (!chunk || !chunk.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(chunk, overChunkSize ? 'အစောင် ' + (idx + 1) : null);
}

/** v56: share ONE မျှ sub-voucher of one chunk (fresh recompute). */
async function shareOverChunkPart(ci, partIdx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    const parts = overChunkDivides[ci];
    if (!parts) { showToast('❌ မျှ မဖွင့်ရသေးပါ'); return; }
    const { over } = await calcOverlimit(sid);
    const chunk = chunkOverRows(over, overChunkSize)[ci];
    if (!chunk || !chunk.length) { showToast('❌ အကျွံ ပြောင်းသွားပြီ — ပြန်စစ်ပါ'); return; }
    const rows = chunk
        .map((o) => ({ number: String(o.number), excess: splitAmount(o.excess, parts)[partIdx] }))
        .filter((o) => o.excess > 0);
    if (!rows.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(rows, 'အစောင် ' + (ci + 1) + ' No' + (partIdx + 1));
}
window.shareOverRows = shareOverRows;
window.shareOverChunk = shareOverChunk;
window.shareOverChunkPart = shareOverChunkPart;

/** v30 — ✅ deduct: save exactly this send's staged items in the session
 *  the send was shared for — v34: that is ALWAYS the active session now
 *  (the over screen has no session picker; the v30 "over session" is gone).
 *  The hedged rows vanish from the over list = visible proof. */
async function confirmOverDeduct() {
    if (!overConfirm) return;
    const btn = $('overConfirmYes');
    if (btn) btn.disabled = true;
    const { sessionId, bookie, items } = overConfirm;
    // v56: fresh recompute — deduct ONLY the shared chunk/sub-voucher,
    // capped at the current excess per number (data may have moved
    // between Share and ✅; never deduct more than now over).
    const { over: freshOver } = await calcOverlimit(sessionId);
    const fresh = {};
    freshOver.forEach((o) => { fresh[o.number] = o.excess; });
    const capped = [];
    for (const e of items) {
        const num = String(e.number).padStart(2, '0');
        const amt = Math.min(Number(e.amount) || 0, fresh[num] || 0);
        if (amt > 0) { capped.push({ ...e, number: num, amount: amt }); fresh[num] -= amt; }
    }
    if (!capped.length) {
        akanPending = akanPending.filter((e) => !items.includes(e));
        overConfirm = null;
        hideOverConfirmBar();
        await renderOverlimit();
        showToast('အကျွံ မရှိတော့ပါ — နှုတ်စရာ မရှိ');
        return;
    }
    const total = capped.reduce((s, e) => s + e.amount, 0);
    const r = await saveAkanEntries(capped, sessionId);
    if (btn) btn.disabled = false;
    if (!r.ok) return; // toast already shown (locked / error); bar stays up, retry by tapping again
    akanPending = akanPending.filter((e) => !items.includes(e));
    overConfirm = null;
    hideOverConfirmBar();
    await renderOverlimit();
    showToast('✅ အထွက် သိမ်းပြီးပြီ — ' + bookie + ' ' + formatMoney(total));
}

/** v30 — ✕ / walk away: drop exactly this send's staged items; nothing is
 *  deducted, and they never auto-save later. */
function discardOverConfirm() {
    if (overConfirm) {
        akanPending = akanPending.filter((e) => !overConfirm.items.includes(e));
        overConfirm = null;
    }
    hideOverConfirmBar();
}

/* ================= 🔄 အကန်ဒိုင် (AKAN — OUTGOING bets) ================= */
/* Pho: "ကိုယ်ကသူများစီထိုးမှာမို့ အထွက်ပြပါ။ အဝင်မဟုတ်" — everything here is
   OUTGOING (money leaves the shop). Saved with record_type 'akan' so the
   ledger nets it out and vouchers exclude it, same as the house-akan flow.
 *  v35 (Pho Dec 10: no separate akandain board): hedge rows are staged on
 *  the ENTRY board now (an akan pick there stages record_type 'akan').
 *  What remains here is only the shared core the over screen uses:
 *  akanPending (staging for the over share → ✅ deduct flow),
 *  addAkanUnique, and saveAkanEntries. The akandain tab, its keypad and
 *  its manual Save are GONE. */

let akanPending = [];      // typed but NOT yet saved: [{player_name(bookie), number, amount, record_type:'akan'}]
/** Add to akanPending, skipping exact duplicates. */
function addAkanUnique(bookie, number, amount) {
    const num = String(number).padStart(2, '0');
    const amt = Number(amount) || 0;
    const exists = akanPending.some((e) =>
        (e.player_name || '') === (bookie || '') &&
        String(e.number).padStart(2, '0') === num &&
        (Number(e.amount) || 0) === amt
    );
    if (!exists) {
        akanPending.push({ player_name: bookie, number: num, amount: amt, record_type: 'akan' });
        return true;
    }
    return false;
}
let akanSaveInFlight = false;

/** v30 — the over card's bookie pick. A pick change while a share-confirm
 *  is pending voids that confirm (the staged rows no longer match what
 *  was shared). v35: the over picker is the only bookie picker — there
 *  is no second picker to mirror and no manual akan pending table to
 *  retarget (akanPending now holds only over-staged rows, which the
 *  discard removes). */
function onBookiePick() {
    if (overConfirm) discardOverConfirm();
    syncAkanSelectPicked();
}

/** Bookie dropdown options for the over screen: prior OUTGOING (akan)
 *  bookies from all sessions, plus registered အကန်ဒိုင် persons.
 *  Native <select> — reliable on phones. v35: the over picker is the
 *  ONLY bookie picker left (the akandain tab is gone). */
async function renderAkanBookieOptions() {
    const sel = $('overBookieSelect');
    if (!sel) return;
    const prev = sel.value;
    // Bookie suggestions: distinct bookie names from prior OUTGOING (akan) bets, all sessions,
    // plus registered အကန်ဒိုင် persons.
    const seen = new Set();
    const order = [];
    for (const sess of state.sessions) {
        const recs = await db.query('lottery_records', 'by_session', sess.id);
        for (const r of recs) {
            if (r.record_type !== 'akan') continue;
            const k = (r.player_name || r.agent_name || '').trim();
            if (k && !seen.has(k)) { seen.add(k); order.push(k); }
        }
    }
    for (const a of state.agents || []) {
        if ((a.person_type || 'agent') !== 'akan') continue;
        const k = (a.name || '').trim();
        if (k && !seen.has(k)) { seen.add(k); order.push(k); }
    }
    // v33: bookies A-B-C; every option orange (they are all akan).
    order.sort(nameCmp);
    const html = '<option value="">-- အကန်ဒိုင်ရွေးရန် --</option>' +
        order.map((k) => '<option value="' + escHtml(k) + '" style="color:' + AKAN_ORANGE + '">' + escHtml(k) + '</option>').join('');
    sel.innerHTML = html;
    if (prev && order.includes(prev)) sel.value = prev;
    syncAkanSelectPicked();
}

/** v30 — core saver: persist `entries` as akan records in `sessionId`.
 *  Shared by the manual Save and the over-limit confirm. Returns {ok, count}. */
async function saveAkanEntries(entries, sessionId) {
    if (akanSaveInFlight) return { ok: false, reason: 'busy' };
    if (!entries.length) return { ok: false, reason: 'empty' };
    if (!sessionId) return { ok: false, reason: 'no-session' };
    // v30: set the flag BEFORE the awaited lock check — otherwise two rapid
    // taps both pass the guard before either sets it (double-save race).
    akanSaveInFlight = true;
    try {
        const lk = await isSessionLocked(sessionId);
        if (lk.locked) { showToast('🔒 ' + lk.reason + ' — သိမ်း မရပါ'); return { ok: false, reason: 'locked' }; }

        // Group by bookie, preserving first-appearance order
        const order = [];
        const byKey = {};
        entries.forEach((e) => {
            const k = e.player_name || '';
            if (!byKey[k]) { byKey[k] = []; order.push(k); }
            byKey[k].push(e);
        });

        let count = 0;
        for (const k of order) {
            const batchNo = 'B' + Date.now().toString(36) + count.toString(36);
            for (const e of byKey[k]) {
                const sess2 = state.sessions.find((x) => x.id === sessionId);
                await createRecord('lottery_records', {
                    session: sessionId,
                    session_date: sess2 ? sess2.date : null,
                    session_timeType: sess2 ? sess2.timeType : null,
                    number: String(e.number).padStart(2, '0'),
                    amount: Number(e.amount) || 0,
                    agent_name: e.player_name || '',
                    player_name: e.player_name || '',
                    record_type: 'akan',
                    batch_no: batchNo,
                });
                count++;
            }
        }
        await loadSessions();
        renderSessions();
        renderLedger();
        return { ok: true, count };
    } catch (e) {
        showToast('သိမ်းမရပါ: ' + e.message);
        return { ok: false, reason: 'error' };
    } finally {
        akanSaveInFlight = false;
    }
}

/* ============ AGENT MANAGEMENT (default 5 per buyer, Pho can raise) ============ */
const DEFAULT_MAX_AGENTS = 5;

async function getAgentLimit(tenantId) {
    try {
        const key = `agent_limit_${tenantId}`;
        const rec = await pb.list('app_settings', { filter: `key="${key}"`, perPage: 1 });
        const item = (rec.items || rec)[0];
        if (item && item.value) {
            const n = parseInt(item.value, 10);
            if (n >= 1 && n <= 99) return n;
        }
    } catch (e) { /* ignore */ }
    return DEFAULT_MAX_AGENTS;
}

async function setAgentLimit(tenantId, limit) {
    const key = `agent_limit_${tenantId}`;
    try {
        const rec = await pb.list('app_settings', { filter: `key="${key}"`, perPage: 1 });
        const item = (rec.items || rec)[0];
        if (item) {
            await pb.update('app_settings', item.id, { value: String(limit) });
        } else {
            await pb.create('app_settings', { key, value: String(limit), tenant: tenantId });
        }
    } catch (e) {
        showToast('❌ ' + (e.message || 'error'));
    }
}

async function renderAgentList() {
    const box = $('agentListSettings');
    if (!box) return;
    // Get tenant ID from state or directly from logged-in user (handle both string ID and expanded object)
    let tenantId = state.tenantPbId;
    if (!tenantId && state.user && state.user.tenant) {
        tenantId = typeof state.user.tenant === 'string' ? state.user.tenant : state.user.tenant.id;
    }
    if (!tenantId) {
        box.innerHTML = '<div class="muted">—</div>';
        return;
    }
    try {
        box.innerHTML = '<div class="muted">ရှာနေတယ်…</div>';
        const maxAgents = await getAgentLimit(tenantId);
        // Find agent accounts for this tenant by name (email hidden by PocketBase)
        // Agents are named "Agent N" or "Agent N (Shop)"; match by tenant + name pattern
        let agents = [];
        try {
            const res = await pb.list('users', { perPage: 100 });
            const allUsers = (res.items || res);
            agents = allUsers.filter((u) => {
                const name = (u.name || '').trim();
                if (!name.toLowerCase().startsWith('agent ')) return false;
                const uTenant = typeof u.tenant === 'string' ? u.tenant : (u.tenant && u.tenant.id);
                return uTenant === tenantId;
            });
            // Sort by agent number extracted from name
            agents.sort((a, b) => {
                const ma = (a.name || '').match(/agent\s+(\d+)/i);
                const mb = (b.name || '').match(/agent\s+(\d+)/i);
                return (ma ? parseInt(ma[1], 10) : 0) - (mb ? parseInt(mb[1], 10) : 0);
            });
        } catch (e) { /* ignore, show empty */ }
        let html = '<div style="overflow-x:auto"><table class="v-table"><thead><tr><th>Agent</th><th>Code</th><th>အခြေအနေ</th><th></th></tr></thead><tbody>';
        let count = 0;
        for (const agent of agents) {
            const m = (agent.name || '').match(/agent\s+(\d+)/i);
            const n = m ? parseInt(m[1], 10) : 0;
            if (!n) continue;
            count++;
            const disabled = !!agent.disabled;
            html += '<tr>' +
                '<td>' + escHtml(agent.name || `Agent ${n}`) + '</td>' +
                '<td><span style="color:#64748b;font-size:11px">ဖန်တီးတုန်းက ပြပြီး</span></td>' +
                '<td>' + (disabled ? '<span style="color:#ef4444">🔴 ပိတ်</span>' : '<span style="color:#4ade80">🟢 ဖွင့်</span>') + '</td>' +
                '<td style="white-space:nowrap"><button class="btn small ' + (disabled ? 'gray' : 'red') + '" style="padding:4px 8px;font-size:12px" onclick="toggleAgentDisabled(\'' + agent.id + '\',' + (!disabled) + ')">' + (disabled ? 'ဖွင့်' : 'ပိတ်') + '</button>' +
                '<button class="btn small" style="padding:4px 8px;font-size:12px;background:#374151;color:#fca5a5;border:1px solid #4b5563;margin-left:4px" onclick="deleteAgentAccount(\'' + agent.id + '\',\'' + escHtml(agent.name || `Agent ${n}`).replace(/'/g, "\\'") + '\')">×</button></td>' +
                '</tr>';
        }
        html += '</tbody></table></div>';
        if (!count) html = '<div class="muted">Agent မရှိသေးပါ</div>';
        else html += `<div class="small muted mt">${count}/${maxAgents} သုံး ပြီးပြီ</div>`;
        box.innerHTML = html;
        const btn = $('agentCreateBtn');
        if (btn) btn.disabled = count >= maxAgents;
    } catch (e) {
        box.innerHTML = '<div class="muted">မရဘူး: ' + escHtml(e.message || 'error') + '</div>';
    }
}

window.toggleAgentDisabled = async function toggleAgentDisabled(agentId, disable) {
    const action = disable ? 'ပိတ်' : 'ဖွင့်';
    if (!confirm(`ဒီ agent ကို ${action}မလား?`)) return;
    try {
        await pb.update('users', agentId, { disabled: disable });
        showToast(disable ? '🔴 ပိတ်ပြီးပြီ' : '🟢 ဖွင့်ပြီးပြီ');
        renderAgentList();
    } catch (e) {
        let msg = e.message || 'error';
        // Show PocketBase validation details if available
        try {
            const data = e.response?.data?.data;
            if (data) {
                const details = Object.entries(data).map(([k, v]) => `${k}: ${v.message || v.code || 'invalid'}`).join(', ');
                if (details) msg += ` (${details})`;
            }
        } catch (_) { /* ignore */ }
        showToast('❌ ' + msg);
    }
};

/** Delete an agent account permanently (seller only). */
window.deleteAgentAccount = async function deleteAgentAccount(agentId, agentName) {
    if (!confirm(`"${agentName}" ကို အပြီးဖျက်မလား? (ပြန်မရဘူး)`)) return;
    if (!confirm('သေချာလား? နောက်ဆုံး အကြိမ် မေးတာ')) return;
    try {
        await pb.del('users', agentId);
        showToast('🗑️ ဖျက်ပြီးပြီ');
        renderAgentList();
    } catch (e) {
        showToast('❌ ' + (e.message || 'error'));
    }
};

window.createAgentAccount = async function createAgentAccount() {
    const tenantId = state.tenantPbId;
    if (!tenantId) {
        showToast('❌ Tenant မရှိပါ');
        return;
    }
    // Enforce agent limit (server-side check)
    try {
        const maxAgents = await getAgentLimit(tenantId);
        const res = await pb.list('users', { perPage: 100 });
        const allUsers = (res.items || res);
        let agentCount = 0;
        for (const u of allUsers) {
            const name = (u.name || '').trim();
            if (!name.toLowerCase().startsWith('agent ')) continue;
            const uTenant = typeof u.tenant === 'string' ? u.tenant : (u.tenant && u.tenant.id);
            if (uTenant === tenantId) agentCount++;
        }
        if (agentCount >= maxAgents) {
            showToast(`❌ Agent ${maxAgents} ဦးပြည့်နေပြီ (Main Admin ခွင့်ပြုမှရမယ်)`);
            return;
        }
    } catch (e) {
        console.warn('agent limit check failed', e);
        // Continue anyway if check fails (don't block on error)
    }
    // Simple: ask for agent number directly (1-99)
    const numInput = prompt('Agent နံပါတ် (1-99):', '2');
    if (!numInput) return;
    const nextNum = parseInt(numInput, 10);
    if (isNaN(nextNum) || nextNum < 1 || nextNum > 99) {
        showToast('❌ 1-99 ကြား ထည့်ပါ');
        return;
    }
    const agentName = prompt(`Agent ${nextNum} နာမည်:`, `Agent ${nextNum}`);
    if (!agentName) return;
    try {
        const email = agentEmailForNum(tenantId, nextNum);
        const secret = generateAgentSecret();
        const pass = agentPasswordForNum(tenantId, nextNum, secret);
        await pb.create('users', {
            email: email,
            password: pass,
            passwordConfirm: pass,
            name: agentName.trim(),
            tenant: tenantId
        });
        const code = agentCodeFor(tenantId, nextNum, secret);
        renderAgentList();
        // Show code in a copyable dialog
        prompt(`✅ Agent ဖန်တီးပြီးပြီ\nCode (ကူးယူပါ):`, code);
    } catch (e) {
        let msg = e.message || 'error';
        try {
            const respData = e.response && e.response.data;
            if (respData) {
                msg += ' | ' + JSON.stringify(respData).slice(0, 300);
            }
        } catch (_) {}
        showToast('❌ ' + msg);
        console.error('createAgentAccount failed:', e);
    }
};

/* Pho: Edit agent limit for a buyer */
window.editAgentLimit = async function editAgentLimit(tenantId, currentLimit) {
    if (!tenantId) {
        showToast('❌ Tenant မရှိပါ');
        return;
    }
    const input = prompt(`Agent limit (ခု ${currentLimit}):`, String(currentLimit));
    if (!input) return;
    const n = parseInt(input, 10);
    if (isNaN(n) || n < 1 || n > 99) {
        showToast('❌ 1-99 ကြား ထည့်ပါ');
        return;
    }
    await setAgentLimit(tenantId, n);
    showToast(`✅ Agent limit → ${n}`);
    renderBuyerList();
};

/* 🔄 App Reset: clear all local data and reload */
async function resetApp() {
    // OFFLINE: keep activation + PIN + install ID + license — only app DATA is wiped.
    if (!confirm('စာရင်းဒေတာ အကုန် ရှင်းမလား? (Activation/PIN ကျန်မယ်)')) return;
    let keep = {};
    try {
        for (const k of [OFF_LS.installId, OFF_LS.activated, OFF_LS.pinHash, OFF_LS.license])
            keep[k] = localStorage.getItem(k);
    } catch (e) {}
    try {
        const dbs = await indexedDB.databases();
        for (const d of dbs) { if (d.name) indexedDB.deleteDatabase(d.name); }
    } catch (e) { /* ignore */ }
    localStorage.clear();
    try {
        for (const k of Object.keys(keep))
            if (keep[k] !== null) localStorage.setItem(k, keep[k]);
    } catch (e) {}
    location.reload();
}

/** In-place refresh after a saved-record edit/delete (voucher view +
 * ledger + session totals). Previously the long-press menu fell back to
 * location.reload() because this function was never defined. */
window.refreshVoucherView = async function refreshVoucherView() {
    try { await renderVouchers(); } catch (e) { /* ignore */ }
    try { await renderLedger(); } catch (e) { /* ignore */ }
    try { await renderSessions(); } catch (e) { /* ignore */ }
};

/** Long-press Edit/Delete for voucher rows (Pho's spec: nothing shows until long-press) */
(function() {
    let pressTimer = null;
    let pressTarget = null;
    const clearPress = () => {
        if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
        pressTarget = null;
    };
    const onPressStart = (e) => {
        const t = e.target;
        const trG = (t && t.closest) ? t.closest('tr[data-rids]') : null;
        const tr = trG || ((t && t.closest) ? t.closest('tr[data-rid]') : null);
        if (!tr) return;
        pressTarget = tr;
        pressTimer = setTimeout(() => {
            if (pressTarget.hasAttribute('data-rids')) showGroupMenu(pressTarget.getAttribute('data-rids'), e);
            else showEditDeleteMenu(pressTarget.getAttribute('data-rid'), e);
            clearPress();
        }, 600);
    };
    document.addEventListener('touchstart', onPressStart, { passive: true });
    document.addEventListener('touchend', clearPress);
    document.addEventListener('touchmove', clearPress);
    document.addEventListener('mousedown', (e) => { if (e.button === 0) onPressStart(e); });
    document.addEventListener('mouseup', clearPress);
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
        setTimeout(() => { document.addEventListener('click', closeEditDeleteMenu, { once: true }); }, 100);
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
            const r = await db.get('lottery_records', rid);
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
            const r = await db.get('lottery_records', rid);
            if (!r) return;
            r.number = num; r.amount = amt;
            await db.put('lottery_records', r);
            await sync.mutate('update', 'lottery_records', { id: rid, number: num, amount: amt });
            closeEditDeleteMenu();
            if (window.refreshVoucherView) await window.refreshVoucherView();
            else location.reload();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteRecord = async function(rid) {
        closeEditDeleteMenu();
        try {
            const r = await db.get('lottery_records', rid);
            if (!r) { await _grpRefresh(); return; }
            const lk = await _grpLocked([r]);
            if (lk) { alert('🔒 ' + lk.reason + ' — ဖျက် မရပါ'); return; }
            const ft = (r.formula_text || '').trim();
            if (!confirm('ဒီတကြောင်းပဲ ဖျက်မလား?\n' + (ft ? ft + '\n' : '') +
                String(r.number).padStart(2, '0') + ' · ' + formatMoney(r.amount) +
                '\nကျန်လိုင်းတွေ မထိပါ')) return;
            await db.del('lottery_records', rid);
            await sync.mutate('delete', 'lottery_records', { id: rid });
            if (window.refreshVoucherView) await window.refreshVoucherView();
            else location.reload();
        } catch (e) { alert('Error: ' + e.message); }
    };

    // Pho Oct 20 (ported from Master/Agent): long-press on GROUPED
    // formula rows — edit/delete the whole group.
    let _grpIds = [];
    // v95 (Pho Dec 17 22:16): per-number edit is fine for one fix, hard
    // for many — add တင်ထားတဲ့အတိုင်း mode: edit the line AS ENTERED in
    // one text field, same parser, green/red preview, save replaces the
    // group's records. Per-number mode stays for single fixes.
    let _grpMode = 'each'; // 'each' တလုံးချင်း | 'text' တင်ထားတဲ့အတိုင်း
    const _grpRefresh = async () => {
        if (window.refreshVoucherView) await window.refreshVoucherView();
        else location.reload();
        try {
            const sv = document.getElementById('modal-saved-voucher');
            if (sv && sv.style.display !== 'none' && typeof showSavedVoucher === 'function')
                await showSavedVoucher();
        } catch (e) { /* overlay refresh best-effort */ }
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
            '<button onclick="deleteLineGroup(\'' + ridsStr + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#f97316;color:white;border:none;border-radius:4px;">✕ ဒီတကြောင်းပဲ ဖျက်</button>' +
            '<button onclick="deleteRecordGroup(\'' + ridsStr + '\')" style="display:block;width:100%;padding:8px 16px;margin:4px 0;background:#ef4444;color:white;border:none;border-radius:4px;">× အကုန် ဖျက်</button>';
        document.body.appendChild(menu);
        setTimeout(() => { document.addEventListener('click', closeEditDeleteMenu, { once: true }); }, 100);
    };
    window.openEditGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        _grpIds = ridsStr.split(',').filter(Boolean);
        _grpMode = 'each';
        await renderGroupModal();
    };
    window.setGroupEditMode = function(mode) {
        _grpMode = (mode === 'text') ? 'text' : 'each';
        const each = document.getElementById('gModeEach');
        const text = document.getElementById('gModeText');
        const bEach = document.getElementById('gModeBtnEach');
        const bText = document.getElementById('gModeBtnText');
        if (each) each.style.display = _grpMode === 'each' ? '' : 'none';
        if (text) text.style.display = _grpMode === 'text' ? '' : 'none';
        if (bEach) bEach.style.background = _grpMode === 'each' ? '#3b82f6' : '#334155';
        if (bText) bText.style.background = _grpMode === 'text' ? '#3b82f6' : '#334155';
        if (_grpMode === 'text') window.updateGroupTextPreview();
    };
    // Same strict parser as board Save (parseBoardLines): only fully-valid
    // lines count; bad lines stay red and block the save. Duplicates kept.
    window.groupTextParse = function(text) {
        const t = String(text || '');
        if (!t.trim()) return { okItems: [], badLines: [], total: 0 };
        const { okItems, badLines } = parseBoardLines(t);
        const total = okItems.reduce((a, it) => a + (Number(it.amount) || 0), 0);
        return { okItems, badLines, total };
    };
    window.updateGroupTextPreview = function() {
        const ta = document.getElementById('gText');
        const pv = document.getElementById('gTextPreview');
        if (!ta || !pv) return null;
        const r = window.groupTextParse(ta.value);
        if (!ta.value.trim()) {
            pv.textContent = '❌ စာသား မရှိပါ';
            pv.style.color = '#f87171';
        } else if (r.badLines.length || !r.okItems.length) {
            pv.textContent = '❌ ' + r.badLines.length + ' လိုင်း မှားနေတယ် — သိမ်း မရပါ';
            pv.style.color = '#f87171';
        } else {
            pv.textContent = '✅ ' + r.okItems.length + ' ကွက် · Total ' + formatMoney(r.total);
            pv.style.color = '#4ade80';
        }
        return r;
    };
    async function renderGroupModal() {
        const old = document.getElementById('editRecordModal');
        if (old) old.remove();
        const recs = [];
        for (const id of _grpIds) {
            try { const r = await db.get('lottery_records', id); if (r) recs.push(r); } catch (e) { /* gone — dropped */ }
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
            '<div style="display:flex;gap:8px;margin-bottom:12px;">' +
            '<button id="gModeBtnEach" onclick="setGroupEditMode(\'each\')" style="flex:1;padding:8px;background:' + (_grpMode === 'each' ? '#3b82f6' : '#334155') + ';color:white;border:none;border-radius:4px;">တလုံးချင်း</button>' +
            '<button id="gModeBtnText" onclick="setGroupEditMode(\'text\')" style="flex:1;padding:8px;background:' + (_grpMode === 'text' ? '#3b82f6' : '#334155') + ';color:white;border:none;border-radius:4px;">တင်ထားတဲ့အတိုင်း</button>' +
            '</div>' +
            '<div id="gModeEach" style="overflow-y:auto;' + (_grpMode === 'each' ? '' : 'display:none;') + '">' + rows + '</div>' +
            '<div id="gModeText" style="' + (_grpMode === 'text' ? '' : 'display:none;') + '">' +
            '<textarea id="gText" rows="4" oninput="updateGroupTextPreview()" style="width:100%;box-sizing:border-box;padding:10px;background:#0f172a;color:white;border:1px solid #334155;border-radius:4px;font-size:16px;">' + escHtml(ft) + '</textarea>' +
            '<div id="gTextPreview" style="margin-top:8px;font-weight:bold;"></div>' +
            '</div>' +
            '<div style="display:flex;gap:8px;margin-top:12px;">' +
            '<button onclick="saveEditGroup()" style="flex:1;padding:10px;background:#3b82f6;color:white;border:none;border-radius:4px;">သိမ်း</button>' +
            '<button onclick="closeEditDeleteMenu()" style="flex:1;padding:10px;background:#475569;color:white;border:none;border-radius:4px;">ပိတ်</button>' +
            '</div></div>';
        document.body.appendChild(modal);
        if (_grpMode === 'text') window.updateGroupTextPreview();
    }
    // v95: closed session = no edit (close rule), both modes.
    async function _grpLocked(recs) {
        const sid = recs && recs[0] ? recs[0].session : null;
        if (!sid || typeof isSessionLocked !== 'function') return null;
        const lk = await isSessionLocked(sid);
        return lk && lk.locked ? lk : null;
    }
    window.saveEditGroupText = async function() {
        try {
            const recs = [];
            for (const id of _grpIds) {
                const r = await db.get('lottery_records', id);
                if (r) recs.push(r);
            }
            if (!recs.length) { closeEditDeleteMenu(); await _grpRefresh(); return; }
            const lk = await _grpLocked(recs);
            if (lk) { alert('🔒 ' + lk.reason + ' — ပြင် မရပါ'); return; }
            const ta = document.getElementById('gText');
            const r = window.groupTextParse(ta ? ta.value : '');
            window.updateGroupTextPreview();
            if (!r.okItems.length || r.badLines.length) {
                alert('❌ မှားတဲ့ လိုင်း ပါတယ် — ပြင်ပြီးမှ သိမ်းပါ');
                return; // original records untouched
            }
            const base = recs[0];
            const created = [];
            try {
                for (const it of r.okItems) {
                    const rec = await createRecord('lottery_records', {
                        session: base.session,
                        session_date: base.session_date || null,
                        session_timeType: base.session_timeType || null,
                        number: String(it.number).padStart(2, '0'),
                        amount: Number(it.amount) || 0,
                        formula_text: it.formula_text || '',
                        agent_name: base.agent_name || '',
                        player_name: base.player_name || '',
                        person_id: base.person_id || '',
                        record_type: base.record_type || 'pos',
                        batch_no: base.batch_no,
                    });
                    created.push(rec);
                }
            } catch (e) {
                for (const c of created) { try { await deleteRecord('lottery_records', c); } catch (_) {} }
                throw e;
            }
            for (const old of recs) await deleteRecord('lottery_records', old);
            closeEditDeleteMenu();
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.saveEditGroup = async function() {
        if (_grpMode === 'text') { await window.saveEditGroupText(); return; }
        try {
            const first = _grpIds.length ? await db.get('lottery_records', _grpIds[0]) : null;
            const lk = await _grpLocked(first ? [first] : []);
            if (lk) { alert('🔒 ' + lk.reason + ' — ပြင် မရပါ'); return; }
            for (const id of _grpIds) {
                const numEl = document.getElementById('gNum_' + id);
                const amtEl = document.getElementById('gAmt_' + id);
                if (!numEl || !amtEl) continue;
                const num = numEl.value.trim();
                const amt = Number(amtEl.value);
                if (!num || !(amt > 0)) { alert('မှန်ကန်စွာ ဖြည့်ပါ'); return; }
                const r = await db.get('lottery_records', id);
                if (!r) continue;
                if (String(r.number) !== num || Number(r.amount) !== amt) {
                    r.number = num; r.amount = amt;
                    await db.put('lottery_records', r);
                    await sync.mutate('update', 'lottery_records', { id, number: num, amount: amt });
                }
            }
            closeEditDeleteMenu();
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteOneInGroup = async function(rid) {
        try {
            const r0 = await db.get('lottery_records', rid);
            const lk = await _grpLocked(r0 ? [r0] : []);
            if (lk) { alert('🔒 ' + lk.reason + ' — ဖျက် မရပါ'); return; }
        } catch (e) { /* fall through to confirm/delete */ }
        if (!confirm('ဒီ ၁ ကွက် ဖျက်မလား?')) return;
        try {
            await db.del('lottery_records', rid);
            await sync.mutate('delete', 'lottery_records', { id: rid });
            _grpIds = _grpIds.filter((x) => x !== rid);
            if (!_grpIds.length) { closeEditDeleteMenu(); await _grpRefresh(); }
            else await renderGroupModal();
        } catch (e) { alert('Error: ' + e.message); }
    };
    // v96 (Pho Dec 17 22:47): tap a voucher line, delete THAT line only.
    // Other lines / batch / person / session untouched; Total re-renders.
    window.deleteLineGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        const ids = ridsStr.split(',').filter(Boolean);
        const recs = [];
        for (const id of ids) {
            try { const r = await db.get('lottery_records', id); if (r) recs.push(r); } catch (e) { /* gone */ }
        }
        if (!recs.length) { await _grpRefresh(); return; }
        const lk = await _grpLocked(recs);
        if (lk) { alert('🔒 ' + lk.reason + ' — ဖျက် မရပါ'); return; }
        const ft = (recs[0].formula_text || '').trim();
        const total = recs.reduce((s, r) => s + (Number(r.amount) || 0), 0);
        if (!confirm('ဒီတကြောင်းပဲ ဖျက်မလား?\n' + (ft ? ft + '\n' : '') +
            recs.length + ' ကွက် · ' + formatMoney(total) +
            '\nကျန်လိုင်းတွေ မထိပါ')) return;
        try {
            for (const r of recs) {
                await db.del('lottery_records', r.id);
                await sync.mutate('delete', 'lottery_records', { id: r.id });
            }
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    // v96: tap one expanded number row = delete that one number only.
    window.deleteOneVoucherNumber = async function(rid) {
        try {
            const r = await db.get('lottery_records', rid);
            if (!r) { await _grpRefresh(); return; }
            const lk = await _grpLocked([r]);
            if (lk) { alert('🔒 ' + lk.reason + ' — ဖျက် မရပါ'); return; }
            const ft = (r.formula_text || '').trim();
            if (!confirm('ဒီတကြောင်းပဲ ဖျက်မလား?\n' + (ft ? ft + '\n' : '') +
                String(r.number).padStart(2, '0') + ' · ' + formatMoney(r.amount) +
                '\nကျန်လိုင်းတွေ မထိပါ')) return;
            await db.del('lottery_records', rid);
            await sync.mutate('delete', 'lottery_records', { id: rid });
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteRecordGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        const ids = ridsStr.split(',').filter(Boolean);
        let total = 0;
        const recsAll = [];
        for (const id of ids) {
            try { const r = await db.get('lottery_records', id); if (r) { total += Number(r.amount) || 0; recsAll.push(r); } } catch (e) { /* gone — contributes 0 */ }
        }
        const lk = await _grpLocked(recsAll);
        if (lk) { alert('🔒 ' + lk.reason + ' — ဖျက် မရပါ'); return; }
        if (!confirm(ids.length + ' ကွက် လုံး ဖျက်မလား? (စုစုပေါင်း ' + total + ')')) return;
        try {
            for (const id of ids) {
                await db.del('lottery_records', id);
                await sync.mutate('delete', 'lottery_records', { id });
            }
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
    if (typeof syncEntrySaveGate === 'function') syncEntrySaveGate();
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
    var KEY = 'boardRestore_2dMasterOffline_v1', TTL = 12 * 60 * 60 * 1000;
    var restoring = false, restoreDone = false, cancelled = false, lastCore = '';
    function el(id) { return document.getElementById(id); }
    function hash(s) { s = String(s || ''); var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
    function owner() { try { return hash(localStorage.getItem('off_install_id') || 'local'); } catch (e) { return ''; } }
    function read() { try { var r = JSON.parse(localStorage.getItem(KEY) || 'null'); return (r && r.v === 1) ? r : null; } catch (e) { return null; } }
    function clearSaved() { lastCore = ''; try { localStorage.removeItem(KEY); } catch (e) {} }
    function capture() { var main = el('page-main');
      if (!main || !main.classList.contains('active')) return null;
      var entryOpen = !!(el('tab-entry') && el('tab-entry').classList.contains('active'));
      if (!entryOpen) return null;
      return {
        view: 'entry',
        session: state.activeSessionId || '',
        person: (el('entryPlayerSelect') || {}).value || '',
        text: (el('boardTextarea') || {}).value || ''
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
        if (!state.sessions.length) return false;
        if (!state.sessions.some(function (s) { return s.id === saved.session; })) return 'discard';
        await openEntry(saved.session);
        var person = saved.person || '';
        var entrySel = el('entryPlayerSelect');
        var hasPerson = !!(person && entrySel && Array.from(entrySel.options).some(function (o) { return o.value === person; }));
        if (hasPerson) {
          entrySel.value = person;
          onEntryPersonPicked(); renderEntryPlayerPanel(); syncEntryBoardPerson('entry');
        }
        if (saved.text) {
          var ta = el('boardTextarea');
          if (ta) ta.value = saved.text || '';
          updateBoardPreview();
          if (typeof syncEntrySaveGate === 'function') syncEntrySaveGate();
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

