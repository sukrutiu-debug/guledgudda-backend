-- Which live readings a GIS location shows (its "feed"): the pump house, one
-- distribution tank, or one site's PMP. Needed because a reservoir (Old /
-- New GLSR) or PMP-point location can't be told apart by its type alone.
-- NULL = the type's only feed (pump house, OHT) or none. The feed must fit
-- the location's type (same rule as the frontend's src/config/gis.ts).

ALTER TABLE gis_assets ADD COLUMN feed TEXT
  CHECK (feed IN ('pump-house', 'oht-zone-1-2', 'glsr-old-zone-3', 'glsr-new-zone-3',
                  'pmp-oht-zone-1-2', 'pmp-glsr-zone-3'));

ALTER TABLE gis_assets ADD CONSTRAINT gis_assets_feed_fits_type CHECK (
  feed IS NULL
  OR (feed = 'pump-house' AND type = 'pump-house')
  OR (feed = 'oht-zone-1-2' AND type = 'oht')
  OR (feed IN ('glsr-old-zone-3', 'glsr-new-zone-3') AND type = 'reservoir')
  OR (feed IN ('pmp-oht-zone-1-2', 'pmp-glsr-zone-3') AND type = 'pmp-point')
);
