package graph

import (
	"context"
	"testing"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/graph/generated"
)

// The whole path a client takes: preview, move, then open the link that was pasted before
// the move. Through the executable schema, so the @idempotent directive and the wire shapes
// are exercised and not only the resolver functions.
func TestTransferIssues_PreviewMoveAndOpenTheOldLink(t *testing.T) {
	h := newHarness(t)
	dst, _, err := h.svc.CreateTeam(h.ctx, mustPrincipal(t, h.ctx), domain.CreateTeamInput{
		Key: "DES", Name: "Design", Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("create the target team: %v", err)
	}
	// The principal was resolved before the team existed; resolve it again, as the next
	// request would.
	p, err := h.svc.ResolvePrincipal(context.Background(), h.f.AccountID, h.f.WorkspaceID)
	if err != nil {
		t.Fatalf("re-resolve: %v", err)
	}
	h.ctx = authz.WithPrincipal(context.Background(), p)

	created := h.createIssue(t, generated.CreateIssueInput{TeamID: h.f.TeamID, Title: "Travels"})
	vars := map[string]any{"input": map[string]any{
		"issueIds": []string{created.Issue.ID.String()}, "targetTeamId": dst.ID.String(),
	}}

	preview := h.execute(t, `query($input: IssueTransferInput!) {
		issueTransferPreview(input: $input) { blockers items { oldIdentifier newIdentifier toState { name } } }
	}`, vars)
	if preview["errors"] != nil {
		t.Fatalf("preview errors: %v", preview["errors"])
	}
	item := preview["data"].(map[string]any)["issueTransferPreview"].(map[string]any)["items"].([]any)[0].(map[string]any)
	if item["oldIdentifier"] != "ENG-1" || item["newIdentifier"] != "DES-1" {
		t.Fatalf("preview item = %v", item)
	}

	moved := h.execute(t, `mutation($input: IssueTransferInput!) {
		transferIssues(input: $input) { version issues { id identifier } plan { items { newIdentifier } } }
	}`, vars)
	if moved["errors"] != nil {
		t.Fatalf("transfer errors: %v", moved["errors"])
	}
	issues := moved["data"].(map[string]any)["transferIssues"].(map[string]any)["issues"].([]any)
	if len(issues) != 1 || issues[0].(map[string]any)["identifier"] != "DES-1" ||
		issues[0].(map[string]any)["id"] != created.Issue.ID.String() {
		t.Fatalf("moved issues = %v", issues)
	}

	byOld, err := h.Query().IssueByIdentifier(h.ctx, "ENG-1")
	if err != nil || byOld == nil || byOld.ID != created.Issue.ID {
		t.Fatalf("issueByIdentifier(ENG-1) after the move = %+v, %v", byOld, err)
	}
	if code := errorCode(t, func() error { _, err := h.Query().IssueByIdentifier(h.ctx, "ENG-99"); return err }()); code != "NOT_FOUND" {
		t.Fatalf("an identifier nobody ever had = %s, want NOT_FOUND", code)
	}
}

func mustPrincipal(t *testing.T, ctx context.Context) *authz.Principal {
	t.Helper()
	p, ok := authz.PrincipalFrom(ctx)
	if !ok {
		t.Fatal("no principal on the harness context")
	}
	return p
}
