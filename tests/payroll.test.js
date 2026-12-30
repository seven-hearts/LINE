// 給与振込（gas/Payroll.gs）の所得税と振込ファイルを Node で検証する: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({});
for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Shift.gs', 'Jobs.gs', 'Payroll.gs']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), ctx, { filename: f });
}
const plain = (x) => JSON.parse(JSON.stringify(x));

test('所得税：令和8年分 日額表の丙欄', () => {
  const t = ctx.heiTax_;
  // 9,800円未満は0円
  assert.strictEqual(t(0), 0);
  assert.strictEqual(t(9799), 0);
  // 表の行（以上〜未満）
  assert.strictEqual(t(9800), 1);
  assert.strictEqual(t(9899), 1);
  assert.strictEqual(t(9900), 5);
  assert.strictEqual(t(12000), 79);
  assert.strictEqual(t(15000), 193);
  assert.strictEqual(t(19500), 378);
  assert.strictEqual(t(19600), 386);
  assert.strictEqual(t(23999), 738);
  // 24,000円以上は率で計算（1円未満切り捨て）
  assert.strictEqual(t(24000), 746);
  assert.strictEqual(t(25000), 746 + 102);          // 1,000 × 10.21% = 102.1
  assert.strictEqual(t(26500), 1001);
  assert.strictEqual(t(30000), 1001 + 714);         // 3,500 × 20.42% = 714.7
  assert.strictEqual(t(32500), 2226);
  assert.strictEqual(t(40000), 2226 + 1914);        // 7,500 × 25.525% = 1914.375
  assert.strictEqual(t(57500), 8608);
  assert.strictEqual(t(100000), 8608 + 14319);      // 42,500 × 33.693% = 14319.525
  assert.strictEqual(t(116500), 28486);
  assert.strictEqual(t(200000), 28486 + 34101);     // 83,500 × 40.84% = 34101.4
  // 率の区切りで税額がつながっている
  for (const b of plain(ctx.HEI_BRACKETS).filter((x) => x.from > 24000)) assert.ok(Math.abs(t(b.from - 1) - b.base) <= 2, String(b.from)); // 国税庁の表の端数で最大2円の差
  // 表は100円ごとに増えていく
  const table = plain(ctx.HEI_TABLE);
  assert.strictEqual(table.length, (24000 - 9800) / 100);
  for (let i = 1; i < table.length; i++) assert.ok(table[i] > table[i - 1]);
});

test('口座名義を全銀フォーマットの半角カナに', () => {
  const k = ctx.zenginKana_;
  assert.strictEqual(k('ヤマダ　ハナコ'), 'ﾔﾏﾀﾞ ﾊﾅｺ');
  assert.strictEqual(k('じゃぱね たろう'), 'ｼﾞﾔﾊﾟﾈ ﾀﾛｳ');   // ひらがな・小さい字
  assert.strictEqual(k('ﾆｯﾎﾟﾝ・センター'), 'ﾆﾂﾎﾟﾝ.ｾﾝﾀ-');    // 半角カナ・中黒・長音
  assert.strictEqual(k('セブンハーツ'), 'ｾﾌﾞﾝﾊ-ﾂ');
  assert.strictEqual(k('カ）ヤマダ'), 'ｶ)ﾔﾏﾀﾞ');
  assert.strictEqual(k('ｓｍｉｔｈ ジョン'), 'SMITH ｼﾞﾖﾝ');
  assert.deepStrictEqual(plain(ctx.zenginBadChars_(k('ABC＆!'))), ['&', '!']);
  assert.deepStrictEqual(plain(ctx.zenginBadChars_(k('ﾔﾏﾀﾞ ﾊﾅｺ'))), []);
});

const onb = (o) => Object.assign({
  userId: 'U1', name: '山田 花子', bankName: 'みずほ銀行', bankCode: '0001', branchName: '新宿支店', branchCode: '021',
  accountType: '普通', accountNumber: '1234567', accountHolder: 'ヤマダ ハナコ'
}, o);
const app = (o) => Object.assign({
  status: '確定', workStatus: '出勤', userId: 'U1', name: '山田 花子', title: '展示会運営', date: '2026/10/08',
  pay: 12000, allowance: '', fare: 1060, paidOn: '', _row: 2
}, o);

test('振込額：日ごとに丙欄で所得税、交通費は非課税で足す', () => {
  const apps = [
    app({ date: '2026/10/08', pay: 12000, allowance: 500, fare: 1060, _row: 2 }),  // 課税 12,500 → 98円
    app({ date: '2026/10/09', pay: '9,000', fare: '', _row: 3 }),                  // 課税 9,000 → 0円
    app({ date: '2026/10/31', pay: 26000, fare: 880, _row: 4 }),                   // 課税 26,000 → 746 + 204 = 950円
    app({ date: '2026/11/01', pay: 12000, _row: 5 }),                              // 期間外
    app({ date: '2026/10/10', status: '見送り', _row: 6 }),                         // 確定でない
    app({ date: '2026/10/11', workStatus: '無断欠勤', pay: 0, _row: 7 }),           // 欠勤
    app({ date: '2026/10/12', paidOn: '2026/10/25', _row: 8 }),                    // 振込済み
    app({ userId: 'U2', name: '佐藤 太郎', date: '2026/10/15', pay: 8000, fare: 500, _row: 9 })
  ];
  const list = plain(ctx.buildPayroll_(apps, { U1: onb(), U2: onb({ userId: 'U2', name: '佐藤 太郎', accountHolder: 'サトウ タロウ' }) }, '2026/10/01', '2026/10/31', false));
  assert.deepStrictEqual(list.map((p) => p.name), ['佐藤 太郎', '山田 花子']);
  const p = list[1];
  assert.deepStrictEqual(p.days.map((d) => [d.date, d.taxable, d.tax, d.fare]), [
    ['2026/10/08', 12500, 98, 1060], ['2026/10/09', 9000, 0, 0], ['2026/10/31', 26000, 950, 880]
  ]);
  assert.strictEqual(p.pay, 47000);
  assert.strictEqual(p.allowance, 500);
  assert.strictEqual(p.taxable, 47500);
  assert.strictEqual(p.tax, 1048);
  assert.strictEqual(p.fare, 1940);
  assert.strictEqual(p.net, 47500 - 1048 + 1940);
  assert.deepStrictEqual(p.problems, []);
  assert.deepStrictEqual(p.warnings, ['2026/10/09 展示会運営：交通費（往復）が空です（0円で計算します）']);
  assert.deepStrictEqual(p.account, {
    bankCode: '0001', branchCode: '021', accountType: '1', accountNumber: '1234567', holder: 'ﾔﾏﾀﾞ ﾊﾅｺ',
    bankName: 'みずほ銀行', branchName: '新宿支店', problems: []
  });
  // 振込済みの行も含める（作り直し）
  const again = plain(ctx.buildPayroll_(apps, { U1: onb(), U2: onb() }, '2026/10/01', '2026/10/31', true));
  assert.strictEqual(again.find((x) => x.userId === 'U1').workDays, 4);
});

test('振込額：同じ日に2件あれば合計で所得税を計算する', () => {
  const [p] = plain(ctx.buildPayroll_([
    app({ pay: 6000, _row: 2, fare: 500 }), app({ pay: 6000, _row: 3, fare: 500 })
  ], { U1: onb() }, '2026/10/01', '2026/10/31'));
  assert.strictEqual(p.days.length, 1);
  assert.strictEqual(p.days[0].taxable, 12000);
  assert.strictEqual(p.tax, 79);
  assert.strictEqual(p.warnings.length, 1);
});

test('振込できない人：口座がない・給与額がない・名義の文字', () => {
  const run = (a, o) => plain(ctx.buildPayroll_([app(a)], o === undefined ? { U1: onb() } : o, '2026/10/01', '2026/10/31'))[0];
  assert.deepStrictEqual(run({ userId: '', name: '電話の人' }, {}).problems, ['「労務情報」がありません（書類が未提出か、LINE 未登録の人です）']);
  assert.match(run({ pay: '' }).problems.join('\n'), /給与額がありません/);
  assert.match(run({ fare: '電車' }).problems.join('\n'), /数字ではありません/);
  assert.match(run({}, { U1: onb({ bankCode: '' }) }).problems.join('\n'), /銀行コード/);
  assert.match(run({}, { U1: onb({ accountHolder: 'ヤマダ＆ハナコ' }) }).problems.join('\n'), /使えない文字.*&/);
  assert.match(run({}, { U1: onb({ accountHolder: 'ア'.repeat(31) }) }).problems.join('\n'), /30文字/);
  assert.match(run({ pay: 0, fare: 0 }).problems.join('\n'), /0円以下/);
});

test('WEB総振の全銀フォーマット（CSV）', () => {
  const src = plain(ctx.payrollSource_({ requesterName: 'セブンハーツ', branchCode: '003', accountNumber: '9002433' }));
  assert.deepStrictEqual(src.problems, []);
  const people = plain(ctx.buildPayroll_([
    app({ pay: 12000, fare: 1060 }),
    app({ userId: 'U2', name: '佐藤', pay: 8000, fare: 500 })
  ], { U1: onb(), U2: onb({ userId: 'U2', bankCode: '33', branchCode: '1', accountNumber: '42', accountHolder: 'サトウ タロウ' }) }, '2026/10/01', '2026/10/31'));
  const csv = ctx.zenginCsv_(src, '2026/11/25', people);
  assert.strictEqual(csv,
    '1,21,0,,ｾﾌﾞﾝﾊ-ﾂ,1125,0033,,003,,1,9002433,\r\n' +
    '2,0033,,001,,,1,0000042,ｻﾄｳ ﾀﾛｳ,8500,0,,,,,\r\n' +
    '2,0001,,021,,,1,1234567,ﾔﾏﾀﾞ ﾊﾅｺ,12981,0,,,,,\r\n' +
    '8,2,21481,\r\n' +
    '9,\r\n');
  // 項目の数（PayPay銀行の仕様：ヘッダー13・データ16・トレーラー4・エンド2）
  assert.deepStrictEqual(csv.trim().split('\r\n').map((l) => l.split(',').length), [13, 16, 16, 4, 2]);
  // Shift_JIS で1バイトになる文字だけ（半角英数字・半角カナ）
  assert.ok(/^[\x20-\x7e\r\nｦ-ﾟ]*$/.test(csv));
  // 振込元の確認
  assert.deepStrictEqual(plain(ctx.payrollSource_({ requesterName: '', branchCode: '3', accountNumber: '' })).problems, [
    '振込依頼人名を入れてください', '振込元の支店番号（3桁）を入れてください', '振込元の口座番号（7桁以内）を入れてください'
  ]);
});

test('振込日：過ぎた日・土日祝は不可', () => {
  const today = new Date(2026, 10, 2);
  assert.strictEqual(ctx.payDateProblem_('2026/11/25', today), '');
  assert.strictEqual(ctx.payDateProblem_('2026/11/02', today), '');
  assert.match(ctx.payDateProblem_('2026/11/01', today), /過ぎて/);
  assert.match(ctx.payDateProblem_('2026/11/28', today), /土日祝/);  // 土曜
  assert.match(ctx.payDateProblem_('2026/11/23', today), /土日祝/);  // 勤労感謝の日
  assert.match(ctx.payDateProblem_('', today), /選んで/);
});

test('出勤者リストの1行：所得税（丙欄）と振込総額', () => {
  const f = (o) => {
    const r = plain(ctx.rowPayFields_(Object.assign({
      actualStart: '09:00', actualEnd: '18:00', actualBreak: 1, payUnit: '時給', payRate: 1500, workStatus: '出勤', allowance: '', fare: ''
    }, o)));
    ['billRate', 'billHours', 'billAuto', 'billTransport', 'billMeal', 'billTotal'].forEach((k) => { assert.strictEqual(r[k], ''); delete r[k]; }); // 「案件一覧」の行がなければ請求は空
    return r;
  };
  // 1500×8 = 12,000 → 丙欄 79円
  assert.deepStrictEqual(f({ fare: 1060 }), { actualHours: 8, overtimeHours: 0, nightHours: 0, basePay: 12000, overtimePay: 0, nightPay: 0,
    pay: 12000, incomeTax: 79, netPay: 12000 - 79 + 1060, premium: false });
  // 手当は課税（12,500 → 98円）、交通費は非課税
  const g = (o) => { const r = f(o); return { pay: r.pay, incomeTax: r.incomeTax, netPay: r.netPay, premium: r.premium }; };
  assert.deepStrictEqual(g({ allowance: 500, fare: '1,060' }), { pay: 12000, incomeTax: 98, netPay: 12500 - 98 + 1060, premium: false });
  // 9時間：1500×9 + 1500×0.25×1 = 13,875 → 丙欄 144円、割増あり
  // 割増の内訳：基本給 1500×9 = 13,500、時間外割増 1500×25%×1 = 375
  assert.deepStrictEqual(f({ actualBreak: '' }), { actualHours: 9, overtimeHours: 1, nightHours: 0, basePay: 13500, overtimePay: 375, nightPay: 0,
    pay: 13875, incomeTax: 144, netPay: 13875 - 144, premium: true });
  // 9,800円未満は0円
  assert.strictEqual(f({ payRate: 1100 }).incomeTax, 0);
  // 給与額がない・交通費が数字でない → 空
  assert.deepStrictEqual(f({ actualEnd: '' }), { actualHours: '', overtimeHours: '', nightHours: '', basePay: '', overtimePay: '', nightPay: '',
    pay: '', incomeTax: '', netPay: '', premium: false });
  assert.strictEqual(f({ fare: '電車' }).netPay, '');
});

test('出勤者リスト：給与を書き、割増のある行の勤務時間を黄色に（振込済みの行は振り込んだ金額を残し、内訳と差額のメモを入れる）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Shift.gs', 'Jobs.gs', 'JobsApp.gs', 'Payroll.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const labels = c.COLUMNS[c.ATTEND_SHEET].map((x) => x[1]);
  const header = {};
  labels.forEach((l, i) => { header[l] = i; });
  const rec = (o) => labels.map((l) => {
    const key = c.COLUMNS[c.ATTEND_SHEET].find((x) => x[1] === l)[0];
    return o[key] === undefined ? '' : o[key];
  });
  const base = { actualStart: '09:00', actualEnd: '18:00', actualBreak: 1, payUnit: '時給', payRate: 1200, fare: 500 };
  const values = [
    rec(base),                                                           // 8時間：割増なし
    rec(Object.assign({}, base, { actualEnd: '23:00' })),                // 実働13時間・深夜1時間：黄色
    rec(Object.assign({}, base, { actualEnd: '23:00', paidOn: '2026/11/25', pay: 9600, incomeTax: 0, netPay: 10000 })) // 振込済み
  ];
  const written = {}, bg = {}, cells = {};
  const sheet = {
    getRange: (r, col, n) => ({
      setValues: (v) => { written[labels[col - 1]] = plain(v.map((x) => x[0])); },
      setValue: (v) => { cells[r + ':' + labels[col - 1]] = v; },
      getBackgrounds: () => Array.from({ length: n }, () => ['#ffffff']),
      setBackgrounds: (v) => { bg[labels[col - 1]] = plain(v.map((x) => x[0])); }
    })
  };
  vm.runInContext("Utilities = { formatDate: function () { return '12/21 12:00'; } };", c);
  c.writePayRows_(sheet, header, 2, values, false, {});
  // 2行目：9:00〜23:00（休憩1時間で実働13時間）、時間外5時間、深夜1時間 → 1200×(13 + 0.25×5 + 0.25×1) = 17,400 → 丙欄 292円
  // 振込済みの3行目：給与額・所得税・振込総額は振り込んだ額のまま、実働時間・時間外・深夜・基本給・割増は計算して入れる
  assert.deepStrictEqual(written['給与額'], [9600, 17400, 9600]);
  assert.deepStrictEqual(written['所得税（丙欄）'], [0, 292, 0]);
  assert.deepStrictEqual(written['振込総額'], [10100, 17400 - 292 + 500, 10000]);
  assert.deepStrictEqual(written['実働時間'], [8, 13, 13]);
  assert.deepStrictEqual(written['時間外（時間）'], [0, 5, 5]);
  assert.deepStrictEqual(written['深夜（時間）'], [0, 1, 1]);
  assert.deepStrictEqual(written['基本給'], [9600, 15600, 15600]);
  assert.deepStrictEqual(bg['勤務開始時間'], [null, null, null]);              // 割増の黄色は実働時間だけ（予定の時間がないので違いの色もなし）
  assert.deepStrictEqual(bg['実働時間'], [null, '#fff59d', '#fff59d']);
  // 計算し直した給与額が振り込んだ額と違うので、管理メモに差額を書く（4行目＝3行目のデータ）
  assert.strictEqual(cells['4:管理メモ'], '[12/21 12:00] 計算し直した給与額は¥17,400（振込済み¥9,600・差額＋¥7,800）');
  // 請求開始・終了時間に勤務開始・終了時間が入る（3行 × 2）
  assert.strictEqual(cells['2:請求開始時間'], '09:00');
  assert.strictEqual(cells['3:請求終了時間'], '23:00');
  assert.strictEqual(Object.keys(cells).length, 7);
});

test('1分ごとの給与の見直し：合っていない行だけ計算し直す（時刻の書式のセルは表示どおりに読む・振込済みは金額を残して内訳を入れる）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Shift.gs', 'Jobs.gs', 'JobsApp.gs', 'Payroll.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const cols = c.COLUMNS[c.ATTEND_SHEET];
  const labels = cols.map((x) => x[1]);
  const header = {};
  labels.forEach((l, i) => { header[l] = i; });
  const row = (o) => cols.map((x) => (o[x[0]] === undefined ? '' : o[x[0]]));
  // 時刻の書式のセルは、Apps Script では約19分ずれた Date で読める（表示は「22:00」）
  const shifted = (h, m) => new Date(1899, 11, 30, h, m + 18, 59);
  const grid = [
    labels,
    row({ actualStart: '9:00', actualEnd: '18:00', actualBreak: 1, payUnit: '時給', payRate: 1200, actualHours: 8, overtimeHours: 0, nightHours: 0,
      basePay: 9600, overtimePay: 0, nightPay: 0, pay: 9600, incomeTax: 0, netPay: 9600, billStart: '9:00', billEnd: '18:00' }), // 合っている
    row({ actualStart: '9:00', actualEnd: '19:00', actualBreak: 1, payUnit: '時給', payRate: 1200, actualHours: 8, pay: 9600, incomeTax: 0, netPay: 9600 }), // 勤務終了を変えたのに古いまま
    row({ actualStart: shifted(14, 0), actualEnd: shifted(22, 0), actualBreak: 1, payUnit: '時給', payRate: 1200 }), // 時刻の書式
    row({ actualStart: '9:00', actualEnd: '19:00', actualBreak: 1, payUnit: '時給', payRate: 1200, actualHours: 8, pay: 9600, paidOn: '2026/11/25' }) // 振込済み
  ];
  const display = grid.map((r) => r.map((v) => (v instanceof Date ? v.getHours() + ':00' : String(v))));
  const sheet = {
    getLastRow: () => grid.length,
    getLastColumn: () => labels.length,
    getRange: (r, col, nr, nc) => ({
      getValues: () => grid.slice(r - 1, r - 1 + (nr || 1)).map((x) => x.slice(col - 1, col - 1 + (nc || 1))),
      getDisplayValues: () => display.slice(r - 1, r - 1 + (nr || 1)).map((x) => x.slice(col - 1, col - 1 + (nc || 1))),
      setValues: (v) => v.forEach((x, i) => { grid[r - 1 + i][col - 1] = x[0]; }),
      setValue: (v) => { grid[r - 1][col - 1] = v; },
      getBackgrounds: () => Array.from({ length: nr }, () => ['#ffffff']),
      setBackgrounds: () => {}
    })
  };
  c.__sheet = sheet;
  vm.runInContext("Utilities = { formatDate: function () { return '12/21 12:00'; } };", c);
  vm.runInContext('sheet_ = function () { return __sheet; }; headerMap_ = function () { var m = {}; COLUMNS[ATTEND_SHEET].forEach(function (x, i) { m[x[1]] = i; }); return m; }; slotsById_ = function () { return {}; };', c);
  assert.strictEqual(c.syncPayRows_(), 3);
  const get = (r, key) => grid[r][labels.indexOf(cols.find((x) => x[0] === key)[1])];
  assert.strictEqual(get(2, 'actualHours'), 9);
  assert.strictEqual(get(2, 'pay'), 1200 * 9 + 300);          // 8時間を超えた1時間は25%増し
  // 14:00〜22:00（休憩1時間）：深夜なし・時間外なし → 7時間ちょうど（19分ずれて読むと深夜の割増が付いてしまう）
  assert.strictEqual(get(3, 'actualHours'), 7);
  assert.strictEqual(get(3, 'pay'), 8400);
  assert.strictEqual(get(4, 'pay'), 9600);                     // 振込済み：給与額は振り込んだ額のまま
  assert.strictEqual(get(4, 'actualHours'), 9);                // 実働時間・内訳は入れる
  assert.strictEqual(get(4, 'overtimeHours'), 1);
  assert.match(get(4, 'adminMemo'), /計算し直した給与額は¥11,100（振込済み¥9,600・差額＋¥1,500）/);
  assert.strictEqual(c.syncPayRows_(), 0);                     // 2回目は直すものがない
});

test('給与額の内訳：基本給・時間外割増・深夜割増の合計が給与額', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Shift.gs', 'Jobs.gs', 'Payroll.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const w = (o) => plain(c.workPay_(Object.assign({ actualBreak: 1, payUnit: '時給', payRate: 1200, workStatus: '出勤' }, o)));
  // 14:00〜24:00（休憩1時間）：実働9時間、時間外1時間、深夜2時間（23〜24時は両方で50%増し）
  const r = w({ actualStart: '14:00', actualEnd: '24:00' });
  assert.deepStrictEqual([r.basePay, r.overtimePay, r.nightPay, r.pay], [10800, 300, 600, 11700]);
  // 22:00〜翌7:00（休憩1時間）：実働8時間、深夜7時間
  const n = w({ actualStart: '22:00', actualEnd: '7:00' });
  assert.deepStrictEqual([n.overtimeHours, n.nightHours, n.basePay, n.overtimePay, n.nightPay, n.pay], [0, 7, 9600, 0, 2100, 11700]);
  // 日給は割増なし・欠勤は0円
  assert.deepStrictEqual((({ basePay, overtimePay, nightPay, pay }) => [basePay, overtimePay, nightPay, pay])(w({ payUnit: '日給', payRate: 10000, actualStart: '9:00', actualEnd: '23:00' })), [10000, 0, 0, 10000]);
  assert.deepStrictEqual((({ basePay, overtimePay, nightPay, pay }) => [basePay, overtimePay, nightPay, pay])(w({ workStatus: '無断欠勤', actualStart: '9:00', actualEnd: '18:00' })), [0, 0, 0, 0]);
  // いつも 基本給 + 時間外割増 + 深夜割増 = 給与額（1155円・端数あり）
  for (const [s, e] of [['8:10', '19:47'], ['13:05', '23:55'], ['21:30', '6:15']]) {
    const x = w({ actualStart: s, actualEnd: e, payRate: '1,155' });
    assert.strictEqual(x.basePay + x.overtimePay + x.nightPay, x.pay, s + '〜' + e);
  }
});

test('出勤者リストの請求：自動（実際の時間）・手入力・交通費と食費・欠勤・取消', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Shift.gs', 'Jobs.gs', 'Freee.gs', 'Payroll.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const slot = { unit: '時給', unitPrice: 1600, start: '09:00', end: '18:00', transport: 660, meal: 500, notes: '' };
  const b = (o, s) => plain(c.rowBillFields_(Object.assign({ status: '確定', workStatus: '出勤', start: '09:00', end: '18:00', actualStart: '', actualEnd: '', billManual: '' }, o), Object.assign({}, slot, s)));
  // 勤務時間が未入力 → 予定の時間（9時間。休憩を含む）
  assert.deepStrictEqual(b({}), { billRate: 1600, billHours: 9, billAuto: 14400, billTransport: 660, billMeal: 500, billTotal: 15560 });
  // 実際の時間（8:30〜18:30 = 10時間）
  assert.deepStrictEqual(b({ actualStart: '8:30', actualEnd: '18:30' }), { billRate: 1600, billHours: 10, billAuto: 16000, billTransport: 660, billMeal: 500, billTotal: 17160 });
  // 保証時間（5時間保証）
  assert.strictEqual(b({ actualStart: '9:00', actualEnd: '12:00' }, { notes: '5時間保証' }).billHours, 5);
  // 手入力があればその金額（＋交通費・食費）
  assert.deepStrictEqual(b({ billManual: '12,000' }), { billRate: 1600, billHours: 9, billAuto: 14400, billTransport: 660, billMeal: 500, billTotal: 13160 });
  // 日給
  assert.deepStrictEqual(b({}, { unit: '日給', unitPrice: 15000, meal: '支給あり' }), { billRate: 15000, billHours: '', billAuto: 15000, billTransport: 660, billMeal: 0, billTotal: 15660 });
  // 欠勤は0円（手入力ならその金額：キャンセル料）
  assert.deepStrictEqual(b({ workStatus: '無断欠勤' }), { billRate: 1600, billHours: '', billAuto: 0, billTransport: 0, billMeal: 0, billTotal: 0 });
  assert.strictEqual(b({ workStatus: '連絡欠勤', billManual: 5000 }).billTotal, 5000);
  // 手当（請求）は請求合計に足す
  assert.strictEqual(b({ billAllowance: 1000 }).billTotal, 16560);
  // 取消・「案件一覧」にない → 空
  assert.deepStrictEqual(b({ status: '取消' }), { billRate: '', billHours: '', billAuto: '', billTransport: '', billMeal: '', billTotal: '' });
  assert.deepStrictEqual(plain(c.rowBillFields_({ status: '確定' }, null)), { billRate: '', billHours: '', billAuto: '', billTransport: '', billMeal: '', billTotal: '' });
});

test('出勤者リスト：確定した人を足し、確定でなくなったら取消、また確定なら戻す', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const slots = { S1: { slotId: 'S1', caseId: 'C1', client: 'A社', title: '展示会', place: '会場', date: '2026/12/23', start: '9:00', end: '18:00', staffPay: '時給1,200円' } };
  const apps = [
    { slotId: 'S1', caseId: 'C1', userId: 'U1', name: '山田', phone: '090', status: '確定' },     // 新しく確定
    { slotId: 'S1', caseId: 'C1', userId: 'U2', name: '佐藤', status: '辞退' },                   // 確定から辞退へ
    { slotId: 'S1', caseId: 'C1', userId: '', name: '株式会社テスト', status: '確定' },           // LINE 未登録（取引先）
    { slotId: 'S1', caseId: 'C1', userId: 'U4', name: '鈴木', status: '確定' },                   // 取消からまた確定
    { slotId: 'S1', caseId: 'C1', userId: 'U5', name: '高橋', status: '応募' }                    // 応募は入れない
  ];
  const attends = [
    { _row: 2, slotId: 'S1', userId: 'U2', name: '佐藤', status: '確定' },
    { _row: 3, slotId: 'S1', userId: 'U4', name: '鈴木', status: '取消', actualStart: '9:00' },
    { _row: 4, slotId: 'S1', userId: '', name: '株式会社 テスト', status: '確定' } // 全角・半角・空白の違いは同じ人
  ];
  const ch = plain(c.attendanceChanges_(apps, attends, slots, '2026/12/21 10:00:00'));
  assert.deepStrictEqual(ch.update, [{ row: 2, fields: { status: '取消' } }, { row: 3, fields: { status: '確定' } }]);
  assert.strictEqual(ch.add.length, 1);
  assert.deepStrictEqual(ch.add[0], {
    name: '山田', phone: '090', status: '確定', client: 'A社', title: '展示会', place: '会場', date: '2026/12/23', start: '09:00', end: '18:00',
    payUnit: '時給', payRate: 1200, billStatus: '未作成', userId: 'U1', confirmedAt: '2026/12/21 10:00:00', slotId: 'S1', caseId: 'C1'
  });
  // もう一度合わせても何も変わらない
  const after = attends.map((t) => Object.assign({}, t, ch.update.filter((u) => u.row === t._row).map((u) => u.fields)[0] || {}))
    .concat(ch.add.map((r, i) => Object.assign({ _row: 5 + i }, r)));
  assert.deepStrictEqual(plain(c.attendanceChanges_(apps, after, slots, 'x')), { add: [], update: [] });
});

test('freee の請求書：数量＝人数・単価＝出勤者リストの請求額。手入力・キャンセル料・交通費（0%）・食費・手当（10%）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs', 'Freee.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const row = { client: 'A社', title: '展示会', role: 'ST', date: '2026/10/08', start: '09:00', end: '18:00', unit: '時給', unitPrice: 1600, headcount: 4, notes: '' };
  const w = (o) => Object.assign({ name: '', actualStart: '9:00', actualEnd: '18:00', billManual: null, absent: false, billHours: 9, billAuto: 14400, billTransport: 660, billMeal: 0, billAllowance: '' }, o);
  const workers = [
    w({ name: '山田' }), w({ name: '田中', billMeal: 500, billAllowance: 1000 }),
    w({ name: '佐藤', billManual: 12000 }),
    w({ name: '鈴木', billManual: 5000, absent: true, billTransport: 0 })
  ];
  const res = plain(c.invoiceRowLines_(row, workers));
  assert.deepStrictEqual(res.lines.map((l) => [l.description, l.quantity, l.unit_price, l.tax_rate]), [
    ['10/8(木) 展示会（ST） 09:00〜18:00（9時間×1600円）×2名', 2, 14400, 10],
    ['10/8(木) 展示会（ST）', 1, 12000, 10],
    ['10/8(木) 展示会（ST）（キャンセル）', 1, 5000, 10],
    ['10/8(木) 交通費×3名', 3, 660, 0],
    ['10/8(木) 食費', 1, 500, 10],
    ['10/8(木) 手当', 1, 1000, 10]
  ]);
  assert.match(res.warnings.join('\n'), /請求額（手入力）の2名/);
  // 消費税は10%の明細だけ（交通費0%）
  const [inv] = plain(c.buildInvoices_([Object.assign({ salesMonth: '2026/10', slotId: 'S', invoice: '未', _row: 2 }, row)], '2026/10', { S: workers }));
  assert.strictEqual(inv.subtotal, 28800 + 12000 + 5000 + 1980 + 500 + 1000);
  assert.strictEqual(inv.taxFree, 1980);
  assert.strictEqual(inv.tax, Math.floor((inv.subtotal - 1980) / 10));
  assert.strictEqual(plain(c.invoiceRequest_(c.buildInvoices_([Object.assign({ salesMonth: '2026/10', slotId: 'S', invoice: '未', _row: 2 }, row)], '2026/10', { S: workers })[0], 1, 2)).lines[3].tax_rate, 0);
  // パワープロジェクト：交通費は10%込み（税抜の単価・10%）
  const pp = plain(c.invoiceRowLines_(Object.assign({}, row, { client: '株式会社パワープロジェクト' }), [w({ billTransport: 1100 })]));
  assert.deepStrictEqual(pp.lines[1], { description: '10/8(木) 交通費（税込1100円）', sales_date: '2026-10-08', quantity: 1, unit: '名', unit_price: 1000, tax_rate: 10 });
  // 請求額（自動）が空の人がいれば作らない／出勤者リストに誰もいなければ請求しない
  assert.match(plain(c.invoiceRowLines_(row, [w({ name: '山田', billAuto: '' })])).problem, /請求額（自動）」が空の人がいます：山田/);
  assert.deepStrictEqual(plain(c.invoiceRowLines_(row, undefined)).lines, []);
});

test('休憩時間の「0.04」は1:00（時刻の数値が小数2桁に丸められたもの）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  assert.strictEqual(c.breakHours_('0.04'), 1);
  assert.strictEqual(c.breakHours_(0.04), 1);
  assert.strictEqual(c.breakHours_('0.02'), 0.5);
  assert.strictEqual(c.breakHours_('0.03'), 0.75);
  assert.strictEqual(c.breakHours_('0.06'), 1.5);
  assert.strictEqual(c.breakHours_(1 / 24), 1);     // 丸められていない時刻の数値
  assert.strictEqual(c.breakHours_('0.5'), 0.5);    // 時間で入れた数はそのまま
  assert.strictEqual(c.breakHours_('1'), 1);
  assert.strictEqual(c.breakCellText_('0.04', '0.04'), '1:00');
  assert.strictEqual(c.breakCellText_(0.04, '0.04'), '1:00');
  assert.strictEqual(c.breakCellText_('0.5', '0.5'), null);
  // 8:30〜17:15、休憩「0.04」→ 実働 7.75時間（以前は 8.72 時間になっていた）
  assert.strictEqual(plain(c.workPay_({ actualStart: '8:30', actualEnd: '17:15', actualBreak: '0.04', payUnit: '時給', payRate: 1240 })).actualHours, 7.75);
});

test('出勤者リスト：連絡欠勤・無断欠勤は取消（勤務ステータスを戻せば確定）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const apps = [{ slotId: 'S1', userId: 'U1', status: '確定' }, { slotId: 'S1', userId: 'U2', status: '確定' }, { slotId: 'S1', userId: 'U3', status: '確定' }];
  const attends = [
    { _row: 2, slotId: 'S1', userId: 'U1', status: '確定', workStatus: '無断欠勤' },
    { _row: 3, slotId: 'S1', userId: 'U2', status: '確定', workStatus: '連絡欠勤' },
    { _row: 4, slotId: 'S1', userId: 'U3', status: '取消', workStatus: '出勤' } // 欠勤を「出勤」に直した
  ];
  assert.deepStrictEqual(plain(c.attendanceChanges_(apps, attends, {}, 'x')).update,
    [{ row: 2, fields: { status: '取消' } }, { row: 3, fields: { status: '取消' } }, { row: 4, fields: { status: '確定' } }]);
});

test('取引先は同じ枠に何人でも出勤者リストに入る（何人目かで行を対応させる）', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const p = { slotId: 'S1', userId: '', name: 'ＦＩＦＴＹ株式会社', status: '確定' };
  // 1人目はもう出勤者リストにある → 2人目だけ足す
  const attends = [{ _row: 2, slotId: 'S1', userId: '', name: 'ＦＩＦＴＹ株式会社', status: '確定' }];
  const ch = plain(c.attendanceChanges_([p, Object.assign({}, p)], attends, {}, 'x'));
  assert.strictEqual(ch.add.length, 1);
  assert.deepStrictEqual(ch.update, []);
  // 2人目を辞退にすると、出勤者リストの2行目が取消になる
  const two = attends.concat([{ _row: 3, slotId: 'S1', userId: '', name: 'ＦＩＦＴＹ株式会社', status: '確定' }]);
  assert.deepStrictEqual(plain(c.attendanceChanges_([p, Object.assign({}, p, { status: '辞退' })], two, {}, 'x')),
    { add: [], update: [{ row: 3, fields: { status: '取消' } }] });
});

test('出勤者リスト：同じ人・同じ枠が二重に入った行は、勤務の入力がなければ取消', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  c.Utilities = { formatDate: () => '12/23 17:42' };
  const apps = [{ slotId: 'S1', userId: 'U1', status: '確定' }, { slotId: 'S2', userId: 'U1', status: '確定' }];
  const attends = [
    { _row: 2, slotId: 'S1', userId: 'U1', status: '確定', adminMemo: '' },
    { _row: 3, slotId: 'S1', userId: 'U1', status: '確定', adminMemo: '' },                  // 二重 → 取消
    { _row: 4, slotId: 'S2', userId: 'U1', status: '確定' },
    { _row: 5, slotId: 'S2', userId: 'U1', status: '確定', actualStart: '9:00' }            // 入力あり → さわらない
  ];
  const ch = plain(c.attendanceChanges_(apps, attends, {}, 'x'));
  assert.deepStrictEqual(ch.add, []);
  assert.strictEqual(ch.update.length, 1);
  assert.strictEqual(ch.update[0].row, 3);
  assert.strictEqual(ch.update[0].fields.status, '取消');
  assert.match(ch.update[0].fields.adminMemo, /二重/);
  // 取消にした後は何もしない
  attends[1].status = '取消';
  assert.deepStrictEqual(plain(c.attendanceChanges_(apps, attends, {}, 'x')), { add: [], update: [] });
});

test('出勤者リストのフリガナ：空の行だけ「スタッフ登録」から入れる', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  assert.strictEqual(c.regKana_({ lastNameKana: 'ヤマダ', firstNameKana: 'タロウ' }), 'ヤマダ タロウ');
  const by = { U1: 'ヤマダ タロウ', U2: 'サトウ ハナコ' };
  assert.deepStrictEqual(plain(c.attendKanaValues_(['U1', '', 'U2', 'U9'], ['', '', 'テガキ', ''], by)),
    [['ヤマダ タロウ'], [''], ['テガキ'], ['']]); // 手で入れたフリガナ・取引先の行はそのまま
  assert.strictEqual(c.attendKanaValues_(['U1'], ['ヤマダ タロウ'], by), null);
  const labels = plain(c.COLUMNS[c.ATTEND_SHEET]).map((x) => x[1]);
  assert.strictEqual(labels.indexOf('フリガナ'), labels.indexOf('氏名') + 1);
});

test('請求開始・終了時間：勤務開始・終了時間を入れる。手で変えた請求の時間はそのまま', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const f = (app, olds) => plain(c.billTimeFills_(Object.assign({ actualStart: '', actualEnd: '', billStart: '', billEnd: '' }, app), olds));
  assert.deepStrictEqual(f({ actualStart: '9:00', actualEnd: '18:00' }), { billStart: '09:00', billEnd: '18:00' }); // 空欄に入れる
  assert.deepStrictEqual(f({ actualStart: '9:00', billStart: '09:00' }), {});                                      // 入っている
  assert.deepStrictEqual(f({ actualStart: '9:30', billStart: '9:00' }), {});                                       // 手で変えたもの（編集でない）はそのまま
  // 勤務開始時間を 9:00 → 9:30 に編集：請求開始時間が 9:00（合わせていた）なら 9:30 に
  assert.deepStrictEqual(f({ actualStart: '9:30', billStart: '9:00' }, { actualStart: 0.375 }), { billStart: '09:30' });
  assert.deepStrictEqual(f({ actualStart: '9:30', billStart: '9:00' }, { actualStart: '9:00' }), { billStart: '09:30' });
  // 請求開始時間を手で 10:00 にしていれば、勤務の時間を変えてもそのまま
  assert.deepStrictEqual(f({ actualStart: '9:30', billStart: '10:00' }, { actualStart: '9:00' }), {});
  // 勤務の時間を消したら、合わせていた請求の時間も消す
  assert.deepStrictEqual(f({ actualStart: '', billStart: '09:00' }, { actualStart: '9:00' }), { billStart: '' });
  assert.strictEqual(c.cellTimeText_('0.75'), '18:00');
});

test('終了報告：開始・終了・休憩を読み、空欄か前の報告のままの列だけ入れる', () => {
  const c = vm.createContext({});
  for (const f of ['Options.gs', 'Validation.gs', 'Line.gs', 'Sheet.gs', 'Interview.gs', 'Jobs.gs', 'JobsApp.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', f), 'utf8'), c, { filename: f });
  }
  const p = (t) => plain(c.parseWorkReport_(t));
  assert.deepStrictEqual(p('開始 9:00\n終了 18:00\n休憩 1時間'), { actualStart: '09:00', actualEnd: '18:00', actualBreak: '1:00' });
  assert.deepStrictEqual(p('9時〜18時半 休憩45分'), { actualStart: '09:00', actualEnd: '18:30', actualBreak: '0:45' });
  assert.deepStrictEqual(p('出勤9:00 退勤17:30 休憩なし'), { actualStart: '09:00', actualEnd: '17:30', actualBreak: '0:00' });
  assert.deepStrictEqual(p('開始９：００\n終了１７：００\n休憩１：００'), { actualStart: '09:00', actualEnd: '17:00', actualBreak: '1:00' });
  assert.deepStrictEqual(p('お疲れ様です。9:30から18:00まで、休憩1時間30分でした'), { actualStart: '09:30', actualEnd: '18:00', actualBreak: '1:30' });
  assert.deepStrictEqual(p('お疲れ様でした！'), {});
  const f = (app, text, old) => plain(c.workReportFills_(Object.assign({ actualStart: '', actualEnd: '', actualBreak: '' }, app), text, old));
  assert.deepStrictEqual(f({}, '開始 9:00 終了 18:00 休憩 1時間'), { actualStart: '09:00', actualEnd: '18:00', actualBreak: '1:00' });
  assert.deepStrictEqual(f({ actualEnd: '18:30' }, '開始 9:00 終了 18:00'), { actualStart: '09:00' }); // 手で入れた終了はそのまま
  // 続けて訂正：「終了 18:30でした」→ 前の報告のまま（18:00）なら直す
  assert.deepStrictEqual(f({ actualStart: '09:00', actualEnd: '18:00', actualBreak: '1:00' }, 'すみません、終了 18:30でした', '開始 9:00 終了 18:00 休憩 1時間'), { actualEnd: '18:30' });
  assert.deepStrictEqual(f({ actualStart: '09:00', actualEnd: '18:00', actualBreak: '1:00' }, '終了 18:30', '開始 9:00 終了 18:00 休憩 1時間'), { actualEnd: '18:30' });
  // 予定と違う時間
  assert.strictEqual(c.timeDiffers_('9:30', '09:00'), true);
  assert.strictEqual(c.timeDiffers_('9:00', '09:00'), false);
  assert.strictEqual(c.timeDiffers_('', '09:00'), false);
});
