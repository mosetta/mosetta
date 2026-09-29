-- A project's PUBLIC origin: the address its pages are published under when that is not the
-- project's own site — a client's domain proxying the pages (canonical addresses, the sitemap
-- name it). NULL: the project's site is its public origin.
ALTER TABLE projects ADD COLUMN public_origin TEXT;
