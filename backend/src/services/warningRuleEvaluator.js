const severity = { unknown: -1, normal: 0, medium: 1, high: 2 };
const iso = value => {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

export function hasWarningCatalogHeaders(headers) {
  const expected = ['No', 'DateTime(UTC+0)', 'Time(sec)', 'Type'];
  return Array.isArray(headers) && headers.length === expected.length &&
    headers.every((header, index) => typeof header === 'string' && header.trim() === expected[index]);
}

function earthquakeWaveform(payload) {
  const field = [[payload?.parsed, 'timeSeries'], [payload, 'time_series'], [payload, 'timeSeries']]
    .find(([object, key]) => object && Object.hasOwn(object, key));
  return { present: Boolean(field), series: field ? field[0][field[1]] : undefined };
}

function validEarthquakeWaveform(series) {
  return Array.isArray(series) && series.length > 0 && series.every((point, index) =>
    Number.isFinite(point?.time) && point.time >= 0 && Number.isFinite(point.absAcceleration) && point.absAcceleration >= 0 &&
    (index === 0 || point.time > series[index - 1].time));
}

export function normalizeWarningObservation(kind, result) {
  let payload = result?.data ?? null;
  if (kind === 'earthquake' && payload) {
    const { present, series } = earthquakeWaveform(payload);
    payload = { ...payload };
    for (const key of ['raw', 'lines', 'time_series', 'timeSeries', 'values', 'labels']) delete payload[key];
    if (payload.parsed || present) {
      payload.parsed = { ...payload.parsed, ...(present ? { timeSeries: Array.isArray(series) ? series.map(point => ({
        time: point?.time,
        absAcceleration: point && Object.hasOwn(point, 'absAcceleration') ? point.absAcceleration
          : Number.isFinite(point?.acceleration) ? Math.abs(point.acceleration) : null
      })) : series ?? null } : {}) };
      delete payload.parsed.raw;
    }
  }
  const rawStatus = result?.dataStatus ?? payload?.dataStatus;
  const missing = !payload;
  const validCatalog = hasWarningCatalogHeaders(payload?.catalog?.headers) && Array.isArray(payload?.catalog?.records);
  const invalid = (kind === 'microseismic' && payload?.catalog && !validCatalog) ||
    (rawStatus === 'empty' && !(kind === 'microseismic' && payload?.flagsObservedAt && validCatalog));
  return {
    payload,
    observedAt: kind === 'microseismic' ? payload?.flagsObservedAt ?? null : payload?.observedAt ?? null,
    fetchedAt: result?.timestamp ?? null,
    dataStatus: result?.success === false ? 'error' : missing ? 'missing' : invalid ? 'invalid' : 'ok'
  };
}

function catalogTime(value) {
  if (typeof value !== 'string') return null;
  let normalized = value.replace(/^(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-(\d{2})$/, '$1T$2:$3:$4Z');
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) normalized += 'Z';
  return iso(normalized);
}

export function canDisplayWarningChart(kind, observation) {
  if (observation?.dataStatus !== 'ok' || !iso(observation.observedAt)) return false;
  const fetchedAt = observation.fetchedAt ? iso(observation.fetchedAt) : null;
  if (observation.fetchedAt && (!fetchedAt || new Date(observation.observedAt) > new Date(fetchedAt))) return false;
  const payload = observation.payload;
  if (kind === 'earthquake') {
    return Number.isFinite(payload?.pga) && payload.pga >= 0 && validEarthquakeWaveform(earthquakeWaveform(payload).series);
  }
  if (kind !== 'microseismic' || !hasWarningCatalogHeaders(payload?.catalog?.headers)) return false;
  const records = payload.catalog.records;
  const series = payload.time_series;
  const validTime = value => {
    const time = catalogTime(value);
    return time && (!fetchedAt || new Date(time) <= new Date(fetchedAt));
  };
  return Array.isArray(records) && records.length > 0 && records.every(record =>
    validTime(record?.['DateTime(UTC+0)'] ?? record?.timestamp ?? record?.time) && typeof (record?.Type ?? record?.type) === 'string' && (record.Type ?? record.type).trim()) &&
    Array.isArray(series) && series.length > 0 && series.every(point => Number.isFinite(point?.value) && validTime(point.timestamp || point.time));
}

function rainfallValue(rule, payload, observedAt) {
  const rows = payload?.timeSeries ?? payload?.time_series;
  if (rule.metric === 'hourly') return payload?.hourly ?? payload?.latest?.hourly ?? rows?.at(-1)?.hourly ?? null;
  if (!Array.isArray(rows) || !Number.isInteger(rule.windowHours) || rule.windowHours < 1 || rule.windowHours > 168) return null;
  const end = new Date(observedAt).getTime();
  const start = end - rule.windowHours * 3600000;
  const points = rows.map(row => ({ time: iso(row.observedAt || row.datetime || row.time), value: row[rule.metric] }))
    .filter(row => row.time).map(row => ({ ...row, time: new Date(row.time).getTime() }))
    .filter(row => row.time >= start && row.time <= end).sort((a, b) => a.time - b.time);
  // Do not approximate missing window boundaries or silently bridge incomplete hourly data.
  if (points.length < 2 || points[0].time !== start || points.at(-1).time !== end || points.some((row, index) =>
    !Number.isFinite(row.value) || row.value < 0 || (index > 0 && (row.time <= points[index - 1].time || row.time - points[index - 1].time > 3600000)))) return null;
  if (rule.metric !== 'accumulated' || points.some((row, index) => index > 0 && row.value < points[index - 1].value)) return null;
  return points.at(-1).value - points[0].value;
}

function microTypes(payload, observedAt, staleSeconds) {
  if (payload?.catalog && !hasWarningCatalogHeaders(payload.catalog.headers)) return null;
  if (Array.isArray(payload?.types) && payload.types.every(type => typeof type === 'string')) return payload.types;
  const flags = payload?.warningFlags;
  if (flags && !Array.isArray(flags) && Array.isArray(flags.warnings) && Array.isArray(flags.alerts)) {
    const types = [...flags.warnings, ...flags.alerts].map(item => typeof item === 'string' ? item : item?.type ?? item?.Type);
    return types.every(type => typeof type === 'string') ? types : null;
  }
  if (Array.isArray(flags) && flags.length > 0 && flags.every(station => Array.isArray(station?.Measurements) && station.Measurements.length > 0 &&
    station.Measurements.every(item => Number.isFinite(item?.Value)))) {
    const catalog = payload.catalog;
    const heartbeat = new Date(observedAt);
    const utcDay = heartbeat.toISOString().slice(0, 10).replaceAll('-', '');
    const localDay = `${heartbeat.getFullYear()}${String(heartbeat.getMonth() + 1).padStart(2, '0')}${String(heartbeat.getDate()).padStart(2, '0')}`;
    if (!catalog || !hasWarningCatalogHeaders(catalog.headers) || ![utcDay, localDay].includes(catalog.date) || !Array.isArray(catalog.records)) return null;
    const recent = [];
    for (const record of catalog.records) {
      const rawTime = record?.['DateTime(UTC+0)'] ?? record?.timestamp ?? record?.time;
      const time = typeof rawTime === 'string' ? iso(rawTime.replace(/^(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-(\d{2})$/, '$1T$2:$3:$4Z')) : null;
      const type = record?.Type ?? record?.type;
      if (!time || typeof type !== 'string' || !type.trim() || new Date(time) > heartbeat) return null;
      if (heartbeat - new Date(time) <= staleSeconds * 1000) recent.push(type);
    }
    return recent;
  }
  return null;
}

export function assessWarningObservation({ kind, source, observation, now = new Date(), published = true }) {
  const observedAt = iso(observation?.observedAt);
  const at = iso(now);
  const health = (dataStatus, reason) => ({ dataStatus, reason, observedAt });
  if (!published) return health('unpublished', '資料來源尚未發布');
  if (!source?.enabled) return health('disabled', '資料來源已停用');
  if (!observation) return health('missing', '尚無可用觀測資料');
  if (observation.dataStatus && observation.dataStatus !== 'ok') return health(observation.dataStatus, '觀測資料取得異常');
  if (!observedAt || !at || !Number.isFinite(source.staleSeconds) || source.staleSeconds < 0) return health('invalid', '觀測時間或資料時效設定無效');
  const waveform = kind === 'earthquake' ? earthquakeWaveform(observation.payload) : null;
  if (waveform?.present && !validEarthquakeWaveform(waveform.series)) return health('invalid', '地震波形樣本或時間順序無效');
  const age = new Date(at) - new Date(observedAt);
  if (age < 0) return health('invalid', '觀測時間晚於目前時間');
  if (age > source.staleSeconds * 1000) return health('stale', '觀測資料已逾時');
  const payload = observation.payload;
  if (kind === 'microseismic') {
    if (microTypes(payload, observedAt, source.staleSeconds) === null) return health('invalid', '缺少有效事件觀測資料');
  } else {
    const rows = payload?.timeSeries ?? payload?.time_series;
    const value = kind === 'earthquake' ? payload?.pga : kind === 'rainfall' ? payload?.hourly ?? payload?.latest?.hourly ?? rows?.at(-1)?.hourly : null;
    if (!Number.isFinite(value) || value < 0) return health('invalid', '缺少有效觀測讀值');
  }
  return health('ok', '觀測資料有效');
}

export function evaluateWarningRule({ kind, rule, source, observation, previous, now = new Date(), published = true }) {
  const evaluatedAt = iso(now);
  const observedAt = iso(observation?.observedAt);
  const base = { evaluatedAt, observedAt, value: null, candidateLevel: null, candidateSince: null };
  const degraded = (dataStatus, reason) => ({ ...base,
    level: ['high', 'medium'].includes(previous?.level) ? previous.level : 'unknown',
    dataStatus, reason, text: reason });
  if (!published) return { ...degraded('unpublished', '警戒規則尚未發布'), level: 'unknown' };
  if (!rule?.enabled || !source?.enabled) return { ...degraded('disabled', '警戒規則或資料來源尚未啟用'), level: 'unknown' };
  if (!observation) return degraded('missing', '尚無可用觀測資料');
  if (observation.dataStatus && observation.dataStatus !== 'ok') return degraded(observation.dataStatus, '觀測資料取得異常，保留最後有效資料');
  if (!evaluatedAt || !observedAt || !Number.isFinite(source.staleSeconds) || source.staleSeconds < 0) return degraded('invalid', '觀測時間或資料時效設定無效');
  const waveform = kind === 'earthquake' ? earthquakeWaveform(observation.payload) : null;
  if (waveform?.present && !validEarthquakeWaveform(waveform.series)) return degraded('invalid', '地震波形樣本或時間順序無效');
  const age = new Date(evaluatedAt) - new Date(observedAt);
  if (age < 0) return degraded('invalid', '觀測時間晚於目前時間');
  if (age > source.staleSeconds * 1000) return degraded('stale', '觀測資料已逾時');
  const previousObservedAt = iso(previous?.observedAt);
  if (previousObservedAt && new Date(previousObservedAt) > new Date(observedAt)) return degraded('invalid', '觀測時間早於最後有效資料');
  let target;
  let value;
  if (kind === 'microseismic') {
    const types = microTypes(observation.payload, observedAt, source.staleSeconds);
    if (!types || !Array.isArray(rule.alertTypes) || !Array.isArray(rule.warningTypes)) return degraded('invalid', '缺少有效事件類型資料');
    value = types;
    target = types.some(type => rule.alertTypes.includes(type)) ? 'high' : types.some(type => rule.warningTypes.includes(type)) ? 'medium' : 'normal';
  } else {
    if (!['rainfall', 'earthquake'].includes(kind) || !Number.isFinite(rule.yellow) || !Number.isFinite(rule.red) || rule.yellow >= rule.red) return degraded('invalid', '尚未設定有效警戒門檻');
    value = kind === 'earthquake' && rule.metric === 'pga' ? observation.payload?.pga : kind === 'rainfall' ? rainfallValue(rule, observation.payload, observedAt) : null;
    if (!Number.isFinite(value) || value < 0) return degraded('invalid', '缺少完整且有效的指標觀測資料');
    target = value >= rule.red ? 'high' : value >= rule.yellow ? 'medium' : 'normal';
  }
  if (![rule.triggerSeconds, rule.recoverySeconds].every(value => Number.isInteger(value) && value >= 0 && value <= 86400)) return degraded('invalid', '持續時間設定無效');
  const previousLevel = Object.hasOwn(severity, previous?.level) ? previous.level : 'unknown';
  const increasing = target !== 'normal' && severity[target] > severity[previousLevel];
  const duration = increasing ? rule.triggerSeconds : rule.recoverySeconds;
  const continuous = previousObservedAt && new Date(observedAt) - new Date(previousObservedAt) <= source.staleSeconds * 1000;
  const candidateSince = continuous && previous?.dataStatus === 'ok' && previous.candidateLevel === target && iso(previous.candidateSince) && new Date(previous.candidateSince) <= new Date(observedAt)
    ? iso(previous.candidateSince) : observedAt;
  const ready = target === previousLevel || duration === 0 || new Date(observedAt) - new Date(candidateSince) >= duration * 1000;
  const reason = ready ? '已依發布規則及有效觀測資料判定' : increasing ? '尚未達到警戒觸發持續時間' : '尚未達到警戒復原持續時間';
  return { ...base, value, level: ready ? target : previousLevel, dataStatus: 'ok', reason, text: reason,
    candidateLevel: ready ? null : target, candidateSince: ready ? null : candidateSince };
}
