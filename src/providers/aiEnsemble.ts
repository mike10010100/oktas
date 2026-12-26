/**
 * Global 10-Day Multi-Model Ensemble Intelligence Engine:
 * Lazily fetches 6 global operational ensembles in ONE free CORS-enabled Open-Meteo call:
 * - Google DeepMind WeatherNext 2 (64 AI runs, 10d)
 * - ECMWF IFS 0.25° "Euro" (51 physics runs, 10d)
 * - ECMWF AIFS 0.25° "Euro AI" (51 AI runs, 10d)
 * - DWD ICON-EPS (40 German global physics runs, 7d)
 * - NOAA GEFS / US GFS (31 physics runs, 10d)
 * - ECCC GEM Global (21 Canadian physics runs, 10d)
 * = Up to 258 global ensemble trajectories (Days 1–7) and 218 trajectories (Days 8–10).
 *
 * Zero passive cold-load requests: only queried on demand when inspecting a location's
 * 10-Day Models tab, with 30-minute spatial caching and bounded LRU eviction.
 */

import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type {
  AiEnsembleDay,
  AiEnsembleForecast,
  EnsembleConfidenceTier,
  EnsembleModelDaySummary,
  EnsembleModelFilter,
  EnsembleModelKey,
  EnsembleQuantiles,
  EnsembleScenarioSignal,
  UnitsSystem,
} from '../types/radar';

const ENSEMBLE_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 24;
const FORECAST_DAYS = 10;

export interface EnsembleModelSpec {
  id: EnsembleModelKey;
  apiParam: string;
  responseSuffix: string;
  label: string;
  shortLabel: string;
  kind: 'ai' | 'physics';
  /** Flagship models checked for cross-model divergence headlines */
  isFlagship: boolean;
}

export const ENSEMBLE_MODEL_SPECS: readonly EnsembleModelSpec[] = [
  {
    id: 'euro-ifs',
    apiParam: 'ecmwf_ifs025',
    responseSuffix: 'ecmwf_ifs025_ensemble',
    label: 'Euro IFS',
    shortLabel: 'Euro IFS',
    kind: 'physics',
    isFlagship: true,
  },
  {
    id: 'euro-aifs',
    apiParam: 'ecmwf_aifs025',
    responseSuffix: 'ecmwf_aifs025_ensemble',
    label: 'Euro AIFS',
    shortLabel: 'Euro AIFS',
    kind: 'ai',
    isFlagship: true,
  },
  {
    id: 'wn2',
    apiParam: 'google_weathernext2_ensemble',
    responseSuffix: 'google_weathernext2_ensemble',
    label: 'WeatherNext 2',
    shortLabel: 'WeatherNext 2',
    kind: 'ai',
    isFlagship: true,
  },
  {
    id: 'gfs',
    apiParam: 'gfs_seamless',
    responseSuffix: 'ncep_gefs_seamless',
    label: 'US GFS',
    shortLabel: 'US GFS',
    kind: 'physics',
    isFlagship: true,
  },
  {
    id: 'icon',
    apiParam: 'icon_seamless',
    responseSuffix: 'icon_seamless_eps',
    label: 'DWD ICON',
    shortLabel: 'ICON',
    kind: 'physics',
    isFlagship: false,
  },
  {
    id: 'gem',
    apiParam: 'gem_global',
    responseSuffix: 'gem_global_ensemble',
    label: 'Canada GEM',
    shortLabel: 'GEM',
    kind: 'physics',
    isFlagship: false,
  },
] as const;

const MODELS_QUERY_PARAM = ENSEMBLE_MODEL_SPECS.map((m) => m.apiParam).join(',');

const cache = new Map<string, AiEnsembleForecast>();
const inflight = new Map<string, Promise<AiEnsembleForecast | null>>();

function cacheKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function setCached(key: string, val: AiEnsembleForecast): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function getCachedAiEnsemble(lat: number, lon: number): AiEnsembleForecast | null {
  const key = cacheKey(lat, lon);
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.fetchedAtMs > ENSEMBLE_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeDist(values: number[]): EnsembleQuantiles {
  if (values.length === 0) {
    return { p10: 0, p50: 0, p90: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  return {
    p10: quantile(sorted, 0.1),
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    mean: sum / sorted.length,
  };
}

function medianOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return quantile(sorted, 0.5);
}

function collectSeriesByModel(
  daily: Record<string, unknown>,
  variable: string,
  modelSuffix: string,
): number[][] {
  const out: number[][] = [];
  for (const [key, raw] of Object.entries(daily)) {
    if (!key.startsWith(variable) || !key.endsWith(modelSuffix) || !Array.isArray(raw)) {
      continue;
    }
    const middle = key.slice(variable.length, key.length - modelSuffix.length);
    if (middle !== '_' && !/^_member\d+_$/.test(middle)) {
      continue;
    }
    out.push(raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN)));
  }
  return out;
}

function valuesAtDay(seriesList: number[][], dayIdx: number): number[] {
  const vals: number[] = [];
  for (let i = 0; i < seriesList.length; i++) {
    const v = seriesList[i][dayIdx];
    if (Number.isFinite(v)) vals.push(v);
  }
  return vals;
}

function formatDayShort(dateStr: string, dayIdx: number): string {
  if (dayIdx === 0) return 'Today';
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return dateStr;
  const d = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  return d.toLocaleDateString(undefined, { weekday: 'short' });
}

function fmtAmount(mm: number, isSnow: boolean, units: UnitsSystem): string {
  if (isSnow) {
    if (units === 'imperial') {
      const inches = mm / 2.54;
      return inches < 0.5 ? '<0.5"' : `${inches.toFixed(1)}"`;
    }
    return mm < 1 ? '<1 cm' : `${mm.toFixed(1)} cm`;
  }
  if (units === 'imperial') {
    const inches = mm / 25.4;
    return inches < 0.05 ? '<0.05"' : `${inches.toFixed(2)}"`;
  }
  return mm < 1 ? '<1 mm' : `${mm.toFixed(0)} mm`;
}

export interface SelectedModelDayStats {
  memberCount: number;
  tempMaxC: EnsembleQuantiles;
  tempMinC: EnsembleQuantiles;
  precipMm: EnsembleQuantiles;
  snowCm: EnsembleQuantiles;
  windMaxKmh: EnsembleQuantiles;
  wetPct: number;
  snowPct: number;
}

/**
 * Returns the daily ensemble quantiles & precip odds for either the full 6-model global
 * consensus (`'all'`) or a single chosen operational model (e.g. `'euro-ifs'`, `'wn2'`, `'gfs'`).
 */
export function selectModelStatsForDay(
  day: AiEnsembleDay | undefined,
  filter: EnsembleModelFilter,
): SelectedModelDayStats | null {
  if (!day) return null;
  if (filter === 'all') {
    return {
      memberCount: day.memberCount,
      tempMaxC: day.tempMaxC,
      tempMinC: day.tempMinC,
      precipMm: day.precipMm,
      snowCm: day.snowCm,
      windMaxKmh: day.windMaxKmh,
      wetPct: day.wetPct,
      snowPct: day.snowPct,
    };
  }
  const m = day.models[filter];
  if (!m || m.memberCount === 0) return null;
  return {
    memberCount: m.memberCount,
    tempMaxC: m.tempMaxC,
    tempMinC: m.tempMinC,
    precipMm: m.precipMm,
    snowCm: m.snowCm,
    windMaxKmh: m.windMaxKmh,
    wetPct: m.wetPct,
    snowPct: m.snowPct,
  };
}

/**
 * Formats a plain-English scenario callout localized to the user's Imperial or Metric units.
 */
export function formatEnsembleScenarioText(
  day: AiEnsembleDay,
  units: UnitsSystem,
): string | null {
  const sc = day.scenario;
  if (!sc) return null;

  if (sc.kind === 'rain-snow-split') {
    const snowPct = sc.snowPct ?? day.snowPct;
    const rainPct = sc.rainPct ?? Math.max(0, day.wetPct - snowPct);
    const dryPct = sc.dryPct ?? Math.max(0, 100 - snowPct - rainPct);
    const snowAmt =
      sc.snowClusterMedianCm && sc.snowClusterMedianCm >= 0.5
        ? ` (~${fmtAmount(sc.snowClusterMedianCm, true, units)})`
        : '';
    const dryPart = dryPct >= 10 ? `, and ${dryPct}% stay dry` : '';
    return `Rain/snow line uncertainty: ${snowPct}% of ${day.memberCount} runs drop snow${snowAmt}, ${rainPct}% stay rain${dryPart}.`;
  }

  if (sc.kind === 'track-split') {
    const wetPct = sc.wetPct ?? day.wetPct;
    const dryPct = sc.dryPct ?? Math.max(0, 100 - wetPct);
    const wetAmt =
      sc.wetClusterMedianMm && sc.wetClusterMedianMm >= 1
        ? ` (~${fmtAmount(sc.wetClusterMedianMm, false, units)})`
        : '';
    return `Storm track split: ${wetPct}% of ${day.memberCount} runs bring measurable precip${wetAmt}, while ${dryPct}% keep it dry.`;
  }

  if (sc.kind === 'model-divergence' && sc.divergence) {
    const div = sc.divergence;
    if (div.metric === 'precip') {
      return `Models diverge on storm strength: ${div.highLabel} median ${fmtAmount(div.highVal, false, units)} vs ${div.lowLabel} ${fmtAmount(div.lowVal, false, units)}.`;
    }
    const fmtT = (c: number) =>
      units === 'imperial' ? `${Math.round((c * 9) / 5 + 32)}°F` : `${Math.round(c)}°C`;
    return `Models diverge on temps: ${div.highLabel} high ${fmtT(div.highVal)} vs ${div.lowLabel} ${fmtT(div.lowVal)}.`;
  }

  return sc.summary;
}

interface ModelDayRaw {
  spec: EnsembleModelSpec;
  max: number[];
  min: number[];
  precip: number[];
  snow: number[];
  wind: number[];
}

function classifyDay(dayIdx: number, date: string, perModel: ModelDayRaw[]): AiEnsembleDay {
  const allMax: number[] = [];
  const allMin: number[] = [];
  const allPrecip: number[] = [];
  const allSnow: number[] = [];
  const allWind: number[] = [];

  let pairedTotal = 0;
  let rainOnlyCount = 0;
  let snowCountPaired = 0;
  let dryPairedCount = 0;

  const models: Partial<Record<EnsembleModelKey, EnsembleModelDaySummary>> = {};

  for (const entry of perModel) {
    const mCount = Math.max(entry.max.length, entry.precip.length);
    if (mCount === 0) continue;

    for (let i = 0; i < entry.max.length; i++) allMax.push(entry.max[i]);
    for (let i = 0; i < entry.min.length; i++) allMin.push(entry.min[i]);
    for (let i = 0; i < entry.precip.length; i++) allPrecip.push(entry.precip[i]);
    for (let i = 0; i < entry.snow.length; i++) allSnow.push(entry.snow[i]);
    for (let i = 0; i < entry.wind.length; i++) allWind.push(entry.wind[i]);

    // Pair precip & snow strictly within each model so heterogeneous member counts never misalign
    const mPairCount = Math.min(entry.precip.length, entry.snow.length);
    let mSnowCount = 0;
    for (let i = 0; i < mPairCount; i++) {
      const p = entry.precip[i];
      const s = entry.snow[i];
      pairedTotal++;
      if (s >= 0.5) {
        snowCountPaired++;
        mSnowCount++;
      } else if (p >= 0.5) {
        rainOnlyCount++;
      } else {
        dryPairedCount++;
      }
    }

    const mWetCount = entry.precip.filter((v) => v >= 0.5).length;
    models[entry.spec.id] = {
      id: entry.spec.id,
      label: entry.spec.label,
      shortLabel: entry.spec.shortLabel,
      kind: entry.spec.kind,
      memberCount: mCount,
      tempMaxC: summarizeDist(entry.max),
      tempMinC: summarizeDist(entry.min),
      precipMm: summarizeDist(entry.precip),
      snowCm: summarizeDist(entry.snow),
      windMaxKmh: summarizeDist(entry.wind),
      wetPct: entry.precip.length > 0 ? Math.round((mWetCount / entry.precip.length) * 100) : 0,
      snowPct:
        mPairCount > 0
          ? Math.round((mSnowCount / mPairCount) * 100)
          : entry.snow.length > 0
            ? Math.round((entry.snow.filter((v) => v >= 0.5).length / entry.snow.length) * 100)
            : 0,
    };
  }

  const tempMaxC = summarizeDist(allMax);
  const tempMinC = summarizeDist(allMin);
  const precipMm = summarizeDist(allPrecip);
  const snowCm = summarizeDist(allSnow);
  const windMaxKmh = summarizeDist(allWind);

  const memberCount = Math.max(allMax.length, allPrecip.length);
  const wn2Summary = models.wn2;
  const aifsSummary = models['euro-aifs'];
  const wn2MemberCount = wn2Summary?.memberCount ?? 0;
  const aifsMemberCount = aifsSummary?.memberCount ?? 0;

  const wetMembers = allPrecip.filter((v) => v >= 0.5);
  const heavyWetMembers = allPrecip.filter((v) => v >= 2.5);
  const dryMembers = allPrecip.filter((v) => v < 0.5);
  const snowMembers = allSnow.filter((v) => v >= 0.5);

  const wetPct =
    allPrecip.length > 0 ? Math.round((wetMembers.length / allPrecip.length) * 100) : 0;
  const dryPct =
    pairedTotal > 0
      ? Math.round((dryPairedCount / pairedTotal) * 100)
      : allPrecip.length > 0
        ? Math.round((dryMembers.length / allPrecip.length) * 100)
        : 0;
  const snowPct =
    pairedTotal > 0
      ? Math.round((snowCountPaired / pairedTotal) * 100)
      : allSnow.length > 0
        ? Math.round((snowMembers.length / allSnow.length) * 100)
        : 0;
  const rainPct =
    pairedTotal > 0
      ? Math.round((rainOnlyCount / pairedTotal) * 100)
      : Math.max(0, wetPct - snowPct);

  // Measure cross-model divergence across the 4 flagship global ensembles (Euro IFS, Euro AIFS, WN2, GFS)
  const flagships = ENSEMBLE_MODEL_SPECS.filter((s) => s.isFlagship)
    .map((s) => models[s.id])
    .filter((m): m is EnsembleModelDaySummary => Boolean(m && m.memberCount > 0));

  let maxTempDiffC = 0;
  let tempHighModel: EnsembleModelDaySummary | null = null;
  let tempLowModel: EnsembleModelDaySummary | null = null;
  let maxPrecipDiffMm = 0;
  let maxPrecipRatio = 1;
  let precipHighModel: EnsembleModelDaySummary | null = null;
  let precipLowModel: EnsembleModelDaySummary | null = null;

  if (flagships.length >= 2) {
    let hiT = flagships[0];
    let loT = flagships[0];
    let hiP = flagships[0];
    let loP = flagships[0];
    for (let i = 1; i < flagships.length; i++) {
      const m = flagships[i];
      if (m.tempMaxC.p50 > hiT.tempMaxC.p50) hiT = m;
      if (m.tempMaxC.p50 < loT.tempMaxC.p50) loT = m;
      if (m.precipMm.p50 > hiP.precipMm.p50) hiP = m;
      if (m.precipMm.p50 < loP.precipMm.p50) loP = m;
    }
    maxTempDiffC = hiT.tempMaxC.p50 - loT.tempMaxC.p50;
    tempHighModel = hiT;
    tempLowModel = loT;
    maxPrecipDiffMm = hiP.precipMm.p50 - loP.precipMm.p50;
    maxPrecipRatio = hiP.precipMm.p50 / Math.max(1, loP.precipMm.p50);
    precipHighModel = hiP;
    precipLowModel = loP;
  }

  const tempSpreadC = tempMaxC.p90 - tempMaxC.p10;
  const precipSpreadMm = precipMm.p90 - precipMm.p10;

  let scenario: EnsembleScenarioSignal | null = null;

  // 1. Rain / Snow boundary split
  if (wetPct >= 35 && snowPct >= 15 && rainPct >= 15) {
    const snowClusterMedianCm = medianOrNull(snowMembers) ?? 0;
    scenario = {
      kind: 'rain-snow-split',
      badge: 'Rain/Snow Split',
      summary: `${snowPct}% of ${memberCount} runs predict snow vs ${rainPct}% rain.`,
      snowPct,
      rainPct,
      dryPct,
      snowClusterMedianCm,
    };
  }
  // 2. Storm track bimodal split
  else if (
    wetPct >= 25 &&
    wetPct <= 75 &&
    dryPct >= 22 &&
    heavyWetMembers.length >= Math.max(12, Math.round(allPrecip.length * 0.22)) &&
    (medianOrNull(heavyWetMembers) ?? 0) >= 6
  ) {
    const wetClusterMedianMm = medianOrNull(heavyWetMembers) ?? 0;
    scenario = {
      kind: 'track-split',
      badge: 'Track Split',
      summary: `${wetPct}% of ${memberCount} runs bring rain/snow while ${dryPct}% keep it dry.`,
      wetPct,
      dryPct,
      wetClusterMedianMm,
    };
  }
  // 3. Cross-model divergence (precip or temperature) among Euro IFS / Euro AIFS / WeatherNext 2 / GFS
  else if (
    precipHighModel &&
    precipLowModel &&
    maxPrecipDiffMm >= 12 &&
    maxPrecipRatio >= 1.65
  ) {
    scenario = {
      kind: 'model-divergence',
      badge: 'Models Split',
      summary: `${precipHighModel.shortLabel} and ${precipLowModel.shortLabel} diverge on storm strength.`,
      divergence: {
        metric: 'precip',
        highLabel: precipHighModel.shortLabel,
        highVal: precipHighModel.precipMm.p50,
        lowLabel: precipLowModel.shortLabel,
        lowVal: precipLowModel.precipMm.p50,
      },
    };
  } else if (tempHighModel && tempLowModel && maxTempDiffC >= 3.2) {
    scenario = {
      kind: 'model-divergence',
      badge: 'Models Split',
      summary: `${tempHighModel.shortLabel} and ${tempLowModel.shortLabel} diverge on temperature.`,
      divergence: {
        metric: 'temp',
        highLabel: tempHighModel.shortLabel,
        highVal: tempHighModel.tempMaxC.p50,
        lowLabel: tempLowModel.shortLabel,
        lowVal: tempLowModel.tempMaxC.p50,
      },
    };
  }

  const highPrecipUncertainty =
    precipSpreadMm >= 18 &&
    (precipMm.p10 < 5 || precipMm.p90 / Math.max(1, precipMm.p50) >= 2.0);
  let confidence: EnsembleConfidenceTier = 'high';
  if (
    scenario?.kind === 'rain-snow-split' ||
    scenario?.kind === 'track-split' ||
    tempSpreadC >= 6.0 ||
    maxTempDiffC >= 4.0 ||
    highPrecipUncertainty
  ) {
    confidence = 'low';
  } else if (
    scenario?.kind === 'model-divergence' ||
    tempSpreadC >= 3.2 ||
    maxTempDiffC >= 2.2 ||
    precipSpreadMm >= 7 ||
    (wetPct >= 25 && wetPct <= 75)
  ) {
    confidence = 'moderate';
  }

  if (!scenario && confidence === 'high' && dayIdx <= 5) {
    scenario = {
      kind: 'high-confidence',
      badge: 'High Consensus',
      summary: `Tight agreement across all ${memberCount} global Euro, AI & physics runs.`,
    };
  }

  return {
    date,
    memberCount,
    wn2MemberCount,
    aifsMemberCount,
    tempMaxC,
    tempMinC,
    precipMm,
    snowCm,
    windMaxKmh,
    wetPct,
    snowPct,
    models,
    wn2: {
      tempMaxC: wn2Summary ? wn2Summary.tempMaxC.p50 : null,
      tempMinC: wn2Summary ? wn2Summary.tempMinC.p50 : null,
      precipMm: wn2Summary ? wn2Summary.precipMm.p50 : null,
      snowCm: wn2Summary ? wn2Summary.snowCm.p50 : null,
    },
    aifs: {
      tempMaxC: aifsSummary ? aifsSummary.tempMaxC.p50 : null,
      tempMinC: aifsSummary ? aifsSummary.tempMinC.p50 : null,
      precipMm: aifsSummary ? aifsSummary.precipMm.p50 : null,
      snowCm: aifsSummary ? aifsSummary.snowCm.p50 : null,
    },
    confidence,
    scenario,
  };
}

function buildHeadline(
  days: AiEnsembleDay[],
  totalMembers: number,
  modelCount: number,
): string {
  if (days.length === 0) return '10-day global multi-model consensus ready.';

  // Prioritize actionable splits in Days 1–7 before Days 8–10 extended spread
  const nearSplitIdx = days
    .slice(0, 7)
    .findIndex(
      (d) =>
        d.scenario?.kind === 'rain-snow-split' ||
        d.scenario?.kind === 'track-split' ||
        d.scenario?.kind === 'model-divergence',
    );
  const splitIdx =
    nearSplitIdx >= 0
      ? nearSplitIdx
      : days.findIndex(
          (d) =>
            d.scenario?.kind === 'rain-snow-split' ||
            d.scenario?.kind === 'track-split' ||
            d.scenario?.kind === 'model-divergence',
        );

  if (splitIdx >= 0) {
    const d = days[splitIdx];
    const dayLbl = formatDayShort(d.date, splitIdx);
    if (d.scenario?.kind === 'rain-snow-split') {
      const rp = d.scenario.rainPct ?? Math.max(0, d.wetPct - d.snowPct);
      return `Rain/snow boundary split ${dayLbl} (${d.snowPct}% snow vs ${rp}% rain across ${d.memberCount} runs).`;
    }
    if (d.scenario?.kind === 'track-split') {
      return `Storm track uncertain ${dayLbl} (${d.wetPct}% wet vs ${Math.max(0, 100 - d.wetPct)}% dry across ${d.memberCount} runs).`;
    }
    if (d.scenario?.divergence) {
      return `${d.scenario.divergence.highLabel} & ${d.scenario.divergence.lowLabel} diverge ${dayLbl} — tap ${dayLbl} to compare all ${modelCount} models.`;
    }
    return `Models diverge ${dayLbl} — tap ${dayLbl} to compare Euro, AI & GFS runs.`;
  }

  const nearHighCount = days.slice(0, 5).filter((d) => d.confidence === 'high').length;
  if (nearHighCount >= 4) {
    return `High consensus across ${totalMembers} runs (${modelCount} global Euro, AI & physics models) through Day 5.`;
  }
  const lowIdx = days.findIndex((d) => d.confidence === 'low');
  if (lowIdx >= 0) {
    const dayLbl = formatDayShort(days[lowIdx].date, lowIdx);
    return `Good near-term agreement; wider spread by ${dayLbl} across ${totalMembers} global runs.`;
  }
  return `Solid agreement across ${totalMembers} runs from ${modelCount} global Euro, AI & physics models.`;
}

export async function fetchAiEnsembleForecast(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<AiEnsembleForecast | null> {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 85 ||
    Math.abs(lon) > 180
  ) {
    return null;
  }

  const key = cacheKey(lat, lon);
  const cached = getCachedAiEnsemble(lat, lon);
  if (cached) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const url =
    `https://ensemble-api.open-meteo.com/v1/ensemble` +
    `?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_speed_10m_max` +
    `&forecast_days=${FORECAST_DAYS}&timezone=auto` +
    `&models=${MODELS_QUERY_PARAM}`;

  const req = (async (): Promise<AiEnsembleForecast | null> => {
    try {
      const res = await fetchWithTimeout(url, { signal }, 13_000);
      if (!res.ok) return null;
      const json = await safeParseJson<{ daily?: Record<string, unknown> }>(res);
      const daily = json?.daily;
      if (!daily || typeof daily !== 'object') return null;

      const times = Array.isArray(daily.time)
        ? daily.time.filter((x): x is string => typeof x === 'string').slice(0, FORECAST_DAYS)
        : [];
      if (times.length === 0) return null;

      const seriesByModel = ENSEMBLE_MODEL_SPECS.map((spec) => ({
        spec,
        maxAll: collectSeriesByModel(daily, 'temperature_2m_max', spec.responseSuffix),
        minAll: collectSeriesByModel(daily, 'temperature_2m_min', spec.responseSuffix),
        precipAll: collectSeriesByModel(daily, 'precipitation_sum', spec.responseSuffix),
        snowAll: collectSeriesByModel(daily, 'snowfall_sum', spec.responseSuffix),
        windAll: collectSeriesByModel(daily, 'wind_speed_10m_max', spec.responseSuffix),
      }));

      const days: AiEnsembleDay[] = times.map((date, idx) =>
        classifyDay(
          idx,
          date,
          seriesByModel.map((m) => ({
            spec: m.spec,
            max: valuesAtDay(m.maxAll, idx),
            min: valuesAtDay(m.minAll, idx),
            precip: valuesAtDay(m.precipAll, idx),
            snow: valuesAtDay(m.snowAll, idx),
            wind: valuesAtDay(m.windAll, idx),
          })),
        ),
      );

      const modelCounts: Partial<Record<EnsembleModelKey, number>> = {};
      let totalMembers = 0;
      let modelCount = 0;
      for (const m of seriesByModel) {
        const count = Math.max(m.maxAll.length, m.precipAll.length);
        if (count > 0) {
          modelCounts[m.spec.id] = count;
          totalMembers += count;
          modelCount++;
        }
      }
      if (totalMembers === 0) return null;

      const result: AiEnsembleForecast = {
        lat,
        lon,
        fetchedAtMs: Date.now(),
        totalMembers,
        modelCount,
        modelCounts,
        wn2Members: modelCounts.wn2 ?? 0,
        aifsMembers: modelCounts['euro-aifs'] ?? 0,
        headline: buildHeadline(days, totalMembers, modelCount),
        days,
      };
      setCached(key, result);
      return result;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, req);
  return req;
}
