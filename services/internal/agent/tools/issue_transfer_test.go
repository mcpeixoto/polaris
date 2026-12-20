package tools_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/domain/model"
	"github.com/peixotolabs/polaris/services/internal/platform"
)

// transferHarness adds a second team, DES, that the owner can file into, and two ENG
// issues: one in progress carrying a mapped and an unmappable team label, one in Todo.
type transferHarness struct {
	*harness
	dst  model.Team
	a, b string // identifiers
}

func newTransferHarness(t *testing.T) transferHarness {
	t.Helper()
	h := newHarness(t)
	dst, _, err := h.svc.CreateTeam(h.ctx, h.p, domain.CreateTeamInput{Key: "DES", Name: "Design", Timezone: "UTC"})
	if err != nil {
		t.Fatalf("create DES: %v", err)
	}
	h.p.Teams = authz.NewTeamSet(h.f.TeamID, dst.ID)

	label := func(teamID uuid.UUID, name string) {
		t.Helper()
		if _, _, err := h.svc.CreateLabel(h.ctx, h.p, domain.CreateLabelInput{TeamID: &teamID, Name: name}); err != nil {
			t.Fatalf("create label %q: %v", name, err)
		}
	}
	label(h.f.TeamID, "Needs design")
	label(h.f.TeamID, "Orphan")
	label(dst.ID, "Mockup")
	if _, _, err := h.svc.CreateLabel(h.ctx, h.p, domain.CreateLabelInput{Name: "Everywhere"}); err != nil {
		t.Fatalf("create workspace label: %v", err)
	}

	a := str(t, h.newIssue("In flight"), "identifier")
	b := str(t, h.newIssue("Queued"), "identifier")
	h.call("set_issue_state", map[string]any{"id": a, "state": "In Progress"})
	h.call("set_issue_state", map[string]any{"id": b, "state": "Todo"})
	h.call("set_issue_labels", map[string]any{"id": a, "labels": []any{"Needs design", "Orphan"}})
	return transferHarness{harness: h, dst: dst, a: a, b: b}
}

func (h transferHarness) args() map[string]any {
	return map[string]any{
		"issues":    []any{h.a, h.b},
		"team":      "DES",
		"state_map": map[string]any{"Todo": "Done"},
		"label_map": map[string]any{"Needs design": "Mockup"},
	}
}

func items(t *testing.T, out map[string]any) []map[string]any {
	t.Helper()
	rows, ok := out["items"].([]map[string]any)
	if !ok {
		t.Fatalf("items is %T, want a list of objects", out["items"])
	}
	return rows
}

func TestPreviewIssueTransfer_DescribesTheMoveAndChangesNothing(t *testing.T) {
	h := newTransferHarness(t)

	out := h.object("preview_issue_transfer", h.args())
	if blockers := out["blockers"].([]string); len(blockers) != 0 {
		t.Fatalf("blockers = %v, want none", blockers)
	}
	if str(t, out["targetTeam"].(map[string]any), "key") != "DES" {
		t.Fatalf("targetTeam = %v", out["targetTeam"])
	}
	rows := items(t, out)
	if len(rows) != 2 {
		t.Fatalf("items = %v, want two", rows)
	}
	first, second := rows[0], rows[1]
	if first["oldIdentifier"] != h.a || first["newIdentifier"] != "DES-1" || second["newIdentifier"] != "DES-2" {
		t.Fatalf("identifiers = %v -> %v, %v -> %v", first["oldIdentifier"], first["newIdentifier"],
			second["oldIdentifier"], second["newIdentifier"])
	}
	if !reflect.DeepEqual(first["state"], map[string]any{"from": "In Progress", "to": "In Progress"}) {
		t.Errorf("first state = %v, want In Progress by name", first["state"])
	}
	if !reflect.DeepEqual(second["state"], map[string]any{"from": "Todo", "to": "Done"}) {
		t.Errorf("second state = %v, want Todo -> Done from state_map", second["state"])
	}
	if !reflect.DeepEqual(first["mappedLabels"], []map[string]any{{"from": "Needs design", "to": "Mockup"}}) {
		t.Errorf("mappedLabels = %v", first["mappedLabels"])
	}
	if !reflect.DeepEqual(first["droppedLabels"], []string{"Orphan"}) {
		t.Errorf("droppedLabels = %v", first["droppedLabels"])
	}

	still := h.object("get_issue", map[string]any{"id": h.a})
	if str(t, still, "identifier") != h.a || str(t, still, "teamId") != h.f.TeamID.String() {
		t.Fatalf("a preview moved the issue: %v", still)
	}
}

func TestTransferIssues_MovesAndReturnsTheNewIdentifiers(t *testing.T) {
	h := newTransferHarness(t)

	out := h.object("transfer_issues", h.args())
	want := map[string]any{h.a: "DES-1", h.b: "DES-2"}
	if !reflect.DeepEqual(out["identifiers"], want) {
		t.Fatalf("identifiers = %v, want %v", out["identifiers"], want)
	}
	issues, ok := out["issues"].([]map[string]any)
	if !ok || len(issues) != 2 {
		t.Fatalf("issues = %v", out["issues"])
	}
	for _, is := range issues {
		if str(t, is, "teamId") != h.dst.ID.String() {
			t.Errorf("%v is still in team %v", is["identifier"], is["teamId"])
		}
	}

	// The old identifier keeps resolving, which is what lets an agent keep using the ref
	// it was handed before the move.
	moved := h.object("get_issue", map[string]any{"id": h.a})
	if str(t, moved, "identifier") != "DES-1" {
		t.Fatalf("%s now resolves to %v, want DES-1", h.a, moved["identifier"])
	}
}

func TestTransferIssues_RefusesTheWholeMoveOnABlocker(t *testing.T) {
	h := newTransferHarness(t)
	h.call("transfer_issues", map[string]any{"issues": []any{h.b}, "team": "Design"})
	extra := str(t, h.newIssue("Could move"), "identifier")

	preview := h.object("preview_issue_transfer", map[string]any{"issues": []any{extra, "DES-1"}, "team": "DES"})
	blockers := preview["blockers"].([]string)
	if len(blockers) != 1 || !strings.Contains(blockers[0], "already in Design") {
		t.Fatalf("blockers = %v, want one naming the issue already in Design", blockers)
	}

	_, err := h.callAs(h.p, "transfer_issues", map[string]any{"issues": []any{extra, "DES-1"}, "team": "DES"})
	if platform.CodeOf(err) != platform.CodeValidation || !strings.Contains(err.Error(), "already in Design") {
		t.Fatalf("a move with a blocker = %v, want a validation error naming it", err)
	}
	still := h.object("get_issue", map[string]any{"id": extra})
	if str(t, still, "teamId") != h.f.TeamID.String() {
		t.Fatal("the unblocked issue moved anyway")
	}
}

func TestTransferIssues_RefusesMappingsThatMeanNothing(t *testing.T) {
	h := newTransferHarness(t)
	cases := []struct {
		name string
		args map[string]any
		code platform.ErrorCode
	}{
		{"unknown source status", map[string]any{"state_map": map[string]any{"Limbo": "Done"}}, platform.CodeNotFound},
		{"unknown target status", map[string]any{"state_map": map[string]any{"Todo": "Limbo"}}, platform.CodeNotFound},
		{"workspace label needs no mapping", map[string]any{"label_map": map[string]any{"Everywhere": "Mockup"}}, platform.CodeValidation},
		{"target label from the wrong team", map[string]any{"label_map": map[string]any{"Orphan": "Needs design"}}, platform.CodeNotFound},
		{"map is not an object", map[string]any{"state_map": "Todo=Done"}, platform.CodeValidation},
		{"no issues", map[string]any{"issues": []any{}}, platform.CodeValidation},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := map[string]any{"issues": []any{h.a}, "team": "DES"}
			for k, v := range tc.args {
				args[k] = v
			}
			for _, tool := range []string{"preview_issue_transfer", "transfer_issues"} {
				_, err := h.callAs(h.p, tool, args)
				if platform.CodeOf(err) != tc.code {
					t.Errorf("%s = %v, want %s", tool, err, tc.code)
				}
			}
		})
	}
}
