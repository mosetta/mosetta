export const PROJECT_MCP_OVERRIDES_SQL = `CREATE TABLE project_mcp_overrides (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  palette TEXT NOT NULL,
  action_key TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, source, palette, action_key)
);

CREATE INDEX project_mcp_overrides_by_project
ON project_mcp_overrides (project_id);
`;
