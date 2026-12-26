import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CloudRain,
  Droplets,
  Gauge,
  Loader2,
  Radio,
  Route,
  Snowflake,
  Sparkles,
  Star,
  Sun,
  ThermometerSnowflake,
  Umbrella,
  Wind,
  X,
} from 'lucide-react';
import {
  analyzeAirColumn24h,
  computeBestDryWindow,
} from '../providers/airColumnPhysics';
import {
  ENSEMBLE_MODEL_SPECS,
  fetchAiEnsembleForecast,
  formatEnsembleScenarioText,
  getCachedAiEnsemble,
  selectModelStatsForDay,
} from '../providers/aiEnsemble';
import type { PrecipEtaSummary } from '../providers/precipEta';
import { compassFromDeg, describeWmoCode } from '../providers/weather';
import { formatPressure } from '../providers/wind';
import { handleRadioGroupKeyDown } from '../utils/a11y';
import { AirColumnCard } from './AirColumnCard';
import type {
  AiEnsembleDay,
  AiEnsembleForecast,
  EnsembleModelFilter,
  NwsForecastPeriod,
  PointWeather,
  RadarStation,
  UnitsSystem,
  WeatherAlertFeature,
} from '../types/radar';

interface LocationDrawerProps {
  weather: PointWeather | null;
  loading: boolean;
  error: string | null;
  pointAlerts: WeatherAlertFeature[];
  precipEta: PrecipEtaSummary | null;
  isSaved: boolean;
  onToggleSave: () => void;
  onOpenAlertCenter?: () => void;
  onPlanTripHere?: (lat: number, lon: number, label: string) => void;
  units: UnitsSystem;
  proMode?: boolean;
  onClose: () => void;
  onInspectStation: (station: RadarStation) => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
}

type DrawerTab = '24h' | '10day';

function fmtTemp(c: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round((c * 9) / 5 + 32)}°`
    : `${Math.round(c)}°`;
}

function fmtWind(kmh: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(kmh * 0.621371)} mph`
    : `${Math.round(kmh)} km/h`;
}

function fmtDist(km: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(km * 0.621371)} mi`
    : `${Math.round(km)} km`;
}

function fmtLiquid(mm: number, units: UnitsSystem): string {
  if (units === 'imperial') {
    const inches = mm / 25.4;
    if (inches < 0.01) return '0"';
    if (inches < 0.05) return '<0.05"';
    return `${inches.toFixed(2)}"`;
  }
  if (mm < 0.2) return '0 mm';
  if (mm < 1) return '<1 mm';
  return `${mm.toFixed(1)} mm`;
}

function fmtSnow(cm: number, units: UnitsSystem): string {
  if (units === 'imperial') {
    const inches = cm / 2.54;
    if (inches < 0.1) return '0"';
    if (inches < 0.5) return '<0.5"';
    return `${inches.toFixed(1)}"`;
  }
  if (cm < 0.2) return '0 cm';
  if (cm < 1) return '<1 cm';
  return `${cm.toFixed(1)} cm`;
}

function isSnowWmo(code?: number, snowCm?: number): boolean {
  if (typeof snowCm === 'number' && snowCm >= 0.05) return true;
  if (typeof code !== 'number') return false;
  return (code >= 71 && code <= 77) || code === 85 || code === 86;
}

function isIceWmo(code?: number): boolean {
  return code === 56 || code === 57 || code === 66 || code === 67;
}

function formatHourShort(isoTime: string, idx: number): { label: string; isMidnight: boolean; dayHint: string | null } {
  const dt = new Date(isoTime);
  const hr = dt.getHours();
  if (!Number.isFinite(hr)) {
    return { label: '—', isMidnight: false, dayHint: null };
  }
  if (idx === 0) {
    return { label: 'Now', isMidnight: false, dayHint: null };
  }
  const label =
    hr === 0 ? '12a' : hr < 12 ? `${hr}a` : hr === 12 ? '12p' : `${hr - 12}p`;
  const isMidnight = hr === 0;
  const dayHint = isMidnight
    ? dt.toLocaleDateString(undefined, { weekday: 'short' })
    : null;
  return { label, isMidnight, dayHint };
}

function formatDayHeading(dateStr: string, idx: number): { short: string; sub: string } {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return { short: idx === 0 ? 'Today' : dateStr, sub: '' };
  }
  const dt = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  const short =
    idx === 0 ? 'Today' : dt.toLocaleDateString(undefined, { weekday: 'short' });
  const sub = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return { short, sub };
}

function matchNwsPeriodsForDate(
  periods: NwsForecastPeriod[] | undefined,
  dateStr: string,
): NwsForecastPeriod[] {
  if (!periods || periods.length === 0) return [];
  return periods.filter((p) => p.startTime.startsWith(dateStr)).slice(0, 2);
}

export function LocationDrawer(props: LocationDrawerProps) {
  const {
    weather,
    loading,
    error,
    pointAlerts,
    precipEta,
    isSaved,
    onToggleSave,
    onOpenAlertCenter,
    onPlanTripHere,
    units,
    proMode = false,
    onClose,
    onInspectStation,
    onOpenAlert,
  } = props;

  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<DrawerTab>('24h');
  const [modelFilter, setModelFilter] = useState<EnsembleModelFilter>('all');
  const [expandedDayDate, setExpandedDayDate] = useState<string | null>(null);
  const [ensemble, setEnsemble] = useState<AiEnsembleForecast | null>(null);
  const [ensembleLoading, setEnsembleLoading] = useState(false);
  const [ensembleFailed, setEnsembleFailed] = useState(false);
  const [soundingOpen, setSoundingOpen] = useState(proMode);
  const [soundingHourIdx, setSoundingHourIdx] = useState(0);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hourlyRailRef = useRef<HTMLDivElement | null>(null);
  const soundingWrapRef = useRef<HTMLDivElement | null>(null);

  // Compute vertical air-column physics (Warm Nose / Sleet / Severe Shear / Sounding)
  const airColumnAnalysis = useMemo(() => {
    if (!weather?.airColumn || weather.airColumn.length === 0) return null;
    return analyzeAirColumn24h(weather.airColumn, weather.hourly, weather.lat, units);
  }, [weather?.airColumn, weather?.hourly, weather?.lat, units]);

  // Everyday Best Dry Window helper over the next 24h
  const dryWindow = useMemo(() => {
    if (!weather?.hourly || weather.hourly.length === 0) return null;
    return computeBestDryWindow(weather.hourly, units);
  }, [weather?.hourly, units]);

  // Reset mobile sheet height, expanded day, and sounding focus whenever inspected location changes
  useEffect(() => {
    setExpanded(false);
    setExpandedDayDate(null);
    setSoundingOpen(proMode);
    setSoundingHourIdx(airColumnAnalysis?.suggestedHourIdx ?? 0);
    if (!weather) {
      setActiveTab('24h');
      setEnsemble(null);
      setEnsembleLoading(false);
      setEnsembleFailed(false);
      return;
    }
    const cached = getCachedAiEnsemble(weather.lat, weather.lon);
    setEnsemble(cached);
    setEnsembleFailed(false);
    // Intentionally reset only when the inspected point changes (proMode synced in separate effect)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weather?.lat, weather?.lon]);

  // Sync sounding disclosure default when toggling Pro Mode without resetting other drawer state
  useEffect(() => {
    setSoundingOpen(proMode);
  }, [proMode]);

  // Keep sounding hour index aligned if airColumn analysis loads after initial render
  useEffect(() => {
    if (airColumnAnalysis) {
      setSoundingHourIdx(airColumnAnalysis.suggestedHourIdx);
    }
  }, [weather?.lat, weather?.lon, airColumnAnalysis?.suggestedHourIdx]);

  // Lazy-fetch 10-Day 6-Model Global Ensemble (Euro IFS + Euro AIFS + WeatherNext 2 + GFS + ICON + GEM) ONLY when user opens 10-Day tab
  useEffect(() => {
    if (!weather || activeTab !== '10day') return;
    const cached = getCachedAiEnsemble(weather.lat, weather.lon);
    if (cached) {
      setEnsemble(cached);
      setEnsembleLoading(false);
      setEnsembleFailed(false);
      return;
    }

    const ctrl = new AbortController();
    let active = true;
    setEnsembleLoading(true);
    setEnsembleFailed(false);

    fetchAiEnsembleForecast(weather.lat, weather.lon, ctrl.signal)
      .then((res) => {
        if (!active || ctrl.signal.aborted) return;
        setEnsemble(res);
        setEnsembleLoading(false);
        setEnsembleFailed(res === null);
      })
      .catch(() => {
        if (!active || ctrl.signal.aborted) return;
        setEnsembleLoading(false);
        setEnsembleFailed(true);
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [weather, activeTab]);

  // Compute Peak Precip Hour across the full 24h hourly window (@chrisarcand.com)
  const peakHourInfo = useMemo(() => {
    const hours = weather?.hourly ?? [];
    if (hours.length === 0) return null;
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < hours.length; i++) {
      const h = hours[i];
      const prob = Number.isFinite(h.precipProb) ? h.precipProb : 0;
      const amt = Number.isFinite(h.precipMm) ? h.precipMm : 0;
      const score = prob + Math.min(40, amt * 12);
      if ((prob >= 20 || amt >= 0.2) && score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      return { idx: -1, label: 'Dry next 24h', isSnow: false };
    }
    const h = hours[bestIdx];
    const dt = new Date(h.time);
    const hr = dt.getHours();
    const hrLabel =
      bestIdx === 0
        ? 'Now'
        : !Number.isFinite(hr)
          ? 'Soon'
          : hr === 0
            ? '12 AM'
            : hr < 12
              ? `${hr} AM`
              : hr === 12
                ? '12 PM'
                : `${hr - 12} PM`;
    const isSnow = isSnowWmo(h.weatherCode, h.snowfallCm);
    const prob = Math.round(Math.max(0, Math.min(100, h.precipProb)));
    return {
      idx: bestIdx,
      label: `Peak ${hrLabel} · ${prob}%${isSnow ? ' Snow' : ''}`,
      isSnow,
    };
  }, [weather?.hourly]);

  // Common 10-day temperature axis bounds (tracks selected model or full 6-model consensus p10–p90!)
  const tenDayRange = useMemo(() => {
    const daily = weather?.daily ?? [];
    const ensByDate = new Map<string, AiEnsembleDay>();
    if (ensemble) {
      for (const d of ensemble.days) ensByDate.set(d.date, d);
    }
    let minC = Infinity;
    let maxC = -Infinity;
    for (const d of daily) {
      const ai = ensByDate.get(d.date);
      const sel = selectModelStatsForDay(ai, modelFilter);
      if (sel) {
        minC = Math.min(minC, sel.tempMinC.p10);
        maxC = Math.max(maxC, sel.tempMaxC.p90);
      } else {
        minC = Math.min(minC, d.tempMinC);
        maxC = Math.max(maxC, d.tempMaxC);
      }
    }
    if (!Number.isFinite(minC) || !Number.isFinite(maxC)) {
      return { minC: 0, spanC: 10, ensByDate };
    }
    return { minC, spanC: Math.max(2, maxC - minC), ensByDate };
  }, [weather?.daily, ensemble, modelFilter]);

  if (!weather && !loading && !error) return null;

  const DRAWER_TABS: Array<{ id: DrawerTab; label: string }> = [
    { id: '24h', label: 'Now · 24h' },
    { id: '10day', label: '10-Day · Models' },
  ];

  const activeModelSpec =
    modelFilter === 'all'
      ? null
      : (ENSEMBLE_MODEL_SPECS.find((m) => m.id === modelFilter) ?? null);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const curIdx = DRAWER_TABS.findIndex((t) => t.id === activeTab);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % DRAWER_TABS.length;
    else if (e.key === 'ArrowLeft')
      nextIdx = (curIdx - 1 + DRAWER_TABS.length) % DRAWER_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = DRAWER_TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      setActiveTab(DRAWER_TABS[nextIdx].id);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  const scrollHourly = (dir: -1 | 1) => {
    const el = hourlyRailRef.current;
    if (!el) return;
    const step = Math.max(160, Math.round(el.clientWidth * 0.72));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * step, behavior: reduced ? 'auto' : 'smooth' });
  };

  const todaySummary = weather?.daily?.[0];

  return (
    <aside
      className={`location-drawer glass-surface ${expanded ? 'is-expanded' : ''}`}
      aria-label="Local weather details"
    >
      <div className="drawer-header">
        <button
          type="button"
          className="drawer-grabber-btn"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse weather sheet' : 'Expand weather sheet'}
        >
          <span className="drawer-grabber" aria-hidden="true" />
        </button>
        <div className="drawer-title-group">
          <h2 className="drawer-title">
            {loading ? 'Loading local conditions…' : weather?.placeName ?? 'Location'}
          </h2>
          {weather && (
            <div className="drawer-coords">
              {Math.abs(weather.lat).toFixed(3)}°{weather.lat >= 0 ? 'N' : 'S'},{' '}
              {Math.abs(weather.lon).toFixed(3)}°{weather.lon >= 0 ? 'E' : 'W'}
            </div>
          )}
        </div>
        <div className="drawer-header-actions">
          {weather && !loading && (
            <>
              <button
                type="button"
                className={`drawer-action-btn drawer-save-btn ${isSaved ? 'is-saved' : ''}`}
                onClick={onToggleSave}
                aria-pressed={isSaved}
                aria-label={
                  isSaved
                    ? 'Watching — click to stop watching this place'
                    : 'Watch this place in My Alerts'
                }
                title={isSaved ? 'Watching in My Alerts — click to unsave' : 'Watch in My Weather Alerts'}
              >
                <Star size={14} fill={isSaved ? 'currentColor' : 'none'} aria-hidden="true" />
                <span>{isSaved ? 'Watching' : 'Watch'}</span>
              </button>
              {onPlanTripHere && (
                <button
                  type="button"
                  className="drawer-action-btn"
                  onClick={() => onPlanTripHere(weather.lat, weather.lon, weather.placeName)}
                  aria-label="Plan weather trip corridor to this location"
                  title="Plan time-shifted drive weather to this place"
                >
                  <Route size={14} aria-hidden="true" />
                  <span>Trip</span>
                </button>
              )}
              {onOpenAlertCenter && (
                <button
                  type="button"
                  className="drawer-action-btn"
                  onClick={onOpenAlertCenter}
                  aria-label="Open My Weather Alerts"
                  title="Configure Dark Sky rain, lightning & warning alerts"
                >
                  <Bell size={15} aria-hidden="true" />
                  <span className="show-mobile-lbl">Alerts</span>
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="drawer-action-btn drawer-expand-btn"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Shrink weather sheet' : 'Expand weather sheet'}
            title={expanded ? 'Compact view' : 'Expand details'}
          >
            {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
            <span className="show-mobile-lbl">{expanded ? 'Less' : 'More'}</span>
          </button>
        </div>
        <button
          type="button"
          className="drawer-action-btn drawer-close-btn"
          onClick={onClose}
          aria-label="Close weather details"
          title="Close (Esc)"
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>

      {loading && (
        <div className="drawer-loading">
          <Loader2 size={18} className="spin" aria-hidden="true" />
          <span>Fetching live observations &amp; 10-day forecast…</span>
        </div>
      )}

      {error && !loading && (
        <div className="decode-error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {weather && !loading && (
        <div className="drawer-body">
          {/* Active NWS alerts at clicked point */}
          {pointAlerts.length > 0 && (
            <div className="drawer-alerts">
              {pointAlerts.map((alert) => (
                <button
                  key={alert.id}
                  type="button"
                  className="point-alert-banner"
                  style={{ borderColor: alert.categoryColor }}
                  onClick={() => onOpenAlert(alert)}
                >
                  <AlertTriangle
                    size={15}
                    style={{ color: alert.categoryColor, flexShrink: 0 }}
                    aria-hidden="true"
                  />
                  <span>
                    <strong>{alert.event}</strong>
                    <small>Tap to read official bulletin</small>
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Hero Temp + Conditions + Today H/L */}
          <div className="weather-hero">
            <div className="hero-temp">{fmtTemp(weather.temperatureC, units)}</div>
            <div className="hero-meta">
              <div className="hero-cond">{describeWmoCode(weather.weatherCode)}</div>
              <div className="hero-feels">
                Feels {fmtTemp(weather.apparentTempC, units)}
                {todaySummary && (
                  <>
                    {' · '}H {fmtTemp(todaySummary.tempMaxC, units)} · L{' '}
                    {fmtTemp(todaySummary.tempMinC, units)}
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Optical-Flow + 15-Min Precip Arrival / Ending Countdown */}
          {precipEta && (
            <div
              className={`precip-eta-card is-${precipEta.status} is-${precipEta.precipType}`}
              aria-label="Precipitation timing forecast"
            >
              <div className="precip-eta-top">
                <span className="precip-eta-headline">
                  <span className="precip-eta-dot" aria-hidden="true" />
                  {precipEta.headline}
                </span>
                <span className="precip-eta-source">{precipEta.sourceLabel}</span>
              </div>
              <div className="precip-eta-sub">{precipEta.subline}</div>
              {precipEta.bars.some((b) => b.level01 > 0) && (
                <div className="precip-eta-bars" aria-hidden="true">
                  {precipEta.bars.map((b) => (
                    <div key={b.offsetMin} className="eta-bar-col">
                      <div className="eta-bar-track">
                        <div
                          className={`eta-bar-fill is-${b.precipType}`}
                          style={{
                            height:
                              b.level01 > 0
                                ? `${Math.max(14, Math.round(b.level01 * 100))}%`
                                : '4%',
                            opacity: b.level01 > 0 ? 1 : 0.2,
                          }}
                        />
                      </div>
                      <span className="eta-bar-lbl">{b.label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Accessible Forecast Horizon Tabs (modern-web-guidance/tabs) */}
          <div
            className="drawer-tablist"
            role="tablist"
            aria-label="Forecast horizon"
            onKeyDown={handleTabKeyDown}
          >
            {DRAWER_TABS.map((tab, idx) => (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`baric-drawer-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className="drawer-tab-btn"
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.id === '10day' && <Sparkles size={12} aria-hidden="true" />}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>

          {/* Tab Panel 1: Now & Full 24-Hour Hourly Forecast */}
          <div
            role="tabpanel"
            aria-labelledby="baric-drawer-tab-24h"
            hidden={activeTab !== '24h'}
          >
            <div className="drawer-tab-content">
              {/* Metrics Row */}
              <div className="metrics-grid">
                <div className="metric-card">
                  <Wind size={14} className="metric-icon" aria-hidden="true" />
                  <span className="metric-label">Wind</span>
                  <span className="metric-val">
                    {fmtWind(weather.windSpeedKmh, units)}{' '}
                    {compassFromDeg(weather.windDirectionDeg)}
                  </span>
                  {weather.windGustKmh > weather.windSpeedKmh + 5 && (
                    <span className="metric-sub">
                      Gusts {fmtWind(weather.windGustKmh, units)}
                    </span>
                  )}
                </div>
                <div className="metric-card">
                  <Droplets size={14} className="metric-icon" aria-hidden="true" />
                  <span className="metric-label">Humidity</span>
                  <span className="metric-val">{weather.humidityPct}%</span>
                  <span className="metric-sub">
                    {weather.precipMm > 0
                      ? units === 'imperial'
                        ? `${(weather.precipMm / 25.4).toFixed(2)} in/h now`
                        : `${weather.precipMm.toFixed(1)} mm/h now`
                      : 'Dry right now'}
                  </span>
                </div>
                {weather.pressureHpa != null && (
                  <div className="metric-card is-wide">
                    <div className="metric-wide-left">
                      <Gauge size={14} className="metric-icon" aria-hidden="true" />
                      <span className="metric-label">Pressure</span>
                    </div>
                    <div className="metric-wide-right">
                      <span className="metric-val">
                        {formatPressure(weather.pressureHpa, units)}
                      </span>
                      {weather.pressureTrend && (
                        <span className={`metric-trend is-${weather.pressureTrend}`}>
                          {weather.pressureTrend === 'rising'
                            ? '↗ Rising'
                            : weather.pressureTrend === 'falling'
                              ? '↘ Falling'
                              : '→ Steady'}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Plain-English Best Dry Window Helper */}
              {dryWindow && (
                <div className={`dry-window-strip is-${dryWindow.status}`}>
                  <span className="dry-window-icon" aria-hidden="true">
                    {dryWindow.status === 'wet-all-day' ? (
                      <Umbrella size={13} />
                    ) : (
                      <Sun size={13} />
                    )}
                  </span>
                  <div className="dry-window-copy">
                    <strong>{dryWindow.headline}</strong>
                    <span>{dryWindow.detail}</span>
                  </div>
                </div>
              )}

              {/* Automatic Vertical Air-Column Hazard Banner (Warm Nose / Sleet / Severe / All-Snow) */}
              {airColumnAnalysis?.hazard && (
                <div
                  className={`air-hazard-banner is-${airColumnAnalysis.hazard.severity}`}
                  role={airColumnAnalysis.hazard.severity === 'danger' ? 'alert' : 'status'}
                >
                  <div className="air-hazard-head">
                    <span className="air-hazard-title">
                      {airColumnAnalysis.hazard.kind === 'all-snow' ? (
                        <Snowflake size={13} aria-hidden="true" />
                      ) : airColumnAnalysis.hazard.kind === 'severe-shear' ? (
                        <AlertTriangle size={13} aria-hidden="true" />
                      ) : (
                        <ThermometerSnowflake size={13} aria-hidden="true" />
                      )}
                      <strong>{airColumnAnalysis.hazard.headline}</strong>
                    </span>
                    <button
                      type="button"
                      className="air-hazard-jump-btn"
                      onClick={() => {
                        setSoundingHourIdx(airColumnAnalysis.hazard!.peakHourIdx);
                        setSoundingOpen(true);
                        window.requestAnimationFrame(() => {
                          const reduced = window.matchMedia?.(
                            '(prefers-reduced-motion: reduce)',
                          ).matches;
                          soundingWrapRef.current?.scrollIntoView({
                            behavior: reduced ? 'auto' : 'smooth',
                            block: 'nearest',
                          });
                        });
                      }}
                    >
                      View Sounding
                    </button>
                  </div>
                  <p className="air-hazard-detail">{airColumnAnalysis.hazard.detail}</p>
                </div>
              )}

              {/* Full 24-Hour Scrollable Precip & Temp Timeline */}
              {weather.hourly.length > 0 && (
                <div className="hourly-block">
                  <div className="hourly-head-row">
                    <span className="pro-sublabel" style={{ marginTop: 0 }}>
                      Next 24 Hours
                    </span>
                    <div className="hourly-head-right">
                      {peakHourInfo && (
                        <span
                          className={`hourly-peak-pill ${
                            peakHourInfo.idx >= 0 ? 'is-wet' : ''
                          } ${peakHourInfo.isSnow ? 'is-snow' : ''}`}
                        >
                          {peakHourInfo.label}
                        </span>
                      )}
                      <div className="hourly-nav-btns">
                        <button
                          type="button"
                          className="hourly-nav-btn"
                          onClick={() => scrollHourly(-1)}
                          aria-label="Scroll earlier hours"
                          title="Earlier hours"
                        >
                          <ChevronLeft size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="hourly-nav-btn"
                          onClick={() => scrollHourly(1)}
                          aria-label="Scroll later hours"
                          title="Later hours"
                        >
                          <ChevronRight size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>
                  <div
                    ref={hourlyRailRef}
                    className="hourly-bars is-24h"
                    role="region"
                    aria-label="24-hour temperature and precipitation forecast"
                    tabIndex={0}
                  >
                    {weather.hourly.slice(0, 24).map((h, idx) => {
                      const { label, isMidnight, dayHint } = formatHourShort(h.time, idx);
                      const prob = Number.isFinite(h.precipProb)
                        ? Math.max(0, Math.min(100, Math.round(h.precipProb)))
                        : 0;
                      const isPeak = peakHourInfo?.idx === idx;
                      const isSnow = isSnowWmo(h.weatherCode, h.snowfallCm);
                      const isIce = isIceWmo(h.weatherCode);
                      return (
                        <div
                          key={h.time}
                          className={`hour-col ${isPeak ? 'is-peak' : ''} ${
                            isMidnight ? 'is-day-break' : ''
                          }`}
                          title={`${label}: ${fmtTemp(h.tempC, units)}, ${prob}% precip${
                            h.precipMm > 0 ? ` (${fmtLiquid(h.precipMm, units)})` : ''
                          }`}
                        >
                          <span className="hour-temp">{fmtTemp(h.tempC, units)}</span>
                          <div className="hour-bar-track">
                            <div
                              className={`hour-bar-fill ${
                                isIce ? 'is-ice' : isSnow ? 'is-snow' : ''
                              }`}
                              style={{ height: `${Math.max(4, prob)}%` }}
                            />
                          </div>
                          <span className={`hour-prob ${isSnow ? 'is-snow' : ''}`}>
                            {prob > 0 ? `${prob}%` : '·'}
                          </span>
                          <span className="hour-lbl">{dayHint ?? label}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Collapsible Vertical Air Column Sounding (Mini Log-P + Hodograph + SRH/Shear) */}
              {weather.airColumn && weather.airColumn.length > 0 && airColumnAnalysis && (
                <div ref={soundingWrapRef}>
                  <AirColumnCard
                    airColumn={weather.airColumn}
                    analysis={airColumnAnalysis}
                    elevationM={weather.elevationM}
                    units={units}
                    open={soundingOpen}
                    onToggleOpen={setSoundingOpen}
                    selectedHourIdx={soundingHourIdx}
                    onSelectHourIdx={setSoundingHourIdx}
                  />
                </div>
              )}

              {/* Official NWS Text Forecast (when in US) */}
              {weather.nwsSummary && (
                <div className="nws-summary">
                  <div className="pro-sublabel" style={{ marginTop: 0 }}>
                    NWS · {weather.nwsSummary.periodName}
                  </div>
                  <p>{weather.nwsSummary.detailedForecast}</p>
                </div>
              )}

              {/* Nearest Radar Dome 1-click Pro Inspection */}
              {weather.nearestStation && weather.nearestStation.distanceKm < 450 && (
                <div className="nearest-dome-card">
                  <div className="nearest-dome-info">
                    <Radio size={15} className="accent" aria-hidden="true" />
                    <div>
                      <div className="nearest-dome-title">
                        {weather.nearestStation.station.id} ·{' '}
                        {weather.nearestStation.station.name}
                      </div>
                      <div className="nearest-dome-sub">
                        {weather.nearestStation.station.stationType} ·{' '}
                        {fmtDist(weather.nearestStation.distanceKm, units)} away
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="inspect-dome-btn"
                    onClick={() => onInspectStation(weather.nearestStation!.station)}
                  >
                    Open in Pro Radar →
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Tab Panel 2: Global 10-Day Forecast + 258-Run Multi-Model Consensus (Euro IFS/AIFS, WeatherNext 2, GFS, ICON, GEM) */}
          <div
            role="tabpanel"
            aria-labelledby="baric-drawer-tab-10day"
            hidden={activeTab !== '10day'}
          >
            <div className="drawer-tab-content">
              {/* Global Multi-Model Consensus Summary Banner + Interactive Model Switcher */}
              <div className="ai-consensus-card" aria-live="polite">
                <div className="ai-consensus-head">
                  <span className="ai-consensus-title">
                    <Sparkles size={13} className="accent" aria-hidden="true" />
                    <span>
                      {activeModelSpec && ensemble
                        ? `${activeModelSpec.label} (${ensemble.modelCounts[activeModelSpec.id] ?? 0} runs)`
                        : ensemble
                          ? `Skill-Weighted · ${ensemble.totalMembers} Runs`
                          : 'Global Multi-Model Ensemble'}
                    </span>
                  </span>
                  {ensemble && (
                    <span
                      className="ai-model-chip"
                      title={
                        activeModelSpec
                          ? undefined
                          : 'Lead-time skill weighted globally: balanced AI + physics Days 1–3, ramping to ~91% WeatherNext 2 + Euro AIFS/IFS by Days 7–10'
                      }
                    >
                      {activeModelSpec
                        ? activeModelSpec.kind === 'ai'
                          ? 'AI Model'
                          : 'Physics'
                        : `${ensemble.modelCount} Global Models`}
                    </span>
                  )}
                </div>
                {ensembleLoading ? (
                  <div className="ai-consensus-loading">
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                    <span>Analyzing 258 Euro IFS/AIFS, WeatherNext 2, GFS, ICON &amp; GEM runs…</span>
                  </div>
                ) : ensemble ? (
                  <>
                    <p className="ai-consensus-headline">
                      {activeModelSpec
                        ? `Showing 10-day ${activeModelSpec.label} median & p10–p90 spread${
                            activeModelSpec.id === 'icon' ? ' (DWD ICON runs through Day 7).' : '.'
                          }`
                        : ensemble.headline}
                    </p>
                    <div
                      className="model-filter-bar"
                      role="radiogroup"
                      aria-label="Forecast ensemble model filter"
                      onKeyDown={handleRadioGroupKeyDown}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={modelFilter === 'all'}
                        className={`model-filter-pill ${modelFilter === 'all' ? 'is-active' : ''}`}
                        onClick={() => setModelFilter('all')}
                      >
                        <span>All</span>
                        <span className="model-pill-cnt">{ensemble.totalMembers}</span>
                      </button>
                      {ENSEMBLE_MODEL_SPECS.map((spec) => {
                        const cnt = ensemble.modelCounts[spec.id] ?? 0;
                        if (cnt === 0) return null;
                        return (
                          <button
                            key={spec.id}
                            type="button"
                            role="radio"
                            aria-checked={modelFilter === spec.id}
                            className={`model-filter-pill ${modelFilter === spec.id ? 'is-active' : ''}`}
                            title={`${spec.label} (${cnt} ${spec.kind === 'ai' ? 'AI' : 'physics'} ensemble members)`}
                            onClick={() => setModelFilter(spec.id)}
                          >
                            <span>{spec.shortLabel}</span>
                            <span className="model-pill-cnt">{cnt}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : ensembleFailed ? (
                  <p className="ai-consensus-headline is-muted">
                    Showing 10-day forecast (multi-model ensemble temporarily unavailable).
                  </p>
                ) : (
                  <p className="ai-consensus-headline is-muted">
                    Loading Euro IFS, Euro AIFS, WeatherNext 2, GFS, ICON &amp; GEM spread…
                  </p>
                )}
              </div>

              {/* 10-Day Interactive Rows with p10–p90 Multi-Model Uncertainty Bars */}
              {weather.daily && weather.daily.length > 0 ? (
                <div className="five-day-list">
                  {weather.daily.map((day, idx) => {
                    const ai = tenDayRange.ensByDate.get(day.date);
                    const sel = selectModelStatsForDay(ai, modelFilter);
                    const modelUnavailableForDay = Boolean(
                      ai && modelFilter !== 'all' && !sel,
                    );
                    const isOpen = expandedDayDate === day.date;
                    const { short, sub } = formatDayHeading(day.date, idx);
                    const nwsDayPeriods = matchNwsPeriodsForDate(weather.nwsPeriods, day.date);

                    // Use selected model (or full 6-model consensus) median + p10..p90 whiskers
                    const lowC = sel ? sel.tempMinC.p50 : day.tempMinC;
                    const highC = sel ? sel.tempMaxC.p50 : day.tempMaxC;
                    const barLeftPct = Math.max(
                      0,
                      Math.min(100, ((lowC - tenDayRange.minC) / tenDayRange.spanC) * 100),
                    );
                    const barRightPct = Math.max(
                      barLeftPct + 4,
                      Math.min(100, ((highC - tenDayRange.minC) / tenDayRange.spanC) * 100),
                    );
                    const p10LeftPct = sel
                      ? Math.max(
                          0,
                          Math.min(
                            100,
                            ((sel.tempMinC.p10 - tenDayRange.minC) / tenDayRange.spanC) * 100,
                          ),
                        )
                      : barLeftPct;
                    const p90RightPct = sel
                      ? Math.max(
                          barRightPct,
                          Math.min(
                            100,
                            ((sel.tempMaxC.p90 - tenDayRange.minC) / tenDayRange.spanC) * 100,
                          ),
                        )
                      : barRightPct;

                    const precipPct = sel
                      ? modelFilter === 'all'
                        ? Math.max(day.precipProbMax, sel.wetPct)
                        : sel.wetPct
                      : day.precipProbMax;
                    const snowFlag = sel
                      ? sel.snowPct >= 20
                      : day.snowfallSumCm >= 0.3;
                    const splitBadge =
                      modelFilter === 'all' &&
                      ai?.scenario &&
                      ai.scenario.kind !== 'high-confidence'
                        ? ai.scenario
                        : null;
                    const scenarioText = ai ? formatEnsembleScenarioText(ai, units) : null;
                    const availableModels = ai
                      ? ENSEMBLE_MODEL_SPECS.map((spec) => ai.models[spec.id]).filter(
                          (m): m is NonNullable<typeof m> => Boolean(m && m.memberCount > 0),
                        )
                      : [];

                    return (
                      <div
                        key={day.date}
                        className={`five-day-item ${isOpen ? 'is-open' : ''} ${
                          splitBadge ? `has-${splitBadge.kind}` : ''
                        } ${modelUnavailableForDay ? 'is-model-ended' : ''}`}
                      >
                        <button
                          type="button"
                          className="five-day-row-btn"
                          aria-expanded={isOpen}
                          onClick={() =>
                            setExpandedDayDate((cur) => (cur === day.date ? null : day.date))
                          }
                        >
                          <div className="five-day-name-col">
                            <span className="five-day-weekday">{short}</span>
                            <span className="five-day-date">{sub}</span>
                          </div>

                          <div className="five-day-precip-col">
                            {modelUnavailableForDay ? (
                              <span className="five-day-dry-label">
                                {activeModelSpec?.shortLabel ?? 'Model'} 7d
                              </span>
                            ) : precipPct >= 15 ? (
                              <span
                                className={`five-day-precip-pill ${
                                  snowFlag ? 'is-snow' : 'is-rain'
                                }`}
                              >
                                {snowFlag ? (
                                  <Snowflake size={11} aria-hidden="true" />
                                ) : (
                                  <CloudRain size={11} aria-hidden="true" />
                                )}
                                <span>{Math.round(precipPct)}%</span>
                              </span>
                            ) : (
                              <span className="five-day-dry-label">
                                {describeWmoCode(day.weatherCode).replace('Mainly ', '')}
                              </span>
                            )}
                          </div>

                          <div className="five-day-temp-col">
                            <span className="five-day-low">{fmtTemp(lowC, units)}</span>
                            <div
                              className="five-day-range-track"
                              aria-hidden="true"
                              title={
                                sel
                                  ? `p10–p90 spread (${sel.memberCount} runs): Low ${fmtTemp(sel.tempMinC.p10, units)}–${fmtTemp(sel.tempMinC.p90, units)}, High ${fmtTemp(sel.tempMaxC.p10, units)}–${fmtTemp(sel.tempMaxC.p90, units)}`
                                  : undefined
                              }
                            >
                              {sel && (
                                <span
                                  className="five-day-range-whisker"
                                  style={{
                                    left: `${p10LeftPct.toFixed(1)}%`,
                                    width: `${Math.max(4, p90RightPct - p10LeftPct).toFixed(1)}%`,
                                  }}
                                />
                              )}
                              <span
                                className="five-day-range-core"
                                style={{
                                  left: `${barLeftPct.toFixed(1)}%`,
                                  width: `${Math.max(6, barRightPct - barLeftPct).toFixed(1)}%`,
                                }}
                              />
                            </div>
                            <span className="five-day-high">{fmtTemp(highC, units)}</span>
                          </div>

                          <ChevronDown
                            size={14}
                            className={`five-day-chevron ${isOpen ? 'is-rotated' : ''}`}
                            aria-hidden="true"
                          />
                        </button>

                        {/* Compact inline bimodal/divergence callout strip right on the day card */}
                        {splitBadge && !isOpen && (
                          <div className="five-day-inline-alert">
                            <span className={`ai-split-tag is-${splitBadge.kind}`}>
                              {splitBadge.badge}
                            </span>
                            <span className="five-day-inline-sub">
                              {splitBadge.kind === 'rain-snow-split'
                                ? `${splitBadge.snowPct}% snow · ${splitBadge.rainPct}% rain`
                                : splitBadge.kind === 'track-split'
                                  ? `${splitBadge.wetPct}% wet · ${splitBadge.dryPct}% dry`
                                  : splitBadge.divergence
                                    ? `${splitBadge.divergence.highLabel} vs ${splitBadge.divergence.lowLabel}`
                                    : 'Tap to compare models'}
                            </span>
                          </div>
                        )}

                        {/* Expanded Multi-Model Ensemble + Side-by-Side Comparison + NWS Text */}
                        {isOpen && (
                          <div className="five-day-detail">
                            <div className="five-day-detail-top">
                              <span className="five-day-cond-text">
                                {describeWmoCode(day.weatherCode)} · Wind up to{' '}
                                {fmtWind(sel ? sel.windMaxKmh.p50 : day.windMaxKmh, units)}
                              </span>
                              {ai && (
                                <span className={`ai-conf-pill is-${ai.confidence}`}>
                                  {ai.confidence === 'high'
                                    ? 'High Confidence'
                                    : ai.confidence === 'moderate'
                                      ? 'Moderate Spread'
                                      : 'High Uncertainty'}
                                </span>
                              )}
                            </div>

                            {scenarioText && (
                              <p
                                className={`ai-scenario-callout ${
                                  splitBadge ? `is-${splitBadge.kind}` : ''
                                }`}
                              >
                                {scenarioText}
                              </p>
                            )}

                            {ai && (
                              <>
                                {sel && (
                                  <div className="ai-spread-grid">
                                    <div className="ai-spread-box">
                                      <span className="ai-spread-lbl">High (p10–p90)</span>
                                      <strong className="ai-spread-val">
                                        {fmtTemp(sel.tempMaxC.p10, units)} –{' '}
                                        {fmtTemp(sel.tempMaxC.p90, units)}
                                      </strong>
                                    </div>
                                    <div className="ai-spread-box">
                                      <span className="ai-spread-lbl">Low (p10–p90)</span>
                                      <strong className="ai-spread-val">
                                        {fmtTemp(sel.tempMinC.p10, units)} –{' '}
                                        {fmtTemp(sel.tempMinC.p90, units)}
                                      </strong>
                                    </div>
                                    <div className="ai-spread-box">
                                      <span className="ai-spread-lbl">Precip (p10–p90)</span>
                                      <strong className="ai-spread-val">
                                        {fmtLiquid(sel.precipMm.p10, units)} –{' '}
                                        {fmtLiquid(sel.precipMm.p90, units)}
                                      </strong>
                                    </div>
                                    <div className="ai-spread-box">
                                      <span className="ai-spread-lbl">Snow Chance</span>
                                      <strong className="ai-spread-val">
                                        {sel.snowPct > 0
                                          ? `${sel.snowPct}% (p90 ${fmtSnow(sel.snowCm.p90, units)})`
                                          : '0%'}
                                      </strong>
                                    </div>
                                  </div>
                                )}

                                {availableModels.length > 0 && (
                                  <div className="ai-model-compare">
                                    {availableModels.map((m) => (
                                      <div
                                        key={m.id}
                                        className={`ai-model-row ${
                                          modelFilter === m.id ? 'is-selected' : ''
                                        }`}
                                        title={`${m.label}: ${m.memberCount} ensemble members · ${m.weightPct}% skill weight on ${short}`}
                                      >
                                        <span className="ai-model-name">
                                          <span>{m.label}</span>
                                          <span className={`ai-model-kind is-${m.kind}`}>
                                            {m.kind === 'ai' ? 'AI' : 'PHYS'}
                                          </span>
                                          <span className="ai-model-cnt">
                                            {modelFilter === 'all'
                                              ? `${m.weightPct}%`
                                              : `(${m.memberCount})`}
                                          </span>
                                        </span>
                                        <span className="ai-model-nums">
                                          {fmtTemp(m.tempMaxC.p50, units)} /{' '}
                                          {fmtTemp(m.tempMinC.p50, units)}
                                          {m.precipMm.p50 >= 0.3
                                            ? ` · ${fmtLiquid(m.precipMm.p50, units)}`
                                            : ' · Dry'}
                                          {m.snowCm.p50 >= 0.5
                                            ? ` (${fmtSnow(m.snowCm.p50, units)}❄)`
                                            : ''}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </>
                            )}

                            {nwsDayPeriods.length > 0 && (
                              <div className="five-day-nws-box">
                                {nwsDayPeriods.map((p) => (
                                  <div key={p.name} className="five-day-nws-period">
                                    <strong>NWS {p.name}:</strong> {p.detailedForecast}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="alert-empty-box">
                  <p>10-day forecast unavailable for this point.</p>
                </div>
              )}

              <p className="ai-attribution-note">
                Lead-time skill weighted globally: WeatherNext 2 (64) · ECMWF IFS (51) &amp; AIFS
                (51) · DWD ICON (40) · NOAA GEFS (31) · ECCC GEM (21) via Open-Meteo
                {weather.nwsPeriods && weather.nwsPeriods.length > 0
                  ? ' · Official NWS text'
                  : ''}
                .
              </p>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
