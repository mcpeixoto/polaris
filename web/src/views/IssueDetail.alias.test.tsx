/**
 * An identifier from before a team move still opens the issue.
 *
 * The replica only knows ENG-7 as ENG-7, so `/issue/MI-3` misses locally after MI-3 moved.
 * The screen has to ask the server — which keeps every identifier an issue has had — and land
 * on the current one, rather than telling somebody holding a perfectly good link that the
 * issue does not exist.
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EngineProvider } from '~/app/context';
import { KeymapProvider } from '~/app/keymap';
import { ISSUE_BY_IDENTIFIER } from '~/features/issue/identifierAlias';
import { Store, type Change, type Entity, type UUID } from '~/store';
import { gql } from '~/sync/api';
import type { SyncEngine } from '~/sync/engine';

import { IssueDetail } from './IssueDetail';

const WORKSPACE = '01900000-0000-7000-8000-000000000001';
const TEAM = '01900000-0000-7000-8000-000000000002';
const TODO = '01900000-0000-7000-8000-000000000003';
const ISSUE = '01900000-0000-7000-8000-000000000004' as UUID;
const VIEWER = '01900000-0000-7000-8000-000000000005' as UUID;
const AT = '2026-01-01T00:00:00.000Z';

vi.mock('~/hooks/useViewer', () => ({
  useViewerId: () => VIEWER,
  useViewer: () => ({ id: VIEWER, displayName: 'Ada', role: 'member' }),
  useViewerRole: () => 'member',
}));

vi.mock('~/sync/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/sync/api')>();
  return { ...actual, gql: vi.fn() };
});

const server = vi.mocked(gql);

afterEach(() => {
  cleanup();
  server.mockReset();
});

function seeded(): Store {
  const store = new Store(WORKSPACE);
  const rows: [string, Entity][] = [
    [
      'team',
      {
        id: TEAM,
        workspaceId: WORKSPACE,
        key: 'ENG',
        name: 'Engineering',
        timezone: 'UTC',
        private: false,
        estimateScale: 'none',
        createdAt: AT,
        updatedAt: AT,
      } as unknown as Entity,
    ],
    [
      'workflowState',
      {
        id: TODO,
        workspaceId: WORKSPACE,
        teamId: TEAM,
        name: 'Todo',
        category: 'unstarted',
        position: 'a',
        isSystem: false,
        createdAt: AT,
        updatedAt: AT,
      } as unknown as Entity,
    ],
    [
      'issue',
      {
        id: ISSUE,
        workspaceId: WORKSPACE,
        teamId: TEAM,
        number: 7,
        title: 'Ship the importer',
        description: '',
        priority: 0,
        stateId: TODO,
        creatorId: VIEWER,
        dueDateSource: 'manual',
        sortOrder: 'a',
        createdAt: AT,
        updatedAt: AT,
      } as unknown as Entity,
    ],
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

/** Where the router ended up, so a replace-navigation is observable. */
function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

function mount(path: string) {
  const engine = {
    store: seeded(),
    mutate: vi.fn(async () => ({})),
    succession: (id: string) => id,
    isProvisional: () => false,
  } as unknown as SyncEngine;
  render(
    <MemoryRouter initialEntries={[path]}>
      <KeymapProvider>
        <EngineProvider engine={engine} status={{ phase: 'idle' }}>
          <Routes>
            <Route path="/issue/:identifier" element={<IssueDetail />} />
          </Routes>
          <Where />
        </EngineProvider>
      </KeymapProvider>
    </MemoryRouter>,
  );
}

describe('an identifier from before a team move', () => {
  it('asks the server and lands on the issue under its current identifier', async () => {
    server.mockImplementation(async (query) =>
      query === ISSUE_BY_IDENTIFIER
        ? { issueByIdentifier: { id: ISSUE, identifier: 'ENG-7' } }
        : { comments: [], issueHistory: [] },
    );
    mount('/issue/MI-3');

    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumbs).getByText('ENG-7')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/issue/ENG-7');
    expect(server).toHaveBeenCalledWith(
      ISSUE_BY_IDENTIFIER,
      { identifier: 'MI-3' },
      expect.anything(),
    );
  });

  it('still says the issue is missing when the server knows no such identifier either', async () => {
    server.mockImplementation(async (query) =>
      query === ISSUE_BY_IDENTIFIER
        ? { issueByIdentifier: null }
        : { comments: [], issueHistory: [] },
    );
    mount('/issue/MI-3');

    expect(await screen.findByText('No such issue')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/issue/MI-3');
  });

  it('does not ask at all when the replica already holds the issue', () => {
    server.mockImplementation(async () => ({ comments: [], issueHistory: [] }));
    mount('/issue/ENG-7');

    expect(server).not.toHaveBeenCalledWith(
      ISSUE_BY_IDENTIFIER,
      expect.anything(),
      expect.anything(),
    );
  });
});
