/**
 * Getting between workspaces and teams without the mouse.
 *
 * Browsers keep ⌘1…⌘9 for their own tabs, so workspaces answer to Ctrl+N and Alt+N and teams
 * to the `G` sequence; `O` `W` must still switch when the sidebar is not there to anchor its
 * menu. See `switchActions.ts`.
 */

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useParams } from 'react-router';

import { Store, type Change, type Entity } from '~/store';
import type { SyncEngine } from '~/sync/engine';

import { AppShell } from './AppShell';
import { EngineProvider } from './context';
import { KeymapProvider } from './keymap';

const WORKSPACE = '01900000-0000-7000-8000-000000000001';
const VIEWER = '01900000-0000-7000-8000-000000000002';
const TEAM = '01900000-0000-7000-8000-000000000004';
const AT = '2026-01-01T00:00:00.000Z';

let role: 'admin' | 'member' | 'guest' = 'admin';

const OTHER_WORKSPACE = '01900000-0000-7000-8000-0000000000aa';
const SECOND_TEAM = '01900000-0000-7000-8000-000000000005';
const switchTo = vi.fn();

vi.mock('./Boot', () => ({
  useWorkspaceSession: () => ({
    workspaces: [
      {
        id: WORKSPACE,
        name: 'Polaris',
        urlKey: 'polaris',
        plan: 'free',
        createdAt: AT,
        updatedAt: AT,
      },
      {
        id: OTHER_WORKSPACE,
        name: 'Claude',
        urlKey: 'claude',
        plan: 'free',
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    currentId: WORKSPACE,
    switchTo,
  }),
}));

vi.mock('~/hooks/useViewer', () => ({
  useViewerId: () => VIEWER,
  useViewer: () => null,
  useViewerRole: () => role,
}));

const stored = new Map<string, string>();

beforeEach(() => {
  role = 'admin';
  switchTo.mockReset();
  stored.clear();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
      clear: () => stored.clear(),
    },
  });
});

afterEach(() => {
  stored.clear();
  vi.useRealTimers();
});

function team(overrides: Record<string, unknown> = {}): [string, Entity] {
  return [
    'team',
    {
      id: TEAM,
      workspaceId: WORKSPACE,
      key: 'ENG',
      name: 'Engineering',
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
      ...overrides,
    } as unknown as Entity,
  ];
}

function seeded(
  extra: readonly [string, Entity][] = [],
  workspaceOverrides: Record<string, unknown> = {},
): Store {
  const store = new Store(WORKSPACE);
  const rows: [string, Entity][] = [
    [
      'workspace',
      {
        id: WORKSPACE,
        name: 'Polaris',
        urlKey: 'polaris',
        plan: 'free',
        pulseEnabled: true,
        customerRequestsEnabled: true,
        customerRevenueUnit: '',
        customerTiers: [],
        pulseDigestCadence: 'daily',
        projectUpdateReminderIntervalDays: 7,
        projectUpdateReminderWeekday: 5,
        projectUpdateReminderHour: 9,
        createdAt: AT,
        updatedAt: AT,
        ...workspaceOverrides,
      } as unknown as Entity,
    ],
    ...(extra.some(([type]) => type === 'team') ? [] : [team()]),
    ...extra,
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

function renderShell(store: Store, at = '/') {
  const engine = { store, mutate: vi.fn(), start: vi.fn().mockResolvedValue(undefined) };
  render(
    <MemoryRouter initialEntries={[at]}>
      <KeymapProvider>
        <EngineProvider engine={engine as unknown as SyncEngine} status={{ phase: 'idle' }}>
          <AppShell renderCreateIssue={() => null} renderCreateProject={() => null}>
            <Routes>
              <Route path="/workspaces/new" element={<div>Create workspace screen</div>} />
              <Route path="/team/:key/home" element={<TeamScreen />} />
              <Route path="*" element={<div />} />
            </Routes>
          </AppShell>
        </EngineProvider>
      </KeymapProvider>
    </MemoryRouter>,
  );
}

function TeamScreen() {
  const { key } = useParams();
  return <div>Team {key}</div>;
}

const twoTeams = (): Store =>
  seeded([team(), team({ id: SECOND_TEAM, key: 'OPS', name: 'Operations' })]);

describe('the workspace menu', () => {
  it('lists every workspace with its chord, and offers to create another', async () => {
    const user = userEvent.setup();
    renderShell(seeded());
    await user.click(screen.getByRole('button', { name: 'Workspace menu' }));
    const menu = await screen.findByRole('menu', { name: 'Workspace menu' });
    expect(within(menu).getByText('Workspaces')).toBeTruthy();
    expect(within(menu).getByText('Claude')).toBeTruthy();
    await user.click(within(menu).getByText('Create workspace…'));
    expect(screen.getByText('Create workspace screen')).toBeTruthy();
  });
});

describe('workspace chords', () => {
  it('switches to the second workspace on Ctrl+2', () => {
    renderShell(seeded());
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', ctrlKey: true });
    expect(switchTo).toHaveBeenCalledWith(OTHER_WORKSPACE);
  });

  it('switches on Alt+2 too, even when the layout turns the key into a symbol', () => {
    renderShell(seeded());
    // Option+2 on a Mac types ™; the physical key is what was meant.
    fireEvent.keyDown(window, { key: '™', code: 'Digit2', altKey: true });
    expect(switchTo).toHaveBeenCalledWith(OTHER_WORKSPACE);
  });

  it('does nothing for the workspace already open', () => {
    renderShell(seeded());
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', ctrlKey: true });
    expect(switchTo).not.toHaveBeenCalled();
  });
});

describe('team chords', () => {
  it('goes to the second team on G then 2', async () => {
    renderShell(twoTeams());
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    fireEvent.keyDown(window, { key: '2', code: 'Digit2' });
    await waitFor(() => expect(screen.getByText('Team OPS')).toBeTruthy());
  });
});

describe('O W without a sidebar', () => {
  it('still switches from settings, through the palette', async () => {
    renderShell(seeded(), '/settings');
    fireEvent.keyDown(window, { key: 'o', code: 'KeyO' });
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    const box = await screen.findByRole('combobox');
    expect((box as HTMLInputElement).value).toBe('Switch to ');
    expect(await screen.findByText('Switch to Claude')).toBeTruthy();
  });
});
