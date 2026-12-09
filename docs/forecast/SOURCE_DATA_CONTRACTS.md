# FDF-1 source data contracts

The offline boundary in [apps/api/src/source-data](../../apps/api/src/source-data) validates unknown Open-Meteo response bodies and produces independently serializable Weather and Marine snapshots. The contracts have no runtime infrastructure dependencies. See [AH-020](AH-020_FEASIBILITY_ASSESSMENT.md) for the sampling evidence and decisions and the [epic](FORECAST_DATA_FOUNDATION_EPIC.md) for the release gates.

## Request configuration

Each sampling point has a stable `open-meteo-{weather|marine}-{beach-id}` identifier and starts at version 1. Weather uses `/v1/forecast` on `api.open-meteo.com`, Best Match and land selection. Marine uses `/v1/marine` on `marine-api.open-meteo.com`, provisional ECMWF WAM and sea selection. There is no model fallback. Both request `past_hours=72`, `forecast_hours=168`, `timezone=GMT` and `timeformat=unixtime`. Weather requests `wind_speed_unit=ms`.

The existing Sobieszewo, Orle and Mikoszewo coordinates are copied from AH-020. Schema v1 records beach reference, requested sampling coordinates and returned coordinates separately. A configuration can associate multiple beach references with one series. Version 1 configures one sampling point per beach and source. Equal returned coordinates or series do not establish native grid cell identity. Beach-scale accuracy and marine mask suitability remain unverified.

| Source | Required variable | Provider and normalized unit |
|---|---|---|
| Weather | `wind_speed_10m` | `m/s` |
| Weather | `wind_direction_10m` | `°` |
| Weather | `wind_gusts_10m` | `m/s` |
| Marine | `wave_height` (significant height) | `m` |
| Marine | `wave_direction` | `°` |
| Marine | `wave_period` | `s` |

## Validation and normalized output

`normalizeSnapshot` takes the source kind, pilot beach ID, unknown response body and explicit snapshot context. The caller supplies the ID, schema version, retrieval time and UTC request-hour anchor. A failure returns a field path and diagnostic. Required latitude, longitude, UTC offset, hourly timestamps, units and variable arrays are checked before a snapshot is returned. Units must match the configured request. Additional provider fields are ignored. Speeds, gusts and heights must be finite and nonnegative. A supplied wave period must be positive. Wind and wave directions are where the phenomenon comes **from**. Accepted directions are 0–360 degrees, with 360 normalized to 0 so values fall in [0, 360). Null directions and periods are preserved without inference.

A successful snapshot contains schema and configuration versions, the exact request representation, coordinates, retrieval time, expected window, provenance, ordered UTC Unix-second valid times and one typed normalized series per required variable. Within a snapshot each series uses its own snapshot's valid-time axis. Different snapshots can have different axes and must be compared by timestamp. The event window is half-open: history is [anchor − 72h, anchor), forecast is [anchor, anchor + 168h). Duplicate, reordered, non-hour-aligned and out-of-window timestamps are rejected. The normalization is independent of host timezone. Europe/Warsaw is a presentation convention only.

Coverage is per variable and per period. `expected` counts target slots, `present` counts timestamps with a supplied array slot including null, and `nonNull` counts supplied values. A period is complete when every target slot has a value, unavailable when none has a value, and partial otherwise. Gaps and explicit nulls are retained without interpolation or zero substitution. Coverage describes the response only and does not determine quality, confidence, safety or publication eligibility.

Retrieval time, hourly valid time, confirmed source run, reported model initialization, publication time and availability time are separate. With no supplied evidence, model identity and run metadata are explicitly unknown. The caller can supply evidence with an origin and verification status. A confirmed run requires verified evidence. A reported initialization does not identify which run produced the hourly series. Recent history is model-derived, distinct from observed conditions and archived forecasts as issued.

## Offline verification and deferred work

[Fixture builders v1](../../apps/api/tests/synthetic-open-meteo-v1.mts) produce synthetic response shapes solely for deterministic validation. They do not establish actual provider behavior, availability or physical accuracy. Run `corepack pnpm source-data:typecheck` and `corepack pnpm source-data:test`. The existing Workspace install job runs both alongside the Angular build and tests.

FDF-2 owns the Worker and persistence foundation. FDF-3 owns scheduled retrieval, operational quality, freshness, selection and retention. FDF-4 owns deployed source/runtime acceptance, independent model-update evidence, geographic checks, attribution and quota measurement. Existing safety and Agent Evals gates continue to apply.
