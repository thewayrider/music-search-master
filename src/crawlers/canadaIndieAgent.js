const cheerio = require("cheerio");
const { getBrowserHeaders, getJsonHeaders, LINUX_CHROME_UA } = require("../utils/browserHeaders");
const { isWithinDays, isCleanTrack, parseArtistTitle, isRetrospectiveListPost } = require("../utils/normalizer");
const { isExcluded } = require("../utils/filterEngine");
const { checkReleaseFreshnessDualDSP } = require("../services/verificationTools");

const DEFAULTS = {
  searchName: "Canada Indie Discovery",
  sourceService: "Canada Indie",
  maxArticleAgeDays: 7,
  freshWindowDays: 7,
  timeoutMs: 12000,
  userAgent: LINUX_CHROME_UA,
  sites: []
};

const REISSUE_REGEX = /\b(reissue|re-issue|remaster|remastered|deluxe(?:\s+edition)?|complete\s+sessions|anniversary\s+edition|expanded\s+edition|box\s*set|greatest\s+hits|best\s+of)\b/i;

function cleanText(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();
}

function stripWrappingQuotes(value) {
  return cleanText(value).replace(/^['"]+|['"]+$/g, "").trim();
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Parses Canadian Beats review titles:
 *   - `Just Another Day – It's Not Me... It's You (Album Review)`
 *   - `Andre Pettipas and Miranda March – "Sweet Escape" (Single Review)`
 *   - `Black Creek Reign Share "Fall of an Empire" Ahead of Roots of Resistance EP – Single Review`
 */
function parseCanadianBeatsTitle(rawTitle, defaultType = "single") {
  let h = cleanText(rawTitle);
  let releaseType = defaultType;
  if (/album\s+review/i.test(h)) releaseType = "album";
  else if (/ep\s+review/i.test(h)) releaseType = "ep";
  else if (/single\s+review/i.test(h)) releaseType = "single";

  if (/^(?:concert|live|festival|interview)\b/i.test(h)) return [];

  // Strip trailing (Single Review) / – Single Review
  h = h
    .replace(/\s*\((?:single|album|ep|music|track)\s+review\)\s*$/i, "")
    .replace(/\s*[–—-]\s*(?:single|album|ep|music|track)\s+review\s*$/i, "")
    .trim();

  // 1. Headline format: `Artist Share(s)/Drop(s)/Release(s) "Title"`
  const shareMatch = h.match(
    /^(.+?)\s+(?:shares?|drops?|releases?|debuts?|unveils?)\s+(?:(?:new|latest|debut)\s+(?:single|track|ep|album)\s+)?"([^"]+)"/i
  );
  if (shareMatch) {
    const artist = stripWrappingQuotes(shareMatch[1]);
    const title = stripWrappingQuotes(shareMatch[2]);
    if (artist.length >= 2 && title.length >= 2) {
      return [{ artist, title, releaseType }];
    }
  }

  // 2. Dash format: `Artist – "Title"` or `Artist – Title`
  const sepMatch = h.match(/\s+[–—-]\s+/);
  if (sepMatch) {
    const artist = stripWrappingQuotes(h.slice(0, sepMatch.index));
    const title = stripWrappingQuotes(h.slice(sepMatch.index + sepMatch[0].length));
    if (artist.length >= 2 && title.length >= 2) {
      // Normalize lowercase-only indie album titles' first letter if needed? Leave intact for normalizer
      return [{ artist, title, releaseType }];
    }
  }

  return [];
}

function toTitleCaseIfAllCaps(value) {
  const s = cleanText(value);
  if (!s) return s;
  const letters = s.replace(/[^A-Za-z]/g, "");
  if (letters.length < 3 || /[a-z]/.test(s)) return s;
  return s
    .toLowerCase()
    .replace(/(^|[\s\-\/(\["])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
    .replace(/\bO'([a-z])/g, (_, ch) => `O'${ch.toUpperCase()}`)
    .replace(/\bMc([a-z])/g, (_, ch) => `Mc${ch.toUpperCase()}`);
}

/**
 * Parses Spill Magazine WP-JSON titles (Toronto-based Canadian indie publication):
 *   - `SPILL NEW MUSIC: DONNA LEWIS – “NOTHING EVER CHANGES”`
 *   - `SPILL ALBUM REVIEW: JASON COLLETT – DAYBREAKER`
 *   - `SPILL MUSIC PREMIERE: ARTIST – “TITLE”`
 *   - `SPILL TRACK OF THE DAY: ARTIST – “TITLE”`
 */
function parseSpillMagazineTitle(rawTitle, defaultType = "single") {
  let h = cleanText(rawTitle);
  let releaseType = defaultType;
  if (/^spill\s+(?:album\s+review|album\s+premiere)\s*:/i.test(h)) releaseType = "album";
  else if (/^spill\s+(?:ep\s+review|ep\s+premiere)\s*:/i.test(h)) releaseType = "ep";
  else if (/^spill\s+(?:new\s+music|music\s+premiere|video\s+premiere|track\s+of\s+the\s+day)\s*:/i.test(h)) releaseType = "single";

  // Skip non-release features/news/live reviews
  if (/^spill\s+(?:feature|news|live\s+review|interview|festival|contest)\s*:/i.test(h)) return [];

  // Strip leading `SPILL <SECTION>:` prefix
  h = h.replace(/^spill\s+[a-z\s]+:\s*/i, "").trim();

  // Require clear `Artist – Title` dash separator
  const sepMatch = h.match(/\s+[–—-]\s+/);
  if (!sepMatch) return [];

  const rawArtist = stripWrappingQuotes(h.slice(0, sepMatch.index));
  const rawTrack = stripWrappingQuotes(h.slice(sepMatch.index + sepMatch[0].length))
    .replace(/["']\s*\/\s*["']/g, " / ");

  const artist = toTitleCaseIfAllCaps(rawArtist);
  const title = toTitleCaseIfAllCaps(rawTrack);

  if (artist.length >= 2 && title.length >= 2) {
    return [{ artist, title, releaseType }];
  }
  return [];
}

/**
 * Parses Exclaim! Staff Picks / album & track review headlines:
 *   - `Prairie Cat's 'Face in Granite' Shows the Beautiful Cracks of Age`
 *   - `Clap Your Hands Say Yeah Search for Proof of Existence with "Late Wish"`
 *   - `Emma Ogier's 'Fly 1111' Lands at the Fore of the Y'allternative Zeigeist`
 */
function parseExclaimTitle(rawTitle, subtitle = "", defaultType = "single") {
  const h = cleanText(rawTitle);
  const sub = cleanText(subtitle);

  // Skip concert reviews (subtitle has venue + month/date, e.g. "Massey Hall, November 18")
  if (/\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}\b/i.test(sub)) {
    return [];
  }
  // Skip non-release essays (e.g. GTA VI monoculture)
  if (/grand theft auto|monoculture|festival|tour\b/i.test(h)) return [];

  // 1. Possessive format: `Artist's 'Title' ...` or `Artist's "Title" ...`
  const possMatch = h.match(/^(.+?)'s\s+(?:'([^']+)'|"([^"]+)")/i);
  if (possMatch) {
    const artist = stripWrappingQuotes(possMatch[1]);
    const title = stripWrappingQuotes(possMatch[2] || possMatch[3]);
    if (artist.length >= 2 && title.length >= 2) {
      return [{ artist, title, releaseType: defaultType }];
    }
  }

  // 2. `Artist <verb phrase> with/on "Title"` (e.g. `Clap Your Hands Say Yeah Search for Proof of Existence with "Late Wish"`)
  const withMatch = h.match(
    /^(.+?)\s+(?:search(?:es)?|share(?:s)?|return(?:s)?|deliver(?:s)?|drop(?:s)?|unveil(?:s)?|channel(?:s)?|find(?:s)?|embrace(?:s)?|shine(?:s)?|soar(?:s)?|explore(?:s)?)\b[^"']*\b(?:with|on)\s+(?:"([^"]+)"|'([^']+)')/i
  );
  if (withMatch) {
    const artist = stripWrappingQuotes(withMatch[1]);
    const title = stripWrappingQuotes(withMatch[2] || withMatch[3]);
    if (artist.length >= 2 && title.length >= 2) {
      return [{ artist, title, releaseType: defaultType }];
    }
  }

  // 3. Dash format fallback
  const sepMatch = h.match(/\s+[–—-]\s+/);
  if (sepMatch) {
    const artist = stripWrappingQuotes(h.slice(0, sepMatch.index));
    const title = stripWrappingQuotes(h.slice(sepMatch.index + sepMatch[0].length));
    if (artist.length >= 2 && title.length >= 2) {
      return [{ artist, title, releaseType: defaultType }];
    }
  }

  return [];
}

async function fetchExclaimReviews(site, options) {
  const res = await fetch(site.htmlUrl, {
    headers: getBrowserHeaders({ "User-Agent": options.userAgent || LINUX_CHROME_UA }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(options.timeoutMs) : undefined
  });
  if (!res.ok) return { http: res.status, entries: [] };

  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) return { http: res.status, entries: [] };

  try {
    const nd = JSON.parse(match[1]);
    const apollo = nd.props?.pageProps?.__APOLLO_STATE__ || {};
    const entities = Object.values(apollo).filter(v => v && v.__typename === "ArticleEntity" && v.attributes);

    const entries = entities.map(e => {
      const a = e.attributes;
      const slug = a.slug || "";
      const link = a.url
        ? (a.url.startsWith("http") ? a.url : `https://exclaim.ca${a.url.startsWith("/") ? "" : "/"}${a.url}`)
        : (slug ? `https://exclaim.ca/music/article/${slug}` : site.pageUrl);
      return {
        title: cleanText(a.title || ""),
        subtitle: cleanText(a.subtitle || ""),
        link,
        pubDateIso: (a.publishedAt || a.createdAt || "").slice(0, 10) || null
      };
    });

    return { http: res.status, entries };
  } catch {
    return { http: res.status, entries: [] };
  }
}

async function runCanadaIndieAgent(config = {}, exclusions = {}) {
  const options = { ...DEFAULTS, ...config };
  const maxArticleAgeDays = options.maxArticleAgeDays || 7;
  const freshWindowDays = options.freshWindowDays || maxArticleAgeDays;
  const activeSites = (options.sites || []).filter(s => s.enabled !== false);

  const negativeKeywords = [
    ...(exclusions.negativeKeywords || []),
    ...(exclusions.keywords || [])
  ];
  const bannedArtists = [
    ...(exclusions.bannedArtists || []),
    ...(exclusions.artists || [])
  ];

  console.log(`\n[Canada Indie Agent] Scanning ${activeSites.length} curated Canadian sources (window: ${maxArticleAgeDays}d)...`);

  const scorecard = [];
  const allCandidates = [];
  const seenGlobalTracks = new Set();

  for (const site of activeSites) {
    const stats = {
      name: site.name,
      http: "ERR",
      feedItems: 0,
      inWindow: 0,
      extracted: 0,
      droppedStale: 0,
      droppedUnclean: 0,
      kept: 0,
      latestPost: "n/a"
    };

    try {
      let feedEntries = [];

      if (site.parser === "exclaim_next_data") {
        const res = await fetchExclaimReviews(site, options);
        stats.http = res.http;
        feedEntries = res.entries;
      } else {
        const res = await fetch(site.wpJsonUrl, {
          headers: getJsonHeaders({ "User-Agent": options.userAgent || LINUX_CHROME_UA }),
          signal: AbortSignal.timeout ? AbortSignal.timeout(options.timeoutMs) : undefined
        });
        stats.http = res.status;
        if (res.ok) {
          const posts = await res.json();
          if (Array.isArray(posts)) {
            feedEntries = posts.map(p => ({
              title: cleanText(cheerio.load(p.title?.rendered || "").text()),
              subtitle: "",
              link: cleanText(p.link || "").split("?utm_")[0],
              pubDateIso: (p.date_gmt || p.date) ? String(p.date_gmt || p.date).slice(0, 10) : null
            }));
          }
        }
      }

      stats.feedItems = feedEntries.length;

      for (const entry of feedEntries) {
        const { title, subtitle, link, pubDateIso } = entry;
        if (pubDateIso && (stats.latestPost === "n/a" || pubDateIso > stats.latestPost)) {
          stats.latestPost = pubDateIso;
        }
        if (!pubDateIso || !isWithinDays(pubDateIso, maxArticleAgeDays, 36)) continue;
        if (isRetrospectiveListPost(title, link)) continue;
        stats.inWindow++;

        const releases = site.parser === "exclaim_next_data"
          ? parseExclaimTitle(title, subtitle, site.defaultType)
          : site.parser === "spill_magazine"
            ? parseSpillMagazineTitle(title, site.defaultType)
            : parseCanadianBeatsTitle(title, site.defaultType);

        stats.extracted += releases.length;

        for (const rel of releases) {
          if (REISSUE_REGEX.test(`${rel.artist} ${rel.title}`) || isExcluded(`${rel.artist} ${rel.title}`, exclusions)) {
            stats.droppedUnclean++;
            continue;
          }

          const normalized = parseArtistTitle(`${rel.artist} - ${rel.title}`);
          if (!isCleanTrack(normalized.artist, normalized.title, negativeKeywords, bannedArtists)) {
            stats.droppedUnclean++;
            continue;
          }

          const trackKey = `${slugify(normalized.artist)}::${slugify(normalized.title)}`;
          if (seenGlobalTracks.has(trackKey)) continue;

          const freshness = await checkReleaseFreshnessDualDSP(normalized.artist, normalized.title, freshWindowDays, 36, {
            itunesDelayMs: options.itunesDelayMs || 1000
          });
          if (freshness.status === "stale") {
            stats.droppedStale++;
            console.log(`  [-] [${site.name}] Dropped stale release (>${freshWindowDays}d via ${freshness.dspSource}): ${normalized.artist} - ${normalized.title} (${freshness.earliestReleaseDate})`);
            continue;
          }

          const releaseDate = freshness.earliestReleaseDate || pubDateIso;
          if (!isWithinDays(releaseDate, freshWindowDays, 36)) {
            stats.droppedStale++;
            continue;
          }

          seenGlobalTracks.add(trackKey);
          stats.kept++;
          allCandidates.push({
            title: `${normalized.artist} - ${normalized.title}`,
            artist: normalized.artist,
            songTitle: normalized.title,
            channel: `Canada Indie (${site.name})`,
            url: link || site.pageUrl,
            views: "Worth checking",
            uploadedAt: releaseDate,
            releaseDate,
            releaseType: rel.releaseType || site.defaultType || "single",
            description: `Type: ${(rel.releaseType || site.defaultType || "single").toUpperCase()} | Source: ${site.name} | Post: ${title}`
          });
        }
      }
    } catch (err) {
      stats.http = err.name === "TimeoutError" ? "TIMEOUT" : "ERR";
      console.warn(`[Canada Indie Agent] Error fetching ${site.name}: ${err.message}`);
    }

    scorecard.push(stats);
  }

  console.log("\n============================================================================================");
  console.log("🇨🇦 CANADA INDIE CRAWLER — PER-SITE YIELD SCORECARD (Window: " + maxArticleAgeDays + "d)");
  console.log("--------------------------------------------------------------------------------------------");
  console.log(
    "Site".padEnd(26) +
    "HTTP".padEnd(7) +
    "Feed".padEnd(6) +
    "In7d".padEnd(6) +
    "Extr".padEnd(6) +
    "Stale".padEnd(7) +
    "Unclean".padEnd(9) +
    "Kept".padEnd(6) +
    "Latest Post"
  );
  console.log("--------------------------------------------------------------------------------------------");
  for (const s of scorecard) {
    console.log(
      s.name.slice(0, 25).padEnd(26) +
      String(s.http).padEnd(7) +
      String(s.feedItems).padEnd(6) +
      String(s.inWindow).padEnd(6) +
      String(s.extracted).padEnd(6) +
      String(s.droppedStale).padEnd(7) +
      String(s.droppedUnclean).padEnd(9) +
      String(s.kept).padEnd(6) +
      s.latestPost
    );
  }
  console.log("============================================================================================\n");
  console.log(`[Canada Indie Agent] Total verified fresh releases across ${activeSites.length} sites: ${allCandidates.length}`);

  return allCandidates;
}

module.exports = {
  runCanadaIndieAgent
};
