#!/usr/bin/env node
/**
 * Non-destructive 16-Crawler Fleet Audit Script for music-search-master.
 * Verifies:
 *   1. Master SQLite integrity, foreign keys, heat_score parity, and ISO first_seen_at compliance
 *   2. Config & schedule alignment (7-day rule on 14 services, 14-day on AIR Charts, 35-day on AMRAP)
 *   3. Live HTTP/RSS/WP-JSON/API endpoint viability across sub-sources
 *   4. Zero-yield streak alerts from saved_searches/crawler_analytics.json
 *   5. Optional --dry-run execution (--dry-run all | --dry-run id1,id2) verifying 0 DB mutations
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
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../../../../../..');
const DB_PATH = path.join(ROOT, 'data/master_catalog.sqlite');
const { getBrowserHeaders, getJsonHeaders, getRssHeaders } = require(path.join(ROOT, 'src/utils/browserHeaders'));
const { AGENTS } = require(path.join(ROOT, 'src/utils/metricsAggregator'));

const DRYRUN_TARGETS = {
  'global-radar': ['src/index.js', '--radar-global', '--dry-run'],
  'us-radar': ['src/index.js', '--radar-us', '--dry-run'],
  'bandcamp': ['src/index.js', 'configs/bandcamp_indie.json', '--dry-run'],
  'amrap': ['src/index.js', 'configs/amrap_indie.json', '--dry-run'],
  'listenbrainz': ['src/index.js', 'configs/listenbrainz_indie.json', '--dry-run'],
  'musicbrainz': ['src/index.js', 'configs/musicbrainz_indie.json', '--dry-run'],
  'triplejunearthed': ['src/index.js', 'configs/triplej_unearthed_indie.json', '--dry-run'],
  'aircharts': ['src/index.js', 'configs/air_charts.json', '--dry-run'],
  'deezer': ['src/index.js', 'configs/deezer_indie.json', '--dry-run'],
  'rootsmag': ['src/index.js', 'configs/rootsmag_indie.json', '--dry-run'],
  'nialler9': ['src/index.js', 'configs/nialler9_indie.json', '--dry-run'],
  'newreleasesnow': ['src/index.js', 'configs/newreleasesnow_indie.json', '--dry-run'],
  'thenote': ['src/index.js', 'configs/thenote_indie.json', '--dry-run'],
  'ukindie': ['src/index.js', 'configs/uk_indie.json', '--dry-run'],
  'canadaindie': ['src/index.js', 'configs/canada_indie.json', '--dry-run'],
  'usaindie': ['src/index.js', 'configs/usa_indie.json', '--dry-run']
};

const PROBES = [
  { group: 'us-radar', name: 'BrooklynVegan RSS', url: 'https://www.brooklynvegan.com/feed/', type: 'rss' },
  { group: 'us-radar', name: 'Stereogum RSS', url: 'https://www.stereogum.com/feed/', type: 'rss' },
  { group: 'us-radar', name: 'The Big Takeover RSS', url: 'https://bigtakeover.com/rss', type: 'rss' },
  { group: 'us-radar', name: 'Under the Radar RSS', url: 'https://www.undertheradarmag.com/site/rss', type: 'rss' },
  { group: 'us-radar', name: 'Post-Trash RSS', url: 'https://post-trash.com/news?format=rss', type: 'rss' },
  { group: 'global:blogs', name: 'The Line of Best Fit', url: 'https://www.thelineofbestfit.com/feed', type: 'rss' },
  { group: 'global:blogs', name: 'Clash Music', url: 'https://www.clashmusic.com/feed/', type: 'rss' },
  { group: 'global:blogs', name: 'DIY Magazine', url: 'https://diymag.com/rss', type: 'rss' },
  { group: 'global:blogs', name: 'For The Rabbits', url: 'https://fortherabbits.net/feed/', type: 'rss' },
  { group: 'global:blogs', name: 'Various Small Flames', url: 'https://varioussmallflames.co.uk/feed/', type: 'rss' },
  { group: 'triplejunearthed', name: 'Triple J Unearthed RSC', url: 'https://www.abc.net.au/triplejunearthed', type: 'html', expect: '__next_f' },
  { group: 'amrap', name: 'AMRAP Weekly API', url: 'https://amrap.org.au/api/charts/weekly', type: 'json' },
  { group: 'aircharts', name: 'AIR Charts', url: 'https://air.org.au/charts/', type: 'html' },
  { group: 'deezer', name: 'Deezer Editorial Search', url: 'https://api.deezer.com/search/playlist?q=New%20Alternative&limit=10', type: 'json' },
  { group: 'listenbrainz', name: 'ListenBrainz Fresh Releases', url: 'https://api.listenbrainz.org/1/explore/fresh-releases?days=7&future=false', type: 'json' },
  { group: 'rootsmag', name: 'NZ Musician RSS', url: 'https://nzmusician.co.nz/category/music/feed/', type: 'rss' },
  { group: 'nialler9', name: 'Nialler9 RSS', url: 'https://nialler9.com/feed/', type: 'rss' },
  { group: 'nialler9', name: 'The Beat.ie HTML', url: 'https://thebeat.ie/', type: 'html' },
  { group: 'thenote', name: 'The Note AU New Music', url: 'https://www.thenote.com.au/news?filter=new-music', type: 'html' },
  { group: 'ukindie', name: 'God Is In The TV WP-JSON', url: 'https://www.godisinthetvzine.co.uk/wp-json/wp/v2/posts?categories=6&per_page=3&_fields=id,date,title', type: 'json' },
  { group: 'ukindie', name: 'Still Listening RSS', url: 'https://www.stilllisteningmagazine.com/news?format=rss', type: 'rss' },
  { group: 'ukindie', name: 'Joyzine RSS', url: 'https://joyzine.org/feed/', type: 'rss' },
  { group: 'canadaindie', name: 'Canadian Beats WP-JSON', url: 'https://canadianbeats.ca/wp-json/wp/v2/posts?categories=14977&per_page=3&_fields=id,date,title', type: 'json' },
  { group: 'canadaindie', name: 'Spill Magazine WP-JSON', url: 'https://spillmagazine.com/wp-json/wp/v2/posts?categories=739,3,1023,796&per_page=3&_fields=id,date,title', type: 'json' },
  { group: 'usaindie', name: 'KEXP Read HTML', url: 'https://www.kexp.org/read/', type: 'html' },
  { group: 'usaindie', name: 'Obscure Sound WP-JSON', url: 'https://www.obscuresound.com/wp-json/wp/v2/posts?per_page=3&_fields=id,date,title', type: 'json' },
  { group: 'newreleasesnow', name: 'New Releases Now Indie Rock', url: 'https://www.newreleasesnow.com/new-indie-rock-songs', type: 'html' }
];

function checkSqliteReadOnly() {
  const db = new DatabaseSync(DB_PATH, { open: true, readOnly: true });
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  const fkErrors = db.prepare('PRAGMA foreign_key_check').all().length;
  const songs = Number(db.prepare('SELECT COUNT(*) as c FROM songs').get().c);
  const sightings = Number(db.prepare('SELECT COUNT(*) as c FROM sightings').get().c);
  const consensus = Number(db.prepare('SELECT COUNT(*) as c FROM songs WHERE heat_score > 1').get().c);
  const orphans = Number(db.prepare('SELECT COUNT(*) as c FROM songs s LEFT JOIN sightings sg ON sg.song_id = s.id WHERE sg.id IS NULL').get().c);
  const heatDrift = db.prepare(`
    SELECT COUNT(*) as c FROM (
      SELECT s.id FROM songs s LEFT JOIN sightings sg ON sg.song_id = s.id
      GROUP BY s.id HAVING s.heat_score != COUNT(sg.id)
    )
  `).get().c;
  const badDates = Number(db.prepare(`
    SELECT COUNT(*) as c FROM songs
    WHERE first_seen_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
       OR first_seen_at > date('now', '+2 days')
  `).get().c);
  db.close();
  return { integrity, fkErrors, songs, sightings, consensus, orphans, heatDrift: Number(heatDrift), badDates };
}

function checkConfigsAndRules() {
  const geminiBytes = fs.statSync(path.join(ROOT, 'GEMINI.md')).size;
  const schedules = JSON.parse(fs.readFileSync(path.join(ROOT, 'configs/schedules.json'), 'utf8'));
  const radarCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'configs/radar_config.json'), 'utf8'));
  const amrapCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'configs/amrap_indie.json'), 'utf8'));
  const airCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'configs/air_charts.json'), 'utf8'));

  return {
    geminiBytes,
    geminiUnder24KB: geminiBytes < 24000,
    activeAgentsCount: AGENTS.length,
    scheduledWeeklyCount: schedules.length,
    radarWindowDays: radarCfg.maxReleaseAgeDays,
    amrapWindowDays: amrapCfg.amrap?.freshWindowDays,
    amrapFilterUnverified: amrapCfg.amrap?.filterUnverified,
    airWindowDays: airCfg.airChart?.freshWindowDays,
    airFilterUnverified: airCfg.airChart?.filterUnverified
  };
}

async function probeEndpoints() {
  const results = [];
  for (const p of PROBES) {
    const start = Date.now();
    try {
      const headers = p.type === 'rss' ? getRssHeaders() : (p.type === 'json' ? getJsonHeaders() : getBrowserHeaders());
      const res = await fetch(p.url, { headers, signal: AbortSignal.timeout(15000) });
      const body = await res.text();
      const ms = Date.now() - start;
      const cfBlocked = /Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(body.slice(0, 2000));
      const markerOk = p.expect ? body.includes(p.expect) : true;
      results.push({
        group: p.group,
        name: p.name,
        status: res.status,
        ok: res.ok && !cfBlocked && markerOk,
        ms,
        note: cfBlocked ? 'CLOUDFLARE_CHALLENGE' : (!markerOk ? `MISSING_${p.expect}` : 'OK')
      });
    } catch (err) {
      results.push({ group: p.group, name: p.name, status: 'ERR', ok: false, ms: Date.now() - start, note: err.message });
    }
  }
  return results;
}

(async () => {
  console.log('==========================================================');
  console.log('🛰️  MUSIC SEARCH MASTER — AUTOMATED FLEET HEALTH AUDIT');
  console.log('==========================================================\n');

  const dbBefore = checkSqliteReadOnly();
  console.log('1. MASTER SQLITE DATABASE CHECK:');
  console.log('  ', JSON.stringify(dbBefore));

  const cfgSummary = checkConfigsAndRules();
  console.log('\n2. CONFIG, FRESHNESS WINDOW & RULE BUDGET CHECK:');
  console.log('  ', JSON.stringify(cfgSummary));

  const analyticsPath = path.join(ROOT, 'saved_searches/crawler_analytics.json');
  if (fs.existsSync(analyticsPath)) {
    const analytics = JSON.parse(fs.readFileSync(analyticsPath, 'utf8'));
    const zeroAlerts = (analytics.crawlers || []).filter(c => (c.health?.consecutiveZeros || 0) >= 3);
    console.log(`\n3. ZERO-YIELD STREAK ALERTS (>=3 consecutive zeros): ${zeroAlerts.length}`);
    for (const z of zeroAlerts) {
      console.log(`   ⚠️  ${z.name} (${z.id}): ${z.health.consecutiveZeros} consecutive zero runs | Last run: ${z.lastRun}`);
    }
  }

  console.log('\n4. LIVE SITE / FEED / API VIABILITY PROBES:');
  const probes = await probeEndpoints();
  for (const r of probes) {
    const icon = r.ok ? '✅' : '❌';
    console.log(`   ${icon} [${r.group.padEnd(16)}] ${r.name.padEnd(32)} HTTP ${String(r.status).padEnd(4)} (${r.ms}ms) ${r.note}`);
  }

  const dryIdx = process.argv.indexOf('--dry-run');
  if (dryIdx !== -1 && process.argv[dryIdx + 1]) {
    const rawSpec = process.argv[dryIdx + 1];
    const ids = rawSpec === 'all' ? Object.keys(DRYRUN_TARGETS) : rawSpec.split(',').map(s => s.trim()).filter(Boolean);
    console.log(`\n5. EXECUTING LIVE --dry-run FOR: ${ids.join(', ')}`);
    for (const id of ids) {
      const cmdArgs = DRYRUN_TARGETS[id];
      if (!cmdArgs) {
        console.log(`   ⚠️  Unknown crawler id: ${id}`);
        continue;
      }
      const start = Date.now();
      const run = spawnSync(process.execPath, cmdArgs, { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
      const sec = ((Date.now() - start) / 1000).toFixed(1);
      const scraped = (run.stdout || '').match(/Total Scraped Candidates:\s*(\d+)|\[Summary\] Raw Candidates:\s*(\d+)/);
      const verified = (run.stdout || '').match(/Verified Releases:\s*(\d+)|\[Summary\] Pure Clean Drops:\s*(\d+)/);
      const sCount = scraped ? (scraped[1] || scraped[2]) : '?';
      const vCount = verified ? (verified[1] || verified[2]) : '?';
      console.log(`   ${run.status === 0 ? '✅' : '❌'} ${id.padEnd(18)} exit=${run.status} (${sec}s) | scraped=${sCount} -> verified_new=${vCount}`);
    }

    const dbAfter = checkSqliteReadOnly();
    const unchanged = dbBefore.songs === dbAfter.songs && dbBefore.sightings === dbAfter.sightings;
    console.log(`\n6. POST-DRY-RUN SQLITE ISOLATION: ${unchanged ? '✅ UNCHANGED' : '❌ MUTATED'} (${dbAfter.songs} songs, ${dbAfter.sightings} sightings)`);
  }
})();
