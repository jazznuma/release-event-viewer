import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('.', import.meta.url));
const output = join(root, 'site');
const [template, eventData, appScript, styleSheet] = await Promise.all([
  readFile(join(root, 'index.html'), 'utf8'),
  readFile(join(root, 'data', 'events.json'), 'utf8'),
  readFile(join(root, 'app.js'), 'utf8'),
  readFile(join(root, 'styles.css'), 'utf8'),
]);
const assetVersion = (contents) => createHash('sha256').update(contents).digest('hex').slice(0, 12);
const data = JSON.parse(eventData);
const escapedData = JSON.stringify(data)
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
let html = template.replace('__INITIAL_EVENT_DATA__', escapedData);
html = html.replace('href="styles.css"', `href="styles.css?v=${assetVersion(styleSheet)}"`);
html = html.replace('src="app.js"', `src="app.js?v=${assetVersion(appScript)}"`);
html = html.replace(
  '<form action="/refresh" method="post"><button class="refresh-button" type="submit">今すぐ更新</button></form>',
  '<span class="refresh-note">毎日自動更新</span>',
);

// --- AI-facing interface (AIO) ---------------------------------------------
// Small static endpoints so an AI agent can pick up release-event info
// without downloading the full page (which embeds all event data).
//   llms.txt          entry point for AI agents
//   api/meta.json     tiny; check refreshedAt first, skip if unchanged
//   api/new.json      events first seen in the last 7 days (compact)
//   api/upcoming.json future events only (compact)
const SITE_URL = 'https://jazznuma.github.io/release-event-viewer/';
const todayJst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' })
  .format(new Date()); // YYYY-MM-DD
const compactEvent = (e, { firstSeen = false } = {}) => ({
  id: e.id,
  date: e.date,
  time: e.time || null,
  artist: e.artist || null,
  title: e.title,
  venue: e.venue || null,
  source: e.sourceId,
  url: e.url,
  ...(firstSeen ? { firstSeenAt: e.firstSeenAt || null } : {}),
});
const byDateTime = (a, b) =>
  `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`);
const upcoming = (data.events || [])
  .filter((e) => e.date >= todayJst)
  .sort(byDateTime)
  .map((e) => compactEvent(e));
const newEvents = (data.newEvents || [])
  .slice()
  .sort(byDateTime)
  .map((e) => compactEvent(e, { firstSeen: true }));
const idHash = (list) => createHash('sha256')
  .update(list.map((e) => e.id).sort().join('\n')).digest('hex').slice(0, 16);
const meta = {
  $schema: 'release-events-ai/v1',
  site: SITE_URL,
  refreshedAt: data.refreshedAt || null,
  // Content hashes of the event-id sets. refreshedAt changes on every
  // refresh run even when nothing new was found, so gate pickup on these.
  newHash: idHash(newEvents),
  upcomingHash: idHash(upcoming),
  generatedForDate: todayJst,
  timezone: 'Asia/Tokyo',
  updateSchedule: 'daily 09:17 JST (GitHub Actions)',
  counts: {
    events: (data.events || []).length,
    upcoming: upcoming.length,
    new: newEvents.length,
  },
  sources: Object.fromEntries(
    Object.entries(data.statuses || {}).map(([id, s]) => [
      id,
      { ok: Boolean(s.ok), count: s.count ?? null },
    ]),
  ),
  endpoints: {
    meta: `${SITE_URL}api/meta.json`,
    new: `${SITE_URL}api/new.json`,
    upcoming: `${SITE_URL}api/upcoming.json`,
    llms: `${SITE_URL}llms.txt`,
  },
  eventFields: ['id', 'date', 'time', 'artist', 'title', 'venue', 'source', 'url'],
  notes: [
    'Check meta.json first; if newHash is unchanged, there are no new events (refreshedAt changes every refresh run).',
    'For periodic pickup, read new.json and diff by event id.',
    'Event details can change; verify on the official page (url) before acting.',
  ],
};
const llmsTxt = [
  '# リリースイベント (Release Event Viewer)',
  '',
  '> タワーレコード・HMV・ヴィレッジヴァンガードの公式リリースイベント情報を集約したサイト。毎日09:17 JSTに自動更新。',
  '',
  `Base URL: ${SITE_URL}`,
  '',
  'For AI agents: do not scrape the HTML page (it embeds the full dataset).',
  'Use the machine-readable files below. Periodic pickup: fetch api/meta.json',
  'first; if newHash matches your last check, stop (refreshedAt changes',
  'every refresh run even with no new events). Otherwise fetch',
  'api/new.json and diff by event id.',
  '',
  'Event fields: id, date (YYYY-MM-DD), time (HH:MM, may be null), artist,',
  'title, venue, source (tower-shibuya / tower-all / hmv-shibuya / hmv-other /',
  'vv-all), url (official event page). api/new.json also has firstSeenAt.',
  'Details can change; verify on the official page before acting.',
  '',
  '## Machine-readable data',
  '',
  `- [API meta](${SITE_URL}api/meta.json): newHash, refreshedAt, counts, source status. Check first; tiny.`,
  `- [New events](${SITE_URL}api/new.json): events first seen in the last 7 days, compact JSON.`,
  `- [Upcoming events](${SITE_URL}api/upcoming.json): future events only, compact JSON.`,
  `- [Atom feed](${SITE_URL}feed.xml): newly detected events as an Atom feed.`,
  '',
  '## Pages',
  '',
  `- [Markdown version](${SITE_URL}index.md): upcoming events grouped by date, in Markdown.`,
  `- [Web app](${SITE_URL}): calendar UI for humans.`,
  `- [Shibuya calendar](${SITE_URL}?view=shibuya): Shibuya-area events only.`,
  '',
].join('\n');


// Markdown version of the page (llms.txt proposal) + Atom feed + sitemap.
const escXml = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mdLines = [
  '# リリースイベント',
  '',
  '> タワーレコード・HMV・ヴィレッジヴァンガードの公式リリースイベント情報。',
  `> 最終取得: ${meta.refreshedAt || '不明'}（毎日09:17 JSTに自動更新）`,
  '',
  '掲載内容は変更になることがあります。リンク先の公式情報をご確認ください。',
  '',
];
let currentDate = '';
for (const e of upcoming) {
  if (e.date !== currentDate) {
    currentDate = e.date;
    mdLines.push(`## ${e.date}`, '');
  }
  mdLines.push(
    `- ${e.time || '時間未定'} ${e.artist || ''}「${e.title}」 @ ${e.venue || '会場は公式ページで確認'} ([公式](${e.url}))`,
  );
}
const indexMd = `${mdLines.join('\n')}\n`;
const feedEntries = newEvents.map((e) => [
  '  <entry>',
  `    <title>${escXml(`${e.date} ${e.artist || ''} ${e.title}`)}</title>`,
  `    <id>${escXml(e.id)}</id>`,
  `    <link href="${escXml(e.url)}"/>`,
  `    <updated>${escXml(e.firstSeenAt || meta.refreshedAt || '')}</updated>`,
  `    <summary>${escXml(`${e.date} ${e.time || ''} @ ${e.venue || ''}`)}</summary>`,
  '  </entry>',
].join('\n')).join('\n');
const feedXml = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<feed xmlns="http://www.w3.org/2005/Atom">',
  '  <title>リリースイベント 新着</title>',
  `  <id>${SITE_URL}feed.xml</id>`,
  `  <link href="${SITE_URL}feed.xml" rel="self"/>`,
  `  <link href="${SITE_URL}"/>`,
  `  <updated>${escXml(meta.refreshedAt || '')}</updated>`,
  feedEntries,
  '</feed>',
  '',
].join('\n');
const sitemapXml = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  `  <url><loc>${SITE_URL}</loc><lastmod>${todayJst}</lastmod></url>`,
  `  <url><loc>${SITE_URL}?view=shibuya</loc><lastmod>${todayJst}</lastmod></url>`,
  '</urlset>',
  '',
].join('\n');
// Static, no-JS-readable list of the next 14 days (also what crawlers see).
const in14 = new Date(`${todayJst}T00:00:00+09:00`);
in14.setDate(in14.getDate() + 14);
const in14Key = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(in14);
const soon = upcoming.filter((e) => e.date < in14Key);
const staticList = [
  '<details class="static-events">',
  `<summary>テキスト版：今後14日間のイベント一覧（${soon.length}件）</summary>`,
  '<ul>',
  ...soon.map((e) =>
    `<li><time datetime="${e.date}">${e.date}</time> ${escXml(e.time || '時間未定')} ` +
    `${escXml(e.artist || '')} <a href="${escXml(e.url)}">${escXml(e.title)}</a> @ ${escXml(e.venue || '')}</li>`),
  '</ul>',
  '</details>',
].join('\n');
html = html.replace('__STATIC_EVENT_LIST__', staticList);

await rm(output, { recursive: true, force: true });
await mkdir(join(output, 'api'), { recursive: true });
await Promise.all([
  writeFile(join(output, 'index.html'), html, 'utf8'),
  cp(join(root, 'app.js'), join(output, 'app.js')),
  cp(join(root, 'styles.css'), join(output, 'styles.css')),
  writeFile(join(output, 'llms.txt'), llmsTxt, 'utf8'),
  writeFile(join(output, 'index.md'), indexMd, 'utf8'),
  writeFile(join(output, 'feed.xml'), feedXml, 'utf8'),
  writeFile(join(output, 'sitemap.xml'), sitemapXml, 'utf8'),
  writeFile(join(output, 'api', 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8'),
  writeFile(
    join(output, 'api', 'new.json'),
    `${JSON.stringify({ refreshedAt: meta.refreshedAt, events: newEvents })}\n`,
    'utf8',
  ),
  writeFile(
    join(output, 'api', 'upcoming.json'),
    `${JSON.stringify({ refreshedAt: meta.refreshedAt, generatedForDate: todayJst, events: upcoming })}\n`,
    'utf8',
  ),
]);
console.log(`GitHub Pages用ファイルを ${output} に作成しました`);
