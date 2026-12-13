# Cam checks

`cam-checks.csv` holds real surf seen at the beach, to tune the forecast against. Most of it
comes from the daily posts of **@jupitersurfreport** (Jupiter to Juno) and
**@islandwatersportsmiami** (Haulover Inlet, filmed from Bal Harbour, plus what their captions
say about South Beach), gathered on 2026-12-13 for Sep 15 – Dec 13, 2026.

To check the site against it:

```
node scripts/check-cams.js --rows
```

For each sighting it rebuilds what the site would have said for that spot and time of day,
from Open-Meteo's record of that day's waves and wind and NOAA's tides, and compares. It uses
the models' best picture of each day rather than a forecast made days ahead, so it checks how
the site turns offshore waves into surf and a rating. The live buoy correction is left out,
since past buoy readings aren't kept. Add `--cache <folder>` to keep the downloads between runs.

A rating "matches" when a day seen as not surfable rated 1–2, marginal rated 2–3, and
surfable rated 3 or more.

## Fit of 2026-12-13

| | Before | After |
|---|---|---|
| Ratings that match what was seen | 107 of 157 (68%) | 128 of 157 (82%) |
| Jupiter, size seen ÷ site (1.00 = right) | 1.13 | 1.09 |
| Haulover, size seen ÷ site | 1.18 | 1.13 |
| South Beach, size seen ÷ site | 2.25 | 1.07 |

What changed:

- **Swell direction per spot.** South Beach and Jupiter now take swell best from the
  northeast (`swellFacingDeg` 45° and 55°). South Beach in particular kept getting knee to
  waist high on north swells the site called under a foot. Haulover blocks swell from north of
  30° (`swellWindow`), since the inlet's north jetty shelters the Bal Harbour side: its
  captions kept saying "trace of a north swell but nothing rideable here" while South Beach
  had waves. Wind is still judged against the way each beach faces.
- **Size factors.** Jupiter 0.67, Haulover 0.60, South Beach 0.57.
- **Strong onshore wind.** Of 18 sightings with 20+ mph onshore wind, all but one were
  marginal at best (the exception: Haulover on Oct 26 afternoon, head high on the outgoing
  tide), so that's now enough on its own to cap the rating at 2.
- **Shorebreak.** Clean 2–3 ft at a dawn high tide was often still surfable at Jupiter, so
  high tide now only sinks surf under about 1.75 ft.

Left as they were: how much direction matters overall and how wind chop counts against
swell (trying other values made no real difference), and the spots between Jupiter and
Haulover, which have no sightings yet.

## Still off

- **Big onshore wind swell at Jupiter reads too big** (7–9 ft where 4–6 ft was seen), though
  it now rates correctly as blown out.
- **Some clean days at Jupiter read too small**, usually long-period swell from the north.
  Sizes seen on camera vary, so a few misses are expected.
- **Poor but surfable wind-swell days at Haulover** often rate 1 where 2 would fit.
- **South Beach has only 8 sightings**, mostly secondhand from captions. More South Beach
  checks would firm up its numbers.
