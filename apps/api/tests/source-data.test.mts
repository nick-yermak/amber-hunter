import assert from 'node:assert/strict';
import test from 'node:test';
import { marineSource, weatherSource } from '../src/source-data/config.mts';
import type { ValidationResult } from '../src/source-data/contracts.mts';
import { normalizeSnapshot } from '../src/source-data/normalize.mts';
import { fixtureVersion, syntheticContext, syntheticMarine, syntheticWeather } from './synthetic-open-meteo-v1.mts';

function snapshot<T>(result: ValidationResult<T>): T {
  if (!result.ok) assert.fail(JSON.stringify(result.error));
  return result.snapshot;
}

function rejects(result: ValidationResult<unknown>, path: string) {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.path, path);
}

const weather = (input: unknown) => normalizeSnapshot('weather', 'sobieszewo', input, syntheticContext);
const marine = (input: unknown) => normalizeSnapshot('marine', 'orle', input, syntheticContext);

test('v1 source configuration and full independent snapshots cover each pilot beach', () => {
  assert.equal(fixtureVersion, 1);
  assert.deepEqual(weatherSource.parameters, {
    past_hours: 72, forecast_hours: 168, timezone: 'GMT', timeformat: 'unixtime',
    models: 'best_match', cell_selection: 'land', wind_speed_unit: 'ms',
  });
  assert.deepEqual(marineSource.parameters, {
    past_hours: 72, forecast_hours: 168, timezone: 'GMT', timeformat: 'unixtime',
    models: 'ecmwf_wam', cell_selection: 'sea',
  });
  const fixtures = [
    { snap: weather(syntheticWeather()), names: ['wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'] },
    { snap: marine(syntheticMarine()), names: ['wave_height', 'wave_direction', 'wave_period'] },
  ];
  for (const { snap: result, names } of fixtures) {
    const value = snapshot(result);
    assert.deepEqual(value.request.hourly, names);
    assert.equal(value.hourly.validAt.length, 240);
    assert.equal(value.hourly.validAt[72], syntheticContext.requestHour);
    assert.equal(value.id, syntheticContext.id);
    assert.equal(value.fetchedAt, syntheticContext.fetchedAt);
    assert.equal(value.schemaVersion, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
    assert.deepEqual(value.hourly.series.map(({ variable }) => variable), names);
    for (const { coverage } of value.hourly.series) {
      assert.deepEqual(coverage, {
        history: { expected: 72, present: 72, nonNull: 72, status: 'complete' },
        forecast: { expected: 168, present: 168, nonNull: 168, status: 'complete' },
      });
    }
  }
  for (const source of [weatherSource, marineSource]) {
    assert.deepEqual(source.samplingPoints.map(({ beaches }) => beaches[0].id), ['sobieszewo', 'orle', 'mikoszewo']);
    assert.equal(new Set(source.samplingPoints.map(({ id }) => id)).size, 3);
    assert.ok(source.samplingPoints.every(({ version }) => version === 1));
  }
});

test('v1 sampling point lists resist removal without losing beach resolution', () => {
  for (const source of [weatherSource, marineSource]) {
    assert.equal(Reflect.deleteProperty(source.samplingPoints, 0), false);
    assert.equal(source.samplingPoints.length, 3);
  }
  assert.equal(snapshot(weather(syntheticWeather())).beaches[0].id, 'sobieszewo');
  assert.equal(snapshot(marine(syntheticMarine())).beaches[0].id, 'orle');
});

test('missing hours and explicit nulls are counted separately for each period and variable', () => {
  const input = syntheticWeather();
  for (const values of Object.values(input.hourly)) {
    values.splice(235);
    values.splice(10, 1);
  }
  input.hourly.wind_direction_10m.fill(null);
  input.hourly.wind_speed_10m[0] = 0;
  input.hourly.wind_speed_10m[71] = null;
  const value = snapshot(weather(input));
  assert.deepEqual(value.hourly.validAt, input.hourly.time);
  assert.deepEqual(value.hourly.series[0].values.slice(0, 1), [0]);
  assert.equal(value.hourly.series[0].values[71], null);
  assert.deepEqual(value.hourly.series[0].coverage, {
    history: { expected: 72, present: 71, nonNull: 71, status: 'partial' },
    forecast: { expected: 168, present: 163, nonNull: 162, status: 'partial' },
  });
  assert.deepEqual(value.hourly.series[1].coverage, {
    history: { expected: 72, present: 71, nonNull: 0, status: 'unavailable' },
    forecast: { expected: 168, present: 163, nonNull: 0, status: 'unavailable' },
  });
  for (const values of Object.values(input.hourly)) values.length = 0;
  assert.deepEqual(snapshot(weather(input)).hourly.series[0].coverage.forecast,
    { expected: 168, present: 0, nonNull: 0, status: 'unavailable' });
});

test('rejects malformed schemas, missing required keys, unsupported units and invalid coordinates', () => {
  const input = syntheticWeather();
  rejects(weather(null), 'response');
  rejects(weather({ ...input, latitude: 90.01 }), 'latitude');
  rejects(weather({ ...input, longitude: '-180' }), 'longitude');
  rejects(weather({ ...input, utc_offset_seconds: 3600 }), 'utc_offset_seconds');
  rejects(weather({ ...input, hourly_units: { ...input.hourly_units, time: 'iso8601' } }), 'hourly_units.time');
  rejects(weather({ ...input, hourly_units: { ...input.hourly_units, wind_speed_10m: 'km/h' } }),
    'hourly_units.wind_speed_10m');
  const { wind_speed_10m: _unit, ...remainingUnits } = input.hourly_units;
  rejects(weather({ ...input, hourly_units: remainingUnits }), 'hourly_units.wind_speed_10m');
  const { wind_gusts_10m: _values, ...remainingValues } = input.hourly;
  rejects(weather({ ...input, hourly: remainingValues }), 'hourly.wind_gusts_10m');
  rejects(weather({ ...input, hourly: { ...input.hourly, wind_speed_10m: {} } }), 'hourly.wind_speed_10m');
  input.hourly.wind_speed_10m.pop();
  rejects(weather(input), 'hourly.wind_speed_10m');
  rejects(normalizeSnapshot('weather', 'sobieszewo', syntheticWeather(), { ...syntheticContext, schemaVersion: 2 }),
    'schemaVersion');
  rejects(normalizeSnapshot('weather', 'sobieszewo', syntheticWeather(),
    { ...syntheticContext, requestHour: syntheticContext.requestHour + 1 }), 'requestHour');
});

test('validates numeric domains and preserves nulls and legitimate zeros', () => {
  for (const speed of [-1, NaN, Infinity, '0', undefined]) {
    const input = syntheticWeather();
    rejects(weather({ ...input, hourly: { ...input.hourly, wind_speed_10m: [speed, ...input.hourly.wind_speed_10m.slice(1)] } }),
      'hourly.wind_speed_10m[0]');
  }
  const input = syntheticMarine();
  input.hourly.wave_height[0] = 0;
  input.hourly.wave_direction[0] = null;
  input.hourly.wave_period[0] = null;
  assert.deepEqual(snapshot(marine(input)).hourly.series.map(({ values }) => values[0]), [0, null, null]);
  input.hourly.wave_period[0] = 0;
  rejects(marine(input), 'hourly.wave_period[0]');
});

test('normalizes cardinal wind and wave directions, including north at 360 degrees', () => {
  const w = syntheticWeather();
  const m = syntheticMarine();
  for (const directions of [w.hourly.wind_direction_10m, m.hourly.wave_direction]) {
    directions.splice(0, 5, 0, 90, 180, 270, 360);
  }
  assert.deepEqual(snapshot(weather(w)).hourly.series[1].values.slice(0, 5), [0, 90, 180, 270, 0]);
  assert.deepEqual(snapshot(marine(m)).hourly.series[1].values.slice(0, 5), [0, 90, 180, 270, 0]);
  w.hourly.wind_direction_10m[0] = -1;
  m.hourly.wave_direction[0] = 361;
  rejects(weather(w), 'hourly.wind_direction_10m[0]');
  rejects(marine(m), 'hourly.wave_direction[0]');
});

test('rejects wrong timestamp types, duplicates, reordered hours and values outside the window', () => {
  const input = syntheticWeather();
  const [first, second, third] = input.hourly.time;
  for (const replacement of [first, first + 1, String(second), third]) {
    rejects(weather({ ...input, hourly: { ...input.hourly, time: [first, replacement, ...input.hourly.time.slice(2)] } }),
      replacement === third ? 'hourly.time[2]' : 'hourly.time[1]');
  }
  input.hourly.time[0] = first - 3600;
  rejects(weather(input), 'hourly.time[0]');
});

test('UTC hours cross midnight, year boundary and Warsaw DST transitions without changing coverage', () => {
  const scenarios = [
    ['2026-01-01T00:00:00Z', ['00:00', '01:00', '02:00']],
    ['2026-03-29T01:00:00Z', ['01:00', '03:00', '04:00']],
    ['2026-10-25T01:00:00Z', ['02:00', '02:00', '03:00']],
  ] as const;
  const warsaw = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  for (const [iso, labels] of scenarios) {
    const requestHour = Date.parse(iso) / 1000;
    const value = snapshot(normalizeSnapshot('weather', 'sobieszewo', syntheticWeather(requestHour),
      { ...syntheticContext, requestHour, fetchedAt: requestHour + 300 }));
    const boundary = value.hourly.validAt.slice(71, 74);
    assert.deepEqual(boundary, [requestHour - 3600, requestHour, requestHour + 3600]);
    assert.deepEqual(boundary.map((seconds) => warsaw.format(seconds * 1000)), labels);
    assert.equal(new Date(boundary[0] * 1000).toISOString(),
      new Date(Date.parse(iso) - 3_600_000).toISOString());
    assert.equal(value.hourly.series[0].coverage.history.status, 'complete');
    assert.equal(value.hourly.series[0].coverage.forecast.status, 'complete');
  }
  assert.equal(new Date((syntheticContext.requestHour - 3600) * 1000).toISOString(), '2025-12-31T23:00:00.000Z');
});

test('equal returned coordinates and series keep their independent beach and request provenance', () => {
  const input = syntheticMarine();
  const orle = snapshot(marine(input));
  const other = snapshot(normalizeSnapshot('marine', 'mikoszewo', input, { ...syntheticContext, id: 'other-v1' }));
  assert.deepEqual(orle.returnedCoordinates, other.returnedCoordinates);
  assert.deepEqual(orle.hourly, other.hourly);
  assert.notDeepEqual(orle.beaches, other.beaches);
  assert.notDeepEqual(orle.request.coordinates, other.request.coordinates);
  assert.notDeepEqual(orle.configuration, other.configuration);
  assert.deepEqual(orle.beaches[0].coordinates, { latitude: 54.348133, longitude: 18.8748 });
  input.hourly.wave_height[0] = 9;
  assert.equal(orle.hourly.series[0].values[0], 0.5);
  for (const field of ['actualModel', 'sourceRunAt', 'reportedModelInitializationAt', 'publishedAt', 'availableAt'] as const) {
    assert.deepEqual(orle.provenance[field], { value: null, origin: null, verification: 'unknown' });
  }
  assert.equal(orle.provenance.historySemantics, 'recent-model-derived');
  assert.equal(orle.request.models, 'ecmwf_wam');
});

test('caller-supplied evidence keeps origin and verification without promoting reported initialization', () => {
  const evidence = {
    reportedModelInitializationAt: {
      value: syntheticContext.requestHour - 3600, origin: 'synthetic metadata', verification: 'reported',
    },
  } as const;
  const value = snapshot(normalizeSnapshot('marine', 'orle', syntheticMarine(), { ...syntheticContext, evidence }));
  assert.deepEqual(value.provenance.reportedModelInitializationAt, evidence.reportedModelInitializationAt);
  assert.equal(value.provenance.sourceRunAt.value, null);
  rejects(normalizeSnapshot('marine', 'orle', syntheticMarine(),
    { ...syntheticContext, evidence: { sourceRunAt: evidence.reportedModelInitializationAt } }),
    'evidence.sourceRunAt');
});

test('additive provider fields and optional research data do not enter normalized output', () => {
  const input = syntheticMarine();
  const withExtras = {
    ...input,
    new_provider_field: 123,
    hourly_units: { ...input.hourly_units, swell_wave_height: 'm' },
    hourly: { ...input.hourly, swell_wave_height: [9] },
  };
  assert.deepEqual(marine(withExtras), marine(input));
});
