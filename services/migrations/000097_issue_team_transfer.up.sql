-- Moving issues between teams.
--
-- An issue's identifier is its team's key and its number, and neither is stored as a
-- string: moving ENG-42 into Design makes it DES-7 the moment team_id and number change.
-- The uuid does not change — comments, history, relations and attachments all hang off it
-- — but the identifier is what people pasted into chat, wrote in commit messages and put
-- in pull request titles, and every one of those links would silently start answering
-- "not found".
--
-- So the old spelling is kept here, pointing at the issue that used to wear it. Lookups by
-- identifier try the live (team key, number) first and fall back to this table only on a
-- miss, which is what makes a live issue always win over an alias that happens to spell
-- the same thing.
--
-- One row per spelling, not per move: an issue that moves twice keeps both of its old
-- identifiers, and both resolve to it.
CREATE TABLE issue_identifier_history (
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  -- Stored canonical — upper-case key, a hyphen, the number — so the lookup is one
  -- equality and the unique index below means what it says.
  old_identifier text NOT NULL,
  issue_id       uuid NOT NULL REFERENCES issue(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- One owner per spelling per workspace. A spelling can only be reused if a team key is
-- renamed and another team takes the old key; then the most recent issue to have worn it
-- wins, which the insert expresses as ON CONFLICT DO UPDATE.
CREATE UNIQUE INDEX issue_identifier_history_key
  ON issue_identifier_history (workspace_id, upper(old_identifier));

-- "Which old names does this issue answer to", and the cascade when an issue is purged.
CREATE INDEX issue_identifier_history_issue_idx ON issue_identifier_history (issue_id);
