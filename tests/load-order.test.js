// gas/ のファイルを、どの順番で読み込んでもエラーにならないことを確かめる: npm test
// Apps Script は全ファイルの一番外側のコードを順番に実行する。GitHub からの自動反映（clasp）ではファイル名の順になり、
// 1つでもエラーになると、メニュー・自動処理・LINE の返信など、すべての関数が動かなくなる。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.join(__dirname, '..', 'gas');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.gs')).sort();

function load(order) {
  const c = vm.createContext({});
  for (const f of order) vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), c, { filename: f });
  return c;
}

test('ファイル名の順（GitHub からの自動反映と同じ）で読み込める', () => {
  const c = load(files);
  assert.strictEqual(typeof c.onOpen, 'function');
  assert.strictEqual(typeof c.runScheduler, 'function');
  assert.strictEqual(typeof c.doPost, 'function');
});

test('逆の順でも読み込める', () => {
  load(files.slice().reverse());
});
