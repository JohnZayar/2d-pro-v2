/**
 * app.js — 2D Master Pro v2 (server-direct rebuild, Pho Oct 27)
 * PocketBase IS the source of truth for the UI; no local-first layer,
 * no sync queue, no background pull. Realtime events refresh the visible view.
 */
import * as pb from '../shared/pb.js?v=5';
import * as direct from '../shared/direct.js?v=1';
import { parseBoard, parseBoardReport, parseLine, boardLineGroups } from '../shared/parser.js?v=47';
import {
    formatMoney, formatDateStr, getWeekMondayStr, remainingDigits,
    uid, showToast, escHtml, extractDigits, agentEmailFor, agentPasswordFor,
    agentEmailForNum, agentPasswordForNum, agentCodeFor, parseAgentCode, generateAgentSecret
} from '../shared/utils.js?v=7';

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
    boardSessionId: null,
    editingAgentId: null,
    voucherSessionId: null,
    weeklyOffset: 0,
    overSessionId: null,
    lastVoucherText: '',
    lastVoucherModel: null, // v229: structured voucher model for the receipt-image share
    lastOverText: '',
};

const $ = (id) => document.getElementById(id);
/** Null-safe listener (version-skew guard): stale cached HTML may lack a newer element. */
function on(id, ev, fn) { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); }

/* ================= BOOT ================= */

document.addEventListener('DOMContentLoaded', init);

/** Server-direct winning-number lookup: one session's winning numbers.
 *  Server ids ARE the session ids now (no local/_pbId split), so a plain
 *  session filter matches. Sorted by created so wins[0] is the earliest,
 *  as before. Throws on a failed read — callers must never treat a failure
 *  as "no winning number". */
async function _getWins(sessionId) {
    return direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
}

async function init() {
    window.appReady = true; // Pho Oct 18: signals app.js loaded (for offline screen)
    bindUI();
    pb.loadBaseUrl(); // custom server URL override (if Pho set one)
    pb.loadAuth();
    // Server-direct: no local DB to open — PocketBase is the source of truth.

    if (pb.isLoggedIn()) {
        try {
            state.user = await pb.refreshAuth();
        } catch (e) {
            // Invalid token → must log in again. Network/tunnel down →
            // keep the cached user and continue (server loads below will
            // toast on failure; no line = no Master in server-direct).
            if (e && (e.code === 401 || e.code === 403)) {
                // v257 (Pho Dec 15): dead token must NOT ask for login again —
                // fall through to the saved-credentials auto-login below.
                console.warn('token invalid, auto re-login with saved credentials');
                await pb.logout();
                state.user = null;
            } else {
                console.warn('refresh failed (offline?), continuing cached:', e.message);
                state.user = pb.getUser();
            }
        }
        if (state.user && pb.isLoggedIn()) {
            if (state.user.disabled || (state.user.trialUntil && Date.now() > state.user.trialUntil)) {
                await pb.logout();
                localStorage.removeItem('v2_saved_email');
                localStorage.removeItem('v2_saved_pass');
                showPage('page-login');
                return;
            }
            await enterApp();
            return;
        }
    }
    // Try auto-login with saved credentials (Pho: stay logged in)
    try {
        const savedEmail = localStorage.getItem('v2_saved_email');
        const savedPass = localStorage.getItem('v2_saved_pass');
        if (savedEmail && savedPass) {
            state.user = await pb.login(savedEmail, savedPass);
            if (state.user.disabled) {
                await pb.logout();
                localStorage.removeItem('v2_saved_email');
                localStorage.removeItem('v2_saved_pass');
                showPage('page-login');
                return;
            }
            if (state.user.trialUntil && Date.now() > state.user.trialUntil) {
                await pb.logout();
                localStorage.removeItem('v2_saved_email');
                localStorage.removeItem('v2_saved_pass');
                showPage('page-login');
                return;
            }
            localStorage.setItem('v2_last_user_id', state.user.id);
            await enterApp();
            return;
        }
    } catch (e) { /* auto-login failed, show login page */ }
    showPage('page-login');
}

function showPage(id) {
    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    $(id).classList.add('active');
}

function bindUI() {
    $('loginBtn').addEventListener('click', doLogin);
    $('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });

    $('fabSession').addEventListener('click', openSessionModal);
    $('nsSave').addEventListener('click', saveSession);

    $('boardPaste').addEventListener('click', async () => {
        try {
            const t = await navigator.clipboard.readText();
            if (t) { $('boardText').value = t; renderBoardLineCheck(); }
        } catch (e) { showBoardPasteHint(); }
    });
    $('boardText').addEventListener('input', () => { hideBoardPasteHint(); renderBoardLineCheck(); });
    // v236 (Pho Dec 12): phone keyboard only on DOUBLE-tap of the board
    // box — a single tap must not raise it. inputmode=none suppresses
    // the keyboard (long-press Paste still works); double-tap removes
    // it and refocuses; blur restores it for the next open.
    let boardLastTap = 0, boardKbArmed = false;
    $('boardText').addEventListener('click', () => {
        const now = Date.now();
        if (now - boardLastTap < 400) {
            const ta = $('boardText');
            boardKbArmed = true;
            ta.removeAttribute('inputmode');
            ta.blur();
            setTimeout(() => { ta.focus(); boardKbArmed = false; }, 50);
        }
        boardLastTap = now;
    });
    $('boardText').addEventListener('blur', () => {
        if (boardKbArmed) { boardKbArmed = false; return; }
        $('boardText').setAttribute('inputmode', 'none');
    });
    on('boardSave', 'click', saveBoard); // v251: Save beside picker; null-safe on() (skew)
    on('boardClearAll', 'click', clearBoard);
    document.querySelectorAll('[data-close]').forEach((b) => {
        b.addEventListener('click', () => { const m = b.closest('.modal'); if (m && m.id === 'modal-board') clearScanPhoto(); m.classList.remove('open'); });
    });

    $('winSave').addEventListener('click', saveWinning);
    $('limitSave').addEventListener('click', saveLimit);
    $('addAgentBtn').addEventListener('click', () => openAgentModal(null));
    $('agSave').addEventListener('click', saveAgent);

    $('syncNowBtn').addEventListener('click', () => manualRefresh());
    $('logoutBtn').addEventListener('click', doLogout);
    const resetBtn = $('resetAppBtn');
    if (resetBtn) resetBtn.addEventListener('click', resetApp);
    const wipeBtn = $('nuclearWipeBtn');
    if (wipeBtn) wipeBtn.addEventListener('click', nuclearWipe);
    $('buyerCreateBtn').addEventListener('click', createBuyerAccount);
    const agentCreateBtn = $('agentCreateBtn');
    if (agentCreateBtn) agentCreateBtn.addEventListener('click', () => window.createAgentAccount());
    const buyerRefreshBtn = $('buyerRefreshBtn');
    if (buyerRefreshBtn) buyerRefreshBtn.addEventListener('click', renderBuyerList);
    $('pwChangeBtn').addEventListener('click', changePassword);

    // vouchers / overlimit
    // v280: voucher session/person/Copy/Print/Share controls removed
    // (Pho crossed them) — vouchers follow the header session, person
    // cards native below. on() = null-safe vs stale cached HTML.
    $('homeDailyDate').addEventListener('change', (e) => { _homeDailyDate = e.target.value; renderHomeDaily(); });
    $('wkPrev').addEventListener('click', () => { state.weeklyOffset = (state.weeklyOffset || 0) - 1; renderWeekly(); });
    $('wkNext').addEventListener('click', () => { state.weeklyOffset = (state.weeklyOffset || 0) + 1; renderWeekly(); });
    // v281: whole-list overCopyBtn removed; Copy is per အပိုင်း beside Share.
    // v230: share-first-then-confirm-then-deduct. Null-safe on()
    // (version-skew guard): a stale cached HTML may lack the new buttons.
    on('overDeductBtn', 'click', confirmOverDeduct);
    on('overDeductNoBtn', 'click', cancelOverDeduct);
    // Changing the bookie discards anything staged for the old bookie.
    on('overBookieSelect', 'change', discardOverShare);
    // v231: chunk-size toggle pills (small, tap again deselects).
    on('overChunk10', 'click', () => toggleOverChunkSize(10));
    on('overChunk20', 'click', () => toggleOverChunkSize(20));
    on('overChunk30', 'click', () => toggleOverChunkSize(30));
    // v231: custom person picker panels (entry + board modal). Null-safe:
    // a stale cached HTML may lack the new fields.
    on('entryPlayerField', 'click', toggleEntryPlayerPanel);
    on('boardTargetField', 'click', toggleBoardPlayerPanel);
    // Tap outside closes any open picker panel.
    document.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        if (!t.closest('#entryPlayerFieldWrap')) { const p = $('entryPlayerPanel'); if (p) p.hidden = true; }
        if (!t.closest('#boardTargetFieldWrap')) { const p = $('boardTargetPanel'); if (p) p.hidden = true; }
    });
    // Server URL UI removed (hardcoded to https://api.23ledger.com)
}

/* ================= AUTH ================= */

async function doLogin() {
    const email = $('loginEmail').value.trim();
    const pass = $('loginPass').value;
    $('loginError').textContent = '';
    if (!email || !pass) { $('loginError').textContent = 'Email နဲ့ Password ထည့်ပါ'; return; }
    $('loginBtn').disabled = true;
    try {
        state.user = await pb.login(email, pass);
        // Block disabled buyers (suspended by admin for non-payment etc.)
        if (state.user.disabled) {
            await pb.logout();
            $('loginError').textContent = 'အကောင့် ပိတ်ထားပါတယ် — admin ကို ဆက်သွယ်ပါ';
            return;
        }
        // Trial (Pho Nov 2): expired trial accounts close like disabled ones.
        if (state.user.trialUntil && Date.now() > state.user.trialUntil) {
            await pb.logout();
            $('loginError').textContent = 'အစမ်းရက်ပြည့်ပြီ';
            return;
        }
        // If different user from last session, clear local DB to prevent data leakage
        const lastUserId = localStorage.getItem('v2_last_user_id');
        if (lastUserId && lastUserId !== state.user.id) {
            try { indexedDB.deleteDatabase('2dProV2'); } catch (e) { /* ignore */ }
            // Wait a moment for deletion, then reload to reinitialize clean DB
            localStorage.setItem('v2_last_user_id', state.user.id);
            location.reload();
            return;
        }
        localStorage.setItem('v2_last_user_id', state.user.id);
        // Save credentials for auto-login (Pho requested persistent login)
        try {
            localStorage.setItem('v2_saved_email', email);
            localStorage.setItem('v2_saved_pass', pass);
        } catch (e) { /* ignore */ }
        await enterApp();
    } catch (e) {
        $('loginError').textContent = e.code === 'NETWORK_ERROR'
            ? 'အင်တာနက် မရပါ — ချိတ်စစ်ပါ'
            : 'ဝင်မရပါ — Email/Password စစ်ပါ';
    } finally {
        $('loginBtn').disabled = false;
    }
}

async function doLogout() {
    if (!confirm('ထွက်မှာလား?')) return;
    try {
        localStorage.removeItem('v2_saved_email');
        localStorage.removeItem('v2_saved_pass');
    } catch (e) { /* ignore */ }
    await pb.logout();
    localStorage.removeItem('v2_active_session');
    // Clear local DB — prevents next user from seeing previous user's cached data
    try {
        indexedDB.deleteDatabase('2dProV2');
    } catch (e) { /* ignore */ }
    location.reload();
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
    // Server-direct (Pho Oct 27): sync.isOnline() was literally
    // `navigator.onLine !== false` — same gate without the sync module.
    if (!pb.isLoggedIn() || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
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
        // Pho Oct 28: NO auto Agent 1. Buyer creates their own agents when
        // needed (up to 5 via Agent management) — Admin must never have to
        // remember/relay an agent code for a buyer.
        resultEl.style.display = '';
        resultEl.innerHTML =
            '<div style="background:#052e16;border:1px solid #16a34a;border-radius:8px;padding:10px;margin-top:8px">' +
            '<div style="color:#4ade80;font-weight:bold">✅ Buyer account ရပြီ</div>' +
            '<div class="mt">Email: <b>' + escHtml(email) + '</b></div>' +
            '<div>Temp password: <b style="font-size:17px;letter-spacing:1px">' + escHtml(tmp) + '</b></div>' +
            '<div class="small muted mt">Buyer ကို ပို့ပေးပါ — သူ Settings မှာ password ချိန်းရမယ်</div>' +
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

/* Trial (Pho Nov 2): set a 7-day trial, or convert to paid by clearing trialUntil. */
window.setBuyerTrial = async function setBuyerTrial(userId) {
    if (!confirm('ဒီ buyer ကို စမ်း ၇ ရက် ပေးမလား?')) return;
    try { await pb.update('users', userId, { trialUntil: Date.now() + 7 * 86400000 }); renderBuyerList(); }
    catch (e) { showToast('❌ ' + (e.message || 'error')); }
}
window.clearBuyerTrial = async function clearBuyerTrial(userId) {
    if (!confirm('ဒီ buyer ကို paid ဖြစ်အောင် ပြောင်းမလား? (စမ်း အကန့် ဖြုတ်မယ်)')) return;
    try { await pb.update('users', userId, { trialUntil: null }); renderBuyerList(); }
    catch (e) { showToast('❌ ' + (e.message || 'error')); }
}
/* Trial banner (Pho Nov 2): in-app reminder while 2 or fewer days remain. */
function renderTrialBanner2d() {
    const el = $('trialBanner2d'); if (!el) return;
    const tu = state.user && state.user.trialUntil;
    if (!tu) { el.style.display = 'none'; el.textContent = ''; return; }
    const dl = Math.ceil((tu - Date.now()) / 86400000);
    if (dl > 2) { el.style.display = 'none'; el.textContent = ''; return; }
    el.style.display = '';
    el.textContent = dl > 0 ? ('စမ်း ' + dl + ' ရက် ကျန်တယ် — ဝယ်ဖို့ ဆက်သွယ်ပါ') : 'အစမ်းရက်ပြည့်ပြီ';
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
        // Trial auto-close (Pho Nov 2): disable expired trial buyers
        // (+ their agents, same cascade as toggleBuyerDisabled) whenever
        // the seller lists buyers. Paid rows (no trialUntil) untouched;
        // already-disabled rows never re-patched. Local objects updated
        // so the rendered table shows ပိတ် immediately.
        for (const b of buyers) {
            if (b.trialUntil && !b.disabled && b.trialUntil < Date.now()) {
                try {
                    await pb.update('users', b.id, { disabled: true });
                    b.disabled = true;
                    const tid = typeof b.tenant === 'string' ? b.tenant : (b.tenant && b.tenant.id);
                    if (tid) {
                        for (let n = 1; n <= 5; n++) {
                            try {
                                const agentEmail = agentEmailForNum(tid, n);
                                const agents = await pb.list('users', { filter: `email="${agentEmail}"`, perPage: 1 });
                                const agent = (agents.items || agents)[0];
                                if (agent) await pb.update('users', agent.id, { disabled: true });
                            } catch (e) { /* agent n may not exist */ }
                        }
                    }
                } catch (e) { /* backstop must never block the list */ }
            }
        }
        let html = '<div style="overflow-x:auto"><table class="v-table"><thead><tr><th>Email</th><th>ဆိုင်</th><th>Agent</th><th>အခြေအနေ</th><th></th></tr></thead><tbody>';
        for (const b of buyers) {
            const disabled = !!b.disabled;
            const tenantId = typeof b.tenant === 'string' ? b.tenant : (b.tenant && b.tenant.id);
            const limit = limitMap[tenantId] || 5;
            const tu = b.trialUntil;
            let trialTxt = '';
            if (tu) { const dl = Math.ceil((tu - Date.now()) / 86400000); trialTxt = dl > 0 ? ('စမ်း ' + dl + ' ရက် ကျန်') : 'စမ်း ရက်ပြည့်'; }
            html += '<tr>' +
                '<td>' + escHtml(b.email) + '</td>' +
                '<td>' + escHtml(b.name || '') + '</td>' +
                '<td><button class="btn small gray" onclick="editAgentLimit(\'' + (tenantId || '') + '\',' + limit + ')">' + limit + ' ✏️</button></td>' +
                '<td>' + (disabled ? '<span style="color:#ef4444">🔴 ပိတ်</span>' : '<span style="color:#4ade80">🟢 ဖွင့်</span>') + (trialTxt ? '<br><span>' + trialTxt + '</span>' : '') + '</td>' +
                '<td style="white-space:nowrap"><button class="btn small ' + (disabled ? 'gray' : 'red') + '" style="padding:4px 8px;font-size:13px" onclick="toggleBuyerDisabled(\'' + b.id + '\',' + (!disabled) + ')">' + (disabled ? 'ဖွင့်' : 'ပိတ်') + '</button>' +
                '<button class="btn small" style="padding:4px 8px;font-size:13px;background:#374151;color:#fca5a5;border:1px solid #4b5563;margin-left:4px" onclick="deleteBuyerAccount(\'' + b.id + '\',\'' + escHtml(b.email).replace(/'/g, "\\'") + '\')">×</button><button class="btn small gray" style="padding:4px 8px;font-size:13px;margin-left:4px" onclick="setBuyerTrial(\'' + b.id + '\')">စမ်း ၇ ရက်</button>' + (tu ? '<button class="btn small gray" style="padding:4px 8px;font-size:13px;margin-left:4px" onclick="clearBuyerTrial(\'' + b.id + '\')">paid ဖြစ်</button>' : '') + '</td>' +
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

/* ============ PASSWORD CHANGE ============ */
async function changePassword() {
    const oldEl = $('pwOld'), newEl = $('pwNew'), new2El = $('pwNew2');
    const btn = $('pwChangeBtn');
    const oldPw = oldEl.value, newPw = newEl.value, newPw2 = new2El.value;
    if (!oldPw || !newPw || !newPw2) { showToast('အကုန်ဖြည့်ပါ'); return; }
    if (newPw.length < 8) { showToast('အသစ် ၈ လုံးအထက် ဖြစ်ရမယ်'); return; }
    if (newPw !== newPw2) { showToast('အသစ် ၂ ခု မတူဘူး'); return; }
    if (!state.user || !state.user.id) { showToast('ဝင်မထားဘူး'); return; }
    btn.disabled = true;
    btn.textContent = 'ချိန်းနေတယ်…';
    try {
        // Pho Oct 28: send current tenant so the users Update rule's
        // self-branch (body.tenant = data.tenant) passes; without it a
        // buyer can never update their own row (404).
        const selfTenant = state.tenantPbId || (state.user && (typeof state.user.tenant === 'string' ? state.user.tenant : (state.user.tenant && state.user.tenant.id)));
        await pb.update('users', state.user.id, Object.assign({
            oldPassword: oldPw,
            password: newPw,
            passwordConfirm: newPw2
        }, selfTenant ? { tenant: selfTenant } : {}));
        oldEl.value = ''; newEl.value = ''; new2El.value = '';
        try {
            if (localStorage.getItem('v2_saved_email') === (state.user && state.user.email)) {
                localStorage.setItem('v2_saved_pass', newPw);
            }
        } catch (e) { /* ignore */ }
        showToast('✅ Password ချိန်းပြီးပြီ');
    } catch (e) {
        console.warn('password change failed', e);
        showToast('မရဘူး: ' + (e.message || 'error'));
    } finally {
        btn.disabled = false;
        btn.textContent = 'ချိန်းမယ်';
    }
}

async function enterApp() {
    // Show loading while the server data loads — ensures data is present on
    // first login (fixes the "login twice" issue where an empty view rendered
    // before data arrived).
    showPage('page-main');
    // Pho Oct 28: tenant/shop name chip in the topbar — always visible so
    // the signed-in account can never be mistaken (buyer user.name = shop name).
    try {
        const chip = $('shopChip');
        const shopName = (state.user && state.user.name || '').trim();
        if (chip) {
            if (shopName) { chip.textContent = '🏪 ' + shopName; chip.style.display = ''; }
            else chip.style.display = 'none';
        }
    } catch (e) { /* never block boot on the chip */ }
    const sessionList = $('sessionList');
    if (sessionList) sessionList.innerHTML = '<div class="empty">⏳ တင်နေတယ်… ခနစောင့်ပါ</div>';
    // Server-direct (Pho Oct 27): load straight from the server, no sync step.
    try {
        await ensureTenant();
    } catch (e) {
        console.warn('Initial load failed:', e.message);
    }
    // Load + render FIRST so the first view paints fast (Pho Oct 27: boot
    // maintenance was blocking first paint on a slow line). Maintenance runs
    // behind below — same work, same rules, just not blocking the UI.
    // Pho Oct 28 speed: sessions + agents are independent — load in parallel.
    await Promise.all([loadSessions(), loadAgents()]);
    await loadSettingsIntoUI();
    renderSessions();
    renderAgents();
    if (state.activeSessionId) renderLedger();
    updateSyncPill();
    renderTrialBanner2d();
    // Background maintenance (not awaited): old-record/winnings cleanup
    // (>2 weeks / >10 weeks, same rules as before) + date backfill so history
    // views survive session deletion. Failures only warn; next boot retries.
    // M3: SERIALIZED background maintenance (still non-blocking): cleanup
    // runs before backfill so backfill never races deletes on the same rows.
    // Pho Oct 28 speed: delay background maintenance so it never competes
    // with the home counts on a slow line (missed runs retry next boot).
    setTimeout(() => {
        cleanupOldRecords()
            .then(() => cleanupOldWinnings())
            .then(() => backfillDates())
            .catch((e) => console.warn('background maintenance failed:', e.message));
    }, 8000);
    // Realtime: server pushes changes in ~1-2s; refresh ONLY the visible view.
    // No polling loop, no full sync. The transport carries no collection info
    // (see _refreshOnRealtime), so each burst refreshes the current view.
    try {
        direct.directSubscribe(
            ['lottery_records', 'winning_numbers', 'sessions', 'agents'],
            () => { _drainRealtimeRefresh(); }
        );
    } catch (e) { /* realtime optional — foreground refresh covers it */ }
    // Foreground / reconnect: cheap backup refresh of the current view.
    window.addEventListener('online', () => { _drainRealtimeRefresh(); });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') _drainRealtimeRefresh();
    });
    // Web Share Target: Viber → Share → 2D Master lands the text here.
    handleSharedText();
    if (window.__boardRestoreTry) window.__boardRestoreTry();
    // Reminders: session-close countdown + winning-number nudge, every 30s.
    clearInterval(state.remindTimer);
    updateReminders().catch(() => {});
    state.remindTimer = setInterval(() => { updateReminders().catch(() => {}); }, 30000);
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
    openBoard(sid);
    const ta = $('boardText');
    if (ta) {
        ta.value = text.trim();
        renderBoardLineCheck();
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

        if (!hasWin && msLeft > 0 && msLeft <= 15 * 60 * 1000) {
            // ⏰ closing soon — countdown
            const mins = Math.max(1, Math.ceil(msLeft / 60000));
            html = `⏰ ${mins} မိနစ် အလို — ${escHtml(label)} ပိတ်တော့မယ်`;
            cls = 'warn';
            if (!_remindState.warned[s.id]) {
                _remindState.warned[s.id] = true;
                try { navigator.vibrate && navigator.vibrate([200, 100, 200]); } catch (e) {}
            }
            break;
        }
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
    // P1.1: Tenant ID comes from the user record's `tenant` relation field.
    // Do NOT list the tenants collection — it has no `tenant` field, so the
    // tenant-aware API rule can never match and the list always comes back empty.
    let tenantPbId = state.user && state.user.tenant;
    if (tenantPbId && typeof tenantPbId === 'object') tenantPbId = tenantPbId.id;

    if (!tenantPbId) {
        // User record may be stale — refresh auth to get the latest tenant link.
        try {
            state.user = await pb.refreshAuth();
            tenantPbId = state.user && state.user.tenant;
            if (tenantPbId && typeof tenantPbId === 'object') tenantPbId = tenantPbId.id;
        } catch (e) { console.warn('tenant refresh failed:', e.message); }
    }

    if (tenantPbId) {
        state.tenantId = tenantPbId;
        state.tenantPbId = tenantPbId;
        // Server-direct: no local tenant row to cache — the user record IS
        // the tenant link, and server API rules enforce the isolation.
    } else {
        // Fallback for users with no tenant link (should not happen for Pho).
        // Server-direct: NEVER mint a fake local tenant id — server queries
        // would silently return nothing (or orphan writes). Reuse the cached
        // tenant from a previous login if present, else leave it empty and
        // let the server API rules decide (views toast on failure).
        console.warn('No tenant on user record — using cached tenant if any');
        try {
            const cached = localStorage.getItem('v2_tenant:' + (state.user && state.user.id));
            if (cached) { state.tenantId = cached; state.tenantPbId = cached; }
        } catch (e) { /* ignore */ }
    }

    try {
        const userKey = 'v2_tenant:' + (state.user && state.user.id);
        localStorage.setItem(userKey, state.tenantId);
    } catch (e) { /* ignore */ }
    const lc = $('linkCode');
    if (lc) lc.textContent = state.tenantPbId;
    const lcHome = $('linkCodeHome');
    if (lcHome) lcHome.textContent = state.tenantPbId;
    const lcDrawer = $('linkCodeDrawer');
    if (lcDrawer) lcDrawer.textContent = state.tenantPbId;
    // Load the agent list for this tenant (buyer's own agents)
    renderAgentList().catch(() => {});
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


/** Auto-ack batches for Agent "Ok" display. Runs after realtime record
 *  events (and manual refresh). Writes to batch_acks. */
/* Pho Oct 18: ANY Master user writes acks for their own tenant's batches
   (was restricted to johnzyt7@gmail.com only — broke for Mkl etc.) */
async function writeBatchAcks() {
    try {
        if (!pb.isLoggedIn()) return;
    } catch (e) { return; }
    try {
        // Pho Oct 21: scan ALL records, not just the newest 100 — a batch
        // that fell out of the 100-record window never got its ack and was
        // never re-checked (TL batch 2, 156 records, stayed Ok-less while
        // batches 1, 3, 4 were acked).
        const res = await pb.listAll('lottery_records', { sort: '-created' });
        const records = res.items || res;
        const seen = new Map();
        for (const r of records) {
            if (!r.agent_name || !r.batch_no) continue;
            const tenantId = r.tenant || '';
            const batchKey = [r.agent_name, r.player_name || '', r.batch_no, r.session].join('|');
            if (!seen.has(batchKey)) seen.set(batchKey, { r, tenantId, batchKey });
        }
        for (const [batchKey, { r, tenantId }] of seen) {
            try {
                const ex = await pb.list('batch_acks', { filter: `batch_key="${batchKey}"`, perPage: 1 });
                if (!(ex.items || ex).length) {
                    await pb.create('batch_acks', {
                        batch_key: batchKey,
                        agent_name: r.agent_name,
                        player_name: r.player_name || '',
                        batch_no: Number(r.batch_no) || 0,
                        session: r.session || '',
                        tenant: tenantId
                    });
                }
            } catch (e) { /* skip */ }
        }
    } catch (e) { /* skip */ }
}

/* ================= SERVER-DIRECT REFRESH (Pho Oct 27) =================
 * No sync, no pull, no polling. PocketBase realtime pushes a change event;
 * the visible view re-renders from the server. NOTE on the transport:
 * pb.js realtimeSubscribe fires its callback with NO arguments (named
 * per-topic listeners funnel into the same no-arg handler), so the app
 * cannot tell WHICH collection changed without changing shared pb.js
 * (live-app code — deliberately untouched). The mapping is therefore
 * collection-agnostic by necessity: each burst refreshes the session list
 * (keeps every view's session lookup fresh) + ONLY the visible view's
 * loader. Nothing else re-renders, nothing reloads the page. Bursts
 * coalesce: events arriving mid-refresh set a flag for one follow-up run. */

/** Re-render ONLY the currently visible tab (mirror of switchTab's renders,
 *  without pane toggling or nav-stack pushes). Static tabs render nothing. */
async function refreshCurrentTab() {
    switch (currentTab) {
        case 'sessions': await loadSessions(); renderSessions(); break;
        case 'entry': await renderEntry(); break;
        case 'ledger': await renderLedger(); break;
        case 'agents': await loadAgents(); renderAgents(); loadAgentLinksAndUsers().then(() => renderAgents()); break;
        case 'vouchers': await renderVouchers(); break;
        case 'akan': await renderOverlimit(); break;
        case 'winning': await renderWinningHome(); break;
        case 'weekly': await renderWeekly(); break;
        case 'daily': await renderHomeDaily(); break;
        default: break; // home, formula, settings: static, nothing to refresh
    }
}

/** One realtime burst: fresh session list (unless already on the sessions
 *  tab, where refreshCurrentTab loads it) + the visible view's loader.
 *  View loaders toast on their own read failures; a failure here only logs. */
async function _refreshOnRealtime() {
    if (!pb.isLoggedIn()) return;
    try {
        if (currentTab !== 'sessions') await loadSessions();
        await refreshCurrentTab();
    } catch (e) {
        console.warn('[master] realtime refresh failed:', e.message);
    }
    // Auto-ack (background, unawaited): Agent "Ok" badges still need acks
    // written when agent records arrive — previously fullSync did this after
    // every pull. Coalesced so a burst of record events runs it once.
    _runAcksCoalesced();
}

let _rtRunning = false;
let _rtPending = false;
async function _drainRealtimeRefresh() {
    if (!pb.isLoggedIn()) return;
    if (_rtRunning) { _rtPending = true; return; }
    _rtRunning = true;
    try {
        do {
            _rtPending = false;
            await _refreshOnRealtime();
        } while (_rtPending);
    } finally {
        _rtRunning = false;
    }
}

/** Coalesced ack runner: at most one writeBatchAcks run at a time; an event
 *  arriving mid-run schedules exactly one follow-up run. */
let _acksRunning = false;
let _acksPending = false;
async function _runAcksCoalesced() {
    if (_acksRunning) { _acksPending = true; return; }
    _acksRunning = true;
    try {
        do {
            _acksPending = false;
            await writeBatchAcks();
        } while (_acksPending);
    } catch (e) {
        console.warn('Ack failed:', e.message);
    } finally {
        _acksRunning = false;
    }
}

/** Server-direct: no sync queue anymore, so no pill.
 *  Kept as a no-op so existing call sites keep working; hides the pill
 *  element whenever it runs. */
async function updateSyncPill() {
    try { const pill = $('syncPill'); if (pill) pill.style.display = 'none'; } catch (e) { /* ignore */ }
}

/** Server-direct manual refresh (Settings "Sync လုပ်မယ်" button + pill tap):
 *  reload the lists + the current view. No queue, no sync — the button's
 *  label and toasts stay the same. */
async function manualRefresh() {
    try {
        await loadSessions();
        await loadAgents();
        await refreshCurrentTab();
        await _runAcksCoalesced();
        showToast('✅ Sync ပြီးပြီ');
    } catch (e) {
        showToast('❌ Sync မရပါ: ' + (e.message || e));
    }
    updateSyncPill();
}
window.syncNowManual = manualRefresh;

/* ================= SETTINGS ================= */


/** Server-direct (Pho Oct 27): server rows carry ISO `updated`, not numeric
 * `_updated`. Normalize so the existing newest-first sort comparators keep
 * working unchanged. */
function normServerRows(rows) {
    return (rows || []).map((r) => Object.assign({}, r, {
        _updated: r.updated ? Date.parse(r.updated) : (r._updated || 0),
    }));
}

async function getSetting(key, fallback) {
    try {
        const all = normServerRows(await direct.withRetry(() => direct.directList('app_settings', state.tenantPbId)));
        const matches = all.filter((r) => r.key === key);
        if (!matches.length) return fallback;
        matches.sort((a, b) => (b._updated || 0) - (a._updated || 0));
        const v = matches[0].value;
        return v === undefined ? fallback : v;
    } catch (e) { return fallback; }
}

async function setSetting(key, value) {
    const all = normServerRows(await direct.withRetry(() => direct.directList('app_settings', state.tenantPbId)));
    const matches = all.filter((r) => r.key === key);
    matches.sort((a, b) => (b._updated || 0) - (a._updated || 0));
    const rec = matches[0];
    if (rec) {
        await direct.withRetry(() => direct.directSave('app_settings', Object.assign({}, rec, { value: String(value) })));
    } else {
        const settingId = uid(); // M2: mint ONCE outside withRetry so a lost-response retry re-sends the same id
        await direct.withRetry(() => direct.directCreate('app_settings', { id: settingId, tenant: state.tenantPbId, key, value: String(value) }));
    }
}

/** Pho Oct 21: Agent-account links + money resolver.
 *  A registry person (agents) may be linked to a PocketBase agent ACCOUNT
 *  (users). Link lives in app_settings: key 'agentlink_<userId>' -> agents id.
 *  Commission/payout must follow the LINK (ID), not spelling alone:
 *  'Kyaw Soe' vs 'kyawsoe' must never change the rates. */
async function loadAgentLinksAndUsers() {
    // Pho Oct 28 speed: the two lists are independent — fetch in parallel.
    const _linksTask = (async () => {
    try {
        // Server-direct (Pho Oct 27): links live in server app_settings.
        const all = await direct.withRetry(() => direct.directList('app_settings', state.tenantPbId));
        const links = {};
        for (const r of all) {
            if (r.key && r.key.indexOf('agentlink_') === 0 && r.value) links[r.key.slice(10)] = r.value;
        }
        state.agentLinks = links;
    } catch (e) { if (!state.agentLinks) state.agentLinks = {}; }
    })();
    const _usersTask = (async () => {
    try {
        let tenantId = state.tenantPbId;
        if (!tenantId && state.user && state.user.tenant) tenantId = typeof state.user.tenant === 'string' ? state.user.tenant : state.user.tenant.id;
        if (tenantId && pb.isLoggedIn()) {
            const res = await pb.list('users', { perPage: 100 });
            const allUsers = (res.items || res);
            state.agentUsers = allUsers.filter((u) => {
                const uTenant = typeof u.tenant === 'string' ? u.tenant : (u.tenant && u.tenant.id);
                if (uTenant !== tenantId) return false;
                const nm = (u.name || '').trim();
                if (nm.toLowerCase().startsWith('agent ')) return true;
                const em = (u.email || '').toLowerCase();
                return em.startsWith('agent_' + tenantId.toLowerCase() + '_') && em.endsWith('@2dpro.local');
            }).map((u) => {
                const em = (u.email || '').match(/_(\d+)@2dpro\.local$/i);
                const nm = (u.name || '').match(/agent\s+(\d+)/i);
                return { id: u.id, name: u.name || '', num: em ? parseInt(em[1], 10) : (nm ? parseInt(nm[1], 10) : 0) };
            }).sort((a, b) => (a.num || 999) - (b.num || 999));
        }
    } catch (e) { if (!state.agentUsers) state.agentUsers = []; }
    })();
    await Promise.all([_linksTask, _usersTask]);
}

const _normName = (s) => (s || '').toLowerCase().replace(/\s+/g, '');

/** Resolve the registry person whose commission/payout applies to a bucket.
 *  Order: 1) bucket 'id:' key -> registry by ID. 2) agent account (exact name)
 *  -> saved link -> registry by ID. 3) exact registry name. 4) normalized
 *  name (case/space-insensitive) via link, then registry. */
function resolveAgentForBucket(pkey, label) {
    const agents = state.agents || [];
    if (pkey && pkey.indexOf('id:') === 0) {
        const a = agents.find((x) => x.id === pkey.slice(3));
        if (a) return a;
    }
    const links = state.agentLinks || {};
    const users = state.agentUsers || [];
    const byLink = (u) => (u && links[u.id]) ? (agents.find((x) => x.id === links[u.id]) || null) : null;
    let a = byLink(users.find((x) => (x.name || '') === label));
    if (a) return a;
    a = agents.find((x) => x.name === label);
    if (a) return a;
    const nl = _normName(label);
    if (nl) {
        a = byLink(users.find((x) => _normName(x.name) === nl));
        if (a) return a;
        a = agents.find((x) => _normName(x.name) === nl);
        if (a) return a;
    }
    return null;
}

/** 'Agent N' badge text for a linked registry person (or ''). */
function agentBadgeForPerson(personId) {
    const links = state.agentLinks || {};
    const users = state.agentUsers || [];
    for (const uid of Object.keys(links)) {
        if (links[uid] === personId) {
            const u = users.find((x) => x.id === uid);
            if (u) return u.num ? ('Agent ' + u.num) : (u.name || 'Agent');
            return 'Agent';
        }
    }
    return '';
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
    const prevTab = currentTab;
    const noPush = opts && opts.noPush;
    if (name !== currentTab) {
        if (!noPush) {
            navStack.push(currentTab);
            if (navStack.length > 30) navStack.shift();
        }
        currentTab = name;
    }
    document.querySelectorAll('.tabpane').forEach((p) => p.classList.remove('active'));
    $('tab-' + name).classList.add('active');
    // The entry keypad is a fixed overlay — hide it whenever leaving its tab.
    const ekp = $('entryKeypad');
    if (ekp && name !== 'entry' && !ekp.hidden) { ekp.hidden = true; $('entryKbToggle')?.classList.remove('active'); }
    // v231: leaving the entry tab also closes its picker panel.
    if (name !== 'entry') { const ep = $('entryPlayerPanel'); if (ep) ep.hidden = true; }
    // v230: leaving the over screen discards anything staged for deduct.
    if (name !== 'akan' && prevTab === 'akan') discardOverShare();
    if (name === 'ledger') renderLedger();
    if (name === 'entry') renderEntry();
    if (name === 'agents') { renderAgents(); loadAgentLinksAndUsers().then(() => renderAgents()); }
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

function openModal(id) {
    // The formula keypads are fixed overlays (z-index 900) that would cover the
    // modal sheet — hide them whenever any modal opens (e.g. 🏆 ပေါက်သီး).
    const ekp = $('entryKeypad');
    if (ekp && !ekp.hidden) { ekp.hidden = true; $('entryKbToggle')?.classList.remove('active'); }
    $(id).classList.add('open');
}
function closeModal(id) { if (id === 'modal-board') clearScanPhoto(); $(id).classList.remove('open'); }

function openGeneric(title, html) {
    $('genTitle').textContent = title;
    $('genBody').innerHTML = html;
    openModal('modal-generic');
}

/* ================= LIMIT DIALOG (per-session) ================= */

function sessionLimit(s) {
    return Number(s && s.limit) || 0;
}

/** Last entered session Limit (Pho Nov 14): a new session carries
 * forward the most recently updated session's Limit — never an
 * auto value. 0 when no Limit has ever been entered. */
function lastSessionLimit() {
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

async function saveLimit() {
    const v = Number($('limitInput').value) || 0;
    const s = state.sessions.find((x) => x.id === state.activeSessionId);
    if (s) {
        // Server-direct (Pho Oct 27): save to the server first, only then
        // show the new limit. The old local-first code had no failure path
        // (local put always succeeded, so it always showed the success toast).
        const oldLimit = s.limit;
        try {
            await direct.withRetry(() => direct.directSave('sessions', Object.assign({}, s, { limit: v })));
            s.limit = v;
            await loadSessions();
        } catch (e) {
            // Do not leave the UI showing an unsaved limit: keep the old
            // value (loadSessions refreshes from the server when it can).
            s.limit = oldLimit;
            try { await loadSessions(); } catch (_) { /* keep old value */ }
            closeModal('modal-limit');
            showToast('❌ ' + (e.message || e));
            renderLedger();
            return;
        }
    }
    closeModal('modal-limit');
    showToast('🚫 Limit ' + formatMoney(v) + ' သိမ်းပြီးပြီ');
    renderLedger();
}

/* ================= SESSIONS ================= */

async function loadSessions() {
    try {
        const rows = await direct.withRetry(() => direct.directList('sessions', state.tenantPbId, { sort: '-updated' }));
        state.sessions = normServerRows(rows)
            .sort((a, b) => (b._updated || 0) - (a._updated || 0));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        // Keep previous state.sessions — never blank the card list on a failed load.
    }
}

function sessionLabel(s) {
    return s.name || s.date || 'ပွဲ';
}

let _sessCountsToken = 0;
async function renderSessions() {
    const box = $('sessionList');
    await loadArchivedSessionIds();
    if (!state.sessions.length) {
        box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ<br>“+” နှိပ်ပြီး အသစ်ဖန်တီးပါ</div>';
        return;
    }
    const visible = state.sessions.filter((s) => !state.archivedSessionIds.has(s.id));
    if (!visible.length) {
        box.innerHTML = '<div class="empty">ပွဲတွေ Hide ထားပါတယ်</div>';
        return;
    }
    let html = '';
    const bulkable = bulkArchivableSessions();
    if (bulkable.length) {
        html += `<button class="btn small gray" id="bulkArchiveBtn">အဟောင်းတွေ Hide (${bulkable.length})</button>`;
    }
    // Server-direct (Pho Oct 27): card counts come from the server, not local DB.
    // Pho Oct 28 speed: render cards IMMEDIATELY, then fill counts from ONE
    // tenant-wide list (was: one full list per session, cards waited for all).
    for (let i = 0; i < visible.length; i++) {
        const s = visible[i];
        html += `<div class="card session-card">
            <div class="sname">${escHtml(sessionLabel(s))}</div>
            <div class="smeta" data-smeta="${s.id}">… မှတ်တမ်း · စုစုပေါင်း …</div>
            <div class="btn-grid">
                <button class="btn small" data-act="board" data-id="${s.id}">📝 ထိုးကွက်</button>
                <button class="btn small gray" data-act="ledger" data-id="${s.id}">📊 လယ်ဂျာ</button>
                <button class="btn small gray" data-act="win" data-id="${s.id}">🏆 ပေါက်သီး</button>
                <button class="btn small gray" data-act="daily" data-id="${s.id}">📑 Daily</button>
                <button class="btn small gray" data-act="vouchers" data-id="${s.id}">🧾 ဘောက်ချာများ</button>
                <button class="btn small gray" data-act="overlimit" data-id="${s.id}">🔴 အကျွံ</button>
                <button class="btn small gray" data-act="bigsmall" data-id="${s.id}">⚖️ ကြီးငယ်</button>
                <button class="btn small gray" data-act="blocked" data-id="${s.id}">🚫 ဒိုင်ပိတ်</button>
                <!-- v282: ALL Total button crossed OUT (Pho Dec 22).
                     openAllTotal code kept, no card button.
                     ပိတ်/ဖွင့် kept per Pho Dec 22 16:55 'မဖြုတ်ဘူး'. -->
                <button class="btn small ${s.closed ? 'gray' : 'red'}" data-act="toggleclose" data-id="${s.id}">${s.closed ? '🔓 ဖွင့်' : '🔴 ပိတ်'}</button>
                <button class="btn small gray" data-act="archive" data-id="${s.id}">Hide</button>
            </div>
        </div>`;
    }
    box.innerHTML = html;
    const bulkBtn = $('bulkArchiveBtn');
    if (bulkBtn) bulkBtn.addEventListener('click', bulkArchiveOldSessions);
    box.querySelectorAll('button[data-act]').forEach((b) => {
        b.addEventListener('click', () => sessionAction(b.dataset.act, b.dataset.id));
    });
    // Fill counts from one tenant-wide list (non-blocking; stale fills ignored).
    const myCountToken = ++_sessCountsToken;
    direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId))
        .then((all) => {
            if (myCountToken !== _sessCountsToken) return;
            const bySession = {};
            for (const r of all) {
                const sid = typeof r.session === 'string' ? r.session : (r.session && r.session.id);
                if (!sid) continue;
                (bySession[sid] || (bySession[sid] = [])).push(r);
            }
            box.querySelectorAll('[data-smeta]').forEach((el) => {
                const recs = bySession[el.dataset.smeta] || [];
                const total = recs.reduce((t, r) => t + (Number(r.amount) || 0), 0);
                el.textContent = `${recs.length} မှတ်တမ်း · စုစုပေါင်း ${formatMoney(total)}`;
            });
        })
        .catch(() => {
            if (myCountToken !== _sessCountsToken) return;
            box.querySelectorAll('[data-smeta]').forEach((el) => {
                el.textContent = `0 မှတ်တမ်း · စုစုပေါင်း ${formatMoney(0)}`;
            });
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
    else if (act === 'archive') archiveSession(id);
}

async function toggleSessionClose(id) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s) return;
    const newClosed = !s.closed;
    const action = newClosed ? 'ပိတ်' : 'ဖွင့်';
    if (!confirm(`ဒီပွဲကို ${action}မလား?`)) return;
    try {
        await direct.withRetry(() => direct.directSave('sessions', Object.assign({}, s, { closed: newClosed })));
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
    // Pho Oct 19: Session uniqueness — 1 tenant, 1 date, 1 timeType = max 1 session.
    // Prevents duplicate sessions (the 121-duplicate bug).
    // Server-direct (Pho Oct 27): the server IS the source — one server check
    // covers both old paths (local + server); the server toast survives.
    try {
        const list = await direct.withRetry(() => direct.directList('sessions', state.tenantPbId, {
            filter: `date="${dateStr}" && timeType="${timeType}"`,
        }));
        if (list.length > 0) {
            const se = list[0];
            closeModal('modal-session');
            setActiveSession(se.id);
            await loadSessions();
            renderSessions();
            showToast('⚠️ Server မှာ ရှိပြီးသား — ပြန်ယူလိုက်ပြီ');
            return;
        }
    } catch (e) { /* fall through to create */ }
    let s;
    try {
        const newSessionId = uid(); // M2: mint ONCE outside withRetry
        s = await direct.withRetry(() => direct.directCreate('sessions', {
            id: newSessionId, tenant: state.tenantPbId,
            name, date: dateStr, timeType, is_open: true, limit: lastSessionLimit(),
        }));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    closeModal('modal-session');
    setActiveSession(s.id);
    await loadSessions();
    renderSessions();
    showToast('✅ ပွဲ ဖန်တီးပြီးပြီ');
}

/** Archived session ids (Pho Oct 27): one app_settings row on the server per
 * hidden session, key 'archived_<sessionId>'. Session ids are globally
 * unique, so one buyer's archive can never hide another buyer's session.
 * Only the card hides — records, winnings and Daily/Weekly history are
 * untouched. Server-direct: no sync needed, every load reads the server. */
async function loadArchivedSessionIds() {
    try {
        const all = await direct.withRetry(() => direct.directList('app_settings', state.tenantPbId));
        const set = new Set();
        for (const r of all) {
            if (r.key && r.key.indexOf('archived_') === 0) set.add(r.key.slice(9));
        }
        state.archivedSessionIds = set;
    } catch (e) { if (!state.archivedSessionIds) state.archivedSessionIds = new Set(); }
    return state.archivedSessionIds;
}

/** Sessions the bulk-hide button covers: dated before today, never the
 * active session, not already archived. Unparseable dates are skipped. */
function bulkArchivableSessions() {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return state.sessions.filter((s) => {
        if (s.id === state.activeSessionId) return false;
        if (state.archivedSessionIds && state.archivedSessionIds.has(s.id)) return false;
        if (!s.date) return false;
        const parts = String(s.date).split('.');
        if (parts.length !== 3) return false;
        const d = new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]));
        return !isNaN(d.getTime()) && d < today;
    });
}

/** Bulk-hide old sessions (Pho Oct 27): buyers accumulate dozens of cards;
 * one tap clears the old ones. Cards only — records and history stay. */
async function bulkArchiveOldSessions() {
    await loadArchivedSessionIds();
    const targets = bulkArchivableSessions();
    if (!targets.length) { showToast('Hide စရာ မရှိပါ'); return; }
    if (!confirm(`ပွဲ ${targets.length} ခု Hide မှာလား?\nကဒ်ပဲ ပျောက်မယ် — စာရင်း၊ အချုပ်တွေ ကျန်မယ်။`)) return;
    try {
        for (const s of targets) {
            await setSetting('archived_' + s.id, state.tenantPbId || '');
            state.archivedSessionIds.add(s.id);
        }
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        await loadSessions();
        renderSessions();
        renderLedger();
        return;
    }
    await loadSessions();
    renderSessions();
    renderLedger();
    showToast(`${targets.length} ပွဲ Hide ပြီးပြီ`);
}

async function archiveSession(id) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s) return;
    if (!confirm(`"${sessionLabel(s)}" Hide မှာလား?\nကဒ်ပဲ ပျောက်မယ် — စာရင်း၊ ပေါက်သီး၊ အချုပ်တွေ ကျန်မယ်။`)) return;
    // Archive (Pho Oct 27): an app_settings row on the server — NOT a server
    // delete, so PocketBase's required-relation rule never blocks it, and
    // every device hides the card on its next load (no sync needed).
    // Records, winnings and Daily/Weekly history are untouched (they are
    // date-based, not card-based).
    try {
        await setSetting('archived_' + id, state.tenantPbId || '');
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    if (!state.archivedSessionIds) state.archivedSessionIds = new Set();
    state.archivedSessionIds.add(id);
    if (state.activeSessionId === id) {
        state.activeSessionId = null;
        localStorage.removeItem('v2_active_session');
    }
    await loadSessions();
    renderSessions();
    renderLedger();
    showToast('Hide ပြီးပြီ');
}

/* ================= DIGITAL BOARD ================= */

async function openBoard(sessionId) {
    state.boardSessionId = sessionId;
    const s = state.sessions.find((x) => x.id === sessionId);
    $('boardTitle').textContent = '📝 ထိုးကွက် — ' + (s ? sessionLabel(s) : '');
    $('boardTargetWrap').style.display = '';
    $('boardTargetWrap').querySelector('label').textContent = 'လူ';
    // v231: board person picker is the same custom panel as the entry
    // picker (bettors first, akan last in orange) — see renderBoardPersonOptions.
    renderBoardPersonOptions();
    $('boardText').value = '';
    clearScanPhoto();
    renderBoardLineCheck();
    openModal('modal-board');
    // v229: NO auto-paste — clipboard is read ONLY when the user taps the
    // Paste button (boardPaste). Never auto-read, never auto-insert.
    $('boardText').setAttribute('inputmode', 'none'); // v236: keyboard only on double-tap, no autofocus
}

/** Strict per-line check: parse must succeed AND every number must be 2-digit. Never guesses. */
/* Pho Oct 29 limit redesign: formula-derived lines are EXEMPT from the
   hot-number cap — only pure direct numbers are capped (အကြွေမရ,
   ဖော်မြူလာနဲ့ဆိုရ, အပူးလဲ ရ). Same list as Agent. အာ is NOT exempt
   (explicit-list reverse counts as direct, Pho Oct 29 15:06). */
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

function boardLineOk(line) {
    let parsed = [];
    try { parsed = parseLine(line); } catch (e) { parsed = []; }
    return parsed.length > 0 && parsed.every((p) => /^\d{2}$/.test(String(p.number)));
}

/** Per-line formula check: small ✅/❌ per line + (count) total. Never guesses. */
function showBoardPasteHint() {
    const ta = $('boardText');
    if (ta) ta.focus();
    let hint = document.getElementById('boardPasteHint');
    if (!hint) {
        hint = document.createElement('div');
        hint.id = 'boardPasteHint';
        hint.style.cssText = 'font-size:13px;color:var(--muted);margin-top:6px;';
        if (ta && ta.parentNode) ta.parentNode.insertBefore(hint, ta.nextSibling);
    }
    hint.textContent = 'ဒီနေရာမှာ ဖိထားပြီး Paste နှိပ်ပါ';
    hint.style.display = '';
}
function hideBoardPasteHint() {
    const hint = document.getElementById('boardPasteHint');
    if (hint) hint.style.display = 'none';
}

function renderBoardLineCheck() {
    const ta = $('boardText');
    const box = $('boardLineCheck');
    if (!ta || !box) return 0;
    const text = ta.value;
    if (!text.trim()) { box.innerHTML = ''; box.style.display = 'none'; return 0; }
    let html = '';
    let bad = 0;
    let totCount = 0, totMoney = 0;
    for (const _g of boardLineGroups(text)) { // v27: R-line / list continuation groups
        const line = _g.text;
        const ok = boardLineOk(line);
        if (!ok) bad++;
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
    // v252: rows scroll in .brows, Total fixed below it — never over a row.
    const totalHtml = totCount ? `<div class="bline total"><span class="tx">စုစုပေါင်း: ${totCount} ကွက် · ${formatMoney(totMoney)}</span></div>` : '';
    html = '<div class="brows">' + html + '</div>' + totalHtml;
    box.innerHTML = html;
    box.style.display = '';
    return bad;
}

/**
 Board clear-all (Pho Nov 4): one tap clears the whole board text + preview. No confirm. */
function clearBoard() {
    const ta = $('boardText');
    if (ta) ta.value = '';
    clearScanPhoto();
    hideScanInfo();
    renderBoardLineCheck();
}

let boardSaveInFlight = false;
async function saveBoard() {
    if (boardSaveInFlight) return;
    boardSaveInFlight = true;
    try { return await saveBoardDirect(); } finally { boardSaveInFlight = false; }
}
async function saveBoardDirect() {
    const sessionId0 = state.boardSessionId;
    const lk0 = await isSessionLocked(sessionId0);
    if (lk0.locked) { showToast('🔒 ' + lk0.reason + ' — ထည့် မရပါ'); return; }
    const text = $('boardText').value;
    // Strict per-line: only fully-valid lines are entered. Bad lines stay on
    // the board for fixing — never guess-entered.
    const okItems = [];
    const badLines = [];
    for (const _g of boardLineGroups(text)) { // v27: R-line / list continuation groups
        const line = _g.text;
        if (!boardLineOk(line)) { badLines.push(line); continue; }
        let parsed = [];
        try { parsed = parseLine(line); } catch (e) { parsed = []; }
        const isF = lineHasFormula(line);
        for (const p of parsed) okItems.push({...p, formula_text: line.trim(), _fromFormula: isF});
    }
    if (!okItems.length) { showToast('ထည့်တာ မမှန်ပါ — စစ်ပါ'); return; }
    const sessionId = state.boardSessionId;

    // Keep bad lines on the board for fixing (small ❌ list stays visible).
    const keepBadOpen = () => {
        $('boardText').value = badLines.join('\n');
        renderBoardLineCheck();
    };

    // Merged board (Pho Oct 28): direction follows the PICKED person, not the mode —
    // an akan person stages OUTGOING rows, everyone else stages INCOMING rows.
    // v231 (fix point 4): BOTH go into the SAME entry table — the separate
    // the separate akan entry screen is gone. Blocked-number cap is incoming-only, as before.
    const target = $('boardTarget').value;
    const picked = state.agents.find((a) => a.id === target);
    if (!picked) { showToast('❌ အမည် ရွေးပါ (မရွေးရင် တင်မရ)'); return; }
    const isAkan = (picked.person_type || 'agent') === 'akan';
    const personName = (picked.name || '').trim();
    if (!personName) { showToast('❌ အမည် ရွေးပါ (မရွေးရင် တင်မရ)'); return; }
    let allowedBoard = okItems;
    let blkMsg2 = '';
    if (!isAkan) {
        const blockedSet2 = new Set(getBlocked(sessionId));
        const hotOpenB = !!picked.hot_open;
        const capB = Number(picked.blocked_limit) || 0;
        const blockedHit2 = [];
        const overHit2 = [];
        allowedBoard = okItems.filter((it) => {
            const nn = String(it.number).padStart(2, '0');
            if (it._fromFormula) return true;
            if (!blockedSet2.has(nn)) return true;
            if (hotOpenB && (capB === 0 || (Number(it.amount) || 0) <= capB)) return true;
            if (hotOpenB) overHit2.push(nn); else blockedHit2.push(nn);
            return false;
        });
        const blkParts2 = [];
        if (blockedHit2.length) blkParts2.push([...new Set(blockedHit2)].join(', ') + ' ပိတ်');
        if (overHit2.length) blkParts2.push([...new Set(overHit2)].join(', ') + ' တကွက် ' + formatMoney(capB) + ' ကျော်');
        blkMsg2 = blkParts2.length ? ' (🚫 ' + blkParts2.join(' · ') + ')' : '';
    }
    if (!allowedBoard.length) { showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ' + blkMsg2); return; }
    // Pho Dec 15: ONE board — Digital Board Save saves DIRECTLY under the
    // board-picked person. No second entry-board Save (name split there
    // mis-filed records). Prior keyboard-staged rows are preserved untouched
    // and are NOT swept into this save.
    if (entryPending.length && state.activeSessionId && state.activeSessionId !== sessionId) {
        showToast('⚠️ အရင်ဘုတ်က စာရင်း ကျန်နေတယ် — အရင် Save/ဖျက် လုပ်ပါ'); return;
    }
    const priorPending = entryPending;
    entryPending = [];
    allowedBoard.forEach((it) => {
        addEntryUnique(personName, it.number, it.amount, isAkan ? 'akan' : 'pos', it.formula_text, it.line_idx, picked.id);
    });
    setActiveSession(sessionId);
    const result = await saveEntryBatch();
    const remaining = entryPending;
    if (result === true || result === 'held') {
        // Saved rows are in; Limit-held rows (if any) stay visible in table.
        entryPending = priorPending.concat(remaining);
        renderEntryTable();
        if (badLines.length) {
            keepBadOpen();
            showToast((result === true ? '✅ ' + (allowedBoard.length - remaining.length) + ' ကွက် သိမ်းပြီး' : '🚫 Limit ကြောင့် မသိမ်းရသေး') + ' · ❌ ' + badLines.length + ' လိုင်း ကျန် — ပြင်ပြီး Save ပြန်နှိပ်' + blkMsg2);
            return;
        }
        $('boardText').value = '';
        clearScanPhoto();
        renderBoardLineCheck();
        closeModal('modal-board');
        await openEntry(sessionId);
        if (blkMsg2) showToast('✅ သိမ်းပြီး' + blkMsg2);
        return;
    }
    // Failure: board text stays exactly as typed for one-tap retry here;
    // prior staged rows restored, board rows are NOT duplicated into table.
    entryPending = priorPending;
    renderEntryTable();

}

/* ================= ENTRY SCREEN (ထိုးကွက် — Agent-style) ================= */

let entryPending = [];      // typed but NOT yet saved: [{player_name, number, amount, record_type}]
/** Add to entryPending. Pho: duplicates allowed — user deletes mistakes manually.
 *  Pho Oct 18: personId links records to the exact person (same-name safe). */
function addEntryUnique(playerName, number, amount, recordType, formulaText, lineIdx, personId) {
    const num = String(number).padStart(2, '0');
    const amt = Number(amount) || 0;
    entryPending.push({ player_name: playerName, number: num, amount: amt, record_type: recordType || 'pos', formula_text: formulaText || '', line_idx: lineIdx ?? -1, person_id: personId || '' });
    return true;
}
let entryActiveBox = 'no';  // 'no' | 'amt' | 'rev'
let entrySaveInFlight = false;

const ENTRY_FORMULA_INSERT = {
    'ထိပ်': 'ထိပ်', 'နောက်': 'နောက်', 'ပတ်': 'ပတ်', 'ပူး': 'ပူး',
    'ပါဝါ': 'ပါဝါ', 'နက္ခတ်': 'နက္ခတ်', 'ဘရိတ်': 'ဘရိတ်',
    'ခွေ': 'ခွေ', 'ခွေပူးပါ': 'ခွေပူးပါ', 'ညီအစ်ကို': 'ညီအစ်ကို',
    'စုံစုံ': 'စုံစုံ', 'မမ': 'မမ', 'စုံမ': 'စုံမ', 'မစုံ': 'မစုံ'
};

window.entrySetFocusBox = function entrySetFocusBox(boxName) {
    entryActiveBox = boxName;
    $('boxNo').classList.remove('active-box');
    $('boxAmt').classList.remove('active-box');
    $('boxRev').classList.remove('active-box');
    if (boxName === 'no') $('boxNo').classList.add('active-box');
    else if (boxName === 'amt') $('boxAmt').classList.add('active-box');
    else if (boxName === 'rev') $('boxRev').classList.add('active-box');
};

window.entryAppendNum = function entryAppendNum(val) {
    if (entryActiveBox === 'no') $('boxNo').value += val;
    else if (entryActiveBox === 'amt') $('boxAmt').value += val;
    else if (entryActiveBox === 'rev') $('boxRev').value += val;
};

window.entryBackspace = function entryBackspace() {
    if (entryActiveBox === 'no') $('boxNo').value = $('boxNo').value.slice(0, -1);
    else if (entryActiveBox === 'amt') $('boxAmt').value = $('boxAmt').value.slice(0, -1);
    else if (entryActiveBox === 'rev') $('boxRev').value = $('boxRev').value.slice(0, -1);
};

function entryClearInputs() {
    $('boxNo').value = ''; $('boxAmt').value = ''; $('boxRev').value = '';
    entrySetFocusBox('no');
}

window.entryApplyFormula = function entryApplyFormula(fName) {
    const insert = ENTRY_FORMULA_INSERT[fName] || fName;
    const cur = $('boxNo').value.trim();
    $('boxNo').value = cur ? cur + insert : insert;
    entrySetFocusBox('amt');
};

window.entryToggleR = function entryToggleR() {
    $('boxRev').value = $('boxRev').value.trim() ? '' : 'R';
};

/** Toggle the entry-screen keypad (fixed bottom overlay, same as Agent). */
window.toggleEntryKeyboard = function toggleEntryKeyboard() {
    const kp = $('entryKeypad');
    if (!kp) return;
    kp.hidden = !kp.hidden;
    const btn = $('entryKbToggle');
    if (btn) btn.classList.toggle('active', !kp.hidden);
};

/** Open the full Agent-style entry screen for a session. */
async function openEntry(sessionId) {
    setActiveSession(sessionId);
    entryClearInputs();
    await renderEntry();
    switchTab('entry');
}

/** Refresh entry screen: session label, person select, pending table. */
async function renderEntry() {
    const s = state.sessions.find((x) => x.id === state.activeSessionId);
    $('entrySessionLabel').textContent = s ? sessionLabel(s) : 'Session မရှိပါ';

    await renderEntryPersonOptions();
    renderEntryTable();
}

/* ================= v231 — CUSTOM PERSON PICKER PANELS =================
 * Pho Dec 10 picker-color rule: native <select> option colors do NOT
 * render on his phone, so the open list is an HTML panel (offline
 * 2D Agent / offline Master pattern). The hidden native select stays the
 * single source of truth (values = person ids, same-name safe, Pho Oct 18).
 * Panel order: gold '+ လူသစ်…' FIRST (panel-only, never a person),
 * then bettors in default color, then akan last in ORANGE with an
 * (အကန်) suffix. Picking an akan tints the closed field orange and
 * shows the ⬆️ အထွက် badge; picking a bettor clears both. */

/** Partitioned person rows for the pickers: bettors first, akan last. */
function entryPersonRows() {
    const nameCount = {};
    (state.agents || []).forEach((a) => {
        const n = (a.name || '').trim();
        if (n) nameCount[n] = (nameCount[n] || 0) + 1;
    });
    const mk = (a) => {
        const n = (a.name || '').trim();
        const label = (nameCount[n] > 1 && a.phone) ? `${n} (${a.phone})` : n;
        const isAkan = (a.person_type || 'agent') === 'akan';
        return { id: a.id, label: voucherPersonLabel(label) + (isAkan ? ' (အကန်)' : ''), isAkan };
    };
    const all = (state.agents || []).filter((a) => (a.name || '').trim()).map(mk);
    return [...all.filter((r) => !r.isAkan), ...all.filter((r) => r.isAkan)];
}

function entryPersonLabelById(id) {
    const r = entryPersonRows().find((x) => x.id === id);
    return r ? r.label : '';
}

/** Pho Dec 15: upper (entry) and lower (Digital Board) person are ONE
 *  pick — SS above means SS on the board and the other way round. */
/** Pho Dec 15 12:40: staged rows were entered under TL, he changes the
 *  pick to SS — ALL staged rows follow the new pick (name/id/direction),
 *  so Save files them under SS, not TL. Explicit picks only; refresh /
 *  board-open sync never retargets. */
function retargetStagedPerson(id) {
    const person = (state.agents || []).find((a) => a.id === id);
    if (!person || !entryPending.length) return;
    const rType = (person.person_type || 'agent') === 'akan' ? 'akan' : 'pos';
    entryPending.forEach((e) => { e.player_name = person.name; e.person_id = person.id; e.record_type = rType; });
    renderEntryTable();
}

function syncEntryBoardPerson(source) {
    const entry = $('entryPlayerSelect');
    const board = $('boardTarget');
    if (!entry || !board) return;
    const src = source === 'board' ? board : entry;
    const dst = source === 'board' ? entry : board;
    const val = src.value || '';
    if (val && dst.querySelector(`option[value="${CSS.escape(val)}"]`)) dst.value = val;
    renderEntryPlayerPanel(entryPersonRows());
    renderBoardPlayerPanel(entryPersonRows());
    syncEntryPickerField();
    syncBoardPickerField();
}

/** Name picker (merged, Pho Oct 28, 3D style): all registered persons —
 *  ထိုးသား / Agent / အကန်ဒိုင်. Direction follows the picked person
 *  at stage time. Rebuilds the hidden select + the open panel. */
async function renderEntryPersonOptions() {
    const pSel = $('entryPlayerSelect');
    const prev = pSel ? pSel.value : '';
    const rows = entryPersonRows();
    const ph = '-- လူ ရွေးပါ --';
    if (pSel) {
        pSel.innerHTML = '<option value="">' + escHtml(ph) + '</option>' +
            rows.map((r) => `<option value="${escHtml(r.id)}">${escHtml(r.label)}</option>`).join('');
        if (prev && pSel.querySelector(`option[value="${CSS.escape(prev)}"]`)) pSel.value = prev;
        else {
            const bv = ($('boardTarget') || {}).value || '';
            if (bv && pSel.querySelector(`option[value="${CSS.escape(bv)}"]`)) pSel.value = bv;
        }
    }
    renderEntryPlayerPanel(rows);
    syncEntryPickerField();
    if (pSel && pSel.value) syncEntryBoardPerson('entry');
}

function renderEntryPlayerPanel(rows) {
    const panel = $('entryPlayerPanel');
    if (!panel) return;
    const cur = ($('entryPlayerSelect') || {}).value || '';
    let html = '<div class="player-panel-row new" onclick="pickEntryPersonNew()">+ လူသစ်…</div>';
    for (const r of rows) {
        const cls = 'player-panel-row' + (r.isAkan ? ' akan' : '') + (r.id === cur ? ' picked' : '');
        html += '<div class="' + cls + '" onclick="pickEntryPerson(\'' + escHtml(r.id) + '\')">' + escHtml(r.label) + '</div>';
    }
    panel.innerHTML = html;
}

/** Closed field follows the hidden select: name (+ suffix), orange tint +
 *  ⬆️ အထွက် badge when an akan is picked, plain otherwise. */
function syncEntryPickerField() {
    const sel = $('entryPlayerSelect');
    const field = $('entryPlayerField');
    const badge = $('entryOutBadge');
    if (!sel || !field) return;
    const cur = sel.value || '';
    const picked = cur ? (state.agents || []).find((a) => a.id === cur) : null;
    const isAkan = !!(picked && (picked.person_type || 'agent') === 'akan');
    field.textContent = (picked ? entryPersonLabelById(cur) : '-- လူ ရွေးပါ --') + ' ▾';
    field.style.color = isAkan ? '#fb923c' : '';
    field.style.borderColor = isAkan ? '#fb923c' : '';
    if (badge) badge.hidden = !isAkan;
}

function toggleEntryPlayerPanel() {
    const panel = $('entryPlayerPanel');
    if (!panel) return;
    if (panel.hidden) { renderEntryPlayerPanel(entryPersonRows()); panel.hidden = false; }
    else panel.hidden = true;
}

function pickEntryPerson(id) {
    const sel = $('entryPlayerSelect');
    if (sel && sel.querySelector(`option[value="${CSS.escape(id)}"]`)) sel.value = id;
    const panel = $('entryPlayerPanel');
    if (panel) panel.hidden = true;
    renderEntryPlayerPanel(entryPersonRows());
    syncEntryPickerField();
    syncEntryBoardPerson('entry');
    retargetStagedPerson(id);
}

/** '+ လူသစ်…' (panel-only, never a person): opens the person form;
 *  after save, the new person is auto-selected in this picker. */
function pickEntryPersonNew() {
    const panel = $('entryPlayerPanel');
    if (panel) panel.hidden = true;
    state._personAddReturn = 'entry';
    openAgentModal(null);
}
window.toggleEntryPlayerPanel = toggleEntryPlayerPanel;
window.pickEntryPerson = pickEntryPerson;
window.pickEntryPersonNew = pickEntryPersonNew;

/** Board modal picker: same panel as the entry picker (same rows, same
 *  orange akan). The hidden #boardTarget select stays the state holder. */
function renderBoardPersonOptions() {
    const sel = $('boardTarget');
    if (!sel) return;
    const prev = sel.value;
    const rows = entryPersonRows();
    sel.innerHTML = rows.map((r) => `<option value="${escHtml(r.id)}">${escHtml(r.label)}</option>`).join('');
    const entryVal = ($('entryPlayerSelect') || {}).value || '';
    const pick = [entryVal, prev].find((v) => v && sel.querySelector(`option[value="${CSS.escape(v)}"]`)) || (rows[0] ? rows[0].id : '');
    sel.value = pick;
    renderBoardPlayerPanel(rows);
    syncBoardPickerField();
    if (pick) syncEntryBoardPerson('board');
}

function renderBoardPlayerPanel(rows) {
    const panel = $('boardTargetPanel');
    if (!panel) return;
    const cur = ($('boardTarget') || {}).value || '';
    let html = '<div class="player-panel-row new" onclick="pickBoardPersonNew()">+ လူသစ်…</div>';
    for (const r of rows) {
        const cls = 'player-panel-row' + (r.isAkan ? ' akan' : '') + (r.id === cur ? ' picked' : '');
        html += '<div class="' + cls + '" onclick="pickBoardPerson(\'' + escHtml(r.id) + '\')">' + escHtml(r.label) + '</div>';
    }
    panel.innerHTML = html;
}

/** Board closed field: name (+ suffix), orange tint when an akan is picked. */
function syncBoardPickerField() {
    const sel = $('boardTarget');
    const field = $('boardTargetField');
    if (!sel || !field) return;
    const cur = sel.value || '';
    const picked = cur ? (state.agents || []).find((a) => a.id === cur) : null;
    const isAkan = !!(picked && (picked.person_type || 'agent') === 'akan');
    field.textContent = (picked ? entryPersonLabelById(cur) : '-- လူ ရွေးပါ --') + ' ▾';
    field.style.color = isAkan ? '#fb923c' : '';
    field.style.borderColor = isAkan ? '#fb923c' : '';
}

function toggleBoardPlayerPanel() {
    const panel = $('boardTargetPanel');
    if (!panel) return;
    if (panel.hidden) { renderBoardPlayerPanel(entryPersonRows()); panel.hidden = false; }
    else panel.hidden = true;
}

function pickBoardPerson(id) {
    const sel = $('boardTarget');
    if (sel && sel.querySelector(`option[value="${CSS.escape(id)}"]`)) sel.value = id;
    const panel = $('boardTargetPanel');
    if (panel) panel.hidden = true;
    renderBoardPlayerPanel(entryPersonRows());
    syncBoardPickerField();
    syncEntryBoardPerson('board');
    retargetStagedPerson(id);
}

function pickBoardPersonNew() {
    const panel = $('boardTargetPanel');
    if (panel) panel.hidden = true;
    state._personAddReturn = 'board';
    openAgentModal(null);
}
window.toggleBoardPlayerPanel = toggleBoardPlayerPanel;
window.pickBoardPerson = pickBoardPerson;
window.pickBoardPersonNew = pickBoardPersonNew;

/** Pending entries table + totals. */
function renderEntryTable() {
    const tbody = $('entryTableBody');
    const total = entryPending.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    $('entryTotal').textContent = formatMoney(total);
    $('entryCount').textContent = entryPending.length;
    if (!entryPending.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">စာရင်း မရှိသေးပါ။</td></tr>';
        return;
    }
    // Group by (formula_text, line_idx) for compact display — each input line is its own row (Pho)
    const byF = {}; const fOrder = [];
    entryPending.forEach((e, idx) => {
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
            const label = (e0.record_type === 'akan' ? '⬆️ ' : '') + escHtml(e0.player_name || (e0.record_type === 'akan' ? 'ဒိုင် (အကန်)' : 'ကိုယ်တိုင်'));
            return '<tr>' +
                '<td>' + label + '</td>' +
                '<td class="cell-no">' + escHtml(ft) + ' (' + g.entries.length + ')</td>' +
                '<td class="cell-amt">' + formatMoney(gTotal) + '</td>' +
                '<td class="cell-del"><button class="rec-del" onclick="entryDeleteGroup(\'' + idxList + '\')" title="ဖျက်မည်">×</button></td>' +
            '</tr>';
        }
        const e = g.entries[0]; const i = g.indices[0];
        return '<tr>' +
            '<td>' + (e.record_type === 'akan' ? '⬆️ ' : '') + escHtml(e.player_name || (e.record_type === 'akan' ? 'ဒိုင် (အကန်)' : 'ကိုယ်တိုင်')) + '</td>' +
            '<td class="cell-no">' + escHtml(String(e.number)) + '</td>' +
            '<td class="cell-amt">' + formatMoney(e.amount) + '</td>' +
            '<td class="cell-del"><button class="rec-del" onclick="entryDeleteRow(' + i + ')" title="ဖျက်မည်">×</button></td>' +
        '</tr>';
    }).join('');
}

window.entryDeleteGroup = function entryDeleteGroup(idxList) {
    const idxs = idxList.split(',').map((x) => parseInt(x, 10)).sort((a, b) => b - a);
    idxs.forEach((i) => entryPending.splice(i, 1));
    renderEntryTable();
};

window.entryDeleteRow = function entryDeleteRow(i) {
    entryPending.splice(i, 1);
    renderEntryTable();
};

/** Session lock: betting closes at 11:55 (AM) / 15:55 (PM) on session date;
    and locks entirely once winning numbers are entered. */
async function isSessionLocked(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    if (!s) return { locked: false };
    // manually closed by bookie → locked
    if (s.closed) return { locked: true, reason: 'ဒိုင်က ပိတ်လိုက်ပြီ' };
    // winning numbers entered → locked
    // Fail CLOSED on a read failure: never allow entry when the lock state
    // is unknown (and a throw here would brick entrySave's in-flight guard).
    let wins;
    try {
        wins = await _getWins(sessionId);
    } catch (e) {
        return { locked: true, reason: 'ပေါက်သီး စစ်မရပါ — လိုင်းစစ်ပြီး ပြန်စမ်းပါ' };
    }
    if (wins && wins.length) return { locked: true, reason: 'ပေါက်ဂဏန်း ထည့်ပြီးပြီ' };
    // cutoff time
    if (s.date) {
        const isAM = (s.timeType || '') === 'မနက်ပိုင်း';
        const [hh, mm] = isAM ? [11, 55] : [15, 55];
        // s.date is DD.MM.YYYY — parse properly (new Date("08.10.2026T11:55:00") is Invalid)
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

/** ထည့်မည် — expand the number-box formula and add to the PENDING table. */
window.submitEntryRow = async function submitEntryRow() {
    const lk = await isSessionLocked(state.activeSessionId);
    if (lk.locked) { showToast('🔒 ' + lk.reason + ' — ပြင်/ထည့် မရပါ'); return; }
    // Pho Oct 18: dropdown value is now the agent ID (same-name persons stay separate).
    const selId = $('entryPlayerSelect').value || null;
    const selAgent = selId ? (state.agents || []).find((a) => a.id === selId) : null;
    const playerName = selAgent ? selAgent.name : null;
    const personId = selAgent ? selAgent.id : null;
    if (!playerName) { showToast('❌ အမည် စာရင်း သွင်းထားမှ ရမယ် — အရင် လူ စာရင်း သွင်းပါ'); return; }
    // v231: direction follows the picked person (akan = outgoing, one board).
    const rType = (selAgent && (selAgent.person_type || 'agent') === 'akan') ? 'akan' : 'pos';
    const noText = $('boxNo').value.trim();
    const amtText = $('boxAmt').value.trim().replace(/[^\d]/g, '');
    const revText = $('boxRev').value.trim();

    if (!noText) { showToast('❌ ဂဏန်း (သို့) ဖော်မြူလာ ထည့်ပါ'); entrySetFocusBox('no'); return; }
    const mainAmt = parseInt(amtText, 10) || 0;
    if (mainAmt <= 0) { showToast('❌ ပမာဏ ထည့်ပါ'); entrySetFocusBox('amt'); return; }

    let line = noText + '=' + mainAmt;
    if (revText) {
        if (/^r$/i.test(revText)) line += 'r' + mainAmt;
        else {
            const revAmt = parseInt(revText.replace(/[^\d]/g, ''), 10) || 0;
            if (revAmt > 0) line += 'r' + revAmt;
        }
    }

    const { items, invalidLines } = parseBoardReport(line);
    const validItems = items.filter((it) => /^\d{2}$/.test(String(it.number)) && (Number(it.amount) || 0) > 0); // v38 guard parity
    if (!validItems.length) {
        showToast('❌ ဖော်မြူလာ မသိပါ (ဂဏန်း မှားနေတယ်)' + (invalidLines.length ? ': ' + invalidLines[0] : ''));
        return;
    }
    // v231 (fix point 4): an akan person stages OUTGOING rows into the SAME
    // entry table (record_type 'akan', ⬆️ shown) — no separate akan entry
    // screen. No blocked-number filter for outgoing, as before.
    if (selAgent && (selAgent.person_type || 'agent') === 'akan') {
        validItems.forEach((it) => {
            addEntryUnique(playerName, it.number, it.amount, 'akan', it.formula_text, it.line_idx, personId);
        });
        entryClearInputs();
        renderEntryTable();
        showToast('✅ ထည့်ပြီးပြီ (⬆️ အထွက်)');
        return;
    }
    // Pho Oct 29 hot toggle: hot numbers follow this person's hot_open
    // switch — ပိတ် = fully blocked; ဖွင့် + cap = per-line cap; ဖွင့် +
    // no cap = unlimited. Formula lines exempt; non-hot unlimited.
    const blockedSet = new Set(getBlocked(state.activeSessionId));
    const hotOpenE = !!selAgent.hot_open;
    const capE = Number(selAgent.blocked_limit) || 0;
    const isFormulaEntry = lineHasFormula(line);
    const blockedHit = [];
    const overHit = [];
    const allowedItems = validItems.filter((it) => {
        const nn = String(it.number).padStart(2, '0');
        if (isFormulaEntry) return true;
        if (!blockedSet.has(nn)) return true;
        if (hotOpenE && (capE === 0 || (Number(it.amount) || 0) <= capE)) return true;
        if (hotOpenE) overHit.push(nn); else blockedHit.push(nn);
        return false;
    });
    if (!allowedItems.length) { entryClearInputs(); showToast('🚫 ဒိုင်ပိတ် ဂဏန်းတွေ ချည်း — တင် မရပါ'); return; }
    allowedItems.forEach((it) => {
        addEntryUnique(playerName, it.number, it.amount, rType, it.formula_text, it.line_idx, personId);
    });
    entryClearInputs();
    renderEntryTable();
    const skipped = invalidLines.length + (items.length - validItems.length) + blockedHit.length;
    const blkParts = [];
    if (blockedHit.length) blkParts.push([...new Set(blockedHit)].join(',') + ' ပိတ်');
    if (overHit.length) blkParts.push([...new Set(overHit)].join(',') + ' တကွက် ' + formatMoney(capE) + ' ကျော်');
    const blkMsg = blkParts.length ? ' (🚫 ' + blkParts.join(' · ') + ')' : '';
    showToast(rType === 'akan' ? '✅ ထည့်ပြီးပြီ (⬆️ အထွက်)' : '✅ ထည့်ပြီးပြီ' + (skipped ? ' (⚠️ ' + skipped + ' လိုင်း ကျန်)' : '') + blkMsg);
};

/**
 * Per-person cumulative Limit gate (Pho Nov 14).
 * Partitions entryPending into { saveable, held, messages }.
 * A pending DIRECT line is held when the person's saved + pending
 * total on that number in this session would exceed their Limit
 * (person_limit; 0/blank = no cap). Formula lines, akan (outgoing)
 * lines, and persons without a Limit are never held. Held lines are
 * named in the toast — never silently reduced.
 */
async function checkPersonLimitGate() {
    const sid = state.activeSessionId;
    const directPending = entryPending.filter((e) =>
        (e.record_type || 'pos') === 'pos' && !lineHasFormula(e.formula_text || ''));
    if (!directPending.length) return { saveable: entryPending.slice(), held: [], messages: [] };
    // Existing saved direct totals in this session.
    const recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sid}"`, sort: 'created' }));
    // Group pending direct items by person (id when known, else name).
    const groups = {};
    directPending.forEach((e) => {
        const pid = e.person_id || '';
        const name = (e.player_name || '').trim();
        const key = pid || ('name:' + name);
        if (!groups[key]) groups[key] = { pid, name, items: [] };
        groups[key].items.push(e);
    });
    const held = [];
    const messages = [];
    for (const key of Object.keys(groups)) {
        const grp = groups[key];
        const person = grp.pid
            ? state.agents.find((a) => a.id === grp.pid)
            : state.agents.find((a) => (a.name || '').trim() === grp.name);
        const cap = person ? (Number(person.person_limit) || 0) : 0;
        if (!cap) continue;
        const pend = {};
        grp.items.forEach((e) => {
            const n = String(e.number).padStart(2, '0');
            pend[n] = (pend[n] || 0) + (Number(e.amount) || 0);
        });
        for (const n of Object.keys(pend)) {
            let existing = 0;
            recs.forEach((r) => {
                if ((r.record_type || 'pos') !== 'pos') return;
                if (lineHasFormula(r.formula_text || '')) return;
                if (String(r.number).padStart(2, '0') !== n) return;
                if (!recordBelongsToPerson(r, grp)) return;
                existing += Number(r.amount) || 0;
            });
            const tot = existing + pend[n];
            if (tot > cap) {
                messages.push((grp.name || '—') + ' · ' + n + ' Limit ' + formatMoney(cap) + ' ကျော် (စုစုပေါင်း ' + formatMoney(tot) + ')');
                grp.items.forEach((e) => {
                    if (String(e.number).padStart(2, '0') === n) held.push(e);
                });
            }
        }
    }
    const heldSet = new Set(held);
    return { saveable: entryPending.filter((e) => !heldSet.has(e)), held, messages };
}

/** A saved record belongs to a pending person group: exact person_id
 * match when known, else a legacy row with no person_id under the
 * same name. A row carrying a DIFFERENT person_id never matches,
 * even when the name matches (same-name safe, Pho Oct 18). */
function recordBelongsToPerson(r, grp) {
    if (grp.pid) {
        if (r.person_id === grp.pid) return true;
        if (!r.person_id && (r.player_name || r.agent_name || '').trim() === grp.name) return true;
        return false;
    }
    return (r.player_name || r.agent_name || '').trim() === grp.name;
}

/** 💾 Save — persist all pending entries as NEW batches (one batch_no per person/type). */

window.saveEntryBatch = async function saveEntryBatch() {
    if (entrySaveInFlight) return;
    // Pho Oct 18: set the guard SYNCHRONOUSLY before any await —
    // two rapid taps must not both pass (same class as Oct 13 winning-number fix).
    entrySaveInFlight = true;
    if (!entryPending.length) { entrySaveInFlight = false; showToast('စာရင်း မရှိသေးပါ'); return; }
    // Block if any entry has no player name
    if (entryPending.some((e) => !(e.player_name || '').trim())) { entrySaveInFlight = false; showToast('❌ အမည် မပါ တဲ့ စာရင်း ရှိ — ဖျက် ပြီး ပြန် ထည့်'); return; }
    if (!state.activeSessionId) { entrySaveInFlight = false; showToast('⚠️ Session မရှိသေးပါ'); return; }
    // Pho Oct 29 hot rule: hot numbers are capped per line at stage time.
    // Pho Nov 14 per-person Limit (cumulative): hold back pending direct
    // lines that would push a person over their Limit on one number in
    // this session. A failed read fails closed — the save waits instead
    // of silently over-saving.
    let gate;
    try { gate = await checkPersonLimitGate(); }
    catch (e) { entrySaveInFlight = false; showToast('Limit စစ်မရပါ — ပြန်စစ်ပါ'); return; }
    if (gate.held.length && gate.saveable.length === 0) {
        entrySaveInFlight = false;
        showToast('🚫 ' + gate.messages.join(' · '));
        return 'held';
    }
    const toSave = gate.saveable;
    let lkRes;
    try { lkRes = { ok: true, v: await isSessionLocked(state.activeSessionId) }; }
    catch (e) { lkRes = { ok: false, e }; }
    if (!lkRes.ok) { entrySaveInFlight = false; showToast('သိမ်းမရပါ: ' + (lkRes.e.message || lkRes.e)); return; }
    const lk = lkRes.v;
    if (lk.locked) { entrySaveInFlight = false; showToast('🔒 ' + lk.reason + ' — သိမ်း မရပါ'); return; }

    // Server-direct (Pho Oct 27): savedIds tracks ONLY this attempt's rows, so a
    // failure can roll them back and a retry can never duplicate them.
    const savedIds = [];
    try {
        // Group by (person, record_type), preserving first-appearance order
        const order = [];
        const byKey = {};
        toSave.forEach((e) => {
            const k = (e.player_name || '') + '|' + (e.record_type || 'pos');
            if (!byKey[k]) { byKey[k] = []; order.push(k); }
            byKey[k].push(e);
        });

        // Records built ONCE (same fields, same ids — a lost-response
        // retry re-sends the same id so duplicate protection holds).
        const recs = [];
        let count = 0;
        for (const k of order) {
            const batchNo = 'B' + Date.now().toString(36) + count.toString(36);
            for (const e of byKey[k]) {
                const sess = state.sessions.find((x) => x.id === state.activeSessionId);
                recs.push({
                    id: uid(),
                    tenant: state.tenantPbId,
                    session: state.activeSessionId,
                    session_date: sess ? sess.date : null,
                    session_timeType: sess ? sess.timeType : null,
                    number: String(e.number).padStart(2, '0'),
                    amount: Number(e.amount) || 0,
                    agent_name: e.player_name || '',
                    player_name: e.player_name || '',
                    person_id: e.person_id || '',
                    record_type: e.record_type || 'pos',
                    batch_no: batchNo,
                    formula_text: e.formula_text || '',
                });
                count++;
            }
        }

        // Pho Oct 29 speed: same rows, created in chunks of 5 instead of
        // one-by-one (phone latency dominates). A chunk failure throws
        // with the already-created ids tracked, so the catch below rolls
        // back exactly as before.
        for (let i = 0; i < recs.length; i += 5) {
            const chunk = recs.slice(i, i + 5);
            const results = await Promise.all(chunk.map((rec) =>
                direct.withRetry(() => direct.directCreate('lottery_records', rec))
                    .then((saved) => ({ ok: true, id: saved && saved.id ? saved.id : rec.id }))
                    .catch((e) => ({ ok: false, e }))));
            for (const r of results) {
                if (r.ok) savedIds.push(r.id);
                else throw r.e;
            }
        }

        entryPending = gate.held;
        renderEntryTable();
        var _boardSaveOk = true;
        showToast('✅ သိမ်းပြီးပြီ' + (gate.messages.length ? ' (🚫 ' + gate.messages.join(' · ') + ')' : ''));
        await loadSessions();
        renderSessions();
        renderLedger();
        return true;
    } catch (e) {
        // Roll back this attempt's rows (best-effort) so the pending table stays
        // intact and a retry saves a clean batch — never a false partial success.
        await Promise.all(savedIds.map((id) =>
            direct.withRetry(() => direct.directDelete('lottery_records', id)).catch(() => { /* keep going */ })));
        showToast('သိမ်းမရပါ: ' + e.message);
        return _boardSaveOk ? true : false;
    } finally {
        entrySaveInFlight = false;
    }
};

/** 📋 button in entry screen → open the paste Digital Board modal. */
window.openEntryBoard = function openEntryBoard() {
    openBoard(state.activeSessionId);
};

/* ================= LEDGER ================= */

let _ledgerPerson = '__all'; // '__all' or voucherPersonKey

async function renderLedger() {
    // v233: refresh people first — names registered after boot (e.g. via
    // the Telegram bot) must not fall back to ကိုယ်တိုင် in labels.
    await loadAgents();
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
    // Server-direct (Pho Oct 27): ledger records come from the server, not local DB.
    // On a failed read, keep the previous ledger content (never blank it).
    // Pho Oct 28 speed: records + wins are independent — fetch in parallel.
    // On any failure, keep the previous ledger content (never blank it).
    let recs, wins;
    try {
        [recs, wins] = await Promise.all([
            direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${s.id}"` })),
            _getWins(s.id),
        ]);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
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
        if (a > limit) cls.push('over');
        if (winNums.has(n)) cls.push('win');
        cells += `<div class="${cls.join(' ')}"><span class="n">${n}</span><span class="a">${a ? formatMoney(a) : ''}</span></div>`;
    }
    const personOpts = `<option value="__all">👥 All</option>` +
        persons.map((p) => `<option value="${escHtml(p)}"${p === _ledgerPerson ? ' selected' : ''}>${escHtml(voucherPersonLabel(p))}</option>`).join('');
    head.innerHTML = `<div class="card"><div class="row"><b>${escHtml(sessionLabel(s))}</b>
        <select id="ledgerPersonSel" class="input" style="max-width:160px">${personOpts}</select>
        <button class="btn small" id="ledgerBoardBtn">📝 ထိုးကွက်</button></div></div>`;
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
            await direct.withRetry(() => direct.directSave('winning_numbers', existing[0]));
        } else {
            const winId = uid(); // M2: mint ONCE outside withRetry
            await direct.withRetry(() => direct.directCreate('winning_numbers', { id: winId, tenant: state.tenantPbId, session: sessionId, number: num, week_monday: weekMonday, date: _wDate, timeType: _wTT }));
        }
        closeModal('modal-winning');
        showToast('🏆 ပေါက်သီး ' + num + ' သိမ်းပြီးပြီ');
        renderLedger();
        if ($('tab-winning') && $('tab-winning').classList.contains('active')) renderWinningHome();
    } catch (e) {
        showToast('သိမ်းမရပါ: ' + (e.message || e));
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
    // On a failed wins read, keep the previous list (never blank it).
    try {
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
    const allWins = await direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId));
    const orphans = allWins
        .filter((w) => w && w.number != null && String(w.number) !== '' && !sessIds.has(w.session))
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    for (const w of orphans) {
        const label = w.date ? (w.date + (w.timeType ? ' (' + w.timeType + ')' : '')) : '…';
        const num = String(w.number).padStart(2, '0');
        rows.push('<div class="agent-row"><div><div class="nm">' + escHtml(label) + '</div>' +
            '<div class="ph">🏆 ပေါက်သီး <b style="color:var(--green)">' + escHtml(num) + '</b></div></div></div>');
    }
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    if (!rows.length) { box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>'; return; }
    box.innerHTML = rows.join('');
}
window.openWinning = openWinning;

/* ================= AGENTS ================= */

async function loadAgents() {
    // Server-direct (Pho Oct 27): the server is the only copy now — no
    // local merge needed. On a failed read, keep the previous list (never
    // blank it) and show an error toast; this function never throws, so all
    // callers (boot, save, delete) stay safe.
    let rows;
    try {
        rows = await direct.withRetry(() => direct.directList('agents', state.tenantPbId));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    state.agents = rows.sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || '')));
}

/** Person type label: agent (default) / player (ထိုးသား) / akan (အကန်ဒိုင်). */
function personTypeLabel(a) {
    const t = (a && a.person_type) || 'agent';
    return t === 'player' ? 'ထိုးသား' : t === 'akan' ? 'အကန်ဒိုင်' : 'Agent';
}

function renderAgents() {
    const box = $('agentList');
    if (!state.agents.length) {
        box.innerHTML = '<div class="empty">လူ မရှိသေးပါ</div>';
        return;
    }
    box.innerHTML = state.agents.map((a) => `
        <div class="agent-row">
            <div><div class="nm">${escHtml(a.name)} <span class="ptype">${escHtml(personTypeLabel(a))}</span>${agentBadgeForPerson(a.id) ? ` <span class="ptype" style="background:#1e3a5f;color:#7dd3fc">${escHtml(agentBadgeForPerson(a.id))}</span>` : ''}</div>
            <div class="ph">${escHtml(a.phone || '')} · ကော် ${a.commission || 0}% · အလျော် ${a.payout_rate || 80}${(Number(a.person_limit) || 0) > 0 ? ' · Limit ' + formatMoney(a.person_limit) : ''}${!a.hot_open ? ' · ဟော့ ပိတ်' : ((Number(a.blocked_limit) || 0) > 0 ? ' · ဟော့ ' + formatMoney(a.blocked_limit) : ' · ဟော့ ဖွင့်')}</div></div>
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

async function openAgentModal(id) {
    state.editingAgentId = id;
    const a = id ? state.agents.find((x) => x.id === id) : null;
    $('agentModalTitle').textContent = a ? 'လူ ပြင်မယ်' : 'လူအသစ်';
    $('agName').value = a ? a.name : '';
    $('agType').value = a ? (a.person_type || 'agent') : 'agent';
    $('agPhone').value = a ? (a.phone || '') : '';
    $('agComm').value = a ? (a.commission || 0) : 0;
    $('agPayout').value = a ? (a.payout_rate || 80) : 80;
    // Pho Oct 29 limit redesign: ONE per-line cap for all hot numbers —
    // no number picking. Old per-number limits data stays on the row but
    // is no longer read or edited.
    $('agHotOpen').value = (a && a.hot_open) ? '1' : '';
    $('agLimitAmt').value = a ? (a.blocked_limit || '') : '';
    $('agPersonLimit').value = a ? (a.person_limit || '') : '';
    openModal('modal-agent');
    // Pho Oct 21: fill the agent-account link picker (async, modal already open).
    const linkSel = $('agLink');
    if (linkSel) {
        linkSel.innerHTML = '<option value="">— မချိတ်ထား —</option>';
        try {
            await loadAgentLinksAndUsers();
            const links = state.agentLinks || {};
            let linkedUser = '';
            if (id) { for (const uid of Object.keys(links)) if (links[uid] === id) { linkedUser = uid; break; } }
            for (const u of (state.agentUsers || [])) {
                const opt = document.createElement('option');
                opt.value = u.id;
                opt.textContent = (u.num ? 'Agent ' + u.num + ' · ' : '') + (u.name || '');
                if (u.id === linkedUser) opt.selected = true;
                linkSel.appendChild(opt);
            }
        } catch (e) { /* picker stays empty; person fields unaffected */ }
    }
}


async function saveAgent() {
    const name = $('agName').value.trim();
    if (!name) { showToast('အမည် ထည့်ပါ'); return; }
    const data = {
        name,
        person_type: $('agType').value || 'agent',
        phone: $('agPhone').value.trim(),
        commission: Number($('agComm').value) || 0,
        payout_rate: Number($('agPayout').value) || 80,
        hot_open: $('agHotOpen').value === '1',
        blocked_limit: Number($('agLimitAmt').value) || 0,
        person_limit: Number($('agPersonLimit').value) || 0,
    };
    let personId = state.editingAgentId;
    // Server-direct (Pho Oct 27): writes go to the server, not local DB.
    // On failure, error toast + return — no false success, modal stays open,
    // and the in-memory row is untouched until the server save succeeds.
    try {
        if (state.editingAgentId) {
            const a = state.agents.find((x) => x.id === state.editingAgentId);
            await direct.withRetry(() => direct.directSave('agents', Object.assign({}, a, data)));
            if (a) Object.assign(a, data);
        } else {
            const agentId = uid(); // M2: mint ONCE outside withRetry
            const created = await direct.withRetry(() => direct.directCreate('agents', { id: agentId, tenant: state.tenantPbId, ...data }));
            personId = created && created.id;
        }
    } catch (e) {
        showToast('သိမ်းမရပါ: ' + (e.message || e));
        return;
    }
    // Pho Oct 21: persist the agent-account link (app_settings agentlink_<userId>).
    try {
        const sel = $('agLink');
        const selUser = sel ? sel.value : '';
        const links = state.agentLinks || {};
        for (const uid of Object.keys(links)) {
            if (personId && links[uid] === personId && uid !== selUser) await setSetting('agentlink_' + uid, '');
        }
        if (selUser && personId) await setSetting('agentlink_' + selUser, personId);
        await loadAgentLinksAndUsers();
    } catch (e) { /* link is best-effort; person data already saved */ }
    closeModal('modal-agent');
    await loadAgents();
    renderAgents();
    // v231: '+ လူသစ်…' quick-add returns to the picker it came from and
    // auto-selects the new person there (offline Master v43 pattern).
    if (!state.editingAgentId && state._personAddReturn && personId) {
        const ret = state._personAddReturn;
        state._personAddReturn = null;
        await renderEntryPersonOptions();
        if (ret === 'board') pickBoardPerson(personId);
        else pickEntryPerson(personId);
    }
    showToast('✅ သိမ်းပြီးပြီ');
}

async function deleteAgent(id) {
    const a = state.agents.find((x) => x.id === id);
    if (!a) return;
    if (!confirm(`Agent "${a.name}" ဖျက်မှာလား?`)) return;
    // Server-direct (Pho Oct 27): on failure, keep the row + error toast.
    try {
        await direct.withRetry(() => direct.directDelete('agents', id));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    await loadAgents();
    renderAgents();
    showToast('🗑️ ဖျက်ပြီးပြီ');
}

/* ================= DAILY SUMMARY ================= */

async function openDaily(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    // Pho Oct 28 speed: links, records, wins are independent — fetch in
    // parallel. On any records/wins failure, keep previous content (never
    // blank it); links never throws (defaults inside).
    let recs, wins;
    try {
        [, recs, wins] = await Promise.all([
            loadAgentLinksAndUsers(),
            direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' })),
            _getWins(sessionId),
            loadAgents(), // v233: fresh people for labels (see renderLedger)
        ]);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    const _nw = newestWinRow(wins);
    const winNum = _nw ? String(_nw.number).padStart(2, '0') : null;

    // per-person aggregation: incoming and outgoing (akan) shown as separate rows
    const per = {};
    const pLabel = {};
    for (const r of recs) {
        const isAkan = r.record_type === 'akan';
        const pkey = voucherPersonKey(r) || '(အမည် မရှိ)';
        const key = (isAkan ? 'akan:' : 'pos:') + pkey;
        if (!per[key]) { per[key] = { bet: 0, win: 0, winDeduct: 0, isAkan }; pLabel[key] = voucherPersonLabel(pkey); }
        const amt = Number(r.amount) || 0;
        per[key].bet += isAkan ? -amt : amt;
        // ပေါက် column DISPLAYS the raw winning amount only.
        // Behind the scenes ("နောက်ကွယ်ကတွက်မယ်") the net uses win × payout (80).
        // Bettors: Pho PAYS winnings (deduct). Akan: bookie PAYS Pho (add).
        if (winNum && String(r.number).padStart(2, '0') === winNum) {
            const ag0 = resolveAgentForBucket(pkey, pLabel[key]);
            const payout = ag0 ? (Number(ag0.payout_rate) || 80) : 80;
            per[key].win += amt;
            per[key].winDeduct += amt * payout;
        }
    }
    let rows = '', tBet = 0, tWin = 0, tComm = 0, tWinDeductPos = 0, tWinDeductAkan = 0, tNet = 0;
    for (const [key, v] of Object.entries(per)) {
        const label = pLabel[key];
        const ag = resolveAgentForBucket(key.replace(/^(akan|pos):/, ''), label);
        const comm = ag ? (Number(ag.commission) || 0) : 0;
        const commAmt = Math.round(v.bet * comm / 100);
        // Bettors: ကျန် = ထိုးငွေ − ကော် − (အပေါက် × 80). Pho pays winners.
        // Akan: ကျန် = ထိုးငွေ − ကော် + (အပေါက် × 80). Bookie pays Pho.
        const net = v.isAkan ? v.bet - commAmt + v.winDeduct : v.bet - commAmt - v.winDeduct;
        tBet += v.bet; tWin += v.win; tComm += commAmt; tNet += net;
        if (v.isAkan) tWinDeductAkan += v.winDeduct; else tWinDeductPos += v.winDeduct;
        const nameHtml = v.isAkan
            ? `<span style="color:var(--red);font-weight:700">⬆️ ${escHtml(label)}</span>`
            : escHtml(label);
        rows += `<tr><td>${nameHtml}</td><td>${formatMoney(v.bet)}</td><td>${formatMoney(v.win)}</td><td>${formatMoney(net)}</td></tr>`;
    }
    // Total deducts commission and the background (win × 80), not the displayed raw win.
    // tNet is the sum of row nets (handles both bettor and akan directions).
    const html = `
        <div class="muted small" style="margin-bottom:8px">${escHtml(s ? sessionLabel(s) : '')}
        ${winNum ? ` · 🏆 ပေါက်သီး <b style="color:var(--green)">${winNum}</b>` : ' · ပေါက်သီး မထည့်ရသေး'}</div>
        <table class="data"><tr><th>ထိုးသား</th><th>ထိုးငွေ</th><th>ပေါက်</th><th>ကျန်</th></tr>
        ${rows || '<tr><td colspan="4" class="muted">မှတ်တမ်း မရှိ</td></tr>'}
        </table>
        <div class="card" style="margin-top:10px"><div style="font-weight:700;margin-bottom:6px">📊 အချုပ်</div>
        <table class="data">
        <tr class="total"><td>ကျန်</td><td style="text-align:right">${(tNet < 0 ? '−' : '+') + formatMoney(Math.abs(tNet))}</td></tr>
        </table></div>`;
    openGeneric('📑 Daily စာရင်းချုပ်', html);
}

/* ================= HOME DAILY — whole day (morning + evening) ================= */

let _homeDailyDate = null;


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
            const ag0 = resolveAgentForBucket(pkey, pLabel[key]);
            const payout = ag0 ? (Number(ag0.payout_rate) || 80) : 80;
            per[key].winDeduct += amt * payout;
        }
    }
    let rows = '', tBet = 0, tWin = 0, tNet = 0;
    for (const [key, v] of Object.entries(per)) {
        const label = pLabel[key];
        const ag = resolveAgentForBucket(key.replace(/^(akan|pos):/, ''), label);
        const comm = ag ? (Number(ag.commission) || 0) : 0;
        const commAmt = Math.round(v.bet * comm / 100);
        const net = v.isAkan ? v.bet - commAmt + v.winDeduct : v.bet - commAmt - v.winDeduct;
        tBet += v.bet; tWin += v.win; tNet += net;
        const nameHtml = v.isAkan
            ? `<span style="color:var(--red);font-weight:700">⬆️ ${escHtml(label)}</span>`
            : escHtml(label);
        rows += `<tr><td>${nameHtml}</td><td style="text-align:center">${v.cnt}</td><td>${formatMoney(v.bet)}</td><td>${formatMoney(v.win)}</td><td>${formatMoney(net)}</td></tr>`;
    }
    return { rows, tBet, tWin, tNet, winNum };
}

// Pho Nov 23 rule: winning number = NEWEST only. Returns the win row
// with the greatest `updated` (last write wins) — never rely on list
// order, never on `created`, never on "earliest": saveWinning updates the
// OLDEST row (existing[0]), so after a correction the newest number lives
// in the oldest row; and a session-id change can create a newer row
// instead. `updated` is stamped by PocketBase on every save and is right
// in BOTH cases. `created` is the fallback. Daily, Weekly and every
// per-session view use this helper so they can never disagree (same flaw
// Offline v23 fixed, where Weekly took the oldest row and Daily the newest).
function newestWinRow(rows) {
    let best = null, bestKey = '';
    for (const w of rows || []) {
        const k = String(w.updated || w.created || '');
        if (!best || k >= bestKey) { best = w; bestKey = k; }
    }
    return best;
}

async function renderHomeDaily() {
    await loadAgents(); // v233: fresh people for labels (see renderLedger)
    await loadArchivedSessionIds();
    const dateInput = $('homeDailyDate');
    if (!_homeDailyDate) {
        const today = new Date();
        _homeDailyDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    }
    if (dateInput && !dateInput.value) dateInput.value = _homeDailyDate;

    const [y, m, d] = _homeDailyDate.split('-');
    const ds = `${d}.${m}.${y}`; // match session.date format DD.MM.YYYY

    // Get records for this date (works even after session deletion).
    // Pho Oct 29 speed (Master v213): Daily used to download the ENTIRE
    // record history, then keep one day. Fetch only this day's sessions
    // server-side instead — same totals, far less download on a slow line.
    // SCHEMA NOTE (Oct 29 admin-board check): lottery_records has NO
    // session_date field and winning_numbers has NO date field, so the
    // app's date-stamp writes are silently dropped by the server and
    // filtering by them 400s. Both collections DO have the session
    // relation, so filter by this day's session ids; the loops below are
    // unchanged and place every row exactly as before.
    // Links + records + wins are independent: fetch in parallel.
    // On any failure, keep the previous body (never blank it).
    const daySessIds = state.sessions.filter((s) => s.date === ds && !(state.archivedSessionIds && state.archivedSessionIds.has(s.id))).map((s) => s.id);
    const sessFilter = daySessIds.length ? `(${daySessIds.map((id) => `session = "${id}"`).join(' || ')})` : null;
    let allRecs, allWins;
    try {
        [, allRecs, allWins] = await Promise.all([
            loadAgentLinksAndUsers(),
            sessFilter ? direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { sort: 'created', filter: sessFilter })) : Promise.resolve([]),
            sessFilter ? direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId, { filter: sessFilter })) : Promise.resolve([]),
        ]);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    const dayRecs = allRecs.filter((r) => {
        // Archived sessions never count: drop before either branch, so a
        // record can never pass via the session lookup (or a denormalized
        // stamp) when its session is archived.
        if (state.archivedSessionIds && state.archivedSessionIds.has(r.session)) return false;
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

    // Winning numbers for this date were fetched above, in parallel with
    // the records. Pho Nov 23 rule: NEWEST only, per period — newestWinRow
    // picks the greatest `updated`, so Daily and Weekly can never disagree.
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

async function renderWeekly() {
    await loadAgents(); // v233: fresh people for labels (see renderLedger)
    await loadArchivedSessionIds();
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
    // Pho Oct 28 speed: links, records, wins are independent — fetch in
    // parallel. On any records/wins failure, keep previous content.
    // Pho Oct 29 speed (Master v213): Weekly used to download the ENTIRE
    // record history, then keep 5 days. Fetch only this week's sessions
    // server-side instead — same totals, far less download.
    // (Schema note as in Daily: no session_date/date fields exist, so the
    // filter uses the session relation; the loops below are unchanged.)
    const weekSessIds = state.sessions.filter((s) => days.some((d) => d.ds === s.date) && !(state.archivedSessionIds && state.archivedSessionIds.has(s.id))).map((s) => s.id);
    const sessFilter = weekSessIds.length ? `(${weekSessIds.map((id) => `session = "${id}"`).join(' || ')})` : null;
    let allRecs, allWins;
    try {
        [, allRecs, allWins] = await Promise.all([
            loadAgentLinksAndUsers(),
            sessFilter ? direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { sort: 'created', filter: sessFilter })) : Promise.resolve([]),
            sessFilter ? direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId, { filter: sessFilter })) : Promise.resolve([]),
        ]);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }

    // agg key: (akan? 'akan:':'pos:') + pkey
    // perDay[5] -> { am: {bet,win,winDeduct,has}, pm: {...} }
    const agg = {};
    const rowOrder = [];
    const blankCell = () => ({ bet: 0, win: 0, winDeduct: 0, has: false });
    // Weekly fix (Oct 28): Daily-style session fallback — a record/win
    // missing its denormalized stamps still counts via its session, so
    // Weekly can never go blind while Daily shows the same records.
    const sessById = new Map((state.sessions || []).map((s) => [s.id, s]));
    for (let dayIdx = 0; dayIdx < 5; dayIdx++) {
        const ds = days[dayIdx].ds;
        for (const tt of ['မနက်ပိုင်း', 'ညနေပိုင်း']) {
        const isAM = tt === 'မနက်ပိုင်း';
        const recs = allRecs.filter((r) => {
            // Archived sessions never count: drop before the session lookup,
            // so a record can never pass via the session branch (or a
            // denormalized stamp) when its session is archived.
            if (state.archivedSessionIds && state.archivedSessionIds.has(r.session)) return false;
            const rs = sessById.get(r.session);
            const rDate = r.session_date || (rs ? rs.date : '');
            const rTT = r.session_timeType || (rs ? rs.timeType : '');
            return rDate === ds && rTT === tt;
        });
        const matches = allWins.filter((x) => {
            const ws = sessById.get(x.session);
            const wDate = x.date || (ws ? ws.date : '');
            const wTT = x.timeType || (ws ? ws.timeType : '');
            return wDate === ds && wTT === tt;
        });
        const _w = newestWinRow(matches);
        const winNum = _w ? String(_w.number).padStart(2, '0') : null;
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
                const ag0 = resolveAgentForBucket(agg[rk].pkey, agg[rk].label);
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
        const ag = resolveAgentForBucket(e.pkey, e.label);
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
                    const ag = resolveAgentForBucket(e.pkey, e.label);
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
        html += `<th>${MM_DAY[i]} နံနက်<br><span style="font-size:12px">${signMoney(dayTotals[i].am)}</span></th>`;
        html += `<th>${MM_DAY[i]} ညနေ<br><span style="font-size:12px">${signMoney(dayTotals[i].pm)}</span></th>`;
    });
    html += `<th>Total<br><span style="font-size:12px">${signMoney(grandTotal)}</span></th></tr>`;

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
    // Server-direct: records come from the server, not local DB.
    // On a failed read, toast and return (nothing is rendered, so nothing blanks).
    let recs;
    try {
        recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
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

/**
 * One-time backfill: stamp date/timeType directly onto winning_numbers and
 * session_date/session_timeType onto lottery_records, so Daily/Weekly/ကျန်ဂဏန်း
 * keep working after their session is deleted. Uses the session when still
 * present, otherwise falls back to the record's own timestamps.
 * Server-direct; idempotent (already-stamped rows are skipped).
 */
async function backfillDates() {
    const sessById = new Map((state.sessions || []).map((s) => [s.id, s]));
    const dateOf = (ts) => {
        if (!ts) return null;
        const d = new Date(ts);
        return isNaN(d.getTime()) ? null : dsOf(d);
    };
    // winning_numbers (server-direct; the lottery_records part below is untouched)
    const wins = await direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId));
    for (const w of wins) {
        if (w.date) continue;
        const sess = sessById.get(w.session);
        let d = sess ? sess.date : null;
        let tt = sess ? (sess.timeType || '') : '';
        if (!d) d = dateOf(w.created || w._updated);
        if (d) {
            w.date = d;
            if (!w.timeType) w.timeType = tt;
            await direct.directSave('winning_numbers', w);
        }
    }
    // lottery_records missing stamps (old records) — server-direct.
    // Rows missing session_date are stamped from the session when present,
    // else the row's own timestamp; rows that already have a date but lack
    // session_timeType get the timeType from their session (Weekly fix:
    // date-only rows were skipped forever, leaving Weekly blind).
    // Per-row failures are logged and skipped so one bad row never aborts the
    // repair; the next boot retries it (fully-stamped rows are skipped).
    const recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId));
    for (const r of recs) {
        if (r.session_date && r.session_timeType) continue;
        const sess = sessById.get(r.session);
        let d = r.session_date || (sess ? sess.date : null);
        let tt = sess ? (sess.timeType || '') : '';
        if (!d) d = dateOf(r.created || r.updated || r._updated);
        let changed = false;
        if (!r.session_date && d) { r.session_date = d; changed = true; }
        if (!r.session_timeType && tt) { r.session_timeType = tt; changed = true; }
        if (changed) {
            try {
                await direct.directSave('lottery_records', r);
            } catch (e) { console.warn('backfillDates record failed:', r.id, e.message); }
        }
    }
}

// Server-direct (Pho Oct 27): same 14-day rule as the old local cleanup.
// Old flow deleted local rows + propagated the deletes to the server via the
// sync queue; with no local DB the same rule runs tenant-wide at boot.
// Rows older than 2 weeks (by session_date DD.MM.YYYY, else created) go away.
async function cleanupOldRecords() {
    if (!state.tenantPbId) { console.warn('cleanupOldRecords skipped: no tenant'); return; }
    try {
        const all = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId));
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
                try { await direct.directDelete('lottery_records', r.id); } catch (_) { /* next boot retries */ }
            }
        }
    } catch (e) { console.warn('cleanupOldRecords failed:', e.message); }
}

// Auto-delete winning numbers older than 10 weeks
async function cleanupOldWinnings() {
    if (!state.tenantPbId) { console.warn('cleanupOldWinnings skipped: no tenant'); return; }
    try {
        const all = await direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId));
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
                await direct.directDelete('winning_numbers', w.id);
            }
        }
    } catch (e) { console.warn('cleanupOldWinnings failed:', e.message); }
}

async function openRemaining() {
    await cleanupOldWinnings();

    // Server-direct: one tenant-scoped read replaces the local+server merge.
    // On a failed read, keep the previous content (never blank it).
    let wins;
    try {
        wins = await direct.withRetry(() => direct.directList('winning_numbers', state.tenantPbId));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }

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

/* ================= ⚖️ ကြီးငယ် (BIG / SMALL) =================
 * v279 (Pho Dec 22): Master Online ကြီးငယ် like Master Offline —
 * Limit box + လည်ဂျာ | အကျွံ 2 panes side by side, TOTAL/အကွက်ရေ,
 * Copy/Share (လည်ဂျာ), Copy/တင်/နှုတ် (အကျွံ).
 * v280: date + လူရွေးရန် removed (Pho crossed) — exact Offline,
 * always အားလုံး 2 panes (bettors − akan net, same as calcOverlimit).
 * Limit is this session's server Limit (s.limit): typing re-splits
 * live, blank = 0, saved to server debounced (never per keystroke).
 * Limit 0: လည်ဂျာ sequential 00-99 complete (offline canon),
 * အကျွံ descending skip zero. Both panes amount desc, ties number asc. */

async function openBigSmall(sessionId) {
    await loadAgents(); // v235: fresh people for labels (see renderLedger)
    const s = state.sessions.find((x) => x.id === sessionId);
    let recs;
    try {
        recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    // v280 (Pho crossed date + လူရွေးရန်): exact Master Offline
    // ကြီးငယ် — no date line, no person picker, always အားလုံး.
    openGeneric('⚖️ ကြီးငယ်', '<div id="bigsmallList"></div>');
    let bsSplit = null; // {limit, ledger:[{n,a}], over:[{n,a}]}
    let bsRows = [];
    let bsPerson = 'အားလုံး';
    let bsLimit = sessionLimit(s);
    let bsSaveTimer = null;
    const bsOrdered = (list, which, limit) => {
        if (which === 'ledger' && !limit) return list;
        return list.filter((r) => r.a !== 0)
            .slice().sort((x, y) => (y.a - x.a) || (x.n < y.n ? -1 : 1));
    };
    const saveLimitDebounced = () => {
        if (!s) return;
        clearTimeout(bsSaveTimer);
        bsSaveTimer = setTimeout(async () => {
            const v = bsLimit;
            try {
                await direct.withRetry(() => direct.directSave('sessions', Object.assign({}, s, { limit: v })));
                s.limit = v;
            } catch (e) {
                showToast('❌ Limit သိမ်းမရပါ: ' + (e.message || e));
            }
        }, 600);
    };
    const renderBigSmall = (keepInput) => {
        if (!$('bigsmallList')) return;
        const isAll = true; // v280: no person picker — always အားလုံး
        const prs = recs;
        const agg = {};
        for (const r of prs) {
            const n = String(r.number).padStart(2, '0');
            const amt = Number(r.amount) || 0;
            agg[n] = (agg[n] || 0) + (isAll && r.record_type === 'akan' ? -amt : amt);
        }
        bsRows = Object.keys(agg).filter((n) => agg[n] !== 0)
            .map((n) => ({ n, a: agg[n] }))
            .sort((x, y) => (y.a - x.a) || (x.n < y.n ? -1 : 1));
        bsPerson = 'အားလုံး';
        const limit = bsLimit;
        const ledger = [], over = [];
        for (let i = 0; i < 100; i++) {
            const n = String(i).padStart(2, '0');
            const net = agg[n] || 0;
            ledger.push({ n, a: net > limit ? limit : net });
            over.push({ n, a: net > limit ? net - limit : 0 });
        }
        bsSplit = { limit, ledger, over };
        const half = (cls, title, list, act) => {
            const total = list.filter((r) => r.a !== 0).reduce((x, r) => x + r.a, 0);
            const boxes = limit ? (total / limit).toFixed(1) : '0';
            return '<div class="bs-half ' + cls + '">' +
                '<div class="bs-half-head">' + title + '</div>' +
                '<div class="bs-scroll"><table><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr>' +
                bsOrdered(list, act, limit).map((r) => '<tr><td>' + r.n + '</td><td class="bs-amt">' +
                    (r.a !== 0 ? formatMoney(r.a) : '') + '</td></tr>').join('') +
                '</table></div>' +
                '<div class="bs-foot"><div class="bs-total">' +
                '<div class="bs-trow"><span>TOTAL</span><span>' + formatMoney(total) + '</span></div>' +
                (act === 'over' ? '' :
                '<div class="bs-trow"><span>အကွက်ရေ</span><span>' + boxes + ' ကွက်</span></div>') +
                '</div>' +
                '<div class="bs-actions">' +
                '<button type="button" data-bsact="copy-' + act + '">Copy</button>' +
                '<button type="button" data-bsact="share-' + act + '">' + (act === 'over' ? 'တင်' : 'Share') + '</button>' +
                (act === 'over' ? '<button type="button" class="bs-deduct" data-bsact="deduct-over">နှုတ်</button>' : '') +
                '</div></div></div>';
        };
        const splitHtml = half('ledger', 'လည်ဂျာ', ledger, 'ledger') +
            half('over', 'အကျွံ', over, 'over');
        const splitEl = keepInput ? document.querySelector('#bigsmallList .bs-split') : null;
        if (splitEl && $('bsLimitInput')) { splitEl.innerHTML = splitHtml; return; }
        $('bigsmallList').innerHTML =
            '<div class="bs-panel">' +
            '<label class="bs-limit-box"><span>Limit</span>' +
            '<input id="bsLimitInput" type="number" inputmode="numeric" min="0" autocomplete="off" value="' + limit + '"></label>' +
            '<div class="bs-split">' + splitHtml + '</div></div>';
        const bsLim = $('bsLimitInput');
        if (bsLim) {
            bsLim.addEventListener('input', () => {
                bsLimit = Number(bsLim.value) || 0; // blank = 0
                renderBigSmall(true); // panes only — cursor stays put
                saveLimitDebounced();
            });
            bsLim.addEventListener('keydown', (e) => { if (e.key === 'Enter') bsLim.blur(); });
            bsLim.addEventListener('blur', () => {
                if (String(bsLim.value).trim() === '') bsLim.value = '0';
            });
        }
    };
    const bsHalfText = (which) => {
        if (which === 'person') {
            return [s ? sessionLabel(s) : '', bsPerson].filter(Boolean)
                .concat(bsRows.map((r) => r.n + ' = ' + r.a)).join('\n');
        }
        if (!bsSplit) return '';
        const list = bsOrdered(bsSplit[which], which, bsSplit.limit);
        const total = bsSplit[which].filter((r) => r.a !== 0).reduce((x, r) => x + r.a, 0);
        return [s ? sessionLabel(s) : '', (which === 'ledger' ? 'လည်ဂျာ' : 'အကျွံ') + ' · Limit ' + bsSplit.limit]
            .filter(Boolean)
            .concat(list.map((r) => r.n + ' = ' + r.a))
            .concat(which === 'over' ? ['TOTAL ' + total]
                : ['TOTAL ' + total, 'အကွက်ရေ ' + (bsSplit.limit ? (total / bsSplit.limit).toFixed(1) : '0')]).join('\n');
    };
    // နှုတ်: akan picker (orange) -> in-app confirm -> existing
    // overShareStaged + confirmOverDeduct (session-lock guard, rollback).
    const bsDeduct = async (btn) => {
        if (!bsSplit) return;
        const over = bsSplit.over.filter((r) => r.a > 0)
            .map((r) => ({ number: r.n, excess: r.a }));
        if (!over.length) { showToast('အကျွံ မရှိပါ — နှုတ်စရာ မရှိ'); return; }
        const total = over.reduce((x, o) => x + o.excess, 0);
        let names = [];
        try { names = await getAkanBookieNames(); } catch (e) { names = []; }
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
        pick.addEventListener('click', (ev) => {
            const t = ev.target;
            if (t === pick || (t.closest && t.closest('[data-bspick="cancel"]'))) { pick.remove(); return; }
            const row = t.closest ? t.closest('[data-bsbookie]') : null;
            if (!row) return;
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
                // Fresh recompute at the CURRENT limit — never deduct stale rows.
                let fresh;
                try { fresh = await calcOverlimit(sessionId); }
                catch (e) { showToast('❌ ' + (e.message || e)); return; }
                if (fresh.limit !== bsLimit) {
                    showToast('❌ Limit ပြောင်းသွားပြီ — ပြန်စစ်ပါ');
                    await openBigSmall(sessionId);
                    return;
                }
                if (!fresh.over.length) { showToast('အကျွံ မရှိပါ'); return; }
                overShareStaged = {
                    bookie,
                    sessionId,
                    items: fresh.over.map((o) => ({ number: o.number, amount: o.excess })),
                };
                await confirmOverDeduct();
                if (!overShareStaged) await openBigSmall(sessionId); // success: refresh panes
            });
        });
    };
    on('bigsmallList', 'click', async (e) => {
        const btn = e && e.target && typeof e.target.closest === 'function'
            ? e.target.closest('[data-bsact]') : null;
        if (!btn) return;
        const [act, which] = btn.getAttribute('data-bsact').split('-');
        if (act === 'deduct') { await bsDeduct(btn); return; }
        const text = bsHalfText(which);
        if (!text || (which === 'person' && !bsRows.length)) { showToast('စာရင်း မရှိသေးပါ'); return; }
        if (act === 'copy') {
            const ok = await copyTextHelper(text);
            showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
        } else if (act === 'share') {
            await shareTextBest(text, which === 'over' ? 'အကျွံ' : which === 'ledger' ? 'လည်ဂျာ' : '⚖️ ကြီးငယ်');
        }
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
    // Server-direct (Pho Oct 27): sync to PocketBase so Agent can also block.
    // Returns true only if the server write landed; on failure an error toast
    // shows and callers must NOT show their success toast.
    const s = state.sessions.find((x) => x.id === sessionId);
    if (s) {
        s.blocked_numbers = JSON.stringify(clean);
        try {
            await direct.withRetry(() => direct.directSave('sessions', s));
        } catch (e) {
            showToast('❌ ' + (e.message || e));
            return false;
        }
    }
    return true;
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
            b.addEventListener('click', async (e) => {
                e.stopPropagation();
                const cur = getBlocked(sessionId).filter((n) => n !== b.dataset.unblock);
                const ok = await setBlocked(sessionId, cur);
                refresh();
                if (ok) showToast('🗑️ ဖြုတ်ပြီးပြီ');
            });
        });
    };
    const addNum = async () => {
        const v = $('blockedInput').value.replace(/\D/g, '').slice(-2).padStart(2, '0');
        if (!/^\d{2}$/.test(v)) { showToast('ဂဏန်း ၂ လုံး ထည့်ပါ'); return; }
        const cur = getBlocked(sessionId);
        if (cur.includes(v)) { showToast('ထည့်ပြီးသား ဖြစ်နေပါတယ်'); return; }
        const ok = await setBlocked(sessionId, cur.concat([v]));
        $('blockedInput').value = '';
        refresh();
        if (ok) showToast(`🚫 ${v} ပိတ်ပြီးပြီ`);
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
    // Server-direct: records come from the server, not local DB.
    // On a failed read, toast and return (modal never opens, so nothing blanks).
    let recs;
    try {
        recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    // On a failed wins read, keep the previous content (never blank it).
    let wins;
    try {
        wins = await _getWins(sessionId);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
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
    // Server-direct (Pho Oct 27): voucher records come from the server, not local DB.
    // Server rows carry ISO `created`; sort oldest-first on numeric created
    // (fallback _updated), same shape as the old local sort.
    const rows = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
    const recs = normServerRows(rows);
    const createdMs = (r) => {
        const c = r.created;
        if (typeof c === 'string') { const t = Date.parse(c); return Number.isNaN(t) ? 0 : t; }
        return c || 0;
    };
    return recs.slice().sort((a, b) =>
        (createdMs(a) || a._updated || 0) - (createdMs(b) || b._updated || 0));
}

function voucherPersonKey(r) {
    // Pho Oct 18: group by person_id when present (same-name persons stay separate).
    // Agent-synced: group under agent_name only (hide individual player names in Master).
    if (r.person_id) return 'id:' + r.person_id;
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

/* v280 (Pho crossed session/person/Copy/Print/Share): voucher nav
   native like Master Offline v87 — person cards (တက်ငွေ/ကော်/ကျန်ငွေ
   + ဘောက်ချာ N စောင်) -> NO list -> batch detail. Session = header
   session only, no second selector. Commission = that person's own
   registry % (resolveAgentForBucket); ကျန်ငွေ = တက်ငွေ − ကော်.
   Bettors A-Z first, akan orange at the very bottom. */
let voucherNav = { person: null, batch: null }; // batch = index into person's batches

async function renderVouchers() {
    await loadAgents(); // v233: fresh people for labels (see renderLedger)
    const sid = state.activeSessionId;
    if (sid !== state.voucherSessionId) voucherNav = { person: null, batch: null };
    state.voucherSessionId = sid;
    if (!sid) {
        $('voucherContent').innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>';
        state.lastVoucherText = '';
        state.lastVoucherModel = null;
        return;
    }
    await renderVoucherContent();
}

// v280 voucher nav taps (delegated; on() null-safe vs stale HTML).
on('voucherContent', 'click', (e) => {
    const t = e && e.target && typeof e.target.closest === 'function' ? e.target : null;
    if (!t) return;
    const personBtn = t.closest('[data-vnav-person]');
    if (personBtn) { voucherNav = { person: personBtn.getAttribute('data-vnav-person'), batch: null }; renderVoucherContent(); return; }
    const batchBtn = t.closest('[data-vnav-batch]');
    if (batchBtn) { voucherNav.batch = Number(batchBtn.getAttribute('data-vnav-batch')); renderVoucherContent(); return; }
    const backBtn = t.closest('[data-vnav-back]');
    if (backBtn) {
        if (backBtn.getAttribute('data-vnav-back') === 'people') voucherNav = { person: null, batch: null };
        else voucherNav.batch = null;
        renderVoucherContent();
    }
});

// Pho Oct 29: voucher edit/delete refresh in place (was location.reload).
window.refreshVoucherView = renderVouchers;

async function renderVoucherContent() {
    const sid = state.activeSessionId; // v280: header session only
    state.voucherSessionId = sid;
    const box = $('voucherContent');
    if (!sid) { box.innerHTML = ''; state.lastVoucherText = ''; state.lastVoucherModel = null; return; }

    // On a failed read, keep the previous voucher content (never blank it).
    let recs;
    try {
        recs = await sessionRecordsOrdered(sid);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    if (!recs.length) {
        box.innerHTML = '<div class="empty">စာရင်း မရှိသေးပါ</div>';
        state.lastVoucherText = '';
        state.lastVoucherModel = null;
        return;
    }

    // Winning numbers for yellow highlight
    // On a failed read, keep the previous voucher content (never blank it).
    let wins;
    try {
        wins = await _getWins(sid);
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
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

    // v280 nav level 1: person cards (Offline look). A-Z, akan bottom.
    const byLabel = (a, b) => String(a.label).localeCompare(String(b.label));
    const sortedPlayers = players.filter((p) => !p.isAkan).sort(byLabel)
        .concat(players.filter((p) => p.isAkan).sort(byLabel));
    const cur = sortedPlayers.find((p) => p.key === voucherNav.person) || null;
    if (!cur) {
        voucherNav = { person: null, batch: null };
        box.innerHTML = sortedPlayers.map((p) => {
            const total = p.batches.reduce((sum, b) => sum + b.items.reduce((x, r) => x + (Number(r.amount) || 0), 0), 0);
            const ag = resolveAgentForBucket(p.key, p.label);
            const pct = ag ? (Number(ag.commission) || 0) : 0;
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
        state.lastVoucherModel = null;
        return;
    }
    // v280 nav level 2: this person's NO list only.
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
        state.lastVoucherModel = null;
        return;
    }
    // v280 nav level 3: one batch detail (existing table below).
    const detailPlayers = [{ key: cur.key, label: cur.label, isAkan: cur.isAkan, batches: [cur.batches[voucherNav.batch]] }];

    // On-screen HTML: neat table per batch with per-batch total
    let html = '';
    detailPlayers.forEach((p) => {
        html += '<div class="v-player-block"><div class="v-player-name">' +
            (p.isAkan ? '⬆️ ' : '') + escHtml(p.label) +
            (p.isAkan ? ' <span class="ptype">အထွက်</span>' : '') + '</div>';
        p.batches.forEach((b) => {
            const bTotal = b.items.reduce((s, r) => s + (Number(r.amount) || 0), 0);
            // Group by formula_text for compact display (e.g. "အပူး 500" (10) 5000)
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
                    // Compact: formula text + (count) total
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
            html += '<div class="v-batch"><div class="v-batch-no">' + escHtml(b.label) + '</div>' +
                '<table class="v-table"><thead><tr><th>ဂဏန်း</th><th>ပမာဏ</th></tr></thead><tbody>' +
                rowsHtml +
                '</tbody><tfoot><tr><td>Total</td><td>' + formatMoney(bTotal) + '</td></tr></tfoot></table></div>';
        });
        html += '</div>';
    });
    box.innerHTML = '<button type="button" class="vnav-back" data-vnav-back="batches">‹ ' + escHtml(cur.label) + '</button>' + html;

    // Plain text (Pho's format: name → NO X → lines → Total per batch)
    // Compact: "အပူး 500 (10) 5000" for formula groups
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
    // v229: structured model for the receipt-image share — same source as
    // the voucher above, so the image carries the same numbers, amounts
    // and Totals; formula groups are expanded per-number in pair order.
    const _sess = state.sessions.find((x) => x.id === sid);
    state.lastVoucherModel = buildVoucherReceiptModel(detailPlayers, _sess ? sessionLabel(_sess) : '');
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

async function copyVoucher() {
    const t = state.lastVoucherText;
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    const ok = await copyTextHelper(t);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
}

function printVoucher() {
    const t = state.lastVoucherText;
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

/* v229 — Receipt-image share (2D Agent Offline v1.0.15 standard, Pho Dec 9:
   plain-text share to Viber/Telegram looks messy; it must look neat like a
   printed voucher). The image mirrors the PRINT receipt: white background,
   black text, bordered receipt, header + player + session, one line per
   number with its amount, Total. Formula groups are expanded into
   per-number rows in pair order (sortVoucherGroup), exactly like the
   Master-style voucher expansion — same numbers, amounts and Total as the
   shared text, only the presentation changes. No DeviceBridge here: this
   app runs in Chrome (PWA), where navigator.share / canShare exist.
   Fallback chain: image share -> text share (shareTextBest) -> copy
   fallback. A cancelled share sheet returns 'cancelled' WITHOUT falling
   through to text — the user chose not to share. */
function buildVoucherReceiptModel(players, sessionName) {
    if (!players || !players.length) return null;
    const isHedge = players.length > 0 && players.every((p) => p.isAkan);
    let grandTotal = 0;
    const sections = players.map((p) => {
        const up = p.isAkan ? '⬆️ ' : '';
        return {
            head: up + p.label,
            groups: p.batches.map((b) => {
                const byF = {}; const fOrder = [];
                b.items.forEach((r) => {
                    const ft = (r.formula_text || '').trim();
                    const key = ft || `__s__${r.id}`;
                    if (!byF[key]) { byF[key] = []; fOrder.push(key); }
                    byF[key].push(r);
                });
                const rows = [];
                let bTotal = 0;
                fOrder.forEach((key) => {
                    const grp = sortVoucherGroup(byF[key], (byF[key][0].formula_text || '').trim());
                    grp.forEach((r) => {
                        rows.push({ num: String(r.number).padStart(2, '0'), amt: up + formatMoney(r.amount) });
                        bTotal += Number(r.amount) || 0;
                    });
                });
                grandTotal += bTotal;
                return { label: b.label, rows, total: up + formatMoney(bTotal) };
            }),
        };
    });
    return {
        title: isHedge ? '⬆️ အထွက်' : '🧾 ဘောက်ချာ',
        sub: sessionName || '',
        sections,
        total: (isHedge ? '⬆️ ' : '') + formatMoney(grandTotal),
    };
}

/** Draw a receipt model on a canvas and return a PNG data URL, or null
 *  when the canvas is unavailable or rendering fails — the caller then
 *  falls back to the text share. Narrow receipt-strip proportions:
 *  600px wide, height grows with the lines. */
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

/** Text share with copy fallback. A dismissed sheet returns 'cancelled'
 *  and does NOT fall through to copy — the user chose not to share. */
async function shareTextBest(text, title) {
    if (navigator.share) {
        try { await navigator.share({ title, text }); return 'web'; }
        catch (e) { return 'cancelled'; }
    }
    const ok = await copyTextHelper(text);
    showToast(ok ? '✅ ကူးပြီးပြီ (share မရလို့)' : '❌ မျှဝေမရပါ');
    return 'copy';
}

/** Share a receipt PNG: (a) Web Share with files (Chrome/Android) ->
 *  (b) the text share (shareTextBest). A cancelled Web Share sheet
 *  returns 'cancelled' without falling through to text. */
async function shareImageBest(dataUrl, fileName, text, title) {
    try {
        if (navigator.share && navigator.canShare && typeof File !== 'undefined') {
            const file = new File([dataUrlToBlob(dataUrl)], fileName, { type: 'image/png' });
            if (navigator.canShare({ files: [file] })) {
                try { await navigator.share({ files: [file], title }); return 'web-image'; }
                catch (e) { return 'cancelled'; }
            }
        }
    } catch (e) { /* File construction failed — fall through to text share */ }
    return await shareTextBest(text, title);
}
window.buildVoucherReceiptModel = buildVoucherReceiptModel; // harness + console
window.drawReceiptImage = drawReceiptImage; // harness + console
window.shareImageBest = shareImageBest; // harness + console
window.shareTextBest = shareTextBest; // harness + console

async function shareVoucher() {
    const t = state.lastVoucherText;
    if (!t) { showToast('ဘောက်ချာ မရှိသေးပါ'); return; }
    // v229: image first, text as fallback (never a dead button).
    const model = state.lastVoucherModel || null;
    const dataUrl = model ? drawReceiptImage(model) : null;
    if (dataUrl) { await shareImageBest(dataUrl, 'voucher.png', t, '🧾 ဘောက်ချာ'); return; }
    await shareTextBest(t, '🧾 ဘောက်ချာ');
}

/* ================= 🔴 အကျွံဂဏန်းများ (OVER-LIMIT) ================= */

async function calcOverlimit(sessionId) {
    const s = state.sessions.find((x) => x.id === sessionId);
    const limit = sessionLimit(s);
    // Server-direct: records come from the server, not local DB.
    const recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: `session = "${sessionId}"`, sort: 'created' }));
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
    return { limit, over };
}

/* ================= v232 — over-list chunking + မျှ divide per CHUNK =================
 * Pho Dec 11: chunk the over list into 10/20/30-row parts with per-chunk
 * Share (v231). CORRECTED Dec 11 11:56: မျှ divides a CHUNK (a voucher/
 * part), not one row and not the whole sheet — '၂၀ကွက်ခွဲ မျှ မယ် /
 * ၂၀ကွက်ခွဲ မျှမလိုရင်မဖွင့်ဘူး'. Each chunk card carries ONE small မျှ
 * control, CLOSED by default; opening it shows [2]/[3] pills for that
 * chunk only and displays the chunk as No1/No2(/No3) sub-vouchers with
 * divided amounts. All controls are small toggle pills — tap again
 * deselects. */
let overChunkSize = 10;      // default 10 (approved mockup); null = whole list, one part
let overChunkDivides = {};   // chunk index -> part count (2 or 3) for the မျှ split

/** Split a list into chunks of N rows (null size = one chunk, whole list). Pure. */
function chunkOverRows(over, size) {
    if (!size || size <= 0) return [over.slice()];
    const out = [];
    for (let i = 0; i < over.length; i += size) out.push(over.slice(i, i + size));
    return out.length ? out : [[]];
}

/** Split an amount into `parts` as evenly as possible; extra 1s go to the
 *  earliest parts. The parts ALWAYS sum to the original amount. Pure. */
function splitAmount(amount, parts) {
    const amt = Math.max(0, Math.floor(Number(amount) || 0));
    const n = Math.max(1, Math.floor(Number(parts) || 1));
    const base = Math.floor(amt / n);
    const rem = amt - base * n;
    const out = [];
    for (let i = 0; i < n; i++) out.push(base + (i < rem ? 1 : 0));
    return out;
}

/** Chunked over tables HTML (reads overChunkSize/overChunkDivides). Each
 *  chunk is its own card with an အပိုင်း N header, ONE small မျှ control
 *  (closed by default), and a small Share pill. A divided chunk shows its
 *  No1/No2(/No3) sub-vouchers instead of the plain rows table; other
 *  chunks are unaffected. */
function renderOverChunksHtml(over) {
    const chunks = chunkOverRows(over, overChunkSize);
    return chunks.map((ch, ci) => {
        const div = overChunkDivides[ci] || 0;
        let head = '<div class="over-chunk-head"><span>အပိုင်း ' + (ci + 1) + '</span><span class="over-chunk-ctl">' +
            '<button class="mini-pill' + (div ? ' on' : '') + '" type="button" onclick="toggleOverChunkDivide(' + ci + ')">မျှ</button>';
        if (div) {
            head += [2, 3].map((p) =>
                '<button class="divide-pill' + (p === div ? ' on' : '') + '" type="button" onclick="setOverChunkDivideParts(' + ci + ', ' + p + ')">' + p + '</button>').join('');
        }
        head += '</span>';
        if (!div) {
            head += '<button class="btn small gray mini-share" type="button" onclick="copyOverChunk(' + ci + ')">📋 Copy</button>' +
                '<button class="btn small gold mini-share" type="button" onclick="shareOverChunk(' + ci + ')">📤 Share</button>';
        }
        head += '</div>';
        if (!div) {
            const rows = ch.map((o) => overRowHtml(o)).join('');
            return '<div class="card">' + head +
                '<table class="data"><tr><th>ဂဏန်း</th><th>အကျွံ</th></tr>' + rows + '</table></div>';
        }
        // Divided chunk: N sub-vouchers, each with this chunk's numbers at
        // divided amounts (zero-amount rows skipped, as in the share text),
        // each with its own Share pill — one part at a time (Pho: တခုစီလေ).
        const subs = [];
        for (let m = 0; m < div; m++) {
            const rows = ch.map((o) => {
                const amt = splitAmount(o.excess, div)[m];
                if (!(amt > 0)) return '';
                return '<tr><td>' + escHtml(o.number) + '</td><td><b>' + formatMoney(amt) + '</b></td></tr>';
            }).join('');
            subs.push('<div class="over-sub"><div class="over-chunk-head"><span>အပိုင်း ' + (ci + 1) + ' No' + (m + 1) + '</span>' +
                '<button class="btn small gray mini-share" type="button" onclick="copyOverChunkPart(' + ci + ', ' + m + ')">📋 Copy</button>' +
                '<button class="btn small gold mini-share" type="button" onclick="shareOverChunkPart(' + ci + ', ' + m + ')">📤 Share</button></div>' +
                '<table class="data"><tr><th>ဂဏန်း</th><th>အကျွံ</th></tr>' + rows + '</table></div>');
        }
        return '<div class="card">' + head + subs.join('') + '</div>';
    }).join('');
}

function overRowHtml(o) {
    return '<tr class="over-row"><td>' + escHtml(o.number) + '</td>' +
        '<td><b>' + formatMoney(o.excess) + '</b></td></tr>';
}

/** Chunk-size toggle: tap selects, tap again deselects (whole list, one part).
 *  A new chunk layout makes per-chunk divides stale — close them all. */
function toggleOverChunkSize(size) {
    overChunkSize = (overChunkSize === size) ? null : size;
    overChunkDivides = {};
    document.querySelectorAll('.chunk-pill').forEach((b) => {
        b.classList.toggle('on', Number(b.textContent) === overChunkSize);
    });
    renderOverlimit();
}

/** မျှ toggle on a chunk card: first open defaults to 2 parts (Pho's
 *  example); tapping the open chunk again closes the split. */
function toggleOverChunkDivide(ci) {
    if (overChunkDivides[ci]) delete overChunkDivides[ci];
    else overChunkDivides[ci] = 2;
    renderOverlimit();
}

/** မျှ part-count toggle for one chunk: tap the selected count again to
 *  close the split. */
function setOverChunkDivideParts(ci, parts) {
    if (overChunkDivides[ci] === parts) delete overChunkDivides[ci];
    else overChunkDivides[ci] = parts;
    renderOverlimit();
}
window.chunkOverRows = chunkOverRows; // harness + console
window.splitAmount = splitAmount; // harness + console
window.toggleOverChunkSize = toggleOverChunkSize; // harness + console
window.toggleOverChunkDivide = toggleOverChunkDivide; // harness + console
window.setOverChunkDivideParts = setOverChunkDivideParts; // harness + console
window.renderOverChunksHtml = renderOverChunksHtml; // harness + console

async function renderOverlimit() {
    // Over-limit follows the ACTIVE session — no dropdown (Pho Oct 28: no mis-pick).
    const sid = state.activeSessionId;
    state.overSessionId = sid;
    const s = state.sessions.find((x) => x.id === sid);
    // v281: session label crossed out — over follows header session silently.
    const box = $('overContent');
    if (!sid) {
        box.innerHTML = '<div class="empty">ပွဲ မရှိသေးပါ</div>';
        state.lastOverText = '';
        return;
    }
    // v230: staged deduct items belong to one session only — a session
    // switch makes them stale.
    if (overShareStaged && overShareStaged.sessionId !== sid) discardOverShare();
    // Over-limit card's own bookie selector fills in the BACKGROUND — the
    // table below must not wait for it (speed fix, Pho Oct 28). A current
    // selection always wins over a stale in-flight fill.
    const overSel = $('overBookieSelect');
    if (overSel) {
        const prevOver = overSel.value;
        getAkanBookieNames().then((overNames) => {
            const cur = overSel.value;
            overSel.innerHTML = '<option value="">-- အကန်ဒိုင်ရွေးရန် --</option>' +
                overNames.map((k) => '<option value="' + escHtml(k) + '">' + escHtml(k) + '</option>').join('');
            if (cur && overNames.includes(cur)) overSel.value = cur;
            else if (prevOver && overNames.includes(prevOver)) overSel.value = prevOver;
        }).catch(() => { /* keep previous options on a failed read */ });
    }
    // On a failed read, keep the previous content (never blank it).
    let limit, over;
    try {
        ({ limit, over } = await calcOverlimit(sid));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    // v281: Limit label crossed out.

    if (!over.length) {
        box.innerHTML = '<div class="empty">✅ အကျွံ မရှိပါ<br>Limit ' + formatMoney(limit) + ' ကျော်တာ မရှိဘူး</div>';
        state.lastOverText = '';
        return;
    }

    // v231: chunked display (fix point 1) — two columns only, ဂဏန်း | အကျွံ.
    box.innerHTML = renderOverChunksHtml(over);

    state.lastOverText = over.map((o) => o.number + ' ' + o.excess).join('\n');
}

/* v281: Copy per အပိုင်း beside Share (Pho Dec 22) — whole-list
 * အကျွံစာရင်း ကူးရန် removed. Same rows text as the old whole copy
 * (`number excess` lines), scoped to that one sheet; fresh recompute
 * like Share so the copied rows are current. Copy does NOT stage a
 * deduct (only Share does, v230 canon). */
async function copyOverRows(rows) {
    if (!rows || !rows.length) { showToast('အကျွံ မရှိပါ'); return; }
    const t = rows.map((o) => o.number + ' ' + o.excess).join('\n');
    const ok = await copyTextHelper(t);
    showToast(ok ? '✅ ကူးပြီးပြီ' : '❌ ကူးမရပါ');
}
async function copyOverChunk(idx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    let over;
    try { ({ over } = await calcOverlimit(sid)); }
    catch (e) { showToast('❌ ' + (e.message || e)); return; }
    await copyOverRows(chunkOverRows(over, overChunkSize)[idx]);
}
async function copyOverChunkPart(ci, partIdx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    const parts = overChunkDivides[ci];
    if (!parts) { showToast('❌ မျှ မဖွင့်ရသေးပါ'); return; }
    let over;
    try { ({ over } = await calcOverlimit(sid)); }
    catch (e) { showToast('❌ ' + (e.message || e)); return; }
    const chunk = chunkOverRows(over, overChunkSize)[ci];
    if (!chunk || !chunk.length) { showToast('❌ အကျွံ ပြောင်းသွားပြီ — ပြန်စစ်ပါ'); return; }
    const rows = [];
    for (const o of chunk) {
        const amt = splitAmount(o.excess, parts)[partIdx];
        if (amt > 0) rows.push({ number: String(o.number), excess: amt });
    }
    await copyOverRows(rows);
}
window.copyOverChunk = copyOverChunk; // harness + console
window.copyOverChunkPart = copyOverChunkPart; // harness + console

/* ================= v230 — အကျွံ Share + အတည်ပြု → လည်ဂျာက နှုတ် =================
 * Pho Dec 9 (offline 2D/3D settled, option B): share first, then confirm,
 * then deduct — never auto-deduct when the share sheet opens.
 * Online Master runs in Chrome (PWA): navigator.share, no DeviceBridge. */

let overShareStaged = null;   // { bookie, sessionId, items: [{number, amount}] } or null
let overDeductInFlight = false; // double-tap guard for the ✅ deduct button

/** Share text (2D): bookie / date + session type / [part label] /
 *  `number excess` lines. NO Total line, NO 'ဒိုင်ကန်ရန်'. Pure — harness-tested.
 *  The part label (e.g. 'အပိုင်း ၁ No1') is added only for sub-voucher
 *  shares, so parts from different chunks can't be confused. */
function buildOverShareText(bookie, session, over, partLabel) {
    const lines = [bookie, (session.date || '') + ' ' + (session.timeType || '')];
    if (partLabel) lines.push(partLabel);
    for (const o of over) lines.push(o.number + ' ' + o.excess);
    return lines.join('\n');
}

function showOverConfirmBar() {
    const bar = $('overConfirmBar');
    if (bar) bar.hidden = false;
}
function hideOverConfirmBar() {
    const bar = $('overConfirmBar');
    if (bar) bar.hidden = true;
}

/** Discard staged deduct items (cancel / leave screen / change bookie).
 *  Also clears any open chunk မျှ splits — they belong to the current over list. */
function discardOverShare() {
    overShareStaged = null;
    overChunkDivides = {};
    hideOverConfirmBar();
}

/** Core share: share the given rows (a chunk, a မျှ sub-voucher, or the
 *  whole list) with the v230 format, then stage exactly those rows for
 *  the confirm bar. */
async function shareOverRows(rows, partLabel) {
    // v231: the over screen's own bookie selector only (no other fallback).
    const bookie = (($('overBookieSelect') && $('overBookieSelect').value) || '').trim() || null;
    if (!bookie) { showToast('❌ ဒိုင် နာမည် ရွေးပါ'); return; }
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    if (!rows || !rows.length) { showToast('အကျွံ မရှိပါ'); return; }
    const s = state.sessions.find((x) => x.id === sid);
    const text = buildOverShareText(bookie, s || {}, rows, partLabel);
    if (!navigator.share) { showToast('❌ ဒီဘရောင်ဇာမှာ Share မရပါ'); return; }
    try {
        await navigator.share({ title: 'အကျွံ', text });
    } catch (e) {
        // User dismissed the sheet (AbortError) or share failed: nothing
        // staged, no confirm bar — the user chose not to share.
        showToast('❌ မျှဝေမရပါ — မပို့ရသေးပါ');
        return;
    }
    overShareStaged = {
        bookie,
        sessionId: sid,
        items: rows.map((o) => ({ number: o.number, amount: o.excess })),
    };
    showOverConfirmBar();
}

/** Whole list (kept: deselect-all chunk size = one chunk = whole list). */
async function shareOverlimit() {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    let over;
    try {
        ({ over } = await calcOverlimit(sid));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    if (!over.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(over);
}

/** v231: share ONE chunk (fresh recompute, so the rows are current). */
async function shareOverChunk(idx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    let over;
    try {
        ({ over } = await calcOverlimit(sid));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    const chunk = chunkOverRows(over, overChunkSize)[idx];
    if (!chunk || !chunk.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(chunk);
}

/** v232: share ONE sub-voucher (one part of one divided chunk). The part
 *  amounts come from a fresh recompute, so they are current; a chunk that
 *  is not divided, a missing chunk, or a stale row is refused, never guessed. */
async function shareOverChunkPart(ci, partIdx) {
    const sid = state.activeSessionId;
    if (!sid) { showToast('အကျွံ မရှိပါ'); return; }
    const parts = overChunkDivides[ci];
    if (!parts) { showToast('❌ မျှ မဖွင့်ရသေးပါ'); return; }
    let over;
    try {
        ({ over } = await calcOverlimit(sid));
    } catch (e) {
        showToast('❌ ' + (e.message || e));
        return;
    }
    const chunk = chunkOverRows(over, overChunkSize)[ci];
    if (!chunk || !chunk.length) {
        showToast('❌ အကျွံ ပြောင်းသွားပြီ — ပြန်စစ်ပါ');
        return;
    }
    const label = 'အပိုင်း ' + (ci + 1) + ' No' + (partIdx + 1);
    const rows = [];
    for (const o of chunk) {
        const amt = splitAmount(o.excess, parts)[partIdx];
        if (!(amt > 0)) continue;
        if ((Number(o.excess) || 0) < amt) {
            showToast('❌ အကျွံ ပြောင်းသွားပြီ — ပြန်စစ်ပါ');
            return;
        }
        rows.push({ number: String(o.number), excess: amt });
    }
    if (!rows.length) { showToast('အကျွံ မရှိပါ'); return; }
    await shareOverRows(rows, label);
}
window.shareOverRows = shareOverRows; // harness + console
window.shareOverChunk = shareOverChunk; // harness + console
window.shareOverChunkPart = shareOverChunkPart; // harness + console

/** ✅ နှုတ်မယ်: save one akan record per staged over row (ONE batch),
 *  in chunks of 5 like saveEntryBatch, with savedIds rollback on failure. */
async function confirmOverDeduct() {
    if (overDeductInFlight) return;
    if (!overShareStaged) { hideOverConfirmBar(); return; }
    overDeductInFlight = true;
    const staged = overShareStaged;
    const savedIds = [];
    try {
        const lk = await isSessionLocked(staged.sessionId);
        if (lk.locked) { showToast('🔒 ' + lk.reason + ' — နှုတ် မရပါ'); return; }
        const sess = state.sessions.find((x) => x.id === staged.sessionId);
        const batchNo = 'B' + Date.now().toString(36) + 'ov';
        // Each record (with its id) is built ONCE outside withRetry — a
        // lost-response retry reuses the same id so directCreate's
        // duplicate protection holds (same pattern as saveEntryBatch).
        const recs = staged.items.map((it) => ({
            id: uid(),
            tenant: state.tenantPbId,
            session: staged.sessionId,
            session_date: sess ? sess.date : null,
            session_timeType: sess ? sess.timeType : null,
            number: String(it.number).padStart(2, '0'),
            amount: Number(it.amount) || 0,
            agent_name: staged.bookie,
            player_name: staged.bookie,
            record_type: 'akan',
            batch_no: batchNo,
        }));
        for (let i = 0; i < recs.length; i += 5) {
            const chunk = recs.slice(i, i + 5);
            const results = await Promise.all(chunk.map((rec) =>
                direct.withRetry(() => direct.directCreate('lottery_records', rec))
                    .then((saved) => ({ ok: true, id: saved && saved.id ? saved.id : rec.id }))
                    .catch((e) => ({ ok: false, e }))));
            for (const r of results) {
                if (r.ok) savedIds.push(r.id);
                else throw r.e;
            }
        }
        overShareStaged = null;
        // The list changed — chunk indexes may shift, so close any open
        // chunk မျှ splits; the user re-opens one if still needed.
        overChunkDivides = {};
        hideOverConfirmBar();
        showToast('✅ လည်ဂျာက နှုတ်ပြီးပြီ');
        await loadSessions();
        renderSessions();
        renderLedger();
        await renderOverlimit();
    } catch (e) {
        // Roll back this attempt's rows (best-effort) so a retry saves a
        // clean batch; the staged items stay so the user can retry.
        await Promise.all(savedIds.map((id) =>
            direct.withRetry(() => direct.directDelete('lottery_records', id)).catch(() => { /* keep going */ })));
        showToast('နှုတ်မရပါ: ' + e.message);
    } finally {
        overDeductInFlight = false;
    }
}

/** ✕ မနှုတ်ဘူး: discard staged items, hide the bar, create nothing. */
function cancelOverDeduct() {
    discardOverShare();
}
window.buildOverShareText = buildOverShareText; // harness + console
window.shareOverlimit = shareOverlimit; // harness + console
window.confirmOverDeduct = confirmOverDeduct; // harness + console
window.cancelOverDeduct = cancelOverDeduct; // harness + console
window.discardOverShare = discardOverShare; // harness + console

/* v231: the separate akan entry screen is gone (fix point 4) — the over
   screen's bookie picker still uses getAkanBookieNames. */
/** Bookie names for the akan selectors: distinct names from prior OUTGOING
    (akan) bets, all sessions, plus registered အကန်ဒိုင် persons.
    Throws on a failed read — callers keep their previous options. */
async function getAkanBookieNames() {
    // Speed fix (Pho Oct 28): ONE query for all OUTGOING (akan) bets, not one
    // request per session — the per-session loop got slower as sessions piled up.
    // Order is first-appearance by record creation, same as before for a dropdown.
    const seen = new Set();
    const order = [];
    const recs = await direct.withRetry(() => direct.directList('lottery_records', state.tenantPbId, { filter: 'record_type = "akan"', sort: 'created' }));
    for (const r of recs) {
        const k = (r.player_name || r.agent_name || '').trim();
        if (k && !seen.has(k)) { seen.add(k); order.push(k); }
    }
    for (const a of state.agents || []) {
        if ((a.person_type || 'agent') !== 'akan') continue;
        const k = (a.name || '').trim();
        if (k && !seen.has(k)) { seen.add(k); order.push(k); }
    }
    return order;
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
                const uTenant = typeof u.tenant === 'string' ? u.tenant : (u.tenant && u.tenant.id);
                if (uTenant !== tenantId) return false;
                // Match by name prefix "Agent N" OR by email pattern agent_<tenantId>_<n>@2dpro.local
                // (Pho Oct 19: some agent accounts have custom display names like Bb/Ss/Ld)
                const name = (u.name || '').trim();
                if (name.toLowerCase().startsWith('agent ')) return true;
                const email = (u.email || '').toLowerCase();
                return email.startsWith(`agent_${tenantId.toLowerCase()}_`) && email.endsWith('@2dpro.local');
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
                '<td><button class="btn small" style="padding:4px 8px;font-size:13px;background:#1e3a5f;color:#7dd3fc;border:1px solid #2d5a8f" onclick="regenerateAgentCode(\'' + agent.id + '\',' + n + ',\'' + tenantId + '\',\'' + escHtml(agent.name || `Agent ${n}`).replace(/'/g, "\\'") + '\')">🔑 Code အသစ်</button></td>' +
                '<td>' + (disabled ? '<span style="color:#ef4444">🔴 ပိတ်</span>' : '<span style="color:#4ade80">🟢 ဖွင့်</span>') + '</td>' +
                '<td style="white-space:nowrap"><button class="btn small ' + (disabled ? 'gray' : 'red') + '" style="padding:4px 8px;font-size:13px" onclick="toggleAgentDisabled(\'' + agent.id + '\',' + (!disabled) + ')">' + (disabled ? 'ဖွင့်' : 'ပိတ်') + '</button>' +
                '<button class="btn small" style="padding:4px 8px;font-size:13px;background:#374151;color:#fca5a5;border:1px solid #4b5563;margin-left:4px" onclick="deleteAgentAccount(\'' + agent.id + '\',\'' + escHtml(agent.name || `Agent ${n}`).replace(/'/g, "\\'") + '\')">×</button></td>' +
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

/** Pho Oct 19: Regenerate an agent's link code (new secret).
 *  PocketBase does not allow users to update another user's password via client API,
 *  so we delete and recreate the agent account with the same number but new secret.
 *  Old codes stop working immediately. Shows the new code once. */
window.regenerateAgentCode = async function regenerateAgentCode(agentId, agentNum, tenantId, agentName) {
    if (!confirm(`Agent ${agentNum} ရဲ့ Code အသစ်ထုတ်မလား?\n(အဟောင်း code တွေ သုံးမရတော့ဘူး)`)) return;
    try {
        // Delete the old account
        await pb.del('users', agentId);
        // Recreate with same number, new secret
        const secret = generateAgentSecret();
        const pass = agentPasswordForNum(tenantId, agentNum, secret);
        const email = agentEmailForNum(tenantId, agentNum);
        await pb.create('users', {
            email: email,
            password: pass,
            passwordConfirm: pass,
            name: agentName || `Agent ${agentNum}`,
            tenant: tenantId
        });
        const code = agentCodeFor(tenantId, agentNum, secret);
        renderAgentList();
        prompt(`✅ Code အသစ်ရပြီ\n(ကူးယူပါ — ဒီတစ်ခါပဲ ပြမယ်):`, code);
    } catch (e) {
        let msg = e.message || 'error';
        try {
            const respData = e.response && e.response.data;
            if (respData && respData.message) msg = respData.message;
        } catch (_) {}
        showToast('❌ ' + msg);
        renderAgentList();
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
    if (!confirm('App data အကုန် ရှင်း မလား? (login ပြန် ဝင် ရ မယ်)')) return;
    // Server-direct (Pho Oct 27): no local DB to wipe — clear storage and reload.
    // App Reset = အထဲမှာ ဘာမှမရှိရတော့ဘူး, အကုန် clear. Reload lands on the
    // login screen (pb_auth + saved credentials live in localStorage).
    // NOTE (final sweep, Pho Oct 27): stale IndexedDB bytes may remain on disk,
    // but the app never reads them; the database file itself is left in place.
    try { localStorage.clear(); } catch (e) { /* ignore */ }
    try { sessionStorage.clear(); } catch (e) { /* ignore */ }
    location.reload();
}

/* 🗑️ Nuclear Wipe: delete ALL server data for tenant + clear local */
async function nuclearWipe() {
    if (!confirm('⚠️ Server + App data အကုန် ဖျက်မလား?\nပွဲစဥ်၊ စာရင်း၊ ပေါက်သီး အကုန် ပျက်မယ် — ပြန်မရဘူး!')) return;
    if (!confirm('သေချာလား? အကုန် ပျက်မယ်!')) return;
    const tid = state.tenantPbId;
    if (!tid) { showToast('❌ Tenant မရှိ'); return; }
    showToast('🗑️ Server ရှင်းနေတယ်...');
    try {
        // Delete all lottery_records for tenant
        const recs = await pb.listAll('lottery_records', { filter: `tenant="${tid}"` });
        for (const r of recs) {
            try { await pb.del('lottery_records', r.id); } catch (e) { /* ignore */ }
        }
        // Delete all winning_numbers for tenant
        const wns = await pb.listAll('winning_numbers', { filter: `tenant="${tid}"` });
        for (const w of wns) {
            try { await pb.del('winning_numbers', w.id); } catch (e) { /* ignore */ }
        }
        // Delete all sessions for tenant
        const sess = await pb.listAll('sessions', { filter: `tenant="${tid}"` });
        for (const s of sess) {
            try { await pb.del('sessions', s.id); } catch (e) { /* ignore */ }
        }
        showToast(`✅ Server ရှင်းပြီးပြီ (${recs.length + wns.length + sess.length} ခု)`);
    } catch (e) {
        showToast('❌ Server ရှင်းမရဘူး: ' + e.message);
        return;
    }
    // Local IndexedDB is no longer used — nothing local left to clear.
    try { localStorage.clear(); } catch (e) { /* ignore */ }
    try { sessionStorage.clear(); } catch (e) { /* ignore */ }
    location.reload();
}

/** Long-press Edit/Delete for voucher rows (Pho's spec: nothing shows until long-press) */
(function() {
    let pressTimer = null;
    let pressTarget = null;
    const clearPress = () => {
        if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
        pressTarget = null;
    };
    const onPressStart = (e) => {
        const trG = e.target.closest ? e.target.closest('tr[data-rids]') : null;
        if (trG) {
            pressTarget = trG;
            pressTimer = setTimeout(() => {
                showGroupMenu(pressTarget.getAttribute('data-rids'), e);
                clearPress();
            }, 600);
            return;
        }
        const tr = e.target.closest('tr[data-rid]');
        if (!tr) return;
        pressTarget = tr;
        pressTimer = setTimeout(() => {
            showEditDeleteMenu(pressTarget.getAttribute('data-rid'), e);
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
            // Server-direct (Pho Oct 27): directGet throws on 404, so a missing
            // record maps to the same 'မတွေ့ပါ' alert as the old db.get undefined.
            let r = null;
            try { r = await direct.directGet('lottery_records', rid); } catch (e) { r = null; }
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
            // Server-direct (Pho Oct 27): verify existence first (same silent
            // return as before), then update ONLY number+amount — exactly what
            // the old sync.mutate sent; other server fields stay untouched.
            let r = null;
            try { r = await direct.directGet('lottery_records', rid); } catch (e) { r = null; }
            if (!r) return;
            await direct.withRetry(() => direct.directSave('lottery_records', { id: rid, number: num, amount: amt }));
            closeEditDeleteMenu();
            if (window.refreshVoucherView) await window.refreshVoucherView();
            else location.reload();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteRecord = async function(rid) {
        closeEditDeleteMenu();
        if (!confirm('ဖျက်မလား?')) return;
        try {
            // Server-direct (Pho Oct 27): directDelete treats 404 as success.
            await direct.withRetry(() => direct.directDelete('lottery_records', rid));
            if (window.refreshVoucherView) await window.refreshVoucherView();
            else location.reload();
        } catch (e) { alert('Error: ' + e.message); }
    };

    // Pho Oct 20: Long-press on GROUPED formula rows — edit/delete the whole group.
    // Grouped rows carry data-rids (all record IDs in the formula group).
    let _grpIds = [];
    const _grpRefresh = async () => {
        if (window.refreshVoucherView) await window.refreshVoucherView();
        else location.reload();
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
        setTimeout(() => { document.addEventListener('click', closeEditDeleteMenu, { once: true }); }, 100);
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
            // Server-direct (Pho Oct 27): retried read; a record still missing
            // after retries drops from _grpIds below, as before.
            try {
                const r = await direct.withRetry(() => direct.directGet('lottery_records', id));
                if (r) recs.push(r);
            } catch (e) { /* gone — dropped */ }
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
                // Server-direct (Pho Oct 27): unchanged rows still skip the write,
                // as before; changed rows update ONLY number+amount.
                let r = null;
                try { r = await direct.withRetry(() => direct.directGet('lottery_records', id)); } catch (e) { r = null; }
                if (!r) continue;
                if (String(r.number) !== num || Number(r.amount) !== amt) {
                    await direct.withRetry(() => direct.directSave('lottery_records', { id, number: num, amount: amt }));
                }
            }
            closeEditDeleteMenu();
            await _grpRefresh();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteOneInGroup = async function(rid) {
        if (!confirm('ဒီ ၁ ကွက် ဖျက်မလား?')) return;
        try {
            // Server-direct (Pho Oct 27).
            await direct.withRetry(() => direct.directDelete('lottery_records', rid));
            _grpIds = _grpIds.filter((x) => x !== rid);
            if (!_grpIds.length) { closeEditDeleteMenu(); await _grpRefresh(); }
            else await renderGroupModal();
        } catch (e) { alert('Error: ' + e.message); }
    };
    window.deleteRecordGroup = async function(ridsStr) {
        closeEditDeleteMenu();
        const ids = ridsStr.split(',').filter(Boolean);
        let total = 0;
        for (const id of ids) {
            // Server-direct (Pho Oct 27): a missing record contributes 0, as before.
            try {
                const r = await direct.withRetry(() => direct.directGet('lottery_records', id));
                if (r) total += Number(r.amount) || 0;
            } catch (e) { /* gone — contributes 0 */ }
        }
        if (!confirm(ids.length + ' ကွက် လုံး ဖျက်မလား? (စုစုပေါင်း ' + total + ')')) return;
        try {
            for (const id of ids) {
                await direct.withRetry(() => direct.directDelete('lottery_records', id));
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

/* ================= 📷 Scan (v242, DESIGN.md Dec 14) =================
   Chooser -> camera/gallery -> compress max 1280px JPEG (low-memory scaled decode) -> POST /scan ->
   lines APPEND to board textarea (editable) + written-total cross-check.
   NEVER auto-saves: user checks/edits, taps save himself. */
/* on() null-safe helper already defined above (version-skew guard). */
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
        const ta = document.getElementById('boardText');
        if (!ta) { showScanInfo('❌ Board မတွေ့ပါ'); return; }
        showScanPhoto(image_b64); // original photo right side for compare
        // Append (never replace, never auto-save) — user edits then saves himself.
        ta.value = (ta.value && ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' : '') + lines.join('\n');
        try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
        try { renderBoardLineCheck(); } catch (e) {}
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
    var KEY = 'boardRestore_2dMaster_v1', TTL = 12 * 60 * 60 * 1000;
    var restoring = false, restoreDone = false, cancelled = false, lastCore = '';
    function el(id) { return document.getElementById(id); }
    function hash(s) { s = String(s || ''); var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
    function owner() { try { return hash((state.user && state.user.id) || ''); } catch (e) { return ''; } }
    function read() { try { var r = JSON.parse(localStorage.getItem(KEY) || 'null'); return (r && r.v === 1) ? r : null; } catch (e) { return null; } }
    function clearSaved() { lastCore = ''; try { localStorage.removeItem(KEY); } catch (e) {} }
    function capture() { var main = el('page-main');
      if (!main || !main.classList.contains('active')) return null;
      var boardOpen = !!(el('modal-board') && el('modal-board').classList.contains('open'));
      var entryOpen = !!(el('tab-entry') && el('tab-entry').classList.contains('active'));
      if (!boardOpen && !entryOpen) return null;
      return {
        view: boardOpen ? 'board' : 'entry',
        session: boardOpen ? (state.boardSessionId || state.activeSessionId || '') : (state.activeSessionId || ''),
        person: boardOpen ? ((el('boardTarget') || {}).value || '') : ((el('entryPlayerSelect') || {}).value || ''),
        text: boardOpen ? ((el('boardText') || {}).value || '') : ''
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
        if (!state.user || !state.sessions.length) return false;
        if (!state.sessions.some(function (s) { return s.id === saved.session; })) return 'discard';
        await openEntry(saved.session);
        var person = saved.person || '';
        var entrySel = el('entryPlayerSelect');
        var hasPerson = !!(person && entrySel && Array.from(entrySel.options).some(function (o) { return o.value === person; }));
        if (hasPerson) pickEntryPerson(person);
        if (saved.view === 'board') {
          openBoard(saved.session);
          if (hasPerson) pickBoardPerson(person);
          var ta = el('boardText');
          if (ta) { ta.value = saved.text || ''; ta.setAttribute('inputmode', 'none'); }
          renderBoardLineCheck();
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

