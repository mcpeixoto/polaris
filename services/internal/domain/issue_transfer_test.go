package domain_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/domain/model"
	"github.com/peixotolabs/polaris/services/internal/platform"
	"github.com/peixotolabs/polaris/services/internal/store"
	"github.com/peixotolabs/polaris/services/internal/testutil"
)

// transferEnv is the fixture's ENG team plus a second team, DES, that issues move into.
type transferEnv struct {
	ctx context.Context
	db  *store.DB
	svc *domain.Service
	f   *testutil.Fixture
	p   *authz.Principal
	dst model.Team
}

func newTransferEnv(t *testing.T, private bool) transferEnv {
	t.Helper()
	db := testutil.NewDB(t)
	f := testutil.NewFixture(t, db)
	svc := domain.NewService(db)
	ctx := context.Background()

	dst, _, err := svc.CreateTeam(ctx, f.Principal(), domain.CreateTeamInput{
		Key: "DES", Name: "Design", Timezone: "UTC", Private: private,
	})
	if err != nil {
		t.Fatalf("create the target team: %v", err)
	}
	p := f.Principal()
	p.Teams = authz.NewTeamSet(f.TeamID, dst.ID)
	return transferEnv{ctx: ctx, db: db, svc: svc, f: f, p: p, dst: dst}
}

func (e transferEnv) issue(t *testing.T, title string, state *uuid.UUID) model.Issue {
	t.Helper()
	is, _, err := e.svc.CreateIssue(e.ctx, e.p, domain.CreateIssueInput{TeamID: e.f.TeamID, Title: title, StateID: state})
	if err != nil {
		t.Fatalf("create %q: %v", title, err)
	}
	return is
}

func (e transferEnv) stateNamed(t *testing.T, teamID uuid.UUID, name string) model.WorkflowState {
	t.Helper()
	states, err := e.svc.ListWorkflowStates(e.ctx, e.p, teamID)
	if err != nil {
		t.Fatalf("list statuses: %v", err)
	}
	for _, st := range states {
		if st.Name == name {
			return st
		}
	}
	t.Fatalf("no status %q in team %s", name, teamID)
	return model.WorkflowState{}
}

func (e transferEnv) move(t *testing.T, in domain.TransferIssuesInput) domain.IssueTransferResult {
	t.Helper()
	if in.TargetTeamID == uuid.Nil {
		in.TargetTeamID = e.dst.ID
	}
	res, _, err := e.svc.TransferIssues(e.ctx, e.p, in)
	if err != nil {
		t.Fatalf("transfer: %v", err)
	}
	return res
}

func (e transferEnv) counter(t *testing.T, teamID uuid.UUID) int64 {
	t.Helper()
	team, err := e.db.Queries().GetTeam(e.ctx, teamID)
	if err != nil {
		t.Fatalf("read team: %v", err)
	}
	return team.IssueCounter
}

// The point of the feature: the issue is the same issue afterwards. Same id, same thread,
// a number from the new team's counter — and the link people already pasted still opens it.
func TestTransferIssues_KeepsTheIssueAndItsOldIdentifier(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Move me", nil)
	if _, _, err := e.svc.CreateComment(e.ctx, e.p, domain.CreateCommentInput{IssueID: is.ID, Body: "still here"}); err != nil {
		t.Fatalf("comment: %v", err)
	}

	res := e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})
	if len(res.Issues) != 1 || res.Issues[0].ID != is.ID {
		t.Fatalf("moved issues = %+v, want the same id back", res.Issues)
	}
	if got := res.Plan.Items[0]; got.OldIdentifier != "ENG-1" || got.NewIdentifier != "DES-1" {
		t.Fatalf("identifiers = %s -> %s, want ENG-1 -> DES-1", got.OldIdentifier, got.NewIdentifier)
	}

	after, err := e.svc.GetIssue(e.ctx, e.p, is.ID)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if after.TeamID != e.dst.ID || after.Identifier != "DES-1" {
		t.Fatalf("after the move the issue is %s in %s", after.Identifier, after.TeamID)
	}
	comments, err := e.svc.ListComments(e.ctx, e.p, is.ID)
	if err != nil || len(comments) != 1 {
		t.Fatalf("the thread did not survive the move: %d comments, err %v", len(comments), err)
	}

	byOld, err := e.svc.GetIssueByRef(e.ctx, e.p, "eng-1")
	if err != nil || byOld.ID != is.ID {
		t.Fatalf("the old identifier stopped resolving: %+v, %v", byOld, err)
	}
	found, err := e.svc.Search(e.ctx, e.p, domain.SearchInput{Query: "ENG-1"})
	if err != nil || len(found.Issues) != 1 || found.Issues[0].ID != is.ID {
		t.Fatalf("search for the old identifier = %+v, %v", found.Issues, err)
	}

	// The target counter moved, so the next issue filed there does not collide.
	next, _, err := e.svc.CreateIssue(e.ctx, e.p, domain.CreateIssueInput{TeamID: e.dst.ID, Title: "Next"})
	if err != nil || next.Identifier != "DES-2" {
		t.Fatalf("next issue in the target team = %q, %v; want DES-2", next.Identifier, err)
	}
}

func TestTransferIssues_ASecondMoveKeepsBothOldIdentifiers(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Wanderer", nil)

	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})
	back := e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}, TargetTeamID: e.f.TeamID})
	if got := back.Plan.Items[0]; got.OldIdentifier != "DES-1" || got.NewIdentifier != "ENG-2" {
		t.Fatalf("second move = %s -> %s, want DES-1 -> ENG-2", got.OldIdentifier, got.NewIdentifier)
	}
	for _, ref := range []string{"ENG-1", "DES-1", "ENG-2"} {
		got, err := e.svc.GetIssueByRef(e.ctx, e.p, ref)
		if err != nil || got.ID != is.ID {
			t.Errorf("%s resolves to %v (%v), want the moved issue", ref, got.ID, err)
		}
	}
}

// An alias is a fallback. If a live issue holds the same spelling, the live issue answers.
func TestIssueByRef_ALiveIssueBeatsAnAlias(t *testing.T) {
	e := newTransferEnv(t, false)
	moved := e.issue(t, "Moved", nil)
	live := e.issue(t, "Live", nil)
	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{moved.ID}})

	// A spelling can only collide after a team key is renamed and reused; write the row
	// that situation leaves behind directly.
	if _, err := e.db.Pool().Exec(e.ctx,
		`INSERT INTO issue_identifier_history (workspace_id, old_identifier, issue_id) VALUES ($1, $2, $3)`,
		e.f.WorkspaceID, live.Identifier, moved.ID); err != nil {
		t.Fatalf("seed a colliding alias: %v", err)
	}
	got, err := e.svc.GetIssueByRef(e.ctx, e.p, live.Identifier)
	if err != nil || got.ID != live.ID {
		t.Fatalf("%s resolved to %v, want the live issue %v", live.Identifier, got.ID, live.ID)
	}
}

func TestTransferIssues_MapsStatusesByNameThenCategoryThenExplicitly(t *testing.T) {
	e := newTransferEnv(t, false)
	review, _, err := e.svc.CreateWorkflowState(e.ctx, e.p, domain.CreateWorkflowStateInput{
		TeamID: e.f.TeamID, Name: "Code review", Category: domain.CategoryStarted, Color: "#123456",
	})
	if err != nil {
		t.Fatalf("create a status DES does not have: %v", err)
	}
	byName := e.issue(t, "In progress", &e.f.InProgress)
	byCategory := e.issue(t, "In review", &review.ID)
	explicit := e.issue(t, "Todo, but really done", &e.f.Todo)

	desInProgress := e.stateNamed(t, e.dst.ID, "In Progress")
	desDone := e.stateNamed(t, e.dst.ID, "Done")

	res := e.move(t, domain.TransferIssuesInput{
		IssueIDs: []uuid.UUID{byName.ID, byCategory.ID, explicit.ID},
		StateMap: map[uuid.UUID]uuid.UUID{e.f.Todo: desDone.ID},
	})
	want := map[uuid.UUID]uuid.UUID{byName.ID: desInProgress.ID, byCategory.ID: desInProgress.ID, explicit.ID: desDone.ID}
	for _, is := range res.Issues {
		if is.StateID != want[is.ID] {
			t.Errorf("%s landed in %s, want %s", is.Title, is.StateID, want[is.ID])
		}
	}
	// Todo -> Done crosses categories, so the completion timestamp follows the new status.
	for _, is := range res.Issues {
		if is.ID == explicit.ID && is.CompletedAt == nil {
			t.Error("an issue mapped into Done has no completedAt")
		}
	}
}

func TestTransferIssues_RefusesAnExplicitStatusFromAnotherTeam(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Nope", nil)
	_, _, err := e.svc.TransferIssues(e.ctx, e.p, domain.TransferIssuesInput{
		IssueIDs: []uuid.UUID{is.ID}, TargetTeamID: e.dst.ID,
		StateMap: map[uuid.UUID]uuid.UUID{e.f.Backlog: e.f.Done},
	})
	if platform.CodeOf(err) != platform.CodeValidation {
		t.Fatalf("mapping onto the source team's own status = %v, want a validation error", err)
	}
}

func TestTransferIssues_RemapsTeamLabelsKeepsWorkspaceLabelsDropsTheRest(t *testing.T) {
	e := newTransferEnv(t, false)
	label := func(team *uuid.UUID, name string) model.Label {
		t.Helper()
		l, _, err := e.svc.CreateLabel(e.ctx, e.p, domain.CreateLabelInput{TeamID: team, Name: name})
		if err != nil {
			t.Fatalf("create label %q: %v", name, err)
		}
		return l
	}
	engBug := label(&e.f.TeamID, "Bug")
	desBug := label(&e.dst.ID, "bug")
	engFrontend := label(&e.f.TeamID, "Frontend")
	wsFrontend := label(nil, "Frontend")
	engOrphan := label(&e.f.TeamID, "Orphan")
	wsUrgent := label(nil, "Urgent")
	engMapped := label(&e.f.TeamID, "Needs design")
	desMockup := label(&e.dst.ID, "Mockup")

	is := e.issue(t, "Labelled", nil)
	for _, l := range []model.Label{engBug, engFrontend, engOrphan, wsUrgent, engMapped} {
		if _, _, err := e.svc.AddIssueLabel(e.ctx, e.p, is.ID, l.ID); err != nil {
			t.Fatalf("apply %q: %v", l.Name, err)
		}
	}

	res := e.move(t, domain.TransferIssuesInput{
		IssueIDs: []uuid.UUID{is.ID},
		LabelMap: map[uuid.UUID]uuid.UUID{engMapped.ID: desMockup.ID},
	})
	item := res.Plan.Items[0]
	if len(item.DroppedLabels) != 1 || item.DroppedLabels[0].ID != engOrphan.ID {
		t.Errorf("dropped = %+v, want only Orphan", item.DroppedLabels)
	}

	apps, err := e.db.Queries().ListIssueLabels(e.ctx, is.ID)
	if err != nil {
		t.Fatalf("list applications: %v", err)
	}
	got := map[uuid.UUID]bool{}
	for _, a := range apps {
		got[a.LabelID] = true
		if a.TeamID != e.dst.ID {
			t.Errorf("application of %s still carries team %s", a.LabelID, a.TeamID)
		}
	}
	for _, want := range []model.Label{desBug, wsFrontend, wsUrgent, desMockup} {
		if !got[want.ID] {
			t.Errorf("after the move the issue lacks %q", want.Name)
		}
	}
	if len(apps) != 4 {
		t.Errorf("the issue carries %d labels, want 4", len(apps))
	}
}

func TestTransferIssues_ClearsTheCycle(t *testing.T) {
	e := newTransferEnv(t, false)
	enableCycles(t, e.svc, e.p, e.f.TeamID)
	cycles, err := e.svc.ListCycles(e.ctx, e.p, e.f.TeamID)
	if err != nil || len(cycles) == 0 {
		t.Fatalf("list cycles: %d, %v", len(cycles), err)
	}
	is := e.issue(t, "In a cycle", nil)
	if _, _, err := e.svc.UpdateIssue(e.ctx, e.p, domain.UpdateIssueInput{ID: is.ID, CycleID: &cycles[0].ID}); err != nil {
		t.Fatalf("put it in a cycle: %v", err)
	}
	res := e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})
	if !res.Plan.Items[0].ClearedCycle || res.Issues[0].CycleID != nil {
		t.Fatalf("cycle after the move = %v (reported cleared %v)", res.Issues[0].CycleID, res.Plan.Items[0].ClearedCycle)
	}
}

func TestTransferIssues_RewritesRelationAndAttachmentTeams(t *testing.T) {
	e := newTransferEnv(t, false)
	a := e.issue(t, "Blocker", nil)
	b := e.issue(t, "Blocked", nil)
	if _, _, err := e.svc.CreateIssueRelation(e.ctx, e.p, a.ID, b.ID, model.RelationBlocks); err != nil {
		t.Fatalf("relate: %v", err)
	}
	if _, _, err := e.svc.CreateAttachment(e.ctx, e.p, domain.CreateAttachmentInput{
		IssueID: a.ID, URL: "https://example.com/pr/1", Title: "PR", Metadata: json.RawMessage(`{}`),
	}); err != nil {
		t.Fatalf("attach: %v", err)
	}

	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{a.ID}})

	var issueTeam, relatedTeam uuid.UUID
	if err := e.db.Pool().QueryRow(e.ctx, `
		SELECT CASE WHEN issue_id = $1 THEN team_id ELSE related_team_id END,
		       CASE WHEN issue_id = $1 THEN related_team_id ELSE team_id END
		FROM issue_relation WHERE issue_id = $1 OR related_issue_id = $1`, a.ID,
	).Scan(&issueTeam, &relatedTeam); err != nil {
		t.Fatalf("read the relation: %v", err)
	}
	if issueTeam != e.dst.ID || relatedTeam != e.f.TeamID {
		t.Errorf("relation teams = %s / %s, want the moved end in DES and the other in ENG", issueTeam, relatedTeam)
	}
	var attachmentTeam uuid.UUID
	if err := e.db.Pool().QueryRow(e.ctx, `SELECT team_id FROM attachment WHERE issue_id = $1`, a.ID).
		Scan(&attachmentTeam); err != nil {
		t.Fatalf("read the attachment: %v", err)
	}
	if attachmentTeam != e.dst.ID {
		t.Errorf("attachment team = %s, want DES", attachmentTeam)
	}
}

func TestTransferIssues_WritesATeamHistoryEntry(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Recorded", nil)
	// Edits in the first minutes after creation fold into the creation event; age the
	// issue past that window so the move is reported on its own.
	if _, err := e.db.Pool().Exec(e.ctx, `UPDATE issue SET created_at = now() - interval '1 hour' WHERE id = $1`, is.ID); err != nil {
		t.Fatalf("age the issue: %v", err)
	}
	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})

	entries, err := e.svc.ListIssueHistory(e.ctx, e.p, is.ID)
	if err != nil {
		t.Fatalf("history: %v", err)
	}
	for _, entry := range entries {
		if entry.Kind != "team" {
			continue
		}
		from, to := historyText(entry.FromValue), historyText(entry.ToValue)
		if !strings.Contains(from, "ENG-1") || !strings.Contains(to, "DES-1") {
			t.Fatalf("team entry = %s -> %s, want ENG-1 -> DES-1", from, to)
		}
		return
	}
	t.Fatalf("no team entry in %+v", entries)
}

// historyText reads a history value whichever way the store handed it back: the raw jsonb
// bytes, or an already-decoded value.
func historyText(v any) string {
	switch b := v.(type) {
	case []byte:
		return string(b)
	case json.RawMessage:
		return string(b)
	}
	out, _ := json.Marshal(v)
	return string(out)
}

func TestPreviewIssueTransfer_WritesNothing(t *testing.T) {
	e := newTransferEnv(t, false)
	first := e.issue(t, "One", nil)
	second := e.issue(t, "Two", nil)
	counter := e.counter(t, e.dst.ID)
	version, err := e.svc.WorkspaceVersion(e.ctx, e.f.WorkspaceID)
	if err != nil {
		t.Fatalf("version: %v", err)
	}

	plan, err := e.svc.PreviewIssueTransfer(e.ctx, e.p, domain.TransferIssuesInput{
		IssueIDs: []uuid.UUID{second.ID, first.ID}, TargetTeamID: e.dst.ID,
	})
	if err != nil {
		t.Fatalf("preview: %v", err)
	}
	if len(plan.Blockers) != 0 || len(plan.Items) != 2 {
		t.Fatalf("plan = %+v", plan)
	}
	// Predicted in input order.
	if plan.Items[0].NewIdentifier != "DES-1" || plan.Items[1].NewIdentifier != "DES-2" ||
		plan.Items[0].IssueID != second.ID {
		t.Errorf("predicted identifiers = %s, %s", plan.Items[0].NewIdentifier, plan.Items[1].NewIdentifier)
	}

	if got := e.counter(t, e.dst.ID); got != counter {
		t.Errorf("a preview moved the target counter from %d to %d", counter, got)
	}
	if after, _ := e.svc.WorkspaceVersion(e.ctx, e.f.WorkspaceID); after != version {
		t.Errorf("a preview minted versions: %d -> %d", version, after)
	}
	still, err := e.svc.GetIssue(e.ctx, e.p, first.ID)
	if err != nil || still.TeamID != e.f.TeamID {
		t.Errorf("a preview moved the issue: %+v, %v", still, err)
	}
}

func TestTransferIssues_RefusesACallerWhoCannotCreateInTheTarget(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Mine", nil)
	member := e.f.NewUser(t, "member", "member", true)
	p := e.f.PrincipalFor(member, authz.RoleMember, e.f.TeamID)

	_, _, err := e.svc.TransferIssues(e.ctx, p, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}, TargetTeamID: e.dst.ID})
	if platform.CodeOf(err) != platform.CodeForbidden {
		t.Fatalf("moving into a team the caller is not in = %v, want forbidden", err)
	}
	if _, err := e.svc.PreviewIssueTransfer(e.ctx, p, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}, TargetTeamID: e.dst.ID}); platform.CodeOf(err) != platform.CodeForbidden {
		t.Fatalf("previewing it = %v, want forbidden", err)
	}
}

func TestTransferIssues_RefusesRetiredTeams(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Stuck", nil)
	if _, _, err := e.svc.RetireTeam(e.ctx, e.p, e.dst.ID); err != nil {
		t.Fatalf("retire the target: %v", err)
	}
	_, _, err := e.svc.TransferIssues(e.ctx, e.p, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}, TargetTeamID: e.dst.ID})
	if platform.CodeOf(err) != platform.CodeConflict {
		t.Fatalf("moving into a retired team = %v, want conflict", err)
	}

	// And out of one: the source team being read-only is a blocker on its issues.
	e2 := newTransferEnv(t, false)
	src := e2.issue(t, "Frozen", nil)
	if _, _, err := e2.svc.RetireTeam(e2.ctx, e2.p, e2.f.TeamID); err != nil {
		t.Fatalf("retire the source: %v", err)
	}
	plan, err := e2.svc.PreviewIssueTransfer(e2.ctx, e2.p, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{src.ID}, TargetTeamID: e2.dst.ID})
	if err != nil {
		t.Fatalf("preview out of a retired team: %v", err)
	}
	if len(plan.Blockers) != 1 || !strings.Contains(plan.Blockers[0], "retired") {
		t.Fatalf("blockers = %v, want the retired source named", plan.Blockers)
	}
}

func TestTransferIssues_IsAllOrNothing(t *testing.T) {
	e := newTransferEnv(t, false)
	ok := e.issue(t, "Could move", nil)
	already := e.issue(t, "Already moved", nil)
	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{already.ID}})
	counter := e.counter(t, e.dst.ID)

	_, _, err := e.svc.TransferIssues(e.ctx, e.p, domain.TransferIssuesInput{
		IssueIDs: []uuid.UUID{ok.ID, already.ID}, TargetTeamID: e.dst.ID,
	})
	if platform.CodeOf(err) != platform.CodeValidation || !strings.Contains(err.Error(), "already in Design") {
		t.Fatalf("a selection with one blocked issue = %v, want a validation error naming it", err)
	}
	still, _ := e.svc.GetIssue(e.ctx, e.p, ok.ID)
	if still.TeamID != e.f.TeamID {
		t.Error("the unblocked issue moved anyway")
	}
	if got := e.counter(t, e.dst.ID); got != counter {
		t.Errorf("a refused move burned numbers: %d -> %d", counter, got)
	}
}

func TestTransferIssues_CapsTheSelection(t *testing.T) {
	e := newTransferEnv(t, false)
	ids := make([]uuid.UUID, 501)
	for i := range ids {
		ids[i] = uuid.New()
	}
	_, _, err := e.svc.TransferIssues(e.ctx, e.p, domain.TransferIssuesInput{IssueIDs: ids, TargetTeamID: e.dst.ID})
	if platform.CodeOf(err) != platform.CodeValidation {
		t.Fatalf("501 issues = %v, want a validation error", err)
	}
}

// Moving an issue out of a private team must take it out of the replicas of people who
// could only see it there. The revoke is scoped to the old team and precedes the upsert in
// the new one.
func TestTransferIssues_RevokesFromTheOldTeamsScope(t *testing.T) {
	e := newTransferEnv(t, false)
	secret, _, err := e.svc.CreateTeam(e.ctx, e.f.Principal(), domain.CreateTeamInput{
		Key: "SEC", Name: "Security", Timezone: "UTC", Private: true,
	})
	if err != nil {
		t.Fatalf("create the private team: %v", err)
	}
	e.p.Teams = authz.NewTeamSet(e.f.TeamID, e.dst.ID, secret.ID)
	is, _, err := e.svc.CreateIssue(e.ctx, e.p, domain.CreateIssueInput{TeamID: secret.ID, Title: "Was private"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	before, err := e.svc.WorkspaceVersion(e.ctx, e.f.WorkspaceID)
	if err != nil {
		t.Fatalf("version: %v", err)
	}
	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})

	changes, err := e.svc.ReadChanges(e.ctx, e.f.WorkspaceID, before, 1<<62, 500)
	if err != nil {
		t.Fatalf("read changes: %v", err)
	}
	revokeAt, upsertAt := -1, -1
	for i, c := range changes {
		if c.EntityType != "issue" || c.EntityID != is.ID {
			continue
		}
		switch c.Op {
		case string(domain.OpRevoke):
			revokeAt = i
			if !c.Scope.Private || len(c.Scope.TeamIDs) != 1 || c.Scope.TeamIDs[0] != secret.ID {
				t.Errorf("revoke scope = %+v, want the private SEC team", c.Scope)
			}
			if len(c.Payload) != 0 && string(c.Payload) != "null" {
				t.Errorf("the revoke carried a payload: %s", c.Payload)
			}
		case string(domain.OpUpsert):
			upsertAt = i
			if c.Scope.Private || len(c.Scope.TeamIDs) != 1 || c.Scope.TeamIDs[0] != e.dst.ID {
				t.Errorf("upsert scope = %+v, want DES", c.Scope)
			}
		}
	}
	if revokeAt < 0 || upsertAt < 0 || revokeAt > upsertAt {
		t.Fatalf("revoke at %d, upsert at %d: want a revoke in the old scope before the upsert", revokeAt, upsertAt)
	}

	// Somebody who could see only SEC no longer sees the issue's row in the stream.
	outsider := &authz.Principal{WorkspaceID: e.f.WorkspaceID, UserID: uuid.New(), Role: authz.RoleMember, Teams: authz.NewTeamSet(secret.ID)}
	if !changes[revokeAt].Visible(outsider) || changes[upsertAt].Visible(&authz.Principal{
		WorkspaceID: e.f.WorkspaceID, UserID: uuid.New(), Role: authz.RoleGuest, Teams: authz.NewTeamSet(secret.ID),
	}) {
		t.Error("the SEC-only member must receive the revoke, and a SEC-only guest must not receive the DES upsert")
	}
}

// A link opened in another workspace asks every workspace the account is in whether it
// knows the identifier. An issue that moved team must still answer to the link people
// already copied, or the "this lives in another workspace" offer goes quiet for exactly the
// issues that were reorganised.
func TestResolveIdentifierAcrossWorkspaces_FindsAMovedIssueByItsOldIdentifier(t *testing.T) {
	e := newTransferEnv(t, false)
	is := e.issue(t, "Move me", nil)
	e.move(t, domain.TransferIssuesInput{IssueIDs: []uuid.UUID{is.ID}})

	hits, err := e.svc.ResolveIdentifierAcrossWorkspaces(e.ctx, e.p.AccountID, "ENG-1")
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if len(hits) != 1 || hits[0].WorkspaceID != e.f.WorkspaceID {
		t.Fatalf("hits for the old identifier = %+v, want this workspace", hits)
	}
	if hits, _ := e.svc.ResolveIdentifierAcrossWorkspaces(e.ctx, e.p.AccountID, "ENG-99"); len(hits) != 0 {
		t.Fatalf("an identifier nothing ever wore resolved: %+v", hits)
	}
}
