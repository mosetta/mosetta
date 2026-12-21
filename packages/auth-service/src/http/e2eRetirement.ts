import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';

// p is a row of e2e_pairs. Names, email prefixes and last-seen times never establish ownership.
// Reject links to another pool slot, another identity, or a non-test sign-in flow.
export const cleanPair = `(
  (SELECT count(*) FROM users u WHERE u.id IN (p.owner_id, p.editor_id)
    AND u.via='mosetta:e2e-pool'
    AND EXISTS (SELECT 1 FROM identities i WHERE i.user_id=u.id AND i.issuer=u.via AND i.subject=u.id)
    AND NOT EXISTS (SELECT 1 FROM identities i WHERE i.user_id=u.id AND (i.issuer<>u.via OR i.subject IS NOT u.id))
    AND NOT EXISTS (SELECT 1 FROM identity_bootstrap b WHERE b.person_id=u.id)
    AND NOT EXISTS (SELECT 1 FROM github_installations g WHERE g.user_id=u.id)
    AND NOT EXISTS (SELECT 1 FROM e2e_pairs other WHERE other.id<>p.id AND u.id IN (other.owner_id, other.editor_id))
  )=2
)`;

// The caller marks the rows, runs the checks and cleanup, then clears the marker in the same batch.
// Use a single bound parameter even for a rotation of multiple pairs.
const targets = 'SELECT u.id FROM e2e_pairs p JOIN users u ON u.id IN (p.owner_id, p.editor_id) WHERE p.retiring=?';
const now = 'CAST(strftime(\'%s\',\'now\') AS INTEGER)';

function checkedCleanup(db: ISqlDatabase, mutation: string, retiring: boolean): ISqlStatement[] {
  // The registry's NOT NULL assertion aborts the entire batch before touching a malformed pair.
  const guard = db.prepare(`INSERT INTO project_io_assert(required)
    SELECT NULL FROM e2e_pairs p WHERE p.retiring=? AND (NOT ${cleanPair}${retiring ? ' OR p.lease IS NOT NULL' : ''})`);
  return [
    guard,
    db.prepare(`UPDATE identity_sessions SET revoked_at=COALESCE(revoked_at,${now}), dismissed_at=COALESCE(dismissed_at,${now})
      WHERE person_id IN (${targets}) AND (revoked_at IS NULL OR dismissed_at IS NULL)`),
    db.prepare(`UPDATE identity_grants SET revoked_at=${now} WHERE person_id IN (${targets}) AND revoked_at IS NULL`),
    db.prepare(`DELETE FROM identity_refresh WHERE session_id IN (SELECT id FROM identity_sessions WHERE person_id IN (${targets}))`),
    db.prepare(`DELETE FROM identity_codes WHERE person_id IN (${targets})`),
    db.prepare(`DELETE FROM identity_authorization_requests WHERE person_id IN (${targets})`),
    db.prepare(`DELETE FROM access_tokens WHERE user_id IN (${targets})`),
    db.prepare(`DELETE FROM sign_in_requests WHERE approved_by IN (${targets})`),
  ].map((statement) => statement.bind(mutation));
}

/** Invalidate all browser and program authority from this lease before the next checkout. */
export function cleanupStatements(db: ISqlDatabase, mutation: string): ISqlStatement[] {
  return checkedCleanup(db, mutation, false);
}

// Creation, retirement and invitation history is immutable. Keep the referenced actor key,
// including any linked session evidence, without retaining its login or ability to sign in.
const retained = `
  EXISTS (SELECT 1 FROM project_creations WHERE person_id=users.id)
  OR EXISTS (SELECT 1 FROM project_retirements WHERE person_id=users.id)
  OR EXISTS (SELECT 1 FROM project_invitations WHERE users.id IN (issuer_id, accepted_by, changed_by))
  OR EXISTS (SELECT 1 FROM grants WHERE user_id=users.id)
  OR EXISTS (SELECT 1 FROM personal_memory_conversations WHERE person_id=users.id)
  OR EXISTS (SELECT 1 FROM personal_memory_imports WHERE person_id=users.id)
  OR EXISTS (SELECT 1 FROM personal_memory_operations WHERE person_id=users.id)
  OR EXISTS (SELECT 1 FROM personal_memory_tasks WHERE person_id=users.id)`;

/** Retire only preselected idle accounts. Never remove projects or their history. */
export function retirementStatements(db: ISqlDatabase, mutation: string): ISqlStatement[] {
  return [
    ...checkedCleanup(db, mutation, true),
    db.prepare(`DELETE FROM identities WHERE user_id IN (${targets})`).bind(mutation),
    db.prepare(`DELETE FROM users WHERE id IN (${targets}) AND NOT (${retained})`).bind(mutation),
    db.prepare(`UPDATE users SET via='mosetta:e2e-retired',login='retired',project_limit=0
      WHERE id IN (${targets})`).bind(mutation),
  ];
}
