// Tides, and how they change the surf. No fetching and no page drawing here, so it's easy
// to test.
//
// NOAA gives the times and heights of each high and low. In between, the water follows a
// smooth curve, close to half a cosine wave, so the level at any moment comes from the two
// turns around it.
//
// Why it matters here: at high tide, small waves roll over the sandbar without breaking and
// only dump right on the sand. Juno on Dec 9, 2026 had 1–2 ft at high tide, breaking on the
// shoreline and not surfable. Bigger waves still break out on the bar, so the effect fades
// as the surf grows.

const minutesOf = (time) => Date.parse(`${time.slice(0, 16)}:00Z`) / 60000;

// The water at one local time ('YYYY-MM-DDTHH:MM'): { ft, level, rising }, or null outside
// the turns given. level is 0 at the low and 1 at the high around it, so it compares fairly
// between big and small tides.
export function tideAt(turns, time) {
  const at = minutesOf(time);
  for (let index = 1; index < turns.length; index++) {
    const before = turns[index - 1];
    const after = turns[index];
    const start = minutesOf(before.time);
    const end = minutesOf(after.time);
    if (at < start || at > end) continue;
    const progress = (1 - Math.cos((Math.PI * (at - start)) / (end - start))) / 2;
    const ft = before.ft + (after.ft - before.ft) * progress;
    const rising = before.type === 'L';
    return { ft, level: rising ? progress : 1 - progress, rising };
  }
  return null;
}

// One time window on one day, sampled every half hour: { level, rising, high }, where level
// is the average, rising is whether the water is mostly coming in, and high is the high
// tide during the window or within an hour of it, if there is one.
export function tideForWindow(turns, date, { startHour, endHour }) {
  const samples = [];
  for (let minutes = startHour * 60; minutes <= endHour * 60; minutes += 30) {
    const time = `${date}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    const tide = tideAt(turns, time);
    if (tide) samples.push(tide);
  }
  if (!samples.length) return null;
  const from = minutesOf(`${date}T${String(startHour).padStart(2, '0')}:00`) - 60;
  const to = minutesOf(`${date}T${String(endHour).padStart(2, '0')}:00`) + 60;
  const high = turns.find((turn) => turn.type === 'H' && minutesOf(turn.time) >= from && minutesOf(turn.time) <= to);
  return {
    level: samples.reduce((sum, sample) => sum + sample.level, 0) / samples.length,
    rising: samples.filter((sample) => sample.rising).length >= samples.length / 2,
    high: high ?? null,
  };
}

// The highs and lows on one date, for showing.
export const turnsOn = (turns, date) => turns.filter((turn) => turn.time.startsWith(date));

const clamp01 = (value) => Math.min(1, Math.max(0, value));

// Points taken off for high tide on a small day, and whether it's shorebreak: { effect,
// shorebreak }. Nothing when the tide or the surf is unknown.
//   highness   0 up to rules.highFrom of the way to high tide, 1 from rules.highFull
//   smallness  1 up to rules.smallFullFt of surf, 0 from rules.smallUpToFt
export function tideEffect(level, surfFt, rules) {
  if (!Number.isFinite(level) || !Number.isFinite(surfFt)) return { effect: 0, shorebreak: false };
  const highness = clamp01((level - rules.highFrom) / (rules.highFull - rules.highFrom));
  const smallness = clamp01((rules.smallUpToFt - surfFt) / (rules.smallUpToFt - rules.smallFullFt));
  const effect = -rules.maxPenalty * highness * smallness;
  return { effect, shorebreak: effect <= rules.shorebreakEffect };
}

// "8:29 am" from 'YYYY-MM-DDTHH:MM'.
export function clockTime(time) {
  const hour = Number(time.slice(11, 13));
  return `${hour % 12 || 12}:${time.slice(14, 16)} ${hour < 12 ? 'am' : 'pm'}`;
}
