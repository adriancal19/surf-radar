// Turns plain numbers plus a profile into a 1–5 score. No fetching and no page drawing,
// so it's easy to test and to reuse in the Phase 3 alert job.

const MIN_SCORE = 1;
const MAX_SCORE = 5;

// Reads a value off a list of [x, y] points, with straight lines between them.
// Flat before the first point and after the last.
export function interpolate(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (x <= x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return points[points.length - 1][1];
}

// Mostly wind chop with onshore or strong wind on top, or strong onshore wind on its own.
// Unknown makeup only counts when the wind alone is enough.
export function isBlownOut(windChopShare, windEffect, profile) {
  const { minChopShare, maxWindEffect, strongWindEffect } = profile.blownOut;
  if (windEffect <= strongWindEffect) return true;
  return Number.isFinite(windChopShare) && windChopShare >= minChopShare && windEffect <= maxWindEffect;
}

// Score for one window of conditions, from the estimated surf at the beach plus nudges for
// how clean the sea is, what the wind is doing and the tide. Period isn't scored again: it's
// already in the surf estimate. A blown-out or shorebreak window is capped, however big.
// Returns null if there's no surf estimate.
export function scoreConditions(
  { surfHeightFt, windChopShare, windEffect = 0, blownOut = false, tideEffect = 0, shorebreak = false },
  profile,
) {
  if (!Number.isFinite(surfHeightFt)) return null;
  if (surfHeightFt < profile.minSurfFt) return MIN_SCORE;

  const size = interpolate(profile.sizeCurve, surfHeightFt);
  // Unknown makeup leaves the score alone rather than counting as clean or choppy.
  const clean = Number.isFinite(windChopShare) ? interpolate(profile.chopCurve, windChopShare) : 0;
  const nudge = Math.min(profile.maxBonus, clean + windEffect) + tideEffect;
  let ceiling = MAX_SCORE;
  if (blownOut) ceiling = Math.min(ceiling, profile.blownOut.maxScore);
  if (shorebreak) ceiling = Math.min(ceiling, profile.shorebreak.maxScore);
  return Math.min(ceiling, Math.max(MIN_SCORE, size + nudge));
}

// Scores each window separately, then combines them by weight. If a window has no data,
// the remaining windows make up the full weight.
export function scoreDay(conditionsByWindow, profile) {
  let total = 0;
  let totalWeight = 0;
  for (const [name, window] of Object.entries(profile.windows)) {
    const score = conditionsByWindow[name] ? scoreConditions(conditionsByWindow[name], profile) : null;
    if (score !== null) {
      total += score * window.weight;
      totalWeight += window.weight;
    }
  }
  return totalWeight > 0 ? total / totalWeight : null;
}

export const toRating = (score) => (score === null ? null : Math.round(score));

const LABELS = { 1: 'Skip it', 2: 'Marginal', 3: 'Fair', 4: 'Good', 5: 'Great' };
export const ratingLabel = (rating) => LABELS[rating] ?? 'No data';
