import { removeReviewUrls } from '../scripts/review-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { removeUrls, convertEntry, main as scrapeHanpe } from '../scrapers/hanpe.js';

const mergeSource = readFileSync(new URL('../scripts/merge.js', import.meta.url), 'utf8');
const context = vm.createContext({ removeReviewUrls });
vm.runInContext(mergeSource.slice(mergeSource.indexOf('function convertCuratorData('), mergeSource.indexOf('\nfunction normalizeAppId(')), context);

const cases = [
    ['한글 패치 - ExampleTranslators', '한글 패치 - ExampleTranslators'],
    ['한글 패치 - ExampleTeamss', '한글 패치 - ExampleTeamss'],
    ['설치 안내 (https://example.com/patch)', '설치 안내'],
    ['https://example.com/patch(설치 설명)', '(설치 설명)'],
    ['https://example.com/patch,제작자: 번역팀', ',제작자: 번역팀'],
    ['한글 패치 HTTPS://example.com/patch', '한글 패치'],
    ['한글 패치 https://example.com/wiki/Patch_(game)', '한글 패치'],
    ['한글 패치 https://example.com/(사이트 폐쇄)', '한글 패치 (사이트 폐쇄)'],
    ['한글 패치 [HTTPS://example.com/patch]', '한글 패치'],
    ['한글 패치 WWW.example.com/patch', '한글 패치'],
];

for (const [input, expected] of cases) {
    test(`hanpe text: ${input}`, () => assert.equal(removeUrls(input), expected));
    test(`merged review: ${input}`, () => assert.equal(context.extractDescriptionFromReview(input), expected));
}

test('hanpe preserves HTML anchor text and decodes entities', () => {
    assert.equal(removeUrls('<a href="https://example.com" target="_blank">번역 그룹</a> 제작 &amp; 검수'), '번역 그룹 제작 & 검수');
});

test('hanpe preserves literal angle-bracket labels and separates HTML lines', () => {
    assert.equal(removeUrls('<DLC> 타이탄퀘스트<TitanQuest><br>제작자'), '<DLC> 타이탄퀘스트<TitanQuest> 제작자');
});

test('hanpe keeps patch identities and support while cleaning descriptions', () => {
    const input = { appid: 42, patches: [{ support: 'official', url: 'https://example.com/patch', comment: '<a href="https://example.com">ExampleTranslators</a>' }] };
    const result = convertEntry(input);
    assert.equal(result.patch_type, 'official');
    assert.equal(result.patch_links.length, 1);
    assert.deepEqual(result.patch_descriptions, ['ExampleTranslators']);
    assert.deepEqual(result.patch_links, convertEntry({ ...input, patches: [{ ...input.patches[0], comment: 'ExampleTranslators' }] }).patch_links);
});

function setupHanpe(t, results, cache, modified = 'old') {
    const writes = [];
    t.mock.method(console, 'log', () => {});
    t.mock.method(fs, 'mkdir', async () => {});
    t.mock.method(fs, 'readFile', async file => {
        if (file.endsWith('version.json')) return JSON.stringify({ hanpe_last_modified: modified, total: 10 });
        if (cache === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return JSON.stringify(cache);
    });
    t.mock.method(fs, 'writeFile', async (file, data) => writes.push(JSON.parse(data)));
    t.mock.method(globalThis, 'fetch', async () => Response.json({ last_modified: 'new', results }));
    return writes;
}

const hanpeGame = { appid: 42, name: 'Game', url: 'https://hanpe.net/app/42', patches: [{ support: 'official' }] };

test('hanpe rejects incomplete or duplicate records before updating either file', async t => {
    const results = [hanpeGame];
    const writes = setupHanpe(t, results);
    for (const invalid of [{ appid: null }, { appid: [43] }, { appid: '42' }, { appid: 43, patches: [] },
        { appid: 43, patches: [{ support: 'unknown' }] }]) {
        results[1] = { ...hanpeGame, ...invalid };
        await assert.rejects(scrapeHanpe(), /[Hh]anpe/);
    }
    assert.deepEqual(writes, []);
});

test('hanpe repairs missing data even when the version matches', async t => {
    const writes = setupHanpe(t, [hanpeGame], undefined, 'new');
    await scrapeHanpe();
    assert.deepEqual(writes[0], [convertEntry(hanpeGame)]);
    assert.deepEqual(writes[1], { hanpe_last_modified: 'new', total: 10 });
});

test('hanpe repairs wrong app IDs even if the version and count match', async t => {
    const writes = setupHanpe(t, [hanpeGame], [{ app_id: '9' }], 'new');
    await scrapeHanpe();
    assert.deepEqual(writes[0], [convertEntry(hanpeGame)]);
});

test('hanpe skips an intact snapshot when the version matches', async t => {
    const writes = setupHanpe(t, [hanpeGame], [convertEntry(hanpeGame)], 'new');
    await scrapeHanpe();
    assert.deepEqual(writes, []);
});

test('legacy curator URL detection accepts uppercase schemes', () => {
    const [result] = context.convertCuratorData({ games: [{ appid: '42', review: '한글 패치 HTTPS://example.com/patch' }] }, 'quasarplay');
    assert.equal(result.patch_type, 'user');
    assert.equal(result.patch_descriptions[0], '한글 패치');
});

test('curator snapshots do not retain unprocessed review text', () => {
    for (const source of ['quasarplay', 'quasarzone']) {
        const data = JSON.parse(readFileSync(new URL(`../data/${source}.json`, import.meta.url), 'utf8'));
        assert.ok(data.games.every(game => !Object.hasOwn(game, 'review_raw')));
    }
});

function runCuratorTest(body) {
    const script = `
import json, runpy, sys
import requests

scope = runpy.run_path('scrapers/steam_curator_dump.py', run_name='curator_test')
dumper = scope['SteamCuratorDumper'](42788178, verbose=False, delay=0)
${body}
dumper.session.close()
`;
    const result = spawnSync('python', ['-B', '-c', script], {
        cwd: new URL('..', import.meta.url), input: JSON.stringify(cases), encoding: 'utf8',
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
    });
    assert.equal(result.status, 0, result.stderr);
}

test('Python curator dependencies parse HTML and preserve review descriptions', () => {
    runCuratorTest(`
cases = json.loads(sys.stdin.read())
for raw, expected in cases:
    actual, has_url, count = scope['sanitize_review_text'](raw)
    assert actual == expected, (raw, actual, expected)
    assert has_url == ('https://' in raw.lower() or 'www.' in raw.lower()), (raw, has_url)
    assert count == int(has_url), (raw, count)

for kind in ('recommended', 'not_recommended', 'informational'):
    html = f'''<div class="recommendation {kind}">
      <a href="/app/1348700/?snr=1">Spice&amp;Wolf VR2</a>
      <a href="/app/1348700/">Duplicate link</a>
      <div class="recommendation_desc">한글 패치 &amp; 검수<br>번역팀 https://example.com/patch</div>
    </div>'''
    response = requests.Response()
    response.status_code = 200
    response._content = json.dumps({'results_html': html}, ensure_ascii=False).encode('utf-8')
    reviews = dumper._parse_reviews_html(response.json()['results_html'])
    assert reviews == [{
        'appid': '1348700',
        'url': 'https://store.steampowered.com/app/1348700/',
        'curator_url': 'https://store.steampowered.com/app/1348700/?curator_clanid=42788178',
        'review': '한글 패치 & 검수\\n번역팀',
        'review_has_url': True,
        'review_url_count': 1,
        'type': kind,
    }], reviews
assert dumper._parse_reviews_html('<div>No reviews</div>') == []
`);
});

test('Steam uses the first results page for counts and only requests each page once', () => {
    runCuratorTest(`
base = 'https://store.steampowered.com/curator/42788178/'
requests_made = []
def get(url, params=None, **kwargs):
    response = requests.Response()
    response.status_code = 200
    response.encoding = 'utf-8'
    if url == base:
        requests_made.append('info')
        response._content = '<h2 class="pageheader curator_name"><a>퀘이사플레이</a></h2>'.encode()
        return response
    assert url == base + 'ajaxgetfilteredrecommendations/'
    assert params['count'] == '100' and params['sort'] == 'recent'
    start = int(params['start'])
    requests_made.append(start)
    html = ''.join(f'''<div class="recommendation">
        <a data-ds-appid="{i}" href="/app/{i}/game/?ref=1">game</a>
        <span class="color_informational">Information</span>
        <div class="recommendation_desc">한글 패치 {i}</div></div>'''
        for i in range(start + 1, min(start + 100, 101) + 1))
    response._content = json.dumps(dict(success=1, total_count=101, start=str(start),
                                        pagesize='100', results_html=html)).encode()
    return response

dumper.session.get = get
info = dumper.get_curator_info()
assert info['curator_name'] == '퀘이사플레이', info
progress = []
games = dumper.fetch_reviews(lambda n, total: progress.append((n, total)))
assert requests_made == ['info', 0, 100], requests_made
assert progress == [(100, 101), (101, 101)], progress
assert [g['appid'] for g in games] == list(map(str, range(1, 102)))
assert all(g['type'] == 'informational' for g in games)
assert games[-1]['review'] == '한글 패치 101'
`);
});

test('Steam rejects inconsistent pages, duplicate games and broken review markup', () => {
    runCuratorTest(`
def page(start, appid, **extra):
    html = f'''<div class="recommendation">
        <a data-ds-appid="{appid}" href="/app/{appid}/">game</a>
        <div class="discount_final_price">₩ 15,000</div>
        <div class="recommendation_desc">한글 패치</div></div>'''
    return dict(success=1, total_count=2, start=str(start), pagesize='1', results_html=html) | extra

dumper.batch_size = 1
dumper._fetch_filtered = lambda start, count: page(start, start + 1)
assert [g['appid'] for g in dumper.fetch_reviews()] == ['1', '2']
html = page(1, 2)['results_html']
for invalid in [
    page(1, 2, success=0), page(1, 2, total_count=3), page(0, 2), page(1, 2, pagesize='2'),
    page(1, 1), page(1, 2, results_html=''), page(1, 2, results_html=html + page(2, 3)['results_html']),
    page(1, 2, results_html=html.replace('recommendation_desc', 'other')),
    page(1, 2, results_html=html.replace('/app/2/', '/app/3/')),
    page(1, 2, results_html=html.replace('/app/2/', 'https://example.com/app/2/')),
]:
    dumper._fetch_filtered = lambda start, count: [page(0, 1), invalid][start]
    try:
        dumper.fetch_reviews()
    except RuntimeError:
        continue
    raise AssertionError(invalid)
`);
});
