/* ui-port.js v2 — 2D Master Offline v106 redesign ported to Master online /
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
 * big board keyboard digit 60px/formula 52px), auto-zeros (offline
 * v99-v102 canon, in-app + phone keyboard, Paste/Scan untouched),
 * voucher 3-step nav (person cards -> NO list -> detail), ကြီးငယ်
 * 2 panes (လည်ဂျာ | အကျွံ) with live Limit where the app has one.
 * Agent online has no Master Limit/akan: its ကြီးငယ် is own-bettors
 * totals only (agent_name-filtered, same filter as getSessionRecords).
 */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var APP = $('tab-entry') ? 'master' : ($('screen-bigsmall') ? 'agentoff' : 'agent');
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var money = function (n) { return Number(n || 0).toLocaleString('en-US'); };
  var num = function (s) { return Number(String(s || '').replace(/[^0-9.-]/g, '')) || 0; };

  /* ================= auto-zeros (offline v99-v102 canon) ================= */
  var FORMULAS = ['ခွေပူးမပါ', 'ခွေပူးပါ', 'ညီအစ်ကို', 'နက္ခတ်', 'အပူး', 'စုံစုံ', 'စုံမ', 'မစုံ', 'ပါဝါ', 'ပူး', 'မမ'];
  function amountStart(before) {
    if (/[=rR@]$/.test(before) || before.endsWith('အာ')) return true;
    return FORMULAS.some(function (f) { return before.endsWith(f); });
  }
  function slashAmountStart(before) {
    var m = before.match(/\/\s*$/); if (!m) return false;
    var line = before.slice(before.lastIndexOf('\n') + 1, before.length - m[0].length).trimEnd();
    if (!line) return false;
    var seg = line.split('/').pop().trim();
    var segNorm = seg.replace(/[၀-၉]/g, function (d) { return '၀၁၂၃၄၅၆၇၈၉'.indexOf(d); });
    if (/^\d{2}([=.\- ]\d{2})*$/.test(segNorm)) return true;
    if (!seg || /[=@]/.test(seg) || /(^|[^0-9])r[0-9]/.test(seg)) return false;
    if (/\d\s*-\s*\d{3,}/.test(seg)) return false;
    var tok = seg.split(/\s+/).pop().replace(/[၀-၉]/g, function (d) { return '၀၁၂၃၄၅၆၇၈၉'.indexOf(d); });
    if (/^\d{2}([.\-]\d{2})*$/.test(tok)) return true;
    if (/^(\d{2}){2,}$/.test(tok)) return true;
    if (FORMULAS.some(function (f) { return tok.endsWith(f); })) return true;
    return /\d(ထိပ်|နောက်|ပတ်|ဘရိတ်|ခွေ)$/.test(tok);
  }
  function tentativeStart(before) { return /=$/.test(before) || slashAmountStart(before); }

  function BoardKeys(ta) {
    this.ta = ta; this.zeros = null; this.suppress = false;
    var self = this;
    ta.addEventListener('input', function (e) { if (!self.suppress) self.phone(e); });
  }
  BoardKeys.prototype.fire = function () {
    this.suppress = true;
    try { this.ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    this.suppress = false;
  };
  BoardKeys.prototype.live = function () {
    if (!this.zeros) return false;
    var ta = this.ta, st = ta.selectionStart, en = ta.selectionEnd;
    if (st !== this.zeros.pos || en !== st ||
        ta.value.slice(st - this.zeros.count, st) !== '0'.repeat(this.zeros.count)) {
      this.zeros = null; return false;
    }
    return true;
  };
  BoardKeys.prototype.focusAt = function (pos) {
    try { this.ta.focus({ preventScroll: true }); } catch (e) { try { this.ta.focus(); } catch (_) {} }
    try { this.ta.selectionStart = this.ta.selectionEnd = pos; } catch (e) {}
  };
  /* In-app keyboard insert — same rules as offline insertBoardText. */
  BoardKeys.prototype.insert = function (t) {
    var ta = this.ta;
    var st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var en = ta.selectionEnd == null ? st : ta.selectionEnd;
    var isDigit = /^[0-9]$/.test(t) || t === '00';
    if (st === en && this.live() && this.zeros.tentative && this.zeros.digits === 2 && /^[=\/. -]$/.test(t)) {
      var at = st - this.zeros.count;
      ta.value = ta.value.slice(0, at) + t + ta.value.slice(st);
      this.zeros = null; this.focusAt(at + t.length); this.fire(); return;
    }
    if (st === en && this.live() && this.zeros.tentative && this.zeros.digits >= 2 &&
        this.zeros.count === 2 && (t === '0' || t === '00') && (this.zeros.zeroKeys || 0) < 2) {
      this.zeros.zeroKeys = Math.min(2, (this.zeros.zeroKeys || 0) + t.length);
      if (this.zeros.zeroKeys >= 2) this.zeros.tentative = false;
      this.focusAt(this.zeros.pos); this.fire(); return;
    }
    if (isDigit && st === en && this.live()) {
      var at2 = st - this.zeros.count;
      ta.value = ta.value.slice(0, at2) + t + ta.value.slice(at2);
      this.zeros.pos = st + t.length;
      this.zeros.digits = (this.zeros.digits || 1) + t.length;
      this.zeros.zeroKeys = 0;
      this.focusAt(this.zeros.pos); this.fire(); return;
    }
    this.zeros = null;
    var after = ta.value.slice(en), before = ta.value.slice(0, st);
    var startZeros = /^[1-9]$/.test(t) && st === en &&
      (after === '' || /^\s/.test(after)) && (amountStart(before) || slashAmountStart(before));
    var ins = startZeros ? t + '00' : t;
    ta.value = ta.value.slice(0, st) + ins + ta.value.slice(en);
    this.focusAt(st + ins.length);
    if (startZeros) this.zeros = { pos: st + ins.length, count: 2, digits: 1, tentative: tentativeStart(before), zeroKeys: 0 };
    this.fire();
  };
  BoardKeys.prototype.backspace = function () {
    var ta = this.ta;
    var st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var en = ta.selectionEnd == null ? st : ta.selectionEnd;
    if (st === en && st === 0) return;
    var from = st === en ? st - 1 : st;
    var wasAuto = st === en && this.live();
    ta.value = ta.value.slice(0, from) + ta.value.slice(en);
    this.focusAt(from);
    if (wasAuto) {
      this.zeros.count -= 1; this.zeros.pos = from;
      this.zeros.zeroKeys = Math.max(0, (this.zeros.zeroKeys || 0) - 1);
      if (this.zeros.count <= 0) this.zeros = null;
    } else this.zeros = null;
    this.fire();
  };
  /* Phone keyboard: single typed char only — Paste/Scan never rewritten. */
  BoardKeys.prototype.phone = function (e) {
    var ta = this.ta;
    if (!e || e.isComposing) return;
    var type = e.inputType, data = e.data;
    var st = ta.selectionStart, en = ta.selectionEnd;
    if (type === 'insertText' && typeof data === 'string' && data.length === 1 &&
        /^[=\/. -]$/.test(data) && st != null && st === en && this.zeros &&
        this.zeros.tentative && this.zeros.digits === 2 && st - 1 === this.zeros.pos &&
        ta.value.slice(this.zeros.pos - this.zeros.count, this.zeros.pos) === '0'.repeat(this.zeros.count)) {
      var at = this.zeros.pos - this.zeros.count;
      ta.value = ta.value.slice(0, at) + data + ta.value.slice(st);
      this.zeros = null;
      try { ta.selectionStart = ta.selectionEnd = at + 1; } catch (_) {}
      this.fire();
    } else if (type === 'insertText' && typeof data === 'string' && data.length === 1 &&
        /^[0-9၀-၉]$/.test(data) && st != null && st === en && st >= 1 && ta.value[st - 1] === data) {
      var before = ta.value.slice(0, st - 1), after = ta.value.slice(st);
      if (this.zeros && this.zeros.tentative && this.zeros.digits >= 2 && this.zeros.count === 2 &&
          /^[0၀]$/.test(data) && (this.zeros.zeroKeys || 0) < 2 && st - 1 === this.zeros.pos &&
          ta.value.slice(this.zeros.pos - this.zeros.count, this.zeros.pos) === '0'.repeat(this.zeros.count)) {
        ta.value = ta.value.slice(0, st - 1) + ta.value.slice(st);
        this.zeros.zeroKeys = (this.zeros.zeroKeys || 0) + 1;
        if (this.zeros.zeroKeys >= 2) this.zeros.tentative = false;
        try { ta.selectionStart = ta.selectionEnd = this.zeros.pos; } catch (_) {}
        this.fire();
      } else if (this.zeros && st - 1 === this.zeros.pos &&
          ta.value.slice(this.zeros.pos - this.zeros.count, this.zeros.pos) === '0'.repeat(this.zeros.count)) {
        var at2 = this.zeros.pos - this.zeros.count;
        ta.value = ta.value.slice(0, at2) + data + ta.value.slice(at2, st - 1) + after;
        this.zeros.pos += 1;
        this.zeros.digits = (this.zeros.digits || 1) + 1;
        this.zeros.zeroKeys = 0;
        try { ta.selectionStart = ta.selectionEnd = this.zeros.pos; } catch (_) {}
        this.fire();
      } else if (/^[1-9၁-၉]$/.test(data) && (after === '' || /^\s/.test(after)) &&
          (amountStart(before) || slashAmountStart(before))) {
        ta.value = ta.value.slice(0, st) + '00' + after;
        this.zeros = { pos: st + 2, count: 2, digits: 1, tentative: tentativeStart(before), zeroKeys: 0 };
        try { ta.selectionStart = ta.selectionEnd = this.zeros.pos; } catch (_) {}
        this.fire();
      } else this.zeros = null;
    } else if (type === 'deleteContentBackward' && this.zeros && st != null && st === en &&
        st === this.zeros.pos - 1 &&
        ta.value.slice(st - (this.zeros.count - 1), st) === '0'.repeat(this.zeros.count - 1)) {
      this.zeros.count -= 1; this.zeros.pos = st;
      this.zeros.zeroKeys = Math.max(0, (this.zeros.zeroKeys || 0) - 1);
      if (this.zeros.count <= 0) this.zeros = null;
    } else this.zeros = null;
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
    if (dupBar) dupBar.classList.add('ui-hide-dup-bar');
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

  /* ================= ကြီးငယ် 2 panes ================= */
  function pane(cls, title) {
    var d = document.createElement('div'); d.className = 'ui-pane ' + cls;
    var h = document.createElement('h3'); h.textContent = title; d.appendChild(h);
    return d;
  }
  /* sort a ledger grid's cells: ကြီးငယ် (amount desc, tie number asc)
     <-> sequential 00-99. DOM order only — amounts/data untouched. */
  function sortToggle(getCells, cellNum, cellAmt) {
    var sorted = false;
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'ui-sort-btn'; btn.textContent = 'ကြီးငယ်';
    btn.addEventListener('click', function () {
      sorted = !sorted;
      btn.textContent = sorted ? '00–99' : 'ကြီးငယ်';
      var cells = getCells(); if (!cells.length) return;
      var parent = cells[0].parentNode;
      cells.slice().sort(function (a, b) {
        if (sorted) return (cellAmt(b) - cellAmt(a)) || (cellNum(a) - cellNum(b));
        return cellNum(a) - cellNum(b);
      }).forEach(function (c) { parent.appendChild(c); });
    });
    return btn;
  }

  function masterPanes() {
    var ledger = $('tab-ledger'), akan = $('tab-akan');
    if (!ledger || !akan || ledger.dataset.uiPanes) return;
    ledger.dataset.uiPanes = '1';
    var panes = document.createElement('div'); panes.className = 'ui-panes';
    var left = pane('ui-pane-ledger', 'လည်ဂျာ'), right = pane('ui-pane-over', 'အကျွံ');
    /* live Limit (offline canon: typed directly, blank = 0) — debounced
       into the app's own saveLimit path (server-first, unchanged) */
    var limitRow = document.createElement('div'); limitRow.className = 'ui-limit-row';
    limitRow.innerHTML = '<span>Limit</span>';
    var limitInp = document.createElement('input');
    limitInp.type = 'number'; limitInp.inputMode = 'numeric'; limitInp.placeholder = '0';
    limitRow.appendChild(limitInp);
    var limitTimer = null;
    limitInp.addEventListener('input', function () {
      clearTimeout(limitTimer);
      limitTimer = setTimeout(function () {
        var li = $('limitInput'), ls = $('limitSave');
        if (!li || !ls) return;
        li.value = limitInp.value.trim() === '' ? '0' : limitInp.value;
        ls.click();
        setTimeout(function () { try { limitInp.focus(); } catch (e) {} }, 50);
      }, 700);
    });
    left.appendChild(limitRow);
    left.appendChild(sortToggle(
      function () { return Array.from(document.querySelectorAll('#ledgerGrid .lcell')); },
      function (c) { return num((c.querySelector('.n') || {}).textContent); },
      function (c) { return num((c.querySelector('.a') || {}).textContent); }));
    ['ledgerHead', 'ledgerSummary', 'ledgerGrid'].forEach(function (id) { var el = $(id); if (el) left.appendChild(el); });
    Array.from(akan.children).forEach(function (el) { right.appendChild(el); });
    panes.appendChild(left); panes.appendChild(right);
    ledger.appendChild(panes);
    akan.innerHTML = '<div class="empty">ကြီးငယ် (လည်ဂျာ) မှာ ကြည့်ပါ</div>';
    /* entering ledger also renders the over pane via the app's own
       switchTab('akan') path, then straight back (no flash kept) */
    var lastLedgerActive = false;
    setInterval(function () {
      var active = ledger.classList.contains('active');
      if (active && !lastLedgerActive && window.switchTab) {
        window.switchTab('akan'); window.switchTab('ledger');
        var lbl = ($('overLimitLabel') || {}).textContent || '';
        var m = lbl.match(/[\d,]+/); if (m && document.activeElement !== limitInp) limitInp.value = m[0].replace(/,/g, '');
      }
      if (akan.classList.contains('active') && window.switchTab) window.switchTab('ledger');
      lastLedgerActive = active;
    }, 400);
  }

  function agentOffPanes() {
    var screen = $('screen-ledger2d');
    if (!screen || screen.dataset.uiPanes) return;
    screen.dataset.uiPanes = '1';
    /* 2 panes INSIDE the secret-unlocked ledger screen only — the
       unlock gate and bigsmall screen are untouched */
    var panes = document.createElement('div'); panes.className = 'ui-panes';
    var left = pane('ui-pane-ledger', 'လည်ဂျာ'), right = pane('ui-pane-over', 'အကျွံ');
    var limitRow = document.createElement('div'); limitRow.className = 'ui-limit-row';
    limitRow.innerHTML = '<span>Limit</span>';
    var limitInp = document.createElement('input');
    limitInp.type = 'number'; limitInp.inputMode = 'numeric'; limitInp.placeholder = '0';
    limitRow.appendChild(limitInp);
    var timer = null;
    limitInp.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(async function () {
        /* blank never clobbers in this app (existing canon) */
        if (limitInp.value.trim() === '' || !window.editLedgerLimit) return;
        await window.editLedgerLimit();
        var inp = $('ledgerLimitEditInput');
        if (inp) {
          inp.value = limitInp.value;
          inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          setTimeout(function () { try { limitInp.focus(); } catch (e) {} }, 80);
        }
      }, 700);
    });
    left.appendChild(limitRow);
    var content = $('ledgerContent'); if (content) left.appendChild(content);
    var over = screen.querySelector('.over-section'); if (over) right.appendChild(over);
    panes.appendChild(left); panes.appendChild(right);
    screen.appendChild(panes);
    var bs = $('bsContent'); if (bs) bs.classList.add('ui-pane', 'ui-pane-ledger');
  }

  /* Agent online ကြီးငယ်: own bettors only. Same agent_name filter as
     the app's getSessionRecords; no Master Limit/akan/deduct shown. */
  function agentBigSmall() {
    var home = $('screen-home'); if (!home || $('screen-bigsmall')) return;
    var grid = home.querySelector('.menu-grid');
    if (grid) {
      var card = document.createElement('button');
      card.className = 'menu-card'; card.type = 'button';
      card.innerHTML = '<span class="menu-icon">🔢</span><span class="menu-label">ကြီးငယ်</span><span class="menu-sub">ကိုယ့်ထိုးသား လည်ဂျာ</span>';
      card.addEventListener('click', function () { if (window.openScreen) window.openScreen('bigsmall'); renderAgentBs(); });
      grid.appendChild(card);
    }
    var screen = document.createElement('section');
    screen.id = 'screen-bigsmall'; screen.className = 'screenpane'; screen.hidden = true;
    screen.innerHTML = '<div class="entry-topbar"><button class="back-btn" type="button" id="uiBsBack">‹ ပင်မ</button>' +
      '<b>🔢 ကြီးငယ်</b><button class="ui-sort-btn" type="button" id="uiBsSort">00–99</button></div>' +
      '<div class="ui-panes"><div class="ui-pane ui-pane-ledger"><h3>လည်ဂျာ</h3><div id="uiBsList"></div>' +
       '<div class="ui-bs-total"><span>TOTAL</span><span id="uiBsTotal">0</span></div>' +
      '<button class="ui-sort-btn" type="button" id="uiBsCopy">📋 ကူးရန်</button></div>' +
      '<div class="ui-pane ui-pane-over"><h3>အကျွံ</h3><div class="small muted">Agent မှာ Limit/အကန် မရှိပါ — Master မှာပဲ ကြည့်ရမယ်</div></div></div>';
    home.parentNode.insertBefore(screen, home.nextSibling);
    $('uiBsBack').addEventListener('click', function () { if (window.goHome) window.goHome(); });
    var sorted = true, rows = [];
    function draw() {
      var list = $('uiBsList'); if (!list) return;
      var view = rows.filter(function (r) { return r.amt > 0; }).slice()
        .sort(function (a, b) { return sorted ? (b.amt - a.amt || a.n - b.n) : (a.n - b.n); });
      list.innerHTML = view.length ? view.map(function (r) {
        return '<div class="ui-bs-row"><span>' + String(r.n).padStart(2, '0') + '</span><span class="ui-bs-amt">' + money(r.amt) + '</span></div>';
      }).join('') : '<div class="empty-state">စာရင်း မရှိသေးပါ</div>';
      $('uiBsTotal').textContent = money(rows.reduce(function (s, r) { return s + r.amt; }, 0));
      $('uiBsSort').textContent = sorted ? '00–99' : 'ကြီးငယ်';
    }
    $('uiBsSort').addEventListener('click', function () { sorted = !sorted; draw(); });
    $('uiBsCopy').addEventListener('click', function () {
      var view = rows.filter(function (r) { return r.amt > 0; }).slice()
        .sort(function (a, b) { return sorted ? (b.amt - a.amt || a.n - b.n) : (a.n - b.n); });
      var text = view.map(function (r) { return String(r.n).padStart(2, '0') + '-' + r.amt; }).join('\n');
      if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
    });
    async function renderAgentBs() {
      var list = $('uiBsList'); if (!list) return;
      list.innerHTML = '<div class="empty-state">ဖတ်နေတယ်…</div>';
      try {
        var direct = await import('../shared/direct.js?v=1');
        var code = localStorage.getItem('v2_agent_tenant') || '';
        var tenantId = (code.match(/^([A-Za-z0-9]+)/) || [])[1] || code;
        var agentName = localStorage.getItem('v2_agent_name') || '';
        var sessId = (($('entrySessionSelect') || {}).value) || localStorage.getItem('v2_agent_session') || '';
        if (!tenantId || !agentName || !sessId) { rows = []; draw(); return; }
        var filter = 'session = "' + sessId + '" && agent_name = "' +
          String(agentName).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
        var recs = await direct.withRetry(function () {
          return direct.directList('lottery_records', tenantId, { filter: filter, sort: 'created' });
        });
        var agg = {};
        recs.filter(function (r) { return (r.agent_name || '') === agentName && (r.record_type || 'pos') !== 'akan'; })
          .forEach(function (r) {
            var n = String(r.number || '').padStart(2, '0');
            agg[n] = (agg[n] || 0) + (Number(r.amount) || 0);
          });
        rows = Object.keys(agg).map(function (n) { return { n: Number(n), amt: agg[n] }; });
      } catch (e) { rows = []; }
      draw();
    }
    window.__uiRenderAgentBs = renderAgentBs;
  }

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
    if (APP === 'master') { setupVoucher('voucherContent', 'voucherPerson'); masterPanes(); }
    if (APP === 'agent') { setupVoucher('recordsViewContent', 'recordsPlayer'); agentBigSmall(); }
    if (APP === 'agentoff') { setupVoucher('recordsViewContent', 'recordsPlayer'); agentOffPanes(); fixAgentOffVersion(); }
    maybeOpenBoard();
    setInterval(maybeOpenBoard, 500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.__uiPort = { app: APP, keys: keys, version: 2 };
})();
