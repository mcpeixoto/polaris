/**
 * "Move to team…": the dialogue draws the server's plan, refuses a move the plan blocks, sends
 * the status overrides it was given, and only then moves anything.
 *
 * The preview is mocked at the network edge rather than in the module, so what is asserted is
 * the request the dialogue would really send — the `stateMap` in particular, which is the one
 * thing the person adds to the server's plan.
 */

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EngineProvider } from '~/app/context';
import { KeymapProvider } from '~/app/keymap';
import { Store, type Change, type Entity, type UUID } from '~/store';
import { gql } from '~/sync/api';
import type { SyncEngine } from '~/sync/engine';

import { relocatedPath, transferTargets, type TransferPlan } from './moveToTeam';
import { MoveToTeamModal } from './MoveToTeamModal';

vi.mock('~/sync/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/sync/api')>();
  return { ...actual, gql: vi.fn() };
});

const preview = vi.mocked(gql);

const WORKSPACE = '01900000-0000-7000-8000-000000000001';
const MI = '01900000-0000-7000-8000-0000000000a1';
const ENG = '01900000-0000-7000-8000-0000000000b1';
const MI_TODO = '01900000-0000-7000-8000-0000000000a2';
const MI_REVIEW = '01900000-0000-7000-8000-0000000000a3';
const ENG_TODO = '01900000-0000-7000-8000-0000000000b2';
const ENG_QA = '01900000-0000-7000-8000-0000000000b3';
const ISSUE_A = '01900000-0000-7000-8000-0000000000c1';
const ISSUE_B = '01900000-0000-7000-8000-0000000000c2';
const AT = '2026-01-01T00:00:00.000Z';

function team(id: string, key: string, name: string): Entity {
  return {
    id,
    workspaceId: WORKSPACE,
    key,
    name,
    timezone: 'Europe/Lisbon',
    private: false,
    estimateScale: 'none',
    estimateAllowZero: false,
    estimateExtended: false,
    cyclesEnabled: false,
    cycleDurationWeeks: 1,
    cycleCooldownWeeks: 0,
    cycleStartDay: 'monday',
    cycleUpcomingCount: 2,
    cycleAutoAddStarted: false,
    cycleAutoAddCompleted: false,
    triageEnabled: false,
    triageRequirePriority: false,
    autoCloseDays: 0,
    autoArchiveDays: 0,
    autoCloseParent: false,
    autoCloseChildren: false,
    createdAt: AT,
    updatedAt: AT,
  } as Entity;
}

function state(id: string, teamId: string, name: string, position: string): Entity {
  return {
    id,
    workspaceId: WORKSPACE,
    teamId,
    name,
    color: 'var(--text-secondary)',
    category: 'unstarted',
    position,
    isDefault: position === 'a',
    isSystem: false,
    createdAt: AT,
    updatedAt: AT,
  } as Entity;
}

function issue(id: string, number: number, stateId: string): Entity {
  return {
    id,
    workspaceId: WORKSPACE,
    teamId: MI,
    number,
    identifier: `MI-${String(number)}`,
    title: `Issue ${String(number)}`,
    description: '',
    stateId,
    priority: 0,
    sortOrder: number,
    creatorId: undefined,
    createdAt: AT,
    updatedAt: AT,
  } as unknown as Entity;
}

function seeded(): Store {
  const store = new Store(WORKSPACE);
  const rows: [string, Entity][] = [
    ['team', team(MI, 'MI', 'Mission')],
    ['team', team(ENG, 'ENG', 'Engineering')],
    ['workflowState', state(MI_TODO, MI, 'Todo', 'a')],
    ['workflowState', state(MI_REVIEW, MI, 'In Review', 'b')],
    ['workflowState', state(ENG_TODO, ENG, 'Todo', 'a')],
    ['workflowState', state(ENG_QA, ENG, 'QA', 'b')],
    ['issue', issue(ISSUE_A, 12, MI_TODO)],
    ['issue', issue(ISSUE_B, 13, MI_REVIEW)],
  ];
  store.applyChanges(
    rows.map(([type, payload], index) => ({
      v: index + 1,
      type,
      id: (payload as { id: string }).id,
      op: 'upsert' as const,
      actor: { type: 'system' as const },
      payload,
    })) as Change[],
  );
  return store;
}

function planFor(options: { blockers?: string[]; reviewTo?: { id: string; name: string } } = {}) {
  const reviewTo = options.reviewTo ?? { id: ENG_TODO, name: 'Todo' };
  return {
    targetTeamId: ENG,
    blockers: options.blockers ?? [],
    labelMoves: [{ from: { id: 'l1', name: 'Bug' }, to: { id: 'l2', name: 'Bug' } }],
    droppedLabels: [{ id: 'l3', name: 'Mission-only' }],
    items: [
      {
        issueId: ISSUE_A,
        oldIdentifier: 'MI-12',
        newIdentifier: 'ENG-40',
        fromState: { id: MI_TODO, name: 'Todo' },
        toState: { id: ENG_TODO, name: 'Todo' },
        mappedLabelIds: ['l1'],
        droppedLabelIds: ['l3'],
        clearedCycle: true,
        clearedAssignee: false,
        warnings: [],
      },
      {
        issueId: ISSUE_B,
        oldIdentifier: 'MI-13',
        newIdentifier: 'ENG-41',
        fromState: { id: MI_REVIEW, name: 'In Review' },
        toState: reviewTo,
        mappedLabelIds: [],
        droppedLabelIds: [],
        clearedCycle: false,
        clearedAssignee: true,
        warnings: ['Its sub-issues stay in Mission'],
      },
    ],
  } satisfies TransferPlan as TransferPlan;
}

function renderModal() {
  const store = seeded();
  const mutate = vi.fn((_input: unknown) =>
    Promise.resolve({ transferIssues: { version: 9, plan: planFor() } }),
  );
  const engine = { store, mutate } as unknown as SyncEngine;
  const onMoved = vi.fn();
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <KeymapProvider>
        <EngineProvider engine={engine} status={{ phase: 'idle' }}>
          <MoveToTeamModal
            open
            issueIds={[ISSUE_A as UUID, ISSUE_B as UUID]}
            onClose={onClose}
            onMoved={onMoved}
          />
        </EngineProvider>
      </KeymapProvider>
    </MemoryRouter>,
  );
  return { user: userEvent.setup(), mutate, onMoved, store };
}

/** The `input` of the n-th preview request. */
function previewInput(call: number): Record<string, unknown> {
  const variables = preview.mock.calls[call]?.[1] as { input: Record<string, unknown> };
  return variables.input;
}

beforeEach(() => {
  preview.mockReset();
});

afterEach(cleanup);

describe('MoveToTeamModal', () => {
  it('offers every team but the one the issues already share', () => {
    renderModal();
    const select = screen.getByRole('combobox', { name: 'Team' });
    const names = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(names).toEqual(['Choose a team…', 'Engineering']);
  });

  it('draws the server’s plan once a team is chosen', async () => {
    preview.mockResolvedValue({ issueTransferPreview: planFor() });
    const { user } = renderModal();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Team' }), ENG);

    expect(await screen.findByText('MI-12 → ENG-40')).toBeTruthy();
    expect(screen.getByText('MI-13 → ENG-41')).toBeTruthy();
    expect(screen.getByText('In Review → Todo')).toBeTruthy();
    expect(screen.getByText('Bug, drops Mission-only')).toBeTruthy();
    expect(screen.getByText('Leaves its cycle')).toBeTruthy();
    expect(screen.getByText('Unassigned')).toBeTruthy();
    expect(screen.getByText('Its sub-issues stay in Mission')).toBeTruthy();
    expect(previewInput(0)).toEqual({ issueIds: [ISSUE_A, ISSUE_B], targetTeamId: ENG });
  });

  it('refuses to move when the plan has blockers, and says why', async () => {
    preview.mockResolvedValue({
      issueTransferPreview: planFor({ blockers: ['MI-12 is archived'] }),
    });
    const { user, mutate } = renderModal();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Team' }), ENG);
    expect(await screen.findByText('MI-12 is archived')).toBeTruthy();

    const move = screen.getByRole('button', { name: 'Move 2 issues' });
    // Never silently disabled: the press is what earns the explanation.
    expect((move as HTMLButtonElement).disabled).toBe(false);
    await user.click(move);

    expect(screen.getByRole('alert').textContent).toMatch(/Nothing has been moved/);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('refuses before a team is chosen rather than sending an empty move', async () => {
    const { user, mutate } = renderModal();
    await user.click(screen.getByRole('button', { name: 'Move 2 issues' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose the team to move to first.');
    expect(mutate).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it('sends a status override as stateMap, to the preview and to the move', async () => {
    preview.mockImplementation((_query, variables) => {
      const input = (variables as { input: { stateMap?: unknown } }).input;
      return Promise.resolve({
        issueTransferPreview: planFor(
          input.stateMap === undefined ? {} : { reviewTo: { id: ENG_QA, name: 'QA' } },
        ),
      });
    });
    const { user, mutate, onMoved } = renderModal();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Team' }), ENG);
    const override = await screen.findByRole('combobox', {
      name: 'Status for issues in In Review',
    });
    await user.selectOptions(override, ENG_QA);

    await waitFor(() => expect(screen.getByText('In Review → QA')).toBeTruthy());
    expect(previewInput(preview.mock.calls.length - 1)).toEqual({
      issueIds: [ISSUE_A, ISSUE_B],
      targetTeamId: ENG,
      stateMap: [{ fromStateId: MI_REVIEW, toStateId: ENG_QA }],
    });

    await user.click(screen.getByRole('button', { name: 'Move 2 issues' }));

    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
    expect(mutate).toHaveBeenCalledTimes(1);
    const sent = mutate.mock.calls[0]?.[0] as { variables: { input: unknown } };
    expect(sent.variables.input).toEqual({
      issueIds: [ISSUE_A, ISSUE_B],
      targetTeamId: ENG,
      stateMap: [{ fromStateId: MI_REVIEW, toStateId: ENG_QA }],
    });
  });

  it('moves with the server’s own mapping when nothing was overridden', async () => {
    preview.mockResolvedValue({ issueTransferPreview: planFor() });
    const { user, mutate, onMoved } = renderModal();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Team' }), ENG);
    await screen.findByText('MI-12 → ENG-40');
    await user.click(screen.getByRole('button', { name: 'Move 2 issues' }));

    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
    const sent = mutate.mock.calls[0]?.[0] as { variables: { input: unknown } };
    expect(sent.variables.input).toEqual({ issueIds: [ISSUE_A, ISSUE_B], targetTeamId: ENG });
  });
});

describe('moving helpers', () => {
  it('finds the route of a moved issue at its new identifier', () => {
    expect(relocatedPath('/issue/MI-12', planFor())).toBe('/issue/ENG-40');
    expect(relocatedPath('/issue/mi-13/comments', planFor())).toBe('/issue/ENG-41/comments');
    expect(relocatedPath('/issue/MI-99', planFor())).toBeNull();
    expect(relocatedPath('/team/MI', planFor())).toBeNull();
  });

  it('keeps every team on offer for a selection that spans teams', () => {
    const store = seeded();
    expect(transferTargets(store, [ISSUE_A as UUID]).map((t) => t.name)).toEqual(['Engineering']);
    // An issue the replica does not hold contributes no team, so it cannot hide one.
    expect(transferTargets(store, []).map((t) => t.name)).toEqual(['Engineering', 'Mission']);
  });
});
