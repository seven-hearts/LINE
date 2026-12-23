/**
 * セブンハーツ スタッフ登録ツール（Google Apps Script）
 *
 * - LINE公式アカウントの Webhook（友だち追加後、トークで質問してスタッフ登録・キーワード応答）
 * - LIFF フォームからの登録内容の変更・書類提出 API
 * - スプレッドシートでステータスを「採用」にすると書類提出の案内を自動送信
 * - 毎月25日に「稼働可」のスタッフへ翌月のシフト提出フォームを送り、勤務エリアごとに集計（Shift.gs）
 * - スタッフマニュアル（マンガ）の閲覧数の記録・集計（Manual.gs）と、スタッフ用リッチメニュー（RichMenu.gs）
 *
 * 設定値はすべて「プロジェクトの設定 > スクリプト プロパティ」に保存します（README参照）。
 */

/** 個人情報の取り扱いページ（liff/privacy.html）。別のページを使う場合はスクリプト プロパティ PRIVACY_POLICY_URL で上書き */
var DEFAULT_PRIVACY_POLICY_URL = 'https://seven-hearts.github.io/LINE/liff/privacy.html';
/** スタッフマニュアル（liff/manual/）。別の場所で公開する場合はスクリプト プロパティ MANUAL_URL で上書き */
var DEFAULT_MANUAL_URL = 'https://seven-hearts.github.io/LINE/liff/manual/';

/** 案件の読み取りに使う Claude のモデル。スクリプト プロパティ CLAUDE_MODEL で変更できる */
var DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
/** 案件の読み取りに使う Gemini のモデル（最新の Flash を指す名前）。スクリプト プロパティ GEMINI_MODEL で変更できる */
var DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';
/** 予備のモデル（軽量版。混雑しにくく、無料枠も別に数えられる）。スクリプト プロパティ GEMINI_FALLBACK_MODELS で変更できる */
var DEFAULT_GEMINI_FALLBACK_MODELS = ['gemini-flash-lite-latest'];

function getConfig_() {
  var p = PropertiesService.getScriptProperties().getProperties();
  return {
    channelAccessToken: p.CHANNEL_ACCESS_TOKEN,
    loginChannelId: p.LOGIN_CHANNEL_ID,
    liffId: p.LIFF_ID,
    webhookToken: p.WEBHOOK_TOKEN,
    spreadsheetId: p.SPREADSHEET_ID,
    driveFolderId: p.DRIVE_FOLDER_ID,
    adminEmail: p.ADMIN_EMAIL || '',
    privacyPolicyUrl: p.PRIVACY_POLICY_URL || DEFAULT_PRIVACY_POLICY_URL,
    manualUrl: (p.MANUAL_URL || '').trim() || DEFAULT_MANUAL_URL,
    callUrl: (p.CALL_URL || '').trim(),
    // 面接の方法：meet（Google Meet。初期値）/ line（LINEコール）
    interviewMethod: (p.INTERVIEW_METHOD || '').trim().toLowerCase() === 'line' ? 'line' : 'meet',
    // 面接を登録する Google カレンダー（空なら「面接」という名前のカレンダー、off なら登録しない）
    calendarId: (p.CALENDAR_ID || '').trim(),
    // 確定したスタッフの勤務を登録する Google カレンダー（空なら「勤務スタッフ」という名前のカレンダー、off なら登録しない）
    workCalendarId: (p.WORK_CALENDAR_ID || '').trim(),
    interviewMinutes: /^\d+$/.test((p.INTERVIEW_MINUTES || '').trim()) ? +p.INTERVIEW_MINUTES.trim() : 30,
    anthropicApiKey: (p.ANTHROPIC_API_KEY || '').trim(),
    claudeModel: (p.CLAUDE_MODEL || '').trim() || DEFAULT_CLAUDE_MODEL,
    geminiApiKey: (p.GEMINI_API_KEY || '').trim(),
    geminiModel: (p.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL,
    // Gemini が混み合っているときなどに切り替える予備のモデル（カンマ区切り。off なら切り替えない）
    geminiFallbackModels: geminiFallbackModels_(p.GEMINI_FALLBACK_MODELS),
    // 読み取りに使う AI。AI_PROVIDER（gemini / claude）がなければ、APIキーが入っているほうを使う
    aiProvider: aiProvider_(p),
    // 入金予定月 = 売上計上月の何か月後か（取引先ごとの例外は Jobs.gs の PAYMENT_TERM_EXCEPTIONS）
    paymentMonthsAfter: /^\d+$/.test((p.PAYMENT_MONTHS_AFTER || '').trim()) ? +p.PAYMENT_MONTHS_AFTER.trim() : null // 空なら Jobs.gs の DEFAULT_PAYMENT_MONTHS
  };
}

function geminiFallbackModels_(v) {
  v = (v || '').trim();
  if (v.toLowerCase() === 'off') return [];
  if (!v) return DEFAULT_GEMINI_FALLBACK_MODELS.slice();
  return v.split(',').map(function (m) { return m.trim(); }).filter(Boolean);
}

function aiProvider_(p) {
  var v = (p.AI_PROVIDER || '').trim().toLowerCase();
  if (v === 'gemini' || v === 'claude') return v;
  if ((p.GEMINI_API_KEY || '').trim()) return 'gemini';
  return 'claude';
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * LINE の Webhook（URL に ?token=... 付き）と、LIFF フォームからの API の両方を受ける。
 * Apps Script ではリクエストヘッダー（署名）を読めないため、Webhook は URL のトークンで本人確認する。
 */
function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: '不正なリクエストです' });
  }

  if (e.parameter && e.parameter.token !== undefined) {
    if (!getConfig_().webhookToken || e.parameter.token !== getConfig_().webhookToken) {
      return json_({ ok: false });
    }
    handleWebhook_(body);
    return json_({ ok: true });
  }

  return json_(handleApi_(body));
}

/**
 * コードの版。コードを変えるたびに更新する。
 * checkSettings がウェブアプリ（デプロイ済み）の版と比べて、デプロイし忘れを見つける。
 */
var APP_VERSION = '2026-12-21.27';

function doGet(e) {
  // 面接の予定の .ics ファイル（iPhone のカレンダーに追加する。Interview.gs）
  if (e && e.parameter && e.parameter.ics) return icsOutput_(e.parameter);
  return json_({ ok: true, service: 'sevenhearts-staff-registration', version: APP_VERSION });
}

/** 新しい登録・書類提出を管理者にメールで知らせる（個人情報は本文に含めない） */
function notifyAdmin_(subject, name) {
  var to = getConfig_().adminEmail;
  if (!to) return;
  try {
    MailApp.sendEmail(to, '[セブンハーツ] ' + subject + '：' + name,
      name + ' さんの' + subject + 'がありました。\n内容はスプレッドシートで確認してください。\n' + spreadsheet_().getUrl());
  } catch (err) {
    console.error('notifyAdmin failed', err);
  }
}

/**
 * 初回セットアップ。Apps Script エディタで一度だけ実行してください（何度実行しても安全です）。
 * - シートの作成と見出しの設定
 * - 提出書類を保存する Google ドライブのフォルダの作成
 * - ステータス変更を検知するトリガーの登録
 * - Google カレンダーの権限の確認（面接日時を登録するため）
 */
function setup() {
  var props = PropertiesService.getScriptProperties();

  var ss = props.getProperty('SPREADSHEET_ID')
    ? SpreadsheetApp.openById(props.getProperty('SPREADSHEET_ID'))
    : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('スプレッドシートから「拡張機能 > Apps Script」で開いたプロジェクトで実行するか、SPREADSHEET_ID を設定してください');
  props.setProperty('SPREADSHEET_ID', ss.getId());

  var reg = ensureSheet_(ss, REG_SHEET);
  migrateOnbColumns_(ss);
  ensureSheet_(ss, ONB_SHEET);
  migrateChatSheet_(ss);
  ensureSheet_(ss, CHAT_SHEET);
  ensureSheet_(ss, SHIFT_SHEET);
  ensureSheet_(ss, LOG_SHEET);
  ensureSheet_(ss, SEND_LOG_SHEET);
  ensureSheet_(ss, MANUAL_LOG_SHEET);
  ensureRichMenuSheet_(ss);
  setupJobSheets_(ss);

  var statusCol = headerMap_(reg)['ステータス'] + 1;
  var values = Object.keys(STATUS).map(function (k) { return STATUS[k]; });
  reg.getRange(2, statusCol, reg.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(values, true).setAllowInvalid(false).build()
  );
  grayOutInactiveRows_(reg, statusCol);

  if (!props.getProperty('DRIVE_FOLDER_ID')) {
    var folder = DriveApp.createFolder('セブンハーツ_スタッフ提出書類');
    props.setProperty('DRIVE_FOLDER_ID', folder.getId());
  }

  if (!props.getProperty('WEBHOOK_TOKEN')) {
    props.setProperty('WEBHOOK_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  }

  // 「候補に送る（第1〜第4希望）」はチェックボックス。
  // insertCheckboxes は空の行にも「FALSE」を書き込み、シートの最終行が下に伸びてしまうため、
  // 入力規則（チェックボックス）だけを付ける（空のセルはチェックなしとして表示される）
  var regHeader = headerMap_(reg);
  var checkbox = SpreadsheetApp.newDataValidation().requireCheckbox().build();
  INTERVIEW_KEYS.forEach(function (k, i) {
    var col = regHeader[labelOf_(REG_SHEET, 'offer' + (i + 1))] + 1;
    var range = reg.getRange(2, col, reg.getMaxRows() - 1, 1);
    // シートは書式なしテキスト（電話番号の0を残すため）だが、チェックボックスの列は自動にする。
    // テキストのままだと、チェックを外したときに「false」という文字になり、チェックボックスに見えなくなる
    range.setDataValidation(checkbox).setNumberFormat('General');
    // すでに文字で入っている「TRUE」「false」を、チェックの値に直す
    var last = reg.getLastRow();
    if (last >= 2) {
      var cells = reg.getRange(2, col, last - 1, 1);
      var values = cells.getValues();
      var fixed = values.map(function (r) { return [checkboxValue_(r[0])]; });
      if (fixed.some(function (r, j) { return r[0] !== values[j][0]; })) cells.setValues(fixed);
    }
  });
  clearEmptyRows_(reg);

  // すべてのシートの文字をメイリオ・11に（シフト集計など、自分で作ったシートも含む）
  ss.getSheets().forEach(applySheetFont_);

  var handlers = ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); });
  if (handlers.indexOf('onStatusEdit') < 0) ScriptApp.newTrigger('onStatusEdit').forSpreadsheet(ss).onEdit().create();
  // リマインド・通話ボタン・不採用通知・シフト提出の案内を時刻どおりに送るため、1分ごとに確認する
  if (handlers.indexOf('runScheduler') < 0) ScriptApp.newTrigger('runScheduler').timeBased().everyMinutes(1).create();
  // マニュアルの閲覧数の集計を毎朝作り直す
  if (handlers.indexOf('updateManualSummary') < 0) {
    ScriptApp.newTrigger('updateManualSummary').timeBased().everyDays(1).atHour(MANUAL_SUMMARY_HOUR).create();
  }
  // 売上ダッシュボードを毎朝作り直す
  if (handlers.indexOf('updateSalesDashboard') < 0) {
    ScriptApp.newTrigger('updateSalesDashboard').timeBased().everyDays(1).atHour(MANUAL_SUMMARY_HOUR).create();
  }
  // 採用分析（別のスプレッドシート）を毎朝作り直す（まだ作っていなければ何もしない）
  if (handlers.indexOf('refreshAnalyticsDaily') < 0) {
    ScriptApp.newTrigger('refreshAnalyticsDaily').timeBased().everyDays(1).atHour(ANALYTICS_HOUR).create();
  }

  // カレンダーの権限をここで許可してもらう（許可がないと、1分ごとの自動処理でカレンダーに登録できない）
  // カレンダーがなくても setup は最後まで行う（checkSettings で確認できる）
  if (getConfig_().calendarId.toLowerCase() !== 'off') {
    try {
      interviewCalendar_();
      var moved = moveInterviewEvents_();
      if (moved) console.log('これからの面接の予定 ' + moved + '件を「' + INTERVIEW_CALENDAR_NAME + '」カレンダーに移します（1分以内に作り直します）');
    } catch (err) {
      console.warn(err.message);
    }
  }
  if (getConfig_().workCalendarId.toLowerCase() !== 'off') {
    try { workCalendar_(); } catch (err) { console.warn(err.message); }
  }

  // この版で setup を実行したことを残す（1分ごとの自動処理が、同じ版でもう一度 setup しないように）
  props.setProperty('SETUP_VERSION', APP_VERSION);
  console.log('セットアップ完了');
  console.log('Webhook URL: <ウェブアプリのURL>?token=' + props.getProperty('WEBHOOK_TOKEN'));
}

/**
 * 1分ごとの自動処理から：コードが新しい版になっていたら、setup を1回だけ自動で実行する
 * （列の追加・並べ替え・書式など。GitHub から自動で反映したときも、手で setup しなくてよいように）。
 * うまくいかなかったときはシート「エラーログ」に残し、1時間後にやり直す
 */
function setupIfUpdated_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('SETUP_VERSION') === APP_VERSION) return;
  var cache = CacheService.getScriptCache();
  if (cache.get('setup:failed:' + APP_VERSION)) return;
  // setup は時間がかかるため、全体の鍵（LockService）は持たない（持つと、その間 LINE・フォーム・ステータス変更が
  // 「混み合っています」で止まる）。同じ版の setup が重ならないよう、実行中の印だけ付ける
  if (cache.get('setup:running')) return;
  cache.put('setup:running', '1', 600);
  try {
    if (props.getProperty('SETUP_VERSION') === APP_VERSION) return;
    setup();
    console.log('新しい版（' + APP_VERSION + '）になったので setup を実行しました');
  } catch (err) {
    cache.put('setup:failed:' + APP_VERSION, '1', 3600);
    console.error('auto setup failed', err && err.stack || err);
    logError_('新しい版の setup（1時間後にやり直します。手で setup を実行しても直ります）', '', err);
  } finally {
    cache.remove('setup:running');
  }
}

/**
 * インストール型トリガー（setup で登録）。「スタッフ登録」シートでステータスを変えたときの処理。
 * - 書類通過 → 面接候補を送って「面接日程調整中」に
 * - 面接確定（管理者が手入力した場合）→ 確定の連絡と面接の受け方（Google Meet または LINEのビデオ通話）を送る
 * - 書類落選 → すぐに不採用通知を送る
 * - 不採用 → 変更時刻を記録（通知は runScheduler が翌日の午前10時に送る）
 * - 採用 → 書類提出の案内を送って「書類依頼済」に
 * - 稼働可 → 「今後はこのLINEでお仕事を配信します」の案内を送る（1人1回）
 * - スタッフ用リッチメニューを作ってあれば、「採用」〜「稼働可」の人に付け、それ以外になった人から外す
 * シート「案件応募」の「状態」を変えたときは onApplyEdit_（JobsApp.gs）で確定・見送りの連絡を送る。
 */
function onStatusEdit(e) {
  var sh = e.range.getSheet();
  if (sh.getName() === APPLY_SHEET) return onApplyEdit_(e);
  if (sh.getName() === ATTEND_SHEET) return onAttendEdit_(e);
  if (sh.getName() === JOB_SHEET) return onJobSheetEdit_(e);
  if (sh.getName() !== REG_SHEET) return;
  var header = headerMap_(sh);
  var statusCol = header['ステータス'] + 1;
  if (e.range.getColumn() > statusCol || e.range.getLastColumn() < statusCol) return;

  var firstRow = Math.max(e.range.getRow(), 2);
  var lastRow = e.range.getLastRow();
  if (lastRow < firstRow) return;
  var rows = sh.getRange(firstRow, 1, lastRow - firstRow + 1, sh.getLastColumn()).getValues();

  rows.forEach(function (values) {
    var rec = rowToRecord_(REG_SHEET, header, values);
    if (!rec.userId) return;
    try {
      handleStatusChange_(rec, header);
    } catch (err) {
      console.error('onStatusEdit failed', rec.userId, err && err.stack || err);
      logError_('ステータス変更：' + rec.status, rec.userId, err);
    }
  });
}

/**
 * ステータスが変わった1人分の処理（onStatusEdit から。動かなかったときは runScheduler が代わりに呼ぶ）。
 * 最初にステータス変更日時を書く（処理済みの印にもなる）
 */
function handleStatusChange_(rec, header) {
  writeRecord_(REG_SHEET, rec.userId, { statusChangedAt: now_(), rejectNotifiedAt: '', updatedAt: now_() });
  rec.statusChangedAt = now_();
  rec.rejectNotifiedAt = '';
  switch (rec.status) {
    case STATUS.DOC_PASSED:
      sendInterviewOffer_(rec);
      break;
    case STATUS.DOC_FAILED:
      // すぐに送る。送れなかった場合も runScheduler が1分以内に送り直す
      runAction_(rec, 'docReject', '');
      break;
    case STATUS.NO_SHOW:
      // 面接に参加しなかった：すぐに送る（送れなかった場合も runScheduler が1分以内に送り直す）
      runAction_(rec, 'noShow', '');
      break;
    case STATUS.INTERVIEW_FIXED:
      sendInterviewFixedByAdmin_(rec);
      break;
    case STATUS.RESCHEDULE:
      // 面接を再設定する：前回の「候補に送る」のチェックを外す
      writeRecord_(REG_SHEET, rec.userId, offerResetFields_());
      break;
    case STATUS.HIRED:
      var sent = pushMessage_(rec.userId, [
        textMessage_(fullName_(rec) + ' さん\n\n選考の結果、セブンハーツのスタッフとして採用となりました！\n\n' +
          'お仕事を始めていただくために、下のボタンから書類をご提出ください。'),
        onboardingButton_()
      ]);
      if (sent) {
        setStatus_(rec.userId, STATUS.DOC_REQUESTED);
        // 書類のリマインドは、この案内から1日後・3日後に送る（採用をやり直したら数え直す）
        if (header['書類リマインド回数'] !== undefined) writeRecord_(REG_SHEET, rec.userId, { docRemindCount: 0, docRemindedAt: '' });
      }
      break;
    case STATUS.ACTIVE:
      sendActiveNotice_(rec, header);
      break;
  }
  syncStaffRichMenu_(rec);
}
