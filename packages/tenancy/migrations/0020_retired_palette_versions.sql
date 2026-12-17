-- Emergency-retired legacy palette versions (`pkg@ver` JSON array) blocked from direct ServerAction calls.
ALTER TABLE projects ADD COLUMN retired_palette_versions TEXT;
