package graph

import (
	"github.com/google/uuid"

	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/graph/generated"
	"github.com/peixotolabs/polaris/services/internal/platform"
)

// toTransferInput turns the wire's lists of pairs into the domain's maps.
//
// Lists on the wire because a GraphQL input cannot be keyed by id. A source named twice is
// refused rather than resolved by whichever pair came last: two different answers for one
// status is a client bug, and silently picking one moves issues somewhere nobody chose.
func toTransferInput(in generated.IssueTransferInput) (domain.TransferIssuesInput, error) {
	out := domain.TransferIssuesInput{
		IssueIDs:     in.IssueIds,
		TargetTeamID: in.TargetTeamID,
	}
	if len(in.StateMap) > 0 {
		out.StateMap = make(map[uuid.UUID]uuid.UUID, len(in.StateMap))
		for _, m := range in.StateMap {
			if _, dup := out.StateMap[m.FromStateID]; dup {
				return domain.TransferIssuesInput{}, platform.Validation("stateMap", "a status is mapped twice")
			}
			out.StateMap[m.FromStateID] = m.ToStateID
		}
	}
	if len(in.LabelMap) > 0 {
		out.LabelMap = make(map[uuid.UUID]uuid.UUID, len(in.LabelMap))
		for _, m := range in.LabelMap {
			if _, dup := out.LabelMap[m.FromLabelID]; dup {
				return domain.TransferIssuesInput{}, platform.Validation("labelMap", "a label is mapped twice")
			}
			out.LabelMap[m.FromLabelID] = m.ToLabelID
		}
	}
	return out, nil
}

func toTransferPlan(p domain.IssueTransferPlan) *generated.IssueTransferPlan {
	items := make([]generated.IssueTransferItem, 0, len(p.Items))
	// Label detail is folded onto the plan, once per distinct label, so the preview stays
	// under the complexity ceiling; each item carries only ids into those two lists.
	labelMoves := []generated.IssueTransferLabelMove{}
	droppedLabels := []generated.IssueTransferRef{}
	seenMove := map[uuid.UUID]bool{}
	seenDrop := map[uuid.UUID]bool{}
	for _, it := range p.Items {
		mapped := make([]uuid.UUID, 0, len(it.MappedLabels))
		for _, m := range it.MappedLabels {
			mapped = append(mapped, m.From.ID)
			if !seenMove[m.From.ID] {
				seenMove[m.From.ID] = true
				labelMoves = append(labelMoves, generated.IssueTransferLabelMove{
					From: toTransferRef(m.From), To: toTransferRef(m.To),
				})
			}
		}
		dropped := make([]uuid.UUID, 0, len(it.DroppedLabels))
		for _, d := range it.DroppedLabels {
			dropped = append(dropped, d.ID)
			if !seenDrop[d.ID] {
				seenDrop[d.ID] = true
				droppedLabels = append(droppedLabels, *toTransferRef(d))
			}
		}
		warnings := it.Warnings
		if warnings == nil {
			warnings = []string{}
		}
		items = append(items, generated.IssueTransferItem{
			IssueID:         it.IssueID,
			OldIdentifier:   it.OldIdentifier,
			NewIdentifier:   it.NewIdentifier,
			FromState:       toTransferRef(it.FromState),
			ToState:         toTransferRef(it.ToState),
			MappedLabelIds:  mapped,
			DroppedLabelIds: dropped,
			ClearedCycle:    it.ClearedCycle,
			ClearedAssignee: it.ClearedAssignee,
			Warnings:        warnings,
		})
	}
	blockers := p.Blockers
	if blockers == nil {
		blockers = []string{}
	}
	return &generated.IssueTransferPlan{
		TargetTeamID: p.TargetTeamID, Items: items, Blockers: blockers,
		LabelMoves: labelMoves, DroppedLabels: droppedLabels,
	}
}

func toTransferRef(r domain.IssueTransferRef) *generated.IssueTransferRef {
	return &generated.IssueTransferRef{ID: r.ID, Name: r.Name}
}
