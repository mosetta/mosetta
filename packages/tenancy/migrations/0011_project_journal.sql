-- A PROJECT'S JOURNAL: what was changed on its site and when — pages published, blocks released,
-- its icon — written by the platform itself as the changes happen, never by a model (ADR-0081).
-- Read newest first; the notes say why, the journal says what.
CREATE TABLE project_journal (
  project_id TEXT NOT NULL REFERENCES projects (id),
  at TEXT NOT NULL,
  by_via TEXT NOT NULL,
  by_login TEXT NOT NULL,
  -- assistant | editor
  source TEXT NOT NULL,
  -- what changed it: the tool's or the action's name
  action TEXT NOT NULL,
  summary TEXT NOT NULL
);

CREATE INDEX project_journal_by_project ON project_journal (project_id, at);
