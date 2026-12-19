package domain

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/platform"
	"github.com/peixotolabs/polaris/services/internal/store"
)

// IdentifierHit is one workspace in which an identifier names something the caller may see.
type IdentifierHit struct {
	WorkspaceID   uuid.UUID `json:"workspaceId"`
	WorkspaceName string    `json:"workspaceName"`
	URLKey        string    `json:"urlKey"`
	// Kind is "issue" for an identifier like ENG-12 and "team" for a bare key like ENG.
	Kind string `json:"kind"`
}

// ResolveIdentifierAcrossWorkspaces answers "which of my workspaces is this link for?".
//
// Web addresses carry no workspace — `/issue/ENG-12` is the same path in every one — so a
// link copied in one workspace and opened while another is current used to land on "No such
// issue". This looks the identifier up in every workspace the account belongs to and returns
// the ones where it names an issue or team the account's user there can see.
//
// Visibility is checked with the same principal a request into that workspace would get, so
// an identifier in a private team the caller is not in is indistinguishable from one that
// does not exist: the answer cannot be used to probe for teams.
func (s *Service) ResolveIdentifierAcrossWorkspaces(ctx context.Context, accountID uuid.UUID, identifier string) ([]IdentifierHit, error) {
	key, number, kind := splitLookup(identifier)
	if key == "" {
		return nil, platform.Validation("identifier", "expected an issue identifier like ENG-12 or a team key")
	}

	q := s.db.Queries()
	workspaces, err := q.ListWorkspacesForAccount(ctx, &accountID)
	if err != nil {
		return nil, platform.Internal(err)
	}

	hits := []IdentifierHit{}
	for _, w := range workspaces {
		found, err := s.identifierVisibleIn(ctx, q, accountID, w.ID, key, number, kind)
		if err != nil {
			return nil, err
		}
		if found {
			hits = append(hits, IdentifierHit{WorkspaceID: w.ID, WorkspaceName: w.Name, URLKey: w.UrlKey, Kind: kind})
		}
	}
	return hits, nil
}

func (s *Service) identifierVisibleIn(ctx context.Context, q *store.Queries, accountID, workspaceID uuid.UUID, key string, number int64, kind string) (bool, error) {
	teams, err := q.ListTeamsInWorkspace(ctx, workspaceID)
	if err != nil {
		return false, platform.Internal(err)
	}
	var teamID uuid.UUID
	var private bool
	for _, t := range teams {
		if t.Key == key && t.DeletedAt == nil {
			teamID, private = t.ID, t.Private
			break
		}
	}
	if teamID == uuid.Nil {
		return false, nil
	}

	p, err := s.ResolvePrincipal(ctx, accountID, workspaceID)
	if err != nil {
		// A suspended membership in one workspace must not fail the lookup in the others.
		return false, nil
	}
	if !authz.Visible(p, authz.TeamScope(teamID, private)) {
		return false, nil
	}
	if kind == "team" {
		return true, nil
	}

	if _, err := q.GetIssueByTeamAndNumber(ctx, store.GetIssueByTeamAndNumberParams{TeamID: teamID, Number: number}); err != nil {
		if store.IsNotFound(err) {
			return false, nil
		}
		return false, platform.Internal(err)
	}
	return true, nil
}

// splitLookup reads ENG-12 as an issue and ENG as a team key. Anything else is "".
func splitLookup(identifier string) (key string, number int64, kind string) {
	if k, n, err := ParseIssueIdentifier(identifier); err == nil {
		return k, n, "issue"
	}
	k := strings.ToUpper(strings.TrimSpace(identifier))
	if k == "" || len(k) > 16 || k[0] < 'A' || k[0] > 'Z' {
		return "", 0, ""
	}
	for _, c := range k {
		if (c < 'A' || c > 'Z') && (c < '0' || c > '9') {
			return "", 0, ""
		}
	}
	return k, 0, "team"
}
