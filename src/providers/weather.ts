import { findNearestStation } from '../data/stations';
import { buildHourlyAirColumns } from './airColumnPhysics';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type {
  DailyForecastPoint,
  NwsForecastPeriod,
  PointWeather,
  RadarStation,
  SearchResult,
} from '../types/radar';

function finiteOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

interface OpenMeteoGeocodeItem {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  country?: string;
  country_code?: string;
}

export async function searchLocations(
  query: string,
  stations: RadarStation[],
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  const lower = q.toLowerCase();

  // Instant match against radar station IDs and names
  const stationMatches: SearchResult[] = stations
    .filter(
      (s) =>
        s.id.toLowerCase().includes(lower) ||
        s.name.toLowerCase().includes(lower) ||
        `${s.name} ${s.state}`.toLowerCase().includes(lower),
    )
    .slice(0, 4)
    .map((s) => ({
      id: `station:${s.id}`,
      kind: 'station',
      title: `${s.id} — ${s.name}${s.state ? `, ${s.state}` : ''}`,
      subtitle: `${s.stationType} Radar Dome · ${s.elevationM}m`,
      lat: s.lat,
      lon: s.lon,
      station: s,
    }));

  try {
    const res = await fetchWithTimeout(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`,
      { signal },
      7_000,
    );
    if (!res.ok) return stationMatches;
    const data = await safeParseJson<{ results?: OpenMeteoGeocodeItem[] }>(res);
    const results = Array.isArray(data?.results) ? data.results : [];
    const placeMatches: SearchResult[] = [];
    for (const item of results) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        typeof item.latitude !== 'number' ||
        !Number.isFinite(item.latitude) ||
        typeof item.longitude !== 'number' ||
        !Number.isFinite(item.longitude)
      ) {
        continue;
      }
      placeMatches.push({
        id: `place:${item.id ?? `${item.latitude.toFixed(3)},${item.longitude.toFixed(3)}`}`,
        kind: 'place',
        title: item.name,
        subtitle: [item.admin1, item.country].filter(Boolean).join(', '),
        lat: item.latitude,
        lon: item.longitude,
      });
    }
    // Put exact 4-letter radar ID matches first; otherwise places first
    if (/^[kptr][a-z]{3}$/i.test(q)) {
      return [...stationMatches, ...placeMatches].slice(0, 8);
    }
    return [...placeMatches, ...stationMatches].slice(0, 8);
  } catch {
    return stationMatches;
  }
}

export function describeWmoCode(code: number): string {
  if (code === 0) return 'Clear Sky';
  if (code === 1) return 'Mainly Clear';
  if (code === 2) return 'Partly Cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 55) return 'Drizzle';
  if (code === 56 || code === 57) return 'Freezing Drizzle';
  if (code >= 61 && code <= 65) return 'Rain';
  if (code === 66 || code === 67) return 'Freezing Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Rain Showers';
  if (code === 85 || code === 86) return 'Snow Showers';
  if (code === 95) return 'Thunderstorm';
  if (code === 96 || code === 99) return 'Severe Thunderstorm w/ Hail';
  return 'Active Weather';
}

export async function fetchPointWeather(
  lat: number,
  lon: number,
  stations: RadarStation[],
  labelOverride?: string,
  signal?: AbortSignal,
): Promise<PointWeather> {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw new Error('Invalid coordinates for weather lookup');
  }
  const omUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=24` +
    `&hourly=temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,snowfall,weather_code,pressure_msl,wind_speed_10m,wind_direction_10m,temperature_925hPa,relative_humidity_925hPa,wind_speed_925hPa,wind_direction_925hPa,temperature_850hPa,relative_humidity_850hPa,wind_speed_850hPa,wind_direction_850hPa,temperature_700hPa,relative_humidity_700hPa,wind_speed_700hPa,wind_direction_700hPa,temperature_500hPa,relative_humidity_500hPa,wind_speed_500hPa,wind_direction_500hPa,freezing_level_height,cape&forecast_hours=26` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,precipitation_probability_max,wind_speed_10m_max&forecast_days=10&timezone=auto`;

  const [omRes, nwsPoint] = await Promise.all([
    fetchWithTimeout(omUrl, { signal }, 10_000)
      .then((r) => (r.ok ? safeParseJson<Record<string, unknown>>(r) : null))
      .catch(() => null),
    fetchNwsPointSummary(lat, lon, signal),
  ]);

  const rawCur =
    omRes && typeof omRes === 'object' && !Array.isArray(omRes)
      ? (omRes.current as Record<string, unknown> | undefined)
      : undefined;
  if (!rawCur || typeof rawCur !== 'object') {
    throw new Error('Unable to load weather conditions for this location');
  }

  const rawHourly =
    omRes?.hourly && typeof omRes.hourly === 'object'
      ? (omRes.hourly as Record<string, unknown>)
      : {};
  const rawDaily =
    omRes?.daily && typeof omRes.daily === 'object'
      ? (omRes.daily as Record<string, unknown>)
      : {};
  const rawMinutely =
    omRes?.minutely_15 && typeof omRes.minutely_15 === 'object'
      ? (omRes.minutely_15 as Record<string, unknown>)
      : {};

  const hourlyTimes: string[] = Array.isArray(rawHourly.time)
    ? rawHourly.time.filter((x): x is string => typeof x === 'string')
    : [];
  const hourlyTemp: unknown[] = Array.isArray(rawHourly.temperature_2m) ? rawHourly.temperature_2m : [];
  const hourlyProb: unknown[] = Array.isArray(rawHourly.precipitation_probability)
    ? rawHourly.precipitation_probability
    : [];
  const hourlyPrecip: unknown[] = Array.isArray(rawHourly.precipitation) ? rawHourly.precipitation : [];
  const hourlySnow: unknown[] = Array.isArray(rawHourly.snowfall) ? rawHourly.snowfall : [];
  const hourlyCode: unknown[] = Array.isArray(rawHourly.weather_code) ? rawHourly.weather_code : [];
  const hourlyPress: unknown[] = Array.isArray(rawHourly.pressure_msl) ? rawHourly.pressure_msl : [];
  const hourly700Spd: unknown[] = Array.isArray(rawHourly.wind_speed_700hPa)
    ? rawHourly.wind_speed_700hPa
    : [];
  const hourly700Dir: unknown[] = Array.isArray(rawHourly.wind_direction_700hPa)
    ? rawHourly.wind_direction_700hPa
    : [];
  const steeringWindKmh =
    typeof hourly700Spd[0] === 'number' && Number.isFinite(hourly700Spd[0])
      ? hourly700Spd[0]
      : undefined;
  const steeringWindFromDeg =
    typeof hourly700Dir[0] === 'number' && Number.isFinite(hourly700Dir[0])
      ? hourly700Dir[0]
      : undefined;

  const m15Times: string[] = Array.isArray(rawMinutely.time)
    ? rawMinutely.time.filter((x): x is string => typeof x === 'string')
    : [];
  const m15Precip: unknown[] = Array.isArray(rawMinutely.precipitation) ? rawMinutely.precipitation : [];
  const m15Rain: unknown[] = Array.isArray(rawMinutely.rain) ? rawMinutely.rain : [];
  const m15Snow: unknown[] = Array.isArray(rawMinutely.snowfall) ? rawMinutely.snowfall : [];
  const m15Code: unknown[] = Array.isArray(rawMinutely.weather_code) ? rawMinutely.weather_code : [];
  const minutely15 = m15Times.slice(0, 24).map((time, idx) => ({
    time,
    precipMm: finiteOr(m15Precip[idx], 0),
    rainMm: finiteOr(m15Rain[idx], 0),
    snowCm: finiteOr(m15Snow[idx], 0),
    weatherCode: finiteOr(m15Code[idx], 0),
  }));

  const curTempC = finiteOr(rawCur.temperature_2m, 0);
  const curHumidityPct = finiteOr(rawCur.relative_humidity_2m, 50);
  const curWindSpd = finiteOr(rawCur.wind_speed_10m, 0);
  const curWindDir = finiteOr(rawCur.wind_direction_10m, 0);
  const elevationM = finiteOr(omRes?.elevation, 0);

  const pressureHpa =
    typeof rawCur.pressure_msl === 'number' && Number.isFinite(rawCur.pressure_msl)
      ? rawCur.pressure_msl
      : typeof hourlyPress[0] === 'number' && Number.isFinite(hourlyPress[0])
        ? hourlyPress[0]
        : null;
  let pressureTrend: 'rising' | 'falling' | 'steady' | undefined;
  if (pressureHpa != null && typeof hourlyPress[3] === 'number' && Number.isFinite(hourlyPress[3])) {
    const delta3h = hourlyPress[3] - pressureHpa;
    pressureTrend = delta3h <= -0.8 ? 'falling' : delta3h >= 0.8 ? 'rising' : 'steady';
  }

  const hourly = hourlyTimes.slice(0, 24).map((time, idx) => ({
    time,
    tempC: finiteOr(hourlyTemp[idx], curTempC),
    precipProb: finiteOr(hourlyProb[idx], 0),
    precipMm: finiteOr(hourlyPrecip[idx], 0),
    snowfallCm: finiteOr(hourlySnow[idx], 0),
    weatherCode: finiteOr(hourlyCode[idx], 0),
  }));

  const arr = (key: string): unknown[] => (Array.isArray(rawHourly[key]) ? (rawHourly[key] as unknown[]) : []);
  const airColumn = buildHourlyAirColumns(
    {
      times: hourlyTimes,
      temp2m: hourlyTemp,
      rh2m: arr('relative_humidity_2m'),
      windSpd10m: arr('wind_speed_10m'),
      windDir10m: arr('wind_direction_10m'),
      pressureMsl: hourlyPress,
      temp925: arr('temperature_925hPa'),
      rh925: arr('relative_humidity_925hPa'),
      windSpd925: arr('wind_speed_925hPa'),
      windDir925: arr('wind_direction_925hPa'),
      temp850: arr('temperature_850hPa'),
      rh850: arr('relative_humidity_850hPa'),
      windSpd850: arr('wind_speed_850hPa'),
      windDir850: arr('wind_direction_850hPa'),
      temp700: arr('temperature_700hPa'),
      rh700: arr('relative_humidity_700hPa'),
      windSpd700: hourly700Spd,
      windDir700: hourly700Dir,
      temp500: arr('temperature_500hPa'),
      rh500: arr('relative_humidity_500hPa'),
      windSpd500: arr('wind_speed_500hPa'),
      windDir500: arr('wind_direction_500hPa'),
      freezingLevelM: arr('freezing_level_height'),
      cape: arr('cape'),
    },
    elevationM,
    curTempC,
    curHumidityPct,
    curWindSpd,
    curWindDir,
    pressureHpa ?? 1013.25,
  );

  const dailyTimes: string[] = Array.isArray(rawDaily.time)
    ? rawDaily.time.filter((x): x is string => typeof x === 'string')
    : [];
  const dailyCode: unknown[] = Array.isArray(rawDaily.weather_code) ? rawDaily.weather_code : [];
  const dailyMax: unknown[] = Array.isArray(rawDaily.temperature_2m_max) ? rawDaily.temperature_2m_max : [];
  const dailyMin: unknown[] = Array.isArray(rawDaily.temperature_2m_min) ? rawDaily.temperature_2m_min : [];
  const dailyPrecip: unknown[] = Array.isArray(rawDaily.precipitation_sum) ? rawDaily.precipitation_sum : [];
  const dailySnow: unknown[] = Array.isArray(rawDaily.snowfall_sum) ? rawDaily.snowfall_sum : [];
  const dailyProb: unknown[] = Array.isArray(rawDaily.precipitation_probability_max)
    ? rawDaily.precipitation_probability_max
    : [];
  const dailyWind: unknown[] = Array.isArray(rawDaily.wind_speed_10m_max) ? rawDaily.wind_speed_10m_max : [];
  const daily: DailyForecastPoint[] = dailyTimes.slice(0, 10).map((date, idx) => ({
    date,
    weatherCode: finiteOr(dailyCode[idx], 0),
    tempMaxC: finiteOr(dailyMax[idx], curTempC),
    tempMinC: finiteOr(dailyMin[idx], curTempC),
    precipSumMm: finiteOr(dailyPrecip[idx], 0),
    snowfallSumCm: finiteOr(dailySnow[idx], 0),
    precipProbMax: finiteOr(dailyProb[idx], 0),
    windMaxKmh: finiteOr(dailyWind[idx], curWindSpd),
  }));

  const nearestStation = findNearestStation(lat, lon, stations, false) ?? undefined;

  return {
    lat,
    lon,
    placeName:
      labelOverride ??
      nwsPoint?.placeName ??
      `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`,
    admin: nwsPoint?.state,
    temperatureC: curTempC,
    apparentTempC: finiteOr(rawCur.apparent_temperature, curTempC),
    humidityPct: finiteOr(rawCur.relative_humidity_2m, 0),
    windSpeedKmh: curWindSpd,
    windDirectionDeg: curWindDir,
    windGustKmh: finiteOr(rawCur.wind_gusts_10m, curWindSpd),
    steeringWindKmh,
    steeringWindFromDeg,
    precipMm: finiteOr(rawCur.precipitation, 0),
    pressureHpa,
    pressureTrend,
    weatherCode: finiteOr(rawCur.weather_code, 0),
    isDay: rawCur.is_day === 1,
    elevationM,
    minutely15,
    hourly,
    airColumn: airColumn.length > 0 ? airColumn : undefined,
    daily,
    nwsSummary: nwsPoint?.forecast,
    nwsPeriods: nwsPoint?.periods,
    nearestStation,
  };
}

interface NwsPointSummaryResult {
  placeName?: string;
  state?: string;
  forecast?: {
    shortForecast: string;
    detailedForecast: string;
    periodName: string;
  };
  periods?: NwsForecastPeriod[];
}

async function fetchNwsPointSummary(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<NwsPointSummaryResult | null> {
  // Only query api.weather.gov inside broad US bounding box
  if (lat < 17 || lat > 72 || lon < -179 || lon > -64) return null;
  try {
    const res = await fetchWithTimeout(
      `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`,
      { headers: { Accept: 'application/geo+json' }, signal },
      6_000,
    );
    if (!res.ok) return null;
    const json = await safeParseJson<{
      properties?: {
        relativeLocation?: { properties?: { city?: string; state?: string } };
        forecast?: string;
      };
    }>(res);
    const city = json?.properties?.relativeLocation?.properties?.city;
    const state = json?.properties?.relativeLocation?.properties?.state;
    const placeName = city && state ? `${city}, ${state}` : city;
    let forecast: NwsPointSummaryResult['forecast'];
    let periods: NwsForecastPeriod[] | undefined;

    const forecastUrl = json?.properties?.forecast;
    if (typeof forecastUrl === 'string' && forecastUrl.startsWith('https://api.weather.gov/')) {
      const fRes = await fetchWithTimeout(
        forecastUrl,
        { headers: { Accept: 'application/geo+json' }, signal },
        6_000,
      );
      if (fRes.ok) {
        const fJson = await safeParseJson<{
          properties?: {
            periods?: Array<{
              name?: string;
              startTime?: string;
              isDaytime?: boolean;
              temperature?: number;
              temperatureUnit?: string;
              shortForecast?: string;
              detailedForecast?: string;
            }>;
          };
        }>(fRes);
        const rawPeriods = Array.isArray(fJson?.properties?.periods)
          ? fJson.properties.periods
          : [];
        const parsedPeriods: NwsForecastPeriod[] = [];
        for (const p of rawPeriods) {
          if (
            p &&
            typeof p.name === 'string' &&
            typeof p.shortForecast === 'string' &&
            typeof p.detailedForecast === 'string'
          ) {
            parsedPeriods.push({
              name: p.name,
              startTime: typeof p.startTime === 'string' ? p.startTime : '',
              isDaytime: Boolean(p.isDaytime),
              temperature: finiteOr(p.temperature, 0),
              temperatureUnit: typeof p.temperatureUnit === 'string' ? p.temperatureUnit : 'F',
              shortForecast: p.shortForecast,
              detailedForecast: p.detailedForecast,
            });
          }
        }
        if (parsedPeriods.length > 0) {
          periods = parsedPeriods;
          const first = parsedPeriods[0];
          forecast = {
            periodName: first.name,
            shortForecast: first.shortForecast,
            detailedForecast: first.detailedForecast,
          };
        }
      }
    }
    return { placeName, state, forecast, periods };
  } catch {
    return null;
  }
}

export function compassFromDeg(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  if (!Number.isFinite(deg)) return 'N';
  const norm = ((deg % 360) + 360) % 360;
  return dirs[Math.round(norm / 22.5) % 16];
}
