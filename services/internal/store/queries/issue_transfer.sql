-- Moving issues between teams. See domain/issue_transfer.go for the rules; these are the
-- statements that only a move needs.

-- AllocateIssueNumbers reserves n consecutive numbers in one statement and returns the
-- last. The caller derives the first as last - n + 1. Same row lock as AllocateIssueNumber,
-- taken once for the whole batch instead of once per issue.
--
-- name: AllocateIssueNumbers :one
UPDATE team SET issue_counter = issue_counter + sqlc.arg(n)::bigint
WHERE id = sqlc.arg(id)
RETURNING issue_counter;

-- name: InsertIssueIdentifierAlias :exec
INSERT INTO issue_identifier_history (workspace_id, old_identifier, issue_id)
VALUES (sqlc.arg(workspace_id), upper(sqlc.arg(old_identifier)::text), sqlc.arg(issue_id))
ON CONFLICT (workspace_id, upper(old_identifier))
DO UPDATE SET issue_id = EXCLUDED.issue_id, created_at = now();

-- GetIssueIdByAlias resolves an old identifier to the issue that wore it. Deleted issues
-- are excluded here rather than left to the caller, so a soft-deleted issue answers "not
-- found" by alias exactly as it does by its live identifier.
--
-- name: GetIssueIdByAlias :one
SELECT h.issue_id
FROM issue_identifier_history h
JOIN issue i ON i.id = h.issue_id
WHERE h.workspace_id = sqlc.arg(workspace_id)
  AND upper(h.old_identifier) = upper(sqlc.arg(old_identifier)::text)
  AND i.deleted_at IS NULL;

-- name: ListIssueIdentifierAliases :many
SELECT old_identifier
FROM issue_identifier_history
WHERE issue_id = $1
ORDER BY created_at, old_identifier;

-- RetargetIssueLabel swaps one application's label in place. The row keeps its id, and
-- the BEFORE UPDATE OF label_id trigger refills team_id and group_id from the issue's new
-- team and re-checks that the label is usable there.
--
-- name: RetargetIssueLabel :one
UPDATE issue_label SET label_id = sqlc.arg(label_id)
WHERE id = sqlc.arg(id)
RETURNING id, workspace_id, issue_id, label_id, team_id, group_id, created_by, created_at;

-- The three denormalised team ids a move leaves stale. None of their triggers fire on a
-- change to issue.team_id — they fire on the row's own issue columns — so the move has to
-- rewrite them, and it does so in one statement each for the whole batch.
--
-- name: RefreshIssueLabelTeams :exec
UPDATE issue_label il SET team_id = i.team_id
FROM issue i
WHERE i.id = il.issue_id
  AND il.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
  AND il.team_id <> i.team_id;

-- name: RefreshIssueRelationTeams :exec
UPDATE issue_relation r
SET team_id         = (SELECT team_id FROM issue WHERE id = r.issue_id),
    related_team_id = (SELECT team_id FROM issue WHERE id = r.related_issue_id)
WHERE r.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
   OR r.related_issue_id = ANY(sqlc.arg(issue_ids)::uuid[]);

-- name: RefreshAttachmentTeams :exec
UPDATE attachment a SET team_id = i.team_id
FROM issue i
WHERE i.id = a.issue_id
  AND a.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
  AND a.team_id <> i.team_id;
