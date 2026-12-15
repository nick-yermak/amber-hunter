# FDF-4 offline geographic assessment

Use archived snapshots, a local coastline dataset and local GIS tools. Keep downloads, derivatives and results in the external evidence archive. Phase A specifies reproduction steps. Hosted coordinates, geographic verdicts and native mask suitability remain pending.

## Inputs and audit trail

1. Record the reviewed Git head, snapshot export SHA-256, configuration ID and version, ingestion slot and snapshot ID. Read the six configurations and pilot beach references (Sobieszewo, Orle and Mikoszewo) from [the authoritative API configuration](../../../apps/api/src/source-data/config.mts).
2. Preserve the [OSM land polygons](https://osmdata.openstreetmap.de/data/land-polygons.html) WGS84 complete polygon ZIP and its source date/version (publisher timestamp plus retrieval UTC if no version is provided). Record URL, SHA-256, extracted layer checksums, CRS, license and attribution. Retain the original bytes because the downloadable snapshot can change. If the source extent, geometry validity, CRS or vintage is uncertain, record the affected results as inconclusive.
3. Record GIS/GEOS and PROJ versions, selection expressions, source extents, any clip or geometry repair, and checksums for exported point, line and result layers. Work offline after acquiring the approved data and tools. Save maps with axes, scale, legend, dataset date and attribution (© OpenStreetMap contributors, ODbL). Keep basemap layers off unless their local data and license are recorded.

## G1 — coordinates and distances

Start from [geography.csv](geography.csv). Make one row per expected UTC slot and configuration, including a reason when the snapshot is missing. Extract the original request coordinates and returned coordinates separately from the immutable snapshot. Join configuration versions and their beach references, and retain the exact decimal input. Compare returned coordinates using exact stored latitude/longitude equality for each configuration across qualifying cycles. Reconcile each changed coordinate against the recorded eligibility outcome and the slot's eligible reference. Compare the three Marine series at shared valid times and preserve any shared coordinates and identical series with their distinct configuration provenance.

For every row with a snapshot, use [PROJ geod](https://proj.org/en/stable/apps/geod.html) to measure beach-to-request, request-to-return and beach-to-return distance on WGS84. Use decimal latitude before longitude. Archive both input and output and take the third output field (metres). Flag marine beach-to-return distances over 9,000 m for investigation.

```sh
printf '%s %s %s %s\n' "$from_lat" "$from_lon" "$to_lat" "$to_lon" |
  LC_ALL=C geod -I -f '%.12f' -F '%.6f' +ellps=WGS84 +units=m
```

## G2 — independent land/sea classification

Load the CSV twice as WGS84 points in a local GIS, with longitude as X and latitude as Y for the requested and returned layers. Join results by slot and configuration version. Test points against the WGS84 land polygons using point within polygon and intersects/touches. Strictly interior points are land. Boundary touches, invalid geometry and uncertain coverage are unresolved. A point disjoint from all land polygons is water only where the dataset provides valid complete coverage. Preserve any land finding, including the exact polygon and map context. Record all Weather and Marine classifications.

## G3 — coastal and offshore suitability

Construct the WGS84 geodesic from each beach reference to its returned point using the same PROJ input pairs. Use the intermediate points form of `geod` with `+lat_1`, `+lon_1`, `+lat_2`, `+lon_2`, `+ellps=WGS84`, `-f '%.12f'` and `+n_S` set to at least 2 and rounded up from distance in metres divided by 100. Preserve the generated order and assign X = longitude and Y = latitude in the GIS. Create a line per configuration and returned point. Intersect the lines and land polygons and export the intersection geometry. Record any initial shore crossing separately from re-entry into land or a barrier between the shore and the returned point. Inspect the mouth of the Vistula, islands, spits, barriers and near-shore features using versioned local geography. Record coastline distance and the reason for the suitability verdict, including investigation of every distance above 9 km. Densification provides a map and intersection approximation. Inspect borderline cases at higher resolution and document any uncertainty. The 9 km screen is a heuristic tied to nominal model resolution.

## G4 — native ECMWF WAM mask

Require authoritative, versioned native-grid or wet/dry mask evidence for the relevant ECMWF WAM grid. Record its origin, coverage, model/grid version, checksum, coordinate convention and the evidence linking each returned point to a native cell. Inspect the wet/dry status of each mapped cell. The independent coastline classification and Open-Meteo's requested sea selection cannot establish native cell identity. If the native evidence or correspondence is unavailable, record G4 INCONCLUSIVE. Confirmed unsuitable mapping is FAIL and triggers the Issue's escalation. Preserve disagreements as evidence and request a separate architectural decision before reconfiguration.
