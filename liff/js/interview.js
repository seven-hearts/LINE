/* 面接の希望日時の修正フォーム（面接の調整中・確定・不参加の人が「変更」と送ると届く） */
(function () {
  'use strict';

  var form = App.$('#screen-form');
  var submit = App.$('#submit-button');

  // 登録フォーム（register.js）と同じ決まり：9:00〜22:00、30分刻み、1時間後以降、90日以内
  var FIRST_TIME = '09:00';
  var LAST_TIME = '22:00';
  var MAX_DAYS = 90;
  var MIN_LEAD_MINUTES = 60;
  var WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function field(name) { return App.$('[name="' + name + '"]', form); }
  function addOption(select, value, label) {
    var o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    select.appendChild(o);
  }

  function timesFor(dateValue) {
    var first = FIRST_TIME.split(':').map(Number);
    var last = LAST_TIME.split(':').map(Number);
    var start = first[0] * 60 + first[1];
    var now = new Date();
    if (dateValue === ymd(now)) {
      var earliest = now.getHours() * 60 + now.getMinutes() + MIN_LEAD_MINUTES;
      start = Math.max(start, Math.ceil(earliest / 30) * 30);
    }
    var list = [];
    for (var min = start; min <= last[0] * 60 + last[1]; min += 30) list.push(pad(Math.floor(min / 60)) + ':' + pad(min % 60));
    return list;
  }

  function refreshTimes(n) {
    var timeSelect = field('interview' + n + 'Time');
    var current = timeSelect.value;
    var times = timesFor(field('interview' + n + 'Date').value);
    while (timeSelect.options.length > 1) timeSelect.remove(1);
    times.forEach(function (hhmm) { addOption(timeSelect, hhmm, hhmm); });
    timeSelect.value = times.indexOf(current) >= 0 ? current : '';
  }

  function syncInterviews() {
    for (var n = 1; n <= 4; n++) {
      var date = field('interview' + n + 'Date').value;
      var time = field('interview' + n + 'Time').value;
      field('interview' + n).value = date && time ? date + 'T' + time : '';
    }
  }

  var today = new Date();
  for (var n = 1; n <= 4; n++) {
    var dateSelect = field('interview' + n + 'Date');
    for (var i = 0; i < MAX_DAYS; i++) {
      var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      if (i === 0 && !timesFor(ymd(d)).length) continue;
      addOption(dateSelect, ymd(d), (i === 0 ? '今日 ' : '') + (d.getMonth() + 1) + '/' + d.getDate() + '(' + WEEKDAYS[d.getDay()] + ')');
    }
    refreshTimes(n);
    dateSelect.addEventListener('change', (function (k) { return function () { refreshTimes(k); syncInterviews(); }; })(n));
    field('interview' + n + 'Time').addEventListener('change', syncInterviews);
  }

  App.init()
    .then(function () { return App.api('interviewMe'); })
    .then(function (res) {
      if (!res.ok) throw new Error(res.error);
      if (res.interviewAt) {
        var notice = App.$('#current-notice');
        notice.textContent = res.name + ' さんの面接日時は ' + res.interviewAt + ' で確定しています。変更をご希望の場合は、新しいご希望日時を選んで送信してください。';
        notice.hidden = false;
      }
      App.show('screen-form');
    })
    .catch(function (err) { App.fatal(err.message); });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    for (var n = 1; n <= 4; n++) refreshTimes(n); // 入力中に1時間前を過ぎた時刻を外す
    syncInterviews();
    if (!App.validate(form)) return;
    var errors = {};
    for (var k = 2; k <= 4; k++) {
      if (!!field('interview' + k + 'Date').value !== !!field('interview' + k + 'Time').value) errors['interview' + k] = '日付と時刻の両方を選んでください';
    }
    if (Object.keys(errors).length) return App.showErrors(form, errors);
    App.busy(submit, true);
    var data = {};
    for (var m = 1; m <= 4; m++) data['interview' + m] = field('interview' + m).value;
    App.api('interview', data)
      .then(function (res) {
        if (res.errors) return App.showErrors(form, res.errors);
        if (!res.ok) throw new Error(res.error);
        App.show('screen-done');
      })
      .catch(function (err) { alert(err.message || '送信に失敗しました。通信環境の良い場所で再度お試しください。'); })
      .then(function () { App.busy(submit, false); });
  });

  App.$('#close-button').addEventListener('click', App.close);
})();
