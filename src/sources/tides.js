// NOAA tide predictions: the times and heights of each high and low. NOAA's tide service can
// be read straight from a browser, so no scheduled job is needed.

const URL = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';

const compact = (date) => date.replaceAll('-', '');

// NOAA's answer → [{ time: 'YYYY-MM-DDTHH:MM', ft, type: 'H' | 'L' }], oldest first.
export function parseTides(json) {
  return (json?.predictions ?? [])
    .map((turn) => ({ time: turn.t.replace(' ', 'T'), ft: Number(turn.v), type: turn.type }))
    .filter((turn) => Number.isFinite(turn.ft) && (turn.type === 'H' || turn.type === 'L'));
}

// The highs and lows at each station from the day before `firstDate` through `days` days,
// in local standard or daylight time: { stationId: turns }. The day before is included so
// the first hours have a turn on each side. A station that can't be read is left out, and
// those spots carry on without tides.
export async function fetchTides(stationIds, firstDate, days) {
  const start = new Date(`${firstDate}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  const begin = compact(start.toISOString().slice(0, 10));
  const results = await Promise.all(
    [...new Set(stationIds)].map(async (station) => {
      try {
        const params = new URLSearchParams({
          product: 'predictions',
          application: 'surf-radar',
          begin_date: begin,
          range: String((days + 2) * 24),
          datum: 'MLLW',
          station,
          time_zone: 'lst_ldt',
          units: 'english',
          interval: 'hilo',
          format: 'json',
        });
        const response = await fetch(`${URL}?${params}`);
        if (!response.ok) throw new Error(`Status ${response.status}`);
        const turns = parseTides(await response.json());
        if (!turns.length) throw new Error('No predictions');
        return [station, turns];
      } catch (error) {
        console.warn(`Tides unavailable for station ${station}:`, error);
        return null;
      }
    }),
  );
  return Object.fromEntries(results.filter(Boolean));
}
