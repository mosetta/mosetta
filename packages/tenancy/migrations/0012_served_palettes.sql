-- A PALETTE TAKEN AS A SERVICE (ADR-0090): its blocks render at this site, its server runs at its
-- publisher. Attached with the publisher's origin in served_by: the site takes the palette's public
-- code only (its blocks, their pages), never its server code. NULL: taken as code, as before.
ALTER TABLE palette_attachments ADD COLUMN served_by TEXT;
