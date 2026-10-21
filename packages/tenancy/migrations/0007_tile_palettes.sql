-- TILE PALETTES (ADR-0070 step B): a released set of tiles of one brand, a tile host of its own — the
-- folder `palettes/<brand>/` of the platform's code stores. A palette belongs to a project, whose
-- members publish into it; a project's own palette takes the project's namespace as its brand, so
-- brands stay unique among palettes and projects alike.
CREATE TABLE tile_palettes (
  brand TEXT PRIMARY KEY,
  -- the project whose members publish into it
  project_id TEXT NOT NULL REFERENCES projects (id),
  created_at TEXT NOT NULL
);

-- The palettes a project's site takes tiles from besides the platform's, in the order attached:
-- the factory reads their tile hosts after the platform's.
CREATE TABLE palette_attachments (
  project_id TEXT NOT NULL REFERENCES projects (id),
  brand TEXT NOT NULL REFERENCES tile_palettes (brand),
  attached_at TEXT NOT NULL,
  PRIMARY KEY (project_id, brand)
);

CREATE INDEX palette_attachments_by_brand ON palette_attachments (brand);
