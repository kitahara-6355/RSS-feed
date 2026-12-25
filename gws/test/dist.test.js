// 本番に送り込む版（gws/dist/Code.gs）のテスト。run.test.js が見ているのは分割ファイルで、本番の版ではない。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { loadGas } = require('./gas-mock');

const DIST = path.join(__dirname, '..', 'dist');
const DAY = 24 * 3600 * 1000;
const FEED_JA = 'https://ja.example/rss';
const FEED_EN = 'https://en.example/rss';
const FEED_YT = 'https://www.youtube.com/feeds/videos.xml?channel_id=UCaaaaaaaaaaaaaaaaaaaaaa';

function rss(items) {
  return '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>' + items.map((i) =>
    `<item><title>${i.title}</title><link>${i.link}</link><description>${i.desc || ''}</description>` +
    `<pubDate>${new Date(Date.now() - (i.days || 1) * DAY).toUTCString()}</pubDate></item>`).join('') + '</channel></rss>';
}

const JA = rss([
  { title: '生成AIの使い方をまとめた', link: 'https://ja.example/1' },
  { title: '散歩の記録', link: 'https://ja.example/2' }
]);
const EN = rss([{ title: 'OpenAI ships a new model', link: 'https://en.example/1', desc: 'A short note.' }]);

function start(fetchMap) {
  const g = loadGas(DIST, { fetchMap: fetchMap || { [FEED_JA]: JA, [FEED_EN]: EN } });
  g.RECOMMENDED_FEEDS.length = 0;
  g.SEED_PRESETS['テスト'] = {
    feeds: [['日本語の媒体', FEED_JA, 'AI'], ['英語の媒体', FEED_EN, 'AI'], ['動画', FEED_YT, 'YouTube']],
    keywords: [['生成AI', 5]],
    origin: 'テスト'
  };
  g.setup();
  g.registerUser({ name: '本人', preset: 'テスト' });
  g.book = g.__books.copy1.sheets;
  g.rows = () => {
    const [head, ...rows] = g.book['記事'].data();
    return rows.filter((r) => r[0]).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  };
  g.view = (v) => JSON.parse(JSON.stringify(g.apiArticles('本人', v)));
  return g;
}

test('毎朝の処理で、台帳のブックに記事が入り、朝のメールが1通出る', () => {
  const g = start();
  g.runFetchAll();
  assert.strictEqual(g.rows().length, 3);
  assert.strictEqual(g.__mails.length, 1);
  assert.match(g.__mails[0].body, /生成AIの使い方/);
  g.runFetchAll();
  assert.strictEqual(g.rows().length, 3, '2回目は重複しない');
});

test('英語の記事は日本語に訳し、原題を残す', () => {
  const g = start();
  g.runFetchAll();
  const en = g.rows().find((r) => r['URL'] === 'https://en.example/1');
  assert.strictEqual(en['タイトル'], '訳:OpenAI ships a new model');
  assert.strictEqual(en['原題'], 'OpenAI ships a new model');
});

test('YouTube のフィードは取りに行かない', () => {
  const g = start();
  g.runFetchAll();
  assert.ok(!g.__fetched.includes(FEED_YT));
});

test('ミュートにした媒体は取りに行かず、ふつうに戻すと再開する', () => {
  const g = start();
  g.runFetchAll();
  const count = () => g.__fetched.filter((u) => u === FEED_JA).length;
  g.apiSetMedia('本人', '日本語の媒体', 'ミュート');
  const before = count();
  g.runFetchAll();
  assert.strictEqual(count(), before);
  g.apiSetMedia('本人', '日本語の媒体', 'ふつう');
  g.runFetchAll();
  assert.strictEqual(count(), before + 1);
});

test('3回続けて失敗したフィードは止まる', () => {
  const g = start({ [FEED_JA]: JA });
  g.runFetchAll(); g.runFetchAll(); g.runFetchAll();
  const row = g.book['フィード'].data().find((r) => r[2] === FEED_EN);
  assert.strictEqual(row[0], false);
});

test('自動実行は、毎朝の取得と毎週の学習が1つずつ', () => {
  const g = start();
  g.installTriggers();
  assert.deepStrictEqual(g.__triggers.map((t) => t.getHandlerFunction()).sort(), ['runFetchAll', 'runLearnAll']);
});

test('まとめて仕分けると、新着から消えて「あとで」に入る', () => {
  const g = start();
  g.runFetchAll();
  const items = g.view('new').items;
  assert.strictEqual(items.length, 3);
  const [a, b] = items;
  const failed = g.apiTriageBatch('本人', [
    { row: a.row, id: a.id, status: 'あとで読む' },
    { row: b.row, id: b.id, status: '興味なし', interest: 1 }
  ]);
  assert.strictEqual(failed.length, 0);
  assert.strictEqual(g.view('new').items.length, 1);
  assert.deepStrictEqual(g.view('later').items.map((i) => i.id), [a.id]);
  assert.strictEqual(g.rows().find((r) => r.ID === b.id)['興味度'], 1);
});

test('「読めない」を2回押した媒体は🔒になり、興味度は変わらない', () => {
  const g = start({ [FEED_JA]: rss([1, 2, 3].map((n) => ({ title: '記事その' + n, link: 'https://ja.example/' + n }))) });
  g.runFetchAll();
  const items = g.view('new').items;
  items.slice(0, 2).forEach((i) => g.apiMarkLock('本人', i.row, i.id, '読めない'));
  assert.ok(g.view('new').items.every((i) => i.locked));
  assert.ok(g.rows().every((r) => !r['興味度']));
});

test('台帳の1冊が開けなくても、ほかの人の分は動き、ログに残る', () => {
  const g = start();
  g.registerUser({ name: '別の人', preset: 'テスト' });
  delete g.__books.copy1;
  g.runFetchAll();
  assert.strictEqual(g.__books.copy2.sheets['記事'].getLastRow(), 4);
  assert.strictEqual(g.__sheets['ログ'].data().at(-1)[2], '一部エラー');
});
