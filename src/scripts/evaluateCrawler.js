#!/usr/bin/env node
/**
 * Per-Crawler Weekly Pre-Flight Evaluator & Sunday Rollup Reporter.
 *
 * Usage:
 *   node src/scripts/evaluateCrawler.js <crawlerId> [--no-email] [--force-email]
 *   node src/scripts/evaluateCrawler.js --weekly-rollup [--dry-run]
 *
 * Exit codes (single-crawler mode):
 *   0 = PASS or WARN (safe for scheduler to proceed with live run)
 *   2 = FAIL (major site/contract issue; scheduler skips live run until fixed)
 *   1 = invocation / usage error
 */

if (parseInt(process.versions.node.split('.')[0], 10) < 22) {
  const fs = require('fs');
  const cacheNode = '/home/droid/.cache/node-v22/bin/node';
  if (fs.existsSync(cacheNode)) {
    const { spawnSync } = require('child_process');
    const res = spawnSync(cacheNode, [__filename, ...process.argv.slice(2)], { stdio: 'inherit' });
    process.exit(res.status !== null ? res.status : 1);
  }
}

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../..');
const DB_PATH = path.join(ROOT, 'data/master_catalog.sqlite');
const AUDIT_STATE_PATH = path.join(ROOT, 'saved_searches/audit_state.json');
const ANALYTICS_PATH = path.join(ROOT, 'saved_searches/crawler_analytics.json');
const REPORTS_DIR = path.join(ROOT, 'saved_searches/reports');

const { getBrowserHeaders, getJsonHeaders, getRssHeaders } = require(path.join(ROOT, 'src/utils/browserHeaders'));
const { sendAuditEmail } = require(path.join(ROOT, 'src/utils/mailer'));

const DEFAULT_TIMEZONE = 'Asia/Kuala_Lumpur';

/**
 * Staggered once-per-week pre-flight audit schedule (0=Sun .. 6=Sat)
 * aligned with each crawler's live schedule so all 16 complete before
 * Sunday's 11:00 AM MYT rollup within the same ISO week (Mon-Sun).
 */
const CRAWLER_SPECS = {
  'global-radar': {
    id: 'global-radar',
    name: 'Global 24h Radar',
    analyticsId: 'global-radar',
    auditDay: 0, // Sunday
    expectedWindowDays: 7,
    configFile: 'configs/radar_config.json',
    windowSelector: (c) => c.maxReleaseAgeDays,
    dryRunArgs: ['src/index.js', '--radar-global', '--dry-run'],
    probes: [
      { name: 'The Line of Best Fit RSS', url: 'https://www.thelineofbestfit.com/feed', type: 'rss' },
      { name: 'Clash Music RSS', url: 'https://www.clashmusic.com/feed/', type: 'rss' },
      { name: 'DIY Magazine RSS', url: 'https://diymag.com/rss', type: 'rss' },
      { name: 'For The Rabbits RSS', url: 'https://fortherabbits.net/feed/', type: 'rss' },
      { name: 'Various Small Flames RSS', url: 'https://varioussmallflames.co.uk/feed/', type: 'rss' }
    ]
  },
  'us-radar': {
    id: 'us-radar',
    name: 'US Edition Radar',
    analyticsId: 'us-radar',
    auditDay: 0, // Sunday
    expectedWindowDays: 7,
    configFile: 'configs/radar_config.json',
    windowSelector: (c) => c.maxReleaseAgeDays,
    dryRunArgs: ['src/index.js', '--radar-us', '--dry-run'],
    probes: [
      { name: 'BrooklynVegan RSS', url: 'https://www.brooklynvegan.com/feed/', type: 'rss' },
      { name: 'Stereogum RSS', url: 'https://www.stereogum.com/feed/', type: 'rss' },
      { name: 'The Big Takeover RSS', url: 'https://bigtakeover.com/rss', type: 'rss' },
      { name: 'Under the Radar RSS', url: 'https://www.undertheradarmag.com/site/rss', type: 'rss' },
      { name: 'Post-Trash RSS', url: 'https://post-trash.com/news?format=rss', type: 'rss' }
    ]
  },
  'bandcamp': {
    id: 'bandcamp',
    name: 'Bandcamp Discover Fleet',
    analyticsId: 'bandcamp',
    auditDay: 1, // Monday
    expectedWindowDays: 7,
    configFile: 'configs/bandcamp_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.bandcamp?.maxAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/bandcamp_indie.json', '--dry-run'],
    probes: [
      { name: 'Bandcamp Discover API (AU)', url: 'https://bandcamp.com/api/discover/1/discover_web', type: 'bandcamp' }
    ]
  },
  'musicbrainz': {
    id: 'musicbrainz',
    name: 'MusicBrainz Tag Registry',
    analyticsId: 'musicbrainz',
    auditDay: 1, // Monday
    expectedWindowDays: 7,
    configFile: 'configs/musicbrainz_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.musicbrainz?.maxAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/musicbrainz_indie.json', '--dry-run'],
    probes: [
      { name: 'MusicBrainz Release API', url: 'https://musicbrainz.org/ws/2/release/?query=tag:indie&fmt=json&limit=1', type: 'musicbrainz' }
    ]
  },
  'ukindie': {
    id: 'ukindie',
    name: 'UK Indie Discovery',
    analyticsId: 'ukindie',
    auditDay: 2, // Tuesday
    expectedWindowDays: 7,
    configFile: 'configs/uk_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.ukIndie?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/uk_indie.json', '--dry-run'],
    probes: [
      { name: 'God Is In The TV WP-JSON', url: 'https://www.godisinthetvzine.co.uk/wp-json/wp/v2/posts?categories=6&per_page=3&_fields=id,date,title', type: 'json' },
      { name: 'Still Listening RSS', url: 'https://www.stilllisteningmagazine.com/news?format=rss', type: 'rss' },
      { name: 'Joyzine RSS', url: 'https://joyzine.org/feed/', type: 'rss' }
    ]
  },
  'aircharts': {
    id: 'aircharts',
    name: 'AIR Independent Charts',
    analyticsId: 'aircharts',
    auditDay: 2, // Tuesday
    expectedWindowDays: 14,
    configFile: 'configs/air_charts.json',
    windowSelector: (c) => c.airChart?.freshWindowDays,
    dryRunArgs: ['src/index.js', 'configs/air_charts.json', '--dry-run'],
    probes: [
      { name: 'AIR Charts Index', url: 'https://air.org.au/charts/', type: 'html' }
    ]
  },
  'triplejunearthed': {
    id: 'triplejunearthed',
    name: 'Triple J Unearthed',
    analyticsId: 'triplejunearthed',
    auditDay: 3, // Wednesday
    expectedWindowDays: 7,
    configFile: 'configs/triplej_unearthed_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.tripleJUnearthed?.maxAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/triplej_unearthed_indie.json', '--dry-run'],
    probes: [
      { name: 'Triple J Unearthed RSC (__next_f)', url: 'https://www.abc.net.au/triplejunearthed', type: 'html', expect: '__next_f' }
    ]
  },
  'usaindie': {
    id: 'usaindie',
    name: 'USA Indie Discovery',
    analyticsId: 'usaindie',
    auditDay: 3, // Wednesday
    expectedWindowDays: 7,
    configFile: 'configs/usa_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.usaIndie?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/usa_indie.json', '--dry-run'],
    probes: [
      { name: 'KEXP Read HTML', url: 'https://www.kexp.org/read/', type: 'html' },
      { name: 'Obscure Sound WP-JSON', url: 'https://www.obscuresound.com/wp-json/wp/v2/posts?per_page=3&_fields=id,date,title', type: 'json' }
    ]
  },
  'canadaindie': {
    id: 'canadaindie',
    name: 'Canada Indie Discovery',
    analyticsId: 'canadaindie',
    auditDay: 4, // Thursday
    expectedWindowDays: 7,
    configFile: 'configs/canada_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.canada_indie?.freshWindowDays || c.canada_indie?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/canada_indie.json', '--dry-run'],
    probes: [
      { name: 'Canadian Beats WP-JSON', url: 'https://canadianbeats.ca/wp-json/wp/v2/posts?categories=14977&per_page=3&_fields=id,date,title', type: 'json' },
      { name: 'Spill Magazine WP-JSON', url: 'https://spillmagazine.com/wp-json/wp/v2/posts?categories=739,3,1023,796&per_page=3&_fields=id,date,title', type: 'json' }
    ]
  },
  'listenbrainz': {
    id: 'listenbrainz',
    name: 'ListenBrainz Explorer',
    analyticsId: 'listenbrainz',
    auditDay: 5, // Friday
    expectedWindowDays: 7,
    configFile: 'configs/listenbrainz_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.listenbrainz?.days || 7,
    dryRunArgs: ['src/index.js', 'configs/listenbrainz_indie.json', '--dry-run'],
    probes: [
      { name: 'ListenBrainz Fresh Releases API', url: 'https://api.listenbrainz.org/1/explore/fresh-releases?days=7&future=false', type: 'json' }
    ]
  },
  'amrap': {
    id: 'amrap',
    name: 'AMRAP Community Radio',
    analyticsId: 'amrap',
    auditDay: 5, // Friday
    expectedWindowDays: 35,
    configFile: 'configs/amrap_indie.json',
    windowSelector: (c) => c.amrap?.freshWindowDays,
    dryRunArgs: ['src/index.js', 'configs/amrap_indie.json', '--dry-run'],
    probes: [
      { name: 'AMRAP Weekly Chart API', url: 'https://amrap.org.au/api/charts/weekly', type: 'json' }
    ]
  },
  'rootsmag': {
    id: 'rootsmag',
    name: 'Roots Mag & NZ Musician',
    analyticsId: 'rootsmag',
    auditDay: 5, // Friday
    expectedWindowDays: 7,
    configFile: 'configs/rootsmag_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.rootsMag?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/rootsmag_indie.json', '--dry-run'],
    probes: [
      { name: 'NZ Musician RSS', url: 'https://nzmusician.co.nz/category/music/feed/', type: 'rss' },
      { name: 'Roots Mag Homepage', url: 'https://www.rootsmag.nz/', type: 'html' }
    ]
  },
  'nialler9': {
    id: 'nialler9',
    name: 'Nialler9 Irish Indie',
    analyticsId: 'nialler9',
    auditDay: 5, // Friday
    expectedWindowDays: 7,
    configFile: 'configs/nialler9_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.nialler9?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/nialler9_indie.json', '--dry-run'],
    probes: [
      { name: 'Nialler9 RSS', url: 'https://nialler9.com/feed/', type: 'rss' },
      { name: 'The Beat.ie HTML', url: 'https://thebeat.ie/', type: 'html' }
    ]
  },
  'deezer': {
    id: 'deezer',
    name: 'Deezer Editorial Playlists',
    analyticsId: 'deezer',
    auditDay: 5, // Friday
    expectedWindowDays: 7,
    configFile: 'configs/deezer_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.deezer?.maxReleaseAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/deezer_indie.json', '--dry-run'],
    probes: [
      { name: 'Deezer Editorial Search API', url: 'https://api.deezer.com/search/playlist?q=New%20Alternative&limit=10', type: 'json' }
    ]
  },
  'thenote': {
    id: 'thenote',
    name: 'The Note Australia',
    analyticsId: 'thenote',
    auditDay: 5, // Friday
    expectedWindowDays: 7,
    configFile: 'configs/thenote_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.theNote?.maxArticleAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/thenote_indie.json', '--dry-run'],
    probes: [
      { name: 'The Note AU New Music', url: 'https://www.thenote.com.au/news?filter=new-music', type: 'html' }
    ]
  },
  'newreleasesnow': {
    id: 'newreleasesnow',
    name: 'New Releases Now',
    analyticsId: 'newreleasesnow',
    auditDay: 6, // Saturday
    expectedWindowDays: 7,
    configFile: 'configs/newreleasesnow_indie.json',
    windowSelector: (c) => c.releaseWindowDays || c.newReleasesNow?.maxAgeDays || 7,
    dryRunArgs: ['src/index.js', 'configs/newreleasesnow_indie.json', '--dry-run'],
    probes: [
      { name: 'New Releases Now Indie Rock', url: 'https://www.newreleasesnow.com/new-indie-rock-songs', type: 'html' }
    ]
  }
};

function getZonedDateParts(date = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short'
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10),
    weekdayNum: map[parts.weekday],
    isoDate: `${parts.year}-${parts.month}-${parts.day}`
  };
}

/**
 * Returns ISO-8601 week key (YYYY-Www) in target timezone (Monday-Sunday week).
 * Because ISO weeks end on Sunday, Sunday 11:00 AM rollup covers all Mon-Sun audits.
 */
function getIsoWeekKey(date = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const { year, month, day } = getZonedDateParts(date, timeZone);
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function loadAuditState() {
  if (fs.existsSync(AUDIT_STATE_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(AUDIT_STATE_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.weeks) return parsed;
    } catch (_) {}
  }
  return { weeks: {}, lastRollupWeek: null };
}

function saveAuditState(state) {
  // Keep only the most recent 8 ISO weeks
  const keys = Object.keys(state.weeks || {}).sort();
  if (keys.length > 8) {
    for (const oldKey of keys.slice(0, keys.length - 8)) {
      delete state.weeks[oldKey];
    }
  }
  fs.mkdirSync(path.dirname(AUDIT_STATE_PATH), { recursive: true });
  fs.writeFileSync(AUDIT_STATE_PATH, JSON.stringify(state, null, 2));
}

function checkSqliteReadOnly() {
  const db = new DatabaseSync(DB_PATH, { open: true, readOnly: true });
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  const fkErrors = db.prepare('PRAGMA foreign_key_check').all().length;
  const songs = Number(db.prepare('SELECT COUNT(*) as c FROM songs').get().c);
  const sightings = Number(db.prepare('SELECT COUNT(*) as c FROM sightings').get().c);
  const badDates = Number(db.prepare(`
    SELECT COUNT(*) as c FROM songs
    WHERE first_seen_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
       OR first_seen_at > date('now', '+2 days')
  `).get().c);
  db.close();
  return { integrity, fkErrors, songs, sightings, badDates };
}

function probeBandcampApi(url) {
  return new Promise((resolve) => {
    const start = Date.now();
    const payload = JSON.stringify({
      category_id: 0,
      tag_norm_names: ['indie-rock'],
      geoname_id: 2077456,
      slice: 'new',
      cursor: '*',
      size: 5,
      include_result_types: ['a', 's']
    });
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'User-Agent': 'curl/8.4.0',
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 15000
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        const ms = Date.now() - start;
        const isChallenge = /Client Challenge|<title>/i.test(body.slice(0, 500));
        let hasResults = false;
        try {
          const parsed = JSON.parse(body);
          hasResults = Array.isArray(parsed.results) && parsed.results.length > 0;
        } catch (_) {}
        const ok = res.statusCode >= 200 && res.statusCode < 300 && !isChallenge && hasResults;
        resolve({
          status: res.statusCode,
          ok,
          ms,
          note: isChallenge ? 'FASTLY_CLIENT_CHALLENGE' : (ok ? 'OK' : 'EMPTY_OR_INVALID_JSON')
        });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 'TIMEOUT', ok: false, ms: Date.now() - start, note: 'TIMEOUT' }); });
    req.on('error', (err) => resolve({ status: 'ERR', ok: false, ms: Date.now() - start, note: err.message }));
    req.write(payload);
    req.end();
  });
}

async function runProbes(probes = []) {
  const results = [];
  for (const p of probes) {
    if (p.type === 'bandcamp') {
      const r = await probeBandcampApi(p.url);
      results.push({ name: p.name, ...r, requiredMarker: false });
      continue;
    }

    const start = Date.now();
    try {
      let headers;
      if (p.type === 'rss') headers = getRssHeaders();
      else if (p.type === 'json') headers = getJsonHeaders();
      else if (p.type === 'musicbrainz') headers = { 'User-Agent': 'MusicReleaseVerifier/1.0 (https://streamusique.com; music-search-master)', 'Accept': 'application/json' };
      else headers = getBrowserHeaders();

      const res = await fetch(p.url, { headers, signal: AbortSignal.timeout(15000) });
      const body = await res.text();
      const ms = Date.now() - start;
      const head = body.slice(0, 2000);
      const cfBlocked = /Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(head);
      const vercelBlocked = /Vercel Security Checkpoint/i.test(head);
      const fastlyBlocked = /<title>\s*Client Challenge\s*<\/title>/i.test(head);
      const wafBlocked = cfBlocked || vercelBlocked || fastlyBlocked;
      const wafNote = cfBlocked
        ? 'CLOUDFLARE_CHALLENGE'
        : vercelBlocked
          ? 'VERCEL_SECURITY_CHECKPOINT'
          : fastlyBlocked
            ? 'FASTLY_CLIENT_CHALLENGE'
            : null;
      const markerOk = p.expect ? body.includes(p.expect) : true;
      const missingMarker = Boolean(res.ok && !wafBlocked && p.expect && !markerOk);
      results.push({
        name: p.name,
        status: res.status,
        ok: res.ok && !wafBlocked && markerOk,
        ms,
        cfBlocked,
        wafBlocked,
        missingMarker,
        note: wafNote || (!res.ok ? `HTTP_${res.status}` : (missingMarker ? `MISSING_${p.expect}` : 'OK'))
      });
    } catch (err) {
      results.push({
        name: p.name,
        status: 'ERR',
        ok: false,
        ms: Date.now() - start,
        cfBlocked: false,
        missingMarker: false,
        note: err.message
      });
    }
  }
  return results;
}

function getConsecutiveZeros(analyticsId) {
  if (!fs.existsSync(ANALYTICS_PATH)) return 0;
  try {
    const data = JSON.parse(fs.readFileSync(ANALYTICS_PATH, 'utf8'));
    const entry = (data.crawlers || []).find((c) => c.id === analyticsId);
    return entry?.health?.consecutiveZeros || 0;
  } catch (_) {
    return 0;
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildAlertEmailHtml(report) {
  const isFail = report.verdict === 'FAIL';
  const accent = isFail ? '#dc2626' : '#d97706';
  const badgeText = isFail ? 'FAIL — LIVE RUN SKIPPED' : 'WARN — LIVE RUN PROCEEDED';
  const issueItems = [...report.failures.map((f) => `<li style="color:#b91c1c;"><strong>[FAIL]</strong> ${escapeHtml(f)}</li>`), ...report.warnings.map((w) => `<li style="color:#b45309;"><strong>[WARN]</strong> ${escapeHtml(w)}</li>`)].join('');

  const probeRows = report.probes.map((p) => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;">${p.ok ? '✅' : '❌'} ${escapeHtml(p.name)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;">HTTP ${escapeHtml(p.status)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;">${p.ms}ms</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;">${escapeHtml(p.note)}</td>
    </tr>
  `).join('');

  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:660px;margin:0 auto;padding:20px;color:#0f172a;line-height:1.5;">
      <div style="border-bottom:3px solid ${accent};padding-bottom:12px;margin-bottom:18px;">
        <span style="display:inline-block;background:${accent};color:#fff;font-size:0.75rem;font-weight:700;padding:3px 10px;border-radius:999px;letter-spacing:0.05em;">${badgeText}</span>
        <h2 style="margin:8px 0 4px 0;">Pre-Flight Audit: ${escapeHtml(report.name)}</h2>
        <p style="margin:0;color:#64748b;font-size:0.9rem;">ISO Week ${report.isoWeek} &bull; ${report.evaluatedAt} &bull; Duration: ${report.durationSec}s</p>
      </div>

      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;margin-bottom:18px;">
        <h3 style="margin:0 0 8px 0;font-size:1rem;">Detected Issues</h3>
        <ul style="margin:0;padding-left:20px;">${issueItems}</ul>
      </div>

      <div style="margin-bottom:18px;font-size:0.9rem;">
        <strong>Dry-Run Funnel:</strong> Exit <code>${report.dryRun.exitCode}</code> &bull;
        Raw Scraped: <strong>${report.dryRun.scraped ?? '?'}</strong> &bull;
        Verified New: <strong>${report.dryRun.verifiedNew ?? '?'}</strong> &bull;
        Zero-Yield Streak: <strong>${report.consecutiveZeros}</strong> &bull;
        Window Config: <strong>${report.configWindowDays}d</strong> (expected ${report.expectedWindowDays}d) &bull;
        SQLite Isolation: <strong>${report.dbIsolated ? 'UNCHANGED' : 'MUTATED'}</strong>
      </div>

      <h3 style="margin:0 0 8px 0;font-size:1rem;">Upstream Endpoint Probes</h3>
      <table style="width:100%;border-collapse:collapse;font-size:0.85rem;margin-bottom:18px;">
        <thead>
          <tr style="background:#f1f5f9;text-align:left;">
            <th style="padding:6px 8px;">Source</th>
            <th style="padding:6px 8px;">Status</th>
            <th style="padding:6px 8px;">Latency</th>
            <th style="padding:6px 8px;">Note</th>
          </tr>
        </thead>
        <tbody>${probeRows}</tbody>
      </table>

      <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:12px;font-size:0.85rem;color:#1e3a8a;">
        <strong>Next Step in Antigravity:</strong> Open <code>music-search-master</code> and ask:<br/>
        <code>Investigate the pre-flight ${report.verdict} on ${report.id} and fix the upstream selector/API issue.</code>
      </div>
    </div>
  `;
}

async function evaluateCrawler(crawlerId, options = {}) {
  const spec = CRAWLER_SPECS[crawlerId];
  if (!spec) {
    throw new Error(`Unknown crawlerId: ${crawlerId}. Valid IDs: ${Object.keys(CRAWLER_SPECS).join(', ')}`);
  }

  const startMs = Date.now();
  const isoWeek = getIsoWeekKey(new Date(), DEFAULT_TIMEZONE);
  const failures = [];
  const warnings = [];

  console.log(`\n==========================================================`);
  console.log(`🧪 PRE-FLIGHT AUDIT: ${spec.name} (${spec.id}) [${isoWeek}]`);
  console.log(`==========================================================`);

  // 1. Pre-check SQLite (read-only)
  const dbBefore = checkSqliteReadOnly();
  if (dbBefore.integrity !== 'ok' || dbBefore.fkErrors > 0) {
    failures.push(`Master SQLite integrity issue before dry-run (integrity=${dbBefore.integrity}, fkErrors=${dbBefore.fkErrors}).`);
  }
  if (dbBefore.badDates > 0) {
    warnings.push(`Master SQLite has ${dbBefore.badDates} non-ISO or future first_seen_at row(s).`);
  }

  // 2. Config freshness window check
  let configWindowDays = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, spec.configFile), 'utf8'));
    configWindowDays = spec.windowSelector(cfg);
    if (configWindowDays !== spec.expectedWindowDays) {
      failures.push(`Config freshness window mismatch in ${spec.configFile}: got ${configWindowDays}d, expected ${spec.expectedWindowDays}d.`);
    }
  } catch (err) {
    failures.push(`Failed reading ${spec.configFile}: ${err.message}`);
  }

  // 3. Upstream endpoint viability probes
  const probes = await runProbes(spec.probes);
  const passedProbes = probes.filter((p) => p.ok).length;
  for (const p of probes) {
    console.log(`  ${p.ok ? '✅' : '❌'} [Probe] ${p.name.padEnd(34)} HTTP ${String(p.status).padEnd(4)} (${p.ms}ms) ${p.note}`);
    if (p.wafBlocked || p.cfBlocked) {
      failures.push(`WAF/bot challenge detected on ${p.name} (HTTP ${p.status}, ${p.note}).`);
    } else if (p.missingMarker) {
      failures.push(`Framework/DOM migration detected on ${p.name}: ${p.note}.`);
    }
  }
  if (probes.length > 0 && passedProbes === 0) {
    failures.push(`All ${probes.length} upstream source probe(s) failed for ${spec.name}.`);
  } else if (passedProbes < probes.length) {
    const failedNames = probes.filter((p) => !p.ok).map((p) => `${p.name} (${p.note})`).join(', ');
    warnings.push(`${probes.length - passedProbes}/${probes.length} sub-source probe(s) degraded: ${failedNames}.`);
  }

  // 4. Zero-yield streak check
  const consecutiveZeros = getConsecutiveZeros(spec.analyticsId);
  if (consecutiveZeros >= 3) {
    warnings.push(`Zero-yield streak: ${consecutiveZeros} consecutive zero-result runs in crawler_analytics.json.`);
  }

  // 5. Non-destructive --dry-run execution
  console.log(`  ▶ Running non-destructive dry-run: node ${spec.dryRunArgs.join(' ')}`);
  const dryStart = Date.now();
  const run = spawnSync(process.execPath, spec.dryRunArgs, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 240000
  });
  const drySec = Number(((Date.now() - dryStart) / 1000).toFixed(1));
  const combinedOut = `${run.stdout || ''}\n${run.stderr || ''}`;
  const scrapedMatch = combinedOut.match(/Total Scraped Candidates:\s*(\d+)|\[Summary\] Raw Candidates:\s*(\d+)/);
  const verifiedMatch = combinedOut.match(/Verified Releases:\s*(\d+)|\[Summary\] Pure Clean Drops:\s*(\d+)/);
  const scraped = scrapedMatch ? parseInt(scrapedMatch[1] || scrapedMatch[2], 10) : null;
  const verifiedNew = verifiedMatch ? parseInt(verifiedMatch[1] || verifiedMatch[2], 10) : null;

  if (run.error || run.status !== 0) {
    failures.push(`Dry-run failed (exit=${run.status}${run.error ? `, error=${run.error.message}` : ''}).`);
  } else if (scraped === 0 && passedProbes > 0) {
    warnings.push(`Dry-run scraped 0 raw candidates despite healthy HTTP probes — check for silent DOM/selector drift.`);
  }

  // 6. SQLite isolation post-check
  const dbAfter = checkSqliteReadOnly();
  const dbIsolated = dbBefore.songs === dbAfter.songs && dbBefore.sightings === dbAfter.sightings;
  if (!dbIsolated) {
    failures.push(`Dry-run isolation violated: SQLite mutated (${dbBefore.songs}->${dbAfter.songs} songs, ${dbBefore.sightings}->${dbAfter.sightings} sightings).`);
  }

  // 7. Determine final verdict
  const verdict = failures.length > 0 ? 'FAIL' : (warnings.length > 0 ? 'WARN' : 'PASS');
  const durationSec = Number(((Date.now() - startMs) / 1000).toFixed(1));

  const report = {
    id: spec.id,
    name: spec.name,
    isoWeek,
    evaluatedAt: new Date().toISOString(),
    verdict,
    liveRunSkipped: verdict === 'FAIL',
    durationSec,
    configWindowDays,
    expectedWindowDays: spec.expectedWindowDays,
    consecutiveZeros,
    dbIsolated,
    probes,
    dryRun: {
      exitCode: run.status,
      durationSec: drySec,
      scraped,
      verifiedNew
    },
    failures,
    warnings
  };

  // Persist to saved_searches/audit_state.json
  const state = loadAuditState();
  if (!state.weeks[isoWeek]) state.weeks[isoWeek] = {};
  state.weeks[isoWeek][spec.id] = report;
  saveAuditState(state);

  const icon = verdict === 'PASS' ? '✅' : (verdict === 'WARN' ? '⚠️' : '🚨');
  console.log(`  ${icon} VERDICT: ${verdict} (${durationSec}s) | scraped=${scraped ?? '?'} -> verified_new=${verifiedNew ?? '?'} | DB isolated=${dbIsolated}`);
  for (const f of failures) console.log(`     [FAIL] ${f}`);
  for (const w of warnings) console.log(`     [WARN] ${w}`);

  // Email only on WARN / FAIL (unless --no-email, or --force-email for testing)
  const shouldEmail = !options.noEmail && (verdict === 'FAIL' || verdict === 'WARN' || options.forceEmail);
  if (shouldEmail) {
    const tagVerb = verdict === 'FAIL' ? 'FAIL (Live Run Skipped)' : (verdict === 'WARN' ? 'WARN' : 'PASS (Forced Test)');
    const subject = `[PRE-FLIGHT AUDIT - ${tagVerb}] ${spec.name}`;
    await sendAuditEmail(subject, buildAlertEmailHtml(report));
  } else {
    console.log(`  [Audit] Verdict is PASS — skipping individual email (included in Sunday rollup).`);
  }

  return report;
}

async function runWeeklyRollup(options = {}) {
  const now = new Date();
  const { isoDate } = getZonedDateParts(now, DEFAULT_TIMEZONE);
  const isoWeek = getIsoWeekKey(now, DEFAULT_TIMEZONE);
  const state = loadAuditState();
  const weekRecords = state.weeks[isoWeek] || {};
  const dbStats = checkSqliteReadOnly();

  const rows = Object.values(CRAWLER_SPECS).map((spec) => {
    const rec = weekRecords[spec.id];
    if (!rec) {
      return {
        id: spec.id,
        name: spec.name,
        verdict: 'PENDING',
        scraped: '-',
        verifiedNew: '-',
        probes: '-',
        note: 'Not yet audited this week'
      };
    }
    const okProbes = (rec.probes || []).filter((p) => p.ok).length;
    const totalProbes = (rec.probes || []).length;
    const note = rec.failures?.length
      ? rec.failures[0]
      : (rec.warnings?.length ? rec.warnings[0] : `OK (${rec.configWindowDays}d window)`);
    return {
      id: spec.id,
      name: spec.name,
      verdict: rec.verdict,
      scraped: rec.dryRun?.scraped ?? '?',
      verifiedNew: rec.dryRun?.verifiedNew ?? '?',
      probes: `${okProbes}/${totalProbes}`,
      note
    };
  });

  const passCount = rows.filter((r) => r.verdict === 'PASS').length;
  const warnCount = rows.filter((r) => r.verdict === 'WARN').length;
  const failCount = rows.filter((r) => r.verdict === 'FAIL').length;
  const pendingCount = rows.filter((r) => r.verdict === 'PENDING').length;

  // Save Markdown report locally
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const mdPath = path.join(REPORTS_DIR, `weekly_audit_${isoDate}.md`);
  const mdLines = [
    `# Weekly 16-Crawler Pre-Flight Audit Rollup (${isoWeek} — ${isoDate})`,
    '',
    `- **Summary**: ✅ ${passCount} PASS | ⚠️ ${warnCount} WARN | 🚨 ${failCount} FAIL | ⏳ ${pendingCount} Pending`,
    `- **Master SQLite**: \`integrity=${dbStats.integrity}\`, \`${dbStats.songs}\` songs, \`${dbStats.sightings}\` sightings, \`${dbStats.badDates}\` bad dates`,
    '',
    '| Crawler | Verdict | Probes | Raw -> New | Notes |',
    '| :--- | :-: | :-: | :-: | :--- |',
    ...rows.map((r) => `| ${r.name} (\`${r.id}\`) | **${r.verdict}** | ${r.probes} | ${r.scraped} -> ${r.verifiedNew} | ${r.note} |`)
  ];
  fs.writeFileSync(mdPath, mdLines.join('\n') + '\n');
  console.log(`[Weekly Rollup] Saved Markdown report to ${mdPath}`);

  const badgeColor = failCount > 0 ? '#dc2626' : (warnCount > 0 ? '#d97706' : '#16a34a');
  const htmlRows = rows.map((r) => {
    const icon = r.verdict === 'PASS' ? '✅' : (r.verdict === 'WARN' ? '⚠️' : (r.verdict === 'FAIL' ? '🚨' : '⏳'));
    return `
      <tr>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;"><strong>${escapeHtml(r.name)}</strong></td>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:center;">${icon} ${r.verdict}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:center;">${r.probes}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:center;">${r.scraped} &rarr; ${r.verifiedNew}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;font-size:0.82rem;color:#475569;">${escapeHtml(r.note)}</td>
      </tr>
    `;
  }).join('');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:740px;margin:0 auto;padding:20px;color:#0f172a;line-height:1.5;">
      <div style="border-bottom:3px solid ${badgeColor};padding-bottom:12px;margin-bottom:18px;">
        <span style="display:inline-block;background:${badgeColor};color:#fff;font-size:0.75rem;font-weight:700;padding:3px 10px;border-radius:999px;">WEEKLY FLEET HEALTH ROLLUP</span>
        <h2 style="margin:8px 0 4px 0;">16-Crawler Conformance Summary (${isoWeek})</h2>
        <p style="margin:0;color:#475569;font-size:0.9rem;">
          ✅ <strong>${passCount}</strong> PASS &bull;
          ⚠️ <strong>${warnCount}</strong> WARN &bull;
          🚨 <strong>${failCount}</strong> FAIL &bull;
          ⏳ <strong>${pendingCount}</strong> Pending
        </p>
      </div>

      <p style="font-size:0.88rem;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;">
        <strong>Master SQLite Brain:</strong> <code>${dbStats.integrity}</code> &bull;
        <strong>${dbStats.songs}</strong> unique songs &bull;
        <strong>${dbStats.sightings}</strong> sightings &bull;
        <strong>${dbStats.badDates}</strong> bad dates
      </p>

      <table style="width:100%;border-collapse:collapse;font-size:0.85rem;margin-top:12px;">
        <thead>
          <tr style="background:#f1f5f9;text-align:left;">
            <th style="padding:7px 8px;">Crawler</th>
            <th style="padding:7px 8px;text-align:center;">Verdict</th>
            <th style="padding:7px 8px;text-align:center;">Probes</th>
            <th style="padding:7px 8px;text-align:center;">Raw &rarr; New</th>
            <th style="padding:7px 8px;">Notes</th>
          </tr>
        </thead>
        <tbody>${htmlRows}</tbody>
      </table>

      <p style="color:#94a3b8;font-size:0.78rem;margin-top:18px;text-align:center;">
        Saved locally to <code>saved_searches/reports/weekly_audit_${isoDate}.md</code>
      </p>
    </div>
  `;

  if (options.dryRun) {
    console.log(`[Weekly Rollup] --dry-run set: skipping email send.`);
  } else {
    const subject = `[WEEKLY AUDIT ROLLUP] ${passCount}/16 PASS` +
      (failCount > 0 ? `, ${failCount} FAIL` : '') +
      (warnCount > 0 ? `, ${warnCount} WARN` : '') +
      ` (${isoWeek})`;
    await sendAuditEmail(subject, html);
    state.lastRollupWeek = isoWeek;
    saveAuditState(state);
  }

  return { isoWeek, passCount, warnCount, failCount, pendingCount, mdPath };
}

function isPreFlightDue(crawlerId, now = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const spec = CRAWLER_SPECS[crawlerId];
  if (!spec) return false;
  const { weekdayNum } = getZonedDateParts(now, timeZone);
  const isoWeek = getIsoWeekKey(now, timeZone);
  const state = loadAuditState();
  if (state.weeks?.[isoWeek]?.[crawlerId]) {
    return false; // Already audited this ISO week
  }
  return weekdayNum === spec.auditDay;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--weekly-rollup')) {
    runWeeklyRollup({ dryRun: args.includes('--dry-run') })
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('[Weekly Rollup] Error:', err);
        process.exit(1);
      });
  } else {
    const crawlerId = args.find((a) => !a.startsWith('--'));
    if (!crawlerId) {
      console.error('Usage: node src/scripts/evaluateCrawler.js <crawlerId> [--no-email] [--force-email] | --weekly-rollup [--dry-run]');
      process.exit(1);
    }
    evaluateCrawler(crawlerId, {
      noEmail: args.includes('--no-email'),
      forceEmail: args.includes('--force-email')
    })
      .then((report) => {
        process.exit(report.verdict === 'FAIL' ? 2 : 0);
      })
      .catch((err) => {
        console.error('[Pre-Flight Audit] Error:', err.message);
        process.exit(1);
      });
  }
}

module.exports = {
  CRAWLER_SPECS,
  getIsoWeekKey,
  isPreFlightDue,
  evaluateCrawler,
  runWeeklyRollup
};
