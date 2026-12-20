/**
 * "Move to team…": choose a team, read what the move will do, then do it.
 *
 * One dialogue rather than a picker followed by a second modal. The preview is the reason the
 * flow exists — a move rewrites identifiers, statuses and labels — and keeping the team choice
 * on the same surface means changing your mind about the team re-plans in place instead of
 * sending you back through a menu to start again.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { Button, Modal, Select } from '~/components';
import { useEngine } from '~/app/context';
import { useLiveQuery } from '~/hooks/useLiveQuery';
import { CATEGORY_ORDER, type UUID } from '~/store';
import { ApiError } from '~/sync/api';

import {
  MAX_TRANSFER_ISSUES,
  previewTransfer,
  transferIssues,
  transferTargets,
  type TransferItem,
  type TransferPlan,
  type TransferRef,
} from './moveToTeam';
import styles from './MoveToTeamModal.module.css';

export interface MoveToTeamModalProps {
  readonly open: boolean;
  readonly issueIds: readonly UUID[];
  readonly onClose: () => void;
  /** The plan the server carried out, once it has. */
  readonly onMoved: (plan: TransferPlan) => void;
}

type Preview =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading'; readonly plan: TransferPlan | null }
  | { readonly phase: 'ready'; readonly plan: TransferPlan }
  | { readonly phase: 'failed'; readonly message: string };

export function MoveToTeamModal({ open, issueIds, onClose, onMoved }: MoveToTeamModalProps) {
  const engine = useEngine();
  const [teamId, setTeamId] = useState<UUID | ''>('');
  const [overrides, setOverrides] = useState<Readonly<Record<string, UUID>>>({});
  const [preview, setPreview] = useState<Preview>({ phase: 'idle' });
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const teamRef = useRef<HTMLSelectElement>(null);
  const blockersRef = useRef<HTMLDivElement>(null);

  const tooMany = issueIds.length > MAX_TRANSFER_ISSUES;

  // Every opening starts clean: a dialogue that reopened on the last selection's team and
  // overrides would preview a move nobody asked for this time.
  useEffect(() => {
    if (!open) return;
    setTeamId('');
    setOverrides({});
    setPreview({ phase: 'idle' });
    setRefusal(null);
    setBusy(false);
  }, [open]);

  const targets = useLiveQuery(
    (store) => transferTargets(store, issueIds),
    ['issue', 'team'],
    [issueIds],
  );

  const targetStates = useLiveQuery(
    (store): TransferRef[] => {
      if (teamId === '') return [];
      return [...store.workflowStateIdsFor(teamId)]
        .flatMap((id) => {
          const state = store.get('workflowState', id);
          // Duplicate is the system's to assign, never a destination somebody picks.
          if (state === undefined || state.archivedAt !== undefined || state.isSystem) return [];
          return [state];
        })
        .sort((a, b) => {
          const byCategory = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
          if (byCategory !== 0) return byCategory;
          return a.position < b.position ? -1 : a.position > b.position ? 1 : 0;
        })
        .map((state) => ({ id: state.id, name: state.name }));
    },
    ['workflowState'],
    [teamId],
  );

  // Re-planned on every change of team or override. The server is the only party that knows
  // the target team's next number and how each status maps, so the preview is always its
  // answer to the exact request the confirm button would send — never a local guess at it.
  useEffect(() => {
    if (!open || teamId === '' || tooMany) return;
    const controller = new AbortController();
    setPreview((current) => ({
      phase: 'loading',
      plan: current.phase === 'ready' || current.phase === 'loading' ? current.plan : null,
    }));
    previewTransfer(
      { issueIds, targetTeamId: teamId, stateOverrides: overrides },
      controller.signal,
    )
      .then((plan) => setPreview({ phase: 'ready', plan }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPreview({
          phase: 'failed',
          message: error instanceof ApiError ? error.message : 'The move could not be previewed.',
        });
      });
    return () => controller.abort();
  }, [open, teamId, overrides, issueIds, tooMany]);

  const plan = preview.phase === 'ready' || preview.phase === 'loading' ? preview.plan : null;
  const sources = useMemo(() => sourceStates(plan), [plan]);
  const count = issueIds.length;
  const title = count === 1 ? 'Move issue to team' : `Move ${String(count)} issues to team`;

  /*
   * The primary button is never disabled, and refuses out loud instead.
   *
   * A greyed-out "Move" says no without saying why, and the why — a blocker the server named,
   * or no team chosen yet — is exactly what the person needs to act on. So the button stays
   * live and a press that cannot proceed says what is in the way, beside the button, and moves
   * focus to it. The same rule CreateWorkspace's submit follows.
   */
  const confirm = () => {
    if (busy) return;
    if (tooMany) {
      setRefusal(
        `A move takes at most ${String(MAX_TRANSFER_ISSUES)} issues at once. Narrow the selection and try again.`,
      );
      return;
    }
    if (teamId === '') {
      setRefusal('Choose the team to move to first.');
      teamRef.current?.focus();
      return;
    }
    if (plan === null || preview.phase !== 'ready') {
      setRefusal('The preview is still loading — the move goes ahead once it is in.');
      return;
    }
    if (plan.blockers.length > 0) {
      setRefusal('Nothing has been moved. Resolve what is listed above first.');
      blockersRef.current?.focus();
      return;
    }
    setRefusal(null);
    setBusy(true);
    transferIssues(engine, { issueIds, targetTeamId: teamId, stateOverrides: overrides })
      .then((moved) => {
        setBusy(false);
        onMoved(moved);
      })
      .catch((error: unknown) => {
        setBusy(false);
        setRefusal(error instanceof ApiError ? error.message : 'The issues could not be moved.');
      });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description="Each issue gets the new team’s next identifier. Old links keep working."
      size="lg"
      initialFocus={teamRef}
      footer={
        <>
          {refusal === null ? null : (
            <p className={styles.refusal} role="alert">
              {refusal}
            </p>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={confirm}>
            {count === 1 ? 'Move issue' : `Move ${String(count)} issues`}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        <Select
          ref={teamRef}
          label="Team"
          value={teamId}
          onChange={(event) => {
            setTeamId(event.target.value as UUID | '');
            // Overrides name the previous team's states, and would be refused by the next.
            setOverrides({});
            setRefusal(null);
          }}
        >
          <option value="" disabled>
            Choose a team…
          </option>
          {targets.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </Select>

        {tooMany ? (
          <p className={styles.notice}>
            {`A move takes at most ${String(MAX_TRANSFER_ISSUES)} issues at once, and this selection has ${String(count)}.`}
          </p>
        ) : null}

        {preview.phase === 'failed' ? (
          <p className={styles.notice} role="status">
            {preview.message}
          </p>
        ) : null}

        {plan === null ? null : (
          <>
            {plan.blockers.length === 0 ? null : (
              <div
                ref={blockersRef}
                className={styles.blockers}
                tabIndex={-1}
                role="group"
                aria-label="Blockers"
              >
                <p className={styles.blockersTitle}>This move can’t go ahead</p>
                <ul className={styles.list}>
                  {plan.blockers.map((blocker) => (
                    <li key={blocker}>{blocker}</li>
                  ))}
                </ul>
              </div>
            )}

            {sources.length === 0 || targetStates.length === 0 ? null : (
              <fieldset className={styles.mapping}>
                <legend className={styles.legend}>Statuses</legend>
                {sources.map((source) => (
                  <div key={source.from.id} className={styles.mappingRow}>
                    <span className={styles.mappingFrom}>{source.from.name}</span>
                    <span className={styles.arrow} aria-hidden="true">
                      →
                    </span>
                    <Select
                      label={`Status for issues in ${source.from.name}`}
                      hideLabel
                      value={overrides[source.from.id] ?? source.to.id}
                      onChange={(event) => {
                        const to = event.target.value as UUID;
                        setOverrides((current) => ({ ...current, [source.from.id]: to }));
                        setRefusal(null);
                      }}
                    >
                      {targetStates.map((state) => (
                        <option key={state.id} value={state.id}>
                          {state.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                ))}
              </fieldset>
            )}

            <table className={styles.table} aria-busy={preview.phase === 'loading'}>
              <thead>
                <tr>
                  <th scope="col">Issue</th>
                  <th scope="col">Status</th>
                  <th scope="col">Labels</th>
                  <th scope="col">Also changes</th>
                </tr>
              </thead>
              <tbody>
                {plan.items.map((item) => (
                  <tr key={item.issueId}>
                    <td className={styles.identifiers}>
                      {item.oldIdentifier} → {item.newIdentifier}
                    </td>
                    <td>
                      {item.fromState.id === item.toState.id
                        ? item.toState.name
                        : `${item.fromState.name} → ${item.toState.name}`}
                    </td>
                    <td>{labelSummary(item, plan)}</td>
                    <td>
                      <ItemNotes item={item} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </Modal>
  );
}

function ItemNotes({ item }: { readonly item: TransferItem }) {
  const notes = [
    ...(item.clearedCycle ? ['Leaves its cycle'] : []),
    ...(item.clearedAssignee ? ['Unassigned'] : []),
    ...item.warnings,
  ];
  if (notes.length === 0) return <span className={styles.quiet}>Nothing else</span>;
  return (
    <ul className={styles.list}>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}

/** What happens to the issue's team labels, in a phrase. Workspace labels never change. */
function labelSummary(item: TransferItem, plan: TransferPlan): string {
  // The plan names each label once; the item only points at them by id.
  const moves = new Map(plan.labelMoves.map((move) => [move.from.id, move]));
  const dropped = new Map(plan.droppedLabels.map((label) => [label.id, label]));
  const parts = [
    ...item.mappedLabelIds.flatMap((id) => {
      const move = moves.get(id);
      if (move === undefined) return [];
      return [
        move.from.name === move.to.name ? move.to.name : `${move.from.name} → ${move.to.name}`,
      ];
    }),
    ...item.droppedLabelIds.flatMap((id) => {
      const label = dropped.get(id);
      return label === undefined ? [] : [`drops ${label.name}`];
    }),
  ];
  return parts.length === 0 ? 'Unchanged' : parts.join(', ');
}

/**
 * One row per status the selection is currently in, with the target the server chose for it.
 *
 * The override is per source status rather than per issue because that is what `stateMap`
 * expresses, and it is the decision people actually make: "everything In Review goes to QA",
 * not forty separate choices.
 */
function sourceStates(
  plan: TransferPlan | null,
): readonly { readonly from: TransferRef; readonly to: TransferRef }[] {
  if (plan === null) return [];
  const seen = new Map<string, { from: TransferRef; to: TransferRef }>();
  for (const item of plan.items) {
    if (!seen.has(item.fromState.id)) {
      seen.set(item.fromState.id, { from: item.fromState, to: item.toState });
    }
  }
  return [...seen.values()];
}
