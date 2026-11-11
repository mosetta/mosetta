-- A TOKEN'S SCOPE: what a token may open besides nothing. NULL — whatever its person may (the CLI's, a
-- CI's). 'palette:<brand>' — one tile palette's code through the platform's API, and nothing else: no
-- site, no cabinet — the token a service gets for one turn to write a site's blocks (ADR-0090).
ALTER TABLE access_tokens ADD COLUMN scope TEXT;
