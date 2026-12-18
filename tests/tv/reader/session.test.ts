import assert from 'node:assert/strict';
import test from 'node:test';
import { pageSpread, pageTap, pageTurn, readingTarget, spreadsEnabled } from '../../../packages/app-state/src/reading.ts';
import { bookProgress, epubPagePosition } from '../../../apps/tv/reader/session.ts';
import { epubPublication, epubRuns, epubSpine, memberPath, resumeSection, sectionPage } from '../../../apps/tv/reader/epub.ts';

test('a publication mirrors side taps and arrows independently of UI language and logical page keys', () => {
  assert.deepEqual([0, .299, .3, .7, .701, 1].map(x => pageTap(x, 'rtl')), [true, true, undefined, undefined, false, false]);
  assert.deepEqual([0, .5, 1].map(x => pageTap(x, 'ltr')), [false, undefined, true]);
  assert.equal(pageTurn('rtl', 'ArrowLeft'), true);
  assert.equal(pageTurn('rtl', 'PageDown'), true);
  assert.equal(pageTurn('ltr', 'PageUp'), false);
  assert.ok(spreadsEnabled('auto', 640, 639, 480));
  assert.ok(!spreadsEnabled('auto', 639, 638, 480));
  assert.ok(!spreadsEnabled('paired', 640, 700, 480));
  assert.ok(!spreadsEnabled('paired', 640, 600, 479));
  assert.ok(!spreadsEnabled('single', 1920, 1080, 1440));
});

test('reader jumps use whole page numbers or a bounded percentage in local digits', () => {
  for (const text of ['', ' ', '-1', '0', '2.5', '12e1', '0xf', '326', '٢٬٠']) {
    assert.equal(readingTarget(text, 325), undefined, text);
  }
  assert.deepEqual(readingTarget(' １ ', 325), { kind: 'page', value: 0 });
  assert.deepEqual(readingTarget('۳۲۵', 325), { kind: 'page', value: 324 });
  assert.deepEqual(readingTarget('٠٢', 325), { kind: 'page', value: 1 });
  for (const text of ['', ' ', '101', '1e1', '3.2.1', '-1', '١٠٠٫٥']) assert.equal(readingTarget(text), undefined);
  for (const text of ['0.5', '0,5', '٠٫٥']) assert.deepEqual(readingTarget(text), { kind: 'fraction', value: .005 });
  assert.equal(readingTarget('100')?.value, 1);
});

test('spreads retain the current leaf across rotation and never skip an odd final page', () => {
  assert.deepEqual(pageSpread(1, 5, true), { pages: [0, 1], previous: undefined, next: 2 });
  assert.deepEqual(pageSpread(1, 5, false), { pages: [1], previous: 0, next: 2 });
  assert.deepEqual(pageSpread(3, 5, true), { pages: [2, 3], previous: 0, next: 4 });
  assert.deepEqual(pageSpread(4, 5, true), { pages: [4], previous: 2, next: undefined });
  assert.deepEqual(pageSpread(0, 1, true), { pages: [0], previous: undefined, next: undefined });
});

test('slow and failed progress writes preserve the last visible page on exit', async () => {
  const first = Promise.withResolvers<void>(), writes: unknown[] = [];
  let fail = true;
  const reports = bookProgress(async position => {
    writes.push(position);
    if (writes.length === 1) await first.promise;
    if (position.finished && fail) { fail = false; throw Error('offline'); }
  });
  await reports.flush();
  assert.deepEqual(writes, []);
  reports.remember({ page: 1, count: 4 }, false);
  const inFlight = reports.flush();
  reports.remember({ page: 2, count: 4 }, false);
  reports.remember({ page: 3, count: 4 }, true);
  assert.equal(reports.flush(), inFlight);
  first.resolve();
  await assert.rejects(inFlight);
  await reports.flush();
  await reports.flush();
  assert.deepEqual(writes, [{ page: 1, finished: false }, { page: 3, finished: true }, { page: 3, finished: true }]);
});

test('native EPUB follows the OPF spine, reflows XHTML runs and resumes within a chapter after server rounding', async () => {
  const texts = new Map([
    ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="Book/package.opf"/></rootfiles></container>'],
    ['Book/package.opf', '<opf:package xmlns:opf="pkg"><opf:manifest><opf:item id="two" href="Text/two.xhtml"/>' +
      '<opf:item id="one" href="Text/Section%201.xhtml"/></opf:manifest><opf:spine><opf:itemref idref="one"/>' +
      '<opf:itemref idref="one" linear="no"/><opf:itemref idref="two"/></opf:spine></opf:package>'],
  ]);
  const entries = new Map([...texts.keys(), 'Book/Text/Section 1.xhtml', 'Book/Text/two.xhtml'].map(path => [path, { uncompressedSize: path.endsWith('two.xhtml') ? 300 : 100 }]));
  const spine = await epubSpine(entries, async name => texts.get(name)!);
  assert.deepEqual(spine.map(({ path, start, end }) => [path, start, end]), [['Book/Text/Section 1.xhtml', 0, 0.25], ['Book/Text/two.xhtml', 0.25, 1]]);
  for (const [index, section] of spine.entries()) for (let page = 0; page < 137; page++) {
    const restored = Math.round(epubPagePosition(section.start, section.end, page, 137) * 10000000) / 10000000;
    assert.equal(resumeSection(spine, restored), index);
    assert.equal(sectionPage(section, restored, 137), page);
    assert.equal(Math.round((restored - section.start) / (section.end - section.start) * 136), page);
  }
  assert.equal(sectionPage(spine[1]!, 1, 21), 20);
  const runs = epubRuns(spine[0]!.path, '<html><head><title>Hidden</title></head><body><h1>Title</h1><p>A <em>word</em> &amp; a picture.</p>' +
    '<svg><image href="../Images/1%202.png"/></svg><script>hidden</script><img src="https://other.invalid/i"/></body></html>');
  assert.deepEqual(runs.filter(r => r.image), [{ image: 'Book/Images/1 2.png' }]);
  assert.deepEqual(runs.find(r => r.italic), { text: 'word', italic: true });
  assert.equal(runs.map(r => r.text ?? '').join(''), 'Title\nA word & a picture.\n');
  assert.equal(epubRuns('page.xhtml', '<p>One&nbsp;chapter&mdash;two pages.</p>')[0]?.text, 'One\u00a0chapter—two pages.');
  for (const path of ['//host/p', '../../outside', 'file:///x', 'a%2fb']) assert.equal(memberPath('Book/page', path), undefined);
});

test('native EPUB text inherits language from the book, section and nearest valid passage', () => {
  const xhtml = '<html xml:lang="zh-TW"><body><p>First<span lang="ja"><i>Second</i></span>' +
    '<span xml:lang="ko-kr"><b lang="not_a_tag">Third</b></span>Fourth</p></body></html>';
  assert.deepEqual(epubRuns('page.xhtml', xhtml, undefined, 'en-US').slice(0, 4), [
    { text: 'First', language: 'zh-TW' }, { text: 'Second', language: 'ja', italic: true },
    { text: 'Third', language: 'ko-KR', bold: true }, { text: 'Fourth', language: 'zh-TW' },
  ]);
  assert.deepEqual(epubRuns('page.xhtml', '<html><body>Text</body></html>', undefined, 'zh-Hant-HK'),
    [{ text: 'Text', language: 'zh-Hant-HK' }]);
  assert.equal(epubRuns('page.xhtml', '<p lang="invalid_tag">Text</p>', undefined, 'a'.repeat(65))[0]?.language, undefined);
});

test('native EPUB navigation follows EPUB3 and NCX links including publication direction and local fragment targets', async () => {
  const members = new Map([
    ['META-INF/container.xml', '<container><rootfile full-path="Book/package.opf"/></container>'],
    ['Book/package.opf', '<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<dc:language>bad_tag</dc:language><dc:language> zh-hant-hk </dc:language></metadata>' +
      '<manifest><item id="toc" properties="nav" href="toc.xhtml"/>' +
      '<item id="ncx" href="index.ncx"/><item id="text" href="part.xhtml"/></manifest>' +
      '<spine page-progression-direction="rtl" toc="ncx"><itemref idref="text"/></spine></package>'],
    ['Book/part.xhtml', '<html><body><p id="one">Page one</p></body></html>'],
    ['Book/toc.xhtml', '<html><nav role="doc-toc"><ol><li><a href="part.xhtml">Intro</a><ol><li>' +
      '<a href="part.xhtml#one">Part one</a></li></ol></li><li><a href="https://invalid.example/">Outside</a></li></ol></nav></html>'],
    ['Book/index.ncx', '<ncx><navMap><navPoint><navLabel><text>Index</text></navLabel><content src="part.xhtml#one"/></navPoint></navMap></ncx>'],
  ]);
  const read = async () => epubPublication(new Map([...members].map(([key, text]) => [key, { uncompressedSize: text.length }])),
    async name => members.get(name)!);
  const book = await read();
  assert.equal(book.direction, 'rtl');
  assert.equal(book.language, 'zh-Hant-HK');
  assert.deepEqual(book.toc.map(c => [c.label, c.depth, c.section, c.fragment]), [['Intro', 0, 0, undefined], ['Part one', 1, 0, 'one']]);
  assert.deepEqual(epubRuns('Book/part.xhtml', members.get('Book/part.xhtml')!)[0], { anchor: 'one' });
  members.delete('Book/toc.xhtml');
  assert.equal((await read()).toc[0]?.label, 'Index');
});
