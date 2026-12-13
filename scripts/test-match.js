'use strict';

const assert = require('assert');
const { isTitleMatch, analyzeCandidate } = require('../src/utils/match');

const cases = [
  // [target, candidate, year, isSeries, expected, label]
  ['Shrek', 'Shrek', 2001, false, true, 'exact base title'],
  ['Shrek', 'SHREK - 2001', 2001, false, true, 'title + correct year'],
  ['Shrek', 'Shrek a vége, fuss el véle - Teljes Film - /720p/', 2001, false, false, 'wrong sequel (no year evidence)'],
  ['Shrek', 'Harmadik Shrek', 2001, false, false, 'wrong sequel (ordinal)'],
  ['Shrek 2', 'Shrek 2 (2004)', 2004, false, true, 'exact sequel'],
  ['Shrek 2', 'Shrek 3', 2007, false, false, 'different sequel number'],
  ['Toy Story 4', 'Toy Story 2', 2019, false, false, 'wrong part 2'],
  ['Toy Story 4', 'Toy Story 3', 2019, false, false, 'wrong part 3'],
  ['Toy Story 4', 'Toy Story 4 (2019)', 2019, false, true, 'correct part 4'],
  ['Toy Story 4', 'Toy Story – Játékháború 4 2019', 2019, false, true, 'correct part 4 with subtitle'],
  ['A vad robot', 'A Vad Robot | The Wild Robot (2024) - 1080p / Magyar Szinkron', 2024, false, true, 'HU + EN alt title'],
  ['The Matrix', 'Matrix 1. beepulsz a rendszerbe 1999 hbo vhs hun', 1999, false, true, 'title + year, VHS tagline'],
  ['Bosszúállók', 'Bosszúállók: Végjáték', 2012, false, false, 'other Avengers film'],
  ['Bosszúállók', 'Bosszúállók: Végjáték (2019)', 2012, false, false, 'other Avengers film with wrong year'],
  ['Harry Potter és a bölcsek köve', 'Harry Potter és a titkok kamrája', 2001, false, false, 'other Harry Potter film'],
  ['Harry Potter és a Halál ereklyéi 2. rész', 'Harry Potter és a Halál ereklyéi 2. rész', 2011, false, true, 'exact part 2'],
  ['Harry Potter és a Halál ereklyéi 2. rész', 'Harry Potter és a Halál ereklyéi 1. rész', 2011, false, false, 'other Deathly Hallows part'],
  ['Jégkorszak 2. – Az olvadás', 'Jégkorszak 2. – Az olvadás (2006)', 2006, false, true, 'exact Hungarian title'],
  ['Jégkorszak 2', 'Jégkorszak 2. – Az olvadás 2006', 2006, false, true, 'short title + subtitle + year'],
  ['A Gyűrűk Ura: A Gyűrű Szövetsége', 'A Gyűrűk Ura: A Gyűrű S', 2001, false, true, 'truncated site title'],
  ['Trónok harca', 'Trónok harca 1. évad 1. rész', 2011, true, true, 'series episode marker'],
  ['Stranger Things', 'Stranger Things 4. évad 1. rész', 2016, true, true, 'series season 4'],
  ['Jóbarátok', 'Tatonka Történetei 17 - Jóbarátok', 1994, true, false, 'other show with matching word'],
  ['Jóbarátok', 'Jóbarátok', 1994, true, true, 'series bare title (episode resolved by scraper)'],
  ['1917', '1917', 2019, false, true, 'numeric-only title'],
  ['1917', '1917 (2019)', 2019, false, true, 'numeric title + year'],
  ['1917', '2012', 2019, false, false, 'different numeric title'],
  ["Ocean's Eleven", "Ocean's 11", 2001, false, true, 'number word vs digit'],
  ['Rocky IV', 'Rocky 4', 1985, false, true, 'roman numeral vs digit'],
  ['The Walking Dead', 'The Walking Dead: The O', 2010, true, false, 'spinoff truncated title'],
  ['The Walking Dead', 'The Walking Dead: Daryl Dixon', 2010, true, false, 'spinoff Daryl Dixon'],
  ['The Walking Dead', 'The Walking Dead: The Ones Who Live', 2010, true, false, 'spinoff Ones Who Live'],
  ['The Walking Dead', 'The Walking Dead: Dead City', 2010, true, false, 'spinoff Dead City'],
  ['The Walking Dead', 'The Walking Dead 1. Évad 1. Epizód', 2010, true, true, 'main series episode marker'],
  ['The Walking Dead', 'The Walking Dead', 2010, true, true, 'main series bare title']
];

let failed = 0;
for (const [target, candidate, year, isSeries, expected, label] of cases) {
  const actual = isTitleMatch(target, candidate, year, isSeries);
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  -> ${actual} (expected ${expected})`);
}

// analyzeCandidate with several accepted titles (HU + EN)
const multi = analyzeCandidate(
  'A Vad Robot | The Wild Robot (2024) - 1080p',
  ['A vad robot', 'The Wild Robot'],
  { year: '2024' }
);
assert(multi.ok, 'multi-title match should succeed');
console.log(`PASS  multi-title analyze score=${multi.score} reason=${multi.reason}`);

const wrong = analyzeCandidate('Shrek a vége, fuss el véle - Teljes Film', ['Shrek'], { year: '2001' });
assert(!wrong.ok, 'wrong sequel must be rejected');
console.log('PASS  wrong sequel rejected by analyzeCandidate');

// Series episode contradiction (only explicit wrong markers reject)
const { episodeContradicts } = require('../src/utils/match');
const epCases = [
  ['Trónok harca 1. Évad 1. Epizód', 1, 1, false, 'matching episode'],
  ['Trónok harca 2. Évad 1. Epizód', 1, 1, true, 'wrong season'],
  ['Trónok harca 1. Évad 2. Epizód', 1, 1, true, 'wrong episode'],
  ['Stranger Things S04E01', 4, 1, false, 'SxxExx matching'],
  ['Stranger Things S03E01', 4, 1, true, 'SxxExx wrong season'],
  ['🎬 Stranger Things', 4, 1, false, 'silent title is not a contradiction'],
  ['Különös dolgok 4. Évad 1. Epizód', 4, 1, false, 'translated title, matching episode']
];
for (const [title, s, e, expected, label] of epCases) {
  const actual = episodeContradicts(title, s, e, '');
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} -> ${actual} (expected ${expected})`);
}

// Page-level verification
const { checkPageMetadata } = require('../src/scrapers/videa');

const pageCases = [
  {
    html: '<html><head><title>A vad robot (2024) teljes film</title></head></html>',
    meta: { type: 'movie', hungarianTitle: 'A vad robot', englishTitle: 'The Wild Robot', year: '2024' },
    match: true,
    verified: true,
    label: 'correct page title + year'
  },
  {
    html: '<html><head><title>Shrek a vége, fuss el véle (2010)</title></head></html>',
    meta: { type: 'movie', hungarianTitle: 'Shrek', englishTitle: 'Shrek', year: '2001' },
    match: false,
    verified: true,
    label: 'wrong sequel page title'
  },
  {
    html: '<html><head><title>Toy Story 2 (1999) - OnlineFilmek</title></head></html>',
    meta: { type: 'movie', hungarianTitle: 'Toy Story 4', englishTitle: 'Toy Story 4', year: '2019' },
    match: false,
    verified: true,
    label: 'wrong part page title'
  },
  {
    html: '<html><head><title>Teljes filmek magyarul online</title></head></html>',
    meta: { type: 'movie', hungarianTitle: 'A vad robot', englishTitle: 'The Wild Robot', year: '2024' },
    match: true,
    verified: false,
    label: 'generic page title (no evidence, not a mismatch)'
  }
];

for (const c of pageCases) {
  const r = checkPageMetadata(c.html, c.meta);
  const ok = r.match === c.match && r.verified === c.verified;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.label} -> match=${r.match} verified=${r.verified} reason=${r.reason || '-'}`);
}

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll matcher tests passed.');
