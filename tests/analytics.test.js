// 採用分析（gas/Analytics.gs）の計算を Node で検証する: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', 'Analytics.gs'), 'utf8'), ctx, { filename: 'Analytics.gs' });
const plain = (x) => JSON.parse(JSON.stringify(x));
const hash = (s) => 'h(' + s + ')';

const HEAD = ['応募ID', '応募者名', 'ふりがな', '生年月日', '年齢', '住所', '電話番号', 'メールアドレス', '性別', '応募経路', '応募媒体',
  '応募日時', '応募求人ID', '応募勤務地', '職種名', 'キャッチフレーズ', '対応状況', '不合格・辞退理由', '面接日時'];
const row = (o) => HEAD.map((h) => o[h] || '');

test('CSV → 記録：個人情報は残さず、照合キーは記号にする', () => {
  const recs = plain(ctx.anIndeedRecords_([HEAD, row({
    '応募ID': '100', '応募者名': '山田 太郎', 'ふりがな': 'やまだ たろう', '年齢': '23', '住所': '大阪府大阪市住吉区長居3-6-20ハイツ5E　（国：日本）',
    '電話番号': "'+819012345678", 'メールアドレス': 'a@example.com', '性別': '男性', '応募経路': 'WEB', '応募媒体': 'Indeed PLUS連携サービス',
    '応募日時': '2026/12/20 23:15:02', '応募求人ID': '14164372', '職種名': 'イベント運営スタッフ', '対応状況': '書類送付依頼'
  })], hash, '2026/12/22 01:00'));
  assert.strictEqual(recs.length, 1);
  const r = recs[0];
  assert.strictEqual(r.phoneKey, 'h(tel:09012345678)');
  assert.strictEqual(r.kanaKey, 'h(kana:ヤマダタロウ)');
  assert.strictEqual(r.pref, '大阪府');
  assert.strictEqual(r.city, '大阪市');
  assert.strictEqual(r.ageBand, '20〜24歳');
  assert.strictEqual(r.appliedAt, '2026/12/20 23:15');
  const text = JSON.stringify(r);
  for (const pii of ['山田', 'やまだ', '09012345678', 'a@example.com', '長居', '3-6-20']) {
    assert.ok(!text.replace(/h\([^)]*\)/g, '').includes(pii), pii + ' が残っている');
  }
  assert.throws(() => ctx.anIndeedRecords_([['氏名'], ['x']], hash), /Indeed/);
});

test('住所・年齢層・電話番号の整え方', () => {
  assert.deepStrictEqual(plain(ctx.anPlace_('大阪府 堺市 堺区　（国：日本）')), ['大阪府', '堺市']);
  assert.deepStrictEqual(plain(ctx.anPlace_('東京都新宿区西新宿1')), ['東京都', '新宿区']);
  assert.deepStrictEqual(plain(ctx.anPlace_('兵庫県川辺郡猪名川町1')), ['兵庫県', '川辺郡猪名川町']);
  assert.deepStrictEqual(plain(ctx.anPlace_('')), ['不明', '']);
  assert.strictEqual(ctx.anAgeBand_('19'), '10代');
  assert.strictEqual(ctx.anAgeBand_('45歳'), '40代');
  assert.strictEqual(ctx.anAgeBand_(''), '不明');
  assert.strictEqual(ctx.anPhoneDigits_('090-1234-5678'), '09012345678');
  assert.strictEqual(ctx.anPhoneDigits_('１２３'), '');
  assert.strictEqual(ctx.anWeek_('2026/12/20 23:15'), '2026/12/14'); // 日曜 → その週の月曜
  assert.strictEqual(ctx.anDaysBetween_('2026/12/20 23:15', '2026/12/22 01:00'), 2);
});

test('同じ応募IDは新しい取込で上書きし、応募日時の順に並べる', () => {
  const m = plain(ctx.anMergeIndeed_(
    [{ appId: '1', appliedAt: '2026/10/02 10:00', indeedStatus: '未対応' }, { appId: '2', appliedAt: '2026/10/01 10:00', indeedStatus: '未対応' }],
    [{ appId: '1', appliedAt: '2026/10/02 10:00', indeedStatus: '書類送付依頼' }]));
  assert.deepStrictEqual(m.map((r) => r.appId + r.indeedStatus), ['2未対応', '1書類送付依頼']);
});

function indeedRec(o) {
  return Object.assign({ appId: '1', appliedAt: '2026/11/01 10:00', media: 'Indeed PLUS連携サービス', jobId: '9', jobTitle: '運営', catchCopy: '',
    gender: '男性', ageBand: '20〜24歳', pref: '大阪府', city: '大阪市', indeedStatus: '書類送付依頼', reason: '', interviewAt: '', phoneKey: '', kanaKey: '' }, o);
}
function reg(o) {
  return Object.assign({ regId: 'R-1', phoneKey: '', kanaKey: '', status: '仮登録', registeredAt: '2026/11/02 09:00', offerSentAt: '', interviewAt: '',
    activeNotifiedAt: '', referral: 'Indeed', gender: '男性', age: 22, pref: '', city: '', blocked: false }, o);
}

test('電話番号で照合し、段階と結果を決める', () => {
  const rows = plain(ctx.anBuildApplicants_(
    [indeedRec({ appId: '1', phoneKey: 'P1' }), indeedRec({ appId: '2', indeedStatus: '書類不合格', reason: '条件が合わなかった' }),
      indeedRec({ appId: '3', indeedStatus: '書類送付依頼' })],
    [reg({ regId: 'R-1', phoneKey: 'P1', status: '稼働可', interviewAt: '2026/11/05 15:00' }), reg({ regId: 'R-2', registeredAt: '2026/12/01 10:00', referral: '知人の紹介' })],
    { 'R-1': { work: 2, absent: 1, first: '2026/11/20' } }));
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  const a = by['I-1'];
  assert.strictEqual(a.match, '電話番号');
  assert.strictEqual(a.regId, 'R-1');
  assert.strictEqual(a.stageName, '初勤務');
  assert.strictEqual(a.result, '勤務あり');
  assert.deepStrictEqual([a.f1, a.f2, a.f3, a.f6, a.f9], [1, 1, 1, 1, 1]);
  assert.strictEqual(a.dReg, 1);
  assert.strictEqual(a.dWork, 19);
  assert.strictEqual(a.workCount, 2);
  assert.strictEqual(by['I-2'].result, '書類不合格');
  assert.strictEqual(by['I-2'].f2, 0);
  assert.strictEqual(by['I-3'].stageName, 'LINE案内');
  assert.strictEqual(by['I-3'].result, 'LINE未登録');
  assert.strictEqual(by['I-3'].f3, 0);
  // CSV にいない LINE 登録者は「LINE直接」として数える
  assert.strictEqual(by['R-2'].route, 'LINE直接');
  assert.strictEqual(by['R-2'].match, 'LINEのみ');
  assert.strictEqual(by['R-2'].f3, 1);
  assert.strictEqual(by['R-2'].month, '2026/12');
});

test('ふりがなの照合は登録者に同じふりがながいないときだけ。何度も応募した人は登録前の一番新しい応募に結びつける', () => {
  const rows = plain(ctx.anBuildApplicants_(
    [indeedRec({ appId: '1', kanaKey: 'K1', appliedAt: '2026/10/01 10:00' }), indeedRec({ appId: '2', kanaKey: 'K1', appliedAt: '2026/10/20 10:00' }),
      indeedRec({ appId: '3', kanaKey: 'K1', appliedAt: '2026/12/20 10:00' }), indeedRec({ appId: '4', kanaKey: 'K2' })],
    [reg({ regId: 'R-1', kanaKey: 'K1', registeredAt: '2026/10/21 10:00' }), reg({ regId: 'R-2', kanaKey: 'K2' }), reg({ regId: 'R-3', kanaKey: 'K2' })], {}));
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.strictEqual(by['I-2'].regId, 'R-1');
  assert.strictEqual(by['I-2'].match, 'ふりがな');
  assert.strictEqual(by['I-1'].regId, '');
  assert.strictEqual(by['I-3'].regId, '');
  assert.strictEqual(by['I-4'].regId, '');
  assert.ok(by['R-2'] && by['R-3']);
  assert.ok(!by['R-1']); // 照合できた人は二重に数えない
});

test('ステータスと日時から段階を決める', () => {
  const one = (g) => plain(ctx.anBuildApplicants_([], [reg(g)], {}))[0];
  assert.strictEqual(one({ status: '面接日程調整中' }).stageName, '書類通過');
  assert.strictEqual(one({ status: '選考辞退', interviewAt: '2026/11/03 10:00' }).stageName, '面接確定');
  assert.strictEqual(one({ status: '選考辞退', interviewAt: '2026/11/03 10:00' }).result, '辞退');
  assert.strictEqual(one({ status: '不採用' }).stageName, '面接実施');
  assert.strictEqual(one({ status: '書類提出済' }).result, '採用（書類手続中）');
  assert.strictEqual(one({ status: '退会', activeNotifiedAt: '2026/11/10 10:00' }).stageName, '稼働可');
});

test('出勤者リスト：確定・今日以前・欠勤以外を勤務として数える', () => {
  const s = plain(ctx.anAttendStats_([
    { userId: 'U1', status: '確定', date: '2026/11/20', workStatus: '出勤' },
    { userId: 'U1', status: '確定', date: '2026/11/10', workStatus: '' },
    { userId: 'U1', status: '確定', date: '2026/11/15', workStatus: '無断欠勤' },
    { userId: 'U1', status: '取消', date: '2026/11/01', workStatus: '' },
    { userId: 'U1', status: '確定', date: '2026/12/30', workStatus: '' },
    { userId: '', status: '確定', date: '2026/11/20', workStatus: '出勤' }
  ], '2026/12/21'));
  assert.deepStrictEqual(s, { U1: { work: 2, absent: 1, first: '2026/11/10' } });
});

test('集計表と履歴の差分', () => {
  const rows = [{ route: 'Indeed', f1: 1, f3: 1, f6: 1, f7: 1, f9: 0 }, { route: 'Indeed', f1: 1, f3: 0, f6: 0, f7: 0, f9: 0 }, { route: 'LINE直接', f1: 1, f3: 1, f6: 0, f7: 0, f9: 0 }];
  const t = plain(ctx.anCrossTable_(rows, (r) => r.route));
  assert.deepStrictEqual(t[0], ['Indeed', 2, 1, 1, 1, 0, 0.5, 0.5, 0.5, 0]);
  const ch = plain(ctx.anHistoryChanges_({ A: '仮登録|LINE登録|選考中' },
    [{ id: 'A', status: '仮登録', stageName: 'LINE登録', result: '選考中' }, { id: 'B', status: '採用', stageName: '採用', result: '採用（書類手続中）' }], 'T'));
  assert.deepStrictEqual(ch, [['T', 'B', '採用', '採用', '採用（書類手続中）']]);
  assert.strictEqual(ctx.anColLetter_(27), 'AA');
  assert.strictEqual(ctx.anApplicantCol_('id'), 'A');
});

test('応募者シートの列に個人情報の項目がない', () => {
  const labels = plain(ctx.AN_APPLICANT_COLUMNS).map((c) => c[1]).concat(plain(ctx.AN_INDEED_COLUMNS).map((c) => c[1]));
  for (const bad of ['氏名', 'ふりがな', '電話番号', 'メールアドレス', '生年月日', '住所', 'LINEユーザーID', '郵便番号']) {
    assert.ok(!labels.includes(bad), bad);
  }
});
