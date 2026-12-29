/**
 * 書類選考〜面接（Google Meet または LINEのビデオ通話）の自動化。
 * 面接の方法はスクリプト プロパティ INTERVIEW_METHOD で選ぶ（meet：Google Meet（初期値）／line：LINEのビデオ通話（LINEコール））。
 *
 * - 「書類通過」→ 応募者の希望日時から面接候補をボタンで送る（onStatusEdit から）
 * - 応募者がボタンで日時を選ぶ → 「面接確定」＋ 面接の受け方を返信（Webhook の postback）
 * - Google Meet：カレンダーの予定に Meet の会議を付け、URLを「Google Meet URL」列に書く（runScheduler）
 * - 面接当日の朝9時にリマインド、面接の5分前に参加用のボタンを送る（runScheduler：1分ごと）
 * - 「書類落選」→ すぐに不採用通知を送る（onStatusEdit から。送れなかった場合は runScheduler が送り直す）
 * - 「不採用」（面接後）→ 翌日の午前10時に不採用通知を送る（runScheduler）
 *
 * - 面接確定 → Google カレンダーに予定を登録。日時が変われば予定も動かし、取り消しになれば予定を消す（runScheduler）
 *
 * scheduledActions_・calendarAction_ と文面をつくる関数はシートや LINE に触れないので、tests/interview.test.js で確認できる。
 */

var REMINDER_HOUR = 9;          // 面接当日のリマインド
var REJECT_NOTICE_HOUR = 10;    // 面接後の不採用通知（翌日のこの時刻）
var INTERVIEW_LENGTH = '20〜30分程度'; // 応募者への案内に書く面接の長さ
var CALL_LEAD_MINUTES = 5;     // 面接の何分前に参加用のボタン（Google Meet・ビデオ通話）を送るか
var CALL_WINDOW_MINUTES = 60;   // 面接時刻を過ぎてもこの時間内なら通話ボタンを送る（停止などで遅れた場合）
var BRAND_BROWN = '#381E19';

var OFFER_NONE = 'none';

var METHOD_MEET = 'meet';
var METHOD_LINE = 'line';
var MEET_RETRY_MINUTES = 10; // Meet の会議を作れなかったとき、次に試すまでの時間

function isMeet_(method) {
  return method === METHOD_MEET;
}

/** 設定されている面接の方法（文面をつくる関数には、これを引数で渡す） */
function interviewMethod_() {
  return getConfig_().interviewMethod;
}

/** 「📹 Google Meet（ビデオ通話・20〜30分程度）」 */
function methodLine_(method) {
  return isMeet_(method) ? '📹 Google Meet（ビデオ通話・' + INTERVIEW_LENGTH + '）' : '📹 LINEのビデオ通話（' + INTERVIEW_LENGTH + '）';
}

// ---- 文面 ----

function fullName_(rec) {
  return rec.lastName + ' ' + rec.firstName;
}

/** 「2026/10/12(月) 14:00」→「10/12(月) 14:00」 */
function shortDateTime_(s) {
  return String(s).replace(/^\d{4}\//, '');
}

function docRejectText_(rec) {
  return fullName_(rec) + ' 様\n\n' +
    'このたびは、セブンハーツのスタッフにご応募いただき、ありがとうございました。\n\n' +
    '書類選考の結果、誠に残念ながら、今回は不採用となりました。\n\n' +
    'ご応募いただきましたことに、心より感謝申し上げます。\n\n' +
    'セブンハーツ 採用担当';
}

/** 面接に参加しなかった人への連絡（不採用。別の日程を希望すればトークで受け付ける） */
function noShowText_(rec) {
  return fullName_(rec) + ' 様\n\n' +
    'このたびは、セブンハーツのスタッフにご応募いただき、ありがとうございました。\n\n' +
    (rec.interviewAt ? 'ご予約いただいていた面接（' + rec.interviewAt + '）に' : 'ご予約いただいていた面接に') +
    'ご参加いただけず、面接を実施できなかったため、誠に恐れ入りますが、この度は不採用とさせていただきます。\n\n' +
    'もし別の日程での面接をご希望の場合は、このトークにメッセージをお送りください。担当者から改めて日程のご相談をさせていただきます。\n\n' +
    'セブンハーツ 採用担当';
}

/**
 * 不採用の連絡を送るステータス → 送る種類（なければ ''）。
 * ファイルを読み込む順番によっては STATUS（Sheet.gs）がまだないため、ファイルの一番外側では STATUS を使わない
 */
function rejectAction_(status) {
  if (status === STATUS.DOC_FAILED) return 'docReject';
  if (status === STATUS.REJECTED) return 'interviewReject';
  if (status === STATUS.NO_SHOW) return 'noShow';
  return '';
}

function interviewRejectText_(rec) {
  return fullName_(rec) + ' 様\n\n' +
    'このたびは、セブンハーツのイベントスタッフにご応募いただき、誠にありがとうございました。\n\n' +
    '慎重に選考を重ねました結果、誠に残念ながら、今回はご期待に沿えない結果となりました。\n\n' +
    '多数のご応募をいただいた中で、限られた募集枠での選考となりましたこと、何卒ご理解いただけますと幸いです。\n\n' +
    'ご応募いただいた個人情報は、当社の規定に従い適切に管理・処分いたします。\n\n' +
    fullName_(rec) + '様の今後一層のご活躍を、心よりお祈り申し上げます。\n\n' +
    'セブンハーツ 採用担当';
}

function callGuideText_(method) {
  if (isMeet_(method)) return meetGuideText_();
  return '面接は、LINEのビデオ通話で行います（' + INTERVIEW_LENGTH + '）。\n\n' +
    '【当日の流れ】\n' +
    '① 面接の' + CALL_LEAD_MINUTES + '分前に、このトークに「📹 ビデオ通話する」ボタンが届きます\n' +
    '② 面接の時間になったらボタンをタップし、「ビデオ通話」で発信してください\n' +
    '　（音声だけでつながった場合は、通話画面のカメラボタンでビデオに切り替えてください）\n' +
    '③ 担当者が応答し、面接が始まります\n\n' +
    '【事前にご準備ください】\n' +
    '・静かで明るく、顔がはっきり映る場所\n' +
    '・電波の安定した環境（ビデオ通話は通信量が多いため、Wi-Fiがおすすめです）\n' +
    '・スマホの充電と、画面が揺れないようにスマホを立てておけるもの\n' +
    '・面接にふさわしい服装・身だしなみ\n' +
    '・イヤホンがあると聞き取りやすくなります\n\n' +
    '※ 通話料はかかりません（データ通信を使います）\n' +
    '※ 時間を過ぎてもボタンが届かない場合や、つながらない場合は、このトークでお知らせください';
}

function meetGuideText_() {
  return '面接は、ビデオ通話「Google Meet」で行います（' + INTERVIEW_LENGTH + '）。\n\n' +
    '【当日の流れ】\n' +
    '① 面接の' + CALL_LEAD_MINUTES + '分前に、このトークに「Google Meet に参加する」ボタンが届きます（当日の朝にはリマインドが届きます）\n' +
    '② 面接の時間になったらボタンをタップし、お名前を入力して「参加をリクエスト」を押してください\n' +
    '③ 担当者が参加を承認すると、面接が始まります\n\n' +
    '【スマホの準備（機種によって違います）】\n' +
    '・iPhone の方：準備は不要です。ボタンを押すと、アプリがなくてもそのまま参加できます\n' +
    '・Android の方：「Google Meet」アプリ（無料）を、前日までに入れておいてください\n' +
    '・どちらも、Googleアカウントがなくても参加できます\n\n' +
    '【事前にご準備ください】\n' +
    '・静かで明るく、顔がはっきり映る場所\n' +
    '・電波の安定した環境（ビデオ通話は通信量が多いため、Wi-Fiがおすすめです）\n' +
    '・スマホの充電と、画面が揺れないようにスマホを立てておけるもの\n' +
    '・面接にふさわしい服装・身だしなみ\n' +
    '・イヤホンがあると聞き取りやすくなります\n\n' +
    '※ 通話料はかかりません（データ通信を使います）\n' +
    '※ 時間を過ぎてもボタンが届かない場合や、参加できない場合は、このトークでお知らせください';
}

function fixedText_(rec, at, method) {
  return fullName_(rec) + ' 様\n\n面接の日時が決まりました。\n\n' +
    '📅 ' + at + '\n' +
    methodLine_(method) + '\n\n' +
    meetFixedLine_(rec, method) +
    '当日の朝' + REMINDER_HOUR + '時にリマインドをお送りします。\n' +
    'ご都合が悪くなった場合は、このトークでお知らせください。';
}

/** 面接確定の連絡の Google Meet の一文（前に送ったURLがそのまま使えるならそのURL、なければあとで送ると伝える） */
function meetFixedLine_(rec, method) {
  if (!isMeet_(method)) return '';
  if (rec.meetUrl && String(rec.meetUrl) === String(rec.meetNotifiedUrl || '')) return '🔗 参加用URL：' + rec.meetUrl + '\n\n';
  return 'Google Meet の参加用URLは、このあと数分以内にこのトークでお送りします。\n';
}

/** 「12月23日（水）」 */
function jpDateLabel_(d) {
  return (d.getMonth() + 1) + '月' + d.getDate() + '日（' + '日月火水木金土'.charAt(d.getDay()) + '）';
}

/** 「15:00〜15:20」（minutes は面接の長さ。スクリプト プロパティ INTERVIEW_MINUTES） */
function timeRangeLabel_(d, minutes) {
  var e = new Date(d.getTime() + (minutes || 30) * 60000);
  var hm = function (x) { return pad2_(x.getHours()) + ':' + pad2_(x.getMinutes()); };
  return hm(d) + '〜' + hm(e);
}

function reminderText_(rec, method, minutes) {
  var at = parseDateTime_(rec.interviewAt, new Date());
  return fullName_(rec) + ' 様\n\n本日は面接の日です。よろしくお願いいたします。\n\n' +
    '📅 ' + (at ? jpDateLabel_(at) + ' ' + timeRangeLabel_(at, minutes) : rec.interviewAt) + '\n' +
    methodLine_(method) + '\n\n' +
    (isMeet_(method)
      ? '面接の' + CALL_LEAD_MINUTES + '分前に、このトークに「Google Meet に参加する」ボタンをお送りします。スマホから参加できます。\n' +
        'Android の方で「Google Meet」アプリをまだ入れていない方は、今のうちに入れておいてください（iPhone の方はアプリなしで参加できます）。\n\n'
      : '面接の' + CALL_LEAD_MINUTES + '分前に、このトークに「ビデオ通話する」ボタンをお送りします。' +
        '静かで明るく、電波の良い場所でお待ちください。\n\n') +
    '本日のご予定について、下のボタンからお知らせください。';
}

/** 当日のリマインドの返事（ボタン）。iv=day&a=ok / change / cancel */
var REMINDER_CHOICES = [
  { a: 'ok', label: '予定通り参加する' },
  { a: 'change', label: '日程を変更したい' },
  { a: 'cancel', label: 'キャンセルしたい' }
];

/** 当日の朝のリマインド（Google Meet のリンクは付けない。リンクは面接の時刻にだけ送る） */
function reminderMessages_(rec, method, minutes) {
  var text = '本日の面接のご予定をお選びください。';
  return [
    textMessage_(reminderText_(rec, method, minutes)),
    {
      type: 'template',
      altText: '本日の面接のご予定を選択してください',
      template: {
        type: 'buttons', text: text,
        actions: REMINDER_CHOICES.map(function (c) {
          return { type: 'postback', label: c.label, data: 'iv=day&a=' + c.a, displayText: c.label };
        })
      }
    }
  ];
}

/**
 * 当日のリマインドのボタンが押されたとき
 * - 予定通り参加する：何も送らない（管理メモに残す）
 * - 日程を変更したい：面接の希望日時の修正フォームを送る
 * - キャンセルしたい：「選考辞退」にする（カレンダーの予定は自動で消える）
 */
function onInterviewDayPostback_(ev, userId, params) {
  var rec = readRecord_(REG_SHEET, userId);
  if (!rec) return;
  if (rec.status !== STATUS.INTERVIEW_FIXED) {
    var done = rec.status === STATUS.WITHDRAWN ? '面接のキャンセルは承っております。' : 'こちらのご案内は受付を終了しました。ご不明な点は、このトークでお問い合わせください。';
    if (params.a === 'change' && INTERVIEW_CHANGE_ALLOWED.indexOf(rec.status) >= 0) {
      replyMessage_(ev.replyToken, [interviewChangeButton_()]);
    } else {
      replyMessage_(ev.replyToken, [textMessage_(done)]);
    }
    return;
  }
  if (params.a === 'ok') {
    replyMessage_(ev.replyToken, [textMessage_(interviewOkThanksText_(rec))]);
    return;
  }
  if (params.a === 'change') {
    writeRecord_(REG_SHEET, userId, { adminMemo: appendMemo_(rec.adminMemo, '当日のリマインド：日程を変更したい（修正フォームを送信）'), updatedAt: now_() });
    replyMessage_(ev.replyToken, [interviewChangeButton_()]);
    notifyAdmin_('本日の面接の日程を変更したいとの連絡（' + rec.interviewAt + '）', fullName_(rec));
    return;
  }
  if (params.a === 'cancel') {
    writeRecord_(REG_SHEET, userId, {
      status: STATUS.WITHDRAWN, statusChangedAt: now_(), updatedAt: now_(),
      adminMemo: appendMemo_(rec.adminMemo, '当日のリマインド：キャンセル（選考辞退に変更。面接日時：' + rec.interviewAt + '）')
    });
    replyMessage_(ev.replyToken, [textMessage_('ご連絡ありがとうございます。\n面接のキャンセルを承りました。\n\nまたの機会がございましたら、ぜひよろしくお願いいたします。')]);
    notifyAdmin_('本日の面接のキャンセル（選考辞退にしました。面接日時：' + rec.interviewAt + '）', fullName_(rec));
  }
}

/** 当日のリマインドで「予定通り参加する」を押した人へのお礼 */
function interviewOkThanksText_(rec) {
  return fullName_(rec) + ' 様\n\nご連絡ありがとうございます。\n本日の面接、お待ちしております。\n\n' +
    '面接の5分前に、参加用のご案内をこのトークでお送りします。\nどうぞよろしくお願いいたします。';
}

/**
 * 面接の時刻に送るメッセージ。
 * Google Meet：参加用のボタン（URLがまだなければ、担当者から送ると伝える）
 * LINEコール：通話用URLがあればボタン、なければトーク画面の通話ボタンを案内する
 */
function callMessages_(rec, callUrl, method) {
  if (isMeet_(method)) {
    if (!rec.meetUrl) {
      return [textMessage_(fullName_(rec) + ' 様\n\nまもなく面接のお時間です。\n' +
        '参加用のURLを担当者からこのトークでお送りしますので、少々お待ちください。')];
    }
    return [buttonMessage_(
      fullName_(rec) + ' 様\nまもなく面接のお時間です。\n下のボタンから Google Meet を開き、お名前を入力して「参加をリクエスト」を押してお待ちください。',
      'Google Meet に参加する',
      rec.meetUrl
    )];
  }
  if (callUrl) {
    return [buttonMessage_(
      fullName_(rec) + ' 様\nまもなく面接のお時間です。\n面接の時間になりましたら、下のボタンを押して「ビデオ通話」で発信してください。',
      '📹 ビデオ通話する',
      callUrl
    )];
  }
  return [textMessage_(fullName_(rec) + ' 様\n\nまもなく面接のお時間です。\n' +
    '面接の時間になりましたら、このトーク画面の上にある📞（通話）ボタンを押し、「ビデオ通話」で発信してください。')];
}

/** 面接候補のメッセージ（日時ボタン＋「どれも都合が合わない」） */
function offerMessage_(rec, slots, method) {
  var buttons = slots.map(function (s) {
    return {
      type: 'button', style: 'primary', color: BRAND_BROWN, height: 'sm',
      action: { type: 'postback', label: shortDateTime_(s), data: 'iv=pick&t=' + encodeURIComponent(s), displayText: shortDateTime_(s) + ' を希望します' }
    };
  });
  buttons.push({
    type: 'button', style: 'secondary', height: 'sm',
    action: { type: 'postback', label: 'どれも都合が合わない', data: 'iv=' + OFFER_NONE, displayText: 'どれも都合が合いません' }
  });
  return {
    type: 'flex',
    altText: '書類選考通過のお知らせ（面接日時のご案内）',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'md',
        contents: [
          { type: 'text', text: '書類選考通過のお知らせ', weight: 'bold', size: 'md', color: BRAND_BROWN },
          {
            type: 'text', wrap: true, size: 'sm',
            text: fullName_(rec) + ' 様\n\nこのたびはセブンハーツにご応募いただき、ありがとうございます。\n' +
              '書類選考の結果、ぜひ面接をさせていただきたく、ご連絡いたしました。\n\n' +
              '面接は' + (isMeet_(method) ? 'ビデオ通話「Google Meet」' : 'LINEの無料ビデオ通話') +
              '（' + INTERVIEW_LENGTH + '）で行います。ご都合のよい日時を下からお選びください。'
          }
        ]
      },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons }
    }
  };
}

// ---- 判定 ----

function isChecked_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

/**
 * 候補として送る日時。「候補に送る」にチェックがあればその希望だけ、なければすべての希望。
 * 過ぎた日時は除く。
 */
function offerSlots_(rec, now) {
  var anyChecked = INTERVIEW_KEYS.some(function (k, i) { return isChecked_(rec['offer' + (i + 1)]); });
  return INTERVIEW_KEYS.filter(function (k, i) {
    if (!rec[k]) return false;
    if (anyChecked && !isChecked_(rec['offer' + (i + 1)])) return false;
    var d = parseDateTime_(rec[k], now);
    return d && d > now;
  }).map(function (k) { return rec[k]; });
}

/** 「yyyy/MM/dd HH:mm:ss」（now_ の形式）を Date に */
function parseTimestamp_(s) {
  // セルの書式が日付に変わっていると Date で届くため、そのまま使う
  if (Object.prototype.toString.call(s) === '[object Date]') return isNaN(s.getTime()) ? null : s;
  var m = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s || '').trim());
  return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
}

/**
 * 不採用通知を送る時刻。
 * 書類落選・面接不参加：ステータスを変えたらすぐ／不採用（面接後）：変えた日の翌日の午前10時
 */
function rejectDueAt_(changedAt, status) {
  if (status === STATUS.DOC_FAILED || status === STATUS.NO_SHOW) return changedAt;
  return new Date(changedAt.getFullYear(), changedAt.getMonth(), changedAt.getDate() + 1, REJECT_NOTICE_HOUR, 0);
}

/**
 * 1人分の、今送るべきメッセージの種類。
 * Google Meet のリンクは面接の時刻の案内でだけ送る（当日の朝のリマインドには付けない）。
 * @return {string[]} 'docReject' / 'interviewReject' / 'noShow' / 'reminder' / 'call'
 */
function scheduledActions_(rec, now, method) {
  var actions = [];
  if (rejectAction_(rec.status) && !rec.rejectNotifiedAt) {
    var changed = parseTimestamp_(rec.statusChangedAt);
    if (changed && now >= rejectDueAt_(changed, rec.status)) {
      actions.push(rejectAction_(rec.status));
    }
  }
  if (rec.status === STATUS.INTERVIEW_FIXED) {
    var at = parseDateTime_(rec.interviewAt, now);
    if (at) {
      if (!rec.reminderSentAt && now < at && now.getHours() >= REMINDER_HOUR &&
          startOfDay_(now).getTime() === startOfDay_(at).getTime()) {
        actions.push('reminder');
      }
      if (!rec.callSentAt && now >= new Date(at.getTime() - CALL_LEAD_MINUTES * 60000) &&
          now < new Date(at.getTime() + CALL_WINDOW_MINUTES * 60000)) {
        actions.push('call');
      }
    }
  }
  return actions;
}

/** Google Meet の参加用URLを、面接確定の連絡として応募者に送るか（URLができて、まだそのURLを送っていない・面接が終わっていない） */
var MEET_LINK_SINCE = '2026/12/25 00:00:00'; // これより前に面接確定になった人には送らない（反映した時点で確定済みの人に急に届かないように）
function meetLinkDue_(rec, method, now) {
  if (!isMeet_(method) || rec.status !== STATUS.INTERVIEW_FIXED || !rec.meetUrl) return false;
  if (String(rec.meetUrl) === String(rec.meetNotifiedUrl || '')) return false;
  if (String(rec.statusChangedAt || '') < MEET_LINK_SINCE) return false;
  var at = parseDateTime_(rec.interviewAt, now);
  return !!at && now < new Date(at.getTime() + CALL_WINDOW_MINUTES * 60000);
}

function meetLinkMessages_(rec) {
  var at = parseDateTime_(rec.interviewAt, new Date());
  var when = at ? jpDateLabel_(at) + ' ' + timeRangeLabel_(at, interviewMinutesSafe_()) : String(rec.interviewAt);
  return [
    textMessage_(fullName_(rec) + ' 様\n\n面接の参加用URL（Google Meet）をお送りします。\n\n📅 ' + when + '\n🔗 ' + rec.meetUrl + '\n\n' +
      '当日はお時間になりましたら、このURLか下のボタンから参加してください。面接の' + CALL_LEAD_MINUTES + '分前にも、もう一度お送りします。'),
    buttonMessage_('面接の参加用URLです（当日お使いください）', 'Google Meet を開く', rec.meetUrl)
  ];
}

/** Google Meet の会議を付けるべきか（面接確定でカレンダーの予定があり、まだ Meet のURLがない） */
function needsMeet_(rec, method) {
  return isMeet_(method) && rec.status === STATUS.INTERVIEW_FIXED && !!rec.calendarEventId && !rec.meetUrl;
}

/**
 * Google カレンダーの予定をどうするか：'create' / 'update' / 'delete' / ''（何もしない）
 * - 面接確定で日時が読める → 予定がなければ作る。登録した日時と違えば動かす
 * - それ以外（日程再調整・面接前の不採用など）→ 予定を消す。ただし面接が済んだ予定は記録として残す
 */
function calendarAction_(rec, now) {
  var at = rec.status === STATUS.INTERVIEW_FIXED ? parseDateTime_(rec.interviewAt, now) : null;
  var synced = rec.calendarAt ? parseDateTime_(rec.calendarAt, now) : null;
  if (at) {
    if (!rec.calendarEventId) return 'create';
    return synced && synced.getTime() === at.getTime() ? '' : 'update';
  }
  if (!rec.calendarEventId) return '';
  if (synced && synced <= now) return '';
  return 'delete';
}

function calendarTitle_(rec, method) {
  return '面接（' + (isMeet_(method) ? 'Google Meet' : 'LINEビデオ通話') + '）' + fullName_(rec) + ' さん';
}

function calendarDescription_(rec, sheetUrl, method) {
  var lines = isMeet_(method) ? [
    'セブンハーツ スタッフ面接（Google Meet・ビデオ通話・' + INTERVIEW_LENGTH + '）',
    '面接の' + CALL_LEAD_MINUTES + '分前に応募者へ「Google Meet に参加する」ボタンが自動で送られます。' +
      'この予定の Meet に参加して待ち、応募者から参加リクエストが来たら「承認」してください。'
  ] : [
    'セブンハーツ スタッフ面接（LINEのビデオ通話・' + INTERVIEW_LENGTH + '）',
    '面接の' + CALL_LEAD_MINUTES + '分前に応募者へ「ビデオ通話する」ボタンが自動で送られます。LINE公式アカウントアプリで着信に応答してください。'
  ];
  lines = lines.concat([
    '',
    '氏名：' + fullName_(rec) + (rec.lastNameKana ? '（' + rec.lastNameKana + ' ' + rec.firstNameKana + '）' : '')
  ]);
  if (rec.age) lines.push('年齢：' + rec.age + '歳（登録時）');
  if (rec.phone) lines.push('電話番号：' + rec.phone);
  if (rec.areas) lines.push('希望エリア：' + rec.areas);
  if (rec.occupation) lines.push('職業：' + rec.occupation);
  if (sheetUrl) lines.push('', '登録内容：' + sheetUrl);
  return lines.join('\n');
}

// ---- シート・LINE とのやりとり ----

/**
 * ステータスを変えたときの処理（onStatusEdit）が動かなかった人を見つける（runScheduler から毎分）。
 * state：前の分の記録 { s: userId → ステータス, at: 記録した時刻(ms), p: userId → 変化に気づいた時刻(ms) }
 * recs：今のスタッフ登録（userId・status・statusChangedAt）
 * ステータスが変わっていて、変わったあとにステータス変更日時が書かれていない人は、1分待ってもう一度確かめてから
 * 処理する（onStatusEdit がちょうど動いているときに、二重に送らないため）
 * @return {{handle: string[], state: Object}}
 */
function statusFallback_(state, recs, now) {
  var t = now.getTime();
  var next = { s: {}, at: t, p: {} };
  var handle = [];
  recs.forEach(function (r) {
    var prev = state && state.s ? state.s[r.userId] : undefined;
    if (prev === undefined || prev === r.status) { next.s[r.userId] = r.status; return; }
    var changed = parseTimestamp_(r.statusChangedAt);
    var since = (state.p && state.p[r.userId]) || state.at || 0;
    if (changed && changed.getTime() > since) { next.s[r.userId] = r.status; return; } // 処理済み
    if (!(state.p && state.p[r.userId])) {
      next.s[r.userId] = prev; // 次の分にもう一度確かめる
      next.p[r.userId] = t;
      return;
    }
    handle.push(r.userId);
    next.s[r.userId] = r.status;
  });
  return { handle: handle, state: next };
}

function readStatusState_() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty('STATUS_STATE');
    return v ? JSON.parse(v) : null;
  } catch (e) {
    return null;
  }
}

function saveStatusState_(state) {
  try { PropertiesService.getScriptProperties().setProperty('STATUS_STATE', JSON.stringify(state)); } catch (e) { console.error('STATUS_STATE', e); }
}

/** 「書類通過」の人に面接候補を送り直すか。変えた直後はステータス変更の処理に任せる（数分たっても「書類通過」のままなら送る） */
var OFFER_RETRY_MINUTES = 3;
function offerRetryDue_(rec, now) {
  if (rec.status !== STATUS.DOC_PASSED) return false;
  var changed = parseTimestamp_(rec.statusChangedAt);
  return !changed || now.getTime() - changed.getTime() >= OFFER_RETRY_MINUTES * 60000;
}

/** 「書類通過」にしたとき：候補日を送って「面接日程調整中」にする */
function sendInterviewOffer_(rec) {
  var slots = offerSlots_(rec, new Date());
  if (!slots.length) {
    writeRecord_(REG_SHEET, rec.userId, Object.assign(offerResetFields_(), {
      status: STATUS.RESCHEDULE, statusChangedAt: now_(), updatedAt: now_(),
      adminMemo: appendMemo_(rec.adminMemo, '送れる面接候補がありません（希望日時が過ぎているか、チェックした候補がありません）。日時を直して「書類通過」にし直すか、トークで調整してください。')
    }));
    return;
  }
  if (!pushMessage_(rec.userId, [offerMessage_(rec, slots, interviewMethod_())])) return;
  writeRecord_(REG_SHEET, rec.userId, {
    status: STATUS.INTERVIEW_OFFERED, statusChangedAt: now_(), offerSentAt: now_(), updatedAt: now_()
  });
}

/** 管理者が「面接確定」にしたとき（トークで個別に調整した場合など）：確定の連絡と使い方を送る */
function sendInterviewFixedByAdmin_(rec) {
  var at = parseDateTime_(rec.interviewAt, new Date());
  if (!at) {
    writeRecord_(REG_SHEET, rec.userId, {
      adminMemo: appendMemo_(rec.adminMemo, '「面接日時（確定）」に日時を入れてから「面接確定」にしてください（例：2026/10/12 14:00）。'),
      updatedAt: now_()
    });
    return;
  }
  var formatted = formatDateTime_(at);
  var method = interviewMethod_();
  pushMessage_(rec.userId, [textMessage_(fixedText_(rec, formatted, method)), textMessage_(callGuideText_(method)),
    calendarAddButton_(rec, at, interviewMinutesSafe_(), method)]);
  writeRecord_(REG_SHEET, rec.userId, {
    interviewAt: formatted, reminderSentAt: '', callSentAt: '', updatedAt: now_()
  });
}

/** 応募者に知らせる面接の時間の長さ（分）：リマインドの「15:00〜15:30」、カレンダーに登録する予定の長さ */
var APPLICANT_INTERVIEW_MINUTES = 30;
function interviewMinutesSafe_() {
  return APPLICANT_INTERVIEW_MINUTES;
}

/** 応募者が自分のカレンダーに面接の予定を入れるリンク（Google カレンダーの予定作成画面） */
function calendarAddUrl_(rec, at, minutes, method) {
  // スクリプトのタイムゾーンは Asia/Tokyo（appsscript.json）
  var fmt = function (d) {
    return d.getFullYear() + pad2_(d.getMonth() + 1) + pad2_(d.getDate()) + 'T' + pad2_(d.getHours()) + pad2_(d.getMinutes()) + '00';
  };
  var end = new Date(at.getTime() + (minutes || 30) * 60000);
  var details = 'セブンハーツ スタッフ面接（' + (isMeet_(method) ? 'Google Meet' : 'LINEのビデオ通話') + '）\n' +
    '面接の' + CALL_LEAD_MINUTES + '分前に、LINE のトークに参加用のボタンが届きます。';
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent('セブンハーツ 面接') +
    '&dates=' + fmt(at) + '/' + fmt(end) +
    '&ctz=Asia%2FTokyo' +
    '&details=' + encodeURIComponent(details);
}

/** 登録フォームが使っているウェブアプリのURL（liff/js/config.js の GAS_URL と同じ。公開されている値） */
var DEFAULT_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbwUuWACeMb31uqqub0B-g50keSXIMPmy_zNmmGFxbWMtDI6KPQT_ueyYKzI-0wEfazd_A/exec';

/** このスクリプトのウェブアプリのURL（/exec）。スクリプト プロパティ WEBAPP_URL を優先する。わからなければ '' */
function webAppUrl_() {
  try {
    var p = (PropertiesService.getScriptProperties().getProperty('WEBAPP_URL') || '').trim();
    if (p) return p;
    return DEFAULT_WEBAPP_URL || (ScriptApp.getService().getUrl() || '').replace(/\/dev$/, '/exec');
  } catch (e) {
    return '';
  }
}

/** iPhone のカレンダーに入れる .ics ファイルのURL（個人情報は入れない：日時・長さ・面接の方法だけ） */
function icsUrl_(base, at, minutes, method) {
  if (!base) return '';
  var s = at.getFullYear() + pad2_(at.getMonth() + 1) + pad2_(at.getDate()) + pad2_(at.getHours()) + pad2_(at.getMinutes());
  // openExternalBrowser=1：LINE の中のブラウザではなく Safari で開く（Safari ならカレンダーに追加できる）
  return base + '?ics=1&s=' + s + '&d=' + (minutes || 30) + '&m=' + (isMeet_(method) ? METHOD_MEET : METHOD_LINE) + '&openExternalBrowser=1';
}

/** .ics ファイルの中身。p は URL のパラメータ（s=yyyyMMddHHmm（日本時間）、d=分、m=meet/line）。読めなければ null */
function icsText_(p, now) {
  var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(p.s || ''));
  var minutes = Number(p.d);
  if (!m || !(minutes > 0 && minutes <= 180)) return null;
  // 日本時間 → UTC
  var start = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5]));
  if (isNaN(start.getTime())) return null;
  var end = new Date(start.getTime() + minutes * 60000);
  var utc = function (d) {
    return d.getUTCFullYear() + pad2_(d.getUTCMonth() + 1) + pad2_(d.getUTCDate()) + 'T' +
      pad2_(d.getUTCHours()) + pad2_(d.getUTCMinutes()) + pad2_(d.getUTCSeconds()) + 'Z';
  };
  var meet = p.m !== METHOD_LINE;
  var desc = 'セブンハーツ スタッフ面接（' + (meet ? 'Google Meet' : 'LINEのビデオ通話') + '）\\n' +
    '面接の' + CALL_LEAD_MINUTES + '分前に、LINE のトークに参加用のボタンが届きます。';
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SEVEN HEARTS//Interview//JA', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:interview-' + m[0] + '@sevenhearts',
    'DTSTAMP:' + utc(now),
    'DTSTART:' + utc(start),
    'DTEND:' + utc(end),
    'SUMMARY:セブンハーツ 面接',
    'DESCRIPTION:' + desc,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:セブンハーツ 面接', 'TRIGGER:-PT30M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', ''
  ].join('\r\n');
}

/** doGet で .ics を返す */
function icsOutput_(p) {
  var text = icsText_(p || {}, new Date());
  if (!text) return ContentService.createTextOutput('カレンダーの予定を作れませんでした。').setMimeType(ContentService.MimeType.TEXT);
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.ICAL).downloadAsFile('sevenhearts-interview.ics');
}

/** 面接が決まったときに送る「カレンダーに登録する」ボタン（Google カレンダー・iPhone のカレンダー） */
function calendarAddButton_(rec, at, minutes, method, base) {
  var actions = [{ type: 'uri', label: 'Googleカレンダーに登録', uri: calendarAddUrl_(rec, at, minutes, method) }];
  var ics = icsUrl_(base === undefined ? webAppUrl_() : base, at, minutes, method);
  if (ics) actions.push({ type: 'uri', label: 'iPhoneのカレンダーに登録', uri: ics });
  var text = '面接の予定をカレンダーに登録しておくと、当日も安心です。';
  return { type: 'template', altText: text, template: { type: 'buttons', text: text, actions: actions } };
}

/** 面接を再設定するときに「候補に送る（第1〜第4希望）」のチェックを外す */
function offerResetFields_() {
  var f = {};
  INTERVIEW_KEYS.forEach(function (k, i) { f['offer' + (i + 1)] = false; });
  return f;
}

function appendMemo_(memo, text) {
  var stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'M/d HH:mm');
  return (memo ? memo + '\n' : '') + '[' + stamp + '] ' + text;
}

/** 応募者が候補日のボタンを押したとき（Webhook の postback） */
function onInterviewPostback_(ev, userId, params) {
  var rec = readRecord_(REG_SHEET, userId);
  if (!rec) return;
  if (rec.status !== STATUS.INTERVIEW_OFFERED) {
    var msg = rec.status === STATUS.INTERVIEW_FIXED
      ? '面接の日時は ' + rec.interviewAt + ' で決定しています。変更をご希望の場合は、このトークでお知らせください。'
      : 'こちらのご案内は受付を終了しました。ご不明な点は、このトークでお問い合わせください。';
    replyMessage_(ev.replyToken, [textMessage_(msg)]);
    return;
  }

  if (params.iv === OFFER_NONE) {
    writeRecord_(REG_SHEET, userId, Object.assign({ status: STATUS.RESCHEDULE, statusChangedAt: now_(), updatedAt: now_() }, offerResetFields_()));
    replyMessage_(ev.replyToken, [textMessage_('ご連絡ありがとうございます。\n担当者から改めて日程のご相談をさせていただきますので、少々お待ちください。')]);
    notifyAdmin_('面接日程の再調整希望', fullName_(rec));
    return;
  }

  var now = new Date();
  var chosen = params.t;
  var at = parseDateTime_(chosen, now);
  if (!at || offerSlots_(rec, now).indexOf(chosen) < 0) {
    replyMessage_(ev.replyToken, [textMessage_('申し訳ありません。この日時は選択できなくなりました。\n担当者から改めてご連絡しますので、少々お待ちください。')]);
    writeRecord_(REG_SHEET, userId, Object.assign({ status: STATUS.RESCHEDULE, statusChangedAt: now_(), updatedAt: now_() }, offerResetFields_()));
    notifyAdmin_('面接日程の再調整が必要', fullName_(rec));
    return;
  }

  writeRecord_(REG_SHEET, userId, {
    status: STATUS.INTERVIEW_FIXED, interviewAt: chosen, statusChangedAt: now_(),
    reminderSentAt: '', callSentAt: '', updatedAt: now_()
  });
  var method = interviewMethod_();
  replyMessage_(ev.replyToken, [textMessage_(fixedText_(rec, chosen, method)), textMessage_(callGuideText_(method)),
    calendarAddButton_(rec, at, interviewMinutesSafe_(), method)]);
  notifyAdmin_('面接日時の確定（' + chosen + '）', fullName_(rec));
}

/**
 * 不採用通知の送信予定（checkSettings とメニューの「送信予定を確認」で表示）。
 * @return {string[]} 1人1行の説明
 */
function pendingNotices_(now) {
  var sh = sheet_(REG_SHEET);
  if (sh.getLastRow() < 2) return [];
  var header = headerMap_(sh);
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var lines = [];
  rows.forEach(function (values) {
    var rec = rowToRecord_(REG_SHEET, header, values);
    if (!rec.userId || rec.rejectNotifiedAt) return;
    if (!rejectAction_(rec.status)) return;
    var changed = parseTimestamp_(rec.statusChangedAt);
    var label = fullName_(rec) + '（' + rec.status + '）：';
    if (!changed) {
      lines.push(label + '「ステータス変更日時」が読み取れないため送れません。ステータスを選び直してください（現在の値：' + (rec.statusChangedAt || '空') + '）');
    } else {
      var due = rejectDueAt_(changed, rec.status);
      lines.push(label + (now >= due ? 'まもなく送信されます（1分以内）' :
        Utilities.formatDate(due, 'Asia/Tokyo', 'M/d HH:mm') + ' に送信予定'));
    }
  });
  return lines;
}

/** スプレッドシートを開いたときに「セブンハーツ」メニューを出す（シンプルトリガー） */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('セブンハーツ')
    .addItem('案件を取り込む（依頼文から）', 'showJobImport')
    .addItem('案件をLINEで配信', 'showJobSend')
    .addItem('確定した人に詳細連絡を送る', 'showDetailSend')
    .addItem('確定した人にキャンセルの連絡を送る', 'showCancelSend')
    .addItem('案件応募に手動で追加', 'showManualApply')
    .addItem('売上ダッシュボードを更新', 'updateSalesDashboardNow')
    .addItem('採用分析：IndeedのCSVを取り込む', 'showAnalyticsImport')
    .addItem('採用分析を更新', 'refreshAnalyticsNow')
    .addItem('freee に請求書を作る', 'showFreeeInvoice')
    .addItem('freee の取引先を読み込む', 'freeeLoadPartners')
    .addItem('freee の送付・入金の状況を読む', 'syncFreeeBillStatusNow')
    .addItem('給与の振込データを作る（PayPay銀行）', 'showPayroll')
    .addItem('案件ID・枠IDを新しい形式にする', 'migrateJobIds')
    .addSeparator()
    .addItem('登録途中の人にリマインドを今すぐ送る', 'sendChatRemindersNow')
    .addItem('書類未提出の人にリマインドを今すぐ送る', 'sendDocRemindersNow')
    .addSeparator()
    .addItem('不採用通知の送信予定を確認', 'showPendingNotices')
    .addItem('不採用通知を今すぐ送る', 'sendRejectionsNow')
    .addSeparator()
    .addItem('シフト集計を更新（翌月分）', 'updateShiftSummaryNextMonth')
    .addItem('シフト集計を更新（今月分）', 'updateShiftSummaryThisMonth')
    .addItem('シフト提出の案内を今すぐ送る（翌月分）', 'sendShiftRequestsNow')
    .addSeparator()
    .addItem('マニュアルの閲覧数を集計', 'updateManualSummaryNow')
    .addItem('スタッフ用リッチメニューを作成・更新', 'createStaffRichMenu')
    .addItem('スタッフ用リッチメニューをやめる', 'removeStaffRichMenu')
    .addToUi();
}

function showPendingNotices() {
  var lines = pendingNotices_(new Date());
  SpreadsheetApp.getUi().alert('不採用通知の送信予定',
    lines.length ? lines.join('\n') : '送信待ちの不採用通知はありません。', SpreadsheetApp.getUi().ButtonSet.OK);
}

/** 「書類落選」「不採用」「面接不参加」で未送信の人に、午前10時を待たずに今すぐ通知を送る */
function sendRejectionsNow() {
  var ui = SpreadsheetApp.getUi();
  var sh = sheet_(REG_SHEET);
  if (sh.getLastRow() < 2) return ui.alert('送信待ちの不採用通知はありません。');
  var header = headerMap_(sh);
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var targets = rows.map(function (v) { return rowToRecord_(REG_SHEET, header, v); }).filter(function (rec) {
    return rec.userId && !rec.rejectNotifiedAt && !!rejectAction_(rec.status);
  });
  if (!targets.length) return ui.alert('送信待ちの不採用通知はありません。');
  var answer = ui.alert('不採用通知を今すぐ送る',
    targets.map(fullName_).join('、') + '\n\nの ' + targets.length + ' 人に、今すぐ不採用通知を送ります。よろしいですか？',
    ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;
  targets.forEach(function (rec) {
    runAction_(rec, rejectAction_(rec.status), '', '');
  });
  ui.alert('送信しました。「不採用通知の送信日時」列で確認できます。');
}

/**
 * 時間主導トリガー（setup で1分ごとに登録）。
 * リマインド・通話ボタン・不採用通知・シフト提出の案内のうち、送る時刻になったものを送る。
 * シフトが提出されていれば、その月のシフト集計を作り直す（Shift.gs）。
 */
/** 1分ごとの処理が前の回と重なっていないか（前の回が1分以上かかると、同じ人に二重に送ってしまうため） */
var SCHEDULER_RUNNING_KEY = 'scheduler:running';
var SCHEDULER_RUNNING_SECONDS = 600; // 途中で止まっても、10分たてば次の回が動く

function runScheduler() {
  var cache = CacheService.getScriptCache();
  if (cache.get(SCHEDULER_RUNNING_KEY)) {
    console.log('前の回の処理がまだ動いているので、今回は何もしません');
    return;
  }
  cache.put(SCHEDULER_RUNNING_KEY, String(Date.now()), SCHEDULER_RUNNING_SECONDS);
  try {
    runSchedulerOnce_();
  } finally {
    cache.remove(SCHEDULER_RUNNING_KEY);
  }
}

function runSchedulerOnce_() {
  setupIfUpdated_(); // 新しい版になっていたら setup を1回だけ実行する（Code.gs）
  var sh = sheet_(REG_SHEET);
  if (sh.getLastRow() < 2) {
    runJobSchedulerSafe_(new Date());
    runChatRemindersSafe_(new Date());
    return rebuildDirtyShiftSummaries_();
  }
  var header = headerMap_(sh);
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var now = new Date();
  var cfg = getConfig_();
  var callUrl = cfg.callUrl;
  var method = cfg.interviewMethod;
  // 「カレンダー予定ID」の列がない（setup を実行し直していない）ときと、off のときはカレンダーに登録しない
  var useCalendar = cfg.calendarId.toLowerCase() !== 'off' && header[labelOf_(REG_SHEET, 'calendarEventId')] !== undefined;
  var calendar = null;
  // うまくいかなかったときは1時間待ってからやり直す（同じエラーを1分ごとに記録し続けないため）
  var cache = useCalendar ? CacheService.getScriptCache() : null;
  if (cache && cache.get('cal:all')) useCalendar = false;
  // 送信済みの月を書く列がないと、毎分送り直してしまうため送らない（setup を実行すると列ができる）
  var canRequestShift = hasShiftRequestColumn_(header);
  var docRemind = canDocRemind_(header);

  // ステータスを変えたときの処理（onStatusEdit）が動かなかった人は、ここで代わりに処理する
  var recsNow = rows.map(function (v) { return rowToRecord_(REG_SHEET, header, v); }).filter(function (r) { return r.userId; });
  var fallback = statusFallback_(readStatusState_(), recsNow, now);
  saveStatusState_(fallback.state);
  var missed = {};
  fallback.handle.forEach(function (id) { missed[id] = true; });

  rows.forEach(function (values) {
    var rec = rowToRecord_(REG_SHEET, header, values);
    if (!rec.userId) return;
    if (missed[rec.userId]) {
      try {
        console.log('ステータス変更の処理を代わりに実行：' + rec.status);
        handleStatusChange_(rec, header);
      } catch (err) {
        console.error('status fallback failed', rec.userId, err && err.stack || err);
        logError_('ステータス変更（自動の予備）：' + rec.status, rec.userId, err);
      }
    }
    var calAction = useCalendar ? calendarAction_(rec, now) : '';
    if (calAction && !cache.get('cal:' + rec.userId)) {
      try {
        if (!calendar) calendar = interviewCalendar_();
        syncInterviewCalendar_(calendar, rec, calAction, cfg.interviewMinutes, now, method);
      } catch (err) {
        console.error('calendar sync failed', calAction, rec.userId, err && err.stack || err);
        logError_('カレンダー：' + calAction + '（1時間後にやり直します）', rec.userId, err);
        if (!calendar) {
          cache.put('cal:all', '1', 3600); // カレンダーそのものが使えない（権限・CALENDAR_ID の誤り）
          useCalendar = false;
        } else {
          cache.put('cal:' + rec.userId, '1', 3600);
        }
      }
    }
    // Google Meet の会議を付ける（作成に少し時間がかかることがあるので、URLが返るまで毎分確認する）
    if (useCalendar && needsMeet_(rec, method) && !cache.get('meet:' + rec.userId)) {
      try {
        if (!calendar) calendar = interviewCalendar_();
        var url = ensureMeetLink_(calendar.getId(), rec.calendarEventId);
        if (url) {
          writeRecord_(REG_SHEET, rec.userId, { meetUrl: url });
          rec.meetUrl = url;
        }
      } catch (err) {
        console.error('meet failed', rec.userId, err && err.stack || err);
        logError_('Google Meet の作成（' + MEET_RETRY_MINUTES + '分後にやり直します）', rec.userId, err);
        cache.put('meet:' + rec.userId, '1', MEET_RETRY_MINUTES * 60);
      }
    }
    // 面接が決まった人に Google Meet の参加用URLを送る（列がない＝setup 前は、毎分送らないよう送らない）
    if (header[labelOf_(REG_SHEET, 'meetNotifiedUrl')] !== undefined && meetLinkDue_(rec, method, now)) {
      try {
        if (pushMessage_(rec.userId, meetLinkMessages_(rec))) {
          writeRecord_(REG_SHEET, rec.userId, { meetNotifiedUrl: rec.meetUrl });
        } else {
          writeRecord_(REG_SHEET, rec.userId, { meetNotifiedUrl: rec.meetUrl, adminMemo: appendMemo_(rec.adminMemo, 'Google Meet のURLを送れませんでした：' + lastLineError_) });
        }
      } catch (err) {
        console.error('meet link failed', rec.userId, err && err.stack || err);
        logError_('Google Meet のURLの送信', rec.userId, err);
      }
    }
    // 「書類通過」のまま候補が送られていない人（ステータスを変えたときの処理が動かなかったなど）に送り直す
    if (offerRetryDue_(rec, now)) {
      try {
        writeRecord_(REG_SHEET, rec.userId, { statusChangedAt: now_() }); // 次に送り直すのは数分後
        sendInterviewOffer_(rec);
      } catch (err) {
        console.error('offer retry failed', rec.userId, err && err.stack || err);
        logError_('書類通過の面接候補（送り直し）', rec.userId, err);
      }
    }
    scheduledActions_(rec, now, method).forEach(function (action) {
      try {
        runAction_(rec, action, callUrl, method);
      } catch (err) {
        console.error('scheduler failed', action, rec.userId, err && err.stack || err);
        logError_('自動送信：' + action, rec.userId, err);
      }
    });
    var docAction = docRemind ? docReminderAction_(rec, now) : '';
    if (docAction) {
      try {
        runDocReminder_(rec, docAction);
      } catch (err) {
        console.error('doc reminder failed', rec.userId, err && err.stack || err);
        logError_('書類のリマインド', rec.userId, err);
      }
    }
    if (canRequestShift && shiftRequestDue_(rec, now)) {
      try {
        sendShiftRequest_(rec, nextShiftMonth_(now));
      } catch (err) {
        console.error('shift request failed', rec.userId, err && err.stack || err);
        logError_('シフト提出の案内', rec.userId, err);
      }
    }
  });
  runJobSchedulerSafe_(now);
  runChatRemindersSafe_(now);
  rebuildDirtyShiftSummaries_();
}

/** 「稼働可」にしたときに送る案内 */
function activeNoticeText_() {
  return '提出書類の確認が終わりました。\n\n' +
    '今後はこちらのLINEにてお仕事を配信いたします。\n\n' +
    'ご希望の案件があれば日程をクリックの上、ご応募お願いします。';
}

/** 「稼働可」の案内を送る（送信済みなら送らない。列がない＝setup 前なら、二重に送らないよう送らない） */
function sendActiveNotice_(rec, header) {
  if (header['稼働可の案内の送信日時'] === undefined || String(rec.activeNotifiedAt || '').trim() || rec.blocked) return;
  if (pushMessage_(rec.userId, [textMessage_(activeNoticeText_())])) {
    writeRecord_(REG_SHEET, rec.userId, { activeNotifiedAt: now_() });
  } else {
    writeRecord_(REG_SHEET, rec.userId, { adminMemo: appendMemo_(rec.adminMemo, '稼働可の案内を送れませんでした：' + lastLineError_) });
  }
}

// ---- 書類未提出の人へのリマインド ----

/** 書類提出の案内から何時間後にリマインドを送るか（1日後・3日後）。全部送ったら、その1日後に担当者へメール */
var DOC_REMIND_AFTER_HOURS = [24, 72];
var DOC_ALERT_AFTER_HOURS = 96;

/**
 * 「書類依頼済」の人に、今することがあるか。
 * @return {string} 'remind'（リマインドを送る）/ 'alert'（担当者にメール）/ ''
 */
function docReminderAction_(rec, now) {
  if (rec.status !== STATUS.DOC_REQUESTED || !rec.userId || rec.blocked) return '';
  var base = chatTime_(rec.statusChangedAt);
  if (!base) return '';
  if (now.getHours() < CHAT_REMIND_HOURS[0] || now.getHours() >= CHAT_REMIND_HOURS[1]) return '';
  var count = parseInt(rec.docRemindCount, 10) || 0;
  var elapsed = (now.getTime() - base.getTime()) / 3600000;
  // 前のリマインドから1日はあける（ずっと前から書類依頼済の人に、続けて送らないように）
  var prev = chatTime_(rec.docRemindedAt);
  if (prev && now.getTime() - prev.getTime() < 24 * 3600000) return '';
  if (count < DOC_REMIND_AFTER_HOURS.length) return elapsed >= DOC_REMIND_AFTER_HOURS[count] ? 'remind' : '';
  if (count === DOC_REMIND_AFTER_HOURS.length && elapsed >= DOC_ALERT_AFTER_HOURS) return 'alert';
  return '';
}

function docReminderMessages_(rec) {
  return [
    textMessage_(fullName_(rec) + ' さん\n\n書類のご提出がまだのようです。\nお仕事を始めていただくために、下のボタンからご提出をお願いします（5分ほどで終わります）。\n\n' +
      'ご不明な点があれば、このトークでお気軽にお問い合わせください。'),
    onboardingButton_()
  ];
}

/** リマインドを送る・担当者に知らせる（runScheduler から、またはメニューから force で） */
function runDocReminder_(rec, action) {
  var count = parseInt(rec.docRemindCount, 10) || 0;
  if (action === 'alert') {
    writeRecord_(REG_SHEET, rec.userId, { docRemindCount: count + 1 });
    notifyAdmin_('書類の提出がありません（リマインドを' + count + '回送信済み。電話などで連絡してください）', fullName_(rec));
    return false;
  }
  var ok = pushMessage_(rec.userId, docReminderMessages_(rec));
  // 送れなかったときも回数は進める（1分ごとに送り直し続けないように）
  writeRecord_(REG_SHEET, rec.userId, { docRemindCount: count + 1, docRemindedAt: now_() });
  if (!ok) logError_('書類のリマインド', rec.userId, new Error(lastLineError_ || 'LINE への送信に失敗しました'));
  return !!ok;
}

/** 列がそろっていて（setup 済み）、DOC_REMINDER が off でなければ送る */
function canDocRemind_(header) {
  if (header['書類リマインド回数'] === undefined || header['書類リマインド送信日時'] === undefined) return false;
  return String(PropertiesService.getScriptProperties().getProperty('DOC_REMINDER') || '').trim().toLowerCase() !== 'off';
}

/** メニュー「書類未提出の人にリマインドを今すぐ送る」 */
function sendDocRemindersNow() {
  var ui = SpreadsheetApp.getUi();
  var sh = sheet_(REG_SHEET);
  var header = headerMap_(sh);
  if (header['書類リマインド回数'] === undefined) return ui.alert('先に Apps Script で setup を実行してください（リマインドの記録用の列を追加します）。');
  var now = new Date();
  var targets = readAll_(REG_SHEET).map(function (x) { return x.rec; }).filter(function (r) {
    if (r.status !== STATUS.DOC_REQUESTED || !r.userId || r.blocked) return false;
    var prev = chatTime_(r.docRemindedAt);
    return !(prev && now - prev < 3600000); // 1時間以内に送った人には送らない
  });
  if (!targets.length) return ui.alert('リマインドを送る人はいません（書類依頼済の人がいないか、1時間以内に送っています）。');
  var answer = ui.alert('書類未提出の人にリマインドを送る',
    'ステータスが「書類依頼済」の ' + targets.length + ' 人に、書類の提出をお願いするメッセージを今すぐ送ります。よろしいですか？',
    ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;
  var sent = 0;
  targets.forEach(function (r) {
    try { if (runDocReminder_(r, 'remind')) sent++; } catch (err) { logError_('書類のリマインド', r.userId, err); }
  });
  ui.alert(sent + ' 人に送りました。「書類リマインド送信日時」の列で確認できます。');
}

/** 登録途中の人へのリマインド（スクリプト プロパティ CHAT_REMINDER が off なら送らない） */
function runChatRemindersSafe_(now) {
  try {
    var off = String(PropertiesService.getScriptProperties().getProperty('CHAT_REMINDER') || '').trim().toLowerCase() === 'off';
    if (!off) sendChatReminders_(now, false);
  } catch (err) {
    console.error('chat reminders failed', err && err.stack || err);
    logError_('登録途中のリマインド', '', err);
  }
}

/** 案件の自動処理（時間の同期・出勤者リストの更新・出発確認）。失敗しても面接の自動送信は止めない */
function runJobSchedulerSafe_(now) {
  try {
    runJobScheduler_(now);
  } catch (err) {
    console.error('job scheduler failed', err && err.stack || err);
    logError_('案件の自動処理', '', err);
  }
}

function runAction_(rec, action, callUrl, method) {
  switch (action) {
    case 'docReject':
      if (pushMessage_(rec.userId, [textMessage_(docRejectText_(rec))])) {
        writeRecord_(REG_SHEET, rec.userId, { rejectNotifiedAt: now_() });
      }
      return;
    case 'interviewReject':
      if (pushMessage_(rec.userId, [textMessage_(interviewRejectText_(rec))])) {
        writeRecord_(REG_SHEET, rec.userId, { rejectNotifiedAt: now_() });
      }
      return;
    case 'noShow':
      if (pushMessage_(rec.userId, [textMessage_(noShowText_(rec))])) {
        writeRecord_(REG_SHEET, rec.userId, { rejectNotifiedAt: now_() });
      }
      return;
    case 'reminder':
      if (pushMessage_(rec.userId, reminderMessages_(rec, method, interviewMinutesSafe_()))) {
        writeRecord_(REG_SHEET, rec.userId, { reminderSentAt: now_() });
      }
      return;
    case 'call':
      if (pushMessage_(rec.userId, callMessages_(rec, callUrl, method))) {
        writeRecord_(REG_SHEET, rec.userId, { callSentAt: now_() });
        if (isMeet_(method) && !rec.meetUrl) {
          notifyAdmin_('面接の Google Meet のURLがありません。トークで参加用のURLを送ってください', fullName_(rec));
        }
      }
      return;
  }
}

/** 面接を登録する Google カレンダーの名前（CALENDAR_ID が空のとき、この名前のカレンダーを使う） */
var INTERVIEW_CALENDAR_NAME = '面接';

/**
 * 名前でカレンダーを探す（setup を実行した人のカレンダー一覧にあるもの）。
 * 同じ名前が複数あれば、予定を作れる（自分のもの）を優先する。なければ null
 */
function calendarByName_(name) {
  var list = CalendarApp.getCalendarsByName(name) || [];
  if (!list.length && CalendarApp.getAllCalendars) {
    // 名前の前後の空白・全角半角の違いは同じとみなす（「面接 」「勤務 スタッフ」など）
    var key = calendarNameKey_(name);
    list = CalendarApp.getAllCalendars().filter(function (c) { return calendarNameKey_(c.getName()) === key; });
  }
  var own = list.filter(function (c) { try { return c.isOwnedByMe(); } catch (e) { return false; } });
  return own[0] || list[0] || null;
}

function calendarNameKey_(name) {
  return String(name || '').normalize('NFKC').replace(/\s+/g, '');
}

/** 「（xxx@gmail.com）」。わからなければ空 */
function scriptUserText_() {
  try {
    var email = Session.getEffectiveUser().getEmail();
    return email ? '（' + email + '）' : '';
  } catch (err) {
    return '';
  }
}

/** setup を実行した人のカレンダー一覧の名前（見つからないときの案内用） */
function calendarNames_() {
  try {
    return CalendarApp.getAllCalendars().map(function (c) { return '「' + c.getName() + '」'; }).join('、');
  } catch (err) {
    return '';
  }
}

/** 面接を登録するカレンダー（CALENDAR_ID があればその ID、空なら「面接」という名前のカレンダー） */
function interviewCalendar_() {
  var id = getConfig_().calendarId;
  var cal = id ? CalendarApp.getCalendarById(id) : calendarByName_(INTERVIEW_CALENDAR_NAME);
  if (!cal && id) throw new Error('カレンダー「' + id + '」が見つからないか、編集の権限がありません（スクリプト プロパティ CALENDAR_ID を確認してください）');
  if (!cal) throw new Error('Google カレンダーに「' + INTERVIEW_CALENDAR_NAME + '」という名前のカレンダーがありません。setup を実行した人' + scriptUserText_() + 'のアカウントで作るか、共有して「予定の変更」の権限を付けてください。今見えるカレンダー：' + calendarNames_());
  return cal;
}

/**
 * setup から：以前メインのカレンダーに入れた、これからの面接の予定を「面接」カレンダーに移す。
 * メインのカレンダーの予定を消し、予定ID・Meet URL を空にする（1分以内に「面接」カレンダーに作り直し、Meet も付け直す）。
 * 移した件数を返す
 */
function moveInterviewEvents_() {
  var cfg = getConfig_();
  if (cfg.calendarId) return 0; // CALENDAR_ID を入れている（off を含む）ときは今までどおり
  var target = interviewCalendar_();
  var main = CalendarApp.getDefaultCalendar();
  if (!main || main.getId() === target.getId()) return 0;
  var now = new Date();
  var moved = 0;
  var sh = sheet_(REG_SHEET);
  if (sh.getLastRow() < 2) return 0;
  var header = headerMap_(sh);
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (values) {
    var rec = rowToRecord_(REG_SHEET, header, values);
    if (!rec.userId || !rec.calendarEventId) return;
    var at = rec.calendarAt ? parseDateTime_(rec.calendarAt, now) : null;
    if (!at || at <= now) return; // 済んだ面接は記録として残す
    if (findEvent_(target, rec.calendarEventId)) return;
    var old = findEvent_(main, rec.calendarEventId);
    if (!old) return;
    old.deleteEvent();
    writeRecord_(REG_SHEET, rec.userId, { calendarEventId: '', calendarAt: '', meetUrl: '' });
    moved++;
  });
  return moved;
}

function findEvent_(calendar, id) {
  if (!id) return null;
  try {
    return calendar.getEventById(id);
  } catch (err) {
    return null; // カレンダーから手で消された場合など
  }
}

/** calendarAction_ の結果のとおりにカレンダーの予定を作る・動かす・消す */
function syncInterviewCalendar_(calendar, rec, action, minutes, now, method) {
  if (action === 'delete') {
    var old = findEvent_(calendar, rec.calendarEventId);
    if (old) old.deleteEvent();
    writeRecord_(REG_SHEET, rec.userId, { calendarEventId: '', calendarAt: '', meetUrl: '' });
    rec.calendarEventId = '';
    rec.meetUrl = '';
    return;
  }
  var at = parseDateTime_(rec.interviewAt, now);
  var end = new Date(at.getTime() + minutes * 60000);
  var title = calendarTitle_(rec, method);
  var description = calendarDescription_(rec, spreadsheet_().getUrl(), method);
  var ev = action === 'update' ? findEvent_(calendar, rec.calendarEventId) : null;
  if (ev) {
    ev.setTime(at, end);
    ev.setTitle(title);
    ev.setDescription(description);
  } else {
    ev = calendar.createEvent(title, at, end, { description: description });
    ev.addPopupReminder(10);
  }
  var fields = { calendarEventId: ev.getId(), calendarAt: formatDateTime_(at) };
  // 予定を作り直した（手で消されていた）ときは、前の Meet は使えないので作り直す
  if (ev.getId() !== rec.calendarEventId) fields.meetUrl = '';
  writeRecord_(REG_SHEET, rec.userId, fields);
  rec.calendarEventId = fields.calendarEventId;
  if (fields.meetUrl === '') rec.meetUrl = '';
}

/**
 * カレンダーの予定に Google Meet の会議を付けて、URLを返す。
 * 会議の作成には少し時間がかかることがあり、その間は '' を返す（次の回にもう一度確認する）。
 * Apps Script の「サービス」で Google Calendar API（高度なサービス）を追加しておく必要がある。
 */
function ensureMeetLink_(calendarId, eventId) {
  if (typeof Calendar === 'undefined') {
    throw new Error('Google Calendar API（高度なサービス）が追加されていません。Apps Script の「サービス ＋」で Google Calendar API を追加してください');
  }
  // CalendarApp の予定ID は「xxx@google.com」。Calendar API では @ より前を使う
  var id = String(eventId).split('@')[0];
  var ev = Calendar.Events.get(calendarId, id);
  if (ev.hangoutLink) return ev.hangoutLink;
  var pending = ev.conferenceData && ev.conferenceData.createRequest &&
    ev.conferenceData.createRequest.status && ev.conferenceData.createRequest.status.statusCode === 'pending';
  if (pending) return '';
  ev = Calendar.Events.patch({
    conferenceData: { createRequest: { requestId: Utilities.getUuid(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
  }, calendarId, id, { conferenceDataVersion: 1 });
  return ev.hangoutLink || '';
}
