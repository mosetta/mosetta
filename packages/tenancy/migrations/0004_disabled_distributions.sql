-- The distributions a project has DISCONNECTED (by namespace), as a JSON array of strings: the
-- editor offers their blocks no more and the site stops composing them. NULL: none — every
-- distribution of the platform is connected, the new ones as they come.
ALTER TABLE projects ADD COLUMN disabled_distributions TEXT;
