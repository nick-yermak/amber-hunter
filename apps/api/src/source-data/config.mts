export interface Coordinates {
  readonly latitude: number;
  readonly longitude: number;
}

export interface BeachReference {
  readonly id: 'sobieszewo' | 'orle' | 'mikoszewo';
  readonly coordinates: Coordinates;
}

export const pilotBeachReferences = [
  { id: 'sobieszewo', coordinates: { latitude: 54.355317, longitude: 18.836583 } },
  { id: 'orle', coordinates: { latitude: 54.348133, longitude: 18.874800 } },
  { id: 'mikoszewo', coordinates: { latitude: 54.347655, longitude: 18.977491 } },
] as const satisfies readonly BeachReference[];

export const weatherVariables = [
  { name: 'wind_speed_10m', unit: 'm/s', domain: 'nonnegative' },
  { name: 'wind_direction_10m', unit: '°', domain: 'direction' },
  { name: 'wind_gusts_10m', unit: 'm/s', domain: 'nonnegative' },
] as const;

export const marineVariables = [
  { name: 'wave_height', unit: 'm', domain: 'nonnegative' },
  { name: 'wave_direction', unit: '°', domain: 'direction' },
  { name: 'wave_period', unit: 's', domain: 'positive' },
] as const;

export type Variable = (typeof weatherVariables | typeof marineVariables)[number];

const timeSettings = {
  past_hours: 72,
  forecast_hours: 168,
  timezone: 'GMT',
  timeformat: 'unixtime',
} as const;

function samplingPoints(kind: 'weather' | 'marine') {
  const points = pilotBeachReferences.map((beach) => ({
    id: `open-meteo-${kind}-${beach.id}`,
    version: 1,
    beaches: [beach] as readonly BeachReference[],
    coordinates: { ...beach.coordinates },
  } as const));
  return Object.freeze(points);
}

export const weatherSource = {
  kind: 'weather',
  provider: 'open-meteo',
  endpoint: 'https://api.open-meteo.com/v1/forecast',
  variables: weatherVariables,
  parameters: { ...timeSettings, models: 'best_match', cell_selection: 'land', wind_speed_unit: 'ms' },
  samplingPoints: samplingPoints('weather'),
} as const;

export const marineSource = {
  kind: 'marine',
  provider: 'open-meteo',
  endpoint: 'https://marine-api.open-meteo.com/v1/marine',
  variables: marineVariables,
  parameters: { ...timeSettings, models: 'ecmwf_wam', cell_selection: 'sea' },
  samplingPoints: samplingPoints('marine'),
} as const;

export type Source = typeof weatherSource | typeof marineSource;
export type SamplingPoint = Source['samplingPoints'][number];
