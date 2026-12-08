-- GIS asset registry (Settings > GIS Settings), shared with the GIS Location
-- page. Live status is NOT stored here: the frontend joins each location to
-- the plant readings by type + zone (jackwell / wtp / oht zone-N).

CREATE TABLE gis_assets (
  id          bigserial        PRIMARY KEY,
  name        TEXT             NOT NULL,
  -- NULL = uncategorized.
  type        TEXT             CHECK (type IN ('jackwell', 'wtp', 'oht', 'pump-house', 'booster-pump-house',
                                               'reservoir', 'rcl-point', 'pmp-point')),
  -- Which OHT zone's live readings this location shows (OHT locations only).
  zone        TEXT             CHECK (zone IN ('zone-1', 'zone-2', 'zone-3')),
  latitude    double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude   double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  -- Disabled locations stay in Settings but are hidden from the GIS Location page.
  enabled     boolean          NOT NULL DEFAULT true,
  created_at  timestamptz      NOT NULL DEFAULT now(),
  updated_at  timestamptz,
  updated_by  TEXT,
  CONSTRAINT gis_assets_zone_only_for_oht CHECK (zone IS NULL OR type = 'oht')
);

-- "from feeds to" — drawn as a connecting line. Deleting either location
-- removes the line.
CREATE TABLE gis_asset_links (
  from_id  bigint NOT NULL REFERENCES gis_assets (id) ON DELETE CASCADE,
  to_id    bigint NOT NULL REFERENCES gis_assets (id) ON DELETE CASCADE,
  PRIMARY KEY (from_id, to_id),
  CHECK (from_id <> to_id)
);

-- Starting data: none for Guledgudda. (The Alnavar copy of this migration
-- inserted five approximate Alnavar positions.) Add the real locations in
-- Settings > GIS Settings.
-- TODO: Guledgudda value — jackwell, WTP and OHT zone locations.
