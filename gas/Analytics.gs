/**
 * 採用分析（別のスプレッドシート「セブンハーツ採用分析」）。
 * Indeed の応募者CSV ＋ 「スタッフ登録」「出勤者リスト」から、応募 → LINE登録 → 面接 → 採用 → 初勤務 の数を
 * 月別・流入経路別・求人別・属性別に集計します。
 *
 * 個人情報は分析シートに残しません：
 *   氏名・ふりがな・電話番号・メール・住所（市区町村より下）・生年月日・LINEユーザーID は書き込まない。
 *   照合に使う電話番号・ふりがな・LINEユーザーID は、元に戻せない記号（HMAC-SHA256）にしてから使う。
 * 本体のスプレッドシートは読むだけで、何も書き込みません（重くしないため）。
 *
 * このファイルは名前順で最初に読み込まれるので、一番外側で他のファイルの変数（STATUS など）を使わないこと。
 */

var ANALYTICS_TITLE = 'セブンハーツ採用分析';
var ANALYTICS_ID_PROP = 'ANALYTICS_SPREADSHEET_ID';
var ANALYTICS_SALT_PROP = 'ANALYTICS_SALT';
var ANALYTICS_HOUR = 5; // 毎朝この時刻に作り直す

var AN_SHEETS = {
  HOWTO: '使い方',
  SUMMARY: 'サマリー',
  MONTHLY: '月別',
  JOBS: '求人別',
  ATTR: '流入・属性別',
  DROP: '離脱理由',
  COST: '広告費',
  APPLICANTS: '応募者',
  INDEED: 'Indeed取込',
  HISTORY: 'ステータス履歴'
};

/** 段階（この順に進む）。到達段階は 1〜9 */
var AN_STAGES = ['応募', 'LINE案内', 'LINE登録', '書類通過', '面接確定', '面接実施', '採用', '稼働可', '初勤務'];

/** 「Indeed取込」に保存する項目（個人情報なし。照合キーは記号にしたもの） */
var AN_INDEED_COLUMNS = [
  ['appId', '応募ID'], ['appliedAt', '応募日時'], ['channel', '応募経路'], ['media', '応募媒体'],
  ['jobId', '求人ID'], ['jobTitle', '職種名'], ['catchCopy', 'キャッチフレーズ'], ['location', '応募勤務地'],
  ['gender', '性別'], ['ageBand', '年齢層'], ['pref', '都道府県'], ['city', '市区町村'],
  ['indeedStatus', '対応状況'], ['reason', '不合格・辞退理由'], ['interviewAt', '面接日時'],
  ['phoneKey', '照合キー（電話）'], ['kanaKey', '照合キー（ふりがな）'], ['importedAt', '取込日時']
];

/** 「応募者」の列（1人1行） */
var AN_APPLICANT_COLUMNS = [
  ['id', '応募者ID'], ['route', '流入経路'], ['media', '応募媒体'], ['appliedAt', '応募日時'],
  ['month', '応募月'], ['week', '応募週（月曜）'], ['job', '求人'], ['jobId', '求人ID'], ['jobTitle', '職種名'],
  ['catchCopy', 'キャッチフレーズ'], ['gender', '性別'], ['ageBand', '年齢層'], ['pref', '都道府県'], ['city', '市区町村'],
  ['indeedStatus', 'Indeedの対応状況'], ['reason', '不合格・辞退理由'], ['match', 'LINE照合'], ['regId', '登録ID'],
  ['registeredAt', 'LINE登録日時'], ['referral', '当社を知ったきっかけ'], ['status', '現在のステータス'],
  ['stageName', '到達段階'], ['result', '結果'],
  ['f1', '応募'], ['f2', 'LINE案内'], ['f3', 'LINE登録'], ['f4', '書類通過'], ['f5', '面接確定'],
  ['f6', '面接実施'], ['f7', '採用'], ['f8', '稼働可'], ['f9', '初勤務'],
  ['interviewAt', '面接日'], ['firstWork', '初勤務日'], ['workCount', '勤務回数'], ['absentCount', '欠勤回数'],
  ['dReg', '応募→LINE登録（日）'], ['dInterview', '応募→面接（日）'], ['dWork', '応募→初勤務（日）'],
  ['blocked', 'LINEブロック']
];

/* ===================== 計算（シートを使わない。テストあり） ===================== */

/** 日時を「yyyy/MM/dd HH:mm」に（読めなければ ''） */
function anDateTime_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (isNaN(v.getTime())) return '';
    return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
  }
  var m = String(v).match(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})日?(?:[ T　]+(\d{1,2}):(\d{2}))?/);
  if (!m) return '';
  var p = function (n) { return ('0' + n).slice(-2); };
  return m[1] + '/' + p(m[2]) + '/' + p(m[3]) + ' ' + p(m[4] || 0) + ':' + p(m[5] || 0);
}

function anMonth_(dt) { return dt ? dt.slice(0, 7) : ''; }
function anDay_(dt) { return dt ? dt.slice(0, 10) : ''; }

/** 日付の通し番号（日）。時差の影響を受けないように UTC で数える */
function anDayNumber_(dt) {
  if (!dt) return null;
  var m = dt.match(/^(\d{4})\/(\d{2})\/(\d{2})/);
  return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
}

/** その週の月曜日（yyyy/MM/dd） */
function anWeek_(dt) {
  var n = anDayNumber_(dt);
  if (n === null) return '';
  var d = new Date(n * 86400000);
  var dow = (d.getUTCDay() + 6) % 7; // 月曜=0
  var mon = new Date((n - dow) * 86400000);
  var p = function (x) { return ('0' + x).slice(-2); };
  return mon.getUTCFullYear() + '/' + p(mon.getUTCMonth() + 1) + '/' + p(mon.getUTCDate());
}

function anDaysBetween_(a, b) {
  var x = anDayNumber_(a), y = anDayNumber_(b);
  return x === null || y === null ? '' : Math.max(0, y - x);
}

/** 電話番号 → 数字だけ（+81 は 0 に） */
function anPhoneDigits_(v) {
  var d = String(v || '').replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); }).replace(/\D/g, '');
  if (/^81\d{9,10}$/.test(d)) d = '0' + d.slice(2);
  return d.length >= 10 ? d : '';
}

/** ふりがな → カタカナ・空白なし */
function anKana_(v) {
  return String(v || '').replace(/[\s　・]/g, '').replace(/[\u3041-\u3096]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) + 0x60);
  });
}

function anAgeBand_(v) {
  var n = parseInt(String(v || '').replace(/[^\d]/g, ''), 10);
  if (!n || n < 10 || n > 100) return '不明';
  if (n < 20) return '10代';
  if (n < 25) return '20〜24歳';
  if (n < 30) return '25〜29歳';
  if (n < 40) return '30代';
  if (n < 50) return '40代';
  if (n < 60) return '50代';
  return '60歳以上';
}

/** 住所 → [都道府県, 市区町村（市・郡・東京の区まで）]。番地などは捨てる */
function anPlace_(v) {
  var s = String(v || '').replace(/（国：.*?）/g, '').replace(/[\s　]/g, '');
  var m = s.match(/^(北海道|東京都|京都府|大阪府|.{2,3}県)(.*)$/);
  if (!m) return ['不明', ''];
  var city = (m[2].match(/^(.+?郡.+?[町村]|.+?市|.+?区|.+?[町村])/) || [''])[0];
  return [m[1], city];
}

function anGender_(v) {
  var s = String(v || '');
  if (/女/.test(s)) return '女性';
  if (/男/.test(s)) return '男性';
  return s ? 'その他・回答なし' : '不明';
}

/** Indeed の媒体 → 流入経路 */
function anRouteOfMedia_(media) {
  var s = String(media || '');
  if (/indeed/i.test(s)) return 'Indeed';
  if (/ホームページ|HP/i.test(s)) return '採用ホームページ';
  return s || 'その他';
}

/**
 * Indeed の CSV（1行目が見出しの2次元配列）→ 保存用の記録（個人情報なし）。
 * hash(文字) は照合キーを作る関数。
 */
function anIndeedRecords_(rows, hash, importedAt) {
  if (!rows || rows.length < 2) return [];
  var head = rows[0].map(function (h) { return String(h).replace(/^\uFEFF/, '').trim(); });
  var col = function (name) { return head.indexOf(name); };
  if (col('応募ID') < 0 || col('応募日時') < 0) throw new Error('Indeed の応募者CSVではないようです（「応募ID」「応募日時」の列がありません）');
  var get = function (r, name) { var i = col(name); return i >= 0 && r[i] !== undefined ? String(r[i]).trim() : ''; };
  var out = [];
  rows.slice(1).forEach(function (r) {
    var appId = get(r, '応募ID');
    if (!appId) return;
    var place = anPlace_(get(r, '住所'));
    var phone = anPhoneDigits_(get(r, '電話番号'));
    var kana = anKana_(get(r, 'ふりがな'));
    out.push({
      appId: appId,
      appliedAt: anDateTime_(get(r, '応募日時')),
      channel: get(r, '応募経路'),
      media: get(r, '応募媒体'),
      jobId: get(r, '応募求人ID'),
      jobTitle: get(r, '職種名'),
      catchCopy: get(r, 'キャッチフレーズ'),
      location: get(r, '応募勤務地'),
      gender: anGender_(get(r, '性別')),
      ageBand: anAgeBand_(get(r, '年齢')),
      pref: place[0],
      city: place[1],
      indeedStatus: get(r, '対応状況') || '未対応',
      reason: get(r, '不合格・辞退理由'),
      interviewAt: anDateTime_(get(r, '面接日時')),
      phoneKey: phone ? hash('tel:' + phone) : '',
      kanaKey: kana ? hash('kana:' + kana) : '',
      importedAt: importedAt || ''
    });
  });
  return out;
}

/** 保存済みの記録に新しい取込を重ねる（同じ応募IDは新しい内容で上書き） */
function anMergeIndeed_(oldRecs, newRecs) {
  var map = {}, order = [];
  oldRecs.concat(newRecs).forEach(function (r) {
    if (!map[r.appId]) order.push(r.appId);
    map[r.appId] = r;
  });
  return order.map(function (id) { return map[id]; }).sort(function (a, b) {
    return a.appliedAt < b.appliedAt ? -1 : a.appliedAt > b.appliedAt ? 1 : 0;
  });
}

/** 「スタッフ登録」のステータス → 到達段階 */
function anStageOfStatus_(status) {
  var map = {
    '仮登録': 3, '書類落選': 3,
    '書類通過': 4, '面接日程調整中': 4, '日程再調整': 4,
    '面接確定': 5, '面接不参加': 5,
    '不採用': 6,
    '採用': 7, '書類依頼済': 7, '書類提出済': 7,
    '稼働可': 8
  };
  return map[status] || 3;
}

/** Indeed の対応状況 → 到達段階（LINE に登録していない人に使う） */
function anStageOfIndeed_(st) {
  var map = { '書類送付依頼': 2, '面接調整開始': 4, '面接日確定': 5, '選考中辞退': 4, '面接不合格': 6, '採用': 7 };
  return map[st] || 1;
}

function anResultOfStatus_(status) {
  var map = {
    '書類落選': '書類不合格', '不採用': '面接不合格', '面接不参加': '面接不参加',
    '選考辞退': '辞退', '退会': '辞退',
    '採用': '採用（書類手続中）', '書類依頼済': '採用（書類手続中）', '書類提出済': '採用（書類手続中）',
    '稼働可': '稼働可'
  };
  return map[status] || '選考中';
}

function anResultOfIndeed_(st) {
  var map = {
    '書類不合格': '書類不合格', '面接不合格': '面接不合格', '選考中辞退': '辞退', '選考前辞退': '辞退',
    '採用': '採用', '書類送付依頼': 'LINE未登録', '未対応': '未対応'
  };
  return map[st] || '選考中';
}

/**
 * 「出勤者リスト」→ LINEユーザーIDごとの勤務回数・欠勤回数・初勤務日。
 * 確定で、日程が今日以前、欠勤でないものを勤務として数える。
 */
function anAttendStats_(recs, today) {
  var out = {};
  recs.forEach(function (r) {
    if (!r.userId || String(r.status) !== '確定') return;
    var d = anDay_(anDateTime_(r.date));
    if (!d || d > today) return;
    var s = out[r.userId] || (out[r.userId] = { work: 0, absent: 0, first: '' });
    if (/欠勤/.test(String(r.workStatus || ''))) { s.absent++; return; }
    s.work++;
    if (!s.first || d < s.first) s.first = d;
  });
  return out;
}

/**
 * 応募者の一覧（1人1行）を作る。
 * indeed：anIndeedRecords_ の記録、regs：登録者（照合キーは記号にしたもの）、stats：anAttendStats_ を登録IDごとにしたもの。
 * regs の項目：regId, phoneKey, kanaKey, status, registeredAt, offerSentAt, interviewAt, activeNotifiedAt,
 *              referral, gender, age, pref, city, blocked
 */
function anBuildApplicants_(indeed, regs, stats) {
  var byPhone = {}, byKana = {}, kanaCount = {};
  regs.forEach(function (g) {
    if (g.phoneKey) byPhone[g.phoneKey] = g;
    if (g.kanaKey) { byKana[g.kanaKey] = g; kanaCount[g.kanaKey] = (kanaCount[g.kanaKey] || 0) + 1; }
  });

  // 登録者ごとに、照合できる応募を集める（同じ人が何度も応募したときは、登録より前の一番新しい応募に結びつける）
  var cand = {};
  indeed.forEach(function (a, i) {
    var g = (a.phoneKey && byPhone[a.phoneKey]) || null, how = '電話番号';
    if (!g && a.kanaKey && kanaCount[a.kanaKey] === 1) { g = byKana[a.kanaKey]; how = 'ふりがな'; }
    if (g) (cand[g.regId] = cand[g.regId] || []).push({ i: i, how: how });
  });
  var linked = {}; // indeed の番号 → { reg, how }
  Object.keys(cand).forEach(function (regId) {
    var g = regs.filter(function (x) { return x.regId === regId; })[0];
    var list = cand[regId];
    var regDay = anDayNumber_(g.registeredAt);
    var best = null;
    list.forEach(function (c) {
      var d = anDayNumber_(indeed[c.i].appliedAt);
      var before = regDay === null || d === null || d <= regDay;
      if (before && (!best || !best.before || indeed[c.i].appliedAt > indeed[best.i].appliedAt)) best = { i: c.i, how: c.how, before: true };
      else if (!best) best = { i: c.i, how: c.how, before: false };
    });
    linked[best.i] = { reg: g, how: best.how };
  });

  var used = {};
  var rows = indeed.map(function (a, i) {
    var l = linked[i];
    if (l) used[l.reg.regId] = true;
    return anApplicantRow_(a, l ? l.reg : null, l ? l.how : 'なし', stats);
  });
  // LINE から直接登録した人（Indeed の CSV にいない人）
  regs.forEach(function (g) {
    if (used[g.regId]) return;
    rows.push(anApplicantRow_(null, g, 'LINEのみ', stats));
  });
  rows.sort(function (a, b) { return a.appliedAt < b.appliedAt ? -1 : a.appliedAt > b.appliedAt ? 1 : 0; });
  return rows;
}

function anApplicantRow_(a, g, how, stats) {
  var st = (g && stats[g.regId]) || { work: 0, absent: 0, first: '' };
  var stage = 1;
  if (a) stage = Math.max(stage, anStageOfIndeed_(a.indeedStatus));
  if (g) {
    stage = Math.max(stage, 3, anStageOfStatus_(g.status));
    if (g.offerSentAt) stage = Math.max(stage, 4);
    if (g.interviewAt) stage = Math.max(stage, 5);
    if (g.activeNotifiedAt) stage = Math.max(stage, 8);
    if (st.work > 0) stage = 9;
  }
  var result;
  if (stage === 9) result = '勤務あり';
  else if (g) result = anResultOfStatus_(g.status);
  else result = anResultOfIndeed_(a.indeedStatus);

  var referral = g ? String(g.referral || '') : '';
  var route = a ? anRouteOfMedia_(a.media) : (/indeed/i.test(referral) ? 'Indeed（CSV外）' : 'LINE直接');
  var appliedAt = a ? a.appliedAt : (g.registeredAt || '');
  var jobId = a ? a.jobId : '', jobTitle = a ? (a.jobTitle || '（不明）') : '（LINE直接）';
  var interviewAt = (g && g.interviewAt) || (a && a.interviewAt) || '';
  var place = g && g.pref ? [g.pref, g.city || ''] : (a ? [a.pref, a.city] : ['不明', '']);
  var row = {
    id: a ? 'I-' + a.appId : g.regId,
    route: route,
    media: a ? a.media : 'LINE',
    appliedAt: appliedAt,
    month: anMonth_(appliedAt),
    week: anWeek_(appliedAt),
    job: jobId ? jobTitle + '（' + jobId + '）' : jobTitle,
    jobId: jobId,
    jobTitle: jobTitle,
    catchCopy: a ? a.catchCopy : '',
    gender: a && a.gender !== '不明' ? a.gender : anGender_(g ? g.gender : ''),
    ageBand: a && a.ageBand !== '不明' ? a.ageBand : anAgeBand_(g ? g.age : ''),
    pref: place[0] || '不明',
    city: place[1] || '',
    indeedStatus: a ? a.indeedStatus : '',
    reason: a ? a.reason : '',
    match: how,
    regId: g ? g.regId : '',
    registeredAt: g ? g.registeredAt : '',
    referral: referral || (g ? '（未回答）' : ''),
    status: g ? g.status : '',
    stageName: AN_STAGES[stage - 1],
    result: result,
    interviewAt: anDay_(interviewAt),
    firstWork: st.first,
    workCount: st.work,
    absentCount: st.absent,
    dReg: g ? anDaysBetween_(appliedAt, g.registeredAt) : '',
    dInterview: interviewAt && stage >= 5 ? anDaysBetween_(appliedAt, interviewAt) : '',
    dWork: st.first ? anDaysBetween_(appliedAt, st.first) : '',
    blocked: g && g.blocked ? 1 : 0
  };
  for (var k = 1; k <= AN_STAGES.length; k++) row['f' + k] = stage >= k ? 1 : 0;
  row.f3 = g ? 1 : 0; // LINE登録は、実際に「スタッフ登録」にいる人だけ
  return row;
}

/** 項目ごとの集計表：[項目, 応募, LINE登録, 面接実施, 採用, 初勤務, LINE登録率, 面接実施率, 採用率, 初勤務率] */
function anCrossTable_(rows, keyFn) {
  var map = {}, order = [];
  rows.forEach(function (r) {
    var k = keyFn(r);
    if (k === '' || k === null || k === undefined) k = '（空欄）';
    if (!map[k]) { map[k] = [0, 0, 0, 0, 0]; order.push(k); }
    var c = map[k];
    c[0] += r.f1; c[1] += r.f3; c[2] += r.f6; c[3] += r.f7; c[4] += r.f9;
  });
  order.sort(function (a, b) { return map[b][0] - map[a][0] || (a < b ? -1 : 1); });
  var rate = function (x, y) { return y ? x / y : ''; };
  return order.map(function (k) {
    var c = map[k];
    return [k, c[0], c[1], c[2], c[3], c[4], rate(c[1], c[0]), rate(c[2], c[0]), rate(c[3], c[0]), rate(c[4], c[0])];
  });
}

/** 前回の記録と比べて、ステータス・到達段階・結果が変わった人だけ返す */
function anHistoryChanges_(lastById, rows, at) {
  var out = [];
  rows.forEach(function (r) {
    var cur = [r.status, r.stageName, r.result].join('|');
    if (lastById[r.id] === cur) return;
    out.push([at, r.id, r.status, r.stageName, r.result]);
  });
  return out;
}

/** 列番号（1始まり）→ A, B, …, AA */
function anColLetter_(n) {
  var s = '';
  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function anApplicantCol_(key) {
  for (var i = 0; i < AN_APPLICANT_COLUMNS.length; i++) if (AN_APPLICANT_COLUMNS[i][0] === key) return anColLetter_(i + 1);
  throw new Error('応募者の列がありません: ' + key);
}

/* ===================== シートの読み書き ===================== */

function anSalt_() {
  var props = PropertiesService.getScriptProperties();
  var salt = props.getProperty(ANALYTICS_SALT_PROP);
  if (!salt) { salt = Utilities.getUuid() + Utilities.getUuid(); props.setProperty(ANALYTICS_SALT_PROP, salt); }
  return salt;
}

function anHasher_() {
  var salt = anSalt_();
  return function (s) {
    var bytes = Utilities.computeHmacSha256Signature(String(s), salt, Utilities.Charset.UTF_8);
    return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').slice(0, 24);
  };
}

/** 分析用のスプレッドシート（なければ null） */
function analyticsSpreadsheet_(create) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(ANALYTICS_ID_PROP);
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { if (!create) throw e; }
  }
  if (!create) return null;
  var ss = SpreadsheetApp.create(ANALYTICS_TITLE);
  props.setProperty(ANALYTICS_ID_PROP, ss.getId());
  anPrepareSheets_(ss);
  return ss;
}

function anSheet_(ss, name) {
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

/** シートを順番どおりに用意する（作ったばかりの「シート1」は消す） */
function anPrepareSheets_(ss) {
  var names = [AN_SHEETS.HOWTO, AN_SHEETS.SUMMARY, AN_SHEETS.MONTHLY, AN_SHEETS.JOBS, AN_SHEETS.ATTR, AN_SHEETS.DROP,
    AN_SHEETS.COST, AN_SHEETS.APPLICANTS, AN_SHEETS.INDEED, AN_SHEETS.HISTORY];
  names.forEach(function (n, i) {
    var sh = anSheet_(ss, n);
    ss.setActiveSheet(sh);
    ss.moveActiveSheet(i + 1);
  });
  ss.getSheets().forEach(function (sh) {
    if (names.indexOf(sh.getName()) < 0 && ss.getSheets().length > 1) ss.deleteSheet(sh);
  });

  var cost = ss.getSheetByName(AN_SHEETS.COST);
  if (cost.getLastRow() === 0) {
    cost.getRange(1, 1, 1, 5).setValues([['月（例 2026/12）', '流入経路', '求人（任意）', '金額（円・税込）', 'メモ']])
      .setFontWeight('bold').setBackground('#fde9d9');
    cost.getRange('A:A').setNumberFormat('@');
    cost.getRange('D:D').setNumberFormat('#,##0');
    cost.setFrozenRows(1);
    cost.setColumnWidths(1, 5, 160);
  }
  var hist = ss.getSheetByName(AN_SHEETS.HISTORY);
  if (hist.getLastRow() === 0) {
    hist.getRange(1, 1, 1, 5).setValues([['記録日時', '応募者ID', 'ステータス', '到達段階', '結果']]).setFontWeight('bold');
    hist.setFrozenRows(1);
  }
  var ind = ss.getSheetByName(AN_SHEETS.INDEED);
  if (ind.getLastRow() === 0) {
    ind.getRange(1, 1, 1, AN_INDEED_COLUMNS.length).setValues([AN_INDEED_COLUMNS.map(function (c) { return c[1]; })]).setFontWeight('bold');
    ind.setFrozenRows(1);
  }
  anWriteHowTo_(ss.getSheetByName(AN_SHEETS.HOWTO));
}

function anWriteHowTo_(sh) {
  var lines = [
    ['セブンハーツ採用分析'],
    [''],
    ['このファイルは「セブンハーツスタッフ名簿」から自動で作っています（毎朝' + ANALYTICS_HOUR + '時ごろ、またはメニュー「採用分析を更新」）。'],
    ['氏名・ふりがな・電話番号・メール・住所の番地・生年月日・LINEユーザーIDは入れていません。人は「応募者ID」「登録ID」で区別します。'],
    [''],
    ['■ 使い方'],
    ['1. Indeed の応募者一覧を CSV でダウンロードし、名簿のメニュー「セブンハーツ → 採用分析：IndeedのCSVを取り込む」で取り込む（何度取り込んでも同じ応募は上書き）'],
    ['2. 「広告費」シートに、月・流入経路・金額を入れる（求人ごとに分かる場合は「求人」も選ぶ）'],
    ['3. 「サマリー」の上の「月」「流入経路」「求人」を選ぶと、その条件の数と率・単価が出ます'],
    [''],
    ['■ 段階の意味'],
    ['応募：Indeed などから応募した（LINE から直接登録した人も含む）'],
    ['LINE案内：Indeed で「書類送付依頼」（＝LINE登録の案内を送った）以降の人、またはLINE登録した人'],
    ['LINE登録：「スタッフ登録」にいる人（電話番号、なければふりがなで照合）'],
    ['書類通過：書類通過〜（面接の候補日を送った人を含む）'],
    ['面接確定：面接日時が決まった'],
    ['面接実施：面接後の結果（不採用・採用）まで進んだ'],
    ['採用：採用・書類依頼済・書類提出済・稼働可'],
    ['稼働可：書類の確認が終わり、シフトに入れる'],
    ['初勤務：「出勤者リスト」で確定・日程が今日以前・欠勤でない勤務が1回以上'],
    [''],
    ['■ シート'],
    ['サマリー：条件を選んで段階ごとの人数・通過率・広告費・単価'],
    ['月別：応募月ごとの人数・率・広告費・単価（グラフあり）'],
    ['求人別／流入・属性別：求人・流入経路・性別・年齢層・都道府県・市区町村・きっかけ・応募曜日ごと'],
    ['離脱理由：どの段階で止まったか、Indeed の不合格・辞退理由'],
    ['応募者：1人1行の元データ（フィルタで自由に絞り込めます）'],
    ['Indeed取込：取り込んだ CSV のうち個人情報を除いたもの（照合キーは元に戻せない記号）'],
    ['ステータス履歴：毎日の更新で、ステータス・段階・結果が変わった人の記録'],
    [''],
    ['※ 「応募者」「月別」などは更新のたびに作り直します。「広告費」だけは手で入力してください。']
  ];
  sh.clear();
  sh.getRange(1, 1, lines.length, 1).setValues(lines);
  sh.getRange(1, 1).setFontSize(16).setFontWeight('bold');
  sh.setColumnWidth(1, 900);
}

function anReadTable_(sh, columns) {
  if (!sh || sh.getLastRow() < 2) return [];
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  var idx = columns.map(function (c) { return head.indexOf(c[1]); });
  return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getDisplayValues().map(function (v) {
    var r = {};
    columns.forEach(function (c, i) { r[c[0]] = idx[i] >= 0 ? v[idx[i]] : ''; });
    return r;
  });
}

function anWriteTable_(sh, columns, recs) {
  sh.clearContents();
  var values = [columns.map(function (c) { return c[1]; })].concat(recs.map(function (r) {
    return columns.map(function (c) { return r[c[0]] === undefined ? '' : r[c[0]]; });
  }));
  sh.getRange(1, 1, values.length, columns.length).setNumberFormat('@').setValues(values);
  sh.getRange(1, 1, 1, columns.length).setFontWeight('bold').setBackground('#e8eef7');
  sh.setFrozenRows(1);
}

/* ===================== メニュー ===================== */

function showAnalyticsImport() {
  var html = HtmlService.createHtmlOutputFromFile('AnalyticsImport').setWidth(520).setHeight(360);
  SpreadsheetApp.getUi().showModalDialog(html, '採用分析：Indeed の CSV を取り込む');
}

/** 画面から：CSV の文字を受け取り、個人情報を除いて保存し、分析を作り直す */
function importIndeedCsv(text) {
  var rows = Utilities.parseCsv(String(text || '').replace(/^\uFEFF/, ''));
  var ss = analyticsSpreadsheet_(true);
  var recs = anIndeedRecords_(rows, anHasher_(), Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm'));
  if (!recs.length) throw new Error('取り込める応募がありませんでした');
  var sh = anSheet_(ss, AN_SHEETS.INDEED);
  var merged = anMergeIndeed_(anReadTable_(sh, AN_INDEED_COLUMNS), recs);
  anWriteTable_(sh, AN_INDEED_COLUMNS, merged);
  sh.hideColumns(AN_INDEED_COLUMNS.length - 2, 2); // 照合キーは見なくてよいので隠す
  var res = refreshAnalytics_(ss);
  return { imported: recs.length, total: merged.length, applicants: res.applicants, matched: res.matched, url: ss.getUrl() };
}

/** メニュー：採用分析を更新して開くリンクを出す */
function refreshAnalyticsNow() {
  var ss = analyticsSpreadsheet_(true);
  var res = refreshAnalytics_(ss);
  var html = HtmlService.createHtmlOutput(
    '<p style="font-family:sans-serif">採用分析を更新しました（応募者 ' + res.applicants + ' 人、うち LINE 登録と照合 ' + res.matched + ' 人）。</p>' +
    '<p style="font-family:sans-serif"><a href="' + ss.getUrl() + '" target="_blank">採用分析を開く</a></p>').setWidth(420).setHeight(140);
  SpreadsheetApp.getUi().showModalDialog(html, '採用分析');
}

/** 毎朝（トリガー）：分析用のファイルがあれば作り直す */
function refreshAnalyticsDaily() {
  try {
    var ss = analyticsSpreadsheet_(false);
    if (ss) refreshAnalytics_(ss);
  } catch (e) {
    logError_('採用分析の更新', '', e);
  }
}

/* ===================== 作り直し ===================== */

function anRegInputs_(hash) {
  var out = [];
  readAll_(REG_SHEET).forEach(function (x) {
    var r = x.rec;
    if (!r.userId) return;
    var name = String(r.lastName || '') + String(r.firstName || '') + String(r.lineName || '');
    if (/テスト|test/i.test(name)) return; // テスト登録は数えない
    var phone = anPhoneDigits_(r.phone);
    var kana = anKana_(String(r.lastNameKana || '') + String(r.firstNameKana || ''));
    var place = anPlace_(String(r.prefecture || '') + String(r.city || ''));
    out.push({
      userId: r.userId,
      regId: 'R-' + hash('uid:' + r.userId).slice(0, 10),
      phoneKey: phone ? hash('tel:' + phone) : '',
      kanaKey: kana ? hash('kana:' + kana) : '',
      status: String(r.status || ''),
      registeredAt: anDateTime_(r.registeredAt),
      offerSentAt: anDateTime_(r.offerSentAt),
      interviewAt: anDateTime_(r.interviewAt),
      activeNotifiedAt: anDateTime_(r.activeNotifiedAt),
      referral: String(r.referralSource || ''),
      gender: String(r.gender || ''),
      age: r.age,
      pref: r.prefecture ? place[0] : '',
      city: r.prefecture ? place[1] : '',
      blocked: String(r.blocked || '') !== ''
    });
  });
  return out;
}

function refreshAnalytics_(ss) {
  var hash = anHasher_();
  var today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
  var now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
  anPrepareSheets_(ss);

  var indeed = anReadTable_(ss.getSheetByName(AN_SHEETS.INDEED), AN_INDEED_COLUMNS);
  var regs = anRegInputs_(hash);
  var byUser = anAttendStats_(readAll_(ATTEND_SHEET).map(function (x) { return x.rec; }), today);
  var stats = {};
  regs.forEach(function (g) { if (byUser[g.userId]) stats[g.regId] = byUser[g.userId]; delete g.userId; });

  var rows = anBuildApplicants_(indeed, regs, stats);
  anWriteApplicants_(ss, rows);
  anWriteSummary_(ss, rows, now);
  anWriteMonthly_(ss, rows);
  anWriteCrossSheets_(ss, rows);
  anWriteHistory_(ss, rows, now);
  anUpdateCostValidation_(ss, rows);
  ss.getSheets().forEach(function (sh) { sh.getDataRange().setFontFamily('Meiryo'); });

  return {
    applicants: rows.length,
    matched: rows.filter(function (r) { return r.match === '電話番号' || r.match === 'ふりがな'; }).length
  };
}

function anWriteApplicants_(ss, rows) {
  var sh = anSheet_(ss, AN_SHEETS.APPLICANTS);
  if (sh.getFilter()) sh.getFilter().remove();
  sh.clearContents();
  var cols = AN_APPLICANT_COLUMNS;
  var values = [cols.map(function (c) { return c[1]; })].concat(rows.map(function (r) {
    return cols.map(function (c) { return r[c[0]] === undefined ? '' : r[c[0]]; });
  }));
  var textCols = ['id', 'appliedAt', 'month', 'week', 'jobId', 'registeredAt', 'interviewAt', 'firstWork', 'regId'];
  textCols.forEach(function (k) {
    var i = cols.map(function (c) { return c[0]; }).indexOf(k);
    sh.getRange(1, i + 1, values.length, 1).setNumberFormat('@');
  });
  sh.getRange(1, 1, values.length, cols.length).setValues(values);
  sh.getRange(1, 1, 1, cols.length).setFontWeight('bold').setBackground('#e8eef7');
  sh.setFrozenRows(1);
  sh.setFrozenColumns(1);
  sh.getRange(1, 1, values.length, cols.length).createFilter();
}

function anQuoteSheet_(name) { return "'" + name + "'"; }

/** サマリー：条件（月・流入経路・求人）を選ぶと、数式で集計する */
function anWriteSummary_(ss, rows, now) {
  var sh = anSheet_(ss, AN_SHEETS.SUMMARY);
  var keep = { month: sh.getRange('B3').getDisplayValue(), route: sh.getRange('B4').getDisplayValue(), job: sh.getRange('B5').getDisplayValue() };
  sh.getCharts().forEach(function (c) { sh.removeChart(c); });
  sh.clear();
  sh.getRange('A1').setValue('採用サマリー').setFontSize(16).setFontWeight('bold');
  sh.getRange('C1').setValue('更新：' + now).setFontColor('#666666');

  var uniq = function (key) {
    var seen = {}, out = [];
    rows.forEach(function (r) { var v = r[key]; if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
    return out.sort();
  };
  var months = uniq('month').reverse(), routes = uniq('route'), jobs = uniq('job');
  var filters = [['月', months, keep.month], ['流入経路', routes, keep.route], ['求人', jobs, keep.job]];
  filters.forEach(function (f, i) {
    var row = 3 + i;
    sh.getRange(row, 1).setValue(f[0]).setFontWeight('bold');
    var cell = sh.getRange(row, 2).setNumberFormat('@');
    var list = ['すべて'].concat(f[1]);
    cell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(false).build());
    cell.setValue(list.indexOf(f[2]) >= 0 ? f[2] : 'すべて').setBackground('#fff2cc');
  });
  sh.getRange('C3').setValue('← 選ぶと下の数字が変わります').setFontColor('#666666');

  var A = anQuoteSheet_(AN_SHEETS.APPLICANTS) + '!';
  var colRange = function (key) { var c = anApplicantCol_(key); return A + c + '2:' + c; };
  var crit = function (cell) { return 'IF(' + cell + '="すべて","*",' + cell + ')'; };
  var cond = colRange('month') + ',' + crit('$B$3') + ',' + colRange('route') + ',' + crit('$B$4') + ',' + colRange('job') + ',' + crit('$B$5');

  var head = [['段階', '人数', '前の段階から', '応募から', '1人あたり広告費']];
  sh.getRange(7, 1, 1, 5).setValues(head).setFontWeight('bold').setBackground('#e8eef7');
  var values = AN_STAGES.map(function (name, i) {
    var r = 8 + i;
    return [
      name,
      '=COUNTIFS(' + cond + ',' + colRange('f' + (i + 1)) + ',1)',
      i === 0 ? '' : '=IFERROR(B' + r + '/B' + (r - 1) + ',"")',
      '=IFERROR(B' + r + '/$B$8,"")',
      '=IFERROR($B$19/B' + r + ',"")'
    ];
  });
  sh.getRange(8, 1, values.length, 5).setValues(values);
  sh.getRange(8, 3, values.length, 2).setNumberFormat('0.0%');
  sh.getRange(8, 5, values.length, 1).setNumberFormat('#,##0"円"');

  var C = anQuoteSheet_(AN_SHEETS.COST) + '!';
  var costBase = C + 'D2:D,' + C + 'A2:A,' + crit('$B$3') + ',' + C + 'B2:B,' + crit('$B$4');
  sh.getRange('A19').setValue('広告費').setFontWeight('bold');
  sh.getRange('B19').setFormula('=IF($B$5="すべて",SUMIFS(' + costBase + '),SUMIFS(' + costBase + ',' + C + 'C2:C,$B$5))')
    .setNumberFormat('#,##0"円"');
  sh.getRange('C19').setValue('「広告費」シートの金額（月・流入経路・求人で絞り込み）').setFontColor('#666666');

  sh.getRange('A21').setValue('平均日数').setFontWeight('bold');
  var avg = function (key) { return '=IFERROR(AVERAGEIFS(' + colRange(key) + ',' + cond + ',' + colRange(key) + ',">=0"),"")'; };
  sh.getRange(22, 1, 3, 2).setValues([
    ['応募 → LINE登録（日）', avg('dReg')],
    ['応募 → 面接（日）', avg('dInterview')],
    ['応募 → 初勤務（日）', avg('dWork')]
  ]);
  sh.getRange(22, 2, 3, 1).setNumberFormat('0.0');
  sh.setColumnWidth(1, 180);
  sh.setColumnWidths(2, 4, 130);

  var chart = sh.newChart().asBarChart()
    .addRange(sh.getRange(7, 1, AN_STAGES.length + 1, 2))
    .setPosition(3, 7, 0, 0)
    .setOption('title', '段階ごとの人数')
    .setOption('legend', { position: 'none' })
    .setNumHeaders(1)
    .build();
  sh.insertChart(chart);
}

/** 月別：応募月ごと（数式。広告費を入れるとすぐ単価が変わる） */
function anWriteMonthly_(ss, rows) {
  var sh = anSheet_(ss, AN_SHEETS.MONTHLY);
  sh.getCharts().forEach(function (c) { sh.removeChart(c); });
  sh.clear();
  var months = {};
  rows.forEach(function (r) { if (r.month) months[r.month] = 1; });
  var list = Object.keys(months).sort();
  var head = ['月'].concat(AN_STAGES, ['LINE登録率', '面接実施率', '採用率', '初勤務率（採用から）', '広告費', '応募単価', 'LINE登録単価', '採用単価', '初勤務単価',
    '平均 応募→LINE登録（日）', '平均 応募→初勤務（日）']);
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#e8eef7').setWrap(true);
  var A = anQuoteSheet_(AN_SHEETS.APPLICANTS) + '!', C = anQuoteSheet_(AN_SHEETS.COST) + '!';
  var colRange = function (key) { var c = anApplicantCol_(key); return A + c + '2:' + c; };
  var n = AN_STAGES.length; // B〜J
  var L = function (i) { return anColLetter_(i); };
  var cost = L(n + 6); // 広告費の列
  var body = list.map(function (m, idx) {
    var r = idx + 2;
    var cells = [m];
    for (var k = 1; k <= n; k++) cells.push('=COUNTIFS(' + colRange('month') + ',$A' + r + ',' + colRange('f' + k) + ',1)');
    cells.push('=IFERROR(D' + r + '/B' + r + ',"")');   // LINE登録 / 応募
    cells.push('=IFERROR(G' + r + '/B' + r + ',"")');   // 面接実施 / 応募
    cells.push('=IFERROR(H' + r + '/B' + r + ',"")');   // 採用 / 応募
    cells.push('=IFERROR(J' + r + '/H' + r + ',"")');   // 初勤務 / 採用
    cells.push('=SUMIFS(' + C + 'D2:D,' + C + 'A2:A,$A' + r + ')');
    cells.push('=IFERROR(' + cost + r + '/B' + r + ',"")');
    cells.push('=IFERROR(' + cost + r + '/D' + r + ',"")');
    cells.push('=IFERROR(' + cost + r + '/H' + r + ',"")');
    cells.push('=IFERROR(' + cost + r + '/J' + r + ',"")');
    cells.push('=IFERROR(AVERAGEIFS(' + colRange('dReg') + ',' + colRange('month') + ',$A' + r + ',' + colRange('dReg') + ',">=0"),"")');
    cells.push('=IFERROR(AVERAGEIFS(' + colRange('dWork') + ',' + colRange('month') + ',$A' + r + ',' + colRange('dWork') + ',">=0"),"")');
    return cells;
  });
  if (!body.length) return;
  var last = body.length + 1, tr = last + 1;
  var total = ['合計'];
  for (var k = 2; k <= n + 1; k++) total.push('=SUM(' + L(k) + '2:' + L(k) + last + ')');
  total.push('=IFERROR(D' + tr + '/B' + tr + ',"")', '=IFERROR(G' + tr + '/B' + tr + ',"")', '=IFERROR(H' + tr + '/B' + tr + ',"")', '=IFERROR(J' + tr + '/H' + tr + ',"")');
  total.push('=SUM(' + cost + '2:' + cost + last + ')');
  total.push('=IFERROR(' + cost + tr + '/B' + tr + ',"")', '=IFERROR(' + cost + tr + '/D' + tr + ',"")', '=IFERROR(' + cost + tr + '/H' + tr + ',"")', '=IFERROR(' + cost + tr + '/J' + tr + ',"")', '', '');
  sh.getRange('A2:A' + tr).setNumberFormat('@');
  sh.getRange(2, 1, body.length, head.length).setValues(body);
  sh.getRange(tr, 1, 1, head.length).setValues([total]).setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange(2, n + 2, tr - 1, 4).setNumberFormat('0.0%');
  sh.getRange(2, n + 6, tr - 1, 5).setNumberFormat('#,##0"円"');
  sh.getRange(2, n + 11, tr - 1, 2).setNumberFormat('0.0');
  sh.setFrozenRows(1);
  sh.setFrozenColumns(1);
  sh.setColumnWidths(2, head.length - 1, 92);
  sh.setRowHeight(1, 48);

  // 応募・LINE登録・面接実施・採用・初勤務の推移
  var chart = sh.newChart().asColumnChart()
    .addRange(sh.getRange(1, 1, last, 1))
    .addRange(sh.getRange(1, 2, last, 1))
    .addRange(sh.getRange(1, 4, last, 1))
    .addRange(sh.getRange(1, 7, last, 1))
    .addRange(sh.getRange(1, 8, last, 1))
    .addRange(sh.getRange(1, 10, last, 1))
    .setNumHeaders(1)
    .setPosition(tr + 2, 1, 0, 0)
    .setOption('title', '月別の推移')
    .setOption('width', 900).setOption('height', 360)
    .build();
  sh.insertChart(chart);
}

function anWriteBlock_(sh, startRow, title, table, extraHead) {
  var head = ['項目', '応募', 'LINE登録', '面接実施', '採用', '初勤務', 'LINE登録率', '面接実施率', '採用率', '初勤務率'].concat(extraHead || []);
  sh.getRange(startRow, 1).setValue(title).setFontWeight('bold').setFontSize(12);
  sh.getRange(startRow + 1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#e8eef7');
  if (!table.length) return startRow + 3;
  var width = table[0].length;
  sh.getRange(startRow + 2, 1, table.length, 1).setNumberFormat('@');
  sh.getRange(startRow + 2, 1, table.length, width).setValues(table);
  sh.getRange(startRow + 2, 7, table.length, 4).setNumberFormat('0.0%');
  if (width > 10) sh.getRange(startRow + 2, 11, table.length, width - 10).setNumberFormat('#,##0"円"');
  return startRow + table.length + 4;
}

function anWriteCrossSheets_(ss, rows) {
  var C = anQuoteSheet_(AN_SHEETS.COST) + '!';
  // 求人別（「広告費」で求人を選んだ分の広告費と採用単価）
  var jobs = anSheet_(ss, AN_SHEETS.JOBS);
  jobs.clear();
  var jobTable = anCrossTable_(rows, function (r) { return r.job; });
  var start = 3;
  var withCost = jobTable.map(function (t, i) {
    var r = start + 2 + i;
    return t.concat(['=SUMIFS(' + C + 'D2:D,' + C + 'C2:C,$A' + r + ')', '=IFERROR(K' + r + '/B' + r + ',"")', '=IFERROR(K' + r + '/E' + r + ',"")']);
  });
  jobs.getRange('A1').setValue('求人別（応募月を問わず全期間）').setFontSize(14).setFontWeight('bold');
  var next = anWriteBlock_(jobs, start, '求人', withCost, ['広告費（求人を指定した分）', '応募単価', '採用単価']);
  anWriteBlock_(jobs, next, 'キャッチフレーズ', anCrossTable_(rows, function (r) { return r.catchCopy || '（なし）'; }));
  jobs.setColumnWidth(1, 320);

  // 流入・属性別
  var attr = anSheet_(ss, AN_SHEETS.ATTR);
  attr.clear();
  attr.getRange('A1').setValue('流入経路・属性別（全期間。月で見たいときは「応募者」シートでフィルタ）').setFontSize(14).setFontWeight('bold');
  var dows = ['日', '月', '火', '水', '木', '金', '土'];
  var blocks = [
    ['流入経路', function (r) { return r.route; }],
    ['応募媒体', function (r) { return r.media; }],
    ['当社を知ったきっかけ（LINE登録者）', function (r) { return r.regId ? r.referral : null; }],
    ['性別', function (r) { return r.gender; }],
    ['年齢層', function (r) { return r.ageBand; }],
    ['都道府県', function (r) { return r.pref; }],
    ['市区町村', function (r) { return r.pref + ' ' + (r.city || '（不明）'); }],
    ['応募曜日', function (r) { var n = anDayNumber_(r.appliedAt); return n === null ? '' : dows[new Date(n * 86400000).getUTCDay()]; }],
    ['応募時間帯', function (r) { var h = +String(r.appliedAt).slice(11, 13); return r.appliedAt ? ('0' + (h - h % 3)).slice(-2) + '〜' + ('0' + (h - h % 3 + 3)).slice(-2) + '時' : ''; }],
    ['LINE照合', function (r) { return r.match; }]
  ];
  var row = 3;
  blocks.forEach(function (b) {
    var t = anCrossTable_(rows.filter(function (r) { var k = b[1](r); return k !== null; }), b[1]);
    row = anWriteBlock_(attr, row, b[0], t);
  });
  attr.setColumnWidth(1, 260);

  // 離脱理由
  var drop = anSheet_(ss, AN_SHEETS.DROP);
  drop.clear();
  drop.getRange('A1').setValue('どこで止まったか（全期間）').setFontSize(14).setFontWeight('bold');
  var count = function (keyFn, filter) {
    var m = {}, order = [];
    rows.forEach(function (r) {
      if (filter && !filter(r)) return;
      var k = keyFn(r) || '（空欄）';
      if (!m[k]) { m[k] = 0; order.push(k); }
      m[k]++;
    });
    order.sort(function (a, b) { return m[b] - m[a]; });
    return order.map(function (k) { return [k, m[k], rows.length ? m[k] / rows.length : '']; });
  };
  var r0 = 3;
  [
    ['結果（今どうなっているか）', count(function (r) { return r.result; })],
    ['到達段階 × 結果（勤務あり・選考中を除く）', count(function (r) { return r.stageName + ' → ' + r.result; }, function (r) { return r.result !== '勤務あり' && r.result !== '選考中'; })],
    ['Indeed の不合格・辞退理由', count(function (r) { return r.reason; }, function (r) { return r.reason; })],
    ['Indeed の対応状況', count(function (r) { return r.indeedStatus; }, function (r) { return r.indeedStatus; })],
    ['現在のステータス（LINE登録者）', count(function (r) { return r.status; }, function (r) { return r.regId; })]
  ].forEach(function (b) {
    drop.getRange(r0, 1).setValue(b[0]).setFontWeight('bold').setFontSize(12);
    drop.getRange(r0 + 1, 1, 1, 3).setValues([['項目', '人数', '応募全体に対する割合']]).setFontWeight('bold').setBackground('#e8eef7');
    if (b[1].length) {
      drop.getRange(r0 + 2, 1, b[1].length, 1).setNumberFormat('@');
      drop.getRange(r0 + 2, 1, b[1].length, 3).setValues(b[1]);
      drop.getRange(r0 + 2, 3, b[1].length, 1).setNumberFormat('0.0%');
    }
    r0 += b[1].length + 4;
  });
  drop.setColumnWidth(1, 320);
}

function anWriteHistory_(ss, rows, now) {
  var sh = anSheet_(ss, AN_SHEETS.HISTORY);
  var last = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 5).getDisplayValues().forEach(function (v) { last[v[1]] = [v[2], v[3], v[4]].join('|'); });
  }
  var changes = anHistoryChanges_(last, rows, now);
  if (changes.length) {
    sh.getRange(sh.getLastRow() + 1, 1, changes.length, 5).setNumberFormat('@').setValues(changes);
  }
}

function anUpdateCostValidation_(ss, rows) {
  var sh = anSheet_(ss, AN_SHEETS.COST);
  var routes = {}, jobs = {};
  rows.forEach(function (r) { routes[r.route] = 1; if (r.jobId) jobs[r.job] = 1; });
  ['Indeed', '採用ホームページ', 'その他'].forEach(function (x) { routes[x] = 1; });
  var maxRow = Math.max(sh.getMaxRows(), 200);
  sh.getRange(2, 2, maxRow - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList(Object.keys(routes).sort(), true).setAllowInvalid(true).build());
  var jobList = Object.keys(jobs).sort();
  if (jobList.length) {
    sh.getRange(2, 3, maxRow - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation()
      .requireValueInList(jobList, true).setAllowInvalid(true).build());
  }
}
