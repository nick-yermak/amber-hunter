// Synthetic v1 inputs. These values and coordinates are not provider observations or forecasts.
export const fixtureVersion = 1;

export const syntheticContext = {
  id: 'synthetic-snapshot-v1',
  schemaVersion: 1,
  requestHour: Date.parse('2026-01-01T00:00:00Z') / 1000,
  fetchedAt: Date.parse('2026-01-01T00:05:00Z') / 1000,
};

export function syntheticWeather(requestHour = syntheticContext.requestHour) {
  const time = syntheticHours(requestHour);
  return {
    latitude: 55,
    longitude: 19,
    utc_offset_seconds: 0,
    hourly_units: { time: 'unixtime', wind_speed_10m: 'm/s', wind_direction_10m: '°', wind_gusts_10m: 'm/s' },
    hourly: {
      time,
      wind_speed_10m: time.map((): number | null => 3),
      wind_direction_10m: time.map((): number | null => 270),
      wind_gusts_10m: time.map((): number | null => 5),
    },
  };
}

export function syntheticMarine(requestHour = syntheticContext.requestHour) {
  const time = syntheticHours(requestHour);
  return {
    latitude: 55,
    longitude: 19,
    utc_offset_seconds: 0,
    hourly_units: { time: 'unixtime', wave_height: 'm', wave_direction: '°', wave_period: 's' },
    hourly: {
      time,
      wave_height: time.map((): number | null => 0.5),
      wave_direction: time.map((): number | null => 90),
      wave_period: time.map((): number | null => 4),
    },
  };
}

function syntheticHours(requestHour: number) {
  return Array.from({ length: 240 }, (_, index) => requestHour + (index - 72) * 3600);
}
