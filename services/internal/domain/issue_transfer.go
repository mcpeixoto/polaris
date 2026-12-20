package domain

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain/model"
	"github.com/peixotolabs/polaris/services/internal/notify"
	"github.com/peixotolabs/polaris/services/internal/platform"
	"github.com/peixotolabs/polaris/services/internal/store"
)

// Moving issues from one team to another.
//
// Everything about an issue that is not its team survives a move because it hangs off the
// issue's uuid, which does not change: comments, the activity feed, subscriptions,
// attachments, relations, the parent and its sub-issues. What does change is everything
// that belongs to a team — the identifier, the status, the team's labels and its cycle —
// and the rules below are about what each of those becomes.
//
// The move is all-or-nothing, which is the opposite of the bulk edit's choice and for a
// reason. A bulk edit that skips two issues out of fifty leaves the forty-eight in a state
// the caller asked for. A move that skips two leaves a selection split across two teams
// with two sets of numbers, which is the mess the person was trying to clean up. So a
// blocker on any issue stops the whole move, and the preview exists so they can see every
// blocker before they press the button.

// TransferIssuesInput moves a selection into one team.
type TransferIssuesInput struct {
	IssueIDs     []uuid.UUID
	TargetTeamID uuid.UUID

	// StateMap sends a source status to a named status in the target team. Unmapped
	// statuses fall back to the default rule (same category and name, then the first
	// status of the same category), so the caller only needs to name the ones the default
	// gets wrong.
	StateMap map[uuid.UUID]uuid.UUID

	// LabelMap sends a source team label to a label the target team can use — one of its
	// own, or a workspace label. Workspace labels need no mapping: they apply everywhere.
	LabelMap map[uuid.UUID]uuid.UUID
}

// IssueTransferRef is a status or label as the plan names it: the id the client acts on,
// and the name the person reads.
type IssueTransferRef struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

// IssueTransferLabelMove is one team label replaced by its counterpart in the target team.
type IssueTransferLabelMove struct {
	From IssueTransferRef `json:"from"`
	To   IssueTransferRef `json:"to"`
}

// IssueTransferItem is what one issue becomes.
type IssueTransferItem struct {
	IssueID       uuid.UUID `json:"issueId"`
	OldIdentifier string    `json:"oldIdentifier"`
	// NewIdentifier is a prediction in a preview — the next numbers on the target team's
	// counter, in input order — and the fact after a move. Somebody creating an issue in
	// the target team between the two moves the numbers along; nothing else does.
	NewIdentifier string                   `json:"newIdentifier"`
	FromState     IssueTransferRef         `json:"fromState"`
	ToState       IssueTransferRef         `json:"toState"`
	MappedLabels  []IssueTransferLabelMove `json:"mappedLabels"`
	DroppedLabels []IssueTransferRef       `json:"droppedLabels"`
	ClearedCycle  bool                     `json:"clearedCycle"`
	// ClearedAssignee is set when the assignee could not see the issue in its new team: a
	// private team accepts only its own members, and an assignee who cannot open the issue
	// they own is worse than none.
	ClearedAssignee bool     `json:"clearedAssignee"`
	Warnings        []string `json:"warnings"`
}

// IssueTransferPlan is the preview, and after a move the record of what happened.
type IssueTransferPlan struct {
	TargetTeamID uuid.UUID           `json:"targetTeamId"`
	Items        []IssueTransferItem `json:"items"`
	// Blockers are the reasons the move cannot run. Any one of them stops all of it.
	Blockers []string `json:"blockers"`
}

// IssueTransferResult is what a move returns: the plan as executed and the moved issues.
// Exported fields because the idempotency layer records it as JSON and replays it.
type IssueTransferResult struct {
	Plan   IssueTransferPlan `json:"plan"`
	Issues []model.Issue     `json:"issues"`
}

// transferLabelAction is what happens to one application on one issue.
type transferLabelAction struct {
	application store.IssueLabel
	// to is the label the application is retargeted to; nil drops it.
	to *uuid.UUID
}

// transferWork is the plan plus what the write needs that the caller does not see.
type transferWork struct {
	plan      IssueTransferPlan
	target    store.Team
	before    []store.GetIssueRow
	fromTeams map[uuid.UUID]store.Team
	toStates  []store.WorkflowState // parallel to before
	labels    [][]transferLabelAction
}

// PreviewIssueTransfer answers "what would moving these do" and writes nothing.
//
// Not even the counter: the new identifiers are predicted from it rather than reserved,
// because a preview somebody closes without moving anything must not burn numbers people
// read aloud in standup.
func (s *Service) PreviewIssueTransfer(
	ctx context.Context, p *authz.Principal, in TransferIssuesInput,
) (IssueTransferPlan, error) {
	var out IssueTransferPlan
	err := s.db.InTx(ctx, func(ctx context.Context, q *store.Queries) error {
		work, err := s.planIssueTransfer(ctx, q, p, in, false)
		if err != nil {
			return err
		}
		out = work.plan
		return nil
	})
	return out, err
}

// TransferIssues moves a selection into another team, in one transaction and one version
// block, or not at all.
//
// The issue keeps its uuid. Its old identifier is recorded in issue_identifier_history so
// that every link anybody already pasted keeps resolving; it gets a new number from the
// target team's counter; its status is mapped by category; team labels are mapped by name
// or dropped; its cycle, which belongs to the old team, is cleared.
//
// On the sync stream each issue is a revoke in the old team's scope, an upsert in the new
// one, and its contents republished in the new one. The revoke is what removes the issue
// from a replica that could see the old team and cannot see the new one — without it a
// person outside a private team keeps a readable copy of an issue moved into it. A replica
// that sees both teams applies the revoke, and the client's cascade then throws away the
// issue's comments, labels and links with it; the republished contents are what put them
// back, exactly as RestoreIssue does after a delete.
//
// Every change is silent. A move is a reorganisation, not news: the assignee did not get a
// new issue, and the subscribers did not get a new comment, however the rows look.
func (s *Service) TransferIssues(
	ctx context.Context, p *authz.Principal, in TransferIssuesInput,
) (IssueTransferResult, int64, error) {
	var (
		out     IssueTransferResult
		version int64
	)
	err := s.db.InTx(ctx, func(ctx context.Context, q *store.Queries) error {
		work, err := s.planIssueTransfer(ctx, q, p, in, true)
		if err != nil {
			return err
		}
		if len(work.plan.Blockers) > 0 {
			return platform.Validation("issueIds", "cannot move these issues: "+
				strings.Join(work.plan.Blockers, "; "))
		}
		out.Plan = work.plan
		version, out.Issues, err = s.applyIssueTransfer(ctx, q, p, &work)
		if err != nil {
			return err
		}
		out.Plan = work.plan
		return nil
	})
	if err != nil {
		return IssueTransferResult{}, 0, err
	}
	return out, version, nil
}

// planIssueTransfer reads everything and decides everything; it writes nothing.
//
// lock is true on the real move, where each issue is read FOR UPDATE so the decisions it
// makes cannot be invalidated by a concurrent edit between here and the write.
//
// Problems with the target team are errors: there is nothing to preview if the caller
// cannot create issues there. Problems with one issue are blockers, so the preview can
// list every one of them at once rather than the first.
func (s *Service) planIssueTransfer(
	ctx context.Context, q *store.Queries, p *authz.Principal, in TransferIssuesInput, lock bool,
) (transferWork, error) {
	if len(in.IssueIDs) == 0 {
		return transferWork{}, platform.Validation("issueIds", "select at least one issue")
	}
	if len(in.IssueIDs) > maxBulkIssues {
		// The same bound as the bulk edit and for the same reason: this takes the
		// workspace version lock once, and holds it for as long as the batch takes.
		return transferWork{}, platform.Validation("issueIds",
			fmt.Sprintf("a move covers at most %d issues at a time", maxBulkIssues))
	}
	if in.TargetTeamID == uuid.Nil {
		return transferWork{}, platform.Validation("targetTeamId", "choose the team to move the issues to")
	}

	// Creating issues there is the permission a move into a team needs: from the target
	// team's point of view the issue is new, and anybody who could not have filed it there
	// must not be able to put it there by moving it. requireTeamAccess also refuses a
	// retired team.
	target, err := s.requireTeamAccess(ctx, q, p, in.TargetTeamID, authz.ActionIssueCreate)
	if err != nil {
		return transferWork{}, err
	}
	if target.ArchivedAt != nil {
		return transferWork{}, platform.Conflict("that team is archived; unarchive it before moving issues into it")
	}

	targetStates, err := q.ListWorkflowStatesForTeam(ctx, target.ID)
	if err != nil {
		return transferWork{}, platform.Internal(err)
	}
	targetStateByID := make(map[uuid.UUID]store.WorkflowState, len(targetStates))
	for _, st := range targetStates {
		targetStateByID[st.ID] = st
	}
	// An explicit mapping onto a status the target team does not have is the caller's
	// mistake, not a property of one issue, so it fails the call rather than becoming a
	// blocker on every issue that happened to be in that status.
	for _, to := range in.StateMap {
		if _, ok := targetStateByID[to]; !ok {
			return transferWork{}, platform.Validation("stateMap", fmt.Sprintf(
				"status %s is not one of %s's statuses", to, target.Name))
		}
	}

	usable, err := q.ListLabelsForTeam(ctx, store.ListLabelsForTeamParams{
		WorkspaceID: p.WorkspaceID, TeamID: &target.ID,
	})
	if err != nil {
		return transferWork{}, platform.Internal(err)
	}
	usableByID := map[uuid.UUID]store.ListLabelsForTeamRow{}
	teamByName := map[string]store.ListLabelsForTeamRow{}
	workspaceByName := map[string]store.ListLabelsForTeamRow{}
	for _, l := range usable {
		if l.IsGroup {
			continue
		}
		usableByID[l.ID] = l
		key := strings.ToLower(strings.TrimSpace(l.Name))
		// The listing is ordered by position, so the first of two same-named labels (in
		// different groups) is the one the picker shows first. First write wins.
		if l.TeamID == nil {
			if _, ok := workspaceByName[key]; !ok {
				workspaceByName[key] = l
			}
		} else if _, ok := teamByName[key]; !ok {
			teamByName[key] = l
		}
	}
	for _, to := range in.LabelMap {
		if _, ok := usableByID[to]; !ok {
			return transferWork{}, platform.Validation("labelMap", fmt.Sprintf(
				"label %s cannot be used in %s: map to one of its labels or a workspace label", to, target.Name))
		}
	}

	work := transferWork{
		plan:      IssueTransferPlan{TargetTeamID: target.ID, Items: []IssueTransferItem{}, Blockers: []string{}},
		target:    target,
		fromTeams: map[uuid.UUID]store.Team{},
	}

	sourceStates := map[uuid.UUID]store.WorkflowState{}
	labelCache := map[uuid.UUID]store.GetLabelRow{}
	selected := map[uuid.UUID]bool{}
	for _, id := range in.IssueIDs {
		selected[id] = true
	}

	seen := map[uuid.UUID]bool{}
	next := target.IssueCounter
	for _, id := range in.IssueIDs {
		if seen[id] {
			continue
		}
		seen[id] = true

		var row store.GetIssueRow
		if lock {
			locked, err := q.GetIssueForUpdate(ctx, id)
			if err == nil {
				row = store.GetIssueRow(locked)
			} else if !store.IsNotFound(err) {
				return transferWork{}, platform.Internal(err)
			}
		} else {
			got, err := q.GetIssue(ctx, id)
			if err == nil {
				row = got
			} else if !store.IsNotFound(err) {
				return transferWork{}, platform.Internal(err)
			}
		}
		// The same single string for "does not exist" and "exists but not for you", for
		// the reason skipUnreachable gives.
		if row.ID == uuid.Nil || row.WorkspaceID != p.WorkspaceID ||
			!authz.CanInTeam(p, authz.ActionIssueUpdate, row.TeamID, false) {
			work.plan.Blockers = append(work.plan.Blockers, fmt.Sprintf("%s: %s", id, skipUnreachable))
			continue
		}

		from, ok := work.fromTeams[row.TeamID]
		if !ok {
			from, err = q.GetTeam(ctx, row.TeamID)
			if err != nil {
				return transferWork{}, platform.Internal(err)
			}
			work.fromTeams[row.TeamID] = from
		}
		oldIdentifier := fmt.Sprintf("%s-%d", from.Key, row.Number)

		if row.TeamID == target.ID {
			work.plan.Blockers = append(work.plan.Blockers,
				fmt.Sprintf("%s is already in %s", oldIdentifier, target.Name))
			continue
		}
		if from.RetiredAt != nil {
			work.plan.Blockers = append(work.plan.Blockers,
				fmt.Sprintf("%s: %s", oldIdentifier, skipTeamRetired))
			continue
		}

		srcState, ok := sourceStates[row.StateID]
		if !ok {
			srcState, err = q.GetWorkflowState(ctx, row.StateID)
			if err != nil {
				return transferWork{}, platform.Internal(err)
			}
			sourceStates[row.StateID] = srcState
		}
		toState, found := mapTransferState(srcState, in.StateMap, targetStateByID, targetStates)
		if !found {
			work.plan.Blockers = append(work.plan.Blockers, fmt.Sprintf(
				"%s: %s has no %s status to receive %q — map it to one explicitly",
				oldIdentifier, target.Name, srcState.Category, srcState.Name))
			continue
		}

		next++
		item := IssueTransferItem{
			IssueID:       row.ID,
			OldIdentifier: oldIdentifier,
			NewIdentifier: fmt.Sprintf("%s-%d", target.Key, next),
			FromState:     IssueTransferRef{ID: srcState.ID, Name: srcState.Name},
			ToState:       IssueTransferRef{ID: toState.ID, Name: toState.Name},
			MappedLabels:  []IssueTransferLabelMove{},
			DroppedLabels: []IssueTransferRef{},
			ClearedCycle:  row.CycleID != nil,
			Warnings:      []string{},
		}

		actions, err := s.planTransferLabels(ctx, q, &item, row.ID, in.LabelMap,
			usableByID, teamByName, workspaceByName, labelCache)
		if err != nil {
			return transferWork{}, err
		}

		if row.AssigneeID != nil {
			ok, err := assigneeFitsTeam(ctx, q, target, *row.AssigneeID)
			if err != nil {
				return transferWork{}, err
			}
			if !ok {
				item.ClearedAssignee = true
				item.Warnings = append(item.Warnings, fmt.Sprintf(
					"the assignee is not a member of %s and will be unassigned", target.Name))
			}
		}

		// Sub-issues are not moved along. Pulling a whole tree across teams because one
		// node was selected is the kind of surprise a person discovers a week later in the
		// wrong team's board; parent and child in different teams is allowed and renders.
		children, err := q.ListChildIssues(ctx, &row.ID)
		if err != nil {
			return transferWork{}, platform.Internal(err)
		}
		staying := 0
		for _, c := range children {
			if c.DeletedAt == nil && !selected[c.ID] {
				staying++
			}
		}
		if staying > 0 {
			item.Warnings = append(item.Warnings, fmt.Sprintf(
				"%d sub-issue(s) not in the selection stay in %s", staying, from.Name))
		}

		work.plan.Items = append(work.plan.Items, item)
		work.before = append(work.before, row)
		work.toStates = append(work.toStates, toState)
		work.labels = append(work.labels, actions)
	}

	if n := int64(len(work.before)); n > 0 {
		live, err := q.CountNonArchivedIssuesForTeam(ctx, target.ID)
		if err != nil {
			return transferWork{}, platform.Internal(err)
		}
		if live+n > TeamIssueLimit {
			work.plan.Blockers = append(work.plan.Blockers, fmt.Sprintf(
				"%s would pass the %d issue limit; archive issues there first", target.Name, TeamIssueLimit))
		}
	}
	return work, nil
}

// mapTransferState picks the status an issue lands in.
//
// The explicit mapping first. Then the same category and the same name, which is the case
// for two teams created from the default workflow and what a person expects without being
// asked. Then the first status of the same category, by the team's own order, because
// "In Review" in one team and "Code review" in another are both started work and the
// category is what insights, cycles and the board's columns read. A category the target
// team does not have at all — no triage, say — is a blocker, not a guess.
func mapTransferState(
	src store.WorkflowState, explicit map[uuid.UUID]uuid.UUID,
	byID map[uuid.UUID]store.WorkflowState, ordered []store.WorkflowState,
) (store.WorkflowState, bool) {
	if to, ok := explicit[src.ID]; ok {
		st, ok := byID[to]
		return st, ok
	}
	for _, st := range ordered {
		if st.Category == src.Category && strings.EqualFold(strings.TrimSpace(st.Name), strings.TrimSpace(src.Name)) {
			return st, true
		}
	}
	for _, st := range ordered {
		if st.Category == src.Category {
			return st, true
		}
	}
	return store.WorkflowState{}, false
}

// planTransferLabels decides what happens to each label on one issue.
//
// Workspace labels apply in every team and stay as they are. A team label belongs to the
// old team, and the trigger on issue_label would refuse it on an issue in the new one, so
// it becomes the label named in the mapping, else the target team's label of the same
// name, else the workspace label of the same name — and failing all three it is dropped
// and said so, rather than silently.
//
// Two labels landing in the same group would trip issue_label_one_per_group; the second is
// dropped with a warning, because which of the two the person wanted is not knowable here.
func (s *Service) planTransferLabels(
	ctx context.Context, q *store.Queries, item *IssueTransferItem, issueID uuid.UUID,
	explicit map[uuid.UUID]uuid.UUID,
	usable map[uuid.UUID]store.ListLabelsForTeamRow,
	teamByName, workspaceByName map[string]store.ListLabelsForTeamRow,
	cache map[uuid.UUID]store.GetLabelRow,
) ([]transferLabelAction, error) {
	applications, err := q.ListIssueLabels(ctx, issueID)
	if err != nil {
		return nil, platform.Internal(err)
	}

	labelOf := func(id uuid.UUID) (store.GetLabelRow, error) {
		if l, ok := cache[id]; ok {
			return l, nil
		}
		l, err := q.GetLabel(ctx, id)
		if err != nil {
			return store.GetLabelRow{}, platform.Internal(err)
		}
		cache[id] = l
		return l, nil
	}

	// What the issue will carry, so a mapping onto a label it already has merges rather
	// than collides, and a second label in one group is caught before the index does.
	holds := map[uuid.UUID]bool{}
	groups := map[uuid.UUID]bool{}
	for _, a := range applications {
		l, err := labelOf(a.LabelID)
		if err != nil {
			return nil, err
		}
		if l.TeamID == nil {
			holds[l.ID] = true
			if l.ParentID != nil {
				groups[*l.ParentID] = true
			}
		}
	}

	var actions []transferLabelAction
	for _, a := range applications {
		l, err := labelOf(a.LabelID)
		if err != nil {
			return nil, err
		}
		if l.TeamID == nil {
			continue
		}
		from := IssueTransferRef{ID: l.ID, Name: l.Name}

		var to *store.ListLabelsForTeamRow
		if id, ok := explicit[l.ID]; ok {
			if t, ok := usable[id]; ok {
				to = &t
			}
		} else {
			key := strings.ToLower(strings.TrimSpace(l.Name))
			if t, ok := teamByName[key]; ok {
				to = &t
			} else if t, ok := workspaceByName[key]; ok {
				to = &t
			}
		}

		if to == nil {
			item.DroppedLabels = append(item.DroppedLabels, from)
			actions = append(actions, transferLabelAction{application: a})
			continue
		}
		if holds[to.ID] {
			// Already on the issue, or mapped onto by an earlier label: the old
			// application goes and the existing one carries the label.
			item.MappedLabels = append(item.MappedLabels, IssueTransferLabelMove{
				From: from, To: IssueTransferRef{ID: to.ID, Name: to.Name},
			})
			actions = append(actions, transferLabelAction{application: a})
			continue
		}
		if to.ParentID != nil && groups[*to.ParentID] {
			item.DroppedLabels = append(item.DroppedLabels, from)
			item.Warnings = append(item.Warnings, fmt.Sprintf(
				"%q would map to %q, but the issue already has a label from that group", l.Name, to.Name))
			actions = append(actions, transferLabelAction{application: a})
			continue
		}
		holds[to.ID] = true
		if to.ParentID != nil {
			groups[*to.ParentID] = true
		}
		target := to.ID
		item.MappedLabels = append(item.MappedLabels, IssueTransferLabelMove{
			From: from, To: IssueTransferRef{ID: to.ID, Name: to.Name},
		})
		actions = append(actions, transferLabelAction{application: a, to: &target})
	}
	return actions, nil
}

// assigneeFitsTeam is validateAssignee's membership rule as a yes/no: a public team
// accepts any workspace member, a private one only its own, and a guest only where they
// are a member.
func assigneeFitsTeam(ctx context.Context, q *store.Queries, team store.Team, userID uuid.UUID) (bool, error) {
	u, err := q.GetUser(ctx, userID)
	if err != nil {
		if store.IsNotFound(err) {
			return false, nil
		}
		return false, platform.Internal(err)
	}
	if !team.Private && u.Role != string(authz.RoleGuest) {
		return true, nil
	}
	member, err := q.IsTeamMember(ctx, store.IsTeamMemberParams{TeamID: team.ID, UserID: userID})
	if err != nil {
		return false, platform.Internal(err)
	}
	return member, nil
}

// applyIssueTransfer performs a plan that has no blockers.
func (s *Service) applyIssueTransfer(
	ctx context.Context, q *store.Queries, p *authz.Principal, work *transferWork,
) (int64, []model.Issue, error) {
	n := int64(len(work.before))
	if n == 0 {
		return 0, []model.Issue{}, nil
	}
	target := work.target

	// One statement reserves the whole run of numbers, under the same row lock a single
	// creation takes, so the numbers are consecutive and nobody else can claim one of them.
	last, err := q.AllocateIssueNumbers(ctx, store.AllocateIssueNumbersParams{N: n, ID: target.ID})
	if err != nil {
		return 0, nil, platform.Internal(err)
	}
	first := last - n + 1

	ids := make([]uuid.UUID, 0, n)
	afterRows := make([]store.GetIssueRow, 0, n)
	var changes []Change

	for i, before := range work.before {
		item := &work.plan.Items[i]
		toState := work.toStates[i]
		number := first + int64(i)
		item.NewIdentifier = fmt.Sprintf("%s-%d", target.Key, number)
		ids = append(ids, before.ID)

		fromState, err := q.GetWorkflowState(ctx, before.StateID)
		if err != nil {
			return 0, nil, platform.Internal(err)
		}

		// Bottom of the target column, computed per issue after the previous one has
		// landed, so the batch keeps its input order instead of sharing one key.
		sortOrder, err := s.sortOrderFor(ctx, q, target.ID, toState.ID, nil)
		if err != nil {
			return 0, nil, err
		}

		params := store.UpdateIssueParams{
			ID:            before.ID,
			TeamID:        &target.ID,
			Number:        &number,
			StateID:       &toState.ID,
			SortOrder:     &sortOrder,
			ClearCycle:    before.CycleID != nil,
			ClearAssignee: item.ClearedAssignee,
		}
		// The category timestamps move only when the category does. Mapping Done to Done
		// must not restamp completed_at to now — the insights that read it would report a
		// year-old completion as this morning's.
		if toState.Category != fromState.Category {
			params.SetTimestamps = true
			params.StartedAt = startedAtFor(toState.Category, before.StartedAt)
			params.CompletedAt = completedAtFor(toState.Category)
			params.CanceledAt = canceledAtFor(toState.Category)
			params.ClearAutoClosed = !isClosedCategory(toState.Category)
		}

		row, err := q.UpdateIssue(ctx, params)
		if err != nil {
			return 0, nil, mapParentTriggerError(err)
		}
		afterRows = append(afterRows, store.AsIssueRow(row))

		// The old spelling keeps resolving. An issue moving a second time adds its second
		// old spelling; the first stays, so both resolve.
		if err := q.InsertIssueIdentifierAlias(ctx, store.InsertIssueIdentifierAliasParams{
			WorkspaceID: p.WorkspaceID, OldIdentifier: item.OldIdentifier, IssueID: before.ID,
		}); err != nil {
			return 0, nil, platform.Internal(err)
		}

		from := work.fromTeams[before.TeamID]
		oldTeamID := before.TeamID
		oldScope := authz.TeamScope(oldTeamID, from.Private)

		for _, action := range work.labels[i] {
			if action.to == nil {
				removed, err := q.RemoveIssueLabel(ctx, store.RemoveIssueLabelParams{
					IssueID: action.application.IssueID, LabelID: action.application.LabelID,
				})
				if err != nil {
					return 0, nil, platform.Internal(err)
				}
				changes = append(changes, Change{
					EntityType: "issueLabel", EntityID: removed.ID, Op: OpDelete,
					TeamID: &oldTeamID, Scope: oldScope, Silent: true,
				})
				continue
			}
			if _, err := q.RetargetIssueLabel(ctx, store.RetargetIssueLabelParams{
				ID: action.application.ID, LabelID: *action.to,
			}); err != nil {
				return 0, nil, platform.Internal(err)
			}
		}

		// The revoke for the old team's replicas goes first in the block, so a replica that
		// sees both teams forgets and then relearns, never the other way round.
		changes = append(changes, Change{
			EntityType: "issue", EntityID: before.ID, Op: OpRevoke,
			TeamID: &oldTeamID, Scope: oldScope, Silent: true,
		})
	}

	// The denormalised team ids, once for the whole batch, after every issue has moved —
	// so a relation between two moved issues is rewritten with both new teams.
	if err := q.RefreshIssueLabelTeams(ctx, ids); err != nil {
		return 0, nil, platform.Internal(err)
	}
	if err := q.RefreshIssueRelationTeams(ctx, ids); err != nil {
		return 0, nil, platform.Internal(err)
	}
	if err := q.RefreshAttachmentTeams(ctx, ids); err != nil {
		return 0, nil, platform.Internal(err)
	}

	issues := make([]model.Issue, 0, n)
	republished := map[uuid.UUID]bool{}
	for i, row := range afterRows {
		issue := toIssue(row, target.Key)
		issues = append(issues, issue)
		if row.ArchivedAt != nil {
			// Archived issues are never in a replica, so there is nothing to put back: the
			// revoke above is the whole story for the stream, and an upsert here would plant
			// a row the next bootstrap drops again — RestoreIssue's reasoning, for the same
			// case.
			continue
		}
		fields := []string{"team_id", "number", notify.FieldState, notify.FieldSortOrder}
		if work.plan.Items[i].ClearedCycle {
			fields = append(fields, "cycle_id")
		}
		if work.plan.Items[i].ClearedAssignee {
			fields = append(fields, notify.FieldAssignee)
		}
		teamID := target.ID
		changes = append(changes, Change{
			EntityType: "issue", EntityID: row.ID, Op: OpUpsert, TeamID: &teamID,
			Scope: authz.TeamScope(teamID, target.Private), Payload: issue,
			ChangedFields: fields, Silent: true,
		})

		contents, err := restoredIssueContents(ctx, q, p.WorkspaceID, row, target.Private)
		if err != nil {
			return 0, nil, err
		}
		for _, c := range contents {
			// A relation between two moved issues is listed by both; one row is enough.
			if c.EntityType == "issueRelation" {
				if republished[c.EntityID] {
					continue
				}
				republished[c.EntityID] = true
			}
			c.Silent = true
			changes = append(changes, c)
		}
	}

	version, err := s.em.Emit(ctx, q, p.WorkspaceID, p.Actor(), changes...)
	if err != nil {
		return 0, nil, err
	}

	// The feed gets the move on every issue, with the old identifier frozen into it: an
	// identifier is a fact about a moment, and the entry exists to explain why a link
	// somebody pasted last month now opens an issue with a different name.
	stateNames := map[uuid.UUID]string{}
	for i, before := range work.before {
		item := work.plan.Items[i]
		from := work.fromTeams[before.TeamID]
		entries := []HistoryEntry{{
			IssueID: before.ID, Kind: "team",
			FromValue: map[string]any{"teamId": from.ID, "identifier": item.OldIdentifier},
			ToValue:   map[string]any{"teamId": target.ID, "identifier": item.NewIdentifier},
		}}
		stateEntries, err := bulkHistoryEntries(ctx, q, before, afterRows[i], stateNames)
		if err != nil {
			return 0, nil, err
		}
		entries = append(entries, stateEntries...)
		if err := s.em.History(ctx, q, p.WorkspaceID, p.Actor(), before.CreatedAt, entries...); err != nil {
			return 0, nil, err
		}
	}

	return version, issues, nil
}

// lookupIssueAlias resolves an identifier an issue used to have before it moved teams.
// Only called after the live lookup missed, which is what lets a live issue win over an
// alias that spells the same thing.
func lookupIssueAlias(ctx context.Context, q *store.Queries, workspaceID uuid.UUID, key string, number int64) (*store.GetIssueRow, error) {
	id, err := q.GetIssueIdByAlias(ctx, store.GetIssueIdByAliasParams{
		WorkspaceID: workspaceID, OldIdentifier: fmt.Sprintf("%s-%d", key, number),
	})
	if err != nil {
		if store.IsNotFound(err) {
			return nil, nil
		}
		return nil, platform.Internal(err)
	}
	row, err := q.GetIssue(ctx, id)
	if err != nil {
		if store.IsNotFound(err) {
			return nil, nil
		}
		return nil, platform.Internal(err)
	}
	return &row, nil
}

// GetIssueByOldIdentifier resolves an identifier an issue no longer has to the issue, for a
// caller who can see it in its current team. Not found otherwise, in the same words as
// every other unreachable issue.
func (s *Service) GetIssueByOldIdentifier(ctx context.Context, p *authz.Principal, identifier string) (model.Issue, error) {
	key, number, err := ParseIssueIdentifier(identifier)
	if err != nil {
		return model.Issue{}, platform.NotFound("issue")
	}
	q := s.db.Queries()
	row, err := lookupIssueAlias(ctx, q, p.WorkspaceID, key, number)
	if err != nil {
		return model.Issue{}, err
	}
	if row == nil || row.WorkspaceID != p.WorkspaceID {
		return model.Issue{}, platform.NotFound("issue")
	}
	team, err := q.GetTeam(ctx, row.TeamID)
	if err != nil {
		return model.Issue{}, platform.Internal(err)
	}
	if !authz.Visible(p, authz.TeamScope(row.TeamID, team.Private)) {
		return model.Issue{}, platform.NotFound("issue")
	}
	return toIssue(*row, team.Key), nil
}
