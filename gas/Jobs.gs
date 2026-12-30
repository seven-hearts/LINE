/**
 * 案件の取り込み（お客様から届いたテキスト → シート「案件一覧」）と、スタッフへの LINE 配信。
 *
 * このファイルの関数はシート・LINE・Claude に触れないので、tests/jobs.test.js で確認できる。
 * 実際の読み書きは JobsApp.gs、画面は JobImport.html / JobSend.html。
 *
 * 1行 = 1日（同じ日に時間帯が複数あるときは時間帯ごと）。売上などの計算列はこのファイルで計算する。
 */

var RECRUIT = { OPEN: '募集中', CLOSED: '募集終了' };
/** 「案件応募」の状態（B列）。担当者が設定する */
var APPLY_STATUS = {
  APPLIED: '応募',     // スタッフが応募ボタンを押した
  CONFIRMED: '確定',   // 担当者が設定 → 確定の連絡を自動送信
  DECLINED: '見送り',  // 担当者が設定 → お断りの連絡を自動送信
  CANCELLED: '辞退',   // 担当者が設定 → 辞退を承った連絡を自動送信
  COMPANY_CANCELLED: 'キャンセル' // 確定のあと、当社からキャンセル（メニュー「確定した人にキャンセルの連絡を送る」で文言を入れて送る）
};

/** 応募人数に数えない・もう一度応募や追加ができる状態（本人の辞退・当社からのキャンセル） */
function isWithdrawnApply_(status) {
  return status === APPLY_STATUS.CANCELLED || status === APPLY_STATUS.COMPANY_CANCELLED;
}

/** 「出勤者リスト」で、実働時間・給与額・請求額の計算に使う列（ここを編集すると計算し直す） */
var PAY_INPUT_LABELS = ['勤務ステータス', '勤務開始時間', '勤務終了時間', '休憩時間', '給与形態', '単価', '手当', '交通費（往復）',
  '請求開始時間', '請求終了時間', '請求額（手入力）', '手当（請求）'];
/** 「出勤者リスト」で自動で計算して書き込む給与の列（rowPayFields_ のキー → 見出し。振込済みの行は変えない） */
var PAY_OUTPUT_COLUMNS = [
  ['actualHours', '実働時間'], ['overtimeHours', '時間外（時間）'], ['nightHours', '深夜（時間）'],
  ['basePay', '基本給'], ['overtimePay', '時間外割増'], ['nightPay', '深夜割増'], ['pay', '給与額'],
  ['incomeTax', '所得税（丙欄）'], ['netPay', '振込総額']
];
/** 「出勤者リスト」で自動で計算して書き込む請求の列（給与の振込済みでも「案件一覧」に合わせて計算し直す） */
var BILL_OUTPUT_COLUMNS = [
  ['billRate', '請求単価'], ['billHours', '請求時間'], ['billAuto', '請求額（自動）'], ['billTransport', '交通費（請求）'], ['billMeal', '食費（請求）'], ['billTotal', '請求合計']
];
/** 振込済み（給与振込日あり）の行で変えない列（実際に振り込んだ金額）。実働時間・時間外・深夜・基本給・割増は計算して入れる */
var PAY_KEEP_WHEN_PAID = ['pay', 'incomeTax', 'netPay'];
/** 「出勤者リスト」の状態：「案件応募」で確定でなくなった行 */
var ATTEND_CANCELLED = '取消';

/** 「出勤者リスト」の勤務ステータス（状態の隣の列）。確定した人の当日までの進み具合 */
var WORK_STATUS = {
  DETAIL_SENT: '詳細送付済',       // 詳細連絡を送ると自動
  DEPART_TIME_OK: '出発時間確認済', // スタッフから出発時間の返信が来ると自動
  DEPART_OK: '出発確認済',         // 出発確認に「はい」と答えると自動
  DEPART_CHECKING: '出発確認中',    // 出発時間に確認を送ると自動（10分返信がなければメール）
  ARRIVED: '出勤',                // ここから下は担当者が設定
  LATE: '遅刻',
  ABSENT_NOTICE: '連絡欠勤',
  ABSENT: '無断欠勤'
};

/** 以前の「状態」の値 → [状態, 勤務ステータス]（以前は勤務の進み具合も「状態」に入れていた） */
function applyStatusSplit_(v) {
  var works = Object.keys(WORK_STATUS).map(function (k) { return WORK_STATUS[k]; });
  return works.indexOf(v) >= 0 ? [APPLY_STATUS.CONFIRMED, v] : [v, ''];
}

/** 欠勤（終了確認を送らない） */
var ABSENT_STATUSES = [WORK_STATUS.ABSENT_NOTICE, WORK_STATUS.ABSENT];

/** 出発確認に返信がないとき、担当者にメールするまでの時間（分） */
var DEPART_ALERT_MINUTES = 10;
/** 出発時間を過ぎてもこの時間内なら出発確認を送る（自動処理が止まっていた場合など） */
var DEPART_CHECK_WINDOW_MINUTES = 60;
var INVOICE_OPTIONS = ['未', '発行済', '入金済'];
/** 「出勤者リスト」の請求ステータス（この順に進む。freee の状況で自動で進めるときは、戻さない） */
var BILL_STATUS = ['未作成', '作成済み', '送付済み', '入金済み'];
/** 支払期日（末締め）：売上計上月の何か月後の月末か。取引先ごとの例外はここに書く（取引先名はシートと同じ書き方） */
var PAYMENT_TERM_EXCEPTIONS = {
  '株式会社Switch': 1
};
/** 例外以外の取引先（翌々月末）。スクリプト プロパティ PAYMENT_MONTHS_AFTER で変更できる */
var DEFAULT_PAYMENT_MONTHS = 2;
/** ポジション（D：ディレクター／AD：アシスタントディレクター／ST：スタッフ） */
var ROLES = ['D', 'AD', 'ST'];
var DEFAULT_ROLE = 'ST';

var PAY_BASIS = ['拘束時間', '実働時間', '日給', '記載なし']; // 売上の計算に使う（シートには残さない）
var UNITS = ['時給', '日給'];
var GENDER_REQ = ['男女可', '男性のみ', '女性のみ', '記載なし'];

/** スタッフに案内する交通費（全額支給で統一） */
var STAFF_TRANSPORT = '全額支給';

/** 1つのバブルに並べる応募ボタンの数（多い日程は次のバブルに分ける） */
var SLOTS_PER_BUBBLE = 8;
var MAX_BUBBLES = 12;          // カルーセル1つあたり（LINE の上限）
var MAX_MESSAGES = 5;          // 1回の送信あたり（LINE の上限）
var MULTICAST_LIMIT = 500;     // 1回の一斉送信の宛先（LINE の上限）

// ---- Claude への指示 ----

function jobSystemPrompt_(today) {
  return 'あなたはイベントスタッフ派遣会社「セブンハーツ」の案件管理担当です。' +
    '取引先（お客様）からメールやLINEで届いた人員手配の依頼文を読み、案件表に入力する項目を取り出します。\n\n' +
    '今日は ' + ymd_(today) + '（' + WEEKDAYS_JA[today.getDay()] + '）です。年が書かれていない日付は、今日以降で最も近い年の日付にしてください。\n\n' +
    '守ること：\n' +
    '- 書かれていないことは推測で埋めず、空文字または null にする（休憩時間・人数・金額も同じ）\n' +
    '- 金額は円の数値だけにする（「¥1,600」→ 1600）\n' +
    '- 依頼文は複数のメッセージが混ざっていたり、案件の一覧と詳細が離れて書かれていたり、' +
    '服装などの続きが文の最後に書かれていたりします。対象の案件に関係する部分をすべて読んでまとめる\n' +
    '- 他の案件の情報を混ぜない';
}

/** 1回目：依頼文に含まれる案件を数える */
function jobListPrompt_() {
  return '上の依頼文に含まれる案件（イベント・現場ごと）を、書かれている順にすべて挙げてください。' +
    'label には、その案件だとわかる番号・名称・会場を依頼文の書き方のまま入れてください（例：「②パン祭り＠ららぽーとエキスポシティ」）。' +
    '同じイベントで日程が複数あっても1つの案件です。';
}

/** 2回目：案件ごとに詳しく読む */
function jobDetailPrompt_(label, all) {
  return '上の依頼文に含まれる案件は次のとおりです：\n' + all.map(function (l) { return '・' + l; }).join('\n') + '\n\n' +
    'このうち「' + label + '」の案件だけについて、項目を取り出してください。\n\n' + JOB_FIELD_RULES_;
}

/** Gemini 用：1回の問い合わせですべての案件を読む（無料枠は1日の回数が少ないため） */
function jobAllPrompt_() {
  return '上の依頼文に含まれる案件（イベント・現場ごと）を、書かれている順にすべて取り出して cases に入れてください。' +
    '同じイベントで日程が複数あっても1つの案件です。案件ごとに、次のとおり項目を入れてください。\n\n' + JOB_FIELD_RULES_;
}

var JOB_FIELD_RULES_ =
    '- shifts：勤務する日ごとに1つ。同じ日に時間帯が複数あれば時間帯ごとに分け、それぞれの人数を入れる。' +
    '「10/7〜9 各日8名」なら3日分それぞれ8名。日によって時間が違えばその日の時間を使う\n' +
    '- start / end：勤務時間（集合時間ではない）。「HH:MM」の24時間表記\n' +
    '- holiday：日付に「祝」と書かれていれば true\n' +
    '- position：仕事内容を短く（例：「案内業務」「イベント運営（受付・誘導・準備片付け）」）\n' +
    '- pay_basis：「拘束時間×¥1,600」なら「拘束時間」と unit_price 1600。日当なら「日給」\n' +
    '- min_hours：「5h保証」など最低保証時間があれば時間数\n' +
    '- transport_fee：1人あたりの交通費（往復の金額）。transport_note に区間など\n' +
    '- transport_from / transport_to：交通費の区間の始点・終点の駅名や停留所名だけ（例：「梅田」「尼崎センタープール前」。「駅」「往復」は付けない）。書かれていなければ空文字\n' +
    '- meal_fee：食費の金額。金額がなく「支給あり」「なし」などなら meal_note に入れる\n' +
    '- gender：性別の指定（「男女不問」「男女可能」は 男女可）。conditions には性別・年齢などの条件をそのまま\n' +
    '- meeting_note：集合についての注意事項（例：「集合場所がわからなければ担当者に電話」「時間厳守」）。なければ空文字\n' +
    '- notes：時間が前後する可能性など、上の項目にも集合にも当たらない注意事項（短く）\n' +
    '- client_name：依頼文に依頼元の会社名がはっきり書かれていれば。なければ空文字';

var NULLABLE_INT_ = { anyOf: [{ type: 'integer' }, { type: 'null' }] };
var NULLABLE_NUM_ = { anyOf: [{ type: 'number' }, { type: 'null' }] };

function objectSchema_(props) {
  return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}

var JOB_LIST_SCHEMA = objectSchema_({
  cases: { type: 'array', items: objectSchema_({ label: { type: 'string' } }) }
});

var JOB_DETAIL_SCHEMA = objectSchema_({
  client_name: { type: 'string' },
  title: { type: 'string' },
  venue: { type: 'string' },
  prefecture: { type: 'string', description: '会場の都道府県（例：大阪府）。わからなければ空文字' },
  address_access: { type: 'string', description: '住所と最寄り駅からのアクセス' },
  position: { type: 'string' },
  conditions: { type: 'string' },
  gender: { type: 'string', enum: GENDER_REQ },
  dress: { type: 'string' },
  belongings: { type: 'string' },
  meeting_time: { type: 'string' },
  meeting_place: { type: 'string' },
  meeting_note: { type: 'string', description: '集合についての注意事項。なければ空文字' },
  contact: { type: 'string', description: '現場の集合担当者・連絡先' },
  pay_basis: { type: 'string', enum: PAY_BASIS },
  unit_price: NULLABLE_INT_,
  min_hours: NULLABLE_NUM_,
  transport_fee: NULLABLE_INT_,
  transport_note: { type: 'string' },
  transport_from: { type: 'string', description: '交通費の区間の始点の駅名・停留所名。なければ空文字' },
  transport_to: { type: 'string', description: '交通費の区間の終点の駅名・停留所名。なければ空文字' },
  meal_fee: NULLABLE_INT_,
  meal_note: { type: 'string' },
  notes: { type: 'string' },
  shifts: {
    type: 'array',
    items: objectSchema_({
      date: { type: 'string', description: 'YYYY-MM-DD' },
      holiday: { type: 'boolean' },
      start: { type: 'string', description: 'HH:MM。不明なら空文字' },
      end: { type: 'string', description: 'HH:MM。不明なら空文字' },
      break_minutes: NULLABLE_INT_,
      headcount: NULLABLE_INT_,
      note: { type: 'string' }
    })
  }
});

var JOB_ALL_SCHEMA = objectSchema_({ cases: { type: 'array', items: JOB_DETAIL_SCHEMA } });

/** 駅名・停留所名（前後の空白と、最後の「駅」を取る） */
function stationName_(v) {
  return str_(v).trim().replace(/駅$/, '');
}

// ---- 日付と時間 ----

// WEEKDAYS_JA・pad2_ は Validation.gs のものを使う

function ymd_(d) {
  return d.getFullYear() + '/' + pad2_(d.getMonth() + 1) + '/' + pad2_(d.getDate());
}

/** 「2026-10-08」「2026/10/8」→ Date（不正なら null） */
function parseYmd_(s) {
  if (Object.prototype.toString.call(s) === '[object Date]') return isNaN(s.getTime()) ? null : s;
  var m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/.exec(String(s || '').trim());
  if (!m) return null;
  var d = new Date(+m[1], m[2] - 1, +m[3]);
  return d.getMonth() === m[2] - 1 ? d : null;
}

/** 日程 → 「2026/12」（読めなければ ''） */
function monthOf_(date) {
  var d = parseYmd_(date);
  return d ? d.getFullYear() + '/' + pad2_(d.getMonth() + 1) : '';
}

/** 日程の列の値から「月」の列の値を作る。変わる行があれば新しい列の値（2次元）、なければ null */
function monthColumnValues_(dates, months) {
  var changed = false;
  var out = dates.map(function (d, i) {
    var m = str_(d[0]) || Object.prototype.toString.call(d[0]) === '[object Date]' ? monthOf_(d[0]) : '';
    if (m !== str_(months[i][0])) changed = true;
    return [m];
  });
  return changed ? out : null;
}

/** 「8:30」「08:30」「8時30分」→ 「08:30」（不正なら ''） */
function normalizeTime_(s) {
  if (Object.prototype.toString.call(s) === '[object Date]') return pad2_(s.getHours()) + ':' + pad2_(s.getMinutes());
  var m = /^(\d{1,2})\s*[:：時]\s*(\d{0,2})/.exec(String(s || '').trim().replace(/[０-９]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
  }));
  if (!m || +m[1] > 30 || +(m[2] || 0) > 59) return '';
  return pad2_(+m[1]) + ':' + pad2_(+(m[2] || 0));
}

/** onEdit の oldValue（時刻のセルは「0.375」のような数）→「09:00」 */
function cellTimeText_(v) {
  var s = str_(v);
  if (/^\d*\.\d+$|^0$/.test(s) && +s < 1) {
    var m = Math.round(+s * 1440);
    return pad2_(Math.floor(m / 60)) + ':' + pad2_(m % 60);
  }
  return normalizeTime_(s);
}

/**
 * 「出勤者リスト」の請求開始・終了時間に、勤務開始・終了時間を入れる（変える列 → 値。変えないものは入れない）。
 * - 請求の時間が空欄で、勤務の時間が入っていれば、その時間を入れる
 * - 勤務の時間を編集したとき（olds に編集前の勤務の時間）は、請求の時間が空欄か編集前の勤務の時間と同じ（手で変えていない）なら、新しい時間に合わせる
 * - 請求の時間を手で変えていれば、そのまま
 */
var BILL_TIME_PAIRS = [['actualStart', 'billStart'], ['actualEnd', 'billEnd']];
function billTimeFills_(app, olds) {
  var out = {};
  BILL_TIME_PAIRS.forEach(function (p) {
    var act = normalizeTime_(app[p[0]]), bill = normalizeTime_(app[p[1]]);
    var follow = olds && Object.prototype.hasOwnProperty.call(olds, p[0]);
    if (follow && (bill === '' || bill === cellTimeText_(olds[p[0]]))) {
      if (bill !== act) out[p[1]] = act;
    } else if (bill === '' && act && !str_(app[p[1]])) {
      out[p[1]] = act;
    }
  });
  return out;
}

function minutesOf_(hhmm) {
  var t = normalizeTime_(hhmm);
  if (!t) return null;
  return +t.slice(0, 2) * 60 + +t.slice(3);
}

/** 開始〜終了の時間数（日をまたぐ場合も）。不明なら null */
function spanHours_(start, end) {
  var s = minutesOf_(start), e = minutesOf_(end);
  if (s === null || e === null) return null;
  if (e <= s) e += 24 * 60;
  return round2_((e - s) / 60);
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

/** 「2026/10」に months か月足す */
function addMonths_(ym, months) {
  var m = /^(\d{4})\/(\d{2})$/.exec(ym || '');
  if (!m) return '';
  var d = new Date(+m[1], +m[2] - 1 + months, 1);
  return d.getFullYear() + '/' + pad2_(d.getMonth() + 1);
}

function isNum_(v) {
  return typeof v === 'number' && isFinite(v);
}

/** シートの値（文字の「1,600」なども）→ 数値。空なら null */
function toNum_(v) {
  if (isNum_(v)) return v;
  var s = String(v === null || v === undefined ? '' : v).replace(/[¥￥,，円\s]/g, '').replace(/[０-９．]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
  });
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return +s;
}

// ---- Claude の結果 → 画面で確認する案件 ----

function str_(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

/**
 * Claude が返した1案件を、確認画面とシートで使う形にそろえる。
 * 不正な日付は捨て、時間は「HH:MM」にそろえる。
 */
function normalizeCase_(c) {
  var shifts = (c.shifts || []).map(function (s) {
    var d = parseYmd_(s.date);
    if (!d) return null;
    return {
      date: ymd_(d),
      holiday: !!s.holiday,
      start: normalizeTime_(s.start),
      end: normalizeTime_(s.end),
      breakHours: isNum_(s.break_minutes) ? round2_(s.break_minutes / 60) : null,
      headcount: isNum_(s.headcount) && s.headcount > 0 ? s.headcount : null,
      note: str_(s.note)
    };
  }).filter(Boolean);
  shifts.sort(function (a, b) {
    return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  });
  return {
    client: str_(c.client_name),
    title: str_(c.title),
    place: str_(c.venue),
    prefecture: str_(c.prefecture),
    address: str_(c.address_access),
    work: str_(c.position),
    role: DEFAULT_ROLE,
    conditions: str_(c.conditions),
    genderReq: GENDER_REQ.indexOf(c.gender) >= 0 ? c.gender : '記載なし',
    dress: str_(c.dress),
    belongings: str_(c.belongings),
    meetingTime: str_(c.meeting_time),
    meetingPlace: str_(c.meeting_place),
    meetingNote: str_(c.meeting_note),
    contactName: splitContact_(c.contact).name,
    contactPhone: splitContact_(c.contact).phone,
    payBasis: PAY_BASIS.indexOf(c.pay_basis) >= 0 ? c.pay_basis : '記載なし',
    unitPrice: isNum_(c.unit_price) ? c.unit_price : null,
    minHours: isNum_(c.min_hours) ? c.min_hours : null,
    transport: isNum_(c.transport_fee) ? c.transport_fee : null,
    transportNote: str_(c.transport_note),
    transportFrom: stationName_(c.transport_from),
    transportTo: stationName_(c.transport_to),
    mealFee: isNum_(c.meal_fee) ? c.meal_fee : null,
    mealNote: str_(c.meal_note),
    notes: str_(c.notes),
    staffPay: '', // スタッフ向け給与（確認画面で入れる）
    shifts: shifts
  };
}

/** 取引先名の比べ方（全角・半角、空白、大文字・小文字の違いを無視） */
function clientKey_(name) {
  var s = str_(name);
  if (s.normalize) s = s.normalize('NFKC');
  return s.replace(/\s/g, '').toLowerCase();
}

/** 取引先名 → freee の取引先名（通称・正式名称と、全角・半角や空白の違いを無視して比べる）。なければ '' */
function matchPartnerName_(partners, client) {
  var key = clientKey_(client);
  if (!key) return '';
  var hit = partners.filter(function (p) { return clientKey_(p.name) === key || (p.longName && clientKey_(p.longName) === key); })[0];
  return hit ? str_(hit.name) : '';
}

/** その取引先の支払いが、売上計上月の何か月後か */
function paymentMonthsFor_(client, defaultMonths) {
  var key = clientKey_(client);
  for (var name in PAYMENT_TERM_EXCEPTIONS) {
    if (clientKey_(name) === key) return PAYMENT_TERM_EXCEPTIONS[name];
  }
  return isNum_(defaultMonths) ? defaultMonths : DEFAULT_PAYMENT_MONTHS;
}

/** 「時給1,200円」「日給 10000円」→ { unit: '時給', rate: 1200 }（読めなければ null） */
function staffPayTerms_(text) {
  var s = str_(text).replace(/[０-９，]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
  var m = /(時給|日給)\D*?([\d,]+)/.exec(s);
  if (!m) return null;
  return { unit: m[1], rate: +m[2].replace(/,/g, '') };
}

/**
 * 「1:00」と入れたセルが時刻の数値（1日 = 1。1:00 → 0.041666…）に変わってしまったものなら、その分数。違えば null。
 * 1日の割合を分にして5分単位になり、0.25・0.5 など時間で入れた数（4倍して整数）ではないものを時刻とみなす
 */
function timeSerialMinutes_(v) {
  if (!isNum_(v) || v <= 0 || v >= 1) return null;
  var min = v * 1440;
  if (Math.abs(min - Math.round(min)) > 1e-6 || Math.round(min) % 5) return null;
  if (Math.abs(v * 4 - Math.round(v * 4)) < 1e-9) return null;
  return Math.round(min);
}

/**
 * 時刻の数値が小数2桁に丸められて残ったもの（1:00 → 「0.04」、0:30 →「0.02」、0:45 →「0.03」、1:30 →「0.06」）なら、その分数（15分単位）。
 * 0.1 時間（6分）未満の休憩はありえないので、0〜0.1 の数は時刻の数値を丸めたものとみなす。違えば null
 */
function roundedSerialMinutes_(v) {
  var n = isNum_(v) ? v : toNum_(v);
  if (n === null || n <= 0 || n >= 0.1) return null;
  if (isNum_(v) && timeSerialMinutes_(v) !== null) return null; // 丸められていない時刻の数値は timeSerialMinutes_ で読む
  var min = Math.round(n * 1440 / 15) * 15;
  return min > 0 ? min : null;
}

/**
 * 休憩時間のセル → 「1:00」の形の文字に直すべきなら、その文字。直さなくてよければ null。
 * 時刻（Date）は表示されている文字から、時刻の数値は分から作る（Date は日本時間で約19分ずれて読めるため、値は使わない）
 */
function breakCellText_(v, shown) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    var m = /^(\d{1,2}):(\d{2})/.exec(str_(shown));
    return m ? +m[1] + ':' + m[2] : null;
  }
  var min = timeSerialMinutes_(v);
  if (min === null) min = roundedSerialMinutes_(v);
  return min === null ? null : Math.floor(min / 60) + ':' + pad2_(min % 60);
}

/** 休憩時間 → 時間数。数字は時間（12より大きければ分とみなす）、「45分」「1時間30分」「1:00」も読む。空欄は0、読めなければ null */
function breakHours_(v) {
  if (v === '' || v === null || v === undefined) return 0;
  if (Object.prototype.toString.call(v) === '[object Date]') return round2_(v.getHours() + v.getMinutes() / 60);
  if (timeSerialMinutes_(v) !== null) return round2_(timeSerialMinutes_(v) / 60); // 「1:00」が時刻の数値に変わったもの
  if (roundedSerialMinutes_(v) !== null) return round2_(roundedSerialMinutes_(v) / 60); // それが「0.04」などに丸められたもの
  if (isNum_(v)) return v > 12 ? round2_(v / 60) : v;
  var s = str_(v).replace(/[０-９：．]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
  var m;
  if ((m = /^(\d{1,2}):(\d{2})$/.exec(s))) return round2_(+m[1] + +m[2] / 60);
  if ((m = /^(?:(\d+(?:\.\d+)?)\s*時間)?\s*(?:(\d+)\s*分)?$/.exec(s)) && (m[1] || m[2])) return round2_((+m[1] || 0) + (+m[2] || 0) / 60);
  var n = toNum_(s);
  return n === null ? null : (n > 12 ? round2_(n / 60) : n);
}

/** 時間外：1日の実働がこれを超えた分は割増（時給の25%増し） */
var OVERTIME_AFTER_HOURS = 8;
/** 深夜：22時〜翌5時に働いた分は割増（時給の25%増し）。時間外と重なる分は合わせて50%増し */
var NIGHT_START_MINUTES = 22 * 60;
var NIGHT_END_MINUTES = 5 * 60;
var PREMIUM_RATE = 0.25;

/** 勤務（分の区間 [s, e)。日をまたぐなら e は 1440 を超える）のうち、深夜（22時〜5時）に入る分数 */
function nightMinutes_(s, e) {
  var total = 0;
  for (var day = -1; day <= 2; day++) {
    var from = day * 1440 + NIGHT_START_MINUTES, to = (day + 1) * 1440 + NIGHT_END_MINUTES;
    total += Math.max(0, Math.min(e, to) - Math.max(s, from));
  }
  return total;
}

/**
 * 「出勤者リスト」の1行 → 実働時間・時間外と深夜の時間・基本給・時間外割増・深夜割増・給与額（わからなければ ''）。
 * 実働時間 = 勤務終了 − 勤務開始 − 休憩（日をまたぐ勤務も）。
 * 時給：基本給 = 単価 × 実働時間、時間外割増 = 単価 × 25% × 8時間を超えた時間、深夜割増 = 単価 × 25% × 22時〜5時の時間
 *   （それぞれ1円未満四捨五入。時間外で深夜の時間は両方に入るので50%増しになる）。給与額 = 3つの合計。
 *   休憩は時間外・深夜の時間帯の外でとったものとして、時間外は勤務の最後の時間とみなす。
 * 日給：基本給 = 単価（割増はなし）。欠勤の人は0円。
 */
function workPay_(app) {
  var s = minutesOf_(app.actualStart), e = minutesOf_(app.actualEnd);
  var brk = breakHours_(app.actualBreak);
  var r = { actualHours: '', pay: '', overtimeHours: 0, nightHours: 0, basePay: '', overtimePay: '', nightPay: '' };
  var workMin = null;
  if (s !== null && e !== null && brk !== null) {
    if (e <= s) e += 1440;
    workMin = Math.max(0, e - s - Math.round(brk * 60));
    r.actualHours = round2_(workMin / 60);
    var otMin = Math.max(0, workMin - OVERTIME_AFTER_HOURS * 60);
    r.overtimeHours = round2_(otMin / 60);
    r.nightHours = round2_(Math.min(nightMinutes_(s, e), workMin) / 60);
  }
  var rate = toNum_(app.payRate);
  var set = function (base, ot, night) {
    r.basePay = base; r.overtimePay = ot; r.nightPay = night; r.pay = base + ot + night;
  };
  if (ABSENT_STATUSES.indexOf(app.workStatus) >= 0) set(0, 0, 0);
  else if (rate !== null && app.payUnit === '時給' && workMin !== null) {
    var ot = Math.max(0, workMin - OVERTIME_AFTER_HOURS * 60);
    var night = Math.min(nightMinutes_(s, e), workMin);
    set(Math.round(rate * workMin / 60), Math.round(rate * PREMIUM_RATE * ot / 60), Math.round(rate * PREMIUM_RATE * night / 60));
  } else if (rate !== null && app.payUnit === '日給') set(rate, 0, 0);
  return r;
}

/** 時間外・深夜の割増がある行（勤務時間のセルを黄色にする） */
function hasPremium_(r) {
  return r.overtimeHours > 0 || r.nightHours > 0;
}

function unitOf_(payBasis) {
  if (payBasis === '拘束時間' || payBasis === '実働時間') return '時給';
  if (payBasis === '日給') return '日給';
  return '';
}

function yen_(n) {
  return '¥' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 1日（1時間帯）分の金額。
 * 売上 = 単価 ×（時給なら請求する時間）× 人数、総支払額 = 売上 ＋（交通費＋食費）× 人数。
 * 時給の「請求する時間」は、依頼文の支払い方（payBasis）が拘束時間なら勤務時間、実働時間なら実働時間。
 * 人数や単価がわからないときは空欄にする（推測しない）。
 */
function jobAmounts_(row, minHours, payBasis) {
  var span = spanHours_(row.start, row.end);
  var brk = isNum_(row.breakHours) ? row.breakHours : null;
  var work = span !== null && brk !== null ? round2_(Math.max(0, span - brk)) : null;
  var hours = null;
  if (payBasis === '拘束時間') hours = span;
  else if (payBasis === '実働時間') hours = work;
  else if (payBasis === '日給') hours = 1;
  if (hours !== null && isNum_(minHours) && payBasis !== '日給') hours = Math.max(hours, minHours);

  var n = isNum_(row.headcount) ? row.headcount : null;
  var sales = isNum_(row.unitPrice) && hours !== null && n !== null ? Math.round(row.unitPrice * hours * n) : null;
  var extras = (isNum_(row.transport) ? row.transport : 0) + (isNum_(row.meal) ? row.meal : 0);
  var total = sales !== null ? sales + extras * n : null;
  return { workHours: work, sales: sales, total: total };
}

/**
 * 確認画面で直した案件 → シートの行（1日・1時間帯ごと）。
 * @param {Array} cases normalizeCase_ の形（画面で直したもの）
 * @param {{client: string, importId: string, paymentMonthsAfter: number, caseIdPrefix: string, firstCaseNo: number}} opts
 *   caseIdPrefix（「2026-10」）と firstCaseNo があれば、案件IDは「2026-10-0001」、枠IDは「2026-10-0001-01」
 */
function jobRows_(cases, opts) {
  var rows = [];
  var caseNo = 0;
  cases.forEach(function (c, ci) {
    if (!(c.shifts || []).length) return; // 日程のない案件は追加しない（通し番号も使わない）
    var caseId = opts.caseIdPrefix ? caseIdOf_(opts.caseIdPrefix, opts.firstCaseNo + (caseNo++)) : opts.importId + '-' + (ci + 1);
    (c.shifts || []).forEach(function (s, si) {
      var d = parseYmd_(s.date);
      var row = {
        client: str_(c.client) || str_(opts.client),
        title: c.title,
        place: c.place,
        work: c.work,
        role: ROLES.indexOf(str_(c.role).toUpperCase()) >= 0 ? str_(c.role).toUpperCase() : DEFAULT_ROLE,
        date: d ? ymd_(d) : str_(s.date),
        start: normalizeTime_(s.start),
        end: normalizeTime_(s.end),
        weekday: d ? WEEKDAYS_JA[d.getDay()] + (s.holiday ? '祝' : '') : '',
        breakHours: toNum_(s.breakHours),
        dress: str_(c.dress),
        belongings: str_(c.belongings),
        unit: unitOf_(c.payBasis),
        unitPrice: toNum_(c.unitPrice),
        transport: toNum_(c.transport),
        transportFrom: stationName_(c.transportFrom),
        transportTo: stationName_(c.transportTo),
        meal: toNum_(c.mealFee) !== null ? toNum_(c.mealFee) : str_(c.mealNote),
        invoice: INVOICE_OPTIONS[0],
        salesMonth: d ? d.getFullYear() + '/' + pad2_(d.getMonth() + 1) : '',
        headcount: toNum_(s.headcount),
        conditions: c.conditions,
        meetingTime: c.meetingTime,
        meetingPlace: c.meetingPlace,
        meetingNote: str_(c.meetingNote),
        address: c.address,
        contactName: str_(c.contactName),
        contactPhone: str_(c.contactPhone),
        notes: [c.notes, s.note, isNum_(toNum_(c.minHours)) ? toNum_(c.minHours) + '時間保証' : '',
          c.transportNote ? '交通費：' + c.transportNote : ''].filter(Boolean).join('／'),
        staffPay: str_(c.staffPay),
        staffTransport: STAFF_TRANSPORT,
        recruit: RECRUIT.OPEN,
        applied: 0,
        confirmed: 0,
        prefecture: c.prefecture,
        genderReq: c.genderReq,
        caseId: caseId,
        slotId: opts.caseIdPrefix ? slotIdOf_(caseId, si + 1) : caseId + '-' + (si + 1),
        importId: opts.importId
      };
      var a = jobAmounts_(row, toNum_(c.minHours), c.payBasis);
      row.workHours = a.workHours;
      row.sales = a.sales;
      row.total = a.total;
      row.paymentMonth = addMonths_(row.salesMonth, paymentMonthsFor_(row.client, opts.paymentMonthsAfter));
      Object.keys(row).forEach(function (k) { if (row[k] === null) row[k] = ''; });
      rows.push(row);
    });
  });
  return rows;
}

// ---- LINE 配信 ----

/** 「10/8(木) 8:30〜15:30」 */
function slotLabel_(row) {
  var d = parseYmd_(row.date);
  var date = d ? (d.getMonth() + 1) + '/' + d.getDate() + '(' + (row.weekday || WEEKDAYS_JA[d.getDay()]) + ')' : str_(row.date);
  var t = function (x) { return normalizeTime_(x).replace(/^0/, ''); };
  var time = row.start ? t(row.start) + '〜' + (row.end ? t(row.end) : '') : '';
  return (date + ' ' + time).trim();
}

/** 都道府県 → 登録フォームの希望エリア（大阪府 → 大阪） */
function areaOf_(prefecture) {
  return str_(prefecture).replace(/[都府県]$/, '');
}

/**
 * 案件を受け取るスタッフを選ぶ。
 * @param {Array} staff シート「スタッフ登録」の行（rowToRecord_ の形）
 * @param {{statuses: string[], areas: string[], gender: string, weekdays: string[]}} f
 *   areas：案件のエリア（空なら絞らない）／gender：'女性のみ' などの指定（なければ絞らない）／
 *   weekdays：案件の曜日（空なら絞らない）
 */
function jobTargets_(staff, f) {
  return staff.filter(function (r) {
    if (!r.userId || r.blocked) return false;
    if (f.statuses.indexOf(r.status) < 0) return false;
    if (f.areas && f.areas.length) {
      var mine = str_(r.areas).split(LIST_SEPARATOR);
      if (!f.areas.some(function (a) { return mine.indexOf(a) >= 0; })) return false;
    }
    if (f.gender === '女性のみ' && r.gender !== '女性') return false;
    if (f.gender === '男性のみ' && r.gender !== '男性') return false;
    if (f.weekdays && f.weekdays.length) {
      var days = str_(r.weekdays).split(LIST_SEPARATOR);
      if (!f.weekdays.some(function (w) { return days.indexOf(w) >= 0; })) return false;
    }
    return true;
  });
}

/**
 * 1案件の送信先の条件。
 * @param {Array} rows 同じ案件IDの行
 * @param {{statuses: string[], matchArea: boolean, matchGender: boolean, matchWeekday: boolean}} req 画面で選んだ条件
 */
function jobFilter_(rows, req) {
  var weekdays = [];
  rows.forEach(function (r) {
    // 「月祝」は「月」と「祝」のどちらかが勤務できる曜日に入っていれば対象
    String(r.weekday || '').split('').forEach(function (c) { if (weekdays.indexOf(c) < 0) weekdays.push(c); });
  });
  var area = areaOf_(rows[0].prefecture);
  return {
    statuses: req.statuses && req.statuses.length ? req.statuses : [STATUS.ACTIVE],
    areas: req.matchArea && area ? [area] : [],
    gender: req.matchGender ? rows[0].genderReq : '',
    weekdays: req.matchWeekday ? weekdays : []
  };
}

/**
 * 送信先を「受け取る案件の組み合わせ」ごとにまとめる。
 * 例：大阪の案件と京都の案件を選んだら、大阪だけ希望の人・京都だけ・両方の人で別々に送る。
 * @param {Array} groups 案件IDごとの行の配列
 * @return {Array<{groups: Array, userIds: string[]}>}
 */
function jobBuckets_(staff, groups, req) {
  var matched = {}; // userId → この人が受け取る案件（groups の番号）
  var order = [];
  groups.forEach(function (rows, gi) {
    jobTargets_(staff, jobFilter_(rows, req)).forEach(function (r) {
      if (!matched[r.userId]) { matched[r.userId] = []; order.push(r.userId); }
      matched[r.userId].push(gi);
    });
  });
  var buckets = {};
  var keys = [];
  order.forEach(function (id) {
    var key = matched[id].join(',');
    if (!buckets[key]) {
      buckets[key] = { groups: matched[id].map(function (gi) { return groups[gi]; }), userIds: [] };
      keys.push(key);
    }
    buckets[key].userIds.push(id);
  });
  return keys.map(function (k) { return buckets[k]; });
}

/**
 * 送信先を、画面で選んだ人だけに絞る（条件に合わない人は、選ばれていても送らない）。
 * @param {Array<{groups: Array, userIds: string[]}>} buckets jobBuckets_ の結果
 * @param {string[]=} userIds 送る人。省略したら全員に送る
 */
function restrictBuckets_(buckets, userIds) {
  if (!userIds) return buckets;
  var chosen = {};
  userIds.forEach(function (id) { chosen[id] = true; });
  return buckets.map(function (b) {
    return { groups: b.groups, userIds: b.userIds.filter(function (id) { return chosen[id]; }) };
  }).filter(function (b) { return b.userIds.length; });
}

function infoLine_(label, text) {
  return {
    type: 'box', layout: 'baseline', spacing: 'sm',
    contents: [
      { type: 'text', text: label, size: 'xs', color: '#888888', flex: 2 },
      { type: 'text', text: text, size: 'xs', wrap: true, flex: 7 }
    ]
  };
}

/**
 * 1案件ぶんのバブル（応募ボタンは日程・時間帯ごと）。日程が多いときは複数のバブルに分ける。
 * @param {Array} rows 同じ案件IDの行（募集中のものだけ）
 */
function jobBubbles_(rows) {
  var first = rows[0];
  var meal = isNum_(toNum_(first.meal)) ? (toNum_(first.meal) > 0 ? yen_(toNum_(first.meal)) + ' 支給' : '') : str_(first.meal);
  var info = [];
  var where = [first.place, first.address].filter(Boolean).join('\n');
  if (where) info.push(infoLine_('場所', where));
  if (first.work) info.push(infoLine_('仕事', first.work));
  if (first.genderReq === '女性のみ') info.push(infoLine_('募集', '女性スタッフ'));
  if (first.genderReq === '男性のみ') info.push(infoLine_('募集', '男性スタッフ'));
  if (first.meetingTime || first.meetingPlace) info.push(infoLine_('集合', [first.meetingTime, first.meetingPlace].filter(Boolean).join('\n')));
  if (first.dress) info.push(infoLine_('服装', first.dress));
  if (first.belongings) info.push(infoLine_('持ち物', first.belongings));
  if (meal && meal !== 'なし') info.push(infoLine_('食事', meal));

  var bubbles = [];
  for (var i = 0; i < rows.length; i += SLOTS_PER_BUBBLE) {
    var chunk = rows.slice(i, i + SLOTS_PER_BUBBLE);
    var buttons = chunk.map(function (r) {
      return {
        type: 'button', style: 'primary', color: BRAND_BROWN, height: 'sm',
        action: { type: 'postback', label: slotLabel_(r).slice(0, 40), data: 'job=apply&s=' + encodeURIComponent(r.slotId), displayText: slotLabel_(r) + ' に応募します' }
      };
    });
    bubbles.push({
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'md',
        contents: [
          { type: 'text', text: 'お仕事のご案内', size: 'xs', color: BRAND_BROWN, weight: 'bold' },
          { type: 'text', text: (first.title || 'お仕事') + (i > 0 ? '（つづき）' : ''), weight: 'bold', size: 'md', wrap: true },
          // 給与と交通費は目立つように、タイトルのすぐ下に出す
          { type: 'text', text: '💴 ' + (str_(first.staffPay) || '給与はお問い合わせください') + '\n🚃 交通費' + STAFF_TRANSPORT,
            weight: 'bold', size: 'sm', color: BRAND_BROWN, wrap: true },
          // LINE は中身が空の box や text を受け付けないので、項目がなければ入れない
          info.length ? { type: 'box', layout: 'vertical', spacing: 'xs', contents: info } : null,
          { type: 'text', text: '働ける日時のボタンを押すと応募できます（複数可）。', size: 'xxs', color: '#888888', wrap: true }
        ].filter(Boolean)
      },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons }
    });
  }
  return bubbles;
}

/** 選んだ案件（案件IDごとの行）→ 送信するメッセージ（カルーセル。最大5通） */
function jobMessages_(groups) {
  var bubbles = [];
  groups.forEach(function (rows) { bubbles = bubbles.concat(jobBubbles_(rows)); });
  if (!bubbles.length) return [];
  if (bubbles.length > MAX_BUBBLES * MAX_MESSAGES) throw new Error('一度に送れる案件が多すぎます。案件を分けて配信してください');
  var messages = [];
  for (var i = 0; i < bubbles.length; i += MAX_BUBBLES) {
    var part = bubbles.slice(i, i + MAX_BUBBLES);
    messages.push({
      type: 'flex',
      altText: 'お仕事のご案内：' + groups.map(function (g) { return g[0].title; }).join('、').slice(0, 300),
      contents: part.length === 1 ? part[0] : { type: 'carousel', contents: part }
    });
  }
  return messages;
}

/**
 * 応募ボタンが押されたときに、応募を受け付けてよいか。受け付けられない理由（なければ ''）。
 * @param {Object|null} slot 「案件一覧」の行
 * @param {Object|null} staff 「スタッフ登録」の行
 * @param {boolean} already すでに同じ枠に応募しているか
 */
function applyRejectReason_(slot, staff, already, now) {
  if (!staff) return 'お仕事への応募は、スタッフ登録が済んだ方のみ受け付けています。';
  if (!slot) return 'この募集は見つかりませんでした。募集が終了した可能性があります。';
  if (already) return slotLabel_(slot) + ' の「' + slot.title + '」には、すでに応募いただいています。結果をお待ちください。';
  // 「募集終了」の枠への応募は、ここでは止めずに受け付けて見送りにする（applyRecord_）。日程が過ぎた枠は締め切り
  var d = parseYmd_(slot.date);
  if (d) {
    var startMin = minutesOf_(slot.start);
    var begins = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, startMin === null ? 0 : startMin);
    if (now >= begins) return slotLabel_(slot) + ' の「' + slot.title + '」は、募集を締め切りました。';
  }
  return '';
}

/** 応募を受け付けたときの「案件応募」の行。「募集終了」の枠なら、見送りにして見送りの連絡を送った記録を入れる */
function applyRecord_(slot, staff, userId, now) {
  var rec = {
    appliedAt: now, status: APPLY_STATUS.APPLIED, slotId: slot.slotId, caseId: slot.caseId, title: slot.title,
    client: str_(slot.client), place: str_(slot.place), date: slot.date, start: slot.start, end: slot.end,
    name: fullName_(staff), phone: staff.phone, userId: userId
  };
  if (slot.recruit !== RECRUIT.OPEN) {
    rec.status = APPLY_STATUS.DECLINED;
    rec.notifiedAt = now;
    rec.adminMemo = '[' + String(now).slice(5, 16) + '] 募集終了のため自動で見送り';
  }
  return rec;
}

function applyAcceptedText_(slot) {
  return '応募を受け付けました。\n\n' + slot.title + '\n📅 ' + slotLabel_(slot) + '\n📍 ' + slot.place +
    '\n\n担当者が確認して、このトークで結果をお知らせします。';
}

/** 「08:30」「15:30」→「8:30〜15:30」 */
function appTimeText_(app) {
  var s = normalizeTime_(app.start), e = normalizeTime_(app.end);
  if (!s) return '';
  return shortTime_(s) + '〜' + (e ? shortTime_(e) : '');
}

/** 「確定」にしたときの連絡（集合場所などの詳細は、あとで担当者が「詳細連絡を送る」から送る） */
function applyConfirmedText_(app) {
  return app.name + ' さん\n\nお仕事が確定しました！よろしくお願いいたします。\n\n' +
    '■ ' + app.title + '\n📅 ' + app.date + ' ' + appTimeText_(app) + '\n\n' +
    '集合場所・持ち物などの詳細は、後日このトークでお送りします。\n' +
    'ご都合が悪くなった場合は、すぐにこのトークでお知らせください。';
}

function applyCancelledText_(app) {
  return app.name + ' さん\n\n「' + app.title + '」（' + app.date + ' ' + appTimeText_(app) + '）へのご応募は、辞退として承りました。\n\n' +
    'ご連絡ありがとうございました。またのご応募をお待ちしています。';
}

/** 当社からのキャンセルの連絡の初期の文言（画面で毎回書き換えられる） */
var COMPANY_CANCEL_DEFAULT_TEXT = '大変申し訳ございませんが、当社の都合により、こちらのお仕事はキャンセルとさせていただくことになりました。\n' +
  'ご予定を空けていただいていたところ、ご迷惑をおかけして申し訳ございません。\n\nまたのご応募をお待ちしております。';

/** 当社からのキャンセルの連絡：どのお仕事かの部分（決まった形）＋ 画面で入れた文言 */
function companyCancelText_(name, slots, body) {
  var when = slots.map(function (s) { return '📅 ' + jpDate_(s) + ' ' + appTimeText_(s); }).join('\n');
  return name + ' さん\n\n下記のお仕事について、キャンセルのご連絡です。\n\n■ ' + str_(slots[0].title) + '\n' + when + '\n\n' + str_(body).trim();
}

function applyDeclinedText_(app) {
  return app.name + ' さん\n\n「' + app.title + '」（' + app.date + ' ' + appTimeText_(app) + '）にご応募いただき、ありがとうございました。\n\n' +
    '今回は定員に達したため、ご案内できませんでした。またのご応募をお待ちしています。';
}

// ---- 詳細連絡（確定したスタッフに担当者が送る） ----

/** 詳細連絡に必ず載せる緊急連絡先（遅刻・体調不良など、当日に困ったときの連絡先） */
var DETAIL_EMERGENCY_CONTACT = '前田 090-7873-8978';

/** 「服装：…\n持ち物：…」（服装　持ち物 の列）→ 服装と持ち物に分ける */
function splitDress_(text) {
  var dress = [], belongings = [];
  var target = dress;
  String(text || '').split('\n').forEach(function (line) {
    var m = /^\s*(服装|持ち物)[：:]\s*(.*)$/.exec(line);
    if (m) {
      target = m[1] === '服装' ? dress : belongings;
      if (m[2]) target.push(m[2]);
    } else if (line.trim()) {
      target.push(line.trim());
    }
  });
  return { dress: dress.join('\n'), belongings: belongings.join('\n') };
}

function shortTime_(t) {
  return normalizeTime_(t).replace(/^0/, '');
}

/** 「10月8日(木)」 */
function jpDate_(row) {
  var d = parseYmd_(row.date);
  if (!d) return str_(row.date);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日(' + (row.weekday || WEEKDAYS_JA[d.getDay()]) + ')';
}

/** 詳細連絡の入力欄の初期値（「案件一覧」の行から） */
function detailDefaults_(row) {
  // 以前の形（服装の列に「服装：…／持ち物：…」）にも対応する
  var d = str_(row.belongings) ? { dress: str_(row.dress), belongings: str_(row.belongings) } : splitDress_(row.dress);
  var meal = toNum_(row.meal);
  var pay = str_(row.staffPay);
  var contact = str_(row.contactPhone) ? { name: str_(row.contactName), phone: str_(row.contactPhone) } : splitContact_(row.contactName);
  var place = str_(row.address);
  if (row.place && place.indexOf(row.place) < 0) place = (place ? place + '　' : '') + row.place;
  return {
    title: str_(row.title),
    work: str_(row.work),
    place: place,
    timeNote: /前後/.test(str_(row.notes)) ? '多少前後する可能性があります。' : '',
    meetingPlace: str_(row.meetingPlace),
    meetingTime: str_(row.meetingTime),
    meetingNote: str_(row.meetingNote),
    contactName: contact.name,
    contactPhone: contact.phone,
    dress: d.dress,
    pay: pay && !/交通費/.test(pay) ? pay + '＋交通費' : pay,
    meal: meal !== null ? (meal > 0 ? meal + '円支給' : '') : str_(row.meal),
    belongings: d.belongings,
    images: str_(row.detailImages).split(',').map(str_).filter(Boolean),
    pdfs: parsePdfList_(row.detailPdfs)
  };
}

/**
 * スタッフに送る詳細連絡の文面。
 * @param {Object} f detailDefaults_ の形（画面で直したもの）
 * @param {Array} slots このスタッフが確定した日程（「案件一覧」の行）
 */
function detailText_(f, slots) {
  slots = slots.slice().sort(function (a, b) { return str_(a.date) < str_(b.date) ? -1 : str_(a.date) > str_(b.date) ? 1 : 0; });
  var times = slots.map(function (r) { return r.start ? shortTime_(r.start) + '~' + shortTime_(r.end) : ''; });
  var sameTime = times.every(function (t) { return t === times[0]; });
  var time = sameTime ? times[0] : slots.map(function (r, i) { return jpDate_(r) + ' ' + times[i]; }).join('\n');
  if (time && f.timeNote) time += '\n※' + f.timeNote.replace(/^※/, '');

  var parts = [
    str_(f.title) + 'の詳細です。\n\n内容をよく読んで交通費と出発時間をお調べください。'
  ];
  var section = function (label, value) { if (str_(value)) parts.push('■' + label + '\n' + str_(value)); };
  section('タイトル', f.title);
  section('業務内容', f.work);
  section('日程', slots.map(jpDate_).join('・'));
  section('場所', f.place);
  section('時間', time);
  section('集合場所', f.meetingPlace);
  section('集合時間', f.meetingTime);
  section('集合備考', f.meetingNote);
  var name = str_(f.contactName), phone = str_(f.contactPhone);
  if (name) parts.push('■集合担当：' + name + (phone ? '\n' + phone : ''));
  else if (phone) parts.push('■集合担当\n' + phone);
  section('緊急連絡先', DETAIL_EMERGENCY_CONTACT);
  section('服装', f.dress);
  section('ギャランティ', f.pay);
  section('昼食', f.meal);
  section('持ち物', f.belongings);
  section('資料（PDF）', (f.pdfs || []).slice(0, DETAIL_MAX_PDFS).map(function (p) {
    return str_(p.name) + '\n' + driveFileUrl_(p.id);
  }).join('\n\n'));
  return parts.join('\n\n');
}

/** 「前田 090-7873-8978」→ 名前と電話番号に分ける */
function splitContact_(text) {
  var s = str_(text);
  var m = /(0\d{1,4}[-‐－ー−()（）\s]?\d{1,4}[-‐－ー−()（）\s]?\d{3,4})/.exec(toHalfWidth_(s));
  if (!m) return { name: s.replace(/\s+/g, ' '), phone: '' };
  var phone = m[1].replace(/[‐－ー−]/g, '-');
  var name = toHalfWidth_(s).replace(m[1], '').replace(/[：:（）()、,／/]|TEL|電話|携帯/gi, ' ').replace(/\s+/g, ' ').trim();
  return { name: name, phone: phone.trim() };
}

/** 集合担当を「案件一覧」に保存する形（1つの列） */
function joinContact_(name, phone) {
  return [str_(name), str_(phone)].filter(Boolean).join(' ');
}

/** 詳細連絡に添付できる画像の数（本文・画像・返信のお願いで、LINE の1回の上限5通に収める） */
var DETAIL_MAX_IMAGES = 3;
/**
 * 詳細連絡に付けられる PDF の数。LINE では PDF をそのまま送れないため、ドライブに保存して本文にリンクを入れる
 * （「リンクを知っている全員」が見られる設定。Google アカウントがなくても開ける）
 */
var DETAIL_MAX_PDFS = 3;

/** 「案件一覧」の「詳細連絡のPDF」（1行に「ファイルID ファイル名」）→ [{ id, name }] */
function parsePdfList_(v) {
  return str_(v).split(/\r?\n/).map(str_).filter(Boolean).map(function (line) {
    var i = line.indexOf(' ');
    return i < 0 ? { id: line, name: '資料.pdf' } : { id: line.slice(0, i), name: line.slice(i + 1).trim() || '資料.pdf' };
  });
}

/** [{ id, name }] → 「案件一覧」に保存する形 */
function formatPdfList_(pdfs) {
  return (pdfs || []).map(function (p) { return str_(p.id) + ' ' + str_(p.name).replace(/\s+/g, ' '); }).join('\n');
}

/** ドライブのファイルを開く URL（PDF はブラウザの Google ドライブの画面で開く） */
function driveFileUrl_(id) {
  return 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view';
}

/** Google ドライブの画像を LINE で表示できる URL（「リンクを知っている全員」が見られる設定が必要） */
function driveImageUrl_(id) {
  return 'https://lh3.googleusercontent.com/d/' + encodeURIComponent(id);
}

/** 詳細連絡で送るメッセージ：本文 → 画像（最大3枚）→ 交通費・出発時間の返信のお願い */
function detailMessages_(f, slots) {
  var images = (f.images || []).slice(0, DETAIL_MAX_IMAGES).map(function (id) {
    return { type: 'image', originalContentUrl: driveImageUrl_(id), previewImageUrl: driveImageUrl_(id) };
  });
  return [{ type: 'text', text: detailText_(f, slots) }].concat(images, [{ type: 'text', text: travelRequestText_(str_(f.title), slots) }]);
}

/** 詳細連絡のあとに送る、交通費と出発時間の返信のお願い（slots があれば日程も入れる） */
function travelRequestText_(title, slots) {
  var dates = (slots || []).map(jpDate_).join('・');
  return '【ご返信のお願い】\n' +
    '「' + title + '」' + (dates ? '（' + dates + '）' : '') + 'の交通費（往復）と出発時間を調べて、このトークに返信してください。\n\n' +
    '（返信の例）\n交通費：1,060円\n出発時間：7:30\n\n' +
    '※交通費は、ご自宅の最寄り駅から現場の最寄り駅までの往復の金額です\n' +
    '※出発時間は、ご自宅を出発する時間です';
}

/**
 * スタッフの返信から交通費と出発時間を読む。読めなかったものは null / ''。
 * 「交通費：1,060円 出発時間：7:30」「1060円、7時半出発」などに対応。
 */
function parseTravelReply_(text) {
  var t = toHalfWidth_(String(text || '')).replace(/，/g, ',');
  var fare = null;
  var m = /交通費[^\d]{0,12}?([\d,]+)/.exec(t) || /([\d,]+)\s*円/.exec(t) || /[¥￥]\s*([\d,]+)/.exec(t);
  if (m) fare = toNum_(m[1]);
  var depart = '';
  var d = /出発[^\d]{0,8}?(\d{1,2})\s*(?:[:：]\s*(\d{2})|時\s*(半|\d{1,2})?)/.exec(t) ||
    /(\d{1,2})\s*(?:[:：]\s*(\d{2})|時\s*(半|\d{1,2})?)[^\d]{0,4}出発/.exec(t);
  if (!d && fare !== null) d = /(\d{1,2})\s*(?:[:：]\s*(\d{2})|時\s*(半|\d{1,2})?)/.exec(t.replace(m[0], ''));
  if (d) {
    var h = +d[1], mi = d[2] !== undefined ? +d[2] : d[3] === '半' ? 30 : d[3] ? +d[3] : 0;
    if (h <= 23 && mi <= 59) depart = pad2_(h) + ':' + pad2_(mi);
  }
  return { fare: fare, departure: depart };
}

/**
 * 返信を待っている応募（確定・勤務ステータスが詳細送付済か出発時間確認済・交通費か出発時間がまだ・日程が今日以降）を、
 * 案件・日程ごとにまとめて日程の早い順に返す（詳細連絡は日程ごとに送るので、返信も日程ごとに受け付ける）。
 * @param {Array} apps 「出勤者リスト」の行（rowToRecord_ の形。_row にシートの行番号）
 */
function travelPending_(apps, userId, now) {
  var today = ymd_(now);
  var byCase = {};
  var order = [];
  apps.forEach(function (a) {
    if (a.userId !== userId || !a.detailSentAt) return;
    if (a.status !== APPLY_STATUS.CONFIRMED) return;
    if (a.workStatus !== WORK_STATUS.DETAIL_SENT && a.workStatus !== WORK_STATUS.DEPART_TIME_OK) return;
    if (str_(a.fare) !== '' && str_(a.departure) !== '') return;
    var d = parseYmd_(a.date);
    if (d && ymd_(d) < today) return;
    var k = detailGroupKey_(a);
    if (!byCase[k]) { byCase[k] = []; order.push(k); }
    byCase[k].push(a);
  });
  var key = function (a) { return ymd_(parseYmd_(a.date) || now); };
  var groups = order.map(function (id) {
    return byCase[id].sort(function (a, b) { return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0; });
  });
  var first = function (g) { return key(g[0]); };
  groups.sort(function (a, b) { return first(a) < first(b) ? -1 : first(a) > first(b) ? 1 : 0; });
  return groups;
}

/** 詳細連絡をまとめる単位：案件ID ＋ 日程（日程ごとに集合時間が違うことがあるため、日程ごとに送る） */
function detailGroupKey_(a) {
  var d = parseYmd_(a.date);
  return str_(a.caseId) + '|' + (d ? ymd_(d) : str_(a.date));
}

/** 返信を受け付けたときの返事 */
function travelReplyText_(apps, fare, departure, rest) {
  var a = apps[0];
  var dates = apps.map(function (x) { return jpDate_(x); }).join('・');
  var lines = [];
  if (fare !== null && departure) {
    lines.push('「' + a.title + '」（' + dates + '）の\n交通費（往復）：' + yen_(fare) + '\n出発時間：' + shortTime_(departure) +
      '\nを受け付けました。ありがとうございます。');
    if (rest) lines.push('続けて「' + rest[0].title + '」（' + rest.map(jpDate_).join('・') + '）の交通費と出発時間も送ってください。');
  } else if (fare !== null) {
    lines.push('「' + a.title + '」の交通費（往復）' + yen_(fare) + ' を受け付けました。\n出発時間も送ってください（例：出発時間：7:30）。');
  } else {
    lines.push('「' + a.title + '」の出発時間 ' + shortTime_(departure) + ' を受け付けました。\n交通費（往復）も送ってください（例：交通費：1,060円）。');
  }
  return lines.join('\n\n');
}

// ---- 出発確認（出発時間になったら「予定通り出発しましたか？」を送る） ----

/**
 * 出発する日時（日程＋出発時間）。出発時間が開始時刻より遅ければ前日の出発とみなす（深夜・早朝の勤務）。
 */
function departureAt_(app) {
  var d = parseYmd_(app.date);
  var dep = minutesOf_(app.departure);
  if (!d || dep === null) return null;
  var at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, dep);
  var start = minutesOf_(app.start);
  if (start !== null && dep > start) at = new Date(at.getTime() - 24 * 3600000);
  return at;
}

/**
 * 今すること：'check'（出発確認を送る）／'alert'（返信がないので担当者にメール）／''
 */
function departureAction_(app, now) {
  if (app.status !== APPLY_STATUS.CONFIRMED) return '';
  if (app.workStatus === WORK_STATUS.DEPART_TIME_OK && !app.departCheckSentAt) {
    var at = departureAt_(app);
    if (at && now >= at && now < new Date(at.getTime() + DEPART_CHECK_WINDOW_MINUTES * 60000)) return 'check';
    return '';
  }
  if (app.workStatus === WORK_STATUS.DEPART_CHECKING && !app.departAnswer && !app.departAlertAt) {
    var sent = parseTimestamp_(app.departCheckSentAt);
    if (sent && now >= new Date(sent.getTime() + DEPART_ALERT_MINUTES * 60000)) return 'alert';
  }
  return '';
}

/** 出発確認のメッセージ（「はい」「いいえ」のボタン付き） */
function departureCheckMessage_(app) {
  var text = 'おはようございます。出発時間になりました。\n\n予定通り出発しましたでしょうか？';
  var data = function (ans) { return 'dep=' + ans + '&s=' + encodeURIComponent(app.slotId); };
  return {
    type: 'template',
    altText: text,
    template: {
      type: 'confirm',
      text: text,
      actions: [
        { type: 'postback', label: 'はい', data: data('yes'), displayText: 'はい' },
        { type: 'postback', label: 'いいえ', data: data('no'), displayText: 'いいえ' }
      ]
    }
  };
}

function departureYesText_() {
  return 'ご連絡ありがとうございます。\nお気をつけてお越しください。本日もよろしくお願いいたします。';
}

function departureNoText_() {
  return 'ご連絡ありがとうございます。\n担当者から連絡しますので、このトークで今の状況（到着できそうな時刻など）を教えてください。';
}

/** 担当者へのメール（返信がない・「いいえ」と答えた） */
function departureAlertMail_(app, reason, sheetUrl) {
  var subject = '[セブンハーツ] 出発確認：' + app.name + ' さん（' + reason + '）';
  var body = [
    app.name + ' さんの出発確認について、' + reason + '。',
    '',
    '案件：' + app.title,
    '日程：' + app.date + ' ' + appTimeText_(app),
    '出発時間：' + shortTime_(app.departure),
    '電話番号：' + (app.phone || '（未登録）'),
    '',
    '状況を確認して、「出勤者リスト」の勤務ステータスを「出勤」「遅刻」「連絡欠勤」「無断欠勤」などに変えてください。',
    sheetUrl || ''
  ].join('\n');
  return { subject: subject, body: body };
}

/**
 * 「案件応募」の日程・開始時間・終了時間・取引先・場所を「案件一覧」に合わせる。変わったところだけ返す。
 * @param {Array} apps 「案件応募」の行（_row 付き）
 * @param {Object} slots 枠ID → 「案件一覧」の行
 */
/**
 * 「案件一覧」で行をコピーして別の日程を作ると、枠IDまで同じになり、別の日程が同じ枠として扱われてしまう。
 * 同じ枠IDの2行目以降に新しい枠IDを付け、その日程・時間の応募も新しい枠IDに付け替える。
 * @param {Array} jobs 「案件一覧」の行（_row 付き）
 * @param {Array} apps 「案件応募」の行（_row 付き）
 * @return {{jobs: Array<{row: number, slotId: string}>, apps: Array<{row: number, slotId: string}>}}
 */
function duplicateSlotFixes_(jobs, apps) {
  var used = {}, first = {}, out = { jobs: [], apps: [] };
  var key = function (r) { var d = parseYmd_(r.date); return (d ? ymd_(d) : str_(r.date)) + ' ' + normalizeTime_(r.start); };
  jobs.forEach(function (j) { if (j.slotId) used[j.slotId] = true; });
  jobs.forEach(function (j) {
    var id = str_(j.slotId);
    if (!id) return;
    if (!first[id]) { first[id] = j; return; }
    var base = str_(j.caseId) || id.replace(/-\d+$/, '');
    var idOf = function (k) { return CASE_ID_RE.test(base) ? slotIdOf_(base, k) : base + '-' + k; };
    var n = 1;
    while (used[idOf(n)]) n++;
    var newId = idOf(n);
    used[newId] = true;
    out.jobs.push({ row: j._row, slotId: newId });
    // 1行目と日程・開始時間が違えば、この日程・時間の応募はこの行のもの
    if (key(j) === key(first[id])) return;
    apps.forEach(function (a) {
      if (a.slotId === id && key(a) === key(j)) out.apps.push({ row: a._row, slotId: newId });
    });
  });
  return out;
}

// ---- 案件ID・枠ID ----
// 案件ID：「2026-10-0001」（登録した年・月と、その月の通し番号4桁）。枠ID：「2026-10-0001-01」（案件IDと日程の番号2桁）

var CASE_ID_RE = /^(\d{4}-\d{2})-(\d{4})$/;

function caseIdOf_(prefix, no) {
  return prefix + '-' + ('000' + no).slice(-4);
}

function slotIdOf_(caseId, no) {
  return caseId + '-' + (no < 10 ? '0' : '') + no;
}

/** その月（「2026-10」）の次の通し番号 */
function nextCaseNo_(caseIds, prefix) {
  var max = 0;
  caseIds.forEach(function (id) {
    var m = CASE_ID_RE.exec(str_(id));
    if (m && m[1] === prefix) max = Math.max(max, +m[2]);
  });
  return max + 1;
}

/** 取込ID（yyMMddHHmmss）や日程 → 「2026-10」 */
function caseIdPrefixOf_(importId, date) {
  var m = /^(\d{2})(\d{2})\d{8}$/.exec(str_(importId));
  if (m) return '20' + m[1] + '-' + m[2];
  var d = parseYmd_(date);
  return d ? d.getFullYear() + '-' + pad2_(d.getMonth() + 1) : '';
}

/**
 * 以前の形式（「261006120000-1」）の案件ID・枠IDを、新しい形式に振り直す。
 * 案件は取り込んだ順に、取り込んだ月ごとの通し番号を付ける。応募の枠ID・案件IDも付け替え、もとの枠IDは「旧枠ID」に残す
 * （すでに送った LINE の応募ボタンなどが、もとの枠IDのままでも使えるように）。
 */
function jobIdMigration_(jobs, apps) {
  var out = { jobs: [], apps: [] };
  var used = jobs.map(function (j) { return j.caseId; });
  var order = [], byCase = {};
  jobs.forEach(function (j) {
    if (!j.caseId || CASE_ID_RE.test(str_(j.caseId))) return;
    if (!byCase[j.caseId]) { byCase[j.caseId] = []; order.push(j.caseId); }
    byCase[j.caseId].push(j);
  });
  var slotMap = {}, caseMap = {};
  order.forEach(function (oldCase) {
    var rows = byCase[oldCase];
    var prefix = caseIdPrefixOf_(rows[0].importId, rows[0].date);
    if (!prefix) return;
    var newCase = caseIdOf_(prefix, nextCaseNo_(used, prefix));
    used.push(newCase);
    caseMap[oldCase] = newCase;
    rows.forEach(function (j, i) {
      var newSlot = slotIdOf_(newCase, i + 1);
      if (j.slotId) slotMap[j.slotId] = newSlot;
      out.jobs.push({ row: j._row, caseId: newCase, slotId: newSlot, oldSlotId: str_(j.slotId) });
    });
  });
  apps.forEach(function (a) {
    if (slotMap[a.slotId] || caseMap[a.caseId]) {
      out.apps.push({ row: a._row, slotId: slotMap[a.slotId] || a.slotId, caseId: caseMap[a.caseId] || a.caseId });
    }
  });
  return out;
}

/** 枠IDごとの応募人数（辞退以外）と確定人数 */
function slotCounts_(apps) {
  var counts = {};
  apps.forEach(function (a) {
    if (!a.slotId || isWithdrawnApply_(a.status)) return;
    var c = counts[a.slotId] || (counts[a.slotId] = { applied: 0, confirmed: 0 });
    c.applied++;
    if (a.status === APPLY_STATUS.CONFIRMED) c.confirmed++;
  });
  return counts;
}

/** 「案件一覧」の応募人数・確定人数で、数え直して変わる行だけ返す */
function slotCountChanges_(jobs, apps) {
  var counts = slotCounts_(apps);
  var out = [];
  jobs.forEach(function (j) {
    if (!j.slotId) return;
    var c = counts[j.slotId] || { applied: 0, confirmed: 0 };
    var f = {};
    if (toNum_(j.applied) !== c.applied) f.applied = c.applied;
    if (toNum_(j.confirmed) !== c.confirmed) f.confirmed = c.confirmed;
    // 確定人数が募集人数に達したら「募集終了」に（確定人数が変わったときだけ。あとで手で「募集中」に戻すこともできる）
    var need = toNum_(j.headcount);
    if (f.confirmed !== undefined && need > 0 && c.confirmed >= need && j.recruit === RECRUIT.OPEN) f.recruit = RECRUIT.CLOSED;
    if (Object.keys(f).length) out.push({ row: j._row, fields: f });
  });
  return out;
}

/**
 * シフト提出の画面に出す、その人の確定したお仕事（その月の分。日付・開始時間順）。
 * @param {Array} apps 「案件応募」の行
 * @param {Object} slots 枠ID → 「案件一覧」の行（場所・集合などを出すため）
 */
function confirmedJobsInMonth_(apps, slots, userId, year, month) {
  var out = [];
  apps.forEach(function (a) {
    if (a.userId !== userId || a.status !== APPLY_STATUS.CONFIRMED) return;
    if (ABSENT_STATUSES.indexOf(a.workStatus) >= 0) return;
    var d = parseYmd_(a.date);
    if (!d || d.getFullYear() !== year || d.getMonth() + 1 !== month) return;
    var s = slots[a.slotId] || {};
    out.push({
      day: d.getDate(),
      label: slotLabel_(a),
      title: str_(a.title || s.title),
      place: str_(s.place),
      meeting: [s.meetingTime, s.meetingPlace].map(str_).filter(Boolean).join(' '),
      sort: ymd_(d) + normalizeTime_(a.start)
    });
  });
  out.sort(function (x, y) { return x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : 0; });
  out.forEach(function (j) { delete j.sort; });
  return out;
}

function applyTimeChanges_(apps, slots) {
  var changes = [];
  apps.forEach(function (a) {
    var s = slots[a.slotId];
    if (!s) return;
    var want = { date: str_(s.date), start: normalizeTime_(s.start), end: normalizeTime_(s.end), client: str_(s.client), place: str_(s.place) };
    var have = { date: str_(a.date), start: normalizeTime_(a.start), end: normalizeTime_(a.end), client: str_(a.client), place: str_(a.place) };
    var diff = {};
    Object.keys(want).forEach(function (k) { if (want[k] !== have[k]) diff[k] = want[k]; });
    if (Object.keys(diff).length) changes.push({ row: a._row, fields: diff });
  });
  return changes;
}

// ---- 「案件応募」に手で追加する（ManualApply.html） ----

/**
 * 手で追加する応募 → 追加できない理由（なければ ''）。staff は「スタッフ登録」の行（LINE 未登録の人は null）。
 * isPartner：名前が「取引先一覧」の取引先（会社として人を出してもらう）。同じ日にほかの日程で確定していても追加できる
 */
function manualApplyError_(apps, slot, staff, req, isPartner) {
  if (!slot) return '日程を選んでください（「案件一覧」に見つかりません）';
  if (req.status !== APPLY_STATUS.APPLIED && req.status !== APPLY_STATUS.CONFIRMED) return '状態は「応募」か「確定」を選んでください';
  if (!staff && !str_(req.name)) return 'スタッフを選ぶか、名前を入れてください';
  var name = staff ? fullName_(staff) : str_(req.name);
  var same = function (a) {
    return staff ? a.userId === staff.userId : !a.userId && clientKey_(a.name) === clientKey_(name);
  };
  // 取引先は同じ日程に何人でも出せるので、2回目の追加も止めない
  var dup = !isPartner && apps.filter(function (a) { return a.slotId === slot.slotId && same(a) && !isWithdrawnApply_(a.status); })[0];
  if (dup) return name + ' さんは、この日程（' + str_(dup.date) + ' ' + appTimeText_(dup) + '）にすでに「' + dup.status + '」で入っています';
  if (req.status === APPLY_STATUS.CONFIRMED && !isPartner) {
    var day = function (a) { var d = parseYmd_(a.date); return d ? ymd_(d) : str_(a.date); };
    var other = apps.filter(function (a) { return a.status === APPLY_STATUS.CONFIRMED && same(a) && day(a) === day(slot); })[0];
    if (other) return name + ' さんは ' + confirmConflictMemo_(other);
  }
  return '';
}

/** 手で追加する応募の行 */
function manualApplyRecord_(slot, staff, req, now) {
  // 給与形態・単価は「出勤者リスト」に入れるときに「案件一覧」から入る
  return {
    appliedAt: now, status: req.status, slotId: slot.slotId, caseId: slot.caseId, title: slot.title,
    client: str_(slot.client), place: str_(slot.place),
    date: slot.date, start: slot.start, end: slot.end,
    name: staff ? fullName_(staff) : str_(req.name),
    phone: staff ? staff.phone : str_(req.phone),
    userId: staff ? staff.userId : '',
    // 確定で「連絡しない」を選んだときは、あとで自動で送らないよう記録しておく
    notifiedAt: req.status === APPLY_STATUS.CONFIRMED && !(staff && req.notify) ? '連絡なし（手動で追加）' : '',
    adminMemo: '[' + String(now).slice(5, 16) + '] 手動で追加'
  };
}

// ---- 終了確認（勤務終了予定時間に、勤務時間などの報告をお願いする） ----

/** 終了確認を送ってから返信を受け付ける時間（時間）。これを過ぎた返信は担当者が手で対応する */
var END_REPORT_HOURS = 24;
/** 報告のあと、続けて送られてきたメッセージも報告に足す時間（分）。返事は送らない */
var END_REPORT_APPEND_MINUTES = 30;

/** 勤務終了予定の日時（終了が開始より早ければ翌日） */
function endAt_(app) {
  var d = parseYmd_(app.date);
  var end = minutesOf_(app.end);
  if (!d || end === null) return null;
  var at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, end);
  var start = minutesOf_(app.start);
  if (start !== null && end <= start) at = new Date(at.getTime() + 24 * 3600000);
  return at;
}

/** 終了確認を送るか（確定・欠勤でない・まだ送っていない・終了予定時間から60分以内） */
function endCheckDue_(app, now) {
  if (app.status !== APPLY_STATUS.CONFIRMED || app.endCheckSentAt) return false;
  if (ABSENT_STATUSES.indexOf(app.workStatus) >= 0) return false;
  var at = endAt_(app);
  return !!at && now >= at && now < new Date(at.getTime() + DEPART_CHECK_WINDOW_MINUTES * 60000);
}

function endCheckText_() {
  return 'お疲れ様です。勤務終了予定時間になりました。\n\n' +
    '本日の業務の開始時間、終了時間、休憩時間を返信してください。\n\n' +
    '（返信の例）\n開始 9:00\n終了 18:00\n休憩 1時間';
}

/**
 * 終了報告の文 → 勤務開始・終了時間と休憩時間（読めなかったものは入れない）。
 * 「開始 9:00 / 終了 18:00 / 休憩 1時間」「9時〜18時半 休憩45分」「出勤9:00 退勤17:30 休憩なし」などを読む
 * @return {{actualStart: (string|undefined), actualEnd: (string|undefined), actualBreak: (string|undefined)}}
 */
function parseWorkReport_(text) {
  var s = str_(text);
  if (s.normalize) s = s.normalize('NFKC');
  s = s.replace(/[〜～~ー－−―]/g, '〜');
  var TIME = '(\\d{1,2})\\s*(?:[:時]\\s*(半|\\d{1,2})?\\s*分?)?';
  var hm = function (h, m) {
    var min = m === '半' ? 30 : +(m || 0);
    if (+h > 30 || min > 59) return undefined;
    return pad2_(+h) + ':' + pad2_(min);
  };
  var out = {};
  var m;
  if ((m = new RegExp('(?:開始|出勤|入り|スタート)[^\\d\\n]{0,6}' + TIME).exec(s))) out.actualStart = hm(m[1], m[2]);
  if ((m = new RegExp('(?:終了|退勤|上がり|あがり|終わり|おわり)[^\\d\\n]{0,6}' + TIME).exec(s))) out.actualEnd = hm(m[1], m[2]);
  if (!out.actualStart || !out.actualEnd) {
    // 「9:00〜18:00」「9時から18時」（時刻の書き方のときだけ）
    var T2 = '(\\d{1,2})\\s*(?::\\s*(\\d{2})|時\\s*(半|\\d{1,2})?\\s*分?)';
    if ((m = new RegExp(T2 + '\\s*(?:〜|から|-)\\s*' + T2).exec(s))) {
      if (!out.actualStart) out.actualStart = hm(m[1], m[2] || m[3]);
      if (!out.actualEnd) out.actualEnd = hm(m[4], m[5] || m[6]);
    }
  }
  if (/休憩[^\d\n]{0,4}(?:なし|無し|無|0\s*(?:分|時間)?(?!\d|:|\.))/.test(s)) out.actualBreak = '0:00';
  else if ((m = /休憩[^\d\n]{0,4}(\d{1,2}):(\d{2})/.exec(s))) out.actualBreak = +m[1] + ':' + m[2];
  else if ((m = /休憩[^\d\n]{0,4}(?:(\d+(?:\.\d+)?)\s*(?:時間|h|H))?\s*(?:(\d+)\s*(?:分|m|min))?/.exec(s)) && (m[1] || m[2])) {
    var min = Math.round((+m[1] || 0) * 60 + (+m[2] || 0));
    out.actualBreak = Math.floor(min / 60) + ':' + pad2_(min % 60);
  }
  Object.keys(out).forEach(function (k) { if (out[k] === undefined) delete out[k]; });
  return out;
}

/**
 * 終了報告から「出勤者リスト」に入れる勤務時間（変える列 → 値）。
 * 空欄の列と、前の報告から入れたままの列（続けて送られた訂正）だけ変える。担当者が手で直した列は変えない
 * @param {string} newText 今回のメッセージ  @param {string=} oldText それより前の報告（続けて送られたとき）
 */
function workReportFills_(app, newText, oldText) {
  // 続けて送られたもの（newText）は、前の報告（oldText）より優先する（「すみません、終了 18:30でした」など）
  var before = oldText ? parseWorkReport_(oldText) : {};
  var now = Object.assign({}, before, parseWorkReport_(newText));
  var same = function (k, a, b) {
    return k === 'actualBreak' ? breakHours_(a) === breakHours_(b) : normalizeTime_(a) === normalizeTime_(b);
  };
  var out = {};
  Object.keys(now).forEach(function (k) {
    var cur = str_(app[k]);
    if (cur === '' || (before[k] !== undefined && same(k, cur, before[k]))) {
      if (!same(k, cur, now[k]) || cur === '') out[k] = now[k];
    }
  });
  return out;
}

function endThanksText_() {
  return '返信ありがとうございます。本日もご勤務お疲れ様でした。\n\nお気をつけておかえりください';
}

/**
 * スタッフのメッセージを終了報告として受け付けるか。
 * @return {{app: Object, mode: 'report'|'append'}|null}
 *   report：終了確認への最初の返信（お礼を返す）／append：報告のすぐあとに続けて送られたもの（報告に足す。返事はしない）
 */
function endReportTarget_(apps, userId, now) {
  var best = null;
  apps.forEach(function (a) {
    if (a.userId !== userId || a.status !== APPLY_STATUS.CONFIRMED || !a.endCheckSentAt) return;
    var sent = parseTimestamp_(a.endCheckSentAt);
    if (!sent || now - sent > END_REPORT_HOURS * 3600000) return;
    var mode = '';
    if (!a.endReportAt) mode = 'report';
    else {
      var at = parseTimestamp_(a.endReportAt);
      if (at && now - at <= END_REPORT_APPEND_MINUTES * 60000) mode = 'append';
    }
    if (!mode) return;
    // 返信待ちを優先し、同じなら最近送ったもの
    if (!best || (mode === 'report' && best.mode === 'append') ||
        (mode === best.mode && str_(a.endCheckSentAt) > str_(best.app.endCheckSentAt))) {
      best = { app: a, mode: mode };
    }
  });
  return best;
}

// ---- 同じ人が同じ日に二重に確定しないように ----

/**
 * 「確定」にした行のうち、同じ人がすでに同じ日に確定しているものを探す（その行は確定にできない）。
 * 一度に複数の行を確定にしたときは、上の行を優先する。
 * @param {Array} apps 「案件応募」の全行（_row 付き。今回の編集を反映したもの）
 * @param {number[]} editedRows 今回「状態」を変えた行（シートの行番号）
 * @return {Array<{row: number, other: Object}>} 確定にできない行と、先に確定していた行
 */
function confirmConflicts_(apps, editedRows) {
  var edited = {};
  editedRows.forEach(function (r) { edited[r] = true; });
  var day = function (a) { var d = parseYmd_(a.date); return d ? ymd_(d) : str_(a.date); };
  var confirmed = apps.filter(function (a) { return a.status === APPLY_STATUS.CONFIRMED && a.userId; });
  var reverted = {};
  var out = [];
  editedRows.slice().sort(function (a, b) { return a - b; }).forEach(function (row) {
    var app = confirmed.filter(function (a) { return a._row === row; })[0];
    if (!app) return;
    var other = confirmed.filter(function (a) {
      if (a._row === row || reverted[a._row] || a.userId !== app.userId || day(a) !== day(app)) return false;
      // 今回いっしょに確定にした行は、上の行だけを先に確定したものとみなす
      return !edited[a._row] || a._row < row;
    })[0];
    if (other) {
      reverted[row] = true;
      out.push({ row: row, other: other });
    }
  });
  return out;
}

function confirmConflictMemo_(other) {
  return '同じ日（' + other.date + '）に「' + other.title + '」（' + appTimeText_(other) + '）で確定しているため、確定にできませんでした';
}


// ---- 「勤務スタッフ」カレンダー（確定したスタッフの勤務の予定） ----

/** 確定したスタッフの勤務を登録する Google カレンダーの名前（WORK_CALENDAR_ID が空のとき） */
var WORK_CALENDAR_NAME = '勤務スタッフ';
/** 1分の自動処理で作る・消す予定の数の上限（多いときは次の1分に回す） */
var WORK_CALENDAR_MAX_PER_RUN = 20;

/** 勤務の予定に入れる内容（これが変わったら予定を作り直す） */
function workEventKey_(app) {
  var d = parseYmd_(app.date);
  return [d ? ymd_(d) : '', normalizeTime_(app.start), normalizeTime_(app.end), str_(app.title), str_(app.name), str_(app.phone)].join('|');
}

/**
 * 「勤務スタッフ」カレンダーの予定をどうするか：'create' / 'update' / 'delete' / ''（何もしない）
 * - 状態が「確定」で欠勤でない → 予定がなければ作る（過ぎた日は作らない）。内容が変わっていれば作り直す
 * - それ以外（見送り・辞退・応募に戻した・連絡欠勤・無断欠勤）→ 予定があれば消す
 */
function workCalendarAction_(app, now) {
  var d = parseYmd_(app.date);
  var active = app.status === APPLY_STATUS.CONFIRMED && ABSENT_STATUSES.indexOf(app.workStatus) < 0 && !!d && !!str_(app.name);
  if (active) {
    if (!str_(app.workEventId)) return d < startOfDay_(now) ? '' : 'create';
    return workEventKey_(app) === str_(app.workEventKey) ? '' : 'update';
  }
  return str_(app.workEventId) ? 'delete' : '';
}

/**
 * 予定の中身。時間がわかれば時間の予定（終了が開始より前なら翌日まで）、わからなければ終日の予定。
 * slot は「案件一覧」の行（場所・住所・集合など。なければ null）
 */
function workEventSpec_(app, slot, sheetUrl) {
  slot = slot || {};
  var d = parseYmd_(app.date);
  var s = minutesOf_(app.start), e = minutesOf_(app.end);
  var spec = { title: str_(app.name) + '（' + str_(app.title) + '）', allDay: s === null || e === null };
  if (spec.allDay) {
    spec.start = d;
  } else {
    spec.start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, s);
    spec.end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (e <= s ? 1 : 0), 0, e);
  }
  spec.location = str_(slot.address) || str_(slot.place);
  spec.description = [
    '氏名：' + str_(app.name),
    app.phone ? '電話番号：' + str_(app.phone) : '',
    '案件：' + str_(app.title) + (slot.client ? '（' + str_(slot.client) + '）' : ''),
    '日時：' + ymd_(d) + (spec.allDay ? '' : ' ' + appTimeText_(app)),
    slot.place ? '場所：' + str_(slot.place) : '',
    slot.meetingTime || slot.meetingPlace ? '集合：' + [str_(slot.meetingTime), str_(slot.meetingPlace)].filter(Boolean).join(' ') : '',
    slot.contactName || slot.contactPhone ? '集合担当：' + joinContact_(slot.contactName, slot.contactPhone) : '',
    '枠ID：' + str_(app.slotId),
    sheetUrl ? '\nシート「案件応募」で状態を変えると、この予定も1分以内に変わります（見送り・辞退・欠勤にすると消えます）。\n' + sheetUrl : ''
  ].filter(Boolean).join('\n');
  return spec;
}

// ---- 売上ダッシュボード（取引先ごとの月次の売上：依頼と実績の比較） ----

var SALES_DASHBOARD_SHEET = '売上ダッシュボード';
var SALES_DASHBOARD_PAST_MONTHS = 12;  // 今月を含めて、さかのぼって表示する月数
var SALES_DASHBOARD_FUTURE_MONTHS = 6; // 先の月（予定の案件）は、データがあればこの月数まで表示する
var NO_CLIENT = '（取引先なし）';

/**
 * 取引先ごと・月ごとの「依頼」と「実績」。
 * - 依頼売上・依頼人数：「案件一覧」の売上（単価 × 時間 × 依頼の人数）と人数
 * - 実売上・稼働人数：「出勤者リスト」の確定の人の請求額（手入力があればその金額、なければ自動。交通費・食費は含めない）と人数。
 *   欠勤で取消になった人は人数に入れず、請求額（手入力）があればキャンセル料として実売上に入れる
 * 月は「案件一覧」の売上計上月（空なら日程の月）。金額が空欄の行は金額に含めず、月ごとの件数を数える。
 * @param {Array} rows 「案件一覧」の行、attends 「出勤者リスト」の行、nowYm 今月（「2026/11」）
 */
function salesDashboard_(rows, attends, nowYm) {
  var first = addMonths_(nowYm, -(SALES_DASHBOARD_PAST_MONTHS - 1));
  var limit = addMonths_(nowYm, SALES_DASHBOARD_FUTURE_MONTHS);
  var slots = {};
  rows.forEach(function (r) { if (str_(r.slotId)) slots[r.slotId] = r; });
  var monthOf = function (r) { return ymOf_(r.salesMonth) || ymOf_(parseYmd_(r.date)); };
  var inRange = function (ym) { return ym && ym >= first && ym <= limit; };

  var reqRecs = [], actRecs = [];
  var last = nowYm;
  rows.forEach(function (r) {
    var ym = monthOf(r);
    if (!inRange(ym)) return;
    if (ym > last) last = ym;
    reqRecs.push({ ym: ym, r: r });
  });
  (attends || []).forEach(function (a) {
    var slot = slots[a.slotId] || {};
    var ym = monthOf(slot) || ymOf_(parseYmd_(a.date));
    if (!inRange(ym)) return;
    var manual = str_(a.billManual) === '' ? null : toNum_(a.billManual);
    var absent = ABSENT_STATUSES.indexOf(a.workStatus) >= 0;
    var working = a.status === APPLY_STATUS.CONFIRMED && !absent;
    var cancelFee = !working && absent && manual !== null && (a.status === APPLY_STATUS.CONFIRMED || a.status === ATTEND_CANCELLED);
    if (!working && !cancelFee) return;
    if (ym > last) last = ym;
    actRecs.push({ ym: ym, a: a, slot: slot, people: working ? 1 : 0, amount: manual !== null ? manual : (working ? toNum_(a.billAuto) : null) });
  });

  var months = [];
  for (var m = first; m <= last; m = addMonths_(m, 1)) months.push(m);
  var idx = {};
  months.forEach(function (ym, i) { idx[ym] = i; });
  var zeros = function () { return months.map(function () { return 0; }); };
  var sum = function (arr) { return arr.reduce(function (s, v) { return s + v; }, 0); };

  var clients = {};
  var client = function (name) {
    name = str_(name) || NO_CLIENT;
    if (!clients[name]) clients[name] = { name: name, req: zeros(), reqPeople: zeros(), act: zeros(), actPeople: zeros() };
    return clients[name];
  };
  var total = { req: zeros(), reqPeople: zeros(), act: zeros(), actPeople: zeros() };
  var missingReq = zeros(), missingAct = zeros();
  var invoice = {};
  INVOICE_OPTIONS.forEach(function (o) { invoice[o] = zeros(); });

  reqRecs.forEach(function (x) {
    var i = idx[x.ym], c = client(x.r.client);
    var people = toNum_(x.r.headcount) || 0;
    c.reqPeople[i] += people; total.reqPeople[i] += people;
    var sales = toNum_(x.r.sales);
    if (sales === null) { missingReq[i]++; return; }
    c.req[i] += sales; total.req[i] += sales;
  });
  actRecs.forEach(function (x) {
    var i = idx[x.ym], c = client(x.slot.client || x.a.client);
    c.actPeople[i] += x.people; total.actPeople[i] += x.people;
    if (x.amount === null) { missingAct[i]++; return; }
    c.act[i] += x.amount; total.act[i] += x.amount;
    var inv = INVOICE_OPTIONS.indexOf(str_(x.slot.invoice)) >= 0 ? str_(x.slot.invoice) : INVOICE_OPTIONS[0];
    invoice[inv][i] += x.amount;
  });

  var list = Object.keys(clients).map(function (k) {
    var c = clients[k];
    c.reqTotal = sum(c.req); c.actTotal = sum(c.act); c.reqPeopleTotal = sum(c.reqPeople); c.actPeopleTotal = sum(c.actPeople);
    return c;
  }).sort(function (a, b) { return b.actTotal - a.actTotal || b.reqTotal - a.reqTotal || a.name.localeCompare(b.name, 'ja'); });
  return {
    months: months, clients: list, total: total, invoice: invoice, missingReq: missingReq, missingAct: missingAct, nowYm: nowYm,
    grand: { req: sum(total.req), act: sum(total.act), reqPeople: sum(total.reqPeople), actPeople: sum(total.actPeople) }
  };
}

/**
 * ダッシュボードの表（2次元の配列）と書式の情報。
 * 1. 全体（月ごとの依頼と実績）2. 実売上 3. 依頼売上 4. 差額 5. 稼働人数 6. 依頼人数（取引先 × 月）7. 請求の状況 8. 金額が空欄の行
 */
function salesDashboardRows_(d, updatedAt) {
  var n = d.months.length;
  var W = n + 3;
  var rows = [], titles = [], heads = [], totals = [], money = [], diffs = [], counts = [], pct = [], notes = [];
  function line(cells) {
    var r = cells.slice(0, W);
    while (r.length < W) r.push('');
    rows.push(r);
    return rows.length - 1;
  }
  function sum(a) { return a.reduce(function (s, v) { return s + v; }, 0); }
  function sub(a, b) { return a.map(function (v, i) { return v - b[i]; }); }
  function rate(a, b) { return a.map(function (v, i) { return b[i] ? v / b[i] : ''; }); }
  var monthHeads = d.months.slice();

  titles.push(line(['取引先別 月次売上ダッシュボード：依頼と実績（更新：' + updatedAt + '）']));
  notes.push(line(['依頼：「案件一覧」の売上（単価 × 時間 × 依頼の人数）と人数。実績：「出勤者リスト」の確定の人の請求額（手入力があればその金額。交通費・食費は含めない）と稼働人数。どちらも税抜、売上計上月（空なら日程の月）ごと。']));
  notes.push(line(['先の日程の実績は、今の確定の人と予定の時間での見込みです。毎朝自動で更新します。すぐに更新するときは、メニュー「セブンハーツ > 売上ダッシュボードを更新」を選んでください。']));
  line([]);

  // 1. 全体
  titles.push(line(['■ 全体（月ごと）']));
  var overviewHead = line([''].concat(monthHeads, ['合計', '']));
  heads.push(overviewHead);
  var r;
  r = line(['依頼売上'].concat(d.total.req, [d.grand.req, ''])); money.push([r, 2, n + 1]);
  r = line(['実売上'].concat(d.total.act, [d.grand.act, ''])); money.push([r, 2, n + 1]);
  r = line(['差額（実売上 − 依頼売上）'].concat(sub(d.total.act, d.total.req), [d.grand.act - d.grand.req, ''])); diffs.push([r, 2, n + 1]);
  r = line(['依頼人数'].concat(d.total.reqPeople, [d.grand.reqPeople, ''])); counts.push([r, 2, n + 1]);
  r = line(['稼働人数'].concat(d.total.actPeople, [d.grand.actPeople, ''])); counts.push([r, 2, n + 1]);
  r = line(['充足率（稼働人数 ÷ 依頼人数）'].concat(rate(d.total.actPeople, d.total.reqPeople), [d.grand.reqPeople ? d.grand.actPeople / d.grand.reqPeople : '', '']));
  pct.push([r, 2, n + 1]);
  line([]);

  // 2〜6. 取引先 × 月
  var charts = [{ headRow: overviewHead, toRow: overviewHead + 2, cols: n + 1, stacked: false, title: '月ごとの依頼売上と実売上（税抜）' }];
  function clientTable(title, key, totalArr, kind, withShare) {
    titles.push(line(['■ ' + title]));
    var h = line(['取引先'].concat(monthHeads, ['合計', withShare ? '構成比' : '']));
    heads.push(h);
    var grand = sum(totalArr);
    d.clients.forEach(function (c) {
      var vals = typeof key === 'function' ? key(c) : c[key];
      var t = sum(vals);
      var row = line([c.name].concat(vals, [t, withShare ? (grand ? t / grand : 0) : '']));
      (kind === 'money' ? money : kind === 'diff' ? diffs : counts).push([row, 2, n + 1]);
      if (withShare) pct.push([row, W]);
    });
    var tr = line(['合計'].concat(totalArr, [grand, withShare ? (grand ? 1 : 0) : '']));
    totals.push(tr);
    (kind === 'money' ? money : kind === 'diff' ? diffs : counts).push([tr, 2, n + 1]);
    if (withShare) pct.push([tr, W]);
    line([]);
    return { head: h, last: tr - 1 };
  }
  var actTable = clientTable('実売上（出勤者リスト）', 'act', d.total.act, 'money', true);
  clientTable('依頼売上（案件一覧）', 'req', d.total.req, 'money', true);
  clientTable('差額（実売上 − 依頼売上）', function (c) { return sub(c.act, c.req); }, sub(d.total.act, d.total.req), 'diff', false);
  clientTable('稼働人数（出勤者リスト）', 'actPeople', d.total.actPeople, 'count', false);
  clientTable('依頼人数（案件一覧）', 'reqPeople', d.total.reqPeople, 'count', false);
  if (d.clients.length) charts.push({ headRow: actTable.head, toRow: actTable.last, cols: n + 1, stacked: true, title: '取引先別 月次の実売上（税抜）' });

  // 7. 請求の状況
  titles.push(line(['■ 請求の状況（実売上・税抜。「案件一覧」の請求書の列）']));
  heads.push(line(['請求書'].concat(monthHeads, ['合計', ''])));
  INVOICE_OPTIONS.forEach(function (o) {
    var ir = line([o].concat(d.invoice[o], [sum(d.invoice[o]), '']));
    money.push([ir, 2, n + 1]);
  });
  line([]);

  // 8. 金額が空欄
  if (sum(d.missingReq) || sum(d.missingAct)) {
    titles.push(line(['■ 金額が空欄で、上の合計に入っていない行']));
    heads.push(line([''].concat(monthHeads, ['合計', ''])));
    counts.push([line(['依頼売上が空欄（案件一覧の行数）'].concat(d.missingReq, [sum(d.missingReq), ''])), 2, n + 1]);
    counts.push([line(['請求額が空欄（出勤者リストの人数）'].concat(d.missingAct, [sum(d.missingAct), ''])), 2, n + 1]);
    line([]);
  }
  return { rows: rows, width: W, titles: titles, notes: notes, heads: heads, totals: totals, money: money, diffs: diffs, counts: counts, pct: pct, charts: charts };
}

// ---- 出勤者リスト（「案件応募」で確定した人） ----

/** 「案件応募」と「出勤者リスト」の行を結びつけるキー：枠ID ＋ 人（LINEユーザーID。LINE 未登録の人は名前） */
function attendKey_(a) {
  return str_(a.slotId) + '|' + (str_(a.userId) || 'n:' + clientKey_(a.name));
}

/**
 * 「出勤者リスト」のフリガナの列：空で、LINEユーザーIDから「スタッフ登録」のフリガナが分かる行だけ入れる。
 * userIds・kanas は行ごと、byUser は LINEユーザーID → フリガナ。変える行がなければ null
 */
function attendKanaValues_(userIds, kanas, byUser) {
  var changed = false;
  var out = kanas.map(function (k, i) {
    var cur = str_(k);
    var want = byUser[str_(userIds[i])] || '';
    if (!cur && want) { changed = true; return [want]; }
    return [cur];
  });
  return changed ? out : null;
}

/** 「スタッフ登録」の1行 → フリガナ（「ヤマダ タロウ」） */
function regKana_(rec) {
  return [str_(rec.lastNameKana), str_(rec.firstNameKana)].filter(String).join(' ');
}

/** 確定したときに「出勤者リスト」に入れる行（slot は「案件一覧」の行。なければ「案件応募」の値だけで作る） */
/** 「案件一覧」の確定スタッフのセルの色（勤務ステータスごと） */
var CONFIRMED_NAME_COLORS = {};
CONFIRMED_NAME_COLORS[WORK_STATUS.ARRIVED] = '#9fc5e8';       // 出勤：青
CONFIRMED_NAME_COLORS[WORK_STATUS.LATE] = '#ffe599';          // 遅刻：黄色
CONFIRMED_NAME_COLORS[WORK_STATUS.ABSENT_NOTICE] = '#e8e8e8'; // 連絡欠勤：薄いグレー
CONFIRMED_NAME_COLORS[WORK_STATUS.ABSENT] = '#999999';        // 無断欠勤：濃いグレー

/**
 * 「出勤者リスト」の確定の人（欠勤で取消になった人も）の名前と色を、枠IDごとに確定した順（出勤者リストに追加した日時、同じなら行の順）に
 * @return {Object} 枠ID → [{ name, color }]
 */
function confirmedNamesBySlot_(attends) {
  var by = {};
  attends.filter(function (a) {
    var absent = a.status === ATTEND_CANCELLED && ABSENT_STATUSES.indexOf(a.workStatus) >= 0;
    return (a.status === APPLY_STATUS.CONFIRMED || absent) && a.slotId && str_(a.name);
  })
    .sort(function (a, b) {
      var x = str_(a.confirmedAt), y = str_(b.confirmedAt);
      return x < y ? -1 : x > y ? 1 : (a._row || 0) - (b._row || 0);
    })
    .forEach(function (a) { (by[a.slotId] = by[a.slotId] || []).push({ name: str_(a.name), color: CONFIRMED_NAME_COLORS[a.workStatus] || '' }); });
  return by;
}

function attendRecord_(app, slot, now) {
  slot = slot || {};
  var terms = staffPayTerms_(slot.staffPay) || {};
  return {
    name: str_(app.name), phone: str_(app.phone), status: APPLY_STATUS.CONFIRMED,
    client: str_(slot.client || app.client), title: str_(slot.title || app.title), place: str_(slot.place || app.place),
    date: str_(slot.date || app.date), start: normalizeTime_(slot.start || app.start), end: normalizeTime_(slot.end || app.end),
    payUnit: terms.unit || '', payRate: terms.rate || '', billStatus: BILL_STATUS[0],
    userId: str_(app.userId), confirmedAt: now, slotId: str_(app.slotId), caseId: str_(app.caseId || slot.caseId)
  };
}

/**
 * 「案件応募」に合わせて「出勤者リスト」をどう変えるか。
 * - 確定の応募で、出勤者リストにまだない → add（新しい行）
 * - 出勤者リストの「確定」の行で、案件応募で確定でなくなった（行が消えた・辞退・見送り・応募に戻した）→「取消」
 * - 勤務ステータスが連絡欠勤・無断欠勤 →「取消」
 * - 出勤者リストの「取消」の行が、もう一度確定になった →「確定」に戻す（入力済みの勤務時間などはそのまま）
 * - 同じ人（LINEユーザーID）・同じ枠の2行目以降で、勤務の入力がない →「取消」（二重に追加された行）
 * @param {Array} apps 「案件応募」の行、attends 「出勤者リスト」の行（_row にシートの行番号）、slots 枠ID → 「案件一覧」の行
 * @return {{add: Array, update: Array<{row: number, fields: Object}>}}
 */
function attendanceChanges_(apps, attends, slots, now) {
  // LINE 未登録の人（取引先など）は同じ枠に何人も入るので、同じ名前の何人目かで行を対応させる
  var nth = function (seen, a) {
    var k = attendKey_(a);
    if (str_(a.userId)) return k;
    seen[k] = (seen[k] || 0) + 1;
    return k + '#' + seen[k];
  };
  var confirmed = {}, order = [], seenApp = {}, seenAttend = {};
  apps.forEach(function (a) {
    if (a.status !== APPLY_STATUS.CONFIRMED || !str_(a.slotId) || (!str_(a.userId) && !str_(a.name))) return;
    var k = nth(seenApp, a);
    if (!confirmed[k]) { confirmed[k] = a; order.push(k); }
  });
  var have = {};
  var update = [];
  attends.forEach(function (t) {
    var k = nth(seenAttend, t);
    if (have[k]) {
      // 同じ人・同じ枠の2行目（二重に追加された行）：勤務時間などが入っていなければ「取消」にする（カレンダーの予定も消える）
      var blank = !str_(t.workStatus) && !str_(t.actualStart) && !str_(t.actualEnd) && !str_(t.paidOn);
      if (blank && t.status !== ATTEND_CANCELLED) {
        update.push({ row: t._row, fields: { status: ATTEND_CANCELLED, adminMemo: appendMemo_(t.adminMemo, '二重に追加された行のため自動で取消（この行は削除して構いません）') } });
      }
      return;
    }
    have[k] = t;
    // 確定でも、連絡欠勤・無断欠勤なら「取消」（勤務ステータスを戻せば、また確定）
    var want = confirmed[k] && ABSENT_STATUSES.indexOf(t.workStatus) < 0 ? APPLY_STATUS.CONFIRMED : ATTEND_CANCELLED;
    if (t.status !== want) update.push({ row: t._row, fields: { status: want } });
  });
  var add = order.filter(function (k) { return !have[k]; }).map(function (k) {
    return attendRecord_(confirmed[k], slots[confirmed[k].slotId], now);
  });
  return { add: add, update: update };
}
