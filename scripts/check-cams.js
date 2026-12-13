// Checks the forecast against real surf seen at the beach (docs/cam-checks.csv).
// For each day in the file, it rebuilds what the site would have said for that spot and time
// of day, from Open-Meteo's record of the waves and wind that day and NOAA's tides, then
// compares. It uses the models' best picture of each day, not a forecast made days ahead,
// so it checks how the site turns offshore waves into surf and a rating, not how far ahead
// the models can see. The live buoy correction is left out, since past buoy readings aren't kept.
// Usage: node scripts/check-cams.js [--rows] [--json <path>] [--cache <folder>]
//   --rows prints every comparison; --json saves them with each day's full wave breakdown;
//   --cache keeps the downloaded data in a folder and reuses it on the next run.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { settings } from '../settings.js';
import { spots } from '../spots.js';
import { buildSpotForecast } from '../src/pipeline.js';
import { marineApiFields, parseMarineLocation, parseWindLocation } from '../src/sources/open-meteo.js';
import { parseTides } from '../src/sources/tides.js';

const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
let cacheDir = null;

// Free services drop the odd connection, so each request gets a few tries.
async function getJson(url, params, tries = 6) {
  const cacheFile = cacheDir && `${cacheDir}/${createHash('sha1').update(`${url}?${new URLSearchParams(params)}`).digest('hex')}.json`;
  if (cacheFile) {
    try {
      return JSON.parse(await readFile(cacheFile, 'utf8'));
    } catch {
      // Not saved yet.
    }
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${url}?${new URLSearchParams(params)}`, { headers: { 'User-Agent': 'surf-radar' } });
      if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
      const json = await response.json();
      if (cacheFile) {
        await mkdir(cacheDir, { recursive: true });
        await writeFile(cacheFile, JSON.stringify(json));
      }
      return json;
    } catch (error) {
      if (attempt === tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
    }
  }
}

export function parseChecks(text) {
  const lines = text.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']));
    row.note = cells.slice(header.length - 1).join(',');
    const [low, high = low] = row.size_ft.split('-').map(Number);
    row.sizeFt = row.size_ft === '' ? null : (low + high) / 2;
    return row;
  });
}

// The site's time windows, by when the clip was posted. Clips are filmed shortly before.
function windowFor(posted) {
  const hour = Number(posted.slice(0, 2));
  return hour < 10 ? 'morning' : hour < 14 ? 'midday' : 'evening';
}

// The day's waves, wind and tides at a spot, ready for buildSpotForecast.
export async function loadSpotData(spot, start, end, cache = null) {
  cacheDir = cache;
  const modelIds = settings.models.map((model) => model.id);
  const common = { latitude: spot.lat, longitude: spot.lon, start_date: start, end_date: end, timezone: settings.timezone };
  // One at a time, to go easy on the free services.
  const [marine, wind, tides] = [
    await getJson('https://marine-api.open-meteo.com/v1/marine', {
      ...common,
      hourly: marineApiFields().join(','),
      models: modelIds.join(','),
      length_unit: 'imperial',
    }),
    await getJson('https://api.open-meteo.com/v1/forecast', {
      ...common,
      hourly: 'wind_speed_10m,wind_direction_10m',
      wind_speed_unit: 'mph',
    }),
    await getJson('https://api.tidesandcurrents.noaa.gov/api/prod/datagetter', {
      product: 'predictions', application: 'surf-radar', station: spot.tideStation, datum: 'MLLW',
      begin_date: start.replaceAll('-', ''), end_date: end.replaceAll('-', ''),
      time_zone: 'lst_ldt', units: 'english', interval: 'hilo', format: 'json',
    }),
  ];
  const parsed = parseMarineLocation(marine, modelIds);
  return { start, data: { ...parsed, wind: parseWindLocation(wind, parsed.times) }, turns: parseTides(tides) };
}

// Pads by a day so the first and last days have tide turns on both sides.
const pad = (date, days) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 864e5).toISOString().slice(0, 10);

// Everything needed to check a set of rows: { spotId: loadSpotData result }.
export async function loadAll(checks, cache = null) {
  const loaded = {};
  for (const spotId of [...new Set(checks.map((row) => row.spot))]) {
    const dates = checks.filter((row) => row.spot === spotId).map((row) => row.date).sort();
    const spot = spots.find((candidate) => candidate.id === spotId);
    loaded[spotId] = await loadSpotData(spot, pad(dates[0], -1), pad(dates.at(-1), 1), cache);
  }
  return loaded;
}

// Each row with the site's slot for that spot, day and time of day, using the given settings
// and spot details, so other values can be tried without downloading again.
export function compare(checks, loaded, options = {}) {
  const useSettings = options.settings ?? settings;
  const results = [];
  for (const [spotId, { start, data, turns }] of Object.entries(loaded)) {
    const spot = options.spots?.[spotId] ?? spots.find((candidate) => candidate.id === spotId);
    const built = buildSpotForecast(spot, data, useSettings, `${start}T00:00`, null, [], turns);
    const days = new Map(built.days.map((day) => [day.date, day]));
    for (const row of checks.filter((check) => check.spot === spotId)) {
      const slot = days.get(row.date)?.slots[windowFor(row.posted)];
      if (slot) results.push({ ...row, window: slot.name, slot });
    }
  }
  return results;
}

const fmt = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : '–');
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// What a rating should be, given what people saw: not surfable 1–2, marginal 2–3, surfable 3+.
const expected = { no: [1, 2], marginal: [2, 3], yes: [3, 5] };

export const readChecks = async () =>
  parseChecks(await readFile(new URL('../docs/cam-checks.csv', import.meta.url), 'utf8'));

async function main() {
const showRows = process.argv.includes('--rows');
const jsonPath = option('--json');
const checks = await readChecks();
const results = compare(checks, await loadAll(checks, option('--cache')));

if (jsonPath) {
  const spotOf = (id) => spots.find((spot) => spot.id === id);
  await writeFile(
    jsonPath,
    JSON.stringify(results.map(({ slot, ...row }) => ({ ...row, facingDeg: spotOf(row.spot).facingDeg, surfFactor: spotOf(row.spot).surfFactor, rating: slot.rating, final: slot.final, wind: slot.wind, windKind: slot.windKind, tide: slot.tide }))),
  );
}

if (showRows) {
  console.log('spot          date       window   seen        surfable  | site: surf  rating  chop  wind            tide  flags');
  for (const { spot, date, window, size_ft, surface, surfable, slot } of results) {
    const flags = [slot.final.blownOut && 'blown out', slot.final.shorebreak && 'shorebreak'].filter(Boolean).join(', ');
    const wind = `${fmt(slot.wind.speedMph, 0)} mph ${slot.windKind ?? ''}`;
    console.log(
      `${spot.padEnd(13)} ${date} ${window.padEnd(8)} ${`${size_ft} ft ${surface}`.padEnd(20)} ${surfable.padEnd(9)} | ` +
        `${fmt(slot.final.surfHeightFt).padStart(4)} ft  ${String(slot.rating ?? '–').padStart(3)}    ${fmt(slot.final.windChopShare, 2)}  ${wind.padEnd(15)} ${fmt(slot.tide?.level, 2)}  ${flags}`,
    );
  }
}

console.log('\nSummary by spot');
for (const spotId of [...new Set(results.map((row) => row.spot))]) {
  const rows = results.filter((row) => row.spot === spotId && row.sizeFt !== null);
  const waves = rows.filter((row) => row.sizeFt >= 1);
  const flat = rows.filter((row) => row.sizeFt < 0.75);
  const ratio = waves.length ? Math.exp(median(waves.map((row) => Math.log((row.sizeFt + 0.5) / (row.slot.final.surfHeightFt + 0.5))))) : null;
  const ratingRows = results.filter((row) => row.spot === spotId && expected[row.surfable] && Number.isFinite(row.slot.rating));
  const fair = ratingRows.filter((row) => row.slot.rating >= expected[row.surfable][0] && row.slot.rating <= expected[row.surfable][1]);
  const tooHigh = ratingRows.filter((row) => row.slot.rating > expected[row.surfable][1]);
  const tooLow = ratingRows.filter((row) => row.slot.rating < expected[row.surfable][0]);
  console.log(`\n${spotId}: ${results.filter((row) => row.spot === spotId).length} checks`);
  console.log(`  size on days with waves (${waves.length}): seen ÷ site, middle value ${fmt(ratio, 2)} (1.00 = right on; above 1 = site too small)`);
  console.log(`  flat days (${flat.length}): site said ${fmt(median(flat.map((row) => row.slot.final.surfHeightFt)))} ft in the middle, ${flat.filter((row) => row.slot.final.surfHeightFt >= 1).length} of them 1 ft or more`);
  console.log(`  rating matches what was seen: ${fair.length} of ${ratingRows.length}; too high ${tooHigh.length}, too low ${tooLow.length}`);
}
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
