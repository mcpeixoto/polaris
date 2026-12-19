package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/auth"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/httpapi"
	"github.com/peixotolabs/polaris/services/internal/platform"
	"github.com/peixotolabs/polaris/services/internal/testutil"
)

// GET /auth/resolve answers "which of my workspaces is this link for?" — web addresses
// carry no workspace, so /issue/ENG-1 opened in the wrong one used to say "No such issue".

type resolveHit struct {
	WorkspaceID   uuid.UUID `json:"workspaceId"`
	WorkspaceName string    `json:"workspaceName"`
	URLKey        string    `json:"urlKey"`
	Kind          string    `json:"kind"`
}

func resolve(t *testing.T, h *registerHarness, accountID uuid.UUID, identifier string) (int, []resolveHit) {
	t.Helper()
	token, err := httpapi.NewTokens(h.cfg.JWTSecret, h.cfg.AccessTokenTTL).Issue(auth.Claims{AccountID: accountID})
	if err != nil {
		t.Fatalf("issue token: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/auth/resolve?identifier="+url.QueryEscape(identifier), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	var body struct {
		Hits []resolveHit `json:"hits"`
	}
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode: %v (%s)", err, rec.Body.String())
		}
	}
	return rec.Code, body.Hits
}

func TestResolveIdentifier_FindsTheWorkspaceAnIssueLivesIn(t *testing.T) {
	h := newRegisterHarness(t, platform.RegistrationInvite)
	first := testutil.NewFixture(t, h.svc.DB())
	first.NewIssue(t, "")
	ctx := context.Background()

	other, err := h.svc.CreateWorkspace(ctx, domain.CreateWorkspaceInput{
		AccountID: first.AccountID, Name: "Second", URLKey: "second-ws", UserName: "Dev User",
		FirstTeamKey: "OPS", FirstTeamName: "Operations",
	})
	if err != nil {
		t.Fatalf("setup: second workspace: %v", err)
	}

	code, hits := resolve(t, h, first.AccountID, "eng-1")
	if code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	if len(hits) != 1 || hits[0].WorkspaceID != first.WorkspaceID || hits[0].Kind != "issue" {
		t.Fatalf("ENG-1 should resolve to the first workspace only, got %+v", hits)
	}

	_, hits = resolve(t, h, first.AccountID, "OPS")
	if len(hits) != 1 || hits[0].WorkspaceID != other.Workspace.ID || hits[0].Kind != "team" {
		t.Fatalf("OPS should resolve to the second workspace as a team, got %+v", hits)
	}

	_, hits = resolve(t, h, first.AccountID, "ENG-999")
	if len(hits) != 0 {
		t.Fatalf("an issue that does not exist resolved: %+v", hits)
	}
}

func TestResolveIdentifier_DoesNotRevealAPrivateTeam(t *testing.T) {
	h := newRegisterHarness(t, platform.RegistrationInvite)
	f := testutil.NewFixture(t, h.svc.DB())
	f.NewIssue(t, "")
	ctx := context.Background()

	// A member of the workspace who is not in the team, once the team is private.
	outsider := f.NewUser(t, "outsider", "member", false)
	if _, err := h.svc.DB().Pool().Exec(ctx, `UPDATE team SET private = true WHERE id = $1`, f.TeamID); err != nil {
		t.Fatalf("setup: make team private: %v", err)
	}
	var outsiderAccount uuid.UUID
	if err := h.svc.DB().Pool().QueryRow(ctx, `SELECT account_id FROM "user" WHERE id = $1`, outsider).Scan(&outsiderAccount); err != nil {
		t.Fatalf("setup: outsider account: %v", err)
	}

	if _, hits := resolve(t, h, outsiderAccount, "ENG-1"); len(hits) != 0 {
		t.Fatalf("an issue in a private team resolved for somebody outside it: %+v", hits)
	}
	if _, hits := resolve(t, h, f.AccountID, "ENG-1"); len(hits) != 1 {
		t.Fatalf("the team's own member lost sight of it: %+v", hits)
	}
}

func TestResolveIdentifier_RefusesWhatIsNotAnIdentifier(t *testing.T) {
	h := newRegisterHarness(t, platform.RegistrationInvite)
	f := testutil.NewFixture(t, h.svc.DB())
	if code, _ := resolve(t, h, f.AccountID, "not an id"); code != http.StatusBadRequest && code != http.StatusUnprocessableEntity {
		t.Fatalf("status %d for a malformed identifier", code)
	}
}
