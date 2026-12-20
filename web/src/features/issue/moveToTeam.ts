/**
 * Moving issues to another team: the preview the dialogue draws and the write it confirms.
 *
 * A move is not a property edit. The issue gets a new identifier, its status has to be
 * re-expressed in the target team's workflow, team labels are swapped or dropped and a cycle
 * is left behind — so the server plans it (`issueTransferPreview`) and then performs the same
 * plan atomically (`transferIssues`). Nothing here predicts any of that locally: the client
 * cannot know the target team's next number, and a guess shown in a confirmation dialogue is
 * a promise the write may not keep.
 */

import type { Store, UUID } from '~/store';
import { gql } from '~/sync/api';
import type { SyncEngine } from '~/sync/engine';

/**
 * The most issues one move takes, matching `maxBulkIssues` on the server.
 *
 * The transfer holds the workspace version lock for one transaction, like a bulk edit, so the
 * same ceiling applies for the same reason. Unlike a bulk edit it is not chunked: a move is
 * all-or-nothing by design, and splitting it would make half a selection land in the new team
 * and half stay behind when the second chunk is refused.
 */
export const MAX_TRANSFER_ISSUES = 500;

export const TRANSFER_PLAN_FIELDS = /* GraphQL */ `
  fragment IssueTransferPlanFields on IssueTransferPlan {
    targetTeamId
    blockers
    labelMoves {
      from {
        id
        name
      }
      to {
        id
        name
      }
    }
    droppedLabels {
      id
      name
    }
    items {
      issueId
      oldIdentifier
      newIdentifier
      fromState {
        id
        name
      }
      toState {
        id
        name
      }
      mappedLabelIds
      droppedLabelIds
      clearedCycle
      clearedAssignee
      warnings
    }
  }
`;

export const ISSUE_TRANSFER_PREVIEW = /* GraphQL */ `
  ${TRANSFER_PLAN_FIELDS}
  query IssueTransferPreview($input: IssueTransferInput!) {
    issueTransferPreview(input: $input) {
      ...IssueTransferPlanFields
    }
  }
`;

export const TRANSFER_ISSUES = /* GraphQL */ `
  ${TRANSFER_PLAN_FIELDS}
  mutation TransferIssues($input: IssueTransferInput!, $clientId: UUID!, $opId: UUID!) {
    transferIssues(input: $input, clientId: $clientId, opId: $opId) {
      version
      plan {
        ...IssueTransferPlanFields
      }
    }
  }
`;

export interface TransferRef {
  readonly id: UUID;
  readonly name: string;
}

export interface TransferItem {
  readonly issueId: UUID;
  readonly oldIdentifier: string;
  readonly newIdentifier: string;
  readonly fromState: TransferRef;
  readonly toState: TransferRef;
  /** Source label ids replaced; the replacement is in the plan's `labelMoves`. */
  readonly mappedLabelIds: readonly UUID[];
  /** Source label ids lost; named in the plan's `droppedLabels`. */
  readonly droppedLabelIds: readonly UUID[];
  readonly clearedCycle: boolean;
  readonly clearedAssignee: boolean;
  readonly warnings: readonly string[];
}

export interface TransferPlan {
  readonly targetTeamId: UUID;
  readonly blockers: readonly string[];
  readonly labelMoves: readonly { readonly from: TransferRef; readonly to: TransferRef }[];
  readonly droppedLabels: readonly TransferRef[];
  readonly items: readonly TransferItem[];
}

export interface TransferRequest {
  readonly issueIds: readonly UUID[];
  readonly targetTeamId: UUID;
  /** Source state id → target state id, for the states the person chose themselves. */
  readonly stateOverrides?: Readonly<Record<string, UUID>> | undefined;
}

/** The request as the schema spells it. Overrides left empty are omitted, not sent as `[]`. */
export function transferInput(request: TransferRequest): Record<string, unknown> {
  const stateMap = Object.entries(request.stateOverrides ?? {}).map(([fromStateId, toStateId]) => ({
    fromStateId,
    toStateId,
  }));
  return {
    issueIds: [...request.issueIds],
    targetTeamId: request.targetTeamId,
    ...(stateMap.length === 0 ? {} : { stateMap }),
  };
}

/** Asks the server what the move would do. Writes nothing. */
export async function previewTransfer(
  request: TransferRequest,
  signal?: AbortSignal,
): Promise<TransferPlan> {
  const data = await gql<{ issueTransferPreview: TransferPlan }>(
    ISSUE_TRANSFER_PREVIEW,
    { input: transferInput(request) },
    signal === undefined ? {} : { signal },
  );
  return data.issueTransferPreview;
}

/**
 * Performs the move.
 *
 * No optimistic patch, deliberately. The new identifier, the remapped status and the swapped
 * labels are all the server's to decide, and rendering a guess would mean rendering the issue
 * in the wrong team for the length of the round trip if the guess were wrong. The sync stream
 * revokes the rows from the old team's scope and upserts them into the new one, so the replica
 * catches up on its own once the version lands.
 */
export async function transferIssues(
  engine: SyncEngine,
  request: TransferRequest,
): Promise<TransferPlan> {
  const data = await engine.mutate<{ transferIssues: { version: number; plan: TransferPlan } }>({
    mutation: TRANSFER_ISSUES,
    variables: { input: transferInput(request) },
  });
  return data.transferIssues.plan;
}

/**
 * The teams a selection can be moved to.
 *
 * The issues' own team is left out only when every issue shares it: moving a mixed selection
 * into one of the teams it already spans is a real request — the issues already there are
 * reported by the server as staying put — while offering a lone team its own name is not.
 */
export function transferTargets(store: Store, issueIds: readonly UUID[]): TransferRef[] {
  const teamIds = new Set<UUID>();
  for (const id of issueIds) {
    const issue = store.get('issue', id);
    if (issue !== undefined) teamIds.add(issue.teamId);
  }
  const only = teamIds.size === 1 ? [...teamIds][0] : undefined;
  return [...store.teams.values()]
    .filter(
      (team) => team.archivedAt === undefined && team.retiredAt === undefined && team.id !== only,
    )
    .map((team) => ({ id: team.id, name: team.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whether the current route is one of the moved issues, and where it lives now.
 *
 * Compared case-insensitively because `/issue/eng-12` resolves just as `/issue/ENG-12` does,
 * and a person who typed the lower-case form should not be left on the old identifier.
 */
export function relocatedPath(pathname: string, plan: TransferPlan): string | null {
  const match = /^\/issue\/([^/]+)/.exec(pathname);
  if (match === null) return null;
  const current = decodeURIComponent(match[1] ?? '').toUpperCase();
  const moved = plan.items.find((item) => item.oldIdentifier.toUpperCase() === current);
  if (moved === undefined || moved.newIdentifier === moved.oldIdentifier) return null;
  return `/issue/${moved.newIdentifier}${pathname.slice(match[0].length)}`;
}
