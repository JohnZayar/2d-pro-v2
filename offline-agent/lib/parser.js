/**
 * parser.js — 2D formula parser for 2D Pro v2
 *
 * Ported from 2D Pro v1 (v218.x series). Pure functions, no DOM, no network.
 *
 * Handles:
 *  - R/r/အာ/@ reverse marker
 *  - ထိပ် / နောက် (front/back digit), incl. multi-digit (6.4.5ထိပ်)
 *  - BK / ဘရိတ် (break: digit-sum)
 *  - ခွေ (permutations, no doubles), ခွေ+ပူး (with doubles), အပူး (doubles)
 *  - အပါ / အပတ် / ပါ (digit appears anywhere, 19 nums)
 *  - ပါဝါ, နက္ခတ်, စုံစုံ/မမ/စုံမ/မစုံ, ညီအစ်ကို
 *  - Single digit = အပါ expansion
 *  - Amount formats: 12=500, 12/500, 12,500, 12 500, 12500 (jammed),
 *    12r500, 12=500r200, 6ထိပ်7000r3000, 55 5,000 (comma = thousand separator, v1.0.7)
 *
 * Main entry:  parseBoard(text) -> [{ number: '12', amount: 500 }, ...]
 *              Lines that cannot be parsed are skipped (use parseBoardReport
 *              for per-line success info).
 *
 * Oct 26 2026 (v16): Fix 1 — rule 4 allows a separator between a cover and its
 * main amount ("35-ထိပ်-750r250" → cover @750 + swapped @250). Fix 2 — rule 5
 * peels a trailing 3-4 digit group as the main amount ("…-1500r500" → mains
 * @1500 + reverses @500). Fix 3 — trailing separators stripped from lines and
 * combined parts ("6-ထိပ်-500-နောက်200" → 10 @500 + 10 @200).
 *
 * Oct 27 2026 (v17, Pho's written examples): "/" separates entries/groups
 * ("3-8-bk-2500/1@1000" → 20 @2500 + 1ပါ 19 @1000 = 39;
 * "7890/567-ခွေပူး-4000" → 16 + 9 = 25 — digits-only groups inherit the
 * last part's keyword + amount). "/" keeps its OLD meanings for a bare
 * trailing amount ("12/500") and for digit-lists before a digit-set keyword
 * ("2/3/4 ပါ-3000" → 57). Rule 5 peel extended to 5+ digit amounts
 * ("76-20000@15000" → 76 @20000 + 67 @15000). Digit run + r/@ =
 * perms, no doubles ("16907r1000", "12457-@1000" → 20 each; Dec 15 v34:
 * any parity, "427053r3000" → 30 — separated pairs "42.70.53r3000" and
 * straight+reverse "427053=3000r1000" keep the pair reading). New keywords, digit-required
 * only (bare forms do NOT exist): digit + စုံကပ် = digit paired with each
 * EVEN digit both orders (10 lines, overlaps kept); digit + မကပ် = digit
 * paired with each ODD digit both orders (10 lines).
 *
 *
 * Nov 3 2026 (v22): ORDER ONLY - nakhat, Thai-power and Thai-nakhat lists
 * reordered to pairs-adjacent (base, reverse, base, reverse...); sets, counts
 * and totals unchanged.
 *
 * Nov 3 2026 (v23): dot-before-R tolerance - see parseLine note below.
 *
 * Nov 6 2026 (v24): alias နတ်ခတ် = နက္ခတ် (Pho); "/" split moved before combined formulas; bare-continuation merge — a "/" segment with no digit set inherits the previous group's digits (ထိပ်/နောက် one group, 60).
 *
 * Dec 11 2026 (v25, Pho): alias ညီကို = ညီအစ်ကို; ® = r reverse marker;
 * "Xပါ<amt>အပူးပါ" / "Xပါ<amt>အပူးထည့်ပါ" = 20 numbers (XX twice, rest
 * once — plain Xပါ stays 19); two complete bets joined by "=" split into
 * two bets ("39r5000=34r2500" → 39,93 @5000 + 34,43 @2500) while
 * "55=5000" and "60=64=68r1000" keep their old readings.
 * Also Dec 11 (v25): "<formula><straightAmt>=<reverseAmt>" = formula
 * numbers @straightAmt + digit-swapped numbers @reverseAmt
 * ("5ထိပ်3500=1500" → 50–59 @3500 + 05,15,…,95 @1500); "*" separates
 * numbers like "-" ("22*5000" → 22 @5000); အပူးယူ joins အပူးပါ /
 * အပူးထည့်ပါ as the Xပါ double-counted suffix.
 * Dec 12 2026 (v26, Pho green-but-wrong audit): space-separated multiple
 * bets on one line split into independent bets; duplicates NEVER merged
 * (75 43 89 57 08 66 အာ 500 = 11 numbers, customer-reported);
 * 10ဘရိတ် = 0ဘရိတ် (10 numbers, digit-sum mod 10); XမှYထိ range = 10;
 * ခွေ<amt>အပူးပါ = ခွေပူး; non-existent forms are INVALID, never silently
 * reinterpreted: "56r5000=2000", "5ပါ5000r2000", "987.369.150" (3D numbers).
 * Dec 12 2026 (v27, Pho real slip): သောင်း/ထောင် amounts (1သောင်း=10000,
 * 5ထောင်=5000), စီ amount suffix (250စီ=250 each), ခွေ spelling variants
 * (ေခွ/ခှေ = ခွေ, so 1469ခွေr1000 = 12 perms); an amount-less number
 * list alone is INVALID (never @23); multi-line groups via
 * boardLineGroups(): a bare "R. 100" line is the previous line's
 * reverse amount, and an amount-less number list continues into the
 * next line's "70. R. 250" (အာ250 each).
 * Dec 12 2026 (v28, Pho slips): dot-run before an amount is a separator
 * ("01/09/03.....2000R 500" = 01,09,03 @2000 + reverses @500;
 * "67 ......4000 R 1000" = 67 @4000 + 76 @1000); "*" splits complete bets
 * ("30@2000*40@1000*43@500" = 6 numbers / 7,000; "22*5000" stays 22 @5000);
 * range + R amount marker ("50မှ59ထိR500" = 10 @500); standalone ဒဲ့ is
 * only the straight marker ("85 ဒဲ့R500" = 85 @500).
 * Dec 12 2026 (v28 addendum, Pho slip): "_" is a separator ("11_1000" =
 * 11 @1000); a complete formula bet + "-<number>-<amount>" adds that
 * number as its own bet ("7-ပါ-2000-77-2000" = 7ပါ 19 @2000 + 77 @2000,
 * 20 numbers / 40,000 — was green-wrong 57); "d" is the ဒဲ့ straight
 * marker ("80 87d2500r500" = 80,87 @2500 + 08,78 @500, 4 / 6,000).
 * Dec 14 2026 (v33, Pho separators): between numbers ~ ' " • ` ´ join
 * , . _ / * - (already live); between number and amount ( ) { } [ ] join
 * space = - / ("45(5000)" = "45{5000}" = "45[5000]" = 45 @5000,
 * "45(5000r)" = 45r5000). Money guard where a new separator disambiguates:
 * an amount is a multiple of 50 (150/250/350/450/950 yes; 110/120/130/160/
 * 360 never money), and 50 itself is money ("213.456-50": 50 = amount;
 * 3-digit members stay invalid in 2D). "/" between plain numbers is a list
 * separator ("12,34/56=5000", "12/34r5000"); "/" between entries and "-"
 * forms keep their canon meanings. Existing forms unchanged otherwise.
 * Dec 15 2026 (v35, Pho slip): multiline amount — a bare amount line
 * ("30000") or R-amount line ("R 20000") directly before OR after a
 * plain amount-less 2-digit number list applies to that list (R adds
 * reverses, doubles once); list may wrap over adjacent lines; a blank
 * line breaks the group. Bare amount = 3+ digits, multiple of 50.
 * A bare amount after a complete bet is never swallowed (total stays
 * red); bare R after a complete head keeps its reverse-amount meaning.
 * Dec 21 2026 (v45, Pho audit): dropped/invented money is RED whole —
 * set/symmetric formula + r-amount (ပါဝါ500r200, Pho: ပါဝါ no အာ,
 * 10 kwet only), formula=money=money, jammed set pairs, digitless
 * ပတ်/ခွေပူး/segment, slash part dropped, non-canon range, single-digit
 * typo bypass (4.45/5000), trailing bare money, =money=money r-chain,
 * jammed amount+digits+formula, dot-jammed pair+amount, amount-first
 * pair, All with r/bad amount, leading digit before set, doubled set,
 * sub-50 r/keyword money. Fixed: 5ဘရိတ်500=200 = 5bk500=200 (20/7000),
 * 45=1သောင်း5ထောင် = 15000, separated duplicates never merged
 * (5.5ထိပ်500 = 20, 5.5ပါ500 = 38, 2-2bk500 = 20).
 * Use as ES6 module:  import { parseBoard } from './parser.js'
 */

/** Convert Myanmar digits to ASCII digits. */
export function convertMyanmarNumbers(str) {
    if (!str) return '';
    str = str.normalize('NFC');
    const mmNums = ['၀', '၁', '၂', '၃', '၄', '၅', '၆', '၇', '၈', '၉'];
    const enNums = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
    for (let i = 0; i < 10; i++) {
        str = str.replace(new RegExp(mmNums[i], 'g'), enNums[i]);
    }
    // Subscript digits (U+2080–U+2089) — sometimes pasted from rich text
    const subNums = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉'];
    for (let i = 0; i < 10; i++) {
        str = str.replace(new RegExp(subNums[i], 'g'), enNums[i]);
    }
    return str;
}

/** Normalize reverse markers to 'r'. */
function _normR(s) {
    // Pho Dec 11 (v25): ® is typed as the reverse marker on phone keyboards.
    return s.replace(/အာ/g, 'r').replace(/ရ/g, 'r').replace(/@/g, 'r').replace(/®/g, 'r');
}

/** Strip thousand-separator commas inside amounts (v1.0.7, Pho Dec 8 13:28).
 *  The app's own Copy output writes amounts like "5,000" (and Pho pastes
 *  "၅,၀၀၀" in Myanmar digits — converted to ASCII before this runs), so
 *  "55 5,000" must parse as 55 @ 5000, not 55 @ 0. A comma is a thousand
 *  separator ONLY when it sits inside an amount token: preceded by a
 *  non-digit, non-comma + 1–3 digits, followed by exactly 3 digits and then NOT a
 *  digit or another comma. Commas that separate number from amount
 *  ("12,500" → 12 @ 500, "1,200" → 1ပါ @ 200, "12,5000" → 12 @ 5000) or
 *  numbers in a list ("45,46 2000", "8,6,9ထိပ်600") or a multi-comma
 *  chain ("1,234,567" → 12, 34 @ 567) are left alone — the digit before
 *  those commas is preceded by another digit, another comma, or the
 *  start of the line.
 *  One global pass is enough: a second comma group in the same amount
 *  ("1,000,000") is left as-is rather than guessed at. */
export function stripThousandSeparators(text) {
    return (text || '').replace(/([^\d,])(\d{1,3}),(\d{3})(?![\d,])/g, '$1$2$3');
}

/** Pho Dec 12 (v27): word amounts — Nသောင်း = N x 10000 (1သောင်း=10000,
 * 5သောင်း=50000), Nထောင် = N x 1000 (5ထောင်=5000); စီ after an amount =
 * "each" (250စီ = 250). Runs on ASCII-digit text, before amount parsing,
 * so word amounts work everywhere a numeric amount works. */
function _normWordAmounts(s) {
    return s
        // Pho Dec 21 (v45): 1သောင်း5ထောင် = 15000 (sum), never jammed 100005000.
        .replace(/(\d+(?:\.\d+)?)\s*သောင်း\s*(\d+(?:\.\d+)?)\s*ထောင်/g,
            (m0, a, b) => String(Math.round(parseFloat(a) * 10000 + parseFloat(b) * 1000)))
        .replace(/(\d+(?:\.\d+)?)\s*သောင်း/g, (m0, n) => String(Math.round(parseFloat(n) * 10000)))
        .replace(/(\d+(?:\.\d+)?)\s*ထောင်/g, (m0, n) => String(Math.round(parseFloat(n) * 1000)))
        .replace(/(\d+)\s*စီ/g, '$1');
}

/** Pho Dec 12 (v27): ခွေ spelling variants on slips — "ေခွ" (e-vowel typed
 * before the consonant, often with ZWNJ) and "ခှေ" both mean ခွေ
 * ("1469ခွေr1000" = အခွေ အပူးမပါ, 12 perms @1000). */
function _normKhwe(s) {
    return s.replace(/\u200c?ေခွ/g, 'ခွေ').replace(/ခှေ/g, 'ခွေ');
}

/**
 * Custom replacement rules (admin-defined via Rule settings).
 * e.g. [{from:'$', to:' '}] lets "45$46$ 2000" parse as 45,46 x 2000.
 * If `to` is blank, the symbol is deleted.
 */
let customRules = [];
export function setCustomRules(rules) {
    customRules = Array.isArray(rules)
        ? rules.filter((r) => r && typeof r.from === 'string' && r.from.length > 0)
              .map((r) => ({ from: r.from, to: typeof r.to === 'string' ? r.to : '' }))
        : [];
}
export function getCustomRules() {
    return customRules.map((r) => ({ ...r }));
}
/** Apply admin replacement rules to input text before parsing. */
function applyCustomRules(text) {
    let t = text || '';
    for (const r of customRules) {
        if (r.from) t = t.split(r.from).join(r.to);
    }
    return t;
}
/** Build the number-list split regex: base seps only (custom handled via replacement). */
function sepRegex() {
    return /[\s,.\-\/\*~'\"•`´]+/;
}

/**
 * Expand a formula text into a list of 2-digit number strings.
 * E.g. expandFormula('6ထိပ်') -> ['60','61',...,'69']
 */
/* Pho Dec 21 (v45): separated duplicate digits are duplicate bets, never
 * merged (5.5ထိပ်500 = 20, 5.5ပါ500 = 38). A jammed run keeps the old
 * digit-set reading (758ထိပ်, 90.5နောက် = digits 9,0,5). */
function _formulaDigits(text) {
    const toks = (text || '').trim().split(/[\s,.\-\/*~'"•`´]+/).filter((t) => t.length > 0);
    if (toks.length > 1 && toks.every((t) => /^\d$/.test(t))) return toks;
    const d = (text || '').replace(/[^\d]/g, '');
    return d ? Array.from(new Set(d.split(''))) : [];
}
export function expandFormula(fullNoText) {
    const generatedNums = [];
    let cleanText = _normKhwe(_normR(convertMyanmarNumbers(fullNoText).trim().normalize('NFC'))).replace(/(?:နတ်ခတ်|နက်ခတ်|နတ်ခက်|နက်ခ|နခက်)/g, 'နက္ခတ်').replace(/ညီကို/g, 'ညီအစ်ကို'); // Pho Nov 6: နတ်ခတ် = နက္ခတ်; Dec 11 (v25): ညီကို = ညီအစ်ကို
    cleanText = cleanText.replace(/ဘူဘရိတ်/g, '0ဘရိတ်'); // Pho Dec 17 (v38): ဘူဘရိတ် = 0bk

    // Pho Oct 17: ဘရိတ်/ပွင့်/Bk — Nဘရိတ် = pairs where (d1+d2)%10 == N (10 numbers per digit)
    // e.g. 1ဘရိတ် → 01 10 29 92 38 83 47 74 56 65; 123bk → 30 numbers
    if (cleanText.includes('ဘရိတ်') || cleanText.includes('ပွင့်') || /[bB][kK]/.test(cleanText)) {
        const beforeKw = cleanText.split(/ဘရိတ်|ပွင့်|[bB][kK]/)[0];
        const dStr = beforeKw.replace(/[^\d]/g, '');
        // Pho Dec 12: 0ဘရိတ် = 10ဘရိတ်, 1ဘရိတ် = 11ဘရိတ်, 2ဘရိတ် = 12ဘရိတ် —
        // a contiguous 1-2 digit break number is ONE target (digit-sum mod 10,
        // always 10 numbers), never two separate breaks. Separated digit lists
        // ("3-8-bk") and 3+ digit runs ("123bk") keep the multi-target reading.
        // Pho Dec 17 (v38) green-but-wrong: in a SEPARATED brake list a
        // two-digit token is ONE brake target mod 10 — "2-7-4-10-bk" is
        // brake 2,7,4,0 (10bk = 0bk = ဘူဘရိတ်), never 1bk + 0bk.
        // Jammed runs keep digit-by-digit ("123bk" = 1,2,3).
        const bkToks = beforeKw.trim().split(/[\s,.\-\/*~'"•`´]+/).filter((t) => t.length > 0);
        // v45: separated duplicate targets repeat (2-2bk500 = 20); a single
        // jammed run keeps digit-set dedup (112bk = 1bk+2bk).
        const targets = (bkToks.length > 0 && bkToks.every((t) => /^\d+$/.test(t)))
            ? (bkToks.length === 1 && bkToks[0].length >= 3
                ? Array.from(new Set(bkToks[0].split(''))).map(Number)
                : bkToks.flatMap((t) => t.length <= 2
                    ? [parseInt(t, 10) % 10]
                    : t.split('').map(Number)))
            : (dStr ? Array.from(new Set(dStr.split(''))).map(Number) : [1]);
        for (const target of targets) {
            for (let d1 = 0; d1 <= 9; d1++) {
                for (let d2 = 0; d2 <= 9; d2++) {
                    if ((d1 + d2) % 10 === target) generatedNums.push(`${d1}${d2}`);
                }
            }
        }
    } else if (cleanText.includes('ခွေ') && cleanText.includes('ပူး')) {
        // ခွေပူး / အခွေအပူး — permutations WITH doubles (25 nums)
        // Digits only from BEFORE the formula keyword (exclude amount)
        const beforeKw = cleanText.split(/ခွေ/)[0];
        const allDigits = beforeKw.match(/\d+/g);
        const digits = allDigits ? allDigits.join('') : '123';
        const uniqueDigits = Array.from(new Set(digits.split('')));
        const setNums = new Set();
        for (let i = 0; i < uniqueDigits.length; i++) {
            for (let j = 0; j < uniqueDigits.length; j++) {
                if (uniqueDigits[i] !== uniqueDigits[j]) setNums.add(`${uniqueDigits[i]}${uniqueDigits[j]}`);
            }
        }
        for (let i = 0; i < uniqueDigits.length; i++) {
            setNums.add(`${uniqueDigits[i]}${uniqueDigits[i]}`);
        }
        return Array.from(setNums);
    } else if (cleanText.includes('ထိုင်းပါဝါ')) {
        // Pho Oct 29 22:25 CONFIRMED (supersedes 13:59 5-no-reverses):
        // Thai-power = 10: base 5 + reverses. Must precede the
        // generic ပါဝါ branch below (ထိုင်းပါဝါ contains ပါဝါ).
        return ['13', '31', '26', '62', '47', '74', '58', '85', '90', '09'];
    } else if (cleanText.includes('ပါဝါ') || cleanText === 'ပါဝါ') {
        return ['05', '50', '16', '61', '27', '72', '38', '83', '49', '94'];
    } else if (cleanText.includes('ဘရိတ်') || cleanText.includes('ရိတ်') || /bk/i.test(cleanText) || cleanText.includes('ဘ')) {
        // BK = ဘရိတ် (digit-sum). Multi-digit: 570BK -> 5BK + 7BK + 0BK
        let bkDigits = cleanText.replace(/ဘရိတ်|ရိတ်|bk/gi, '').replace(/[^\d]/g, '');
        if (bkDigits.length === 0) bkDigits = '2';
        // Pho Dec 12: contiguous 1-2 digit break number = ONE target mod 10
        // (10ဘရိတ် = 0ဘရိတ်). Note _normR turned ရ into r, so ဘရိတ် lands
        // in this branch with the keyword mangled — strip rိတ် too and check
        // the remaining text is exactly the break number.
        const bkRest = cleanText.replace(/ဘရိတ်|ဘrိတ်|ရိတ်|rိတ်|ဘ|bk/gi, '').trim();
        const bkToks2 = bkRest.split(/[\s,.\-\/*~'"•`´]+/).filter((t) => t.length > 0);
        const bkTargets = (bkToks2.length > 0 && bkToks2.every((t) => /^\d+$/.test(t)))
            ? (bkToks2.length === 1 && bkToks2[0].length >= 3
                ? Array.from(new Set(bkToks2[0].split('')))
                : bkToks2.flatMap((t) => t.length <= 2
                    ? [String(parseInt(t, 10) % 10)]
                    : t.split('')))
            : bkDigits.split('');
        bkTargets.forEach((dd) => {
            const bTarget = parseInt(dd, 10);
            for (let i = 0; i <= 9; i++) {
                for (let j = 0; j <= 9; j++) {
                    if ((i + j) % 10 === bTarget) generatedNums.push(`${i}${j}`);
                }
            }
        });
    } else if (cleanText.endsWith('R') || cleanText.endsWith('r') || cleanText.endsWith('အာ')) {
        const cleanNo = cleanText.replace(/R|r|အာ/g, '').trim();
        // "34r 35r" list — expand each with reverse
        const rParts = cleanNo.split(sepRegex()).filter((p) => p.length > 0);
        if (rParts.length > 1) {
            rParts.forEach((p) => {
                if (p.length === 2) {
                    generatedNums.push(p);
                    const rv = p[1] + p[0];
                    if (rv !== p) generatedNums.push(rv);
                } else if (p.length > 0) {
                    generatedNums.push(p);
                }
            });
        } else if (cleanNo.length === 2) {
            generatedNums.push(cleanNo, cleanNo[1] + cleanNo[0]);
        } else if (cleanNo.length === 3) {
            const d = cleanNo.split('');
            for (let i = 0; i < d.length; i++) {
                for (let j = 0; j < d.length; j++) {
                    if (i !== j) generatedNums.push(d[i] + d[j]);
                }
            }
        } else if (cleanNo.length === 1) {
            // Pho Oct 21: single digit + r/အာ/@ = အပါ set (same as bare digit)
            const sdSeen = new Set();
            for (let i = 0; i <= 9; i++) { sdSeen.add(`${cleanNo}${i}`); sdSeen.add(`${i}${cleanNo}`); }
            sdSeen.forEach((x) => generatedNums.push(x));
        } else {
            generatedNums.push(cleanNo);
        }
    } else if (cleanText.includes('ထိပ်')) {
        // Multi-digit: 758ထိပ် -> 7ထိပ် + 5ထိပ် + 8ထိပ် (each digit separate, Pho Oct 17)
        const dPartH = cleanText.replace(/ထိပ်/g, '').trim();
        const dListH = _formulaDigits(dPartH).length ? _formulaDigits(dPartH) : ['5'];
        dListH.forEach((d) => {
            for (let i = 0; i <= 9; i++) generatedNums.push(`${d}${i}`);
        });
    } else if (cleanText.includes('နောက်')) {
        // Multi-digit: 758နောက် -> 7နောက် + 5နောက် + 8နောက် (each digit separate, Pho Oct 17)
        const dPartN = cleanText.replace(/နောက်/g, '').trim();
        const dListN = _formulaDigits(dPartN).length ? _formulaDigits(dPartN) : ['5'];
        dListN.forEach((d) => {
            for (let i = 0; i <= 9; i++) generatedNums.push(`${i}${d}`);
        });
    } else if (cleanText.includes('ပတ်')) {
        // Multi-digit: "567ပတ်" = (5ပတ် 6ပတ် 7ပတ်) → 19×3=57, same as ပါ/အပါ (Pho)
        const digits = _formulaDigits(cleanText.replace(/အပတ်|ပတ်/g, '')).length
            ? _formulaDigits(cleanText.replace(/အပတ်|ပတ်/g, '')) : ['5'];
        for (const d of digits) {
            const seen = new Set();
            for (let i = 0; i <= 9; i++) {
                const a = `${d}${i}`, b = `${i}${d}`;
                if (!seen.has(a)) { seen.add(a); generatedNums.push(a); }
                if (!seen.has(b)) { seen.add(b); generatedNums.push(b); }
            }
        }
        // Note: no cross-digit dedup — overlaps are intentional double bets
    } else if (cleanText.includes('ပူး')) {
        const dPoo = cleanText.replace(/အပူး|ပူး/g, '').replace(/[^\d]/g, '').slice(-1);
        if (dPoo) return [`${dPoo}${dPoo}`];
        return ['00', '11', '22', '33', '44', '55', '66', '77', '88', '99'];
    } else if (cleanText.includes('အပါ') || cleanText.includes('အပတ်') || cleanText.includes('ပါ')) {
        // Multi-digit: "567ပါ" = (5ပါ 6ပါ 7ပါ) → 19×3=57, overlaps counted multiple times (Pho)
        // Within each digit: dedup (55 once). Across digits: keep duplicates (56 in both 5ပါ and 6ပါ).
        const digits = _formulaDigits(cleanText.replace(/အပါ|အပတ်|ပါ/g, '')).length
            ? _formulaDigits(cleanText.replace(/အပါ|အပတ်|ပါ/g, '')) : ['5'];
        for (const d of digits) {
            const seen = new Set();
            for (let i = 0; i <= 9; i++) {
                const a = `${d}${i}`, b = `${i}${d}`;
                if (!seen.has(a)) { seen.add(a); generatedNums.push(a); }
                if (!seen.has(b)) { seen.add(b); generatedNums.push(b); }
            }
        }
        // Note: no cross-digit dedup — overlaps (56,65,etc.) are intentional double bets
    } else if (cleanText.includes('အခွေ') || cleanText.includes('ခွေ')) {
        // ခွေ — permutations WITHOUT doubles (20 nums)
        // Digits only from BEFORE the formula keyword (exclude amount)
        const beforeKw = cleanText.split(/အခွေ|ခွေ/)[0];
        let digits = beforeKw.replace(/[^\d]/g, '').trim();
        if (!digits) digits = '123';
        const uniqueDigits = Array.from(new Set(digits.split('')));
        const setNums = new Set();
        for (let i = 0; i < uniqueDigits.length; i++) {
            for (let j = 0; j < uniqueDigits.length; j++) {
                if (uniqueDigits[i] !== uniqueDigits[j]) setNums.add(`${uniqueDigits[i]}${uniqueDigits[j]}`);
            }
        }
        return Array.from(setNums);
    } else if (cleanText.includes('ထိုင်းနက္ခတ်')) {
        // Pho Oct 29 22:25 CONFIRMED (supersedes 13:59 5-no-reverses):
        // Thai-nakhat = 10: base 5 + reverses.
        return ['19', '91', '23', '32', '48', '84', '56', '65', '70', '07'];
    } else if (cleanText.includes('နက္ခတ်')) {
        return ['07', '70', '18', '81', '24', '42', '35', '53', '69', '96'];
    } else if (cleanText.includes('စုံစုံ')) {
        for (let i = 0; i <= 9; i += 2) for (let j = 0; j <= 9; j += 2) generatedNums.push(`${i}${j}`);
    } else if (cleanText.includes('မမ')) {
        for (let i = 1; i <= 9; i += 2) for (let j = 1; j <= 9; j += 2) generatedNums.push(`${i}${j}`);
    } else if (cleanText.includes('စုံမ')) {
        for (let i = 0; i <= 9; i += 2) for (let j = 1; j <= 9; j += 2) generatedNums.push(`${i}${j}`);
    } else if (cleanText.includes('မစုံ')) {
        for (let i = 1; i <= 9; i += 2) for (let j = 0; j <= 9; j += 2) generatedNums.push(`${i}${j}`);
    } else if (cleanText.includes('စုံကပ်')) {
        // Pho Oct 27 (v17): digit + စုံကပ် = digit paired with each EVEN digit,
        // both orders (10 lines, overlaps kept — 0စုံကပ် has 00 twice).
        // Digits come from BEFORE the keyword only (amount excluded), so a
        // bare "စုံကပ်1000" yields nothing — bare forms do NOT exist.
        const beforeKw = cleanText.split(/စုံကပ်/)[0];
        const digits = _formulaDigits(beforeKw);
        for (const d of digits) {
            for (const e of ['0', '2', '4', '6', '8']) generatedNums.push(`${d}${e}`);
            for (const e of ['0', '2', '4', '6', '8']) generatedNums.push(`${e}${d}`);
        }
    } else if (cleanText.includes('မကပ်')) {
        // Pho Oct 27 (v17): digit + မကပ် = digit paired with each ODD digit,
        // both orders (10 lines, overlaps kept — 1မကပ် has 11 twice).
        // Bare မကပ် does NOT exist (digits from before the keyword only).
        const beforeKw = cleanText.split(/မကပ်/)[0];
        const digits = _formulaDigits(beforeKw);
        for (const d of digits) {
            for (const o of ['1', '3', '5', '7', '9']) generatedNums.push(`${d}${o}`);
            for (const o of ['1', '3', '5', '7', '9']) generatedNums.push(`${o}${d}`);
        }
    } else if (cleanText.includes('ညီအစ်ကို')) {
        return ['01', '10', '12', '21', '23', '32', '34', '43', '45', '54', '56', '65', '67', '76', '78', '87', '89', '98', '90', '09'];
    } else {
        const pureDigits = cleanText.replace(/[^\d]/g, '');
        if (pureDigits.length > 3 && pureDigits.length % 2 === 0) {
            for (let i = 0; i < pureDigits.length; i += 2) {
                generatedNums.push(pureDigits.substr(i, 2));
            }
        } else {
            const numsToProcess = cleanText.split(sepRegex());
            numsToProcess.forEach((nStr) => {
                nStr = nStr.trim();
                if (nStr) {
                    // Single digit = အပါ
                    if (/^\d$/.test(nStr)) {
                        const sdSeen = new Set();
                        for (let i = 0; i <= 9; i++) { sdSeen.add(`${nStr}${i}`); sdSeen.add(`${i}${nStr}`); }
                        sdSeen.forEach((x) => generatedNums.push(x));
                    } else {
                        generatedNums.push(nStr);
                    }
                }
            });
        }
    }
    // Note: duplicates INTENTIONAL for multi-digit formulas (e.g. 5-6-7ပါ → 19×3=57).
    // Pho: each digit's set counts separately; do NOT deduplicate here.
    return generatedNums;
}

/**
 * Reverse expansion of a formula (ထိပ်<->နောက် swap, 2-digit swap).
 * Used for jammed "formulaAmt r reverseAmt" patterns like 6ထိပ်7000r3000.
 * Symmetric formulas return [].
 */
export function expandReverseFormula(formulaText) {
    const ct = _normR(convertMyanmarNumbers(formulaText)).replace(/[rR]+$/, '').trim();
    const rev = [];
    const revSeen = new Set();
    const pushRev = (x) => { if (!revSeen.has(x)) { revSeen.add(x); rev.push(x); } };

    if (ct.includes('ထိပ်')) {
        // Multi-digit: each digit separate (Pho Oct 17); separated
        // duplicates repeat (v45, 5.5ထိပ်500r200 reverse set twice).
        const dList = _formulaDigits(ct.replace(/ထိပ်/g, '')).length
            ? _formulaDigits(ct.replace(/ထိပ်/g, '')) : ['5'];
        dList.forEach((d) => {
            for (let i = 0; i <= 9; i++) rev.push(`${i}${d}`);
        });
    } else if (ct.includes('နောက်')) {
        const dList = _formulaDigits(ct.replace(/နောက်/g, '')).length
            ? _formulaDigits(ct.replace(/နောက်/g, '')) : ['5'];
        dList.forEach((d) => {
            for (let i = 0; i <= 9; i++) rev.push(`${d}${i}`);
        });
    } else if (/^\d{2}$/.test(ct)) {
        const sw = ct[1] + ct[0];
        if (sw !== ct) rev.push(sw);
    } else if (/^\d-\d-\d/.test(ct) || /^[\d\.,\-\/\s\*~'\"•`´]+$/.test(ct)) {
        ct.split(sepRegex()).forEach((p) => {
            if (/^\d{2}$/.test(p)) {
                const sw = p[1] + p[0];
                if (sw !== p && !rev.includes(sw)) rev.push(sw);
            }
        });
    }
    return rev;
}

/**
 * Split a combined formula line like "5ထိပ်400နောက်100" into ["5ထိပ်400", "နောက်100"].
 * Each part keeps its own amount.
 */
function splitCombinedFormula(line) {
    // Note: ခွေပူး variants must come FIRST so overlap logic keeps them as single units
    const keywords = ['ထိုင်းနက္ခတ်', 'နက္ခတ်', 'ညီအစ်ကို', 'အခွေအပူးပါ', 'အခွေပူးပါ', 'အခွေအပူး', 'ခွေပူးပါ', 'ခွေအပူး', 'အခွေပူး', 'ခွေပူး', 'ဘရိတ်', 'ပွင့်', 'Bk', 'bk', 'BK', 'ထိပ်', 'နောက်', 'ပတ်', 'အပါ', 'ပါ', 'အပူး', 'ပူး', 'အခွေ', 'ခွေ', 'စုံမ', 'မစုံ', 'စုံကပ်', 'မကပ်'];
    // Find all keyword occurrences
    const positions = [];
    for (const kw of keywords) {
        let idx = 0;
        while ((idx = line.indexOf(kw, idx)) !== -1) {
            positions.push({ pos: idx, kw });
            idx += kw.length;
        }
    }
    if (positions.length <= 1) return [line];
    // Sort by position, remove overlaps (keep longest at same position)
    positions.sort((a, b) => a.pos - b.pos);
    const filtered = [];
    for (const p of positions) {
        const last = filtered[filtered.length - 1];
        if (last && p.pos < last.pos + last.kw.length) {
            // Overlap — keep the longer keyword
            if (p.kw.length > last.kw.length) filtered[filtered.length - 1] = p;
        } else {
            filtered.push(p);
        }
    }
    if (filtered.length <= 1) return [line];
    // Split into parts
    const parts = [];
    // Pho Oct 17: leading digits (e.g. "8,6,9" in "8,6,9ထိပ်600နောက်400") apply to ALL parts.
    // Parts after the first (e.g. "နောက်400") get the leading digits prepended.
    const firstKwPos = filtered[0].pos;
    // v49 hang fix (Pho Dec 22 night): only a real digit list may be
    // inherited by later parts. Prose before the first keyword (a pasted
    // paragraph full of ပါ) was prepended to every part, re-split, and
    // prepended again — exponential recursion froze the whole page
    // (အကုန်ဖျက်/back taps dead). Non-digit leading text inherits nothing.
    const _leadRaw = line.substring(0, firstKwPos).trim();
    const leadingDigits = /^[\d][\d\s,.\-\/*]*$/.test(_leadRaw) ? _leadRaw : '';
    for (let i = 0; i < filtered.length; i++) {
        const start = (i === 0) ? 0 : filtered[i].pos;
        const end = (i + 1 < filtered.length) ? filtered[i + 1].pos : line.length;
        let part = line.substring(start, end).trim();
        if (i > 0 && leadingDigits && part.startsWith(filtered[i].kw)) {
            part = leadingDigits + part;
        }
        // Pho Oct 26 Fix 3: strip a trailing separator left by the cut before the
        // next keyword ("6-ထိပ်-500-" → "6-ထိပ်-500") so the amount survives.
        part = part.replace(/[\s\-,\/\.\*]+$/, '');
        if (part) parts.push(part);
    }
    return parts.length > 1 ? parts : [line];
}

/* Pho Dec 15 (v35): multiline amount helpers. A bare amount line is
 * 3+ digits and a multiple of 50 (money guard; a lone "50" stays a
 * number, never an amount heading). A bare R line is "R 20000" /
 * "R.100" / အာ20000. An amount-less list is plain 2-digit groups only,
 * separated by - , . / * = _ space ~ ' " etc. */
function _mlNorm(l) {
    return _normWordAmounts(_normKhwe(_normR(convertMyanmarNumbers((l || '').trim()).replace(/(?:အကုန်|အားလုံး)/g, 'all ')))).replace(/[~'"•`´]/g, ',');
}
function _mlAmountSpec(l) {
    const n = _mlNorm(l);
    let m = n.match(/^[rR][\s.]*(\d+)$/);
    if (m) {
        const amt = parseInt(m[1], 10);
        return amt > 0 ? { amt, rev: true } : null;
    }
    // Pho Dec 21 (v41): "All/အကုန်/အားလုံး (ဒဲ့) 7500(စီ)" amount
    // line = straight amount for the amount-less list above (each).
    m = n.match(/^(all|အကုန်|အားလုံး)?\s*(ဒဲ့\s*)?(\d+)\s*(စီ)?[\s.]*$/i);
    if (m && (m[1] || m[2]) && m[3].length >= 3 && parseInt(m[3], 10) % 50 === 0) {
        return { amt: parseInt(m[3], 10), rev: false, all: true };
    }
    m = n.match(/^(\d+)[\s.]*$/);
    if (m && m[1].length >= 3 && parseInt(m[1], 10) % 50 === 0) {
        return { amt: parseInt(m[1], 10), rev: false };
    }
    return null;
}
function _mlListNums(lines) {
    const nums = [];
    for (const l of lines) {
        const n = _mlNorm(l).replace(/^[\s,.\-\/*=_]+/, '').replace(/[\s,.\-\/*=_]+$/, '');
        if (!/^[\d\s,.\-\/*=_]+$/.test(n)) return null;
        const g = n.split(/[\s,.\-\/*=_]+/).filter((x) => x.length > 0);
        if (!g.length || !g.every((x) => /^\d{2}$/.test(x))) return null;
        nums.push(...g);
    }
    return nums.length ? nums : null;
}
function _mlApply(nums, spec, results) {
    for (const numStr of nums) {
        results.push({ number: numStr, amount: spec.amt });
        if (spec.rev) {
            const rv = numStr[1] + numStr[0];
            if (rv !== numStr) results.push({ number: rv, amount: spec.amt });
        }
    }
}


/** Pho Dec 22 (parser v48): a space between the digit set and the
 * formula word is the same bet as jammed — "4 ဘရိတ် 30000",
 * "4 ထိပ် 25000", "4 ပိတ် 25000" (နောက် after alias norm),
 * "59486 ခွေ 20000" were red while the jammed forms were green.
 * Only digit-formula words, amount must follow; a separated list
 * group over 2 digits is an amount, never swallowed. */
function _normSpaceFormula(s) {
    const KW = '(?:ဘရိတ်|ပွင့်|ထိပ်|နောက်|အခွေပူး|ခွေပူး|အခွေ|ခွေ)';
    return s.replace(new RegExp('(^|[\\s/*=])(\\d+(?:[\\s,.\\-]+\\d+)*)\\s+(' + KW + ')(?=[\\s=\\-]*(?:\\d{3,}|50)(?!\\d))', 'g'),
        (m, pre, list, kw) => {
            const g = list.split(/[\s,.\-]+/).filter((x) => x.length > 0);
            if (g.length > 1 && g.some((x) => x.length > 2)) return m;
            return pre + list.replace(/\s+/g, '') + kw;
        });
}
/** Digit set of a ထိပ် line ("4ထိပ်25000" -> "4", "4.5 ထိပ် 500" -> "4.5"),
 * or null when the line is not a plain ထိပ် bet. */
function _hteikDigits(text) {
    const s = convertMyanmarNumbers((text || '').trim());
    const m = s.match(/^([\d][\d\s,.\-]*?)\s*(?:အရှေ့|ရှေ့|ထိပ်)\s*[=\-]?\s*(\d{3,}|50)(?:\s*(?:r|အာ)\s*\d+)?$/i);
    if (!m) return null;
    const g = m[1].split(/[\s,.\-]+/).filter((x) => x.length > 0);
    if (g.length > 1 && g.some((x) => x.length > 2)) return null;
    return m[1].replace(/\s+/g, '');
}
/** Pho Dec 22 (parser v48): a bare ပိတ် line under a ထိပ် line inherits
 * the ထိပ် digit — he does not rewrite it ("အပေါ်မှာ ပါပြီးသားမို့
 * မရေးတော့တာ"): "4 ထိပ် 25000\nပိတ် 25000" = 4ထိပ် + 4ပိတ်.
 * No ထိပ် line above = stays red, never invent a digit. */
function _inheritPate(line) {
    if (!line || !line.includes('\n')) return line;
    const phys = line.split('\n');
    return phys.map((p, i) => {
        const m = convertMyanmarNumbers(p.trim())
            .match(/^(?:အပိတ်|ပိတ်|အနောက်|နောက်)\s*[=\-]?\s*(\d{3,}|50)$/);
        if (!m || parseInt(m[1], 10) % 50 !== 0) return p;
        for (let j = i - 1; j >= 0; j--) {
            const d = _hteikDigits(phys[j]);
            if (d) return d + 'နောက်' + m[1];
            if (phys[j].trim()) break;
        }
        return p;
    }).join('\n');
}

/**
 * Parse a single board line into [{ number, amount }, ...].
 * Returns [] when the line cannot be parsed.
 */
function _parseLineRaw(line) {
    const results = [];
    let cleanLine = applyCustomRules((line || '').trim());
    if (!cleanLine) return results;
    // v49: no digit anywhere = no bet (every form needs an amount) — red
    // fast, never walk a pasted paragraph through every formula path.
    if (!/\d/.test(convertMyanmarNumbers(cleanLine))) return results;
    // Pho Dec 21 (v41): same-line trailing "All ဒဲ့ 7500" = straight amount.
    cleanLine = cleanLine.replace(/[\s.]+(?:all|အကုန်|အားလုံး)\s*(?:ဒဲ့\s*)?(\d{3,})\s*(?:စီ)?[\s.]*$/i,
        (m0, amt) => (parseInt(amt, 10) % 50 === 0 ? ' =' + amt : m0)); // v45: bad All amount never swallowed

    // Pho Dec 12 (v27) + Dec 15 (v35): a logical line may span physical
    // lines (boardLineGroups joins them with '\n'):
    //  (a) "85. 35. 46. 49. ဒဲ့ 500\nR. 100" — a bare R-amount line is the
    //      previous line's reverse amount (straight @500 + reverses @100).
    //  (b) "90.92.96.46.20.23.\n70. R. 250" — an amount-less number list
    //      continues into the next line; all numbers + reverses @250 (အာ250စီ).
    //  (c) v35 amount line before/after an amount-less plain list:
    //      "R 20000\n14-17-...-86" = list + reverses @20000 each;
    //      "30000\n44-11-55-00-33-22" = list @30000 each; same with the
    //      amount line after the list. The list may wrap adjacent lines.
    if (cleanLine.includes('\n')) {
        const phys = cleanLine.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
        if (phys.length >= 2) {
            // v45: an All/အကုန်/အားလုံး/ဒဲ့ amount line with a bad amount
            // (All 0, All 5, All 500r200) poisons the whole group — the
            // list above must not leak in at its tail-as-amount reading.
            for (const p of phys) {
                if (/^(?:all\b|အကုန်|အားလုံး|ဒဲ့)/i.test(p) && !_mlAmountSpec(p)) return results;
            }
            // v45: bad bare amount line joined to a list (45.46 / 7501)
            // poisons the group, same as bad All.
            if (/^[rR]?\s*\d+$/.test(phys[phys.length - 1]) && !_mlAmountSpec(phys[phys.length - 1])
                && _mlListNums(phys.slice(0, -1))) return results;
            if (/^[rR]?\s*\d+$/.test(phys[0]) && !_mlAmountSpec(phys[0])
                && _mlListNums(phys.slice(1))) return results;
            // (c) amount line first, list after.
            const firstSpec = _mlAmountSpec(phys[0]);
            if (firstSpec) {
                const nums = _mlListNums(phys.slice(1));
                if (nums) { _mlApply(nums, firstSpec, results); return results; }
                // Straight amount-first list + bare R reverse amount:
                // "5000\n45-56\nR100" (boardLineGroups joins all three).
                const lastSpec0 = _mlAmountSpec(phys[phys.length - 1]);
                if (!firstSpec.rev && lastSpec0 && lastSpec0.rev) {
                    const headNums = _mlListNums(phys.slice(1, -1));
                    if (headNums) {
                        _mlApply(headNums, firstSpec, results);
                        headNums.forEach((numStr) => {
                            const rv = numStr[1] + numStr[0];
                            if (rv !== numStr) results.push({ number: rv, amount: lastSpec0.amt });
                        });
                        return results;
                    }
                }
                return results; // amount line + non-list: invalid, never guess
            }
            const lastSpec = _mlAmountSpec(phys[phys.length - 1]);
            if (lastSpec) {
                // (c) list first, amount line after (R adds reverses).
                const nums = _mlListNums(phys.slice(0, -1));
                if (nums) { _mlApply(nums, lastSpec, results); return results; }
                if (lastSpec.rev) {
                    // (a) bare R line = previous complete head's reverse amount.
                    const headItems = _parseLineRaw(phys.slice(0, -1).join('\n'));
                    const headOk = headItems.length > 0
                        && headItems.every((it) => /^\d{2}$/.test(it.number) && Number(it.amount) > 0);
                    if (headOk) {
                        results.push(...headItems);
                        headItems.forEach((it) => {
                            const rv = it.number[1] + it.number[0];
                            if (rv !== it.number) results.push({ number: rv, amount: lastSpec.amt });
                        });
                    }
                }
                return results; // bare amount after a complete bet: never swallowed
            }
            // Continuation: head is an amount-less number list, tail carries
            // more numbers + R amount. Join the number lists, one R amount.
            const headText = phys.slice(0, -1).join('\n');
            const headNorm = _normR(convertMyanmarNumbers(headText)).replace(/[~'"•`´]/g, ',').replace(/[\s,\.\-\/*]+$/, '');
            const headGroups = headNorm.split(/[\s,\.\-\/*]+/).filter((g) => g.length > 0);
            const headIsList = headGroups.length >= 2 && headGroups.every((g) => /^\d{2}$/.test(g));
            const tailNorm = _normWordAmounts(_normR(convertMyanmarNumbers(phys[phys.length - 1]))).replace(/[~'"•`´]/g, ',');
            const tailM = tailNorm.match(/^([\d\s,\.\-\/*]*?)[rR][\s.]*(\d+)$/);
            if (headIsList && tailM) {
                const tailGroups = tailM[1].split(/[\s,\.\-\/*]+/).filter((g) => g.length > 0);
                if (tailGroups.every((g) => /^\d{2}$/.test(g))) {
                    const amt = parseInt(tailM[2], 10);
                    if (amt > 0) {
                        [...headGroups, ...tailGroups].forEach((numStr) => {
                            results.push({ number: numStr, amount: amt });
                            const rv = numStr[1] + numStr[0];
                            if (rv !== numStr) results.push({ number: rv, amount: amt });
                        });
                        return results;
                    }
                }
            }
            // Amount-less list lines alone (wrapped, no amount anywhere):
            // invalid whole — never let each line's last group pose as money.
            if (_mlListNums(phys)) return results;
            // Fallback: parse each physical line on its own.
            for (const p of phys) results.push(..._parseLineRaw(p));
            return results;
        }
    }

    // Pho Oct 18: aliases — (ထိပ်=ရှေ့=အရှေ့), (နောက်=ပိတ်=အပိတ်=အနောက်)
    // Normalize to canonical forms so all writing methods work
    cleanLine = cleanLine
        .replace(/အရှေ့/g, 'ထိပ်').replace(/ရှေ့/g, 'ထိပ်')
        .replace(/အနောက်/g, 'နောက်').replace(/အပိတ်/g, 'နောက်').replace(/ပိတ်/g, 'နောက်')
        .replace(/(?:နတ်ခတ်|နက်ခတ်|နတ်ခက်|နက်ခ|နခက်)/g, 'နက္ခတ်') // Pho Nov 6: နတ်ခတ် = နက္ခတ် (same word, က/တ spellings)
        .replace(/ညီကို/g, 'ညီအစ်ကို'); // Pho Dec 11 (v25): ညီကို = ညီအစ်ကို
    cleanLine = cleanLine.replace(/ပါတ်/g, 'ပါ'); // Pho Dec 22 (v47): ပါတ် = ပါ (2.3ပါတ်1000 = 2ပါ+3ပါ)
    cleanLine = _normSpaceFormula(convertMyanmarNumbers(cleanLine)); // v48 space before formula word

    // Pho Oct 26 Fix 3: a trailing separator at line end is never meaningful.
    cleanLine = cleanLine.replace(/[\s\-,\/\.\*]+$/, '');

    // Pho: ရ before a formula keyword is ignored (e.g. "567ရခွေပူး" → "567ခွေပူး")
    // (ရ as reverse marker only applies after a complete number, not mid-formula)
    // Do this BEFORE _normR converts ရ → r
    let preLine = convertMyanmarNumbers(cleanLine).replace(/ရ(?=\s*ခွေ|ခွေ|ပူး|ပါ|ပတ်|ထိပ်|နောက်|နက္ခတ်|စုံ)/g, '');
    let convertedLine = _normWordAmounts(_normKhwe(_normR(preLine))); // Pho Dec 12 (v27): သောင်း/ထောင်/စီ + ခွေ variants
    // Pho Dec 12 (v28 addendum): "_" is a separator ("11_1000" = 11 @1000,
    // "66_500" = 66 @500 — was invalid with number "11_"; "အပူး_ 500"
    // already worked and keeps working).
    convertedLine = convertedLine.replace(/_/g, ' ');

    // Pho Dec 17 (v37): aliases p/P=အပါ, B/b=ဘရိတ်, N/n=နက္ခတ်
    // (ထိုင်းN/ထိုင်းနခက် included), ပွင့်=ပွင့်; separators are ignored
    // delimiters — take the numbers and money values between them.
    convertedLine = convertedLine.replace(/ပွင့်/g, 'ပွင့်');
    // ပူး၁၀ကွက်၅၀၀စီ = အပူး @500 (10 doubles). A different count is not
    // a known form: leave it untouched so the guard below rejects it red,
    // never green-but-wrong as a single 00.
    convertedLine = convertedLine.replace(/(?:အပူး|ပူး)(?:စုံ)?\s*10\s*ကွက်\s*[=\s\-]*(\d{3,}|50)\s*(?:စီ)?/g, 'အပူး$1');
    if (/(?:အပူး|ပူး)(?:စုံ)?\s*\d+\s*ကွက်/.test(convertedLine)) return results;
    // ထိုင်းN / bare N before an amount = နက္ခတ် set.
    convertedLine = convertedLine
        .replace(/ထိုင်း\s*[nN](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, 'ထိုင်းနက္ခတ်')
        .replace(/(^|[\s\/*=\-])([nN])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1နက္ခတ်');
    // Digit list + p/P + amount = အပါ sets (5p500, 2/3/4p3000).
    convertedLine = convertedLine.replace(/([\d][\d\s,\.\-\/*]*?)\s*[pP](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ပါ');
    // Digit list + single B/b + amount = ဘရိတ် sets (5B500, 2-7-B-500).
    // Bk is untouched: B here is never followed by k.
    convertedLine = convertedLine.replace(/([\d][\d\s,\.\-\/*]*?)[\s\-]*[bB](?![kK])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ဘရိတ်');
    // Colon is just another separator between numbers / before money.
    convertedLine = convertedLine.replace(/:/g, ',');

    // Pho Dec 15 (v36): ခွေပူးမပါ = ခွေ (perms, NO doubles — "01234ခွေပူးမပါ35000"
    // = 20/700,000; was green-but-wrong 120 because မပါ contains ပါ);
    // ခွေပူးပါ = ခွေပူး (with doubles, 25). Spaced and အခွေ/အပူး spellings too.
    // Amount-first (ငွေအရင်): "35000 01234ခွေပူးမပါ" / "35000 ခွေပူးမပါ 01234".
    convertedLine = convertedLine
        .replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*ပါ/g, 'ခွေပူး');
    // digits + ခွေ + amount + ပူးမပါ -> plain ခွေ (strip suffix)
    convertedLine = convertedLine.replace(/(ခွေ\s*[=\s\-]*(?:\d{3,}|50))\s*(?:အပူး|ပူး)\s*မပါ$/, '$1');
    { // amount-first khwe, whole line only, amount money-guarded
        const kw = '(?:ခွေပူး|ခွေ)';
        const digs = '([\\d][\\d.,\\-\\/*]*)';
        let m = convertedLine.trim().match(new RegExp('^(\\d{3,}|50)[\\s=\\/-]+' + digs + '\\s*' + kw + '$'));
        if (!m) { const m2 = convertedLine.trim().match(new RegExp('^(\\d{3,}|50)[\\s=\\/-]+(' + kw + ')[\\s=\\/-]+' + digs + '$'));
            if (m2) m = [m2[0], m2[1], m2[3], m2[2]]; }
        if (m && parseInt(m[1], 10) % 50 === 0) {
            const kwWord = /ခွေပူး/.test(convertedLine) ? 'ခွေပူး' : 'ခွေ';
            convertedLine = m[2] + kwWord + m[1];
        }
    }

    // Pho Dec 14 (v33): new separators, minimal normalization to existing
    // equivalents, money-guarded so number vs money never mix. Between
    // numbers ~ ' " • ` ´ -> "," (member groups are 1-2 digits; a following
    // money group is the amount). Between number and amount ( ) { } [ ]
    // -> "=" with a trailing closing bracket dropped ("45(5000)",
    // "45(5000r)" = 45r5000, "45)5000" = 45 @5000). Money = multiple of 50
    // (150/250/950 yes; 110/120/130/160/360 never), 50 itself is money.
    // Anything else with these chars (amount not money, bracket around a
    // list, 3-digit groups "987~369~150") stays red, never guessed.
    // Brackets around/between number groups are ignored delimiters:
    // "45[46]500" / "{45,46}500" / "(45)(46)500" = 45,46 @500.
    convertedLine = convertedLine
        .replace(/^(\s*)[\(\{\[]+/, '$1')
        .replace(/(\d)[\)\}\]]+[\(\{\[]+(?=\d)/g, '$1,')
        .replace(/(\d)[\)\}\]]+(?=\d{2}(?:$|[^\d]))/g, '$1,')
        .replace(/[\(\{\[]+(?=\d{2}(?:$|[^\d]))/g, ',');
    if (/[~'"•`´\(\)\{\}\[\]]/.test(convertedLine)) {
        const isMoney = (g) => !!g && (g.length >= 3 || g === '50') && parseInt(g, 10) % 50 === 0;
        let sepBad = false;
        const twoMember = convertedLine.trim().match(/^\d{2}[~'"•`´](\d{2})$/);
        if (twoMember && twoMember[1] !== '50') sepBad = true; // amount-less list, tail is a number
        convertedLine = convertedLine.replace(/[~'"•`´]/g, (ch, off, str) => {
            const left = (str.slice(0, off).match(/(\d+)$/) || [])[1] || '';
            const right = (str.slice(off + 1).match(/^(\d+)/) || [])[1] || '';
            if (left.length >= 1 && left.length <= 2 && right.length >= 1 && right.length <= 2) return ',';
            if (left.length >= 1 && left.length <= 2 && isMoney(right)) return ',';
            sepBad = true; return ch;
        });
        if (sepBad) return results;
        convertedLine = convertedLine.replace(/([\drR])[\)\}\]]+(?!\d)/g, '$1');
        if (/[\(\)\{\}\[\]]/.test(convertedLine)) {
            convertedLine = convertedLine.replace(/[\(\)\{\}\[\]]+/g, (run, off, str) => {
                const right = (str.slice(off + run.length).match(/^(\d+)/) || [])[1] || '';
                if (str.slice(0, off).trim() && isMoney(right)) return '=';
                sepBad = true; return run;
            });
            if (sepBad) return results;
        }
    }
    // Pho Nov 3 (v23): dot-before-R tolerance - a dot/space run between a
    // number and a following R/r marker (and between the marker and its
    // amount) is ignored, so '45. R. 500' parses exactly like '45R500'
    // (45 + reverse @500). Dot-list separators are untouched: the first
    // pattern requires a marker after the dots, the second a digit after
    // the marker, and both require an amount digit to follow the marker.
    convertedLine = convertedLine
        .replace(/(\d)[\s.]+r(?=[\s.]*\d)/gi, '$1r')
        .replace(/r[\s.]+(\d)/gi, 'r$1');
    // Pho Dec 12 (v28): standalone ဒဲ့ is only the straight marker, it
    // carries no numbers ("85 ဒဲ့R500" = 85 @500, "85 ဒဲ့ 500" = 85 @500 —
    // was invalid with a ဒဲ့@500 item). Space-led only; jammed "85ဒဲ့500"
    // stays invalid (safe red, never guessed).
    convertedLine = convertedLine
        .replace(/\s+ဒဲ့\s*[rR]\s*(\d+)$/, ' =$1')
        .replace(/\s+ဒဲ့(?=[\s=rR\d]|$)/g, '');
    // Pho Dec 14 (v33): 1000/1500/2000/1200 are direct money even jammed
    // onto the last number ("451000" = 45 @1000, "12,34,561500" =
    // 12,34,56 @1500, "451000r500" = 45 @1000 + 54 @500, "451000r" =
    // both @1000). Other jammed amounts stay red ("455000", audit canon).
    const jammedMoney = convertedLine.match(/^((?:\d{2}[\s,.\-\/*=]+)*\d{2})(1000|1500|2000|1200)(?:[rR](\d+)?)?$/);
    if (jammedMoney) {
        const nums = jammedMoney[1].split(/[\s,.\-\/*=]+/).filter((g) => g.length > 0);
        const amt = parseInt(jammedMoney[2], 10);
        const hasR = /[rR]/.test(convertedLine.slice(jammedMoney[1].length + jammedMoney[2].length));
        const rAmt = jammedMoney[3] ? parseInt(jammedMoney[3], 10) : amt;
        nums.forEach((n) => results.push({ number: n, amount: amt }));
        if (hasR) nums.forEach((n) => {
            const rv = n[1] + n[0];
            if (rv !== n) results.push({ number: rv, amount: rAmt });
        });
        return results;
    }
    // Pho Dec 14 (v32): trailing-r form — "45 5000r" = 45r5000
    // (45,54 @5000). Scan slips write အာ above/after the amount, so the
    // marker lands at line end; _normR already turned အာ/ရ/@/® into r,
    // so "45 5000အာ" is the same form. Plain 2-digit list only, amount
    // 3+ digits; doubles get no reverse copy (44 5000r = 44 @5000, like
    // 44r5000). Jammed "455000r" stays invalid (safe red).
    const trailR = convertedLine.match(/^([\d][\d\s,.\-\/*]*?)[\s=\-]*(\d{3,}|50)\s*r$/i);
    if (trailR) {
        const listGroups = trailR[1].split(/[\s,.\-\/*]+/).filter((g) => g.length > 0);
        if (listGroups.length > 0 && listGroups.every((g) => /^\d{2}$/.test(g))) {
            const amt = parseInt(trailR[2], 10);
            listGroups.forEach((n) => {
                results.push({ number: n, amount: amt });
                const rv = n[1] + n[0];
                if (rv !== n) results.push({ number: rv, amount: amt });
            });
            return results;
        }
    }
    // Pho Dec 12 (v28): a dot-run (2+ dots, spaces allowed) between a plain
    // number list and its amount is a separator — the amount after the dots
    // is the STRAIGHT amount and an R amount after it is the reverse amount
    // ("01/09/03.....2000R 500" = 01,09,03 @2000 + 10,90,30 @500;
    // "67 ......4000 R 1000" = 67 @4000 + 76 @1000). Was green-wrong: the
    // straight amount was split into numbers (2000 -> 20,00) all @R amount.
    // Plain 2-digit lists only; single dots keep old meanings ("55.66" =
    // 55@66, "01.09.03.2000" = 3 @2000), formula heads are untouched.
    const dotRun = convertedLine.match(/^([\d][\d\s,.\-\/*]*?)\s*(?:\.\s*){2,}(\d{3,}|50)(?:\s*[rR]\s*(\d+))?$/);
    if (dotRun) {
        const listGroups = dotRun[1].split(/[\s,.\-\/*]+/).filter((g) => g.length > 0);
        if (listGroups.length > 0 && listGroups.every((g) => /^\d{2}$/.test(g))) {
            const mainAmt = parseInt(dotRun[2], 10);
            const rAmt = dotRun[3] ? parseInt(dotRun[3], 10) : null;
            listGroups.forEach((n) => {
                results.push({ number: n, amount: mainAmt });
                if (rAmt) {
                    const rv = n[1] + n[0];
                    if (rv !== n) results.push({ number: rv, amount: rAmt });
                }
            });
            return results;
        }
    }
    // v1.0.7 (Pho Dec 8 13:28, paste round-trip bug): thousand-separator
    // commas — stripThousandSeparators runs HERE, after Myanmar-digit
    // conversion and before the "/" split + amount-separator rule below.
    convertedLine = stripThousandSeparators(convertedLine);
    // Pho Dec 12 (v28 addendum): "d" is the ဒဲ့ straight marker —
    // a plain number list + d<straightAmt>r<reverseAmt>
    // ("80 87d2500r500" = 80,87 @2500 + 08,78 @500, 4 numbers / 6,000;
    // was 2 numbers, reverses lost). Straight-only form also works
    // ("80 87d2500" = 2 @2500, "87d2500" = 87 @2500 — was number "87d").
    const dMark = convertedLine.match(/^([\d][\d\s,.\-\/*]*?)\s*[dD]\s*(\d{3,}|50)(?:\s*[rR]\s*(\d+))?$/);
    if (dMark) {
        const listGroups = dMark[1].split(/[\s,.\-\/*]+/).filter((g) => g.length > 0);
        if (listGroups.length > 0 && listGroups.every((g) => /^\d{2}$/.test(g))) {
            const mainAmt = parseInt(dMark[2], 10);
            const rAmt = dMark[3] ? parseInt(dMark[3], 10) : null;
            listGroups.forEach((n) => {
                results.push({ number: n, amount: mainAmt });
                if (rAmt) {
                    const rv = n[1] + n[0];
                    if (rv !== n) results.push({ number: rv, amount: rAmt });
                }
            });
            return results;
        }
    }
    // Pho Dec 12 (v29): an even-length digit string (4+ digits) with a
    // straight amount is consecutive 2-digit pairs typed jammed together
    // ("126538=5000" = 12,65,38 @5000 — keyboard ဒဲ့ box; was invalid).
    // With r instead of a straight amount the same jammed run is ခွေ
    // ("126538r5000" = 30 perms, Pho Dec 15). Space amount same
    // ("126538 5000"). Odd-length strings stay invalid/safe
    // ("12345=5000"), jammed no-amount strings untouched ("555000").
    const pairStr = convertedLine.match(/^(\d{4,})\s*(?:=|\s)\s*(\d+)$/);
    if (pairStr && pairStr[1].length % 2 === 0) {
        const amt = parseInt(pairStr[2], 10);
        for (let i = 0; i < pairStr[1].length; i += 2) {
            results.push({ number: pairStr[1].slice(i, i + 2), amount: amt });
        }
        return results;
    }
    // Pho Dec 13 (v30): multi-digit အပါ + အပူးယူ/အပူးပါ/အပူးထည့်ပါ —
    // "5*7ပါ750အပူးယူ" = 5ပါ + 7ပါ, each 20 numbers (XX twice) @750,
    // 40 numbers / 30,000, overlaps (57,75) kept as duplicates. Was
    // green-wrong 39 numbers with a 77@0 tail (only the last digit got
    // the အပူး double, at amount 0). Digit separators *, /, comma, dot,
    // dash, space, or jammed ("57ပါ...") all list the digits, like the
    // plain multi-digit အပါ ("2/3/4ပါ3000" = 57). Single digit keeps the
    // old paPoo reading below (identical result).
    const multiPaPoo = convertedLine.match(/^([\d][\d\s*\/,\.\-]*?)\s*(?:အပါ|ပါ|ပတ်)[\s=\-]*(\d{3,}|50)\s*(?:အပူးထည့်ပါ|အပူးပါ|ပူးပါ|အပူးယူ)$/);
    if (multiPaPoo) {
        const digits = multiPaPoo[1].replace(/[^\d]/g, '').split('');
        const amt = parseInt(multiPaPoo[2], 10);
        if (digits.length >= 2) {
            for (const d of digits) {
                for (let i = 0; i <= 9; i++) {
                    results.push({ number: `${d}${i}`, amount: amt });
                    results.push({ number: `${i}${d}`, amount: amt });
                }
            }
            return results;
        }
    }
    // Pho Dec 13 (v30): plain number list + =<straightAmt>=<reverseAmt> —
    // "21*29=3000=1000" = 21,29 ဒဲ့ @3000 + အာ 12,92 @1000 (4 numbers /
    // 8,000; was invalid). List separators *, /, comma, dot, dash, space
    // or "=" between the 2-digit numbers ("21=29=3000=1000" same).
    // Amounts are 3+ digits, so list-only lines ("60=64=68r1000",
    // "56=78=90=65=5000") keep their old readings; formula heads keep
    // the srM reading below (keyword required there, digits only here).
    const listSr = convertedLine.match(/^(\d{2}(?:[\s,.\-\/*=]+\d{2})*)\s*=\s*(\d{3,}|50)\s*=\s*(\d{3,}|50)$/);
    if (listSr) {
        const nums = listSr[1].split(/[\s,.\-\/*=]+/).filter((g) => g.length > 0);
        const straightAmt = parseInt(listSr[2], 10);
        const reverseAmt = parseInt(listSr[3], 10);
        nums.forEach((n) => results.push({ number: n, amount: straightAmt }));
        nums.forEach((n) => results.push({ number: n[1] + n[0], amount: reverseAmt }));
        return results;
    }
    // Pho Dec 12 (v28 addendum): a complete formula bet followed by
    // "-<2-digit number>-<amount>" adds that number as its own bet
    // ("7-ပါ-2000-77-2000" = 7ပါ 19 @2000 + 77 @2000, 20 numbers / 40,000
    // — was green-wrong 57: the tail digits joined the ပါ digit set).
    // Head must carry a formula keyword AND parse to a real bet on its
    // own, so plain lists ("12-34-5000", "55-5000-66-3000") never split.
    const extraNum = convertedLine.match(/^(.+?[\d])\s*[-\s]\s*(\d{2})\s*[-=\s]\s*(\d{3,}|50)$/);
    if (extraNum && /(ထိပ်|နောက်|အပါ|ပါ|ပတ်|ခွေ|ပူး|ဘရိတ်|ပွင့်|ဘ|ပါဝါ|နက္ခတ်|စုံစုံ|မမ|စုံမ|မစုံ|စုံကပ်|မကပ်|ညီအစ်ကို|bk)/i.test(extraNum[1])) {
        const headItems = _parseLineRaw(extraNum[1].trim());
        if (headItems.length > 0
            && headItems.every((it) => /^\d{2}$/.test(it.number) && Number(it.amount) > 0)) {
            results.push(...headItems);
            results.push({ number: extraNum[2], amount: parseInt(extraNum[3], 10) });
            return results;
        }
    }

    // Pho Dec 14 (v33): "/" between PLAIN numbers is a list separator
    // ("12,34/56=5000" = 12,34,56 @5000 — was green-wrong 12@34 + 56@5000;
    // "12/34r5000" = both + reverses — was 12 without its reverse).
    // Entry-separating "/" is untouched: a segment carrying its own
    // amount/formula ("48@6000/17-18@2500", "7890/567-ခွေပူး-4000") never
    // matches the plain-list shape. Single-digit "/" lists before
    // ဘရိတ်/ခွေ/ခွေပူး read like the comma form ("3/8ဘရိတ်2500" = 20,
    // was 29; "7/6/5/4ခွေ5000" = 12, was invalid).
    if (convertedLine.includes('/')) {
        const slashList = convertedLine.match(/^(\d{2}(?:[\s,.\-\/*=]+\d{2})+?)(?:\s*[rR]\s*(\d+)|\s*[=\-\s\/]\s*(\d{3,}|50))$/);
        if (slashList && slashList[1].includes('/')) {
            const nums = slashList[1].split(/[\s,.\-\/*=]+/).filter((g) => g.length > 0);
            if (slashList[2]) {
                const amt = parseInt(slashList[2], 10);
                nums.forEach((n) => {
                    results.push({ number: n, amount: amt });
                    const rv = n[1] + n[0];
                    if (rv !== n) results.push({ number: rv, amount: amt });
                });
            } else {
                const amt = parseInt(slashList[3], 10);
                nums.forEach((n) => results.push({ number: n, amount: amt }));
            }
            return results;
        }
        const slashDigits = convertedLine.match(/^(\d(?:\/\d)+)((?:ဘရိတ်|ဘrိတ်|ခွေပူး|ခွေ).*)$/);
        if (slashDigits) return _parseLineRaw(slashDigits[1].replace(/\//g, ',') + slashDigits[2]);
    }

    // Pho Oct 27 (v17): "/" separates entries/groups — split FIRST, then parse
    // each part on its own ("3-8-bk-2500/1@1000" → 20 @2500 + 1ပါ 19 @1000;
    // "48@6000/17-18@2500" → 48,84 @6000 + 17,71,18,81 @2500).
    // Two cases keep the OLD "/" meaning and do NOT split:
    //  (a) last part is a bare amount ("12/500" → amount separator);
    //  (b) digit-list before a digit-set keyword ("2/3/4 ပါ-3000" → ပါ sets
    //      for {2,3,4} — the "/" is a digit separator there).
    // Digits-only parts (e.g. "7890" in "7890/567-ခွေပူး-4000") inherit the
    // last part's keyword + amount, so each group gets the shared formula.
    if (convertedLine.includes('/')) {
        let sParts = convertedLine.split('/').map((p) => p.trim()).filter((p) => p.length > 0);
        if (sParts.length > 1) {
            // Pho Nov 6 v24: bare-continuation segments — a "/" segment that is
            // a bare formula keyword + amount with NO digit set of its own
            // (starts with a letter, e.g. "နောက်400") belongs to the previous
            // group ("၁အုပ်စုထဲမို့") and inherits its leading digits:
            // "8,6,9ထိပ်600/နောက်400" = one group, 60 | 30,000. Glue ONLY when
            // the previous segment starts with a digit AND is a formula group
            // (contains a formula keyword); a bare formula after a plain direct
            // bet ("12=500/နောက်400") stays split — gluing there would merge
            // the two amounts ("500400"). r/အာ-style segments are never glued.
            const kwMerge = ['ထိုင်းနက္ခတ်', 'ထိုင်းပါဝါ', 'ခွေပူး', 'အခွေ', 'ခွေ', 'စုံကပ်', 'မကပ်', 'ထိပ်', 'နောက်', 'အပတ်', 'ပတ်', 'အပါ', 'ပါ', 'ဘရိတ်', 'ပွင့်', 'ပါဝါ', 'နက္ခတ်', 'စုံစုံ', 'မမ', 'စုံမ', 'မစုံ', 'ညီအစ်ကို', 'အပူး', 'ပူး'];
            const startsWithKw = (s) => kwMerge.some((k) => s.startsWith(k)) || /^bk/i.test(s);
            const hasKw = (s) => kwMerge.some((k) => s.includes(k)) || /bk/i.test(s);
            const mergedParts = [];
            for (const seg of sParts) {
                const prev = mergedParts[mergedParts.length - 1];
                if (prev && /^\d/.test(prev) && hasKw(prev) && !/^\d/.test(seg) && startsWithKw(seg)) {
                    mergedParts[mergedParts.length - 1] = prev + seg;
                } else {
                    mergedParts.push(seg);
                }
            }
            sParts = mergedParts;
            const lastP = sParts[sParts.length - 1];
            const lastIsBareAmt = /^\d+$/.test(lastP);
            const lastHasGroupKw = /ခွေ/.test(lastP);
            const lastHasSetKw = !lastHasGroupKw && !/ပါဝါ/.test(lastP) && /(ထိပ်|နောက်|အပတ်|ပတ်|အပါ|ပါ|ဘရိတ်|ပွင့်|bk)/i.test(lastP);
            const earlierBareDigits = sParts.slice(0, -1).every((p) => /^\d+$/.test(p.replace(/[\s,\-\.]+/g, '')))
                // Pho Dec 17 (v37) green-but-wrong guard: an earlier part
                // carrying a money group (3+ digits) is a COMPLETE bet, not
                // a digit list — "55-35000/2-7-Bk-500" must split at "/"
                // (55@35000 + ဘရိတ်2,7@500), never eat 35000 as break digits.
                && !sParts.slice(0, -1).some((p) => p.split(/[\s,\-\.\/*=]+/).some((g) => /^\d{3,}$/.test(g)));
            const isDigitList = lastHasSetKw && earlierBareDigits;
            if (!lastIsBareAmt && !isDigitList) {
                // Keyword + amount to lend to digits-only parts (longest keyword first)
                const kwList = ['ခွေပူး', 'အခွေ', 'ခွေ', 'စုံကပ်', 'မကပ်', 'ထိပ်', 'နောက်', 'အပတ်', 'ပတ်', 'အပါ', 'ပါ', 'ဘရိတ်', 'ပွင့်', 'ပါဝါ', 'နက္ခတ်', 'စုံစုံ', 'မမ', 'စုံမ', 'မစုံ', 'ညီအစ်ကို', 'အပူး', 'ပူး'];
                const sortedKw = [...kwList].sort((a, b) => b.length - a.length);
                let inheritKw = '';
                for (const kw of sortedKw) {
                    if (lastP.includes(kw)) { inheritKw = kw; break; }
                }
                if (!inheritKw && /bk/i.test(lastP)) inheritKw = 'bk';
                const amtM = lastP.match(/(\d+)\s*$/);
                const inheritAmt = amtM ? amtM[1] : '';
                for (const part of sParts) {
                    let pp = part.replace(/[\s\-,\.\*]+$/, '');
                    if (/^\d+$/.test(pp) && (inheritKw || inheritAmt)) {
                        pp = pp + '-' + (inheritKw ? inheritKw + '-' : '') + inheritAmt;
                    }
                    const sub = _parseLineRaw(pp);
                    // v45: a slash part that parses to nothing (45=500/စုံကပ်300)
                    // is dropped money — whole line red, never partial.
                    if (sub.length === 0) return [];
                    // Batch fix (Nov 3, FIX A): a slash-separated group WITHOUT
                    // its own amount inherits the line's amount (the last
                    // part's trailing amount). Previously such a group silently
                    // kept amount 0 while the line stayed green. Non-zero
                    // items are never touched.
                    if (inheritAmt && parseInt(inheritAmt, 10) > 0) {
                        const lineAmt = parseInt(inheritAmt, 10);
                        sub.forEach((it) => { if (Number(it.amount) === 0) it.amount = lineAmt; });
                    }
                    results.push(...sub);
                }
                return results;
            }
        }
    }

    // Pho Dec 21 (v46): plain pair list + r/@ amount, every separator
    // incl. * (38*23*50r500 = 6/3,000 — trailing 50 is a pair, not money).
    {
        const pairR = convertedLine.match(/^(\d{2}(?:[\s,.\-\/*_~:]+\d{2})+)\s*r\s*(\d+)$/i);
        if (pairR) {
            const nums = pairR[1].split(/[\s,.\-\/*_~:]+/).filter(Boolean);
            const amt = parseInt(pairR[2], 10);
            if (amt > 0) {
                nums.forEach((n) => {
                    results.push({ number: n, amount: amt });
                    const rv = n[1] + n[0];
                    if (rv !== n) results.push({ number: rv, amount: amt });
                });
                return results;
            }
        }
    }
    // Pho Dec 12 (v28): "*" splits COMPLETE bets
    // ("30@2000*40@1000*43@500" = 30,03 @2000 + 40,04 @1000 + 43,34 @500,
    // 6 numbers / 7,000 — was green-wrong 12 @500). Split only when EVERY
    // part is a real bet with amounts >= 100, so "22*5000" (22 @5000 only,
    // Pho Dec 11: * is a separator), "55*66*5000" (55,66 @5000) and
    // "0*3*4*ထိပ်2000=1000" keep their old readings below.
    if (convertedLine.includes('*')) {
        const starParts = convertedLine.split('*').map((p) => p.trim()).filter((p) => p.length > 0);
        if (starParts.length >= 2) {
            const partItems = starParts.map((p) => _parseLineRaw(p));
            const allReal = partItems.every((its) => its.length > 0
                && its.every((it) => /^\d{2}$/.test(it.number) && Number(it.amount) >= 100));
            if (allReal) {
                for (const its of partItems) results.push(...its);
                return results;
            }
        }
    }

    // Pho Dec 11 (v25): two COMPLETE bets joined by "=" are two bets
    // ("39r5000=34r2500" → 39,93 @5000 + 34,43 @2500). Split only when the
    // left side already carries its amount (a trailing 3+ digit amount, or
    // the အပူးပါ tail below) AND both sides parse to real bets with amounts.
    // "55=5000" (left has no amount) and "60=64=68r1000" (2-digit tails are
    // numbers, never money) keep their old readings below.
    if (convertedLine.includes('=')) {
        const isRealBet = (its) => its.length > 0 && its.every((it) => /^\d{2}$/.test(it.number) && Number(it.amount) > 0);
        for (let idx = convertedLine.indexOf('='); idx !== -1; idx = convertedLine.indexOf('=', idx + 1)) {
            const left = convertedLine.slice(0, idx).trim();
            const right = convertedLine.slice(idx + 1).trim();
            if (!left || !right || /^\d+$/.test(right)) continue;
            if (!/(?:\d{3,}|=50|အပူးထည့်ပါ|အပူးပါ|ပူးပါ|အပူးယူ)$/.test(left)) continue;
            const leftItems = _parseLineRaw(left);
            if (!isRealBet(leftItems)) continue;
            const rightItems = _parseLineRaw(right);
            if (!isRealBet(rightItems)) continue;
            return [...leftItems, ...rightItems];
        }
    }

    // Pho Dec 11 (v25): "Xပါ<amt>အပူးပါ" / "အပူးထည့်ပါ" / "အပူးယူ" = 20 numbers
    // — the အပါ set with the double XX counted TWICE (plain Xပါ stays 19,
    // XX once). Same interleaved order as the plain အပါ expansion, just
    // without the dedup. Must run before splitCombinedFormula, which used
    // to cut this into "Xပါ<amt>" + a second amount-0 set (39 numbers).
    const paPoo = convertedLine.match(/^(\d)\s*(?:အပါ|ပါ)[\s=\-]*(\d{3,}|50)\s*(?:အပူးထည့်ပါ|အပူးပါ|ပူးပါ|အပူးယူ)$/);
    if (paPoo) {
        const d = paPoo[1];
        const amt = parseInt(paPoo[2], 10);
        for (let i = 0; i <= 9; i++) {
            results.push({ number: `${d}${i}`, amount: amt });
            results.push({ number: `${i}${d}`, amount: amt });
        }
        return results;
    }

    // Pho Dec 12: range "50မှ59ထိ1000" = 50-59 (10 numbers);
    // "05မှ95ထိ1000" = 05,15,...,95. One differing digit runs 0-9.
    // A range whose both digits differ does not exist -> invalid.
    // Pho Dec 12 (v28): range + R<amount> = R is only the amount marker,
    // like formula+R ("50မှ59ထိR500" = 50-59 @500, 10 numbers — was
    // green-wrong 4 numbers: 50,05,59,95).
    const rangeM = convertedLine.match(/^(\d{2})\s*မှ\s*(\d{2})\s*ထိ\s*[=\s\-]*[rR]?\s*(\d{3,}|50)$/);
    if (rangeM) {
        const [, a, b] = rangeM;
        const amt = parseInt(rangeM[3], 10);
        if (a[0] === b[0] && a[1] !== b[1]) {
            for (let i = 0; i <= 9; i++) results.push({ number: a[0] + i, amount: amt });
            return results;
        }
        if (a[1] === b[1] && a[0] !== b[0]) {
            for (let i = 0; i <= 9; i++) results.push({ number: i + a[1], amount: amt });
            return results;
        }
        return results; // both digits differ (or identical): no such form
    }

    // Pho Dec 12: "7654ခွေ5000အပူးပါ" = ခွေပူး (perms + doubles, 16 numbers).
    // Must run before splitCombinedFormula, which cut it into pieces (89 numbers).
    const khwePoo = convertedLine.match(/^([\d][\d.,\-\/*]*)\s*(?:အခွေ|ခွေ)\s*[=\s\-]*(\d{3,}|50)\s*(?:အပူးထည့်ပါ|အပူးပါ|ပူးပါ|အပူးယူ)$/);
    if (khwePoo) {
        const uniq = Array.from(new Set(khwePoo[1].replace(/[^\d]/g, '').split('')));
        const amt = parseInt(khwePoo[2], 10);
        if (uniq.length >= 2) {
            for (const x of uniq) for (const y of uniq) {
                if (x !== y) results.push({ number: x + y, amount: amt });
            }
            for (const x of uniq) results.push({ number: x + x, amount: amt });
            return results;
        }
        return results;
    }

    // Pho Dec 12: non-existent forms are INVALID — never silently reinterpret.
    // "56r5000=2000" (complete r-bet = bare amount) does not exist.
    if (/r(?:\d{3,}|50)\s*=\s*\d+$/.test(convertedLine)) return results;
    // "5ပါ5000r2000" / "အပူး5000r2000": အပါ/အပူး have no r-amount form
    // (ထိပ်/နောက် do: "5ထိပ်5000r2000" stays valid via rule 4).
    // v45 (Pho canon: ပါဝါ no အာ, 10 kwet only): every set/symmetric
    // formula + amount + r-amount is RED whole, never r-money dropped
    // (ပါဝါ500r200, နက္ခတ်/ညီအစ်ကို/စုံစုံ/မမ/123ခွေ500r200, 5ဘရိတ်500r200).
    if (/(?:ထိုင်းပါဝါ|ထိုင်းနက္ခတ်|ပါဝါ|နက္ခတ်|ညီအစ်ကို|စုံစုံ|စုံမ|မစုံ|မမ|အခွေပူး|ခွေပူး|အခွေ|ခွေ|စုံကပ်|မကပ်|အပါ|အပတ်|ပါ|ပတ်|အပူး|ပူး|ဘရိတ်|ဘrိတ်|ပွင့်|bk)\s*=?\s*(?:\d{3,}|50)\s*r\s*\d+$/i.test(convertedLine)) return results;
    // v45: single digit / single-digit list = အပါ already both ways, so
    // an r-amount after its straight amount is dropped money -> red
    // (4=5000r2000, 4.0=5000r2000, 4 5000r2000; 4.0@5000 stays canon).
    {
        const paR = convertedLine.match(/^([\d][\d\s,.\-\/*]*?)[=\s]\s*(?:\d{3,}|50)\s*r\s*\d+$/i);
        if (paR && paR[1].split(/[\s,.\-\/*]+/).filter(Boolean).every((t) => t.length === 1)) return results;
    }

    // Pho Dec 12: multiple space-separated bets on one line are independent
    // bets ("39r5000 34r2500", "55 5000 66 3000", "5ထိပ်5000 6နောက်3000").
    // Split only into a full partition where EVERY group is a real bet with
    // amounts >= 100 (2-digit tails stay numbers, so number lists like
    // "75 43 89 57 08 66 r 500" and "55 66 5000" never split). A group
    // starting with a bare digit-set keyword (နောက်400) belongs to the
    // previous group (leading digits apply) — never split there.
    if (convertedLine.includes(' ')) {
        const tokens = convertedLine.split(/\s+/).filter((t) => t.length > 0);
        const bareKwStart = /^(ထိပ်|နောက်|အပါ|ပါ(?!ဝါ)|အပတ်|ပတ်|အခွေ|ခွေ|ဘရိတ်|ပွင့်|စုံကပ်|မကပ်)/;
        if (tokens.length >= 2 && !tokens.slice(1).some((t) => bareKwStart.test(t))) {
            const groupItems = (g) => {
                const its = _parseLineRaw(g);
                return (its.length > 0 && its.every((it) => /^\d{2}$/.test(it.number) && Number(it.amount) >= 100)) ? its : null;
            };
            const memo = new Map();
            const partition = (i) => {
                if (i === tokens.length) return [];
                if (memo.has(i)) return memo.get(i);
                let found = null;
                for (let j = i + 1; j <= tokens.length && !found; j++) {
                    if (i === 0 && j === tokens.length) continue; // whole line: no recursion
                    const its = groupItems(tokens.slice(i, j).join(' '));
                    if (!its) continue;
                    if (j === tokens.length) { if (i > 0) found = [its]; }
                    else {
                        const rest = partition(j);
                        if (rest) found = [its, ...rest];
                    }
                }
                memo.set(i, found);
                return found;
            };
            const groups = partition(0);
            if (groups && groups.length >= 2) {
                for (const g of groups) results.push(...g);
                return results;
            }
        }
    }


    // Pho Dec 14 (v33): trailing 50 after a separator is MONEY (multiple
    // of 50), never a list member ("21.34-50" = 21,34 @50; "12,34,50" and
    // "12/34/50" same — all were red via the amount-less list guard).
    // A non-money tail stays a member ("12.34.56" amount-less, red).
    const list50 = convertedLine.match(/^(\d{2}(?:[\s,.\-\/*=]+\d{2})+?)[\s,.\-\/*=]+50$/);
    if (list50) {
        const nums = list50[1].split(/[\s,.\-\/*=]+/).filter((g) => g.length > 0);
        if (nums.length >= 2) {
            nums.forEach((n) => results.push({ number: n, amount: 50 }));
            return results;
        }
    }

    // Pho Dec 12 (v27): an amount-less number list alone is INVALID —
    // a 2-digit group is a number, never money (amounts are always 3+
    // digits). "90.92.96.46.20.23." must not become 5 numbers @23; it only
    // enters via multi-line continuation (boardLineGroups + parseLine above).
    if (/^[\d\s,.\-\/*]+$/.test(convertedLine)) {
        const listGroups = convertedLine.split(/[\s,.\-\/*]+/).filter((g) => g.length > 0);
        if (listGroups.length >= 3 && listGroups.every((g) => /^\d{2}$/.test(g))) return results;
    }

    // Pho Dec 12: "987.369.150" is 3D numbers, no 2D formula -> INVALID.
    // In a digits+separators line, a 3+ digit group anywhere but the final
    // amount position must not be split into 2-digit numbers.
    if (/^[\d\s,.\-\/*=]+$/.test(convertedLine)) {
        const groups = convertedLine.split(/[\s,.\-\/*=]+/).filter((g) => g.length > 0);
        if (groups.slice(0, -1).some((g) => g.length >= 3)) return results;
    }

    // Pho Dec 11 (v25): "<formula><straightAmt>=<reverseAmt>" — formula
    // numbers @straightAmt + digit-swapped numbers @reverseAmt, same order
    // ("5ထိပ်3500=1500" → 50–59 @3500 + 05,15,…,95 @1500;
    // "0*3*4*ထိပ်2000=1000" → ထိပ်{0,3,4} 30 @2000 + reverse 30 @1000).
    // Right side is a BARE amount — distinct from the two-bet "=" split
    // above, where the right side is a full bet. Formula keyword required
    // (so "55=5000" is untouched), no "=" inside the formula part, and
    // combined-formula lines keep their old path.
    const srM = convertedLine.match(/^(.+?[^\d])(\d{3,}|50)\s*=\s*(\d{3,}|50)$/);
    if (srM && !srM[1].includes('=')
        && /(ထိပ်|နောက်|အပါ|ပါ|ပတ်|ခွေ|ပူး|ဘရိတ်|ဘrိတ်|rိတ်|ပွင့်|ပါဝါ|နက္ခတ်|စုံစုံ|မမ|စုံမ|မစုံ|စုံကပ်|မကပ်|ညီအစ်ကို|bk)/i.test(srM[1])
        && splitCombinedFormula(convertedLine).length === 1) {
        const straight = expandFormula(srM[1].trim());
        if (straight.length > 0 && straight.every((n) => /^\d{2}$/.test(n))) {
            const straightAmt = parseInt(srM[2], 10);
            const reverseAmt = parseInt(srM[3], 10);
            straight.forEach((n) => results.push({ number: n, amount: straightAmt }));
            straight.forEach((n) => results.push({ number: n[1] + n[0], amount: reverseAmt }));
            return results;
        }
    }

    // Handle combined formulas: "5ထိပ်400နောက်100" → parse each part separately
    // (Nov 6 v24: runs AFTER the "/" split above, so slash-separated segments are never re-cut here.)
    const cParts = splitCombinedFormula(convertedLine);
    if (cParts.length > 1) {
        // Batch fix (Nov 3, FIX A, combined path): same inheritance as the
        // "/" branch — a part without its own amount inherits the line's
        // trailing amount. (Slash lines were already handled above, so this
        // covers the no-slash combined case.)
        // Parts that already have amounts are never touched.
        const lineAmtM = convertMyanmarNumbers(convertedLine).match(/(\d+)\s*$/);
        const lineAmt = lineAmtM ? parseInt(lineAmtM[1], 10) : 0;
        for (const part of cParts) {
            const sub = _parseLineRaw(part);
            if (sub.length === 0) return []; // v45: dropped part = red whole
            if (lineAmt > 0) {
                sub.forEach((it) => { if (Number(it.amount) === 0) it.amount = lineAmt; });
            }
            results.push(...sub);
        }
        return results;
    }

    // v218.3: / and , as amount separators (12/500 -> 12=500, 12,500 -> 12=500)
    convertedLine = convertedLine.replace(/^(.+?)[/,](\d{3,})$/, '$1=$2');
    // Pho: "=" between digits and formula keyword = space (e.g. "567=ပါ" → "567 ပါ")
    // Only when = is followed by non-digit (formula keyword, not amount)
    convertedLine = convertedLine.replace(/=\s*(?=[^\d\s])/g, ' ');

    const pushNums = (nums, amt) => {
        nums.forEach((n) => results.push({ number: n, amount: amt }));
    };
    const pushWithReverse = (nums, mainAmt, rAmt) => {
        nums.forEach((numStr) => {
            results.push({ number: numStr, amount: mainAmt });
            if (numStr.length === 2) {
                const revNum = numStr[1] + numStr[0];
                // Pho Dec 12 (customer-reported): duplicates are NEVER merged.
                // A reverse that already appears in the written list is a
                // separate bet ("75 43 89 57 08 66 အာ 500" = 11 numbers, not 9;
                // "56=78=90=65=r5000" = 8, not 6). Only a double's own reverse
                // (66 -> 66) is not re-added. Bare single digit + r/@ never
                // reaches here (အပါ set via isBareDigit), so no contains-set
                // doubling. (Supersedes Nov 3 FIX B dedup.)
                if (revNum !== numStr) results.push({ number: revNum, amount: rAmt });
            }
        });
    };
    // Pho Oct 21: a BARE single digit + (အာ/r/R/@) means အပါ — the 19-number
    // contains-set, exactly like 1ပါ (a single digit has no reverse).
    // Two-digit operands keep the reverse meaning (12အာ = 12 + 21).
    const isBareDigit = (t) => /^\d$/.test((t || '').trim());
    // Pho Dec 21 (v44): separated single-digit list + @/r = အပါ sets already
    // both ways (4.0@5000 = 4ပါ0ပါ 38), never reverse-doubled.
    const isSingleDigitList = (t) => { const x=(t||'').trim(); return /^[\d\s,.\-\/*]+$/.test(x) && x.split(/[\s,.\-\/*]+/).filter(Boolean).every((v)=>v.length===1); };
    const isPaOperand = (t) => isBareDigit(t) || isSingleDigitList(t);
    // Pho Dec 21 (v46): a trailing 2-digit 50 in a plain pair list is the
    // pair 50, never the straight amount (38-23-20-69-40-50r500 = 12/6,000;
    // was 10/2,750 reading 50 as straight money). Explicit amount markers
    // after the list keep money meaning (38-23-50=50r500 = 6/1,650).
    const isPlainPairList = (t) => { const x=(t||'').trim(); return /^[\d\s,.\-\/*_~:]+$/.test(x) && x.split(/[\s,.\-\/*_~:]+/).filter(Boolean).every((v)=>v.length===2); };

    // 1) "formula=mainAmt r rAmt"  e.g. "12=500r200"
    // Pho Oct 27 (v18): main amount MUST be 3+ digits (bets are 100/150/250+;
    // 50/20/10 never bet) — a 2-digit tail stays a number ("60=64=68r1000"
    // → 6 @1000 via rule 5, not mains @68). Falls through to rule 5.
    let m = convertedLine.match(/^(.+?)\s*=\s*(\d{3,}|50)\s*[rR]\s*(\d+)$/);
    if (m) {
        const expanded = expandFormula(m[1].trim());
        if (expanded.length > 0) {
            if (m[2] === '50' && isPlainPairList(m[1]) && !/(?:^|[\s,.\-\/*_~:])50$/.test(m[1].trim())) pushWithReverse([...expanded, '50'], parseInt(m[3], 10), parseInt(m[3], 10));
            else if (isPaOperand(m[1])) pushNums(expanded, parseInt(m[2], 10));
            else pushWithReverse(expanded, parseInt(m[2], 10), parseInt(m[3], 10));
            return results;
        }
    }

    // 2) "formula=amt" with optional trailing r  e.g. "12=500", "12r=500"
    // Pho Dec 12 (v27): the right side must be a BARE amount. "63=60r1000"
    // is a two-number list with r amount (63,36,60,06 @1000, rule 5) —
    // stripping non-digits here read it as 63 @601000 (green-but-wrong,
    // also inside "30r2500=63=60r1000" = two bets, 6 numbers / 9,000).
    const parts = convertedLine.split(/=/);
    if (parts.length === 2 && /^\s*\d+\s*$/.test(parts[1])) {
        let leftPart = parts[0].trim();
        const mainAmt = parseInt(parts[1].replace(/[^\d]/g, ''), 10);
        const hasR = leftPart.toLowerCase().endsWith('r');
        if (hasR) leftPart = leftPart.slice(0, -1).trim();
        const exp = expandFormula(leftPart);
        if (exp.length > 0 && !isNaN(mainAmt) && mainAmt > 0) {
            if (hasR && !isPaOperand(leftPart)) pushWithReverse(exp, mainAmt, mainAmt);
            else pushNums(exp, mainAmt);
            return results;
        }
    }

    // 3) "numbers amount r reverseAmount"  e.g. "12,13,14 500r100"
    // Pho Oct 27 (v18): main amount MUST be 3+ digits (bets are 100/150/250+;
    // 50/20/10 never bet) — a 2-digit tail stays a number ("20 24 27 47 70
    // 40R 2000" → 12 @2000 via rule 6, not mains @40). Falls through to rule 6.
    m = convertedLine.match(/^(.+?)\s+(\d{3,}|50)\s*[rR]\s*(\d+)$/);
    if (m) {
        const exp = expandFormula(m[1].trim());
        const mainAmt = parseInt(m[2], 10);
        const rAmt = parseInt(m[3], 10);
        if (exp.length > 0 && mainAmt > 0) {
            if (m[2] === '50' && isPlainPairList(m[1]) && !/(?:^|[\s,.\-\/*_~:])50$/.test(m[1].trim())) pushWithReverse([...exp, '50'], rAmt, rAmt);
            else if (isPaOperand(m[1])) pushNums(exp, mainAmt);
            else pushWithReverse(exp, mainAmt, rAmt);
            return results;
        }
    }

    // 4) jammed "formulaAmt r reverseAmt"  e.g. "6ထိပ်7000r3000"
    // Pho Oct 27 (v18): main amount MUST be 3+ digits — a 2-digit tail stays
    // a number ("60=64=68r1000" → 6 @1000 via rule 5, not mains @68).
    // Pho Oct 26 Fix 1: allow a separator between the cover and its main amount
    // ("35-ထိပ်-750r250" → cover @750 + swapped @250). The separator form only
    // applies to cover formulas (ထိပ်/နောက်); other formulas keep the old path
    // (e.g. "123ခွေ-500r300" still gives 6 @300 via rule 5).
    m = convertedLine.match(/^(.+?[^0-9\s,.\-\/])([\s,\-\/]*)(\d{3,}|50)[rR](\d{2,})$/);
    if (m) {
        const formulaPart = m[1].trim();
        const seps = m[2];
        const mainAmt = parseInt(m[3], 10);
        const rAmt = parseInt(m[4], 10);
        const isCover = /ထိပ်|နောက်/.test(formulaPart);
        if (!(seps && !isCover)) {
            const exp = expandFormula(formulaPart);
            const revExp = expandReverseFormula(formulaPart);
            if (exp.length > 0 && mainAmt > 0) {
                pushNums(exp, mainAmt);
                pushNums(revExp, rAmt);
                return results;
            }
        }
    }

    // 5) r as amount separator  e.g. "12r500", "4-5-6r1000"
    m = convertedLine.match(/^(.+?)[rR](\d+)$/);
    if (m) {
        const formulaPart = m[1].trim();
        const amt = parseInt(m[2], 10);
        const exp = expandFormula(formulaPart);
        // Pho Dec 12 (v27): formula + R<amount> = R is ONLY the amount
        // marker ("1ဘရိတ်=R500" = 10 @500, "2ဘရိတ်R500" = 10 @500 — the
        // set already includes both orders, never reverse-doubled). The
        // keyword test must catch every formula keyword, incl. မမ/မကပ်/
        // ပွင့် and ဘရိတ်/ဘရ် after _normR mangles ရ -> r ("ဘrိတ်"/"ဘr်",
        // caught by bare ဘ). Plain number lists keep the reverse meaning
        // ("54r5000" = 54+45). Straight+reverse amounts are rule 4, untouched
        // ("5ထိပ်5000r2000" = 20).
        const isPlainNums = !/ထိပ်|နောက်|ပတ်|ပါ|ဘရိတ်|ရိတ်|ပွင့်|ဘ|ခွေ|ပူး|ပါဝါ|နက္ခတ်|စုံ|မမ|မကပ်|ညီအစ်ကို|bk/i.test(formulaPart);
        if (exp.length > 0 && amt > 0) {
            if (isPlainNums && !isPaOperand(formulaPart)) {
                // Pho Oct 26 Fix 2 (v17: extended to 5+ digit groups):
                // a trailing 3+ digit group before r is the main amount
                // ("10-30-50-17-37-57-1500r500" → mains @1500 + reverses @500;
                // "76-20000r15000" → 76 @20000 + 67 @15000).
                // A 2-digit tail stays a number ("12-34r500" unchanged).
                const peel = formulaPart.match(/^(.*)[\s,\-\/\*]+(\d{3,}|50)$/);
                if (peel && peel[1].trim() && !(peel[2] === '50' && isPlainPairList(peel[1]))) {
                    const mains = expandFormula(peel[1].trim());
                    const mainAmt = parseInt(peel[2], 10);
                    if (mains.length > 0) {
                        pushWithReverse(mains, mainAmt, amt);
                        return results;
                    }
                }
                // Pho Oct 27 (v17) + Dec 15 (v34): a separator-free digit run
                // (3+ digits, ANY parity) + r/@/အာ = ခွေ perms, no doubles
                // ("16907r1000" → 20; "427053r3000" → 30 / 90,000, Pho Dec 15:
                // "အခုဟာကခွေ"). Pair reverse must separate the pairs
                // ("42.70.53r3000" → 6) — a run with an internal separator is
                // never one digit string — and a straight+reverse amount form
                // ("427053=3000r1000") never reaches here (peel above).
                const core = formulaPart.replace(/^[\s,\-\/\.\*]+|[\s,\-\/\.\*]+$/g, '');
                if (/^\d{3,}$/.test(core)) {
                    const uniq = Array.from(new Set(core.split('')));
                    const perms = [];
                    for (let i = 0; i < uniq.length; i++) {
                        for (let j = 0; j < uniq.length; j++) {
                            if (i !== j) perms.push(uniq[i] + uniq[j]);
                        }
                    }
                    pushNums(perms, amt);
                    return results;
                }
                pushWithReverse(exp, amt, amt);
            }
            else pushNums(exp, amt);
            return results;
        }
    }

    // 6) "formula r amount" with space  e.g. "12r 500"
    m = convertedLine.match(/^(.*?[\d]+[rR])\s*(\d+)$/i);
    if (m) {
        let leftPart = m[1].trim();
        const amt = parseInt(m[2], 10);
        const hasR = leftPart.toLowerCase().endsWith('r');
        if (hasR) leftPart = leftPart.slice(0, -1).trim();
        const exp = expandFormula(leftPart);
        if (exp.length > 0 && !isNaN(amt) && amt > 0) {
            if (hasR && !isPaOperand(leftPart)) pushWithReverse(exp, amt, amt);
            else pushNums(exp, amt);
            return results;
        }
    }

    // 7) space-separated "formula amount"  e.g. "12 500", "6ထိပ် 1000"
    m = convertedLine.match(/^(.*?)\s+(\d+)$/);
    if (m) {
        const exp = expandFormula(m[1].trim());
        const amt = parseInt(m[2], 10);
        if (exp.length > 0 && !isNaN(amt) && amt > 0) {
            pushNums(exp, amt);
            return results;
        }
    }

    // 8) jammed "formulaAmount"  e.g. "12500" (formula "12" + amount 500)
    //    Only when stripping trailing digits leaves a non-empty formula.
    m = convertedLine.match(/^(.*[^\d])(\d{2,})$/);
    if (m) {
        const exp = expandFormula(m[1].trim());
        const amt = parseInt(m[2], 10);
        if (exp.length > 0 && !isNaN(amt) && amt > 0) {
            pushNums(exp, amt);
            return results;
        }
    }

    // 9) plain formula / number list without amount (amount = 0; caller decides default)
    const exp = expandFormula(convertedLine);
    if (exp.length > 0) {
        // Avoid treating a bare amount-like line as numbers:
        // if the whole line is just digits and expandFormula echoed it back,
        // require at least a 2-digit number shape.
        const allNumLike = exp.every((n) => /^\d{1,3}$/.test(n));
        if (allNumLike) pushNums(exp, 0);
    }
    return results;
}

/**
 * Group physical board lines into logical lines (Pho Dec 12, v27).
 * A bare "R. 100" line belongs to the previous line (its reverse amount);
 * an amount-less number list ("90.92.96.46.20.23.") continues into the
 * next line when that line carries numbers + an R amount ("70. R. 250").
 * Blank lines break groups. Returns [{ text, lineIdxs }] where text joins
 * the physical lines with '\n' (parseLine understands the joined form)
 * and lineIdxs are the original 0-based line indexes.
 */
// Pho Dec 14 (v31): ပူးပါ = အပူးပါ (alias above). Guard: any line whose
// expansion contains an @0 (or negative) amount item is INVALID whole —
// green-but-wrong protection, never silently drop the @0 tail.

/** Pho Dec 17 23:41 (parser v39): a single digit inside a SEPARATED pair
 * list is a typo (a missing digit), NOT အပါ — "9.63.95=5500" and
 * "8.90.87=500" were green-but-wrong (9အပါ + 63 + 95). The whole line is
 * RED, never entered, never guessed. Legit single digits stay green:
 * digit-set formulas (9အပါ500, 5p500, 2/3/4ပါ3000, 5ထိပ်500, 5နောက်500,
 * 2-7-4-10-bk-1000, 6.4.5ထိပ်1000, 90.5နောက်500), a lone single-digit bet
 * (8@1000, 9=500, 9=50, slash/star/space-separated complete bets), and a
 * bare all-single list with no pair token (9.6=500, 2/3/4=3000).
 * Method: tokenize the normalized line into number runs ("segments")
 * bounded by formula keywords / r-markers / complete-bet amounts; a
 * segment holding BOTH a 1-digit token and a 2-digit pair token is bad,
 * unless the segment is a digit set before a digit-set keyword
 * (ထိပ်/နောက်/ပါ/ဘရိတ်/bk/ပွင့်/ခွေ/စုံကပ်/မကပ်) or the 2-digit token is
 * the segment's final amount (9=50). Amounts of 3+ digits close a bet
 * only across an entry separator (/ * = space), so dot/dash/comma lists
 * stay one segment; a 2-digit amount closes a bet across / or * when it
 * was not itself slash-separated (45=50/9=50 green, 9/50/63/500 red). */
function _hasSeparatedSingleDigitPair(line) {
    let s = applyCustomRules((line || '').trim());
    if (!s) return false;
    s = s.replace(/အရှေ့/g, 'ထိပ်').replace(/ရှေ့/g, 'ထိပ်')
        .replace(/အနောက်/g, 'နောက်').replace(/အပိတ်/g, 'နောက်').replace(/ပိတ်/g, 'နောက်')
        .replace(/(?:နတ်ခတ်|နက်ခတ်|နတ်ခက်|နက်ခ|နခက်)/g, 'နက္ခတ်')
        .replace(/ညီကို/g, 'ညီအစ်ကို').replace(/ပါတ်/g, 'ပါ').replace(/ပွင့်/g, 'ပွင့်').replace(/ဘရ်/g, 'ဘရိတ်');
    s = _normWordAmounts(_normKhwe(convertMyanmarNumbers(s)));
    s = s.replace(/ဘူဘရိတ်/g, '0ဘရိတ်');
    s = s.replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*ပါ/g, 'ခွေပူး');
    // v37 aliases, same shapes as _parseLineRaw: N=နက္ခတ်, p/P=ပါ, B/b=ဘရိတ်
    s = s.replace(/ထိုင်း\s*[nN](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, 'ထိုင်းနက္ခတ်')
        .replace(/(^|[\s\/*=\-])([nN])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1နက္ခတ်')
        .replace(/([\d][\d\s,\.\-\/*]*?)\s*[pP](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ပါ')
        .replace(/([\d][\d\s,\.\-\/*]*?)[\s\-]*[bB](?![kK])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ဘရိတ်');
    s = stripThousandSeparators(s); // Agent Offline copy-output amounts (55 5,000)
    const digitKw = ['ထိပ်', 'နောက်', 'အပတ်', 'ပတ်', 'အပါ', 'ပါ', 'ဘရိတ်', 'ပွင့်',
        'အခွေပူး', 'ခွေပူး', 'အခွေ', 'ခွေ', 'စုံကပ်', 'မကပ်'];
    const setKw = ['ထိုင်းနက္ခတ်', 'ထိုင်းပါဝါ', 'အပူးထည့်ပါ', 'အပူးပါ', 'ပူးပါ',
        'အပူးယူ', 'ညီအစ်ကို', 'နက္ခတ်', 'အပူးစုံ', 'ပူးစုံ', 'အပူး', 'ပူး', 'ပါဝါ', 'စုံစုံ', 'စုံမ', 'မစုံ', 'မမ'];
    const otherKw = ['ဒဲ့', 'ကွက်', 'မှ', 'ထိ'];
    const allKw = [...digitKw, ...setKw, ...otherKw].sort((a, b) => b.length - a.length);
    const toks = [];
    let sep = '';
    let i = 0;
    while (i < s.length) {
        const ch = s[i];
        if (/\d/.test(ch)) {
            let j = i;
            while (j < s.length && /\d/.test(s[j])) j++;
            toks.push({ type: 'num', text: s.slice(i, j), sepBefore: sep });
            sep = ''; i = j;
        } else if (/[\u1000-\u109f]/.test(ch)) {
            const kw = allKw.find((k) => s.startsWith(k, i));
            if (kw) {
                toks.push({ type: digitKw.includes(kw) ? 'digitKw' : 'kw', text: kw, sepBefore: sep });
                sep = ''; i += kw.length;
            } else if (s.startsWith('အာ', i)) {
                toks.push({ type: 'marker', text: 'အာ', sepBefore: sep });
                sep = ''; i += 2;
            } else if (ch === 'ရ') {
                toks.push({ type: 'marker', text: 'ရ', sepBefore: sep });
                sep = ''; i += 1;
            } else {
                let j = i;
                while (j < s.length && /[\u1000-\u109f]/.test(s[j])) j++;
                toks.push({ type: 'other', text: s.slice(i, j), sepBefore: sep });
                sep = ''; i = j;
            }
        } else if (/[A-Za-z]/.test(ch)) {
            let j = i;
            while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
            const w = s.slice(i, j);
            const type = /^bk$/i.test(w) ? 'digitKw' : (/^[rRdD]$/.test(w) ? 'marker' : 'other');
            toks.push({ type, text: w, sepBefore: sep });
            sep = ''; i = j;
        } else if (ch === '@' || ch === '®') {
            toks.push({ type: 'marker', text: ch, sepBefore: sep });
            sep = ''; i += 1;
        } else {
            sep += ch; i += 1;
        }
    }
    const segBad = (nums, terminator) => {
        if (!nums.length || terminator === 'digitKw') return false;
        let eff = nums;
        // Final 2-digit token is the amount (9=50), not a pair member —
        // only at line end or where it closed the bet across / or *.
        if ((terminator === 'end' || terminator === 'amount')
            && nums.length >= 2 && nums[nums.length - 1].length === 2) {
            eff = nums.slice(0, -1);
        }
        return eff.some((t) => t.length === 1) && eff.some((t) => t.length === 2);
    };
    let seg = [];
    for (let k = 0; k < toks.length; k++) {
        const tok = toks[k];
        if (tok.type !== 'num') {
            if (segBad(seg, tok.type)) return true;
            seg = [];
            continue;
        }
        seg.push(tok.text);
        const next = toks[k + 1];
        const sepAfter = next ? next.sepBefore : '';
        if (tok.text.length >= 3 && (!next || next.type === 'num' || next.type === 'other')
            && (!next || next.type === 'other' || /[\s\/*=]/.test(sepAfter))) {
            // 3+ digit amount closes a complete bet across an entry
            // separator; before a keyword/marker it is a digit run
            // (123ခွေ, 427053r) and dot/dash/comma lists stay one segment.
            if (segBad(seg, 'amount')) return true;
            seg = [];
        } else if (tok.text.length === 2 && seg.length >= 2 && next && next.type === 'num'
            && !/[\/*]/.test(tok.sepBefore)
            && (/=/.test(tok.sepBefore)
                // v45: 4.45/5000 / 4-45/5000 — the pair is a list member
                // and /5000 is the list amount, never 45-as-amount closing
                // the bet. A 2-digit amount closes across / or * only when
                // a new bet (not a bare amount) follows and the amount was
                // not dot/comma-joined to the list.
                || (/[\/*]/.test(sepAfter) && !/[.,]/.test(tok.sepBefore) && next.text.length <= 2))) {
            // 2-digit amount closing a bet across / or * (45=50/9=50).
            if (segBad(seg, 'amount')) return true;
            seg = [];
        }
    }
    return segBad(seg, 'end');
}


/** Pho Dec 17 23:50-52 (parser v40): strict whitelist — a form Pho has
 * not taught is RED whole line, never green-but-wrong. Families closed:
 * chained bare amounts (69=5800=9600=6800=9600 was 4/34,600), amount
 * not a multiple of 50 / under 50 (56=67=78, 45=123), all-single-digit
 * separated list with no formula word (9.6=500, 2/3/4=3000 — single
 * digit is a typo, not အပါ; lone 9=500 / 8@2500 kept), unknown word
 * anywhere (အပူးxyz500, 45ထိပ်xyz500, နက္ခတ်xyz500), bare digit-needing
 * formula with no digit (ထိပ်500, ခွေ500 defaults), set formula after a
 * pair (45ပါဝါ500, 45ပူး500), double/trailing reverse markers
 * (45@@500, 45rr500, 45=500@, 45r500r200, 45@500@200), trailing-r then
 * =amount (45 5000r=2000). Known canon kept: 21*29=3000=1000,
 * 45=500r200, 45=500=600 (straight+reverse), 39r5000=34r2500,
 * 55-35000/2-7-Bk-500, slips 325/310,150. */
function _hasUnknownForm(line, items) {
    let s = applyCustomRules((line || '').trim());
    if (!s) return false;
    s = convertMyanmarNumbers(s);
    // v45: jammed word-amount combos other than သောင်း+ထောင် sum are
    // untaught (1သောင်း5000, 5ထောင်1သောင်း, 1သောင်း1သောင်း) -> red.
    if (/(?:ထောင်\s*\d+\s*(?:သောင်း|ထောင်)|သောင်း\s*\d+\s*သောင်း|သောင်း\d{3,}(?!\d)|ထောင်\d{3,}(?!\d))/.test(s)) return true;
    s = _normWordAmounts(_normKhwe(s));
    // aliases -> canonical keywords (same shapes as _parseLineRaw)
    s = s.replace(/အရှေ့/g, 'ထိပ်').replace(/ရှေ့/g, 'ထိပ်')
        .replace(/အနောက်/g, 'နောက်').replace(/အပိတ်/g, 'နောက်').replace(/ပိတ်/g, 'နောက်')
        .replace(/(?:နတ်ခတ်|နက်ခတ်|နတ်ခက်|နက်ခ|နခက်)/g, 'နက္ခတ်')
        .replace(/ညီကို/g, 'ညီအစ်ကို').replace(/ပါတ်/g, 'ပါ').replace(/ပွင့်/g, 'ပွင့်').replace(/ဘရ်/g, 'ဘရိတ်')
        .replace(/ဘူဘရိတ်/g, '0ဘရိတ်');
    s = _normSpaceFormula(s); // v48
    s = s.replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*မပါ/g, 'ခွေ')
        .replace(/(?:အခွေ|ခွေ)\s*(?:အပူး|ပူး)\s*ပါ/g, 'ခွေပူး');
    s = s.replace(/ထိုင်း\s*[nN](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, 'ထိုင်းနက္ခတ်')
        .replace(/(^|[\s\/*=\-])([nN])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1နက္ခတ်')
        .replace(/([\d][\d\s,\.\-\/*]*?)\s*[pP](?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ပါ')
        .replace(/([\d][\d\s,\.\-\/*]*?)[\s\-]*[bB](?![kK])(?=[\s=\-]*(?:\d{3,}|50)(?:$|[\s\/*]))/g, '$1ဘရိတ်');
    const KW = ['ထိုင်းနက္ခတ်', 'ထိုင်းပါဝါ', 'အပူးထည့်ပါ', 'အပူးပါ', 'ပူးပါ', 'အပူးယူ',
        'ညီအစ်ကို', 'နက္ခတ်', 'အပူးစုံ', 'ပူးစုံ', 'အပူး', 'ပူး', 'ပါဝါ', 'စုံစုံ', 'စုံမ', 'မစုံ', 'မမ',
        'ထိပ်', 'နောက်', 'အပတ်', 'ပတ်', 'အပါ', 'ပါ', 'ဘရိတ်', 'ပွင့်',
        'အခွေပူး', 'ခွေပူး', 'အခွေ', 'ခွေ', 'စုံကပ်', 'မကပ်', 'အကုန်', 'အားလုံး', 'ဒဲ့', 'ကွက်', 'မှ', 'ထိ', 'စီ', 'အာ'];
    // unknown word anywhere (Latin or Myanmar) -> red
    let t = s;
    for (const k of KW) t = t.split(k).join(' ');
    t = t.replace(/\ball\b/gi, ' ').replace(/\bbk\b/gi, ' ').replace(/(\d)bk/gi, '$1 ').replace(/[rRdD](?=[\s=\-\.]*(?:\d|$))/g, ' ')
        .replace(/(^|[\s\/*=\-])[rRdD](?=[\s=\-]*\d)/g, '$1 ');
    if (/[A-Za-z\u1000-\u109f]/.test(t)) return true;
    // double reverse marker / trailing @ or အာ (trailing r is canon)
    if (/(?:[rR@®]|အာ)\s*(?:[rR@®]|အာ)/.test(s)) return true;
    if (/(?:@|®)\s*$/.test(s.trim())) return true;
    // marker-amount-marker-amount in one segment (45r500r200, 45@500@200)
    for (const seg of s.split(/[\/=\s*]/)) {
        const marks = seg.match(/(?:[rR@®]|အာ)\s*(?:\d{3,}|50)(?!\d)/g) || [];
        if (marks.length >= 2) return true;
        if (/(?:^|[\s\-])(?:[rR@®]|အာ)\s*(?:\d{3,}|50)\s+(?:[rR@®]|အာ)/.test(seg)) return true;
    }
    // trailing-r amount then =amount (45 5000r=2000)
    if (/\d\s*(?:[rR]|အာ)\s*=\s*(?:\d{3,}|50)\b/.test(s)) return true;
    // chained bare amounts: 3+ consecutive amount tokens across =
    const eqToks = s.split('=').map((x) => x.trim());
    let run = 0;
    for (const tok of eqToks) {
        if (/^(?:\d{3,}|50)$/.test(tok)) { run++; if (run >= 3) return true; }
        else run = 0;
    }
    // all-single-digit separated list, no formula word (9.6=500, 2/3/4=3000)
    if (!KW.some((k) => s.includes(k)) && !/bk/i.test(s) && !/[@®rR]/.test(s)) {
        const nums = s.split(/[\s.,\-\/*=:@®~_'"]+|\[|\]|\(|\)|\{|\}/).filter((x) => /^\d+$/.test(x));
        const singles = nums.filter((x) => x.length === 1);
        if (singles.length >= 2 && !nums.some((x) => x.length === 2)) return true;
    }
    if (eqToks.length >= 3 && eqToks.every((x) => /^\d{2}$/.test(x))) return true;
    // amount-like tokens chained in a pair list (98.9800 7600 6500):
    // 3+ consecutive 3+-digit tokens, separators only between -> RED
    if (/(?:^|[^\d])\d{3,}[\s.,\-\/*=:@~_'\"()\{\}\[\]]+\d{3,}[\s.,\-\/*=:@~_'\"()\{\}\[\]]+\d{3,}(?![\d])/.test(s)) return true;
    // bare digit-needing formula at line start (ထိပ်500, ခွေ500 defaults)
    if (/^\s*(?:ထိပ်|နောက်|အပါ|ပါ(?!ဝါ)|အပတ်|ပတ်|ဘရိတ်|ပွင့်|အခွေပူး|ခွေပူး|အခွေ|ခွေ|စုံကပ်|မကပ်)(?=[\s=\-]*(?:\d{3,}|50)\b)/.test(s)) return true;
    // set formula right after a pair (45ပါဝါ500, 45ပူး500, 45နက္ခတ်500)
    // v45: any leading digit jammed before a set formula is dropped
    // (5ပါဝါ500, 5နက္ခတ်500, 45ထိုင်းပါဝါ500); separated list / pair
    // before ပူး likewise (4.5ပူး500), single digit + ပူး stays (5ပူး=55).
    if (/\d(?:ထိုင်းပါဝါ|ထိုင်းနက္ခတ်|ပါဝါ|နက္ခတ်|ညီအစ်ကို|စုံစုံ|စုံမ|မစုံ|မမ)/.test(s)) return true;
    if (/(?:^|[\s\/\*=\-])(?:\d{2}|\d(?:[\s,.\-\/*]+\d)+)\s*(?:အပူး|ပူး)(?!ပါ|ယူ|ထည့်)/.test(s)) return true;
    // ---- v45 audit whitelist (Pho Dec 21): dropped/invented = red ----
    const SETKW = '(?:ထိုင်းနက္ခတ်|ထိုင်းပါဝါ|ညီအစ်ကို|နက္ခတ်|အပူး|ပါဝါ|စုံစုံ|စုံမ|မစုံ|မမ)';
    const DIGKW = '(?:ထိပ်|နောက်|အခွေပူး|ခွေပူး|အခွေ|ခွေ|စုံကပ်|မကပ်|အပတ်|ပတ်|အပါ|ပါ(?!ဝါ)|ဘရိတ်|ပွင့်|bk)';
    const sNoSuffix = s.replace(/အပူးထည့်ပါ|အပူးပါ|ပူးပါ|အပူးယူ/g, ' ');
    // All amount is direct only, money-guarded (All 500r200 / All 5 / All 0 red)
    if (/(?:\ball\b|အကုန်|အားလုံး)/i.test(s)) {
        const am = s.trim().match(/(?:^|[\s.]+)(?:all|အကုန်|အားလုံး)\s*(?:ဒဲ့\s*)?(\d{3,}|50)\s*(?:စီ)?[\s.]*$/i);
        if (!am || parseInt(am[1], 10) % 50 !== 0) return true;
    }
    // Range only in canon shape (50မှ59ထိ1000 / R500 marker); 50မှ59 500,
    // 50မှ59ထိ500r200, 150မှ159ထိ500, amount not multiple of 50 -> red.
    if (/မှ/.test(s) || /ထိ(?!ပ်|ုင်)/.test(s)) {
        let rangeOk = true;
        const rest = s.replace(/(?:^|[\s\/\*=\-])\d{2}\s*မှ\s*\d{2}\s*ထိ\s*[=\s\-]*[rR]?\s*(\d{3,}|50)(?=$|[\s\/\*])/g,
            (m0, amt) => { if (parseInt(amt, 10) % 50 !== 0) rangeOk = false; return ' '; });
        if (!rangeOk || /မှ/.test(rest) || /ထိ(?!ပ်|ုင်)/.test(rest)) return true;
    }
    // formula=money=money first amount dropped (5ထိပ်=500=200, အပူး=500=200)
    if (new RegExp('(?:' + SETKW + '|' + DIGKW + '|ပူး)[\\s=\\-]*=\\s*(?:\\d{3,}|50)\\s*=\\s*(?:\\d{3,}|50)', 'i').test(sNoSuffix)) return true;
    // =money=money r-money invent (45=500=600r100)
    if (/=\s*(?:\d{3,}|50)\s*=\s*(?:\d{3,}|50)\s*(?:[rR@®]|အာ)\s*\d+/.test(s)) return true;
    // Jammed set pairs / doubled set (စုံစုံ500မမ300, ပါဝါပါဝါ500,
    // စုံစုံစုံစုံ500): two set keywords in one unseparated segment -> red.
    // Space / slash / star / = separated set bets stay canon.
    for (const seg of sNoSuffix.split(/[\s\/\*=\n]+/)) {
        const hits = seg.match(new RegExp(SETKW, 'gi')) || [];
        if (hits.length >= 2) return true;
    }
    // Jammed formula+amount+set and set+amount+(digit+)digit-formula:
    // first bet dropped/invented (5ထိပ်500စုံစုံ300, စုံစုံ5005ထိပ်300).
    if (new RegExp(DIGKW + '(?:\\d{3,}|50)' + SETKW, 'i').test(sNoSuffix)) return true;
    if (new RegExp(SETKW + '(?:\\d{3,}|50)(?:\\d+' + DIGKW + '|' + DIGKW + ')', 'i').test(sNoSuffix)) return true;
    // Digit run between keywords that is not money = amount+next digits
    // jammed (5ထိပ်5006နောက်300, 123ခွေ500456ခွေ300); canon combined
    // amounts are multiples of 50 (5ထိပ်400နောက်100 stays).
    for (const m of sNoSuffix.matchAll(new RegExp('(?:' + DIGKW + '|' + SETKW + ')(\\d{3,})(?=(?:' + DIGKW + '|' + SETKW + '))', 'gi'))) {
        if (parseInt(m[1], 10) % 50 !== 0) return true;
    }
    // Digitless digit-formula segment after an entry separator invents
    // a default digit (12=500/နောက်300, 45=500 နောက်300, စုံစုံ500/နောက်300);
    // bare continuation after a digit formula group stays canon
    // (8,6,9ထိပ်600/နောက်400).
    {
        const segs = s.split(/[\s\/\*]+/).filter((x) => x.length > 0);
        for (let i = 1; i < segs.length; i++) {
            if (new RegExp('^' + DIGKW, 'i').test(segs[i])) {
                const prev = segs[i - 1];
                if (!(/^\d/.test(prev) && new RegExp(DIGKW, 'i').test(prev))) return true;
            }
        }
    }
    // Jammed digitless formula after a plain pair amount (45=500နောက်300)
    if (new RegExp('(?:^|[\\s\\/*])\\d{2}\\s*=\\s*(?:\\d{3,}|50)\\s*=?\\s*' + DIGKW, 'i').test(s)) return true;
    // Digit token(s) space set formula: digits dropped (45 ပါဝါ500,
    // 45.46 စုံစုံ500) -> red. A complete bet before it (45=500 ပါဝါ300) stays.
    if (new RegExp('(?:^|[\\s\\/*])[\\d][\\d,.\\-]*\\s+' + SETKW, 'i').test(sNoSuffix)) return true;
    // Trailing bare money after a complete bet (45@5000 2000, အပူး500 2000)
    // and amount-first plain pair invent (5000 45) -> red.
    if (/(?:[rR@®]|အာ)(?:\d{3,}|50)\s+\d{3,}$/.test(s.trim())) return true;
    if (new RegExp('(?:' + DIGKW + '|' + SETKW + ')(?:\\d{3,}|50)\\s+\\d{3,}$', 'i').test(sNoSuffix.trim())) return true;
    if (/^(?:\d{3,}|50)\s+\d{2}$/.test(s.trim())) return true;
    // Sub-50 / 2-digit money via r or keyword (45r5, 45r25, 5ထိပ်25);
    // 50 itself is money. Explicit = amounts stay as-is (45=78 open, flag).
    for (const m of s.matchAll(/(?:[rR@®]|အာ)\s*(\d{1,2})(?!\d)/g)) {
        if (m[1] !== '50') return true;
    }
    for (const m of sNoSuffix.matchAll(new RegExp('(?:' + SETKW + '|' + DIGKW + '|ပူး)\\s*[=\\-]?\\s*(\\d{1,2})(?!\\d)(?!\\s*(?:' + DIGKW + '|' + SETKW + '|ကွက်))', 'gi'))) {
        // Keyword-first operand digit + space amount stays canon
        // (ထိပ်5 5000, ဘရိတ်5 1000): the digit is not the amount.
        if (/^\s+(?:\d{3,}|50)(?=$|[\s\/*])/.test(sNoSuffix.slice(m.index + m[0].length))) continue;
        if (m[1] !== '50') return true;
    }
    // Dot-jammed pair+amount invent (45.465000); jammed-money endings
    // 1000/1500/2000/1200 stay canon (45.461500).
    for (const m of s.matchAll(/(?:^|[^\d])\d{2}\.(\d{6,})(?=$|[\s\/\*])/g)) {
        if (!(m[1].length === 6 && /(?:1000|1500|2000|1200)$/.test(m[1]))) return true;
    }
    return false;
}

/** Pho Dec 21 (parser v42): ကပ် cross form.
 * "<digits> ကို <digits> ဒဲ့ကပ် <amount>" = every first-group digit
 * paired direct with every second-group digit, amount each
 * ("6724538 ကို 0981567 ဒဲ့ကပ် 7500" = 7x7 = 49 kwet).
 * "အာကပ်" = အသွားအပြန်: the cross pairs PLUS their reverses
 * (second x first). Pho Dec 21 (parser v43) canon:
 * "12 ကို 23 အာကပ်" = 12r 13r 22 23r = 7 kwet — a double (aa)
 * appears ONCE only, its reverse is itself and is not added again.
 * Duplicates are otherwise NEVER merged: a repeated digit in
 * either group repeats its pairs.
 * Returns null when the line is not this form; a malformed ကပ် line
 * (bad amount) returns [] = red whole, never guessed. Bare "ကပ်"
 * without ဒဲ့/အာ does not exist and stays red. */
function _parseKap(line) {
    let s = applyCustomRules((line || '').trim());
    if (!s.includes('ကပ်')) return null;
    // v43 regression fix: old စုံကပ်/မကပ် forms are NOT this cross form —
    // let the old parser handle them (v42 wrongly made them red).
    if ((s.includes('စုံကပ်') || s.includes('မကပ်'))
        && !s.includes('ဒဲ့') && !s.includes('အာကပ်') && !s.includes('ကို')) return null;
    s = _normWordAmounts(convertMyanmarNumbers(s));
    const m = s.match(/^(\d+)\s*ကို\s*(\d+)\s*(ဒဲ့\s*ကပ်|အာ\s*ကပ်)\s*[=\s\-]*(\d+)\s*[\s.]*$/);
    if (!m) return [];
    const amt = parseInt(m[4], 10);
    if (!(amt > 0 && amt % 50 === 0 && (m[4].length >= 3 || amt === 50))) return [];
    const results = [];
    const both = m[3].startsWith('အာ');
    // အာကပ် order is pairs-adjacent: each cross pair then its reverse.
    for (const a of m[1]) for (const b of m[2]) {
        results.push({ number: a + b, amount: amt });
        if (both && a !== b) results.push({ number: b + a, amount: amt });
    }
    return results;
}

export function parseLine(line) {
    line = _inheritPate(line); // v48 bare ပိတ် inherits ထိပ် digit above
    // Pho Dec 21 (parser v42): ဒဲ့ကပ်/အာကပ် cross form (exact shape only).
    const kap = _parseKap(line);
    if (kap) return kap;
    // Pho Dec 17 23:41 (v39): separated single digit in a pair list
    // is a typo — whole line red, never အပါ, never partially entered.
    if (_hasSeparatedSingleDigitPair(line)) return [];
    const items = _parseLineRaw(line);
    // Pho Dec 17 (v38) unknown-formula guard: a line is valid WHOLE or
    // invalid WHOLE — any item that is not a real 2-digit number with
    // amount > 0 (unknown formula echoed as a "number", @0 tail) makes
    // the whole line red. Never guess, never partially enter.
    if (items.some((it) => !/^\d{2}$/.test(String(it.number)) || !(Number(it.amount) > 0))) return [];
    // Pho Dec 17 23:52 (v40) strict whitelist: untaught form = RED whole.
    if (items.length && _hasUnknownForm(line, items)) return [];
    return items;
}

export function boardLineGroups(text) {
    const lines = (text || '').split('\n');
    const groups = [];
    const norm = (l) => _mlNorm(l);
    const isTailR = (l) => {
        const m = norm(l).match(/^([\d\s,.\-\/*]*?)[rR][\s.]*(\d+)$/);
        if (!m) return false;
        const g = m[1].split(/[\s,.\-\/*]+/).filter((x) => x.length > 0);
        return g.length > 0 && g.every((x) => /^\d{2}$/.test(x));
    };
    // v35 kinds: 'list' amount-less plain list (may wrap / take an amount
    // line), 'pending' bare amount/R line awaiting its list, 'amountFirst'
    // amount line + list (may wrap more list lines), 'closed' complete
    // multiline group, 'other' any ordinary line.
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const prev = groups[groups.length - 1];
        const prevAdjacent = prev && prev.lineIdxs[prev.lineIdxs.length - 1] === i - 1;
        // v48: bare ပိတ် line joins the ထိပ် group above (digit inherited).
        if (prevAdjacent && (prev.kind === 'other' || prev.kind === 'closed')
            && /^(?:အပိတ်|ပိတ်|အနောက်|နောက်)\s*[=\-]?\s*(?:\d{3,}|50)$/.test(convertMyanmarNumbers(line.trim()))
            && prev.text.split('\n').some((t) => _hteikDigits(t))) {
            prev.text += '\n' + line.trim();
            prev.lineIdxs.push(i);
            prev.kind = 'closed';
            continue;
        }
        const spec = _mlAmountSpec(line);
        const isList = !spec && !!_mlListNums([line]);
        // v45: All/အကုန်/အားလုံး/ဒဲ့ amount line, valid or not, belongs to
        // the adjacent list (All 0 after a list = whole group red).
        const allLike = /^(?:all\b|အကုန်|အားလုံး|ဒဲ့)/i.test(line.trim());
        const badAmtLike = !spec && !isList && /^[rR]?\s*\d+$/.test(line.trim());
        if ((allLike || badAmtLike) && !spec && prevAdjacent && prev.kind === 'list') {
            prev.text += '\n' + line.trim();
            prev.lineIdxs.push(i);
            prev.kind = 'closed';
            continue;
        }
        if (isList && prev && (prev.kind === 'pending' || prev.kind === 'amountFirst' || prev.kind === 'list')) {
            if (prev.kind === 'pending') { prev.kind = 'amountFirst'; prev.rev = prev.pendingRev; }
            prev.text += '\n' + line.trim();
            prev.lineIdxs.push(i);
            continue;
        }
        if (spec && prev && prev.kind === 'list' && (prevAdjacent || spec.all || !spec.rev)) {
            // Amount/R line after an amount-less list completes it; bare R
            // after a complete head is its reverse amount (v27, kept);
            // bare R after a straight amount-first list likewise.
            if (prev.kind === 'list'
                || (spec.rev && prev.kind === 'amountFirst' && !prev.rev)
                || (spec.rev && (prev.kind === 'other' || prev.kind === 'closed'))) {
                prev.text += '\n' + line.trim();
                prev.lineIdxs.push(i);
                prev.kind = 'closed';
                continue;
            }
            // Otherwise the amount line starts a new pending group (a bare
            // amount after a complete bet is never swallowed into it).
        }
        if (prevAdjacent && prev.kind === 'list' && isTailR(line)) {
            prev.text += '\n' + line.trim();
            prev.lineIdxs.push(i);
            prev.kind = 'closed';
            continue;
        }
        groups.push({
            text: line.trim(),
            lineIdxs: [i],
            kind: isList ? 'list' : ((spec || allLike || badAmtLike) ? 'pending' : 'other'),
            pendingRev: spec ? spec.rev : false,
            rev: false,
        });
    }
    return groups.map(({ text: t, lineIdxs }) => ({ text: t, lineIdxs }));
}

/**
 * Parse a whole board textarea into [{ number, amount }, ...].
 * Invalid/empty lines are skipped.
 */
export function parseBoard(text) {
    const out = [];
    for (const g of boardLineGroups(text)) {
        const parsed = parseLine(g.text);
        for (const p of parsed) out.push(p);
    }
    return out;
}

/**
 * Parse board with source line attached: [{ number, amount, formula_text }, ...].
 * formula_text is the original input line (e.g. "အပူး 500").
 */
export function parseBoardWithSource(text) {
    const out = [];
    for (const g of boardLineGroups(text)) {
        const parsed = parseLine(g.text);
        for (const p of parsed) out.push({ ...p, formula_text: g.text });
    }
    return out;
}

/**
 * Parse with per-line report: { items, invalidLines: [lineText...] }.
 * Useful for the v218.11-style UX: save valid lines, keep invalid visible.
 * Multi-line groups (R-line / continuation) report as one logical line:
 * items carry line_idx = first physical line and line_idxs = all of them.
 */
export function parseBoardReport(text) {
    const items = [];
    const invalidLines = [];
    for (const g of boardLineGroups(text)) {
        const parsed = parseLine(g.text);
        if (parsed.length > 0) {
            for (const p of parsed) items.push({ ...p, formula_text: g.text, line_idx: g.lineIdxs[0], line_idxs: g.lineIdxs });
        } else {
            invalidLines.push(g.text);
        }
    }
    return { items, invalidLines };
}
