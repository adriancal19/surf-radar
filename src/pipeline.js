// Runs the steps in order: fetch → estimate surf for each model and hour → group into days →
// blend → correct → rate → label confidence.
//
// Each day keeps every stage so later phases can plug in without reshaping anything:
//   raw       per-model values for each window
//   blended   models combined
//   final     blended, with heights adjusted by the nearest buoy. Includes the surf estimate
//             that gets rated, and the wind's effect on it
//   slots     one per time of day: final values, wind, score, rating, spread and confidence
//   score     the whole day, weighted by the profile; rating is the rounded version
//   flags     notes for that day, like a tropical system that could send swell

import { averageDirection, blendReadings, blendValues, isDirectionField } from './blend.js';
import { confidenceLabel } from './confidence.js';
import { driveMinutes } from './filters.js';
import { computeBias, correctionFactor, distanceKm, distanceStrength } from './correction.js';
import { isBlownOut, scoreConditions, scoreDay, toRating } from './rating.js';
import { addSurfSeries } from './surf.js';
import { tideEffect, tideForWindow, turnsOn } from './tide.js';
import { fetchTides } from './sources/tides.js';
import { fetchBuoyData } from './sources/ndbc.js';
import { fetchTropicalData, flagsForDay } from './sources/nhc.js';
import { fetchMarine, fetchOpenMeteo } from './sources/open-meteo.js';
import { windInfo } from './wind.js';

const average = (values) => {
  const present = values.filter((value) => Number.isFinite(value));
  return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
};

// Kept here too, where the tests and older code look for it.
export { averageDirection };

// Times arrive as local strings like 2026-11-06T06:00, so no time zone math is needed.
const dateOf = (time) => time.slice(0, 10);
const hourOf = (time) => Number(time.slice(11, 13));
const localMs = (date, hour) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);

function hourIndexes(times, date, window) {
  const indexes = [];
  times.forEach((time, index) => {
    if (dateOf(time) === date && hourOf(time) >= window.startHour && hourOf(time) < window.endHour) {
      indexes.push(index);
    }
  });
  return indexes;
}

function readingsAt(modelSeries, indexes) {
  const reading = {};
  for (const [field, values] of Object.entries(modelSeries)) {
    const picked = indexes.map((index) => values[index]);
    reading[field] = isDirectionField(field) ? averageDirection(picked) : average(picked);
  }
  return reading;
}

function windAt(wind, indexes) {
  if (!wind) return { speedMph: null, directionDeg: null };
  return {
    speedMph: average(indexes.map((index) => wind.speedMph[index])),
    directionDeg: averageDirection(indexes.map((index) => wind.directionDeg[index])),
  };
}

// The adjustment for one point in time. No buoy, or a time already past, means no change.
function factorAt(buoy, hoursAhead, settings) {
  if (!buoy?.bias || hoursAhead === null) return 1;
  return correctionFactor(buoy.bias.ratio, hoursAhead, buoy.strength, settings.buoyCorrection);
}

function hoursAheadOfWindow(window, date, nowKey) {
  const nowHour = hourOf(nowKey);
  if (dateOf(nowKey) === date && nowHour >= window.endHour) return null;
  const middle = (window.startHour + window.endHour) / 2;
  return Math.max(0, (localMs(date, middle) - localMs(dateOf(nowKey), nowHour)) / 3600000);
}

// The buoy correction scales every height together, so the parts and the surf estimate
// stay in step with the total.
const HEIGHT_FIELDS = [
  'waveHeightFt',
  'windWaveHeightFt',
  'swellHeightFt',
  'secondarySwellHeightFt',
  'tertiarySwellHeightFt',
  'surfHeightFt',
];

function scaled(values, factor) {
  const result = { ...values };
  for (const field of HEIGHT_FIELDS) {
    if (Number.isFinite(values[field])) result[field] = values[field] * factor;
  }
  return result;
}

function buildDay(data, date, dayIndex, settings, profile, nowKey, buoy, tropical, drive, facingDeg, tideTurns) {
  const raw = Object.fromEntries(Object.keys(data.models).map((modelId) => [modelId, {}]));
  const blended = {};
  const final = {};
  const wind = {};
  const slots = {};
  const isToday = dateOf(nowKey) === date;
  let spreadFt = null;

  for (const [name, window] of Object.entries(profile.windows)) {
    const indexes = hourIndexes(data.times, date, window);
    for (const [modelId, series] of Object.entries(data.models)) {
      raw[modelId][name] = readingsAt(series, indexes);
    }
    const { heightSpreadFt, ...values } = blendReadings(
      Object.keys(data.models).map((modelId) => raw[modelId][name]),
    );
    blended[name] = values;
    wind[name] = windAt(data.wind, indexes);
    const windFeel = windInfo(wind[name], facingDeg, settings.wind);
    const conditions = scaled(values, factorAt(buoy, hoursAheadOfWindow(window, date, nowKey), settings));
    const tide = tideTurns ? tideForWindow(tideTurns, date, window) : null;
    const tideFeel = tideEffect(tide?.level, conditions.surfHeightFt, settings.tide);
    final[name] = {
      ...conditions,
      windEffect: windFeel?.effect ?? 0,
      blownOut: isBlownOut(conditions.windChopShare, windFeel?.effect ?? 0, profile),
      tideEffect: tideFeel.effect,
      shorebreak: tideFeel.shorebreak,
    };
    if (heightSpreadFt !== null) spreadFt = Math.max(spreadFt ?? 0, heightSpreadFt);

    const slotScore = scoreConditions(final[name], profile);
    slots[name] = {
      name,
      // Already over, so it shouldn't be suggested as a time to go.
      past: isToday && hourOf(nowKey) >= window.endHour,
      // Still going, but you couldn't get there in time for a real session.
      tooLate:
        isToday &&
        hourOf(nowKey) < window.endHour &&
        (window.endHour - hourOf(nowKey)) * 60 < drive + settings.minSurfMinutes,
      final: final[name],
      wind: wind[name],
      windKind: windFeel?.kind ?? null,
      windWarning: windFeel?.warning ?? null,
      windGood: windFeel?.good ?? null,
      tide,
      score: slotScore,
      rating: toRating(slotScore),
      spreadFt: heightSpreadFt,
      confidence: confidenceLabel({ dayIndex, spreadFt: heightSpreadFt }, settings.confidence),
    };
  }

  const score = scoreDay(final, profile);
  return {
    date,
    dayIndex,
    raw,
    blended,
    final,
    wind,
    slots,
    spreadFt,
    score,
    rating: toRating(score),
    confidence: confidenceLabel({ dayIndex, spreadFt }, settings.confidence),
    flags: flagsForDay(tropical, dayIndex, settings.tropical),
    tides: tideTurns ? turnsOn(tideTurns, date) : [],
  };
}

function buildNow(data, nowKey, buoy, settings, facingDeg) {
  const index = data.times.indexOf(nowKey);
  if (index === -1) return null;
  const readings = Object.values(data.models).map((series) => readingsAt(series, [index]));
  const { heightSpreadFt, ...values } = blendReadings(readings);
  return {
    time: nowKey,
    ...scaled(values, factorAt(buoy, 0, settings)),
    wind: windAt(data.wind, [index]),
    windKind: windInfo(windAt(data.wind, [index]), facingDeg, settings.wind)?.kind ?? null,
  };
}

// Compares one buoy's readings with the blended models at the buoy's own location.
export function buildBuoyStatus(buoy, readings, marine, settings, now) {
  if (!readings?.length) return null;
  const indexByTime = new Map(marine?.times.map((time, index) => [time, index]) ?? []);

  const modelHeightAt = (isoTime) => {
    const index = indexByTime.get(localHourKey(new Date(isoTime), settings.timezone));
    if (index === undefined) return null;
    const values = Object.values(marine.models).map((series) => series.waveHeightFt[index]);
    return blendValues(values).value;
  };

  return {
    ...buoy,
    latest: readings[0],
    bias: computeBias(readings, modelHeightAt, now, settings.buoyCorrection),
  };
}

// Adds what's specific to one spot: how far away the buoy is and how much that weakens it.
function buoyForSpot(spot, status, settings) {
  if (!status) return null;
  const km = distanceKm(spot, status);
  return { ...status, distanceKm: km, strength: distanceStrength(km, settings.buoyCorrection) };
}

export function buildSpotForecast(spot, data, settings, nowKey, buoyStatus = null, tropical = [], tideTurns = null) {
  const profile = settings.profiles[settings.activeProfile];
  const dates = [...new Set(data.times.map(dateOf))];
  const buoy = buoyForSpot(spot, buoyStatus, settings);
  const drive = driveMinutes(spot, profile.home) ?? 0;
  // A spot without its own factor is treated as fully open, facing due east.
  const facingDeg = spot.facingDeg ?? 90;
  // Surf is estimated for each model and hour first, from that model's own wave parts, then
  // blended like everything else.
  const withSurf = {
    ...data,
    models: addSurfSeries(
      data.models,
      // Swell can reach a beach best from a different direction than the beach faces, such as
      // around the Bahamas. Wind is still judged against the beach itself.
      { surfFactor: spot.surfFactor ?? 1, facingDeg: spot.swellFacingDeg ?? facingDeg, swellWindow: spot.swellWindow ?? null },
      settings.surf,
    ),
  };
  return {
    ...spot,
    buoy,
    nowFactor: factorAt(buoy, 0, settings),
    now: buildNow(withSurf, nowKey, buoy, settings, facingDeg),
    days: dates.map((date, dayIndex) =>
      buildDay(withSurf, date, dayIndex, settings, profile, nowKey, buoy, tropical, drive, facingDeg, tideTurns),
    ),
  };
}

// The current hour at the beach, in the same format as the forecast times.
export function localHourKey(date, timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:00`;
}

// Buoy trouble of any kind just means no correction. It never stops the forecast.
async function loadBuoyStatuses(buoys, settings, now) {
  const statuses = {};
  try {
    const [saved, marine] = await Promise.all([
      fetchBuoyData(settings.buoyCorrection.dataUrl),
      fetchMarine(buoys, settings),
    ]);
    buoys.forEach((buoy, index) => {
      statuses[buoy.id] = buildBuoyStatus(buoy, saved?.stations?.[buoy.id]?.readings, marine[index], settings, now);
    });
  } catch (error) {
    console.warn('Buoy comparison unavailable:', error);
  }
  return statuses;
}

export async function loadForecast(spots, buoys, settings) {
  const now = new Date();
  const nowKey = localHourKey(now, settings.timezone);
  const [data, statuses, tropical, tides] = await Promise.all([
    fetchOpenMeteo(spots, settings),
    loadBuoyStatuses(buoys, settings, now),
    fetchTropicalData(settings.tropical, now),
    // Tide trouble just means no tide effect. It never stops the forecast.
    fetchTides(
      spots.map((spot) => spot.tideStation).filter(Boolean),
      dateOf(nowKey),
      settings.forecastDays,
    ).catch(() => ({})),
  ]);
  return spots.map((spot, index) =>
    buildSpotForecast(
      spot,
      data[index],
      settings,
      nowKey,
      statuses[spot.buoyId] ?? null,
      tropical,
      tides[spot.tideStation] ?? null,
    ),
  );
}
