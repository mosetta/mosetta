-- A PROJECT'S ICON: the address of a picture in its media — the project's face in the cabinet and
-- the workbench, and every page's icon unless a page names its own (ADR-0082). NULL: none chosen.
ALTER TABLE projects ADD COLUMN icon TEXT;
