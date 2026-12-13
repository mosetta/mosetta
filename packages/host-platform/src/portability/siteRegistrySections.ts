interface ISection {
  table: string;
  columns: string[];
  key: string[];
  filter?: string;
  ownerColumn?: string;
}
export const MEMORY_KINDS = ['project-notes', 'project-resource', 'project-journal'] as const;
const OWNED = `(kind IN ('pages','prefabs',${MEMORY_KINDS.map(kind => `'${kind}'`).join(',')}) OR (kind='media' AND EXISTS
  (SELECT 1 FROM media_saved_resources m WHERE m.project_id=resource_ownership.project_id AND m.resource_id=resource_ownership.resource_id)))`;
export const sections: ISection[] = [
  { table: 'project_scopes', columns: ['id', 'title', 'title_key', 'description', 'revision', 'created_at'], key: ['id'] },
  { table: 'project_roles', columns: ['id', 'title', 'allowances', 'includes'], key: ['id'], filter: 'id <> \'owner\'' },
  { table: 'projects', ownerColumn: 'id', columns: ['disabled_distributions'], key: [], filter: 'disabled_distributions IS NOT NULL AND disabled_distributions <> \'[]\'' },
  { table: 'resource_ownership', columns: ['resource_id', 'kind', 'lookup_key', 'incarnation', 'scope_id', 'access_version', 'state'], key: ['resource_id'], filter: OWNED },
  { table: 'project_content_entities', columns: ['resource_id', 'kind', 'name', 'live_rev', 'next_rev', 'locked', 'type', 'endpoint', 'names_json', 'deleted'], key: ['resource_id'] },
  { table: 'project_content_versions', columns: ['resource_id', 'rev', 'status', 'blob_key', 'blob_sha256', 'pattern', 'roots_entry_json', 'created_at_ms'], key: ['resource_id', 'rev'] },
  { table: 'project_content_drafts', columns: ['resource_id', 'draft_id', 'seq', 'base_rev', 'blob_key', 'blob_sha256', 'created_at', 'title', 'pattern', 'updated_at_ms'], key: ['resource_id', 'draft_id'] },
  { table: 'project_content_gone', columns: ['pattern'], key: ['pattern'] },
  { table: 'project_content_heads', columns: ['revision', 'generation', 'config_json', 'icon_tag', 'icon_type', 'updated_at_ms'], key: [] },
  { table: 'media_saved_resources', columns: ['resource_id', 'incarnation', 'sha256', 'size', 'content_type', 'md5', 'final_key'], key: ['resource_id'] },
  { table: 'media_resource_publications', columns: ['resource_id', 'incarnation', 'state'], key: ['resource_id'] },
];
const sectionQueries = sections.map(({ table, columns, filter, ownerColumn }) => `SELECT '${table}' AS section,
  json_object(${columns.map((col) => `'${col}',${col}`).join(',')}) AS value
  FROM ${table} WHERE ${ownerColumn ?? 'project_id'}=?1 ${filter ? `AND ${filter}` : ''}`);
// Workerd's SQLite limits a compound SELECT to five terms. Split the sections into subqueries
// while reading all sections in one SQLite snapshot and one network round trip.
const groupSize = 5;
const groups: string[] = [];
for (let start = 0; start < sectionQueries.length; start += groupSize) {
  groups.push(`SELECT * FROM (${sectionQueries.slice(start, start + groupSize).join(' UNION ALL ')})`);
}
export const RECORDS = `SELECT section,value FROM (${groups.join(' UNION ALL ')}) ORDER BY section,value`;
