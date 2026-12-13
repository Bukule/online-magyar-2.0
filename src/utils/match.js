'use strict';

/**
 * Strict Hungarian/English film-title matcher.
 *
 * The original addon used a very permissive "60% of words" rule and treated
 * any candidate that merely contained the searched title as a hit.  That made
 * "Shrek" match "Shrek a vége, fuss el véle", "Toy Story 4" match
 * "Toy Story 2", "Harmadik Shrek" match "Shrek", etc.
 *
 * This module compares whole titles, distinguishes sequel/part numbers and
 * verifies the release year whenever the candidate exposes one.
 */

const HU_ORDINALS = {
  elso: 1, masodik: 2, harmadik: 3, negyedik: 4, otodik: 5,
  hatodik: 6, hetedik: 7, nyolcadik: 8, kilencedik: 9, tizedik: 10
};

const EN_ORDINALS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10
};

const ROMAN = {
  ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12
};

const EN_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20
};

const HU_NUMBERS = {
  ketto: 2, ket: 2, harom: 3, negy: 4, ot: 5, hat: 6, het: 7, nyolc: 8,
  kilenc: 9, tiz: 10, tizenegy: 11, tizenketto: 12
};

const ARTICLES = new Set(['a', 'az', 'the', 'egy']);

const DECORATION_WORDS = new Set([
  'film', 'filmek', 'filmek', 'teljes', 'online', 'magyar', 'magyarul',
  'szinkron', 'szinkronos', 'felirat', 'feliratos', 'sub', 'subs', 'hun', 'hu',
  'eng', 'full', 'movie', 'mozi', 'hd', 'fhd', 'sd', 'uhd', '4k',
  '1080p', '720p', '480p', '360p', '240p', '2160p', '1440p',
  'webdl', 'web', 'dl', 'webrip', 'bluray', 'brrip', 'bdrip', 'dvdrip',
  'hdtv', 'cam', 'ts', 'tc', 'x264', 'x265', 'h264', 'h265', 'hevc',
  'aac', 'ac3', 'dts', 'ddp', '10bit', '8bit', 'remux', 'proper', 'repack',
  'extended', 'directors', 'cut', 'uncut', 'videa', 'indavideo', 'videakid',
  'netmozi', 'filmvilag', 'mozimix', 'cinego', 'filmezek',
  'hbo', 'vhs', 'vhsrip', 'tvrip', 'dvd', 'dvdrip', 'br', 'bd', 'web', 'webdl',
  'evad', 'resz', 'reszek', 'season', 'episode', 'epizod', 'epizodok'
]);

function normalize(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .replace(/ø/g, 'o')
    .replace(/đ/g, 'd')
    .replace(/ł/g, 'l')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSegments(raw) {
  const text = String(raw == null ? '' : raw)
    .replace(/\r/g, '\n')
    .replace(/\s*[|•·]\s*/g, '\n')
    .replace(/\s+[–—]\s+/g, '\n')
    .replace(/\s+\/\s+/g, '\n');

  const segments = text.split('\n').map(s => s.trim()).filter(Boolean);
  const unique = [];
  const seen = new Set();
  for (const segment of [String(raw == null ? '' : raw), ...segments]) {
    const key = normalize(segment);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(segment);
  }
  return unique;
}

/**
 * Returns true only when the candidate explicitly names a *different* episode
 * or season.  A silent title (e.g. NetMozi's "🎬 Stranger Things") is not a
 * contradiction: the scraper already resolved the requested episode.
 */
function episodeContradicts(title, season, episode, episodeTitle = '') {
  if (!title) return false;
  const sNum = season ? parseInt(season, 10) : null;
  const eNum = episode ? parseInt(episode, 10) : null;
  const t = normalize(title);

  if (episodeTitle && episodeTitle.length >= 4 && t.includes(normalize(episodeTitle))) {
    return false;
  }

  const se = t.match(/\bs\s?(\d{1,2})\s?e\s?(\d{1,2})\b/) || t.match(/\b(\d{1,2})\s?x\s?(\d{1,2})\b/);
  if (se) {
    const s = parseInt(se[1], 10);
    const e = parseInt(se[2], 10);
    if (eNum && e !== eNum) return true;
    if (sNum && s !== sNum) return true;
    return false;
  }

  const evad = t.match(/\b(\d{1,2})\s*\.?\s*(?:evad|season)\b/);
  const resz = t.match(/\b(\d{1,2})\s*\.?\s*(?:resz|reszek|epizod|episode)\b/);

  if (evad && sNum && parseInt(evad[1], 10) !== sNum) return true;
  if (resz && eNum && parseInt(resz[1], 10) !== eNum) return true;
  return false;
}

/**
 * True when a title carries an explicit episode/season marker (S27E02, 1X1,
 * "26. évad 1. rész", "2. rész").  Ilyenkor a címben lévő extra szavak a rész
 * címe/kiadás-tagjei, nem egy másik sorozat (spinoff) jelei.
 */
function hasEpisodeMarker(title) {
  if (!title) return false;
  const t = normalize(title);
  if (/\bs\s?\d{1,2}\s?e\s?\d{1,2}\b/.test(t)) return true;
  if (/\b\d{1,2}\s?x\s?\d{1,2}\b/.test(t)) return true;
  if (/\b\d{1,2}\s*\.?\s*(?:evad|season)\s*\d{1,2}\s*\.?\s*(?:resz|epizod|episode)\b/.test(t)) return true;
  if (/\b\d{1,2}\s*\.?\s*(?:resz|epizod|episode)\b/.test(t)) return true;
  return false;
}

function wordsOf(value, isSeries = false) {
  return normalize(value)
    .split(' ')
    .filter(Boolean)
    .filter(w => !ARTICLES.has(w))
    .filter(w => !DECORATION_WORDS.has(w))
    // A pure number is a sequel/part marker, not a title word.  It is handled
    // by numbersOf() so that "Toy Story 2" never satisfies "Toy Story 4".
    .filter(w => !/^\d+$/.test(w))
    .filter(w => !ROMAN[w] && !HU_ORDINALS[w] && !EN_ORDINALS[w] &&
      !EN_NUMBERS[w] && !HU_NUMBERS[w]);
}

function collectYears(value) {
  const years = [];
  for (const m of normalize(value).matchAll(/\b(19\d{2}|20\d{2})\b/g)) {
    years.push(parseInt(m[1], 10));
  }
  return years;
}

function stripFormatNoise(value) {
  return normalize(value)
    .replace(/\b\d{3,4}[pi]\b/g, ' ')
    .replace(/\b\d+\s?(?:bit|fps|hz|kbps|mbps)\b/g, ' ')
    .replace(/\b(?:x|h)\s?26[45]\b/g, ' ')
    .replace(/\b(?:ddp?|ac3|aac|dts|eac3|truehd)\s?\d(?:\s?\d)?\b/g, ' ')
    .replace(/\b\d+\s?[.,]\s?\d+\b/g, ' ')
    .replace(/\b\d{3,4}\s?x\s?\d{3,4}\b/g, ' ');
}

function numbersOf(value, options = {}) {
  const isSeries = Boolean(options.isSeries);
  const titleYears = options.titleYears instanceof Set ? options.titleYears : new Set();
  let text = stripFormatNoise(value);

  // Years are handled separately; a four digit number is a release year, not
  // a sequel number ("1917", "2012", "Blade Runner 2049").  Numbers that are
  // part of the movie's own title are kept so numeric titles still compare.
  text = text.replace(/\b(?:19|20)\d{2}\b/g, (m) => {
    const n = parseInt(m, 10);
    return titleYears.has(n) ? ` ${m} ` : ' ';
  });

  if (isSeries) {
    // Episode/season markers must not be mistaken for movie sequel numbers.
    text = text
      .replace(/\bs\s?\d{1,2}\s?e\s?\d{1,2}\b/g, ' ')
      .replace(/\b\d{1,2}\s?x\s?\d{1,2}\b/g, ' ')
      .replace(/\b\d{1,2}\s?(?:evad|resz|reszek|epizod|epizodok|season|episode)\b/g, ' ');
  }

  const found = new Set();

  const normalizedValue = normalize(value);
  for (const y of titleYears) {
    if (new RegExp(`\\b${y}\\b`).test(normalizedValue)) found.add(y);
  }

  for (const m of text.matchAll(/\b(\d{1,2})\b/g)) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n <= 30) found.add(n);
  }

  const tokens = text.split(' ').filter(Boolean);
  for (const token of tokens) {
    if (ROMAN[token]) found.add(ROMAN[token]);
    if (HU_ORDINALS[token]) found.add(HU_ORDINALS[token]);
    if (EN_ORDINALS[token]) found.add(EN_ORDINALS[token]);
    if (EN_NUMBERS[token]) found.add(EN_NUMBERS[token]);
    if (HU_NUMBERS[token]) found.add(HU_NUMBERS[token]);
  }

  // Numbers that belong to the movie's own title stay in the set; years that
  // are merely release years were already removed above.
  return [...found].sort((a, b) => a - b);
}

function numbersCompatible(targetNumbers, candidateNumbers) {
  const t = [...new Set(targetNumbers)].sort((a, b) => a - b);
  const c = [...new Set(candidateNumbers)].sort((a, b) => a - b);
  if (t.length === 0 && c.length === 0) return true;
  if (t.length === 0) return c.every(n => n === 1);
  if (c.length === 0) return t.every(n => n === 1);
  return t.length === c.length && t.every((n, i) => n === c[i]);
}

function containsPhrase(haystack, needle) {
  if (!Array.isArray(needle) || needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function subtractWords(targetWords, candidateWords) {
  const counts = new Map();
  for (const w of candidateWords) counts.set(w, (counts.get(w) || 0) + 1);

  let covered = true;
  for (const w of targetWords) {
    const n = counts.get(w) || 0;
    if (n === 0) {
      covered = false;
      break;
    }
    counts.set(w, n - 1);
  }

  const extras = [];
  for (const [w, n] of counts.entries()) {
    for (let i = 0; i < n; i++) extras.push(w);
  }
  return { covered, extras };
}

function isTruncatedPrefix(targetWords, candidateWords) {
  if (candidateWords.length < 3) return false;
  if (targetWords.length < candidateWords.length) return false;
  if (candidateWords.join('').length < 12) return false;

  const last = candidateWords.length - 1;
  for (let i = 0; i < last; i++) {
    if (targetWords[i] !== candidateWords[i]) return false;
  }

  const candidateLast = candidateWords[last];
  const targetLast = targetWords[last];
  if (candidateLast === targetLast) return targetWords.length > candidateWords.length;

  // A truncated site title often ends in a single letter that is the first
  // letter of the (cut-off) target word, e.g. "A Gyűrűk Ura: A Gyűrű S" for
  // "…A Gyűrű Szövetsége".  Only accept it when every previous word matched.
  if (candidateLast.length === 1 && targetLast && targetLast.startsWith(candidateLast)) {
    return true;
  }
  return false;
}

function evaluateAgainstTitle(segment, target, options) {
  const year = options.year ? parseInt(options.year, 10) : null;
  const titleYears = options.titleYears || new Set();
  const altWords = options.altWords || new Set();

  const targetWords = wordsOf(target);
  if (targetWords.length === 0) {
    // Numeric-only titles such as "1917" or "2012".
    const targetNumbers = numbersOf(target, { titleYears });
    const candidateNumbers = numbersOf(segment, { isSeries: options.isSeries, titleYears });
    if (targetNumbers.length === 0 || !numbersCompatible(targetNumbers, candidateNumbers)) {
      return null;
    }
    const years = collectYears(segment).filter(y => !titleYears.has(y));
    if (year && years.length > 0 && !years.some(y => Math.abs(y - year) <= 1)) return null;
    return {
      ok: true,
      score: 1,
      reason: 'numeric_title',
      target,
      segment,
      candidateNumbers,
      targetNumbers,
      years,
      yearEvidence: years.length > 0,
      truncated: false
    };
  }

  const candidateWords = wordsOf(segment);
  if (candidateWords.length === 0) return null;

  const targetNumbers = numbersOf(target, { titleYears });
  const candidateNumbers = numbersOf(segment, { isSeries: options.isSeries, titleYears });
  if (!numbersCompatible(targetNumbers, candidateNumbers)) return null;

  const years = collectYears(segment).filter(y => !titleYears.has(y));
  if (year && years.length > 0 && !years.some(y => Math.abs(y - year) <= 1)) return null;

  const { covered, extras } = subtractWords(targetWords, candidateWords);
  const truncated = !covered && isTruncatedPrefix(targetWords, candidateWords);
  if (!covered && !truncated) return null;

  const extraRatio = candidateWords.length > 0 ? extras.length / candidateWords.length : 0;
  const altCovered = extras.length > 0 && extras.every(w => altWords.has(w));
  const yearEvidence = years.length > 0 && (!year || years.some(y => Math.abs(y - year) <= 1));

  let score = 0;
  let reason = '';
  if (truncated) {
    score = 0.8;
    reason = 'truncated_title';
  } else if (extras.length === 0) {
    score = 1;
    reason = 'exact_title';
  } else if (altCovered) {
    score = 0.95;
    reason = 'alt_title';
  } else if (options.isSeries) {
    // For series, extra words after the base title almost always mean a
    // different show ("The Walking Dead" vs "The Walking Dead: Daryl Dixon").
    // Ha viszont a cím explicit évad/rész jelölőt tartalmaz, az extra szavak
    // a rész címéhez/kiadásához tartoznak (pl. "South Park - S27E02 - Got A Nut").
    if (!hasEpisodeMarker(segment)) return null;
    score = 0.95;
    reason = 'episode_marker';
  } else if (yearEvidence && (extraRatio <= 0.7 || containsPhrase(candidateWords, targetWords))) {
    score = 0.9;
    reason = 'title_and_year';
  } else if (extraRatio <= 0.34) {
    score = 0.85;
    reason = 'title_subtitle';
  }

  if (score === 0) return null;

  return {
    ok: true,
    score,
    reason,
    target,
    segment,
    candidateNumbers,
    targetNumbers,
    years,
    yearEvidence,
    truncated
  };
}

/**
 * Analyze one candidate title against one or more accepted titles.
 *
 * @param {string} candidateTitle  title of the stream/page being checked
 * @param {string[]} targetTitles  Hungarian, English and alternative titles
 * @param {object} options        { year, isSeries, strict }
 */
function analyzeCandidate(candidateTitle, targetTitles, options = {}) {
  const titles = [...new Set((targetTitles || []).map(t => String(t || '').trim()).filter(Boolean))];
  const titleYears = new Set();
  for (const t of titles) for (const y of collectYears(t)) titleYears.add(y);

  const altWords = new Set();
  for (const t of titles) for (const w of wordsOf(t)) altWords.add(w);

  let best = null;
  for (const segment of splitSegments(candidateTitle)) {
    for (const target of titles) {
      const result = evaluateAgainstTitle(segment, target, {
        ...options,
        titleYears,
        altWords
      });
      if (!result) continue;
      if (!best || result.score > best.score) best = result;
    }
  }

  if (!best) {
    const years = collectYears(candidateTitle).filter(y => !titleYears.has(y));
    return {
      ok: false,
      score: 0,
      reason: 'title_mismatch',
      years,
      yearEvidence: Boolean(options.year && years.some(y => Math.abs(y - parseInt(options.year, 10)) <= 1))
    };
  }

  return best;
}

/** Backwards-compatible helper used by all scrapers. */
function isTitleMatch(targetTitle, candidateTitle, targetYear, isSeries = false) {
  if (!targetTitle || !candidateTitle) return false;
  const result = analyzeCandidate(candidateTitle, [targetTitle], {
    year: targetYear,
    isSeries
  });
  return Boolean(result.ok);
}

/** True when the candidate title explicitly contains the target year (±1). */
function hasYearInTitle(candidateTitle, targetYear, targetTitle = '') {
  if (!candidateTitle || !targetYear) return false;
  const tYear = parseInt(targetYear, 10);
  if (isNaN(tYear)) return false;
  const titleYears = new Set(collectYears(targetTitle || ''));
  return collectYears(candidateTitle)
    .filter(y => !titleYears.has(y))
    .some(y => Math.abs(y - tYear) <= 1);
}

module.exports = {
  normalize,
  wordsOf,
  numbersOf,
  collectYears,
  numbersCompatible,
  analyzeCandidate,
  isTitleMatch,
  hasYearInTitle,
  episodeContradicts,
  splitSegments
};
