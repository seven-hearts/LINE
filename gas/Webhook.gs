/**
 * LINE 公式アカウントの Webhook。
 * - 友だち追加 → トークでお名前を聞き、続きを入力する登録フォームのボタンを送る（Chat.gs）
 * - それ以外はキーワードにだけ反応する。キーワード以外には返信しないので、
 *   LINE Official Account Manager のチャット機能で担当者が手動で返信できる。
 * ボットの返信はすべて「応答メッセージ」なので、月の無料メッセージ数を消費しない。
 */

function handleWebhook_(body) {
  (body.events || []).forEach(function (ev) {
    try {
      handleEvent_(ev);
    } catch (err) {
      console.error('webhook event failed', err && err.stack || err);
      logError_('LINE：' + ev.type, ev.source && ev.source.userId, err);
    }
  });
}

function handleEvent_(ev) {
  if (!ev.source || ev.source.type !== 'user' || !ev.source.userId) return;
  var userId = ev.source.userId;
  replyUserId_ = userId;

  switch (ev.type) {
    case 'follow':
      return onFollow_(ev, userId);
    case 'unfollow':
      return onUnfollow_(userId);
    case 'postback':
      return onPostback_(ev, userId);
    case 'message':
      if (ev.message.type === 'text') return onText_(ev, userId, ev.message.text.trim());
      return onOtherMessage_(ev, userId);
  }
}

function onFollow_(ev, userId) {
  var rec = readRecord_(REG_SHEET, userId);
  if (rec) {
    if (rec.blocked) writeRecord_(REG_SHEET, userId, { blocked: '', updatedAt: now_() });
    replyMessage_(ev.replyToken, [textMessage_('おかえりなさい！\n' + statusText_(rec))]);
    return;
  }
  var chat = loadChat_(userId);
  if (chat) {
    replyMessage_(ev.replyToken, [textMessage_('おかえりなさい！スタッフ登録の続きから再開します。')].concat(chatPrompt_(chat)));
    return;
  }
  startChat_(ev.replyToken, userId, '友だち追加ありがとうございます！\nイベント運営スタッフのセブンハーツです。\n\n');
}

function onUnfollow_(userId) {
  if (readRecord_(REG_SHEET, userId)) {
    writeRecord_(REG_SHEET, userId, { blocked: 'ブロック中', updatedAt: now_() });
  }
}

function onText_(ev, userId, text) {
  var chat = loadChat_(userId);
  // お名前を聞いている間は、送られたメッセージを回答として扱う
  if (chat && chatAsking_(chat)) return continueChat_(ev, userId, chat, { text: text });
  // フォームの入力待ち：「やめる」と登録関係のキーワードにだけ反応する（それ以外は担当者が手動で対応）
  if (chat && (text === CHAT_CANCEL || /登録|応募|フォーム|続き/.test(text))) {
    return continueChat_(ev, userId, chat, { text: text });
  }

  // 出発確認への「はい」「いいえ」
  if (handleDepartureText_(ev, userId, text)) return;
  // 勤務終了予定時間の終了確認への返信（開始時間・終了時間・休憩時間）
  if (handleEndReport_(ev, userId, text)) return;
  // 詳細連絡のあとの、交通費（往復）と出発時間の返信
  if (handleTravelReply_(ev, userId, text)) return;

  var rec = readRecord_(REG_SHEET, userId);

  if (/登録状況|ステータス/.test(text)) {
    if (rec) replyMessage_(ev.replyToken, [textMessage_(statusText_(rec))]);
    else startChat_(ev.replyToken, userId, 'まだスタッフ登録がお済みでないようです。\n\n');
    return;
  }
  if (/書類/.test(text)) {
    if (rec && ONBOARDING_ALLOWED.indexOf(rec.status) >= 0) {
      replyMessage_(ev.replyToken, [onboardingButton_()]);
    } else {
      replyMessage_(ev.replyToken, [textMessage_('書類のご提出は、採用のご連絡後にご案内します。')]);
    }
    return;
  }
  if (/シフト/.test(text)) {
    if (rec && isShiftTarget_(rec)) {
      replyMessage_(ev.replyToken, [shiftButton_(defaultShiftMonth_(new Date()))]);
    } else {
      replyMessage_(ev.replyToken, [textMessage_('シフトの提出は、お仕事を始められる状態になってからご案内します。')]);
    }
    return;
  }
  if (/マニュアル/.test(text)) {
    replyMessage_(ev.replyToken, [manualButton_(isStaffMenuTarget_(rec))]);
    return;
  }
  // 面接の調整中・確定・不参加の人が「変更」と送ったら、面接の希望日時の修正フォーム
  if (rec && INTERVIEW_CHANGE_ALLOWED.indexOf(rec.status) >= 0 && /変更/.test(text)) {
    replyMessage_(ev.replyToken, [interviewChangeButton_()]);
    return;
  }
  // 面接不参加の人からのメッセージ（別日程の希望など）は担当者にメールで知らせる（同じ人は1時間に1回まで）
  if (rec && rec.status === STATUS.NO_SHOW) {
    var cache = CacheService.getScriptCache();
    if (!cache.get('noshow:' + userId)) {
      cache.put('noshow:' + userId, '1', 3600);
      notifyAdmin_('面接不参加の方からメッセージ（別日程の希望など。トークを確認してください）', fullName_(rec));
    }
  }
  // 登録済みの人：「登録」「変更」で登録内容の変更フォーム（「応募」には反応しない。案件への応募のやりとりで使うため）
  // 未登録の人：「登録」「応募」「変更」で登録を始める
  if (rec ? /登録|変更/.test(text) : /登録|応募|変更/.test(text)) {
    if (rec) replyMessage_(ev.replyToken, [registerButton_('登録内容の確認・変更はこちらから行えます')]);
    else startChat_(ev.replyToken, userId, '');
  }
}

/** ボタン（面接候補の選択など）が押されたとき */
function onPostback_(ev, userId) {
  var params = {};
  String(ev.postback.data || '').split('&').forEach(function (kv) {
    var i = kv.indexOf('=');
    if (i > 0) params[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
  });
  if (params.iv === 'day') onInterviewDayPostback_(ev, userId, params); // 当日のリマインドの返事
  else if (params.iv) onInterviewPostback_(ev, userId, params);
  if (params.job) onJobPostback_(ev, userId, params);
  if (params.dep) onDeparturePostback_(ev, userId, params);
}

/** スタンプや画像など */
function onOtherMessage_(ev, userId) {
  var chat = loadChat_(userId);
  if (!chat || !chatAsking_(chat)) return;
  replyMessage_(ev.replyToken, [textMessage_('文字で回答してください。')].concat(chatPrompt_(chat)));
}

function startChat_(replyToken, userId, greeting) {
  var state = chatNewState_(new Date());
  saveChat_(userId, state);
  replyMessage_(replyToken, [textMessage_(greeting + 'スタッフ登録をはじめます。')].concat(chatPrompt_(state)));
}

function continueChat_(ev, userId, state, input) {
  var res = chatAnswer_(state, input);
  if (res.cancelled) {
    deleteRecord_(CHAT_SHEET, userId);
  } else {
    saveChat_(userId, res.state);
  }
  replyMessage_(ev.replyToken, res.messages);
}

function statusText_(rec) {
  var name = rec.lastName + ' ' + rec.firstName + ' さんの登録状況：' + rec.status + '\n\n';
  switch (rec.status) {
    case STATUS.PRE:
      return name + '書類選考中です。結果はこのトークでお知らせしますので、しばらくお待ちください。';
    case STATUS.INTERVIEW_OFFERED:
      return name + 'お送りした面接候補の中から、ご都合のよい日時をお選びください。';
    case STATUS.RESCHEDULE:
      return name + '担当者から面接日程のご相談をさせていただきますので、少々お待ちください。';
    case STATUS.INTERVIEW_FIXED:
      return name + '面接日時：' + rec.interviewAt + '\n' + methodLine_(interviewMethod_()) + '\n' +
        (isMeet_(interviewMethod_())
          ? '当日の朝にリマインドを、面接の時間に「Google Meet に参加する」ボタンをお送りします。'
          : '当日、時間になりましたら「ビデオ通話する」ボタンをお送りします。');
    case STATUS.HIRED:
    case STATUS.DOC_REQUESTED:
      return name + '書類のご提出をお待ちしています。「書類」と送信すると提出フォームを開けます。';
    case STATUS.DOC_SUBMITTED:
      return name + '提出書類を確認中です。確認が終わり次第ご連絡します。';
    case STATUS.NO_SHOW:
      return name + '面接にご参加いただけなかったため、選考を終了しています。別の日程での面接をご希望の場合は、このトークでお知らせください。';
    case STATUS.WITHDRAWN:
      return name + '選考を辞退されています。もう一度ご応募いただける場合は、このトークでお知らせください。';
    case STATUS.ACTIVE:
      return name + '毎月' + SHIFT_SEND_DAY + '日に翌月のシフト提出のご案内をお送りします（「シフト」と送信するといつでも提出・変更できます）。\n登録内容の変更は「変更」と送信してください。';
    default:
      return 'ご不明な点はこのトークでお問い合わせください。';
  }
}
