export function earthquakeArchive(fetchedAt = '2026-12-03T04:00:00.000Z') {
  const observedAt = '2025-12-19T04:23:28.200Z';
  const timeSeries = Array.from({ length: 24000 }, (_, index) => {
    const time = Number((index * 0.005).toFixed(3));
    const u = Number(((index % 841 - 420) / 100).toFixed(2));
    return { time, timeStr: time.toFixed(3), u, n: 0, e: 0,
      acceleration: Math.abs(u), absAcceleration: Math.abs(u), index };
  });
  const lines = [`# StationCode: DH3A`, `# StartTime: ${observedAt}`, '#DataSequence:',
    ...timeSeries.map(row => `${row.time.toFixed(3)} ${row.u.toFixed(6)} 0.000000 0.000000`)];
  const raw = lines.join('\n').padEnd(984329, ' ');
  return { success: true, dataStatus: 'historical', timestamp: fetchedAt, data: {
    dataStatus: 'historical', observedAt, timestamp: '20251219042328.20', pga: 4.2, pgv: 0.6,
    raw, lines, time_series: timeSeries, values: timeSeries.map(row => row.absAcceleration), labels: timeSeries.map(row => row.time),
    parsed: { raw: lines, count: lines.length, timeSeries, pga: 4.2,
      metadata: { stationCode: 'DH3A', startTime: observedAt, sampleRate: 200, recordLength: 120 } }
  } };
}

export function microseismicArchive(fetchedAt = '2026-12-03T04:00:00.000Z') {
  const flagsObservedAt = '2026-12-02T14:00:04.000Z';
  const eventTime = '2026-12-03-03-59-00';
  return { success: true, dataStatus: 'historical', timestamp: fetchedAt, data: {
    dataStatus: 'historical', flagsObservedAt, observedAt: '2026-12-03T03:59:00.000Z',
    warningFlags: [{ Measurements: [{ Value: 0, TimeStamp: '2026-12-02T22-00-04+08:00' }] }],
    catalog: { date: '20261203', headers: ['No', 'DateTime(UTC+0)', 'Time(sec)', 'Type'], count: 1,
      records: [{ No: '1', 'DateTime(UTC+0)': eventTime, 'Time(sec)': '+ 81', Type: 'TYPE B' }] },
    time_series: [{ time: eventTime, timestamp: eventTime, value: 81, type: 'TYPE B' }], values: [81]
  } };
}
