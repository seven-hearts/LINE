/**
 * freee会計の請求書（freee請求書 API）を、シート「案件一覧」から作る。
 *
 * - メニュー「freee に請求書を作る」→ 月を選ぶ → 取引先・タイトルごとの内容を確認 → freee に「送付待ち」の請求書を作成
 * - 金額は「出勤者リスト」の請求の列（請求単価〜請求合計）から。数量＝人数、単価＝1人の請求額（同じ金額・時間の人は1行にまとめる）
 *   「出勤者リスト」に確定の人がいない枠は請求しない
 * - 交通費（消費税0%。パワープロジェクトは10%込み）・食費・手当（請求）は、明細に別の行で入れる
 * - 末締め。支払期日は取引先ごとの決まり（PAYMENT_TERMS）
 * - 作成した行は「請求書」を「発行済」にし、「freee請求書番号」を入れる（二重に作らない）
 *
 * 連携には freee アプリの Client ID / Client Secret（スクリプト プロパティ FREEE_CLIENT_ID・FREEE_CLIENT_SECRET）が必要（README参照）。
 * 前半の関数はシートと freee に触れないので、tests/freee.test.js で確認できる。
 */

var FREEE_AUTH_URL = 'https://accounts.secure.freee.co.jp/public_api/authorize';
var FREEE_TOKEN_URL = 'https://accounts.secure.freee.co.jp/public_api/token';
var FREEE_API = 'https://api.freee.co.jp';
/** 認可コードを freee の画面に表示する（コピーして貼り付けてもらう） */
var FREEE_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';

var INVOICE_TAX_RATE = 10;
/** 請求書の件名（「2026年10月分 」のあとに付く）。タイトルが空欄の行に使う */
var INVOICE_SUBJECT = 'イベント運営業務';

// ---- 計算（シート・freee に触れない） ----

/** 「2026/10」「2026-10」「2026/10/31」や Date → 「2026/10」（不正なら ''） */
function ymOf_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? '' : v.getFullYear() + '/' + pad2_(v.getMonth() + 1);
  var m = /^(\d{4})[-\/](\d{1,2})/.exec(str_(v));
  return m && +m[2] >= 1 && +m[2] <= 12 ? m[1] + '/' + pad2_(+m[2]) : '';
}

/** 「2026/10」に months か月足した月の末日 → 「2026-12-31」 */
function monthEnd_(ym, months) {
  var m = /^(\d{4})\/(\d{2})$/.exec(ym || '');
  if (!m) return '';
  var d = new Date(+m[1], +m[2] + (months || 0), 0);
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}

/** 時給で請求する時間：開始〜終了（休憩時間を含む）。その他備考に「○時間保証」があれば、それより短くしない */
function invoiceHours_(row, start, end) {
  var h = spanHours_(start === undefined ? row.start : start, end === undefined ? row.end : end);
  if (h === null) return null;
  var m = /(\d+(?:\.\d+)?)\s*時間保証/.exec(str_(row.notes));
  return m ? Math.max(h, +m[1]) : h;
}

/**
 * 1人分の請求時間（「出勤者リスト」の行 w と「案件一覧」の行 row から）。休憩時間は引かない（開始〜終了をそのまま請求する）。
 * 時間：請求開始・終了時間 → なければ勤務開始・終了時間 → なければ予定の時間
 * @return {{start: string, end: string, source: string, hours: (number|null)}} source は bill / actual / planned
 */
function billSpan_(w, row) {
  var billed = spanHours_(w.billStart, w.billEnd) !== null;
  var actual = spanHours_(w.actualStart, w.actualEnd) !== null;
  var s = billed ? w.billStart : actual ? w.actualStart : (str_(w.start) || row.start);
  var e = billed ? w.billEnd : actual ? w.actualEnd : (str_(w.end) || row.end);
  return { start: s, end: e, source: billed ? 'bill' : actual ? 'actual' : 'planned', hours: invoiceHours_(row, s, e) };
}

/**
 * 実際に働いた人ごとの請求時間（billSpan_）。請求開始・終了時間も勤務開始・終了時間も入っていない人は予定の時間で計算する。
 * @param {Array} workers [{ name, billStart, billEnd, actualStart, actualEnd, actualBreak }]（確定・欠勤以外）
 * @return {{hours: Array<number>, planned: Array<string>, times: Array<string>}}
 */
function workerHours_(row, workers) {
  var res = { hours: [], planned: [], times: [] };
  workers.forEach(function (w) {
    var b = billSpan_(w, row);
    if (b.source === 'planned') res.planned.push(w.name || '（名前なし）');
    res.hours.push(b.hours);
    res.times.push(normalizeTime_(b.start) + '〜' + normalizeTime_(b.end));
  });
  return res;
}

/** 「10/8(木)」 */
function invoiceDay_(row) {
  var d = parseYmd_(row.date);
  return d ? (d.getMonth() + 1) + '/' + d.getDate() + '(' + WEEKDAYS_JA[d.getDay()] + ')' : str_(row.date);
}

function round3_(n) {
  return Math.round(n * 1000) / 1000;
}

/** 交通費を「消費税10%込み」で請求する取引先（シートの交通費が税込の金額。名前の一部で判定） */
var TRANSPORT_TAX_INCLUDED_CLIENTS = ['パワープロジェクト'];
/** 交通費の消費税率（ふつうは0%。上の取引先だけ10%込み） */
var TRANSPORT_TAX_RATE = 0;

function transportTaxIncluded_(client) {
  var key = clientKey_(client);
  return TRANSPORT_TAX_INCLUDED_CLIENTS.some(function (c) { return key.indexOf(clientKey_(c)) >= 0; });
}

/**
 * 月ごとに1枚の請求書にまとめる取引先とタイトル（タイトルに titleIncludes を含む行）。件名は title、明細の品名にタイトルと場所を入れる
 * 例：株式会社Ｓｗｉｔｃｈの「受付業務」「ABCハウジング受付業務」→「2026年11月分 受付業務」の1枚
 */
var INVOICE_MERGE_RULES = [
  { client: '株式会社Switch', titleIncludes: '受付業務', title: '受付業務' }
];

/**
 * INVOICE_MERGE_RULES の行で、同じ取引先・タイトル・場所の日程が月末から翌月初へ1日ずつ続いているとき、
 * 翌月の行を前の月にまとめる。行の番号 → 入れる月（「2026/01」）。ほかの行は入れない
 */
function carriedMonths_(rows) {
  var groups = {};
  rows.forEach(function (r, i) {
    var d = parseYmd_(r.date);
    if (!d || !invoiceMergeRule_(r.client, r.title)) return;
    var key = clientKey_(r.client) + '\n' + clientKey_(r.title) + '\n' + clientKey_(r.place);
    (groups[key] = groups[key] || []).push({ i: i, t: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), ym: ymOf_(r.salesMonth) || ymOf_(d) });
  });
  var out = {};
  Object.keys(groups).forEach(function (k) {
    var list = groups[k].sort(function (a, b) { return a.t - b.t; });
    var start = null; // 続いている日程の最初の日
    list.forEach(function (x, n) {
      var prev = list[n - 1];
      var gapDays = prev ? Math.round((x.t - prev.t) / 86400000) : null;
      if (!prev || gapDays > 1) start = x;   // 同じ日（時間帯違い）や翌日なら続き
      if (x.ym !== start.ym && new Date(x.t).getDate() <= 7) out[x.i] = start.ym;
    });
  });
  return out;
}

function invoiceMergeRule_(client, title) {
  var t = clientKey_(title);
  return INVOICE_MERGE_RULES.filter(function (m) {
    return clientKey_(m.client) === clientKey_(client) && t.indexOf(clientKey_(m.titleIncludes)) >= 0;
  })[0] || null;
}

/** 請求書の交通費の品名：「交通費(梅田～尼崎センタープール前)往復」。始点・終点が空欄なら「交通費」 */
function transportLabel_(row) {
  var from = stationName_(row.transportFrom), to = stationName_(row.transportTo);
  if (!from && !to) return '交通費';
  return '交通費(' + from + '～' + to + ')往復';
}

/** 同じ品名・単価の人をまとめて「数量＝人数」の明細にする */
function groupLines_(items) {
  var out = [];
  items.forEach(function (it) {
    var g = out.filter(function (x) { return x.description === it.description && x.unit_price === it.unit_price && x.tax_rate === it.tax_rate; })[0];
    if (g) g.quantity++;
    else out.push({ description: it.description, sales_date: it.sales_date, quantity: 1, unit: '名', unit_price: it.unit_price, tax_rate: it.tax_rate, sort: it.sort });
  });
  return out;
}

/**
 * 「案件一覧」の1行（1日・1枠）→ 請求書の明細。金額は「出勤者リスト」の請求の列（請求単価〜請求合計）から。
 * - 作業代：単価＝1人の請求額（請求額（手入力）があればその金額、なければ請求額（自動））、数量＝人数。同じ金額・時間の人は1行にまとめる（消費税10%）
 * - 交通費（請求）：別の行。消費税0%（TRANSPORT_TAX_INCLUDED_CLIENTS は10%込み：単価は税抜にする）
 * - 食費（請求）・手当（請求）：別の行。消費税10%
 * 足りない情報があれば problem に理由を入れる（推測しない）。
 * @param {Array=} workers 「出勤者リスト」で確定した人（欠勤を除く。欠勤でも請求額（手入力）があれば入る）。
 *   undefined なら出勤者リストに誰もいない（請求しない）
 * @return {{lines: Array, problem: string, warnings: Array<string>}}
 */
function invoiceRowLines_(row, workers, client, opts) {
  var d = parseYmd_(row.date);
  var warnings = [];
  if (!d) return { lines: [], problem: '日程が入っていません', warnings: warnings };
  if (!workers) return { lines: [], problem: '', warnings: ['出勤者リストに確定の人がいないため、請求しません'] };
  if (!workers.length) return { lines: [], problem: '', warnings: warnings }; // 全員欠勤
  var sheetN = toNum_(row.headcount);
  if (sheetN !== null && sheetN !== workers.length) {
    warnings.push('出勤者リストの' + workers.length + '名で請求します（案件一覧の募集人数は' + sheetN + '名）');
  }
  var missing = workers.filter(function (w) { return w.billManual === null && toNum_(w.billAuto) === null; });
  if (missing.length) {
    return { lines: [], warnings: warnings, problem: '出勤者リストの「請求額（自動）」が空の人がいます：' +
      missing.map(function (w) { return w.name || '（名前なし）'; }).join('、') + '（案件一覧の単価・単位・時間を確認してください）' };
  }

  var day = invoiceDay_(row);
  var date = d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
  var title = str_(row.title) + (str_(row.role) ? '（' + str_(row.role) + '）' : ''); // タイトルの右にポジション（例：展示会運営（ST））
  if (opts && opts.withPlace && str_(row.place)) title += ' ' + str_(row.place); // まとめた請求書は場所も入れる
  var taxIn = transportTaxIncluded_(client || row.client);
  var transportLabel = transportLabel_(row);
  var main = [], extras = [], planned = [];
  workers.forEach(function (w) {
    if (w.billManual !== null) {
      main.push({ description: day + ' ' + title + (w.absent ? '（キャンセル）' : ''), sales_date: date, unit_price: w.billManual, tax_rate: INVOICE_TAX_RATE, sort: '2' });
    } else if (row.unit === '時給') {
      var b = billSpan_(w, row);
      if (b.source === 'planned') planned.push(w.name || '（名前なし）');
      var hours = toNum_(w.billHours) !== null ? toNum_(w.billHours) : b.hours;
      var times = normalizeTime_(b.start) + '〜' + normalizeTime_(b.end);
      var rate = toNum_(w.billRate) !== null ? toNum_(w.billRate) : toNum_(row.unitPrice); // 時給の単価（品名に「×1600円」と入れる）
      main.push({ description: day + ' ' + title + ' ' + times + '（' + hours + '時間' + (rate !== null ? '×' + rate + '円' : '') + '）', sales_date: date, unit_price: toNum_(w.billAuto), tax_rate: INVOICE_TAX_RATE, sort: '1' + times });
    } else {
      main.push({ description: day + ' ' + title, sales_date: date, unit_price: toNum_(w.billAuto), tax_rate: INVOICE_TAX_RATE, sort: '1' });
    }
    var transport = toNum_(w.billTransport);
    if (transport) {
      extras.push(taxIn
        ? { description: day + ' ' + transportLabel + '（税込' + transport + '円）', sales_date: date, unit_price: Math.round(transport / (1 + INVOICE_TAX_RATE / 100)), tax_rate: INVOICE_TAX_RATE, sort: '3' }
        : { description: day + ' ' + transportLabel, sales_date: date, unit_price: transport, tax_rate: TRANSPORT_TAX_RATE, sort: '3' });
    }
    var meal = toNum_(w.billMeal);
    if (meal) extras.push({ description: day + ' 食費', sales_date: date, unit_price: meal, tax_rate: INVOICE_TAX_RATE, sort: '4' });
    var allowance = toNum_(w.billAllowance);
    if (allowance) extras.push({ description: day + ' 手当', sales_date: date, unit_price: allowance, tax_rate: INVOICE_TAX_RATE, sort: '5' });
  });
  if (planned.length) warnings.push('勤務開始・終了時間が未入力のため予定の時間で請求：' + planned.join('、'));
  var manualN = workers.filter(function (w) { return w.billManual !== null; });
  if (manualN.length) warnings.push('請求額（手入力）の' + manualN.length + '名は、その金額で請求します：' + manualN.map(function (w) { return w.name || '（名前なし）'; }).join('、'));
  var lines = groupLines_(main).concat(groupLines_(extras)).filter(function (l) { return l.unit_price; });
  lines.sort(function (a, b) { return a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0; });
  lines.forEach(function (l) {
    if (l.quantity > 1) l.description += '×' + l.quantity + '名';
    delete l.sort;
  });
  return { lines: lines, problem: '', warnings: warnings };
}

function lineAmount_(l) {
  return Math.round(l.quantity * l.unit_price);
}

/**
 * その月に請求する行を、取引先・タイトルごとの請求書にまとめる（件名は「2026年10月分 タイトル」）。
 * @param {Array} rows 「案件一覧」の行（_row にシートの行番号）
 * @param {string} ym 「2026/10」（売上計上月）
 * @param {Object} workers 枠ID → 実際に働いた人の一覧（「案件応募」で確定・欠勤以外。確定した人がいない枠は入れない）
 */
function buildInvoices_(rows, ym, workers, defaultMonths) {
  var byKey = {};
  var order = [];
  var carried = carriedMonths_(rows); // 月末から月初へ続けて行う「まとめる」案件は、前の月に入れる
  rows.forEach(function (r, i) {
    var rowYm = carried[i] || ymOf_(r.salesMonth);
    if (rowYm !== ym) return;
    if (str_(r.invoice) && r.invoice !== INVOICE_OPTIONS[0]) return; // 発行済・入金済
    if (str_(r.freeeInvoice)) return;
    var client = str_(r.client) || '（取引先名なし）';
    var merge = invoiceMergeRule_(client, r.title);
    var title = merge ? merge.title : str_(r.title); // 月ごとに1枚にまとめる取引先・タイトル（INVOICE_MERGE_RULES）
    var key = clientKey_(client) + '\n' + clientKey_(title);
    if (!byKey[key]) {
      byKey[key] = { key: key, client: client, title: title, rows: [], lines: [], problems: [], warnings: [] };
      order.push(key);
    }
    var inv = byKey[key];
    var res = invoiceRowLines_(r, workers && r.slotId ? workers[r.slotId] : undefined, client, { withPlace: !!merge });
    var where = (r._row ? r._row + '行目 ' : '') + invoiceDay_(r) + ' ' + str_(r.title);
    if (carried[i]) inv.warnings.push(where + '：月末から続けて行う日程のため、前の月（' + ym + '）の請求書にまとめます');
    if (res.problem) inv.problems.push(where + '：' + res.problem);
    if (!str_(r.client)) inv.problems.push(where + '：取引先名が入っていません');
    inv.rows.push(r._row);
    inv.lines = inv.lines.concat(res.lines);
    res.warnings.forEach(function (w) { inv.warnings.push(where + '：' + w); });
  });
  return order.map(function (key) {
    var inv = byKey[key];
    inv.lines.sort(function (a, b) { return a.sales_date < b.sales_date ? -1 : a.sales_date > b.sales_date ? 1 : 0; });
    var subtotal = inv.lines.reduce(function (s, l) { return s + lineAmount_(l); }, 0);
    // 消費税は税率ごとに（交通費は0%）。端数は切り捨て（freee の設定と同じ）
    var taxable = inv.lines.filter(function (l) { return l.tax_rate === INVOICE_TAX_RATE; }).reduce(function (s, l) { return s + lineAmount_(l); }, 0);
    var tax = Math.floor(taxable * INVOICE_TAX_RATE / 100);
    inv.taxFree = subtotal - taxable;
    inv.subtotal = subtotal;
    inv.tax = tax;
    inv.total = subtotal + tax;
    inv.billingDate = monthEnd_(ym, 0);
    inv.paymentDate = monthEnd_(ym, paymentMonthsFor_(inv.client, defaultMonths));
    inv.subject = ym.replace(/^(\d{4})\/0?(\d+)$/, '$1年$2月分 ') + (inv.title || INVOICE_SUBJECT);
    return inv;
  });
}

/** freee に送る請求書（税抜・外税、端数切り捨て、敬称「御中」、振込） */
function invoiceRequest_(inv, companyId, partnerId) {
  return {
    company_id: companyId,
    partner_id: partnerId,
    partner_title: '御中',
    billing_date: inv.billingDate,
    payment_date: inv.paymentDate,
    payment_type: 'transfer',
    subject: inv.subject,
    tax_entry_method: 'out',
    tax_fraction: 'omit',
    line_amount_fraction: 'omit',
    withholding_tax_entry_method: 'out',
    lines: inv.lines.map(function (l) {
      return {
        type: 'item', description: l.description, // 取引日（sales_date）は入れない（日付は品名の先頭に入っている）
        quantity: l.quantity, unit: l.unit, unit_price: String(l.unit_price), tax_rate: l.tax_rate
      };
    })
  };
}

/** 請求書に入れた「案件一覧」の行の枠で、請求した人（invoiceSource_ の workers） */
function invoiceAttendRows_(inv, src) {
  var out = [];
  src.rows.forEach(function (r) {
    if (inv.rows.indexOf(r._row) < 0 || !r.slotId) return;
    (src.workers[r.slotId] || []).forEach(function (w) { out.push(w); });
  });
  return out;
}

function billStatusRank_(s) {
  return BILL_STATUS.indexOf(str_(s));
}

/**
 * freee の請求書の状況 → 請求ステータス。取り消した請求書は ''（変えない）。
 * 入金：freee会計の取引が「決済済み」（入金の消込済み）か、請求書の決済ステータスが settled
 */
function freeeBillStatus_(invoice, dealStatus) {
  if (!invoice || invoice.cancel_status === 'canceled') return '';
  if (dealStatus === 'settled' || invoice.payment_status === 'settled') return BILL_STATUS[3];
  if (invoice.sending_status === 'sent') return BILL_STATUS[2];
  return BILL_STATUS[1];
}

/**
 * freee の送付・入金の状況を読み、「出勤者リスト」の請求ステータスと「案件一覧」の請求書（入金済）を進める（戻さない）。
 * 1時間ごと（runJobScheduler_ から）とメニューから。進めた「出勤者リスト」の行数を返す
 */
var FREEE_STATUS_SYNC_KEY = 'freee:statusSync';
function syncFreeeBillStatus_(force) {
  var p = freeeProps_();
  if (!p.getProperty('FREEE_TOKEN') || !p.getProperty('FREEE_COMPANY_ID')) return 0;
  var cache = CacheService.getScriptCache();
  if (!force && cache.get(FREEE_STATUS_SYNC_KEY)) return 0;
  cache.put(FREEE_STATUS_SYNC_KEY, '1', 3600);
  var jobs = readAll_(JOB_SHEET).filter(function (x) {
    return str_(x.rec.freeeInvoice) && x.rec.invoice !== INVOICE_OPTIONS[2];
  });
  if (!jobs.length) return 0;
  // 更新トークンは1回しか使えないので、請求書の画面と同時に動かないようにする
  var lock = LockService.getScriptLock();
  if (!lock.hasLock() && !lock.tryLock(20000)) return 0;
  try {
    var companyId = freeeCompanyId_();
    var byInvoice = {};
    jobs.forEach(function (x) {
      var key = str_(x.rec.freeeInvoiceId) || '#' + str_(x.rec.freeeInvoice);
      (byInvoice[key] = byInvoice[key] || []).push(x);
    });
    var statusBySlot = {};
    Object.keys(byInvoice).forEach(function (key) {
      try {
        var invoice;
        if (key.charAt(0) === '#') {
          // 以前に作った請求書（IDを記録していない）：請求書番号で探して、IDを記録する
          invoice = (freeeFetch_('get', '/iv/invoices', { company_id: companyId, invoice_number: key.slice(1), limit: 5 }).invoices || [])
            .filter(function (v) { return str_(v.invoice_number) === key.slice(1); })[0];
          if (!invoice) return;
          byInvoice[key].forEach(function (x) { updateCells_(JOB_SHEET, x.row, { freeeInvoiceId: str_(invoice.id) }); });
        } else {
          invoice = freeeFetch_('get', '/iv/invoices/' + encodeURIComponent(key), { company_id: companyId }).invoice;
        }
        var dealStatus = '';
        if (invoice && invoice.deal_id && invoice.payment_status !== 'settled') {
          try {
            dealStatus = str_((freeeFetch_('get', '/api/1/deals/' + invoice.deal_id, { company_id: companyId }).deal || {}).status);
          } catch (err) {
            console.log('freee の取引を読めませんでした（権限がないなど）', err && err.message);
          }
        }
        var st = freeeBillStatus_(invoice, dealStatus);
        if (!st) return;
        byInvoice[key].forEach(function (x) {
          if (x.rec.slotId) statusBySlot[x.rec.slotId] = st;
          if (st === BILL_STATUS[3]) updateCells_(JOB_SHEET, x.row, { invoice: INVOICE_OPTIONS[2] });
        });
      } catch (err) {
        console.error('freee status failed', key, err && err.stack || err);
      }
    });
    var moved = 0;
    readAll_(ATTEND_SHEET).forEach(function (x) {
      var st = statusBySlot[x.rec.slotId];
      var now = billStatusRank_(x.rec.billStatus);
      // 請求書に入れた行（作成済み・送付済み）だけ進める。手で先に進めた行・未作成の行は変えない
      if (!st || now < 1 || billStatusRank_(st) <= now) return;
      updateCells_(ATTEND_SHEET, x.row, { billStatus: st });
      moved++;
    });
    return moved;
  } finally {
    lock.releaseLock();
  }
}

/** メニュー：freee の送付・入金の状況を今すぐ読む */
function syncFreeeBillStatusNow() {
  var n = syncFreeeBillStatus_(true);
  SpreadsheetApp.getUi().alert('freee の送付・入金の状況を読みました。請求ステータスを進めた行：' + n + '行');
}

/** freee の取引先一覧から、名前が同じものを探す（見つからない・複数あるときはエラー） */
function findPartner_(partners, client) {
  var key = clientKey_(client);
  var hits = partners.filter(function (p) {
    return clientKey_(p.name) === key || (p.long_name && clientKey_(p.long_name) === key);
  });
  if (!hits.length) throw new Error('freee に取引先「' + client + '」が見つかりません。シートの取引先名を freee の取引先名と同じ書き方にしてください');
  if (hits.length > 1) throw new Error('freee に「' + client + '」という取引先が複数あります。freee 側で名前を区別してください');
  return hits[0];
}

/** freee のエラー応答 → 読める文章 */
function freeeErrorText_(code, body) {
  var texts = [];
  (function walk(v) {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') ['messages', 'message', 'detail', 'errors', 'title'].forEach(function (k) { if (v[k] !== undefined) walk(v[k]); });
  })(body);
  return 'freee のエラー（' + code + '）：' + (texts.length ? texts.join(' / ') : '詳しい理由はわかりませんでした');
}

// ---- freee との連携（OAuth） ----

function freeeProps_() {
  return PropertiesService.getScriptProperties();
}

function freeeClient_() {
  var p = freeeProps_();
  var id = str_(p.getProperty('FREEE_CLIENT_ID')), secret = str_(p.getProperty('FREEE_CLIENT_SECRET'));
  if (!id || !secret) throw new UserError('スクリプト プロパティに FREEE_CLIENT_ID と FREEE_CLIENT_SECRET を入れてください（README の「freee に請求書を作る」参照）');
  return { id: id, secret: secret };
}

function freeeTokenRequest_(payload) {
  var c = freeeClient_();
  payload.client_id = c.id;
  payload.client_secret = c.secret;
  var res = UrlFetchApp.fetch(FREEE_TOKEN_URL, { method: 'post', payload: payload, muteHttpExceptions: true });
  var body = {};
  try { body = JSON.parse(res.getContentText()); } catch (e) { /* 下でエラーにする */ }
  if (res.getResponseCode() !== 200 || !body.access_token) {
    throw new UserError('freee との連携に失敗しました（' + res.getResponseCode() + '）' +
      (body.error_description ? '：' + body.error_description : '') + '。もう一度「freee と連携する」からやり直してください');
  }
  freeeProps_().setProperty('FREEE_TOKEN', JSON.stringify({
    access: body.access_token,
    refresh: body.refresh_token,
    expiresAt: Date.now() + ((body.expires_in || 21600) - 300) * 1000
  }));
}

/** 有効なアクセストークン（期限切れなら更新する。更新トークンは1回しか使えないのでロックの中で） */
function freeeAccessToken_() {
  var t = JSON.parse(freeeProps_().getProperty('FREEE_TOKEN') || 'null');
  if (!t) throw new UserError('freee と連携していません。画面の「freee と連携する」から連携してください');
  if (Date.now() < t.expiresAt) return t.access;
  freeeTokenRequest_({ grant_type: 'refresh_token', refresh_token: t.refresh });
  return JSON.parse(freeeProps_().getProperty('FREEE_TOKEN')).access;
}

function freeeFetch_(method, path, query, body) {
  var url = FREEE_API + path + (query ? '?' + Object.keys(query).map(function (k) {
    return k + '=' + encodeURIComponent(query[k]);
  }).join('&') : '');
  var opts = { method: method, headers: { Authorization: 'Bearer ' + freeeAccessToken_() }, muteHttpExceptions: true };
  if (body) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(body);
  }
  var res = UrlFetchApp.fetch(url, opts);
  var code = res.getResponseCode();
  var data = {};
  try { data = JSON.parse(res.getContentText()); } catch (e) { /* 空の応答など */ }
  if (code === 401) throw new UserError('freee の連携が切れています。画面の「freee と連携し直す」から、もう一度連携してください');
  if (code >= 300) throw new UserError(freeeErrorText_(code, data));
  return data;
}

function freeeCompanyId_() {
  var id = str_(freeeProps_().getProperty('FREEE_COMPANY_ID'));
  if (!id) throw new UserError('freee の事業所が選ばれていません。画面の「freee と連携する」からやり直してください');
  return +id;
}

/** 事業所の取引先をすべて取る */
function freeePartners_(companyId) {
  var all = [];
  for (var offset = 0; ; offset += 3000) {
    var page = freeeFetch_('get', '/api/1/partners', { company_id: companyId, offset: offset, limit: 3000 }).partners || [];
    all = all.concat(page);
    if (page.length < 3000) return all;
  }
}

// ---- 画面（FreeeInvoice.html）から呼ぶ ----

function showFreeeInvoice() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('FreeeInvoice').setWidth(900).setHeight(760);
  SpreadsheetApp.getUi().showModalDialog(html, 'freee に請求書を作る');
}

/**
 * 「案件一覧」の行と、請求する人（枠IDごと。「出勤者リスト」で確定の人）。
 * 欠勤の人は、請求額（手入力）があるときだけ入れる（キャンセル料など）
 */
function invoiceSource_() {
  var rows = readAll_(JOB_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  var workers = {};
  readAll_(ATTEND_SHEET).forEach(function (x) {
    var a = x.rec;
    var manual = str_(a.billManual) === '' ? null : toNum_(a.billManual);
    var absent = ABSENT_STATUSES.indexOf(a.workStatus) >= 0;
    // 確定の人と、欠勤で取消になったが請求額（手入力）がある人（キャンセル料）
    var cancelFee = a.status === ATTEND_CANCELLED && absent && manual !== null;
    if ((a.status !== APPLY_STATUS.CONFIRMED && !cancelFee) || !a.slotId) return;
    if (!workers[a.slotId]) workers[a.slotId] = [];
    if (absent && manual === null) return;
    workers[a.slotId].push({
      name: a.name, billStart: a.billStart, billEnd: a.billEnd, actualStart: a.actualStart, actualEnd: a.actualEnd,
      actualBreak: a.actualBreak, start: a.start, end: a.end, billManual: manual, absent: absent,
      billHours: a.billHours, billAuto: a.billAuto, billTransport: a.billTransport, billMeal: a.billMeal, billAllowance: a.billAllowance,
      _row: x.row, billStatus: a.billStatus, billRate: a.billRate
    });
  });
  return { rows: rows, workers: workers };
}

function freeeInvoiceInit() {
  var p = freeeProps_();
  var months = {};
  readAll_(JOB_SHEET).forEach(function (x) {
    var ym = ymOf_(x.rec.salesMonth);
    if (ym && (!str_(x.rec.invoice) || x.rec.invoice === INVOICE_OPTIONS[0])) months[ym] = true;
  });
  var now = new Date();
  var last = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return {
    connected: !!p.getProperty('FREEE_TOKEN') && !!p.getProperty('FREEE_COMPANY_ID'),
    companyName: p.getProperty('FREEE_COMPANY_NAME') || '',
    authUrl: freeeAuthUrl_(),
    months: Object.keys(months).sort().reverse(),
    defaultMonth: last.getFullYear() + '/' + pad2_(last.getMonth() + 1)
  };
}

function freeeAuthUrl_() {
  var id = str_(freeeProps_().getProperty('FREEE_CLIENT_ID'));
  if (!id) return '';
  return FREEE_AUTH_URL + '?response_type=code&client_id=' + encodeURIComponent(id) +
    '&redirect_uri=' + encodeURIComponent(FREEE_REDIRECT_URI) + '&prompt=select_company';
}

/** 画面に貼り付けた認可コードで連携する。事業所が複数あれば一覧を返す */
function freeeConnect(code) {
  code = str_(code);
  if (!code) throw new UserError('freee の画面に表示されたコードを貼り付けてください');
  freeeClient_();
  return withLock_(function () {
    freeeTokenRequest_({ grant_type: 'authorization_code', code: code, redirect_uri: FREEE_REDIRECT_URI });
    var companies = freeeFetch_('get', '/api/1/companies').companies || [];
    if (!companies.length) throw new UserError('freee の事業所が見つかりませんでした');
    if (companies.length === 1) return freeeSelectCompanyLocked_(companies[0]);
    freeeProps_().deleteProperty('FREEE_COMPANY_ID');
    return { companies: companies.map(function (c) { return { id: c.id, name: c.display_name || c.name || String(c.id) }; }) };
  });
}

function freeeSelectCompany(id, name) {
  return withLock_(function () { return freeeSelectCompanyLocked_({ id: id, display_name: name }); });
}

function freeeSelectCompanyLocked_(c) {
  freeeProps_().setProperty('FREEE_COMPANY_ID', String(c.id));
  freeeProps_().setProperty('FREEE_COMPANY_NAME', str_(c.display_name || c.name));
  // 連携したら、取引先の選択肢も freee から読み込んでおく（失敗しても連携はできている）
  try { loadPartnersLocked_(); } catch (err) { logError_('freee 取引先の読み込み', '', err); }
  return { connected: true, companyName: str_(c.display_name || c.name) };
}

/** メニュー「freee の取引先を読み込む」 */
function freeeLoadPartners() {
  var ui = SpreadsheetApp.getUi();
  try {
    var r = withLock_(loadPartnersLocked_);
    ui.alert('freee の取引先を読み込みました',
      r.count + '件の取引先を、シート「取引先一覧」に読み込みました。\n「案件一覧」の取引先名は、この一覧から選べます。' +
      (r.fixed ? '\n\n' + r.fixed + '行の取引先名を freee の書き方にそろえました。' : '') +
      (r.unknown.length ? '\n\n次の取引先名は freee に見つかりませんでした。freee に登録するか、「案件一覧」で選び直してください：\n・' + r.unknown.join('\n・') : ''),
      ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('読み込めませんでした', err.message, ui.ButtonSet.OK);
  }
}

/** freee の取引先（使用停止を除く）を「取引先一覧」に入れ直し、「案件一覧」の取引先名をプルダウンにする */
function loadPartnersLocked_() {
  var companyId = freeeCompanyId_();
  var list = freeePartners_(companyId).filter(function (p) { return p.available !== false && str_(p.name); }).map(function (p) {
    return { name: str_(p.name), longName: str_(p.long_name), partnerId: p.id, loadedAt: now_() };
  });
  if (!list.length) throw new UserError('freee に取引先が登録されていません');
  list.sort(function (a, b) { return a.name.localeCompare(b.name, 'ja'); });
  var ss = spreadsheet_();
  jobSheets_();
  var sh = ensureSheet_(ss, PARTNER_SHEET);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  appendRecords_(PARTNER_SHEET, list);
  var aligned = alignClientNames_(list);
  applyPartnerValidation_(ss);
  return { count: list.length, fixed: aligned.fixed, unknown: aligned.unknown };
}

/** 作成する前の確認（freee には送らない） */
function freeeInvoicePreview(ym) {
  ym = ymOf_(ym);
  if (!ym) throw new UserError('月を選んでください');
  var src = invoiceSource_();
  return buildInvoices_(src.rows, ym, src.workers, getConfig_().paymentMonthsAfter).map(function (inv) {
    return {
      key: inv.key, client: inv.client, title: inv.title, subject: inv.subject, billingDate: inv.billingDate, paymentDate: inv.paymentDate,
      lines: inv.lines.map(function (l) { return { description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unit_price, amount: lineAmount_(l), taxRate: l.tax_rate }; }),
      subtotal: inv.subtotal, tax: inv.tax, taxFree: inv.taxFree, total: inv.total, problems: inv.problems, warnings: inv.warnings, rowCount: inv.rows.length
    };
  });
}

/** 選んだ取引先の請求書を freee に作り、シートに記録する（シートを読み直して作るので、画面の内容は使わない） */
function freeeCreateInvoices(req) {
  var ym = ymOf_(req && req.ym);
  if (!ym) throw new UserError('月を選んでください');
  var chosen = {};
  ((req && req.keys) || []).forEach(function (k) { chosen[k] = true; });
  return withLock_(function () {
    var sh = sheet_(JOB_SHEET);
    if (headerMap_(sh)['freee請求書番号'] === undefined) ensureSheet_(spreadsheet_(), JOB_SHEET);
    var companyId = freeeCompanyId_();
    var src = invoiceSource_();
    var invoices = buildInvoices_(src.rows, ym, src.workers, getConfig_().paymentMonthsAfter).filter(function (inv) { return chosen[inv.key]; });
    if (!invoices.length) throw new UserError('作成する請求書がありません（すでに作成済みかもしれません）。もう一度「内容を確認」を押してください');
    var partners = freeePartners_(companyId);
    return invoices.map(function (inv) {
      try {
        if (inv.problems.length) throw new Error(inv.problems.join('\n'));
        if (!inv.lines.length) throw new Error('請求する明細がありません');
        var partner = findPartner_(partners, inv.client);
        var created = freeeFetch_('post', '/iv/invoices', null, invoiceRequest_(inv, companyId, partner.id)).invoice || {};
        var number = str_(created.invoice_number) || str_(created.id);
        inv.rows.forEach(function (row) {
          updateCells_(JOB_SHEET, row, { invoice: INVOICE_OPTIONS[1], freeeInvoice: number, freeeInvoiceId: str_(created.id) });
        });
        // 請求書に入れた人の「出勤者リスト」の請求ステータスを「作成済み」に
        invoiceAttendRows_(inv, src).forEach(function (r) {
          if (billStatusRank_(r.billStatus) < 1) updateCells_(ATTEND_SHEET, r._row, { billStatus: BILL_STATUS[1] });
        });
        return { client: inv.client, title: inv.title, ok: true, number: number, total: created.total_amount || inv.total };
      } catch (err) {
        logError_('freee 請求書：' + inv.client + ' ' + inv.title, '', err);
        return { client: inv.client, title: inv.title, ok: false, error: err.message };
      }
    });
  });
}
