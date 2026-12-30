/**
 * 案件の取り込みと LINE 配信（シート・LINE・AI とのやりとり）。
 * 読み取りに使う AI は Gemini（無料枠あり）か Claude。スクリプト プロパティで切り替える（getConfig_ の aiProvider）。
 * 判定や文面は Jobs.gs、画面は JobImport.html / JobSend.html。
 *
 * - メニュー「セブンハーツ > 案件を取り込む」：依頼文を貼り付け → AI が読み取り → 確認・修正 → 「案件一覧」に追加
 * - メニュー「セブンハーツ > 案件をLINEで配信」：案件を選ぶ → 条件に合うスタッフに一斉送信（応募ボタン付き）
 * - スタッフが応募ボタンを押す → 「案件応募」に追加（onJobPostback_）
 * - 「案件応募」の状態を「確定」「見送り」にする → 本人に LINE で連絡（onApplyEdit_）
 */

var ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
var ANTHROPIC_VERSION = '2023-06-01';
// 安全上の理由で断られたときに、別のモデルで自動でやり直す
var ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** 「案件一覧」などのシートを用意する（setup から呼ぶ。何度実行しても安全） */
function setupJobSheets_(ss) {
  migrateWorkColumn_(ss.getSheetByName(JOB_SHEET));
  migrateJobColumns_(ss.getSheetByName(JOB_SHEET));
  migrateJobNotes_(ss.getSheetByName(JOB_SHEET));
  var jobs = ensureSheet_(ss, JOB_SHEET);
  reorderColumns_(jobs, JOB_SHEET);
  migrateApplyColumns_(ss.getSheetByName(APPLY_SHEET));
  // 以前の「案件応募」にあった勤務・給与の列と確定した人を「出勤者リスト」に移す（1回だけ。移す前に「案件応募」を丸ごと控えておく）
  migrateToAttendance_(ss);
  ensureSheet_(ss, APPLY_SHEET);
  reorderColumns_(ss.getSheetByName(APPLY_SHEET), APPLY_SHEET);
  migrateAttendBillColumns_(ss.getSheetByName(ATTEND_SHEET));
  var attend = ensureSheet_(ss, ATTEND_SHEET);
  reorderColumns_(attend, ATTEND_SHEET);
  ensureSheet_(ss, IMPORT_SHEET);

  var h = headerMap_(jobs);
  var rows = jobs.getMaxRows() - 1;
  var col = function (label) { return jobs.getRange(2, h[label] + 1, rows, 1); };
  ['単価', '売上', '交通費', '食費', '総支払額'].forEach(function (l) { col(l).setNumberFormat('¥#,##0'); });
  ['休憩時間', '実働時間'].forEach(function (l) { col(l).setNumberFormat('0.##'); });
  col('請求書').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(INVOICE_OPTIONS, true).build());
  col('募集状況').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList([RECRUIT.OPEN, RECRUIT.CLOSED], true).build());
  col('ポジション').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(ROLES, true).build());
  col('単位').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(UNITS, true).build());
  applyPartnerValidation_(ss);

  var apply = ss.getSheetByName(APPLY_SHEET);
  var statusValues = Object.keys(APPLY_STATUS).map(function (k) { return APPLY_STATUS[k]; });
  apply.getRange(2, headerMap_(apply)['状態'] + 1, apply.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(statusValues, true).setAllowInvalid(false).build());
  applySheetFont_(apply);

  // 「出勤者リスト」：勤務ステータスの選択肢、金額・時間の書式、取消の行をグレーに
  var workValues = Object.keys(WORK_STATUS).map(function (k) { return WORK_STATUS[k]; });
  var th = headerMap_(attend);
  var tcol = function (label) { return attend.getRange(2, th[label] + 1, attend.getMaxRows() - 1, 1); };
  tcol('勤務ステータス').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(workValues, true).setAllowInvalid(false).build());
  tcol('請求ステータス').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(BILL_STATUS, true).setAllowInvalid(false).build());
  fillBillStatus_();
  ['交通費（往復）', '単価', '基本給', '時間外割増', '深夜割増', '給与額', '手当', '所得税（丙欄）', '振込総額',
    '請求単価', '請求額（自動）', '請求額（手入力）', '交通費（請求）', '食費（請求）', '手当（請求）', '請求合計'].forEach(function (l) { tcol(l).setNumberFormat('¥#,##0'); });
  ['実働時間', '時間外（時間）', '深夜（時間）', '請求時間'].forEach(function (l) { tcol(l).setNumberFormat('0.##'); });
  // 休憩時間・請求開始時間・請求終了時間は書式なしテキスト（「1:00」「9:00」と入れても時刻に変わらないように）。時刻に変わってしまった休憩は文字に戻す
  ['休憩時間', '請求開始時間', '請求終了時間'].forEach(function (l) { tcol(l).setNumberFormat('@'); });
  fixBreakCells_(attend, th);
  tcol('給与形態').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(UNITS, true).build());
  grayOutCancelledAttend_(attend, th['状態'] + 1);
  applySheetFont_(attend);
  syncAttendance_();
  fillApplyPayTerms_();
  recalcAllPay_();
  fillMonths_();
}

/** 「案件一覧」の「備考」を「その他備考」にする（中身はそのまま。「集合備考」は新しい空の列として足す） */
function migrateJobNotes_(sh) {
  if (!sh || !sh.getLastColumn()) return;
  var h = headerMap_(sh);
  if (h['備考'] !== undefined && h['その他備考'] === undefined) sh.getRange(1, h['備考'] + 1).setValue('その他備考');
}

/**
 * 以前の「案件一覧」を今の列の形にする（何度実行しても安全）。
 * - 「服装　持ち物」→「服装」と「持ち物」に分ける
 * - 「現場連絡先」→「集合担当者名」と「集合担当連絡先」に分ける
 * - 「支払い」の列を消す
 */
function migrateJobColumns_(sh) {
  if (!sh || !sh.getLastColumn()) return;
  splitColumn_(sh, '服装　持ち物', '服装', '持ち物', function (v) {
    var d = splitDress_(v);
    return [d.dress, d.belongings];
  });
  splitColumn_(sh, '現場連絡先', '集合担当者名', '集合担当連絡先', function (v) {
    var c = splitContact_(v);
    return [c.name, c.phone];
  });
  var header = headerMap_(sh);
  if (header['支払い'] !== undefined) sh.deleteColumn(header['支払い'] + 1);
  // 「人数」を「募集人数」に名前を変える
  header = headerMap_(sh);
  if (header['人数'] !== undefined && header['募集人数'] === undefined) sh.getRange(1, header['人数'] + 1).setValue('募集人数');
  // 「確定人数」を「応募人数」のすぐ右に足す
  header = headerMap_(sh);
  if (header['応募人数'] !== undefined && header['確定人数'] === undefined) {
    var col = header['応募人数'] + 1;
    sh.insertColumnAfter(col);
    if (sh.getMaxRows() > 1) sh.getRange(2, col + 1, sh.getMaxRows() - 1, 1).clearDataValidations();
    sh.getRange(1, col + 1, 1, 1).setValues([['確定人数']]);
  }
}

/** 「出勤者リスト」の「交通費・食費（請求）」を「交通費（請求）」にする（食費・手当の列は setup で足す。金額は計算し直す） */
function migrateAttendBillColumns_(sh) {
  if (!sh || !sh.getLastColumn()) return;
  var header = headerMap_(sh);
  if (header['交通費・食費（請求）'] !== undefined && header['交通費（請求）'] === undefined) {
    sh.getRange(1, header['交通費・食費（請求）'] + 1).setValue('交通費（請求）');
  }
}

/** setup から：「出勤者リスト」で請求ステータスが空欄の行に入れる（freee に作成済みの枠は「作成済み」、ほかは「未作成」。取消の行は空のまま） */
function fillBillStatus_() {
  var made = {};
  readAll_(JOB_SHEET).forEach(function (x) { if (x.rec.slotId && str_(x.rec.freeeInvoice)) made[x.rec.slotId] = x.rec.invoice === INVOICE_OPTIONS[2] ? 3 : 1; });
  readAll_(ATTEND_SHEET).forEach(function (x) {
    if (str_(x.rec.billStatus) || x.rec.status !== APPLY_STATUS.CONFIRMED) return;
    updateCells_(ATTEND_SHEET, x.row, { billStatus: BILL_STATUS[made[x.rec.slotId] || 0] });
  });
}

/** 「案件一覧」の応募人数・確定人数を「案件応募」から数え直す（変わった行だけ書く） */
function recountSlots_() {
  var jobs = readAll_(JOB_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  var apps = readAll_(APPLY_SHEET).map(function (x) { return x.rec; });
  slotCountChanges_(jobs, apps).forEach(function (c) { updateCells_(JOB_SHEET, c.row, c.fields); });
  try {
    syncConfirmedNames_();
  } catch (err) {
    console.error('confirmed names failed', err && err.stack || err);
  }
}

/**
 * 「案件一覧」のいちばん右の「確定スタッフ1」「確定スタッフ2」…の列に、「出勤者リスト」で確定の人の名前を確定した順に入れる
 * （欠勤で取消になった人も残してグレーに。セルの色は勤務ステータス：CONFIRMED_NAME_COLORS）。
 * 足りなければ列を右に足す（減っても列は残し、空にする）。変わったときだけ書く
 */
function syncConfirmedNames_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(JOB_SHEET), att = ss.getSheetByName(ATTEND_SHEET);
  if (!sh || !att || sh.getLastRow() < 2) return;
  var names = confirmedNamesBySlot_(readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; }));
  var header = headerMap_(sh);
  if (header['枠ID'] === undefined) return;
  var cols = confirmedNameColumns_(sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]);
  var need = 0;
  Object.keys(names).forEach(function (k) { need = Math.max(need, names[k].length); });
  // 列が足りなければ、いちばん右に足す
  var first = cols.length ? cols[0] : sh.getLastColumn() + 1;
  if (cols.length && cols[cols.length - 1] !== first + cols.length - 1) return; // 途中に別の列がある（手で動かした）ときは何もしない
  if (need > cols.length) {
    var add = need - cols.length;
    if (sh.getMaxColumns() < first + need - 1) sh.insertColumnsAfter(sh.getMaxColumns(), first + need - 1 - sh.getMaxColumns());
    var labels = [];
    for (var i = cols.length; i < need; i++) labels.push(CONFIRMED_NAME_LABEL + (i + 1));
    sh.getRange(1, first + cols.length, 1, add).setValues([labels]);
    cols = cols.concat(labels.map(function (l, j) { return first + cols.length + j; }));
  }
  if (!cols.length) return;
  var n = sh.getLastRow() - 1;
  var slotIds = sh.getRange(2, header['枠ID'] + 1, n, 1).getValues();
  var range = sh.getRange(2, first, n, cols.length);
  var cur = range.getValues();
  var curBg = range.getBackgrounds();
  var changed = false, bgChanged = false;
  var bgs = [];
  var out = slotIds.map(function (v, r) {
    var list = names[str_(v[0])] || [];
    var row = cols.map(function (c, i) { return list[i] ? list[i].name : ''; });
    var bg = cols.map(function (c, i) { return list[i] && list[i].color ? list[i].color : null; });
    if (row.some(function (x, i) { return str_(cur[r][i]) !== x; })) changed = true;
    // 色なしのセルは '#ffffff' と読める
    if (bg.some(function (x, i) { return (x || '#ffffff') !== String(curBg[r][i]).toLowerCase(); })) bgChanged = true;
    bgs.push(bg);
    return row;
  });
  if (changed) range.setValues(out);
  if (bgChanged) range.setBackgrounds(bgs); // 出勤：青・遅刻：黄色・連絡欠勤：薄いグレー・無断欠勤：濃いグレー
}

var CONFIRMED_NAME_LABEL = '確定スタッフ';

/** 見出しの行 → 「確定スタッフ1」「確定スタッフ2」…の列番号（1から。番号の順） */
function confirmedNameColumns_(headerRow) {
  var found = [];
  headerRow.forEach(function (h, i) {
    var m = new RegExp('^' + CONFIRMED_NAME_LABEL + '(\\d+)$').exec(str_(h));
    if (m) found.push({ n: +m[1], col: i + 1 });
  });
  found.sort(function (a, b) { return a.n - b.n; });
  return found.map(function (x) { return x.col; });
}

/** 見出し oldLabel の列を、newLabel とその右隣の nextLabel の2列に分ける（split が値を2つに分ける） */
function splitColumn_(sh, oldLabel, newLabel, nextLabel, split) {
  var header = headerMap_(sh);
  if (header[oldLabel] === undefined || header[nextLabel] !== undefined) return;
  if (newLabel !== oldLabel && header[newLabel] !== undefined) return;
  var col = header[oldLabel] + 1;
  sh.insertColumnAfter(col);
  // 入れた列は左の列の入力規則（選択肢）を引き継ぐため、いったん外す（setup で付け直す）
  if (sh.getMaxRows() > 1) sh.getRange(2, col + 1, sh.getMaxRows() - 1, 1).clearDataValidations();
  sh.getRange(1, col, 1, 2).setValues([[newLabel, nextLabel]]);
  var n = sh.getLastRow() - 1;
  if (n < 1) return;
  var values = sh.getRange(2, col, n, 1).getValues().map(function (r) { return split(str_(r[0])); });
  sh.getRange(2, col, n, 2).setValues(values);
}

/**
 * 以前の「案件一覧」（D列が「ポジション」で仕事内容が入っていたもの）を、
 * D列「仕事内容」＋その隣に新しい「ポジション」（D / AD / ST）の形にする。何度実行しても安全。
 */
function migrateWorkColumn_(sh) {
  if (!sh || !sh.getLastColumn()) return;
  var header = headerMap_(sh);
  if (header['仕事内容'] !== undefined || header['ポジション'] === undefined) return;
  var col = header['ポジション'] + 1;
  sh.getRange(1, col).setValue('仕事内容');
  sh.insertColumnAfter(col);
  sh.getRange(1, col + 1).setValue('ポジション');
  if (sh.getLastRow() >= 2) {
    var n = sh.getLastRow() - 1;
    // 入力済みの行は「ST」にしておく（違う人だけ担当者が直す）
    var titles = sh.getRange(2, header['タイトル'] + 1, n, 1).getValues();
    sh.getRange(2, col + 1, n, 1).setValues(titles.map(function (t) { return [t[0] ? DEFAULT_ROLE : '']; }));
  }
}

// ---- 取引先の選択肢（シート「取引先一覧」。Freee.gs の freeeLoadPartners で freee から読み込む） ----

/** 「取引先一覧」の取引先（まだ読み込んでいなければ空） */
function partnerList_() {
  var sh = spreadsheet_().getSheetByName(PARTNER_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  return readAll_(PARTNER_SHEET).map(function (x) { return x.rec; }).filter(function (p) { return str_(p.name); });
}

/** 「案件一覧」の取引先名を、「取引先一覧」から選ぶプルダウンにする（一覧にない名前は入れられない） */
function applyPartnerValidation_(ss) {
  var partners = ss.getSheetByName(PARTNER_SHEET);
  var jobs = ss.getSheetByName(JOB_SHEET);
  if (!partners || partners.getLastRow() < 2 || !jobs) return;
  var col = headerMap_(jobs)['取引先名'];
  if (col === undefined) return;
  jobs.getRange(2, col + 1, jobs.getMaxRows() - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(partners.getRange(2, 1, partners.getMaxRows() - 1, 1), true)
    .setAllowInvalid(false)
    .setHelpText('freee の取引先から選んでください（一覧はメニュー「freee の取引先を読み込む」で更新できます）')
    .build());
}

/** 「案件一覧」の取引先名を freee の書き方にそろえる。そろえた行数と、見つからなかった名前を返す */
function alignClientNames_(partners) {
  var fixed = 0, unknown = {};
  readAll_(JOB_SHEET).forEach(function (x) {
    var c = str_(x.rec.client);
    if (!c) return;
    var name = matchPartnerName_(partners, c);
    if (!name) unknown[c] = true;
    else if (name !== c) { updateCells_(JOB_SHEET, x.row, { client: name }); fixed++; }
  });
  return { fixed: fixed, unknown: Object.keys(unknown) };
}

function jobSheets_() {
  var ss = spreadsheet_();
  if (!ss.getSheetByName(JOB_SHEET) || !ss.getSheetByName(APPLY_SHEET) || !ss.getSheetByName(ATTEND_SHEET) || !ss.getSheetByName(IMPORT_SHEET)) setupJobSheets_(ss);
}

// ---- シートの読み書き（行を見出し名で扱う） ----

/** シートの全行を { rec, row } で返す（row はシートの行番号） */
function readAll_(sheetName) {
  var sh = sheet_(sheetName);
  if (sh.getLastRow() < 2) return [];
  var header = headerMap_(sh);
  return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().map(function (v, i) {
    return { rec: rowToRecord_(sheetName, header, v), row: i + 2 };
  });
}

function appendRecords_(sheetName, recs) {
  if (!recs.length) return 0;
  var sh = sheet_(sheetName);
  var header = headerMap_(sh);
  var width = sh.getLastColumn();
  var values = recs.map(function (rec) {
    // 「月」の列があるシートは、日程から年月を入れる
    if (header['月'] !== undefined && rec.date !== undefined && rec.month === undefined && hasColumnKey_(sheetName, 'month')) {
      rec.month = monthOf_(rec.date);
    }
    var v = new Array(width).fill('');
    Object.keys(rec).forEach(function (k) {
      var i = header[labelOf_(sheetName, k)];
      if (i !== undefined) v[i] = cellValue_(rec[k]);
    });
    return v;
  });
  var start = sh.getLastRow() + 1;
  var need = start + values.length - 1 - sh.getMaxRows();
  if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need); // 書式と入力規則は上の行から引き継がれる
  sh.getRange(start, 1, values.length, width).setValues(values);
  return start;
}

function hasColumnKey_(sheetName, key) {
  return (COLUMNS[sheetName] || []).some(function (c) { return c[0] === key; });
}

/** 「案件一覧」「案件応募」「出勤者リスト」の「月」の列を、日程に合わせて入れ直す（変わったときだけ書く） */
function fillMonths_() {
  [JOB_SHEET, APPLY_SHEET, ATTEND_SHEET].forEach(function (name) {
    var sh = spreadsheet_().getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var h = headerMap_(sh);
    if (h['日程'] === undefined || h['月'] === undefined) return;
    var n = sh.getLastRow() - 1;
    var dates = sh.getRange(2, h['日程'] + 1, n, 1).getValues();
    var monthRange = sh.getRange(2, h['月'] + 1, n, 1);
    var next = monthColumnValues_(dates, monthRange.getValues());
    if (next) monthRange.setNumberFormat('@').setValues(next);
  });
}

/** 指定した行の列だけを書き換える */
function updateCells_(sheetName, row, fields) {
  var sh = sheet_(sheetName);
  var header = headerMap_(sh);
  Object.keys(fields).forEach(function (k) {
    var i = header[labelOf_(sheetName, k)];
    if (i !== undefined) sh.getRange(row, i + 1).setValue(cellValue_(fields[k]));
  });
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new UserError('ただいま混み合っています。少し時間をおいて、もう一度お試しください。');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---- Claude ----

function claudeRequest_(cfg, system, text, instruction, schema, maxTokens, withFallback) {
  var body = {
    model: cfg.claudeModel,
    max_tokens: maxTokens,
    system: system,
    // 読み取りは単純な作業なので low。Apps Script の1回の通信（約60秒）に収まるようにする
    output_config: { effort: 'low', format: { type: 'json_schema', schema: schema } },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '<依頼文>\n' + text + '\n</依頼文>' },
        { type: 'text', text: instruction }
      ]
    }]
  };
  var headers = { 'x-api-key': cfg.anthropicApiKey, 'anthropic-version': ANTHROPIC_VERSION };
  if (withFallback) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = ANTHROPIC_FALLBACK_BETA;
  }
  return {
    url: ANTHROPIC_URL, method: 'post', contentType: 'application/json',
    headers: headers, payload: JSON.stringify(body), muteHttpExceptions: true
  };
}

/** Claude の応答 → { data } または { error, retry } */
function claudeResult_(res) {
  var code = res.getResponseCode();
  var body;
  try {
    body = JSON.parse(res.getContentText());
  } catch (e) {
    return { error: 'AIからの応答を読めませんでした（' + code + '）', retry: true };
  }
  if (code !== 200) {
    var msg = body && body.error && body.error.message || '';
    if (code === 401) return { error: 'Claude の APIキー（ANTHROPIC_API_KEY）が正しくありません' };
    if (code === 400 && /fallback/i.test(msg)) return { error: msg, noFallback: true };
    if (code === 429 || code >= 500) return { error: 'AIが混み合っています（' + code + '）', retry: true };
    return { error: 'AIでの読み取りに失敗しました（' + code + '）：' + msg };
  }
  if (body.stop_reason === 'refusal') return { error: 'AIがこの文章の読み取りを断りました。内容を確認してください' };
  if (body.stop_reason === 'max_tokens') return { error: '文章が長すぎて読み取りきれませんでした。案件を分けて貼り付けてください' };
  var block = (body.content || []).filter(function (b) { return b.type === 'text'; })[0];
  if (!block) return { error: 'AIからの応答が空でした', retry: true };
  try {
    return { data: JSON.parse(block.text) };
  } catch (e) {
    return { error: 'AIからの応答を読めませんでした', retry: true };
  }
}

/**
 * Claude に並列で問い合わせる。混雑などで失敗したものは1回だけやり直す。
 * @param {Array<{instruction: string, schema: Object, maxTokens: number}>} asks
 */
function askClaude_(text, asks) {
  var cfg = getConfig_();
  if (!cfg.anthropicApiKey) throw new Error('Claude の APIキーが未設定です。スクリプト プロパティ ANTHROPIC_API_KEY を設定してください（README参照）');
  var system = jobSystemPrompt_(new Date());
  var results = new Array(asks.length);
  var pending = asks.map(function (a, i) { return i; });
  var withFallback = true;

  for (var attempt = 0; attempt < 3 && pending.length; attempt++) {
    if (attempt > 0) Utilities.sleep(3000);
    var responses;
    try {
      responses = UrlFetchApp.fetchAll(pending.map(function (i) {
        return claudeRequest_(cfg, system, text, asks[i].instruction, asks[i].schema, asks[i].maxTokens, withFallback);
      }));
    } catch (err) {
      throw new Error('AIの応答に時間がかかりすぎました。案件をいくつかに分けて貼り付けてください（' + err.message + '）');
    }
    var next = [];
    responses.forEach(function (res, k) {
      var i = pending[k];
      var r = claudeResult_(res);
      results[i] = r;
      if (r.noFallback) withFallback = false;
      if (r.retry || r.noFallback) next.push(i);
    });
    pending = next;
  }
  results.forEach(function (r) { if (r.error) throw new Error(r.error); });
  return results.map(function (r) { return r.data; });
}

// ---- Gemini ----

var GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

function geminiRequest_(cfg, text, withSchema) {
  var instruction = jobAllPrompt_();
  var gen = { responseMimeType: 'application/json', maxOutputTokens: 32768 };
  if (withSchema) gen.responseJsonSchema = JOB_ALL_SCHEMA;
  else instruction += '\n\n次の JSON Schema に従った JSON だけを返してください：\n' + JSON.stringify(JOB_ALL_SCHEMA);
  return {
    url: GEMINI_URL + encodeURIComponent(cfg.geminiModel) + ':generateContent',
    options: {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': cfg.geminiApiKey },
      payload: JSON.stringify({
        systemInstruction: { parts: [{ text: jobSystemPrompt_(new Date()) }] },
        contents: [{ role: 'user', parts: [{ text: '<依頼文>\n' + text + '\n</依頼文>' }, { text: instruction }] }],
        generationConfig: gen
      })
    }
  };
}

/** Gemini の応答 → { data } または { error, retry, waitMs, noSchema } */
function geminiResult_(res, model) {
  var code = res.getResponseCode();
  var body;
  try {
    body = JSON.parse(res.getContentText());
  } catch (e) {
    return { error: 'AIからの応答を読めませんでした（' + code + '）', retry: true };
  }
  if (code !== 200) {
    var err = (body && body.error) || {};
    var msg = err.message || '';
    if (/API key not valid|API_KEY_INVALID/i.test(msg + JSON.stringify(err.details || ''))) {
      return { error: 'Gemini の APIキー（GEMINI_API_KEY）が正しくありません' };
    }
    if (code === 400 && /response_?json_?schema|schema/i.test(msg)) return { error: msg, noSchema: true };
    if (code === 403) return { error: 'Gemini の APIキーに使う権限がありません（' + msg + '）' };
    if (code === 404) return { error: 'Gemini のモデル「' + model + '」が見つかりません。スクリプト プロパティ GEMINI_MODEL を確認してください', nextModel: true };
    if (code === 429) {
      if (/per ?day|PerDay|daily/i.test(msg + JSON.stringify(err.details || ''))) {
        return { error: 'Gemini の今日の無料枠を使い切りました。明日（日本時間の夕方ごろ）になると使えます（お急ぎの場合は README の「AIの切り替え」を参照）', nextModel: true };
      }
      // 1分あたりの上限：指定された時間だけ待ってやり直す
      var wait = 20000;
      (err.details || []).forEach(function (d) {
        var m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay || '');
        if (m) wait = Math.ceil(+m[1] * 1000);
      });
      return { error: 'Gemini の1分あたりの上限に達しました。1分ほど待ってからもう一度お試しください', retry: true, busy: true, waitMs: Math.min(wait, 50000) };
    }
    if (code >= 500) return { error: 'AIが混み合っています（' + code + '）', retry: true, busy: true };
    return { error: 'AIでの読み取りに失敗しました（' + code + '）：' + msg };
  }
  if (body.promptFeedback && body.promptFeedback.blockReason) return { error: 'AIがこの文章の読み取りを断りました。内容を確認してください' };
  var cand = body.candidates && body.candidates[0];
  if (!cand) return { error: 'AIからの応答が空でした', retry: true };
  if (cand.finishReason === 'MAX_TOKENS') return { error: '文章が長すぎて読み取りきれませんでした。案件を分けて貼り付けてください' };
  if (cand.finishReason && cand.finishReason !== 'STOP') return { error: 'AIがこの文章の読み取りを断りました（' + cand.finishReason + '）' };
  var text = ((cand.content && cand.content.parts) || []).filter(function (p) { return p.text && !p.thought; })
    .map(function (p) { return p.text; }).join('').trim()
    .replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  try {
    return { data: JSON.parse(text) };
  } catch (e) {
    return { error: 'AIからの応答を読めませんでした', retry: true };
  }
}

/**
 * Gemini で依頼文の案件をすべて読む（1回の問い合わせ。無料枠は1日の回数が少ないため）。
 * - 混雑（503 など）・1分あたりの上限：待ってやり直す（5秒 → 15秒）
 * - それでも混雑・今日の無料枠を使い切った・モデルが見つからない：予備のモデル（GEMINI_FALLBACK_MODELS）に切り替える
 * - JSON Schema の指定を受け付けないモデルなら、指示文で形を伝える
 * @return {{data: Object, model: string}}
 */
function askGemini_(text) {
  var cfg = getConfig_();
  if (!cfg.geminiApiKey) throw new Error('Gemini の APIキーが未設定です。スクリプト プロパティ GEMINI_API_KEY を設定してください（README参照）');
  var models = [cfg.geminiModel].concat(cfg.geminiFallbackModels).filter(function (m, i, all) { return m && all.indexOf(m) === i; });
  var started = Date.now();
  var waits = [5000, 15000];
  var last = null;
  for (var mi = 0; mi < models.length; mi++) {
    var mcfg = Object.assign({}, cfg, { geminiModel: models[mi] });
    var withSchema = true;
    for (var attempt = 0; attempt <= waits.length; attempt++) {
      var req = geminiRequest_(mcfg, text, withSchema);
      var res;
      try {
        res = UrlFetchApp.fetch(req.url, req.options);
      } catch (err) {
        throw new Error('AIの応答に時間がかかりすぎました。案件をいくつかに分けて貼り付けてください（' + err.message + '）');
      }
      var r = geminiResult_(res, mcfg.geminiModel);
      if (r.data) return { data: r.data, model: mcfg.geminiModel };
      last = r;
      if (r.noSchema && withSchema) { withSchema = false; attempt--; continue; }
      if (r.nextModel) break;                 // 今日の無料枠を使い切った・モデルがない → 次のモデル
      if (!r.retry) throw new Error(r.error); // APIキーの誤り・断られた・長すぎる など
      // 画面の待ち時間が長くなりすぎないよう、合計4分を超えそうならやめる
      var wait = Math.max(r.waitMs || 0, waits[attempt] || 0);
      if (attempt === waits.length || Date.now() - started + wait > 4 * 60000) break;
      Utilities.sleep(wait);
    }
  }
  var e = new Error(last && last.busy
    ? 'Gemini（Google）が混み合っていて読み取れませんでした（' + last.error + '）。数分おいてから、もう一度「読み取る」を押してください'
    : (last ? last.error : 'AIでの読み取りに失敗しました'));
  e.busy = !!(last && (last.busy || last.nextModel));
  throw e;
}

// ---- 案件の取り込み（JobImport.html から呼ぶ） ----

function showJobImport() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('JobImport').setWidth(1100).setHeight(760);
  SpreadsheetApp.getUi().showModalDialog(html, '案件を取り込む');
}

/** 画面を開いたとき：これまでの取引先名（入力候補） */
function jobImportInit() {
  var partners = partnerList_();
  if (partners.length) return { clients: partners.map(function (p) { return str_(p.name); }), partnersOnly: true };
  var seen = {};
  readAll_(JOB_SHEET).forEach(function (x) { if (x.rec.client) seen[x.rec.client] = true; });
  return { clients: Object.keys(seen).sort(), partnersOnly: false };
}

/** 依頼文を読み取って、確認画面に出す案件の一覧を返す */
function parseJobText(text) {
  text = String(text || '').trim();
  if (!text) throw new Error('依頼文を貼り付けてください');
  if (text.length > 30000) throw new Error('文章が長すぎます。案件をいくつかに分けて貼り付けてください');

  var cfg = getConfig_();
  if (cfg.aiProvider === 'gemini') {
    var got;
    try {
      got = askGemini_(text);
    } catch (err) {
      // Gemini が混み合っている・無料枠を使い切ったときは、Claude の APIキーがあれば Claude で読む
      if (!err.busy || !cfg.anthropicApiKey) throw err;
      var viaClaude = parseWithClaude_(text);
      viaClaude.note = 'Gemini が混み合っていたため、Claude で読み取りました';
      return viaClaude;
    }
    var all = (got.data.cases || []).filter(function (c) { return c && typeof c === 'object'; });
    if (!all.length) throw new Error('案件を読み取れませんでした。日程や場所が書かれた依頼文か確認してください');
    return {
      cases: all.map(normalizeCase_),
      note: got.model !== cfg.geminiModel ? 'Gemini（' + cfg.geminiModel + '）が混み合っていた（または無料枠を使い切った）ため、' + got.model + ' で読み取りました' : ''
    };
  }
  return parseWithClaude_(text);
}

/** Claude で読む：案件を数えてから、案件ごとに並列で詳しく読む */
function parseWithClaude_(text) {
  // 1回目：どんな案件が含まれているか（短い応答なのですぐ終わる）
  var list = askClaude_(text, [{ instruction: jobListPrompt_(), schema: JOB_LIST_SCHEMA, maxTokens: 4000 }])[0];
  var labels = (list.cases || []).map(function (c) { return str_(c.label); }).filter(Boolean);
  if (!labels.length) throw new Error('案件を読み取れませんでした。日程や場所が書かれた依頼文か確認してください');
  if (labels.length > 20) throw new Error('案件が多すぎます（' + labels.length + '件）。20件以下に分けて貼り付けてください');

  // 2回目：案件ごとに並列で詳しく読む（1回で全部読むより速く、時間切れになりにくい）
  var details = askClaude_(text, labels.map(function (label) {
    return { instruction: jobDetailPrompt_(label, labels), schema: JOB_DETAIL_SCHEMA, maxTokens: 8000 };
  }));
  return { cases: details.map(normalizeCase_) };
}

/** 確認画面で「シートに追加」を押したとき */
function saveJobs(payload) {
  var cases = (payload && payload.cases) || [];
  var client = str_(payload && payload.client);
  if (!cases.length) throw new Error('追加する案件がありません');
  // freee の取引先を読み込んでいれば、その中から選んだ名前だけ受け付ける（請求書でエラーにならないように）
  var partners = partnerList_();
  if (partners.length) {
    var name = matchPartnerName_(partners, client);
    if (!name) throw new UserError(client ? '取引先「' + client + '」は freee に登録されていません。一覧から選んでください（freee に追加したら、メニュー「freee の取引先を読み込む」を実行してください）' : '取引先名を一覧から選んでください');
    client = name;
  }
  var importId = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyMMddHHmmss');
  if (!cases.some(function (c) { return (c.shifts || []).length; })) throw new Error('日程が1つもありません。日程を入れてから追加してください');

  var rows;
  var start = withLock_(function () {
    jobSheets_();
    // 案件ID は「2026-10-0001」：登録した月の通し番号（ロックの中で数えて、同時に取り込んでも重ならないように）
    var prefix = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM');
    var used = readAll_(JOB_SHEET).map(function (x) { return x.rec.caseId; });
    rows = jobRows_(cases, {
      client: client, importId: importId, paymentMonthsAfter: getConfig_().paymentMonthsAfter,
      caseIdPrefix: prefix, firstCaseNo: nextCaseNo_(used, prefix)
    });
    var first = appendRecords_(JOB_SHEET, rows);
    appendRecords_(IMPORT_SHEET, [{
      importId: importId, at: now_(), client: client || rows[0].client, cases: cases.length, rows: rows.length,
      text: String(payload.text || '').slice(0, 45000)
    }]);
    return first;
  });
  var sh = sheet_(JOB_SHEET);
  sh.activate();
  sh.setActiveRange(sh.getRange(start, 1, rows.length, sh.getLastColumn()));
  return { rows: rows.length, cases: cases.length };
}

// ---- LINE 配信（JobSend.html から呼ぶ） ----

function showJobSend() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('JobSend').setWidth(900).setHeight(760);
  SpreadsheetApp.getUi().showModalDialog(html, '案件をLINEで配信');
}

/** 募集中で、まだ始まっていない枠を案件IDごとにまとめる */
function openJobGroups_(now) {
  var groups = {};
  var order = [];
  readAll_(JOB_SHEET).forEach(function (x) {
    var r = x.rec;
    if (!r.slotId || !r.caseId) return;
    if (applyRejectReason_(r, {}, false, now)) return; // 募集終了・開始済み
    if (!groups[r.caseId]) { groups[r.caseId] = []; order.push(r.caseId); }
    r._row = x.row;
    groups[r.caseId].push(r);
  });
  return order.map(function (id) { return groups[id]; });
}

/** 画面を開いたとき：配信できる案件と、シートで選んでいた案件 */
function jobSendInit() {
  var now = new Date();
  var selected = {};
  var sh = SpreadsheetApp.getActiveSheet();
  if (sh && sh.getName() === JOB_SHEET) {
    var header = headerMap_(sh);
    var list = sh.getActiveRangeList();
    (list ? list.getRanges() : []).forEach(function (range) {
      if (range.getRow() < 2) return;
      var ids = sh.getRange(range.getRow(), header['案件ID'] + 1, range.getNumRows(), 1).getValues();
      var dates = sh.getRange(range.getRow(), header['日程'] + 1, range.getNumRows(), 1).getValues();
      ids.forEach(function (v, i) { if (v[0]) selected[detailGroupKey_({ caseId: v[0], date: dates[i][0] })] = true; });
    });
  }
  return {
    statuses: Object.keys(STATUS).map(function (k) { return STATUS[k]; }),
    defaultStatuses: [STATUS.ACTIVE],
    groups: openJobGroups_(now).map(function (rows) {
      var f = rows[0];
      return {
        caseId: f.caseId, title: f.title, client: f.client, place: f.place, area: areaOf_(f.prefecture),
        genderReq: f.genderReq, conditions: f.conditions, staffPay: f.staffPay, staffTransport: f.staffTransport,
        sentAt: f.sentAt ? String(f.sentAt) : '', selected: !!selected[f.caseId],
        slots: rows.map(function (r) {
          return { label: slotLabel_(r), headcount: r.headcount, applied: r.applied || 0 };
        })
      };
    })
  };
}

function selectedGroups_(caseIds) {
  var groups = openJobGroups_(new Date()).filter(function (rows) { return caseIds.indexOf(rows[0].caseId) >= 0; });
  if (!groups.length) throw new Error('配信する案件を選んでください（募集中で、まだ始まっていない日程のみ配信できます）');
  return groups;
}

function staffRecords_() {
  return readAll_(REG_SHEET).map(function (x) { return x.rec; });
}

/** 送信先の人数と一覧（送る前の確認。画面で1人ずつ選べるようにする） */
function jobSendPreview(req) {
  var groups = selectedGroups_(req.caseIds || []);
  var staff = staffRecords_();
  var buckets = jobBuckets_(staff, groups, req);
  var byId = {};
  staff.forEach(function (r) { byId[r.userId] = r; });
  var users = [];
  buckets.forEach(function (b) {
    b.userIds.forEach(function (id) {
      var r = byId[id];
      users.push({
        id: id,
        name: r.lastName + ' ' + r.firstName,
        kana: str_(r.lastNameKana) + ' ' + str_(r.firstNameKana),
        status: r.status, gender: r.gender, areas: str_(r.areas),
        cases: b.groups.map(function (rows) { return rows[0].title; })
      });
    });
  });
  return {
    count: users.length,
    users: users,
    perCase: groups.map(function (rows) {
      var n = 0;
      buckets.forEach(function (b) { if (b.groups.indexOf(rows) >= 0) n += b.userIds.length; });
      return { title: rows[0].title, count: n, filter: jobFilter_(rows, req) };
    })
  };
}

/** 一斉送信する。給与・交通費の表示はシートにも保存する */
function jobSend(req) {
  var edits = req.edits || {};
  // 先に表示内容をシートに保存してから、読み直して送る
  readAll_(JOB_SHEET).forEach(function (x) {
    var e = edits[x.rec.caseId];
    if (!e) return;
    if (str_(e.staffPay) !== str_(x.rec.staffPay) || str_(x.rec.staffTransport) !== STAFF_TRANSPORT) {
      updateCells_(JOB_SHEET, x.row, { staffPay: str_(e.staffPay), staffTransport: STAFF_TRANSPORT });
    }
  });
  var groups = selectedGroups_(req.caseIds || []);
  var noPay = groups.filter(function (rows) { return !str_(rows[0].staffPay); });
  if (noPay.length) throw new Error('スタッフ向け給与を入れてください：' + noPay.map(function (rows) { return rows[0].title; }).join('、'));
  // 画面で選んだ人だけに送る（条件に合う人の中から選ぶので、条件に合わない人には送らない）
  var buckets = restrictBuckets_(jobBuckets_(staffRecords_(), groups, req), req.userIds);
  if (!buckets.length) throw new Error('送信先のスタッフがいません。条件を変えるか、送る人にチェックを入れてください');

  // 同じ案件の組み合わせを受け取る人ごとにまとめて送る（エリア・性別の条件が案件ごとに違うため）
  var sent = 0, failed = 0, lastError = '';
  var sentPerCase = {};
  buckets.forEach(function (b) {
    var messages = jobMessages_(b.groups);
    for (var i = 0; i < b.userIds.length; i += MULTICAST_LIMIT) {
      var to = b.userIds.slice(i, i + MULTICAST_LIMIT);
      if (multicastMessage_(to, messages)) {
        sent += to.length;
        b.groups.forEach(function (rows) { sentPerCase[rows[0].caseId] = (sentPerCase[rows[0].caseId] || 0) + to.length; });
      } else {
        failed += to.length;
        logError_('案件の配信', '', new Error('LINE への送信に失敗しました（' + to.length + '人分）：' + lastLineError_));
        lastError = lastLineError_;
      }
    }
  });
  if (!sent) throw new Error('LINE への送信に失敗しました：' + (lastError || 'シート「エラーログ」と checkSettings を確認してください'));

  var at = now_();
  groups.forEach(function (rows) {
    var n = sentPerCase[rows[0].caseId];
    if (!n) return;
    rows.forEach(function (r) {
      updateCells_(JOB_SHEET, r._row, { sentAt: at, sentCount: (toNum_(r.sentCount) || 0) + n });
    });
  });
  return { sent: sent, failed: failed };
}

// ---- 応募（LINE の応募ボタン） ----

function findSlot_(slotId) {
  var all = readAll_(JOB_SHEET);
  for (var i = 0; i < all.length; i++) if (all[i].rec.slotId === slotId) return all[i];
  // 枠IDを振り直す前に送った応募ボタンなど
  for (var k = 0; k < all.length; k++) if (slotId && all[k].rec.oldSlotId === slotId) return all[k];
  return null;
}

/** メニュー「案件ID・枠IDを新しい形式にする」：以前の形式の ID を「2026-10-0001」「2026-10-0001-01」に振り直す */
function migrateJobIds() {
  var ui = SpreadsheetApp.getUi();
  var answer = ui.alert('案件ID・枠IDを新しい形式にする',
    '以前の形式の案件ID・枠ID（例：261006120000-1-1）を、「2026-10-0001」「2026-10-0001-01」の形式に振り直します。\n' +
    '「案件応募」の ID も合わせて変わります。もとの枠IDは「旧枠ID」の列に残すので、すでに送った応募ボタンもそのまま使えます。\n\nよろしいですか？',
    ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;
  var n = withLock_(function () {
    jobSheets_();
    if (headerMap_(sheet_(JOB_SHEET))['旧枠ID'] === undefined) ensureSheet_(spreadsheet_(), JOB_SHEET);
    var jobs = readAll_(JOB_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
    var apps = readAll_(APPLY_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
    var attends = readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
    var m = jobIdMigration_(jobs, apps);
    var mt = jobIdMigration_(jobs, attends); // 「出勤者リスト」の ID も同じように変える
    m.jobs.forEach(function (f) { updateCells_(JOB_SHEET, f.row, { caseId: f.caseId, slotId: f.slotId, oldSlotId: f.oldSlotId }); });
    m.apps.forEach(function (f) { updateCells_(APPLY_SHEET, f.row, { caseId: f.caseId, slotId: f.slotId }); });
    mt.apps.forEach(function (f) { updateCells_(ATTEND_SHEET, f.row, { caseId: f.caseId, slotId: f.slotId }); });
    return m.jobs.length;
  });
  ui.alert(n ? n + '行の ID を新しい形式にしました。' : '以前の形式の ID はありませんでした。');
}

function onJobPostback_(ev, userId, params) {
  if (params.job !== 'apply' || !params.s) return;
  var staff = readRecord_(REG_SHEET, userId);
  var reply = withLock_(function () {
    var slot = findSlot_(params.s);
    var apps = readAll_(APPLY_SHEET);
    var already = apps.some(function (x) {
      return x.rec.slotId === params.s && x.rec.userId === userId && !isWithdrawnApply_(x.rec.status);
    });
    var reason = applyRejectReason_(slot && slot.rec, staff, already, new Date());
    if (reason) return reason;

    var s = slot.rec;
    var rec = applyRecord_(s, staff, userId, now_());
    appendRecords_(APPLY_SHEET, [rec]);
    var count = apps.filter(function (x) { return x.rec.slotId === s.slotId && !isWithdrawnApply_(x.rec.status); }).length + 1;
    updateCells_(JOB_SHEET, slot.row, { applied: count });
    // 「募集終了」の枠：すぐに見送りの連絡（担当者へのメールは送らない）
    return rec.status === APPLY_STATUS.DECLINED ? applyDeclinedText_(rec) : applyAcceptedText_(s);
  });
  replyMessage_(ev.replyToken, [textMessage_(reply)]);
  if (reply.indexOf('応募を受け付けました') === 0) notifyAdmin_('案件への応募', fullName_(staff));
}

/** 「案件応募」を編集したとき（onStatusEdit から）。確定・見送り・辞退を本人に知らせ、「出勤者リスト」を合わせる */
function onApplyEdit_(e) {
  var sh = e.range.getSheet();
  var header = headerMap_(sh);
  var statusCol = header['状態'] + 1;
  if (e.range.getColumn() > statusCol || e.range.getLastColumn() < statusCol) return;
  var firstRow = Math.max(e.range.getRow(), 2);
  var lastRow = e.range.getLastRow();
  if (lastRow < firstRow) return;
  var rows = sh.getRange(firstRow, 1, lastRow - firstRow + 1, sh.getLastColumn()).getValues();

  // 同じ人が同じ日にすでに確定していたら、確定を取り消して元に戻す（確定の連絡も送らない）
  var editedRows = rows.map(function (v, k) { return firstRow + k; });
  var blocked = {};
  var all = readAll_(APPLY_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  confirmConflicts_(all, editedRows).forEach(function (c) {
    var app = all.filter(function (a) { return a._row === c.row; })[0];
    var back = editedRows.length === 1 && e.oldValue && e.oldValue !== APPLY_STATUS.CONFIRMED ? e.oldValue : APPLY_STATUS.APPLIED;
    updateCells_(APPLY_SHEET, c.row, { status: back, adminMemo: appendMemo_(app.adminMemo, confirmConflictMemo_(c.other)) });
    blocked[c.row] = true;
    try {
      e.source.toast(app.name + ' さんは ' + confirmConflictMemo_(c.other) + '。', '確定できません', 15);
    } catch (err) {
      // 通知が出せなくても、管理メモには残る
    }
  });

  rows.forEach(function (values, k) {
    if (blocked[firstRow + k]) return;
    var app = rowToRecord_(APPLY_SHEET, header, values);
    if (!app.userId) return;
    // 辞退：確定の連絡を送ったあとでも、辞退の連絡は1回だけ送る（「辞退の通知日時」の列がない＝setup 前は送らない）
    if (app.status === APPLY_STATUS.CANCELLED) {
      if (app.cancelNotifiedAt || header['辞退の通知日時'] === undefined) return;
      try {
        if (pushMessage_(app.userId, [textMessage_(applyCancelledText_(app))])) {
          updateCells_(APPLY_SHEET, firstRow + k, { cancelNotifiedAt: now_() });
        } else {
          updateCells_(APPLY_SHEET, firstRow + k, { adminMemo: appendMemo_(app.adminMemo, '辞退の連絡を送れませんでした：' + lastLineError_) });
        }
      } catch (err) {
        console.error('onApplyEdit cancel failed', app.userId, err && err.stack || err);
        logError_('案件応募：辞退', app.userId, err);
      }
      return;
    }
    if (app.notifiedAt) return;
    if (app.status !== APPLY_STATUS.CONFIRMED && app.status !== APPLY_STATUS.DECLINED) return;
    try {
      var text = app.status === APPLY_STATUS.CONFIRMED ? applyConfirmedText_(app) : applyDeclinedText_(app);
      if (pushMessage_(app.userId, [textMessage_(text)])) {
        updateCells_(APPLY_SHEET, firstRow + k, { notifiedAt: now_() });
      } else {
        updateCells_(APPLY_SHEET, firstRow + k, { adminMemo: appendMemo_(app.adminMemo, '連絡を送れませんでした：' + lastLineError_) });
      }
    } catch (err) {
      console.error('onApplyEdit failed', app.userId, err && err.stack || err);
      logError_('案件応募：' + app.status, app.userId, err);
    }
  });
  recountSlots_(); // 「案件一覧」の応募人数・確定人数
  // 確定にした人を「出勤者リスト」に足す・確定でなくなった人を「取消」にする
  try {
    syncAttendance_();
    syncConfirmedNames_(); // 「案件一覧」の確定スタッフの名前
  } catch (err) {
    console.error('syncAttendance failed', err && err.stack || err);
    logError_('出勤者リストの更新', '', err);
  }
}

/** 勤務時間・休憩・給与形態・単価・手当・交通費を編集した行の、実働時間・給与額・所得税・振込総額を計算し直す */
function updateWorkPay_(sh, header, range, e) {
  if (header['給与額'] === undefined || header['実働時間'] === undefined) return;
  var from = range.getColumn(), to = range.getLastColumn();
  var touched = PAY_INPUT_LABELS.some(function (l) { return header[l] !== undefined && header[l] + 1 >= from && header[l] + 1 <= to; });
  if (!touched) return;
  var firstRow = Math.max(range.getRow(), 2), lastRow = range.getLastRow();
  if (lastRow < firstRow) return;
  // 1つのセルで勤務開始・終了時間を変えたときは、編集前の時間を渡す（請求の時間を手で変えていなければ合わせる）
  var olds = null;
  if (e && from === to && firstRow === lastRow) {
    BILL_TIME_PAIRS.forEach(function (p) {
      var l = labelOf_(ATTEND_SHEET, p[0]);
      if (header[l] !== undefined && header[l] + 1 === from) { olds = {}; olds[p[0]] = e.oldValue === undefined ? '' : e.oldValue; }
    });
  }
  writePayRows_(sh, header, firstRow, sh.getRange(firstRow, 1, lastRow - firstRow + 1, sh.getLastColumn()).getValues(), false, null, olds ? [olds] : null);
}

/** 黄色：時間外（8時間超）・深夜（22時〜5時）の割増がある行の、実働時間のセル（勤務開始・終了時間のセルは、予定と違うときだけ色を付ける） */
var PREMIUM_COLOR = '#fff59d';
var PREMIUM_CELL_LABELS = ['勤務開始時間', '勤務終了時間', '実働時間'];
/** 黄色（濃いめ）：勤務開始時間・勤務終了時間が、開始予定時間・終了予定時間と違うセル */
var TIME_DIFF_COLOR = '#ffd54f';
var TIME_DIFF_CELLS = { '勤務開始時間': ['actualStart', 'start'], '勤務終了時間': ['actualEnd', 'end'] };

/** 勤務の時間が入っていて、予定の時間と違うか */
function timeDiffers_(actual, planned) {
  var a = normalizeTime_(actual), p = normalizeTime_(planned);
  return !!a && !!p && a !== p;
}

/** 時間を入れる列。セルが時刻の書式だと、Apps Script では日本時間で約19分ずれて読めてしまうため、表示されている文字で読む */
var PAY_TIME_LABELS = ['勤務開始時間', '勤務終了時間', '休憩時間', '請求開始時間', '請求終了時間'];

/** values の勤務開始時間・勤務終了時間・休憩時間を、シートに表示されている文字（「9:00」など）に置き換える */
function withDisplayTimes_(sh, header, firstRow, values) {
  if (!values.length) return values;
  var range = sh.getRange(firstRow, 1, values.length, values[0].length);
  if (typeof range.getDisplayValues !== 'function') return values;
  var shown = range.getDisplayValues();
  return values.map(function (v, k) {
    var row = v.slice();
    PAY_TIME_LABELS.forEach(function (l) {
      var i = header[l];
      // 時刻の書式のセル（Date）だけ置き換える。文字で入っているものはそのまま
      if (i !== undefined && Object.prototype.toString.call(row[i]) === '[object Date]') row[i] = shown[k][i];
    });
    return row;
  });
}

/**
 * firstRow から続く行（values はその行の値）の、実働時間・給与額・所得税・振込総額を書き、割増のある行の勤務時間を黄色にする。
 * 給与振込日が入っている行（振込データを作った行）は、変えない
 */
function writePayRows_(sh, header, firstRow, values, timesShown, slots, olds) {
  if (!values.length) return;
  if (!timesShown) values = withDisplayTimes_(sh, header, firstRow, values);
  slots = slots || slotsById_();
  var out = {};
  PAY_OUTPUT_COLUMNS.concat(BILL_OUTPUT_COLUMNS).forEach(function (c) { out[c[1]] = []; });
  var colors = [];
  var diffColors = { '勤務開始時間': [], '勤務終了時間': [] };
  var memos = []; // 振込済みで、計算し直した給与額が振り込んだ額と違う行の管理メモ
  values.forEach(function (v, k) {
    var app = rowToRecord_(ATTEND_SHEET, header, v);
    // 請求開始・終了時間に勤務開始・終了時間を入れる（手で変えた請求の時間はそのまま）
    var fills = billTimeFills_(app, olds && olds[k]);
    Object.keys(fills).forEach(function (key) {
      var l = labelOf_(ATTEND_SHEET, key);
      if (header[l] === undefined) return;
      app[key] = fills[key];
      sh.getRange(firstRow + k, header[l] + 1).setValue(fills[key]);
    });
    var f = rowPayFields_(app, slots[app.slotId]);
    // 請求は振込済みでも「案件一覧」に合わせる
    BILL_OUTPUT_COLUMNS.forEach(function (c) { out[c[1]].push([f[c[0]]]); });
    var paid = !!str_(app.paidOn);
    // 振込済み（給与振込日あり）：給与額・所得税・振込総額は振り込んだ額のまま。実働時間・時間外・深夜・基本給・割増は計算して入れる
    PAY_OUTPUT_COLUMNS.forEach(function (c) {
      var keep = paid && PAY_KEEP_WHEN_PAID.indexOf(c[0]) >= 0;
      out[c[1]].push([keep ? (header[c[1]] === undefined ? '' : v[header[c[1]]]) : f[c[0]]]);
    });
    colors.push(f.premium ? PREMIUM_COLOR : '');
    Object.keys(TIME_DIFF_CELLS).forEach(function (l) {
      var c = TIME_DIFF_CELLS[l];
      diffColors[l].push(timeDiffers_(app[c[0]], app[c[1]]) ? TIME_DIFF_COLOR : '');
    });
    var memo = paidPayMemo_(app, f);
    if (memo) memos.push({ row: firstRow + k, memo: appendMemo_(app.adminMemo, memo) });
  });
  if (header['管理メモ'] !== undefined) memos.forEach(function (m) { sh.getRange(m.row, header['管理メモ'] + 1).setValue(m.memo); });
  Object.keys(out).forEach(function (l) {
    if (header[l] !== undefined) sh.getRange(firstRow, header[l] + 1, values.length, 1).setValues(out[l]);
  });
  PREMIUM_CELL_LABELS.forEach(function (l) {
    if (header[l] === undefined) return;
    var range = sh.getRange(firstRow, header[l] + 1, values.length, 1);
    // 予定と違う勤務開始・終了時間は濃い黄色、割増のある行は黄色
    // 勤務開始・終了時間：予定と違えば濃い黄色。実働時間：割増（8時間超・深夜）があれば黄色
    range.setBackgrounds(colors.map(function (c, k) { return [diffColors[l] ? (diffColors[l][k] || null) : (c || null)]; }));
  });
}

/**
 * setup から：「出勤者リスト」の休憩時間で、時刻（Date）や時刻の数値（1:00 → 0.0416…）に変わってしまったセルを、
 * 「1:00」の形の文字に戻す。直したセルの数を返す
 */
function fixBreakCells_(sh, header) {
  var col = header['休憩時間'];
  if (col === undefined || sh.getLastRow() < 2) return 0;
  var range = sh.getRange(2, col + 1, sh.getLastRow() - 1, 1);
  var values = range.getValues(), shown = range.getDisplayValues();
  var fixed = 0;
  var out = values.map(function (v, k) {
    var text = breakCellText_(v[0], shown[k][0]);
    if (text === null) return [v[0]];
    fixed++;
    return [text];
  });
  if (fixed) range.setValues(out);
  return fixed;
}

/**
 * 振込済みの行で、計算し直した給与額が振り込んだ給与額と違えば、管理メモに書く文（もう書いてあれば ''）。
 * 振り込んだ額はそのまま残し、差額は担当者が確認して精算する
 */
function paidPayMemo_(app, f) {
  if (!str_(app.paidOn) || f.pay === '') return '';
  var paidPay = toNum_(app.pay);
  if (paidPay === null || Math.round(paidPay) === Math.round(f.pay)) return '';
  var diff = Math.round(f.pay) - Math.round(paidPay);
  var text = '計算し直した給与額は' + yen_(f.pay) + '（振込済み' + yen_(paidPay) + '・差額' + (diff > 0 ? '＋' : '−') + yen_(Math.abs(diff)) + '）';
  return str_(app.adminMemo).indexOf(text) >= 0 ? '' : text;
}

/** setup から：「出勤者リスト」のすべての行（給与は振込済みを除く）の給与と請求を、今の計算のしかたで計算し直す */
function recalcAllPay_() {
  var sh = sheet_(ATTEND_SHEET);
  if (sh.getLastRow() < 2) return;
  var header = headerMap_(sh);
  if (header['給与額'] === undefined || header['振込総額'] === undefined) return;
  writePayRows_(sh, header, 2, sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues());
}

/**
 * 1分ごと（runJobScheduler_ から）：実働時間・給与額・所得税・振込総額が、今の入力と合っていない行を計算し直す。
 * 編集したときの自動計算が動かなかった場合（貼り付け・古いコードのときの編集・エラーなど）も、1分以内に直る。
 * 振込済み（給与振込日あり）の行は変えない。1回に直すのは PAY_SYNC_MAX_ROWS 行まで。直した行数を返す
 */
var PAY_SYNC_MAX_ROWS = 50;
function syncPayRows_() {
  var sh = sheet_(ATTEND_SHEET);
  if (sh.getLastRow() < 2) return 0;
  var header = headerMap_(sh);
  if (header['給与額'] === undefined || header['実働時間'] === undefined || header['振込総額'] === undefined) return 0;
  var values = withDisplayTimes_(sh, header, 2, sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues());
  var same = function (a, b) {
    var na = toNum_(a), nb = toNum_(b);
    if (na !== null && nb !== null) return Math.abs(na - nb) < 0.005;
    return str_(a) === str_(b);
  };
  var slots = slotsById_();
  var fixed = 0;
  values.forEach(function (v, k) {
    if (fixed >= PAY_SYNC_MAX_ROWS) return;
    var app = rowToRecord_(ATTEND_SHEET, header, v);
    var f = rowPayFields_(app, slots[app.slotId]);
    // 列があるものだけ比べる（setup 前で列がないものは比べない）。振込済みの行は、振り込んだ金額の列は比べない
    var paid = !!str_(app.paidOn);
    var cols = PAY_OUTPUT_COLUMNS.concat(BILL_OUTPUT_COLUMNS).filter(function (c) { return !(paid && PAY_KEEP_WHEN_PAID.indexOf(c[0]) >= 0); });
    var ok = cols.every(function (c) { return header[c[1]] === undefined || same(app[c[0]], f[c[0]]); }) && !paidPayMemo_(app, f) &&
      !Object.keys(billTimeFills_(app)).length;
    if (ok) return;
    writePayRows_(sh, header, k + 2, [v], true, slots);
    fixed++;
  });
  return fixed;
}

/** 指定した行（シートの行番号）だけ計算し直す（交通費の返信が来たときなど） */
function recalcPayRows_(rows) {
  var sh = sheet_(ATTEND_SHEET);
  if (!sh || !rows.length) return;
  var header = headerMap_(sh);
  if (header['給与額'] === undefined) return;
  var slots = slotsById_();
  rows.forEach(function (row) {
    writePayRows_(sh, header, row, sh.getRange(row, 1, 1, sh.getLastColumn()).getValues(), false, slots);
  });
}

/** setup から：「出勤者リスト」で給与形態・単価が空欄の行に、「案件一覧」のスタッフ向け給与を入れる */
function fillApplyPayTerms_() {
  var slots = slotsById_();
  readAll_(ATTEND_SHEET).forEach(function (x) {
    var a = x.rec;
    if (str_(a.payUnit) || str_(a.payRate) || !slots[a.slotId]) return;
    var t = staffPayTerms_(slots[a.slotId].staffPay);
    if (t) updateCells_(ATTEND_SHEET, x.row, { payUnit: t.unit, payRate: t.rate });
  });
}

/** 枠ID → 「案件一覧」の行 */
function slotsById_() {
  var slots = {};
  readAll_(JOB_SHEET).forEach(function (x) { if (x.rec.slotId) slots[x.rec.slotId] = x.rec; });
  return slots;
}

// ---- 出勤者リスト ----

/**
 * 「案件応募」に合わせて「出勤者リスト」を直す（確定した人の行を足す・確定でなくなった行を「取消」にする・確定に戻す）。
 * 「案件応募」で状態を変えたとき・手で追加したとき・1分ごと・setup で呼ぶ。変えた行の数を返す
 */
function syncAttendance_() {
  // 確定にしたとき（編集のトリガー）と1分ごとの処理が同時に動くと、同じ人を2行足してしまうので、順番に行う
  var lock = LockService.getScriptLock();
  if (lock.hasLock()) return syncAttendanceLocked_();
  if (!lock.tryLock(20000)) return 0; // 混んでいるときは、次の1分ごとの処理で行う
  try {
    return syncAttendanceLocked_();
  } finally {
    lock.releaseLock();
  }
}

function syncAttendanceLocked_() {
  var ss = spreadsheet_();
  if (!ss.getSheetByName(APPLY_SHEET) || !ss.getSheetByName(ATTEND_SHEET)) return 0;
  var apps = readAll_(APPLY_SHEET).map(function (x) { return x.rec; });
  var attends = readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  var ch = attendanceChanges_(apps, attends, slotsById_(), now_());
  ch.update.forEach(function (u) { updateCells_(ATTEND_SHEET, u.row, u.fields); });
  var rows = ch.update.map(function (u) { return u.row; });
  if (ch.add.length) {
    var first = appendRecords_(ATTEND_SHEET, ch.add);
    ch.add.forEach(function (r, i) { rows.push(first + i); });
  }
  recalcPayRows_(rows); // 請求（取消の行は空にする）と給与
  fillAttendKana_();
  return rows.length;
}

/** 「出勤者リスト」のフリガナが空の行に、「スタッフ登録」のフリガナを入れる（空の行があるときだけ「スタッフ登録」を読む） */
function fillAttendKana_() {
  var sh = spreadsheet_().getSheetByName(ATTEND_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  var h = headerMap_(sh);
  if (h['フリガナ'] === undefined || h['LINEユーザーID'] === undefined) return;
  var n = sh.getLastRow() - 1;
  var ids = sh.getRange(2, h['LINEユーザーID'] + 1, n, 1).getValues().map(function (r) { return r[0]; });
  var kanaRange = sh.getRange(2, h['フリガナ'] + 1, n, 1);
  var kanas = kanaRange.getValues().map(function (r) { return r[0]; });
  var need = ids.some(function (id, i) { return str_(id) && !str_(kanas[i]); });
  if (!need) return;
  var byUser = {};
  readAll_(REG_SHEET).forEach(function (x) { if (x.rec.userId) byUser[str_(x.rec.userId)] = regKana_(x.rec); });
  var next = attendKanaValues_(ids, kanas, byUser);
  if (next) kanaRange.setValues(next);
}

/** 「出勤者リスト」を手で編集したとき（onStatusEdit から）：勤務時間・単価・手当・交通費・請求額（手入力）なら計算し直す */
function onAttendEdit_(e) {
  var sh = e.range.getSheet();
  try {
    updateWorkPay_(sh, headerMap_(sh), e.range, e);
  } catch (err) {
    console.error('updateWorkPay failed', err && err.stack || err);
    logError_('出勤者リスト：給与・請求の計算', '', err);
  }
  // 勤務ステータスを変えたら、「案件一覧」の確定スタッフの色をすぐ変える
  try {
    var col = headerMap_(sh)['勤務ステータス'];
    if (col !== undefined && e.range.getColumn() <= col + 1 && e.range.getLastColumn() >= col + 1) syncConfirmedNames_();
  } catch (err) {
    console.error('confirmed names failed', err && err.stack || err);
  }
}

/** 「出勤者リスト」で、状態が「取消」の行をグレーにする（条件付き書式。何度実行しても1つだけ） */
function grayOutCancelledAttend_(sh, statusCol) {
  var letter = sh.getRange(1, statusCol).getA1Notation().replace(/\d+/g, '');
  var formula = '=$' + letter + '2="' + ATTEND_CANCELLED + '"';
  var mine = function (rule) {
    var c = rule.getBooleanCondition();
    var v = c && c.getCriteriaValues();
    return !!(v && v.length && String(v[0]).indexOf('2="' + ATTEND_CANCELLED + '"') >= 0);
  };
  var rules = sh.getConditionalFormatRules().filter(function (r) { return !mine(r); });
  rules.push(SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(formula)
    .setBackground('#e0e0e0')
    .setFontColor('#757575')
    .setRanges([sh.getRange(2, 1, sh.getMaxRows() - 1, sh.getMaxColumns())])
    .build());
  sh.setConditionalFormatRules(rules);
}

/**
 * setup から：以前の「案件応募」（勤務・給与の列がある）を、「案件応募」と「出勤者リスト」に分ける（1回だけ）。
 * 1. 「案件応募」を丸ごとシート「案件応募（移行前の控え）」に写す
 * 2. 確定の行（と、確定でなくても勤務の記録がある行は「取消」として）を、入力済みの値と一緒に「出勤者リスト」に入れる
 * 3. 「案件応募」から勤務・給与の列を消す
 * 移した行の数を返す
 */
var APPLY_BACKUP_SHEET = '案件応募（移行前の控え）';
function migrateToAttendance_(ss) {
  var apply = ss.getSheetByName(APPLY_SHEET);
  if (!apply || !apply.getLastColumn()) return 0;
  var ah = headerMap_(apply);
  if (ah['勤務ステータス'] === undefined && ah['勤務開始時間'] === undefined && ah['給与額'] === undefined) return 0; // 分け済み
  var moved = 0;
  var attend = ss.getSheetByName(ATTEND_SHEET);
  if (!attend || attend.getLastRow() < 2) {
    if (!ss.getSheetByName(APPLY_BACKUP_SHEET)) apply.copyTo(ss).setName(APPLY_BACKUP_SHEET);
    attend = ensureSheet_(ss, ATTEND_SHEET);
    var recs = [];
    if (apply.getLastRow() >= 2) {
      var range = apply.getRange(2, 1, apply.getLastRow() - 1, apply.getLastColumn());
      var values = withDisplayTimes_(apply, ah, 2, range.getValues());
      var now = now_();
      values.forEach(function (v) {
        var app = rowToRecord_(APPLY_SHEET, ah, v);
        var a = rowToRecord_(ATTEND_SHEET, ah, v); // 同じ見出しの列の値をそのまま移す
        var worked = ['workStatus', 'actualStart', 'actualEnd', 'detailSentAt', 'fare', 'paidOn'].some(function (k) { return str_(a[k]) !== ''; });
        var confirmed = app.status === APPLY_STATUS.CONFIRMED;
        if (!confirmed && !worked) return;
        if (!str_(a.slotId) && !str_(a.name)) return;
        a.status = confirmed ? APPLY_STATUS.CONFIRMED : ATTEND_CANCELLED;
        a.confirmedAt = now;
        recs.push(a);
      });
    }
    SpreadsheetApp.flush();
    if (recs.length) appendRecords_(ATTEND_SHEET, recs);
    moved = recs.length;
  }
  // 「案件応募」から、出勤者リストに移した勤務・給与の列を消す（右から順に）
  var keep = {};
  COLUMNS[APPLY_SHEET].forEach(function (c) { keep[c[1]] = true; });
  var moveLabels = {};
  COLUMNS[ATTEND_SHEET].forEach(function (c) { if (!keep[c[1]]) moveLabels[c[1]] = true; });
  var header = apply.getRange(1, 1, 1, apply.getLastColumn()).getValues()[0];
  for (var i = header.length - 1; i >= 0; i--) {
    if (moveLabels[str_(header[i])]) apply.deleteColumn(i + 1);
  }
  console.log('「案件応募」の確定した人 ' + moved + '行を「出勤者リスト」に移しました（もとのシートは「' + APPLY_BACKUP_SHEET + '」に控えてあります）');
  return moved;
}

// ---- 「案件応募」に手で追加する（ManualApply.html から呼ぶ） ----

function showManualApply() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('ManualApply').setWidth(760).setHeight(700);
  SpreadsheetApp.getUi().showModalDialog(html, '案件応募に手動で追加');
}

/** 画面を開いたとき：選べる日程（2か月前〜）と、スタッフの一覧 */
function manualApplyInit() {
  withLock_(fixDuplicateSlotIds_);
  var now = new Date();
  var from = ymd_(new Date(now.getFullYear(), now.getMonth() - 2, now.getDate()));
  var slots = readAll_(JOB_SHEET).map(function (x) { return x.rec; }).filter(function (r) {
    var d = parseYmd_(r.date);
    return r.slotId && d && ymd_(d) >= from;
  }).sort(function (a, b) {
    var da = ymd_(parseYmd_(a.date)) + normalizeTime_(a.start), db = ymd_(parseYmd_(b.date)) + normalizeTime_(b.start);
    return da < db ? -1 : da > db ? 1 : 0;
  }).map(function (r) {
    return {
      slotId: r.slotId, label: slotLabel_(r) + ' ' + str_(r.title), client: str_(r.client), role: str_(r.role), place: str_(r.place),
      headcount: toNum_(r.headcount), confirmed: toNum_(r.confirmed) || 0, past: ymd_(parseYmd_(r.date)) < ymd_(now)
    };
  });
  var staff = staffRecords_().filter(function (s) { return s.userId && s.lastName; }).map(function (s) {
    return { userId: s.userId, name: fullName_(s), kana: str_(s.lastNameKana) + ' ' + str_(s.firstNameKana), status: s.status, blocked: !!s.blocked };
  });
  // LINE 未登録の人を、取引先（freee から読み込んだ「取引先一覧」）から選べるように
  var partners = partnerList_().map(function (p) { return str_(p.name); });
  return { slots: slots, staff: staff, partners: partners, today: ymd_(now) };
}

/** 選んだ日程（複数可）に1人を追加する。追加できなかった日程は理由を返し、ほかの日程は追加する */
function manualApplyAdd(req) {
  req = req || {};
  var slotIds = (req.slotIds || (req.slotId ? [req.slotId] : [])).filter(Boolean);
  if (!slotIds.length) throw new UserError('日程を選んでください');
  var staff = req.userId ? readRecord_(REG_SHEET, req.userId) : null;
  if (req.userId && !staff) throw new UserError('選んだスタッフが「スタッフ登録」に見つかりません');
  // 「取引先一覧」の取引先を選んだとき（LINE 未登録で、名前が取引先と同じ）は、同じ日のほかの日程にも確定で入れられる
  var isPartner = !staff && partnerList_().some(function (p) { return clientKey_(p.name) === clientKey_(req.name); });
  var results = withLock_(function () {
    var jobs = readAll_(JOB_SHEET);
    var apps = readAll_(APPLY_SHEET).map(function (x) { return x.rec; });
    var out = slotIds.map(function (id) {
      var slot = null;
      for (var i = 0; i < jobs.length && !slot; i++) if (jobs[i].rec.slotId === id) slot = jobs[i];
      var label = slot ? slotLabel_(slot.rec) + ' ' + str_(slot.rec.title) : id;
      var error = manualApplyError_(apps, slot && slot.rec, staff, req, isPartner);
      if (error) return { label: label, error: error };
      // 取引先は人数分の行を入れる（1行＝1人）
      var count = isPartner ? Math.max(1, Math.min(30, Math.floor(Number(req.count) || 1))) : 1;
      var recs = [];
      for (var n = 0; n < count; n++) recs.push(manualApplyRecord_(slot.rec, staff, req, now_()));
      var row = appendRecords_(APPLY_SHEET, recs);
      recs.forEach(function (rec) { apps.push(rec); }); // 同じ日に2つ確定にしないよう、続きの判定に入れる
      return { label: label + (count > 1 ? '（' + count + '人）' : ''), row: row, rec: recs[0] };
    });
    recountSlots_(); // 「案件一覧」の応募人数・確定人数
    syncAttendance_(); // 確定で追加した人を「出勤者リスト」に
    return out;
  });

  // 確定の連絡は、まとめて1回で送る（1回に5通まで）
  var added = results.filter(function (r) { return r.rec; });
  var notify = staff && req.notify && req.status === APPLY_STATUS.CONFIRMED && added.length;
  var sent = true;
  if (notify) {
    var texts = added.map(function (r) { return textMessage_(applyConfirmedText_(r.rec)); });
    for (var i = 0; i < texts.length; i += 5) {
      if (!pushMessage_(staff.userId, texts.slice(i, i + 5))) sent = false;
    }
    added.forEach(function (r) {
      updateCells_(APPLY_SHEET, r.row, sent ? { notifiedAt: now_() }
        : { notifiedAt: '連絡なし（手動で追加）', adminMemo: appendMemo_(r.rec.adminMemo, '確定の連絡を送れませんでした：' + lastLineError_) });
    });
  }
  var name = staff ? fullName_(staff) : str_(req.name);
  var lines = results.map(function (r) {
    return r.rec ? '✓ ' + r.label + '（' + r.row + '行目）' : '✗ ' + r.label + '：' + r.error;
  });
  return {
    ok: added.length,
    failed: results.length - added.length,
    text: name + ' さんを「' + req.status + '」で' + added.length + '件追加しました。' +
      (notify ? (sent ? 'LINE で確定の連絡を送りました。' : 'LINE の連絡は送れませんでした（管理メモを確認してください）。') : '') +
      '\n' + lines.join('\n')
  };
}

// ---- 詳細連絡（DetailSend.html から呼ぶ） ----

function showDetailSend() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('DetailSend').setWidth(1000).setHeight(780);
  SpreadsheetApp.getUi().showModalDialog(html, '確定した人に詳細連絡を送る');
}

/** 確定した応募を、案件・日程ごと、スタッフごとにまとめる（日程が過ぎたものは除く）。caseId は「案件ID|日程」 */
function confirmedByCase_(now) {
  var today = ymd_(now);
  var slots = {};
  readAll_(JOB_SHEET).forEach(function (x) { if (x.rec.slotId) slots[x.rec.slotId] = x.rec; });
  var cases = {};
  var order = [];
  readAll_(ATTEND_SHEET).forEach(function (x) {
    var a = x.rec;
    a._row = x.row;
    if (a.status !== APPLY_STATUS.CONFIRMED || !a.userId || !slots[a.slotId]) return;
    var d = parseYmd_(a.date);
    if (d && ymd_(d) < today) return;
    var key = detailGroupKey_(a);
    if (!cases[key]) { cases[key] = { caseId: key, realCaseId: a.caseId, staff: {}, staffOrder: [] }; order.push(key); }
    var c = cases[key];
    if (!c.staff[a.userId]) { c.staff[a.userId] = { userId: a.userId, name: a.name, apps: [] }; c.staffOrder.push(a.userId); }
    c.staff[a.userId].apps.push(a);
  });
  var dateOf = function (id) { return id.slice(id.indexOf('|') + 1); };
  order.sort(function (a, b) { return dateOf(a) < dateOf(b) ? -1 : dateOf(a) > dateOf(b) ? 1 : 0; });
  return order.map(function (id) {
    var c = cases[id];
    c.staffList = c.staffOrder.map(function (u) {
      var s = c.staff[u];
      s.slots = s.apps.map(function (a) { return slots[a.slotId]; });
      return s;
    });
    c.first = c.staffList[0].slots[0];
    return c;
  });
}

/** 画面を開いたとき：送れる案件と、入力欄の初期値 */
function detailSendInit() {
  var selected = {};
  var sh = SpreadsheetApp.getActiveSheet();
  // 「出勤者リスト」か「案件応募」で行を選んでから開くと、その案件・日程を選んでおく
  if (sh && (sh.getName() === ATTEND_SHEET || sh.getName() === APPLY_SHEET)) {
    var header = headerMap_(sh);
    (sh.getActiveRangeList() ? sh.getActiveRangeList().getRanges() : []).forEach(function (range) {
      if (range.getRow() < 2 || header['案件ID'] === undefined || header['日程'] === undefined) return;
      var ids = sh.getRange(range.getRow(), header['案件ID'] + 1, range.getNumRows(), 1).getValues();
      var dates = sh.getRange(range.getRow(), header['日程'] + 1, range.getNumRows(), 1).getValues();
      ids.forEach(function (v, i) { if (v[0]) selected[detailGroupKey_({ caseId: v[0], date: dates[i][0] })] = true; });
    });
  }
  return {
    cases: confirmedByCase_(new Date()).map(function (c) {
      return {
        caseId: c.caseId, title: c.first.title + '　' + jpDate_(c.first), selected: !!selected[c.caseId], fields: detailDefaults_(c.first),
        staff: c.staffList.map(function (s) {
          var sent = s.apps.filter(function (a) { return a.detailSentAt; }).length === s.apps.length;
          return {
            userId: s.userId, name: s.name, dates: s.slots.map(jpDate_).join('・'), sent: sent,
            fare: s.apps[0].fare === '' ? '' : String(s.apps[0].fare), departure: String(s.apps[0].departure || '')
          };
        })
      };
    })
  };
}

function findConfirmedCase_(caseId) {
  var c = confirmedByCase_(new Date()).filter(function (x) { return x.caseId === caseId; })[0];
  if (!c) throw new Error('確定した人がいない案件です（「案件応募」で状態を「確定」にしてから送ってください）');
  return c;
}

/** 文面のプレビュー（選んだスタッフ、いなければ最初のスタッフの日程で） */
function detailPreview(req) {
  var c = findConfirmedCase_(req.caseId);
  var s = c.staffList.filter(function (x) { return x.userId === req.userId; })[0] || c.staffList[0];
  var images = (req.fields.images || []).slice(0, DETAIL_MAX_IMAGES);
  return {
    name: s.name, text: detailText_(req.fields, s.slots), request: travelRequestText_(str_(req.fields.title), s.slots),
    images: images.map(driveImageUrl_)
  };
}

/** 詳細連絡と、交通費・出発時間の返信のお願いを送る */
function detailSend(req) {
  var c = findConfirmedCase_(req.caseId);
  var ids = req.userIds || [];
  var targets = c.staffList.filter(function (s) { return ids.indexOf(s.userId) >= 0; });
  if (!targets.length) throw new Error('送る人を選んでください');
  var f = req.fields;
  if ((f.images || []).length > DETAIL_MAX_IMAGES) throw new Error('画像は' + DETAIL_MAX_IMAGES + '枚までです');
  if ((f.pdfs || []).length > DETAIL_MAX_PDFS) throw new Error('PDF は' + DETAIL_MAX_PDFS + 'つまでです');

  // 集合場所などは「案件一覧」のその日程の行にも保存しておく（次に送るときの初期値になる）
  readAll_(JOB_SHEET).forEach(function (x) {
    if (detailGroupKey_(x.rec) !== c.caseId) return;
    var changes = {};
    var saved = { meetingPlace: str_(f.meetingPlace), meetingTime: str_(f.meetingTime), meetingNote: str_(f.meetingNote),
      contactName: str_(f.contactName), contactPhone: str_(f.contactPhone), detailImages: (f.images || []).join(','),
      detailPdfs: formatPdfList_(f.pdfs) };
    Object.keys(saved).forEach(function (k) {
      if (saved[k] !== str_(x.rec[k])) changes[k] = saved[k];
    });
    if (Object.keys(changes).length) updateCells_(JOB_SHEET, x.row, changes);
  });

  var sent = [], failed = [];
  targets.forEach(function (s) {
    var ok = pushMessage_(s.userId, detailMessages_(f, s.slots));
    if (ok) {
      sent.push(s.name);
      // 送り直したときは、前の返信を消して、もう一度返信してもらう
      s.apps.forEach(function (a) {
        updateCells_(ATTEND_SHEET, a._row, {
          workStatus: WORK_STATUS.DETAIL_SENT, detailSentAt: now_(), fare: '', departure: '', travelRepliedAt: '',
          departCheckSentAt: '', departAnswer: '', departAnsweredAt: '', departAlertAt: ''
        });
      });
    } else {
      failed.push(s.name + ' さん：' + (lastLineError_ || '理由はシート「エラーログ」を確認してください'));
      logError_('詳細連絡：' + s.name, s.userId, new Error(lastLineError_ || 'LINE への送信に失敗しました'));
    }
  });
  return { sent: sent, failed: failed };
}

// ---- 当社からのキャンセル（CancelSend.html から呼ぶ） ----

function showCancelSend() {
  jobSheets_();
  var html = HtmlService.createHtmlOutputFromFile('CancelSend').setWidth(860).setHeight(700);
  SpreadsheetApp.getUi().showModalDialog(html, '確定した人にキャンセルの連絡を送る');
}

/** 画面を開いたとき：確定した人がいる案件・日程（行を選んでから開くと、その案件を選んでおく）と、文言の初期値 */
function cancelSendInit() {
  var d = detailSendInit();
  return {
    defaultText: COMPANY_CANCEL_DEFAULT_TEXT,
    cases: d.cases.map(function (c) {
      return { caseId: c.caseId, title: c.title, selected: c.selected, staff: c.staff.map(function (s) { return { userId: s.userId, name: s.name, dates: s.dates }; }) };
    })
  };
}

function cancelPreview(req) {
  var c = findConfirmedCase_(req.caseId);
  var s = c.staffList.filter(function (x) { return x.userId === req.userId; })[0] || c.staffList[0];
  return { name: s.name, text: companyCancelText_(s.name, s.slots, req.text) };
}

/**
 * 選んだ人にキャンセルの連絡を送り、送れた人の「案件応募」を「キャンセル」にする
 * （「出勤者リスト」は自動で「取消」になり、「案件一覧」の確定人数も数え直す）
 */
function cancelSend(req) {
  if (!str_(req.text)) throw new UserError('キャンセルの文言を入れてください');
  var c = findConfirmedCase_(req.caseId);
  var ids = req.userIds || [];
  var targets = c.staffList.filter(function (s) { return ids.indexOf(s.userId) >= 0; });
  if (!targets.length) throw new UserError('キャンセルする人を選んでください');
  var apps = readAll_(APPLY_SHEET);
  var sent = [], failed = [];
  targets.forEach(function (s) {
    var slotIds = s.apps.map(function (a) { return a.slotId; });
    if (pushMessage_(s.userId, [textMessage_(companyCancelText_(s.name, s.slots, req.text))])) {
      sent.push(s.name);
      apps.forEach(function (x) {
        if (x.rec.userId !== s.userId || slotIds.indexOf(x.rec.slotId) < 0 || x.rec.status !== APPLY_STATUS.CONFIRMED) return;
        updateCells_(APPLY_SHEET, x.row, {
          status: APPLY_STATUS.COMPANY_CANCELLED, cancelNotifiedAt: now_(),
          adminMemo: appendMemo_(x.rec.adminMemo, '当社からキャンセル（LINEで連絡済み）')
        });
      });
    } else {
      failed.push(s.name + ' さん：' + (lastLineError_ || '理由はシート「エラーログ」を確認してください'));
      logError_('キャンセルの連絡：' + s.name, s.userId, new Error(lastLineError_ || 'LINE への送信に失敗しました'));
    }
  });
  if (sent.length) {
    try {
      syncAttendance_(); // 「出勤者リスト」を「取消」に
    } catch (err) {
      logError_('出勤者リストの更新', '', err);
    }
    recountSlots_();
  }
  return { sent: sent, failed: failed };
}

/** 詳細連絡の画像を保存するドライブのフォルダ（提出書類とは別。中の画像は「リンクを知っている全員」が見られる） */
function detailImageFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('DETAIL_IMAGE_FOLDER_ID');
  if (id) {
    try {
      return DriveApp.getFolderById(id);
    } catch (err) {
      // 消された場合は作り直す
    }
  }
  var folder = DriveApp.createFolder('セブンハーツ_詳細連絡の画像');
  props.setProperty('DETAIL_IMAGE_FOLDER_ID', folder.getId());
  return folder;
}

/** 画面で選んだ画像（画面で縮小済みの JPEG / PNG）をドライブに保存し、LINE で送れるようにする */
function uploadDetailImage(img) {
  var type = str_(img && img.mimeType);
  if (['image/jpeg', 'image/png'].indexOf(type) < 0) throw new Error('画像は JPEG か PNG にしてください');
  var bytes = Utilities.base64Decode(String(img.data || ''));
  if (bytes.length > 10 * 1024 * 1024) throw new Error('画像が大きすぎます（10MBまで）');
  var file = detailImageFolder_().createFile(Utilities.newBlob(bytes, type, str_(img.name) || 'image'));
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (err) {
    file.setTrashed(true);
    throw new Error('画像を「リンクを知っている全員」に共有できませんでした。Google Workspace の管理者がリンクでの共有を禁止している可能性があります（' + err.message + '）');
  }
  return { id: file.getId(), url: driveImageUrl_(file.getId()) };
}

/** 画面で選んだ PDF をドライブに保存し、リンクを知っている全員が見られるようにする（詳細連絡の本文にリンクを入れる） */
function uploadDetailPdf(pdf) {
  if (str_(pdf && pdf.mimeType) !== 'application/pdf') throw new Error('PDF ファイルを選んでください');
  var bytes = Utilities.base64Decode(String(pdf.data || ''));
  if (bytes.length > 10 * 1024 * 1024) throw new Error('PDF が大きすぎます（10MBまで）');
  var name = str_(pdf.name) || '資料.pdf';
  var file = detailImageFolder_().createFile(Utilities.newBlob(bytes, 'application/pdf', name));
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (err) {
    file.setTrashed(true);
    throw new Error('PDF を「リンクを知っている全員」に共有できませんでした。Google Workspace の管理者がリンクでの共有を禁止している可能性があります（' + err.message + '）');
  }
  return { id: file.getId(), name: name, url: driveFileUrl_(file.getId()) };
}

// ---- 交通費・出発時間の返信（Webhook の onText_ から） ----

/** 返信として受け付けたら true（返信を待っていない人や、読めない文章なら false で、担当者が手で対応する） */
/** 「出勤者リスト」があるか（新しい版の setup の前は、出発確認などの返信を受け付けずに担当者に任せる） */
function attendReady_() {
  return !!spreadsheet_().getSheetByName(ATTEND_SHEET);
}

function handleTravelReply_(ev, userId, text) {
  var r = parseTravelReply_(text);
  if (r.fare === null && !r.departure) return false;
  if (!attendReady_()) return false;
  var reply = withLock_(function () {
    var apps = readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
    var groups = travelPending_(apps, userId, new Date());
    if (!groups.length) return '';
    var target = groups[0];
    var fare = r.fare !== null ? r.fare : toNum_(target[0].fare);
    var departure = r.departure || normalizeTime_(target[0].departure);
    target.forEach(function (a) {
      var f = {};
      if (fare !== null) f.fare = fare;
      if (departure) f.departure = departure;
      if (fare !== null && departure) f.travelRepliedAt = now_();
      // 出発時間がわかったら「出発時間確認済」（出発時間になると出発確認を送る）
      if (departure) f.workStatus = WORK_STATUS.DEPART_TIME_OK;
      updateCells_(ATTEND_SHEET, a._row, f);
    });
    // 交通費が入ったら振込総額を計算し直す
    if (fare !== null) {
      try {
        recalcPayRows_(target.map(function (a) { return a._row; }));
      } catch (err) {
        logError_('振込総額の計算（交通費の返信）', userId, err); // 返信の受け付けは止めない
      }
    }
    var done = fare !== null && departure;
    return travelReplyText_(target, fare, departure, done && groups[1] ? groups[1] : null);
  });
  if (!reply) return false;
  replyMessage_(ev.replyToken, [textMessage_(reply)]);
  return true;
}

// ---- 「案件応募」の列の移行・時間の同期・出発確認 ----

/** 以前の「案件応募」（G列「時間」に「08:30〜15:30」）を「開始時間」「終了時間」の2列にする */
function migrateApplyColumns_(sh) {
  if (!sh || !sh.getLastColumn()) return;
  splitColumn_(sh, '時間', '開始時間', '終了時間', function (v) {
    var p = v.split(/[〜~～-]/);
    return [normalizeTime_(p[0]), normalizeTime_(p[1] || '')];
  });
  // 「状態」に入っていた勤務の進み具合（詳細送付済など）を、隣の「勤務ステータス」に移す
  splitColumn_(sh, '状態', '状態', '勤務ステータス', function (v) {
    return applyStatusSplit_(v);
  });
  // 予定の時間と実際の時間を区別する：「開始時間」「終了時間」→「開始予定時間」「終了予定時間」
  [['開始時間', '開始予定時間'], ['終了時間', '終了予定時間']].forEach(function (p) {
    var h = headerMap_(sh);
    if (h[p[0]] !== undefined && h[p[1]] === undefined) sh.getRange(1, h[p[0]] + 1, 1, 1).setValues([[p[1]]]);
  });
  // 実際の勤務・給与の列は「出勤者リスト」にある（以前の「案件応募」にあった分は migrateToAttendance_ で移す）
}

/** 「案件応募」「出勤者リスト」の日程・開始時間・終了時間・取引先・場所を「案件一覧」に合わせる（案件一覧を編集したとき・1分ごと） */
function syncApplyTimes_() {
  var ss = spreadsheet_();
  if (!ss.getSheetByName(APPLY_SHEET) || !ss.getSheetByName(JOB_SHEET)) return;
  fixDuplicateSlotIds_();
  var slots = slotsById_();
  [APPLY_SHEET, ATTEND_SHEET].forEach(function (name) {
    if (!ss.getSheetByName(name)) return;
    var rows = readAll_(name).map(function (x) { x.rec._row = x.row; return x.rec; });
    applyTimeChanges_(rows, slots).forEach(function (c) { updateCells_(name, c.row, c.fields); });
  });
  recountSlots_();
}

/** 行のコピーで同じになった枠IDを付け直す（「案件一覧」の編集時・1分ごと・手動追加の画面を開いたとき） */
function fixDuplicateSlotIds_() {
  var jobs = readAll_(JOB_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  var apps = readAll_(APPLY_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
  var fixes = duplicateSlotFixes_(jobs, apps);
  // 「出勤者リスト」の行も同じように付け直す（「案件応募」と結びついたままにするため）
  var attendFixes = spreadsheet_().getSheetByName(ATTEND_SHEET)
    ? duplicateSlotFixes_(jobs, readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; })).apps : [];
  fixes.jobs.forEach(function (f) { updateCells_(JOB_SHEET, f.row, { slotId: f.slotId }); });
  fixes.apps.forEach(function (f) { updateCells_(APPLY_SHEET, f.row, { slotId: f.slotId }); });
  attendFixes.forEach(function (f) { updateCells_(ATTEND_SHEET, f.row, { slotId: f.slotId }); });
  return fixes.jobs.length;
}

/** 「案件一覧」を手で編集したとき（onStatusEdit から） */
function onJobSheetEdit_(e) {
  var header = headerMap_(e.range.getSheet());
  var cols = ['日程', '開始時間', '終了時間', '枠ID', '取引先名', '場所'].filter(function (l) { return header[l] !== undefined; })
    .map(function (l) { return header[l] + 1; });
  var from = e.range.getColumn(), to = e.range.getLastColumn();
  if (!cols.some(function (c) { return c >= from && c <= to; })) return;
  syncApplyTimes_();
}

/** 1分ごと（runScheduler から）：時間の同期・出勤者リストの更新・給与と請求の見直し・出発確認・終了確認 */
function runJobScheduler_(now) {
  var ss = spreadsheet_();
  var attend = ss.getSheetByName(ATTEND_SHEET);
  // 「出勤者リスト」がまだない（setup 前）ときは何もしない（新しい版の setup が自動で作る）
  if (!attend) return;
  var header = headerMap_(attend);
  // setup を実行し直していない（列がない）と送信の記録が残せず、1分ごとに送り続けてしまうため何もしない
  var needed = ['勤務ステータス', '開始予定時間', '出発確認の送信日時', '担当者への通知日時', '終了確認の送信日時', '終了報告の日時'];
  if (needed.some(function (l) { return header[l] === undefined; })) return;
  syncApplyTimes_();
  try {
    fillMonths_(); // 日程を変えた・手で足した行の「月」
  } catch (err) {
    console.error('fill months failed', err && err.stack || err);
  }
  try {
    syncAttendance_();
  } catch (err) {
    console.error('attendance sync failed', err && err.stack || err);
    logError_('出勤者リストの更新（1分ごと）', '', err);
  }
  try {
    syncPayRows_();
  } catch (err) {
    console.error('pay sync failed', err && err.stack || err);
    logError_('出勤者リスト：給与・請求の計算（1分ごと）', '', err);
  }
  try {
    syncFreeeBillStatus_(); // 1時間に1回
  } catch (err) {
    console.error('freee status sync failed', err && err.stack || err);
  }
  try {
    syncWorkCalendar_(now);
  } catch (err) {
    console.error('work calendar failed', err && err.stack || err);
    logError_('勤務スタッフのカレンダー', '', err);
  }
  readAll_(ATTEND_SHEET).forEach(function (x) {
    var app = x.rec;
    if (!app.userId) return;
    if (endCheckDue_(app, now)) {
      try {
        // 送れなかったときも記録して、1分ごとに送り直し続けないようにする
        var ok = pushMessage_(app.userId, [textMessage_(endCheckText_())]);
        var f = { endCheckSentAt: now_() };
        if (!ok) f.adminMemo = appendMemo_(app.adminMemo, '終了確認を送れませんでした：' + lastLineError_);
        updateCells_(ATTEND_SHEET, x.row, f);
      } catch (err) {
        logError_('終了確認', app.userId, err);
      }
    }
    var action = departureAction_(app, now);
    if (!action) return;
    try {
      if (action === 'check') {
        if (pushMessage_(app.userId, [departureCheckMessage_(app)])) {
          updateCells_(ATTEND_SHEET, x.row, { workStatus: WORK_STATUS.DEPART_CHECKING, departCheckSentAt: now_() });
        } else {
          updateCells_(ATTEND_SHEET, x.row, { departCheckSentAt: now_(), adminMemo: appendMemo_(app.adminMemo, '出発確認を送れませんでした：' + lastLineError_) });
          sendDepartureAlert_(app, '出発確認を LINE で送れませんでした');
        }
      } else if (action === 'alert') {
        sendDepartureAlert_(app, '出発確認を送ってから' + DEPART_ALERT_MINUTES + '分たっても返信がありません');
        updateCells_(ATTEND_SHEET, x.row, { departAlertAt: now_() });
      }
    } catch (err) {
      console.error('departure check failed', action, app.userId, err && err.stack || err);
      logError_('出発確認：' + action, app.userId, err);
    }
  });
}

/** 担当者（ADMIN_EMAIL）にメールで知らせる。未設定ならエラーログに残す */
function sendDepartureAlert_(app, reason) {
  var to = getConfig_().adminEmail;
  var mail = departureAlertMail_(app, reason, spreadsheet_().getUrl());
  if (!to) {
    logError_('出発確認（ADMIN_EMAIL が未設定のためメールを送れません）', app.userId, new Error(mail.subject));
    return;
  }
  MailApp.sendEmail(to, mail.subject, mail.body);
}

/** 出発確認への回答（ボタン「はい」「いいえ」、または「はい」「いいえ」と文字で送ったとき） */
function answerDeparture_(ev, userId, slotId, yes) {
  if (!attendReady_()) return false;
  // 枠IDを振り直す前に送った出発確認のボタンでも答えられるように、今の枠IDに直す
  if (slotId) { var found = findSlot_(slotId); if (found) slotId = found.rec.slotId; }
  var result = withLock_(function () {
    var target = null;
    readAll_(ATTEND_SHEET).forEach(function (x) {
      var a = x.rec;
      if (a.userId !== userId || a.status !== APPLY_STATUS.CONFIRMED || a.workStatus !== WORK_STATUS.DEPART_CHECKING) return;
      if (slotId && a.slotId !== slotId) return;
      a._row = x.row;
      // 文字で答えたときは、いちばん最近に確認を送ったものへの回答とみなす
      if (!target || str_(a.departCheckSentAt) > str_(target.departCheckSentAt)) target = a;
    });
    if (!target) return null;
    var fields = { departAnswer: yes ? 'はい' : 'いいえ', departAnsweredAt: now_() };
    if (yes) fields.workStatus = WORK_STATUS.DEPART_OK;
    updateCells_(ATTEND_SHEET, target._row, fields);
    return target;
  });
  if (!result) return false;
  replyMessage_(ev.replyToken, [textMessage_(yes ? departureYesText_() : departureNoText_())]);
  if (!yes) {
    try {
      sendDepartureAlert_(result, '出発確認に「いいえ」と回答がありました');
      updateCells_(ATTEND_SHEET, result._row, { departAlertAt: now_() });
    } catch (err) {
      logError_('出発確認：いいえ', userId, err);
    }
  }
  return true;
}

/** ボタンが押されたとき（Webhook の onPostback_ から） */
function onDeparturePostback_(ev, userId, params) {
  if (params.dep !== 'yes' && params.dep !== 'no') return;
  if (!answerDeparture_(ev, userId, params.s, params.dep === 'yes')) {
    replyMessage_(ev.replyToken, [textMessage_('ご回答ありがとうございます。')]);
  }
}

/** 終了確認への返信（Webhook の onText_ から）。終了報告として受け付けたら true */
function handleEndReport_(ev, userId, text) {
  if (!attendReady_()) return false;
  var hit = withLock_(function () {
    var apps = readAll_(ATTEND_SHEET).map(function (x) { x.rec._row = x.row; return x.rec; });
    var t = endReportTarget_(apps, userId, new Date());
    if (!t) return null;
    var report = t.mode === 'report' ? text : str_(t.app.endReport) + '\n' + text;
    var f = { endReport: report.slice(0, 2000) };
    if (t.mode === 'report') f.endReportAt = now_();
    // 報告の開始・終了・休憩を勤務開始時間・勤務終了時間・休憩時間に入れる（手で直した列は変えない）
    var times = workReportFills_(t.app, text, t.mode === 'append' ? str_(t.app.endReport) : '');
    Object.keys(times).forEach(function (k) { f[k] = times[k]; });
    // 請求開始・終了時間も、手で変えていなければ勤務の時間に合わせる
    var olds = {};
    BILL_TIME_PAIRS.forEach(function (p) { if (times[p[0]] !== undefined) olds[p[0]] = t.app[p[0]]; });
    var bills = billTimeFills_(Object.assign({}, t.app, times), olds);
    Object.keys(bills).forEach(function (k) { f[k] = bills[k]; });
    updateCells_(ATTEND_SHEET, t.app._row, f);
    if (Object.keys(times).length) {
      try {
        recalcPayRows_([t.app._row]); // 実働時間・給与・請求の時間を計算し直し、予定と違う時間を黄色に
      } catch (err) {
        logError_('終了報告の勤務時間の計算', userId, err);
      }
    }
    return t;
  });
  if (!hit) return false;
  if (hit.mode === 'report') replyMessage_(ev.replyToken, [textMessage_(endThanksText_())]);
  return true;
}

/** 「はい」「いいえ」と文字で送ったとき。出発確認中でなければ false（ほかの処理・担当者の対応へ） */
function handleDepartureText_(ev, userId, text) {
  var m = /^\s*(はい|いいえ)[。！!、\s]*$/.exec(text);
  if (!m) return false;
  return answerDeparture_(ev, userId, '', m[1] === 'はい');
}


// ---- 「勤務スタッフ」カレンダー ----

/** 確定したスタッフの勤務を登録するカレンダー（WORK_CALENDAR_ID があればその ID、空なら「勤務スタッフ」という名前のカレンダー） */
function workCalendar_() {
  var id = getConfig_().workCalendarId;
  var cal = id ? CalendarApp.getCalendarById(id) : calendarByName_(WORK_CALENDAR_NAME);
  if (!cal && id) throw new Error('カレンダー「' + id + '」が見つからないか、編集の権限がありません（スクリプト プロパティ WORK_CALENDAR_ID を確認してください）');
  if (!cal) throw new Error('Google カレンダーに「' + WORK_CALENDAR_NAME + '」という名前のカレンダーがありません。setup を実行した人' + scriptUserText_() + 'のアカウントで作るか、共有して「予定の変更」の権限を付けてください。今見えるカレンダー：' + calendarNames_());
  return cal;
}

/**
 * 1分ごと（runJobScheduler_ から）：「案件応募」で確定した人の勤務を「勤務スタッフ」カレンダーに入れる。
 * 確定 → 予定を作る、日程・時間・案件・氏名が変わる → 作り直す、見送り・辞退・欠勤 → 消す。
 * うまくいかなかったときは1時間待ってからやり直す（同じエラーを1分ごとに記録し続けないため）
 */
function syncWorkCalendar_(now) {
  var cfg = getConfig_();
  if (cfg.workCalendarId.toLowerCase() === 'off') return;
  var sh = sheet_(ATTEND_SHEET);
  var header = headerMap_(sh);
  if (header['勤務カレンダー予定ID'] === undefined || header['勤務カレンダーに登録した内容'] === undefined) return; // setup 前
  var cache = CacheService.getScriptCache();
  if (cache.get('wcal:all')) return;
  var todo = readAll_(ATTEND_SHEET).map(function (x) {
    return { row: x.row, app: x.rec, action: workCalendarAction_(x.rec, now) };
  }).filter(function (t) {
    return t.action && !cache.get('wcal:' + t.row + ':' + str_(t.app.slotId));
  }).slice(0, WORK_CALENDAR_MAX_PER_RUN);
  if (!todo.length) return;

  var calendar;
  try {
    calendar = workCalendar_();
  } catch (err) {
    cache.put('wcal:all', '1', 3600); // カレンダーそのものが使えない（ない・権限・WORK_CALENDAR_ID の誤り）
    throw new Error(err.message + '（1時間後にやり直します）');
  }
  var slots = {};
  readAll_(JOB_SHEET).forEach(function (x) { if (x.rec.slotId) slots[x.rec.slotId] = x.rec; });
  var sheetUrl = spreadsheet_().getUrl() + '#gid=' + sh.getSheetId();

  todo.forEach(function (t) {
    try {
      // 作り直すときも、前の予定を消してから作る（終日 ⇔ 時間の予定の切り替えもあるため）
      if (str_(t.app.workEventId)) {
        var old = findEvent_(calendar, t.app.workEventId);
        if (old) old.deleteEvent();
      }
      if (t.action === 'delete') {
        updateCells_(ATTEND_SHEET, t.row, { workEventId: '', workEventKey: '' });
        return;
      }
      var spec = workEventSpec_(t.app, slots[t.app.slotId], sheetUrl);
      var opts = { description: spec.description, location: spec.location };
      var ev = spec.allDay
        ? calendar.createAllDayEvent(spec.title, spec.start, opts)
        : calendar.createEvent(spec.title, spec.start, spec.end, opts);
      updateCells_(ATTEND_SHEET, t.row, { workEventId: ev.getId(), workEventKey: workEventKey_(t.app) });
    } catch (err) {
      console.error('work calendar sync failed', t.action, t.app.name, err && err.stack || err);
      logError_('勤務スタッフのカレンダー：' + t.action + ' ' + str_(t.app.name) + ' ' + str_(t.app.date) + '（1時間後にやり直します）', t.app.userId, err);
      cache.put('wcal:' + t.row + ':' + str_(t.app.slotId), '1', 3600);
    }
  });
}

// ---- 売上ダッシュボード ----

/** シート「売上ダッシュボード」を作り直す（毎朝のトリガーと、メニューから） */
function updateSalesDashboard() {
  var ss = spreadsheet_();
  if (!ss.getSheetByName(JOB_SHEET)) throw new Error('シート「' + JOB_SHEET + '」がありません。setup を実行してください');
  var now = new Date();
  var nowYm = now.getFullYear() + '/' + pad2_(now.getMonth() + 1);
  var attends = ss.getSheetByName(ATTEND_SHEET) ? readAll_(ATTEND_SHEET).map(function (x) { return x.rec; }) : [];
  var d = salesDashboard_(readAll_(JOB_SHEET).map(function (x) { return x.rec; }), attends, nowYm);
  var t = salesDashboardRows_(d, now_().slice(0, 16));

  var sh = ss.getSheetByName(SALES_DASHBOARD_SHEET) || ss.insertSheet(SALES_DASHBOARD_SHEET);
  sh.getCharts().forEach(function (c) { sh.removeChart(c); });
  sh.clear();
  if (sh.getMaxColumns() < t.width) sh.insertColumnsAfter(sh.getMaxColumns(), t.width - sh.getMaxColumns());
  applySheetFont_(sh);
  sh.getRange(1, 1, t.rows.length, t.width).setValues(t.rows);
  t.titles.forEach(function (r) { sh.getRange(r + 1, 1).setFontWeight('bold').setFontColor('#381e19'); });
  t.notes.forEach(function (r) { sh.getRange(r + 1, 1).setFontColor('#6f625b').setWrap(false); });
  t.heads.forEach(function (r) {
    sh.getRange(r + 1, 1, 1, t.width).setFontWeight('bold').setBackground('#f3e5f5').setHorizontalAlignment('center');
  });
  t.totals.forEach(function (r) { sh.getRange(r + 1, 1, 1, t.width).setFontWeight('bold').setBackground('#faf7f5'); });
  t.money.forEach(function (m) { sh.getRange(m[0] + 1, m[1], 1, m[2]).setNumberFormat('¥#,##0'); });
  // 差額：マイナス（依頼より少ない）は赤
  t.diffs.forEach(function (m) { sh.getRange(m[0] + 1, m[1], 1, m[2]).setNumberFormat('+¥#,##0;[Red]-¥#,##0;¥0'); });
  t.counts.forEach(function (m) { sh.getRange(m[0] + 1, m[1], 1, m[2]).setNumberFormat('#,##0'); });
  t.pct.forEach(function (p) { sh.getRange(p[0] + 1, p[1], 1, p[2] || 1).setNumberFormat('0.0%'); });
  // 今月の列を目立たせる
  var cur = d.months.indexOf(nowYm);
  if (cur >= 0) {
    t.heads.forEach(function (r) { sh.getRange(r + 1, cur + 2).setBackground('#e8d6c2'); });
  }
  sh.setFrozenRows(0);
  sh.setFrozenColumns(1);
  sh.setColumnWidth(1, 260);
  sh.setColumnWidths(2, t.width - 1, 95);

  // グラフ（表の下に並べる）：月ごとの依頼売上と実売上、取引先別の実売上（積み上げ）
  var top = t.rows.length + 2;
  var width = Math.min(1400, 200 + d.months.length * 70);
  t.charts.forEach(function (c) {
    var chart = sh.newChart()
      .setChartType(Charts.ChartType.COLUMN)
      .addRange(sh.getRange(c.headRow + 1, 1, c.toRow - c.headRow + 1, c.cols))
      .setTransposeRowsAndColumns(true)
      .setNumHeaders(1)
      .setOption('isStacked', c.stacked)
      .setOption('title', c.title)
      .setOption('legend', { position: 'right' })
      .setOption('vAxis', { format: '¥#,##0' })
      .setOption('width', width)
      .setOption('height', 380)
      .setPosition(top, 1, 0, 0)
      .build();
    sh.insertChart(chart);
    top += 21; // 380px ≒ 19行 ＋ 間
  });
  return d;
}

/** メニュー「売上ダッシュボードを更新」 */
function updateSalesDashboardNow() {
  updateSalesDashboard();
  spreadsheet_().getSheetByName(SALES_DASHBOARD_SHEET).activate();
}
