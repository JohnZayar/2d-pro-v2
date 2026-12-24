/* ui-port.js v5 — 2D Master Offline v106 redesign ported to Master online /
 * Agent online / Agent Offline (Pho approved Dec 21 2026).
 *
 * SEPARABLE BY DESIGN: this file + ui-port.css are the whole port.
 * app.js, parser, sync/PocketBase, login, tenant isolation, agent
 * privacy and the close rule are NOT touched — every save/copy/share/
 * print/deduct still runs the app's own existing code paths. If a
 * parallel parser fix supersedes parser v44, rebase = drop the new
 * parser/app.js in; ui-port needs no change (it only rearranges DOM
 * the app renders and inserts text into the board textarea).
 *
 * Ported: one-board entry (board embedded in entry screen, big board,
 * big board keyboard digit 60px/formula 52px). Auto-zeros REMOVED
 * Dec 24 2026 (Pho: သုည ၂လုံးအော်တိုကပ်ဖြုတ်, ကျန်တာမထိ) — board
 * keys insert exactly what is tapped; phone keyboard untouched.
 * voucher 3-step nav (person cards -> NO list -> detail). Ledger original only.
 * totals only (agent_name-filtered, same filter as getSessionRecords).
 */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var APP = $('tab-entry') ? 'master' : ($('screen-bigsmall') ? 'agentoff' : 'agent');
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var money = function (n) { return Number(n || 0).toLocaleString('en-US'); };
  var num = function (s) { return Number(String(s || '').replace(/[^0-9.-]/g, '')) || 0; };

  /* ================= board keys (plain insert) =================
   * Auto-zeros removed Dec 24 2026: a tapped key inserts exactly
   * itself (the manual 00 key still inserts 00); backspace deletes
   * one char / the selection. Phone keyboard is never rewritten. */
  function BoardKeys(ta) { this.ta = ta; this.suppress = false; }
  BoardKeys.prototype.fire = function () {
    this.suppress = true;
    try { this.ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    this.suppress = false;
  };
  BoardKeys.prototype.focusAt = function (pos) {
    try { this.ta.focus({ preventScroll: true }); } catch (e) { try { this.ta.focus(); } catch (_) {} }
    try { this.ta.selectionStart = this.ta.selectionEnd = pos; } catch (e) {}
  };
  BoardKeys.prototype.insert = function (t) {
    var ta = this.ta;
    var st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var en = ta.selectionEnd == null ? st : ta.selectionEnd;
    ta.value = ta.value.slice(0, st) + t + ta.value.slice(en);
    this.focusAt(st + t.length);
    this.fire();
  };
  BoardKeys.prototype.backspace = function () {
    var ta = this.ta;
    var st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var en = ta.selectionEnd == null ? st : ta.selectionEnd;
    if (st === en && st === 0) return;
    var from = st === en ? st - 1 : st;
    ta.value = ta.value.slice(0, from) + ta.value.slice(en);
    this.focusAt(from);
    this.fire();
  };

  /* ================= one-board entry + big keyboard ================= */
  var boardTa = $('boardText') || $('boardTextarea');
  var keys = boardTa ? new BoardKeys(boardTa) : null;
  var kb = null;
  function buildKeyboard() {
    if (kb || !keys) return kb;
    kb = document.createElement('div');
    kb.className = 'ui-kb'; kb.id = 'uiBoardKb'; kb.hidden = true;
    var formulas = ['ထိပ်', 'နောက်', 'စုံမ', 'မစုံ', 'ပတ်', 'အပူး', 'ပါဝါ', 'နက္ခတ်', 'ဘရိတ်', 'ခွေ', 'ခွေပူးပါ', 'ခွေပူးမပါ', 'ညီအစ်ကို', 'စုံစုံ', 'မမ'];
    var html = '<div class="ui-kb-frow"><div class="ui-kb-fscroll">' +
      '<button type="button" class="fkey fkey-r" data-ui-k="r">R</button>' +
      formulas.map(function (f) { return '<button type="button" class="fkey" data-ui-k="' + esc(f) + '">' + esc(f) + '</button>'; }).join('') +
      '</div><button type="button" class="ui-kb-bsp" data-ui-bsp="1">⌫</button></div><div class="ui-kb-grid">';
    [['7'], ['8'], ['9'], ['=', 1], ['4'], ['5'], ['6'], ['.', 1], ['1'], ['2'], ['3'], ['/', 1],
     ['0'], ['00'], [' ', 0, 'space'], ['\n', 1, '↵']].forEach(function (k) {
      html += '<button type="button" class="' + (k[1] ? 'ui-sym' : '') + (k[2] === 'space' ? ' ui-space' : '') +
        '" data-ui-k="' + esc(k[0]) + '">' + esc(k[2] || k[0]) + '</button>';
    });
    kb.innerHTML = html + '</div>';
    kb.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      e.preventDefault();
      if (b.dataset.uiBsp) keys.backspace();
      else if (b.dataset.uiK != null) keys.insert(b.dataset.uiK);
    });
    /* keep board focus/caret while tapping keys */
    kb.addEventListener('pointerdown', function (e) { e.preventDefault(); });
    return kb;
  }

  var boardOpenedFor = null; /* session label/value the board was opened for */
  function embedBoard() {
    var entry = $('tab-entry') || $('screen-entry');
    var modal = $('modal-board') || $('boardModal');
    if (!entry || !modal || modal.dataset.uiEmbedded) return;
    modal.dataset.uiEmbedded = '1';
    modal.classList.add('ui-oneboard');
    modal.hidden = false;
    /* board goes right under the entry topbar/playerbar; old staged
       table stays below it (prior staged rows never hidden/lost) */
    var anchor = entry.querySelector('.entry-playerbar') || entry.firstElementChild;
    if (anchor && anchor.nextSibling) entry.insertBefore(modal, anchor.nextSibling);
    else entry.appendChild(modal);
    /* FIX v2 (Pho screenshot): the entry playerbar (person + Save)
       stayed visible above the embedded board (its own title/person/
       Save) = duplicate person/Save. Hide the whole duplicate bar;
       move the ⌨ toggle into the board top row first so the board
       keyboard stays reachable. Board Save still saves staged rows
       (Master: saveBoardDirect->saveEntryBatch; Agent:
       saveBoardDirect->savePendingBatch), so no Save path is lost. */
    var toggle0 = $('entryKbToggle');
    var topRow = modal.querySelector('.board-top-row');
    if (toggle0 && topRow) { toggle0.classList.add('ui-kb-toggle-moved'); topRow.appendChild(toggle0); }
    var dupBar = entry.querySelector('.entry-playerbar');
    if (dupBar) { dupBar.classList.add('ui-hide-dup-bar'); dupBar.style.display='none'; }
    /* Pho marks: no entry title, no bottom ထိုးသား table/footer */
    modal.querySelectorAll('h2,.board-title').forEach(function(el){el.style.display='none';});
    entry.querySelectorAll('.table-container,.footer-bar').forEach(function(el){el.style.display='none';});
    /* Agent entry-only new-person row duplicates the board's own */
    var dupNew = $('newPlayerInline');
    if (dupNew) dupNew.classList.add('ui-hide-old-entry');
    buildKeyboard();
    if (kb) modal.appendChild(kb);
    /* old box keypad is replaced by the board keyboard */
    var oldKb = $('entryKeypad'); if (oldKb) oldKb.classList.add('ui-hide-old-entry');
    /* 📋 board-open button would clear the embedded board — hide it;
       ⌨ toggles the board keyboard instead of the old box keypad */
    entry.querySelectorAll('button').forEach(function (b) {
      var oc = b.getAttribute('onclick') || '';
      if (/openBoard|openEntryBoard/.test(oc)) b.classList.add('ui-hide-old-entry');
    });
    var toggle = $('entryKbToggle');
    if (toggle) toggle.addEventListener('click', function (e) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (kb) { kb.hidden = !kb.hidden; toggle.classList.toggle('active', !kb.hidden); }
    }, true);
    /* after a successful Save the app closes the board modal — in
       one-board it must stay on the entry screen, ready for next slip */
    new MutationObserver(function () {
      if (modal.hidden) modal.hidden = false;
      if (APP === 'master' && !modal.classList.contains('open')) modal.classList.add('open');
    }).observe(modal, { attributes: true, attributeFilter: ['hidden', 'class'] });
    if (APP === 'master') modal.classList.add('open');
  }
  function maybeOpenBoard() {
    var entry = $('tab-entry') || $('screen-entry');
    if (!entry || !boardTa) return;
    var visible = APP === 'master' ? entry.classList.contains('active') : !entry.hidden;
    if (!visible) return;
    var sessKey = APP === 'master'
      ? (($('entrySessionLabel') || {}).textContent || '')
      : (($('entrySessionSelect') || {}).value || '');
    if (boardOpenedFor === sessKey) return;
    if (boardTa.value.trim() && boardOpenedFor !== null) return; /* never clear typed slip on session change */
    boardOpenedFor = sessKey;
    try {
      if (APP === 'master' && window.openEntryBoard) window.openEntryBoard();
      else if (window.openBoard) window.openBoard();
    } catch (e) {}
    var modal = $('modal-board') || $('boardModal');
    if (modal) { modal.hidden = false; if (APP === 'master') modal.classList.add('open'); }
  }

  /* ================= voucher 3-step nav ================= */
  function batchTotal(batch) {
    var tf = batch.querySelector('tfoot');
    if (tf) { var cells = tf.querySelectorAll('td'); if (cells.length) return num(cells[cells.length - 1].textContent); }
    return 0;
  }
  function setupVoucher(containerId, personSelectId) {
    var box = $(containerId); if (!box) return;
    var persons = [], step = 1, curPerson = -1, guard = false;
    function endGuard() { setTimeout(function () { guard = false; }, 0); }
    function render() {
      guard = true;
      box.innerHTML = '';
      if (step === 1) {
        var cards = document.createElement('div'); cards.className = 'ui-vcards';
        persons.forEach(function (p, i) {
          var c = document.createElement('button');
          c.type = 'button'; c.className = 'ui-vcard' + (p.akan ? ' ui-akan' : '');
          c.innerHTML = '<div class="ui-vname">' + esc(p.name) + '</div><div class="ui-vmeta">' +
            'တက်ငွေ ' + money(p.total) + '<br>အရွက်ရေ ' + p.batches.length + '</div>';
          c.addEventListener('click', function () { curPerson = i; step = 2; syncPersonSelect(p); render(); });
          cards.appendChild(c);
        });
        box.appendChild(cards);
      } else if (step === 2 && persons[curPerson]) {
        var p2 = persons[curPerson];
        box.appendChild(navBar(p2.name, function () { step = 1; render(); }));
        var list = document.createElement('div'); list.className = 'ui-vlist';
        p2.batches.forEach(function (b, bi) {
          var r = document.createElement('button');
          r.type = 'button'; r.className = 'ui-vrow';
          r.innerHTML = '<span>' + esc(b.label) + '</span><b>' + money(b.total) + '</b>';
          r.addEventListener('click', function () { step = 3; renderDetail(bi); });
          list.appendChild(r);
        });
        box.appendChild(list);
      }
      endGuard();
    }
    function renderDetail(bi) {
      guard = true;
      var p = persons[curPerson], b = p.batches[bi];
      box.innerHTML = '';
      box.appendChild(navBar(p.name + ' · ' + b.label, function () { step = 2; render(); }));
      var wrap = document.createElement('div'); wrap.className = 'v-player-block';
      var nm = document.createElement('div'); nm.className = 'v-player-name'; nm.textContent = p.name;
      wrap.appendChild(nm); wrap.appendChild(b.node);
      box.appendChild(wrap);
      endGuard();
    }
    function navBar(title, back) {
      var nav = document.createElement('div'); nav.className = 'ui-vnav';
      var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = '‹ ပြန်';
      btn.addEventListener('click', back);
      var t = document.createElement('b'); t.textContent = title;
      nav.appendChild(btn); nav.appendChild(t);
      return nav;
    }
    /* align the app's own Copy/Share/Print (top buttons) with the
       tapped person where the app has a person select */
    function syncPersonSelect(p) {
      var sel = personSelectId && $(personSelectId); if (!sel) return;
      var plain = p.name.replace(/⬆️/g, '').trim();
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].textContent.replace(/⬆️/g, '').trim() === plain) {
          if (sel.value !== sel.options[i].value) {
            sel.value = sel.options[i].value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return;
        }
      }
    }
    function harvest() {
      if (guard) return;
      var blocks = box.querySelectorAll(':scope > .v-player-block');
      if (!blocks.length) return;
      persons = [];
      blocks.forEach(function (blk) {
        var nameEl = blk.querySelector('.v-player-name');
        var name = nameEl ? nameEl.textContent.trim() : '';
        var batches = [];
        blk.querySelectorAll(':scope > .v-batch').forEach(function (bn) {
          var noEl = bn.querySelector('.v-batch-no');
          batches.push({ node: bn, label: noEl ? noEl.textContent.trim() : 'NO', total: batchTotal(bn) });
        });
        if (!batches.length) return;
        persons.push({
          name: name, batches: batches,
          total: batches.reduce(function (s, b) { return s + b.total; }, 0),
          akan: /⬆️/.test(name) || !!(nameEl && /orange|fb923c|f97316/i.test(nameEl.getAttribute('style') || ''))
        });
      });
      if (!persons.length) return;
      /* akan always at the very bottom */
      persons = persons.filter(function (p) { return !p.akan; }).concat(persons.filter(function (p) { return p.akan; }));
      step = 1; curPerson = -1;
      render();
    }
    new MutationObserver(harvest).observe(box, { childList: true });
    harvest();
  }

  /* Ledger: original only (Pho Dec 21) — no ui-port ledger additions. */
  /* Agent Offline stale APP_VERSION display (app.js says 1.0.50) */
  function fixAgentOffVersion() {
    if (APP !== 'agentoff') return;
    var fix = function () {
      var sv = $('settingsAppVersion');
      if (sv && sv.textContent !== 'v1.0.60') sv.textContent = 'v1.0.60';
    };
    fix(); setInterval(fix, 1000);
  }

  function init() {
    embedBoard();
    if (APP === 'master') { setupVoucher('voucherContent', 'voucherPerson'); }
    /* v217: Agent voucher is native in app.js (Master v284 style cards ->
       all NO sheets) — ui-port 3-step voucher disabled for agent. */
    if (APP === 'agentoff') { setupVoucher('recordsViewContent', 'recordsPlayer'); fixAgentOffVersion(); }
    maybeOpenBoard();
    setInterval(maybeOpenBoard, 500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.__uiPort = { app: APP, keys: keys, version: 4 };
})();
