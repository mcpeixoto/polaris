package tools

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/domain/model"
	"github.com/peixotolabs/polaris/services/internal/platform"
)

// Moving issues between teams is two verbs, a preview and the move, for the same reason the
// UI has a dialog before the button: a move renumbers issues, remaps their statuses and
// drops labels the target team has no counterpart for, and an agent that cannot see that
// first has no way to tell a person what it is about to do. The preview is a read — it
// writes nothing, not even the target team's counter — so a read-only connection can ask.
//
// Both take the same arguments and resolve them the same way, so a preview an agent showed
// somebody is the move it then makes.

var transferProperties = map[string]any{
	"issues": stringListSchema("Issue UUIDs or ENG-123 identifiers to move"),
	"team":   stringSchema("Target team key, name, or UUID"),
	"state_map": map[string]any{
		"type":                 "object",
		"additionalProperties": map[string]any{"type": "string"},
		"description": "Optional. Source status (name, category, or UUID, in the issues' current teams) to " +
			"target status (name, category, or UUID, in the target team). Unmapped statuses go to the " +
			"target status with the same name, else the first one of the same category",
	},
	"label_map": map[string]any{
		"type":                 "object",
		"additionalProperties": map[string]any{"type": "string"},
		"description": "Optional. Source team label (name or UUID) to a label the target team can use " +
			"(its own or a workspace label). Unmapped team labels follow a same-named label or are dropped; " +
			"workspace labels move as they are",
	},
}

var previewIssueTransferTool = Tool{
	Name: "preview_issue_transfer",
	Description: "Show what moving issues to another team would do — new identifiers, status and label " +
		"changes, cleared cycles and assignees — and anything that blocks the move. Changes nothing.",
	InputSchema: objectSchema(transferProperties, []string{"issues", "team"}),
	ReadOnly:    true,
	Run: func(ctx context.Context, svc *domain.Service, p *authz.Principal, args map[string]any) (any, error) {
		in, target, err := transferInput(ctx, svc, p, args)
		if err != nil {
			return nil, err
		}
		plan, err := svc.PreviewIssueTransfer(ctx, p, in)
		if err != nil {
			return nil, err
		}
		return transferPlanJSON(plan, target), nil
	},
}

var transferIssuesTool = Tool{
	Name: "transfer_issues",
	Description: "Move issues to another team. They get new identifiers (old ones keep resolving) and " +
		"the target team's statuses and labels. All or nothing: any blocker refuses the whole move, so " +
		"call preview_issue_transfer first.",
	InputSchema: objectSchema(transferProperties, []string{"issues", "team"}),
	Run: func(ctx context.Context, svc *domain.Service, p *authz.Principal, args map[string]any) (any, error) {
		in, target, err := transferInput(ctx, svc, p, args)
		if err != nil {
			return nil, err
		}
		// No preview round-trip here: the domain plans again inside the move's own
		// transaction and refuses with every blocker in the message, which is the only
		// answer that cannot be stale by the time the write happens.
		res, _, err := svc.TransferIssues(ctx, p, in)
		if err != nil {
			return nil, err
		}
		out := transferPlanJSON(res.Plan, target)
		out["issues"] = issuesJSON(res.Issues)
		moved := make(map[string]any, len(res.Plan.Items))
		for _, it := range res.Plan.Items {
			moved[it.OldIdentifier] = it.NewIdentifier
		}
		out["identifiers"] = moved
		return out, nil
	},
}

// transferInput resolves the human refs into the domain's ids.
func transferInput(
	ctx context.Context, svc *domain.Service, p *authz.Principal, args map[string]any,
) (domain.TransferIssuesInput, model.Team, error) {
	refs := strSliceArg(args, "issues")
	if len(refs) == 0 {
		return domain.TransferIssuesInput{}, model.Team{}, platform.Validation("issues", "name at least one issue")
	}
	target, err := resolveTeam(ctx, svc, p, strArg(args, "team"))
	if err != nil {
		return domain.TransferIssuesInput{}, model.Team{}, err
	}

	in := domain.TransferIssuesInput{TargetTeamID: target.ID, IssueIDs: make([]uuid.UUID, 0, len(refs))}
	// The source teams, in first-seen order, are where a "from" status or label is looked
	// up: a selection can span teams, and "Todo" then means each of their Todo columns.
	var sources []uuid.UUID
	seenTeam := map[uuid.UUID]bool{}
	for _, ref := range refs {
		issue, err := resolveIssue(ctx, svc, p, "issues", ref)
		if err != nil {
			return domain.TransferIssuesInput{}, model.Team{}, err
		}
		in.IssueIDs = append(in.IssueIDs, issue.ID)
		if !seenTeam[issue.TeamID] {
			seenTeam[issue.TeamID] = true
			sources = append(sources, issue.TeamID)
		}
	}

	stateMap, err := mapArg(args, "state_map")
	if err != nil {
		return domain.TransferIssuesInput{}, model.Team{}, err
	}
	if len(stateMap) > 0 {
		in.StateMap = make(map[uuid.UUID]uuid.UUID, len(stateMap))
		for from, to := range stateMap {
			toState, err := resolveState(ctx, svc, p, target.ID, to)
			if err != nil {
				return domain.TransferIssuesInput{}, model.Team{}, err
			}
			fromIDs, err := resolveSourceStates(ctx, svc, p, sources, from)
			if err != nil {
				return domain.TransferIssuesInput{}, model.Team{}, err
			}
			for _, id := range fromIDs {
				if err := putMapping(in.StateMap, id, toState.ID, "state_map", "a status is mapped twice: "+from); err != nil {
					return domain.TransferIssuesInput{}, model.Team{}, err
				}
			}
		}
	}

	labelMap, err := mapArg(args, "label_map")
	if err != nil {
		return domain.TransferIssuesInput{}, model.Team{}, err
	}
	if len(labelMap) > 0 {
		in.LabelMap = make(map[uuid.UUID]uuid.UUID, len(labelMap))
		for from, to := range labelMap {
			toLabel, err := resolveLabelForTeam(ctx, svc, p, target.ID, to)
			if err != nil {
				return domain.TransferIssuesInput{}, model.Team{}, err
			}
			fromIDs, err := resolveSourceLabels(ctx, svc, p, seenTeam, from)
			if err != nil {
				return domain.TransferIssuesInput{}, model.Team{}, err
			}
			for _, id := range fromIDs {
				if err := putMapping(in.LabelMap, id, toLabel.ID, "label_map", "a label is mapped twice: "+from); err != nil {
					return domain.TransferIssuesInput{}, model.Team{}, err
				}
			}
		}
	}
	return in, target, nil
}

// resolveSourceStates finds what a "from" status names in each source team. Missing from
// one team is fine — the selection may only touch that status in another — but missing
// from all of them is a typo the caller should hear about rather than a silent no-op.
func resolveSourceStates(
	ctx context.Context, svc *domain.Service, p *authz.Principal, teams []uuid.UUID, ref string,
) ([]uuid.UUID, error) {
	var out []uuid.UUID
	for _, teamID := range teams {
		st, err := resolveState(ctx, svc, p, teamID, ref)
		if platform.CodeOf(err) == platform.CodeNotFound {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, st.ID)
	}
	if len(out) == 0 {
		return nil, platform.NotFound("status " + ref + " in the issues' teams")
	}
	return out, nil
}

// resolveSourceLabels keeps only team labels of the source teams. A workspace label is
// refused rather than ignored: it already applies in the target team and moves untouched,
// so a mapping for it signals a caller who expects something the move will not do.
func resolveSourceLabels(
	ctx context.Context, svc *domain.Service, p *authz.Principal, teams map[uuid.UUID]bool, ref string,
) ([]uuid.UUID, error) {
	byRef, err := resolveLabels(ctx, svc, p, []string{ref})
	if err != nil {
		return nil, err
	}
	var out []uuid.UUID
	workspaceOnly := false
	for _, l := range byRef[ref] {
		if l.TeamID == nil {
			workspaceOnly = true
			continue
		}
		if teams[*l.TeamID] {
			out = append(out, l.ID)
		}
	}
	if len(out) == 0 {
		if workspaceOnly {
			return nil, platform.Validation("label_map",
				"label "+ref+" is a workspace label; it applies in every team and needs no mapping")
		}
		return nil, platform.NotFound("label " + ref + " in the issues' teams")
	}
	return out, nil
}

// putMapping refuses two different answers for one source, which is how the GraphQL
// resolver treats a source named twice. Two refs that land on the same answer are fine.
func putMapping(m map[uuid.UUID]uuid.UUID, from, to uuid.UUID, field, msg string) error {
	if prev, ok := m[from]; ok && prev != to {
		return platform.Validation(field, msg)
	}
	m[from] = to
	return nil
}

// mapArg reads an object of string to string. A non-string value is refused rather than
// skipped: dropping half a mapping would move issues somewhere nobody chose.
func mapArg(args map[string]any, key string) (map[string]string, error) {
	raw, ok := args[key]
	if !ok || raw == nil {
		return nil, nil
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil, platform.Validation(key, "must be an object of from: to names")
	}
	out := make(map[string]string, len(obj))
	for k, v := range obj {
		s, ok := v.(string)
		if !ok {
			return nil, platform.Validation(key, "each value must be a string")
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(s)
	}
	return out, nil
}

func transferPlanJSON(plan domain.IssueTransferPlan, target model.Team) map[string]any {
	items := make([]map[string]any, 0, len(plan.Items))
	for _, it := range plan.Items {
		mapped := make([]map[string]any, 0, len(it.MappedLabels))
		for _, m := range it.MappedLabels {
			mapped = append(mapped, map[string]any{"from": m.From.Name, "to": m.To.Name})
		}
		dropped := make([]string, 0, len(it.DroppedLabels))
		for _, d := range it.DroppedLabels {
			dropped = append(dropped, d.Name)
		}
		warnings := it.Warnings
		if warnings == nil {
			warnings = []string{}
		}
		items = append(items, map[string]any{
			"issueId":         it.IssueID.String(),
			"oldIdentifier":   it.OldIdentifier,
			"newIdentifier":   it.NewIdentifier,
			"state":           map[string]any{"from": it.FromState.Name, "to": it.ToState.Name},
			"mappedLabels":    mapped,
			"droppedLabels":   dropped,
			"clearedCycle":    it.ClearedCycle,
			"clearedAssignee": it.ClearedAssignee,
			"warnings":        warnings,
		})
	}
	blockers := plan.Blockers
	if blockers == nil {
		blockers = []string{}
	}
	return map[string]any{
		"targetTeam": teamJSON(target),
		"items":      items,
		"blockers":   blockers,
	}
}
