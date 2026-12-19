import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Switching workspace lands on `/`.
 *
 * The router kept whatever address the previous workspace was showing — `/team/ENG/active`,
 * an issue — and the next workspace almost never has it, so every switch opened on "Nothing
 * in this workspace answers to…". A switch now replaces the address with `/`, or with the
 * path the caller asked for.
 */

let current = 'w1';
const restore = vi.fn();
const listWorkspaces = vi.fn();
const start = vi.fn(() => Promise.resolve());
const dropDatabase = vi.fn(() => Promise.resolve());
const dropStaleDatabases = vi.fn(() => Promise.resolve());

vi.mock('~/sync/api', () => ({
  auth: {
    restore: (...args: unknown[]) => restore(...args),
    listWorkspaces: (...args: unknown[]) => listWorkspaces(...args),
    devSession: () => Promise.resolve(null),
  },
  currentWorkspace: () => current,
  isSignedIn: () => true,
  onAuthLost: () => () => undefined,
  sessionMayExist: () => true,
  setWorkspace: (id: string) => {
    current = id;
  },
}));

vi.mock('~/sync/endpoint', () => ({
  pageNeedsNoSession: () => false,
  shouldAttemptDevSession: () => false,
}));

vi.mock('~/sync/engine', () => ({
  SyncEngine: class {
    start = start;
    stop = () => undefined;
  },
}));

vi.mock('~/store', async () => {
  const actual = await vi.importActual<typeof import('~/store')>('~/store');
  return {
    ...actual,
    dropDatabase: (...args: unknown[]) => dropDatabase(...(args as [])),
    dropStaleDatabases: (...args: unknown[]) => dropStaleDatabases(...(args as [])),
  };
});

vi.mock('~/hooks/useViewer', () => ({ prefetchViewerId: () => undefined }));

vi.mock('./context', () => ({
  EngineProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const { Boot, rememberWorkspace, useWorkspaceSession } = await import('./Boot');

const AT = '2026-01-01T00:00:00.000Z';
const ACME = { id: 'w1', name: 'Acme', urlKey: 'acme', plan: 'free', createdAt: AT, updatedAt: AT };
const OTHER = {
  id: 'w2',
  name: 'Other',
  urlKey: 'other',
  plan: 'free',
  createdAt: AT,
  updatedAt: AT,
};

let session: ReturnType<typeof useWorkspaceSession> | null = null;

function Probe() {
  session = useWorkspaceSession();
  const { pathname } = useLocation();
  return <p>at {pathname}</p>;
}

function renderBoot(at: string) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Boot
        renderSignedOut={() => <p>Sign in</p>}
        renderNoWorkspace={() => <p>Create a workspace</p>}
      >
        <Routes>
          <Route path="*" element={<Probe />} />
        </Routes>
      </Boot>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  current = 'w1';
  session = null;
  restore.mockReset().mockResolvedValue({ kind: 'session' });
  listWorkspaces.mockReset().mockResolvedValue([ACME, OTHER]);
  rememberWorkspace(ACME.id, ACME);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('switching workspace', () => {
  it('replaces the previous workspace’s address with /', async () => {
    renderBoot('/team/ENG/active');
    await screen.findByText('at /team/ENG/active');
    await act(async () => {
      await session?.switchTo(OTHER.id);
    });
    await waitFor(() => expect(screen.getByText('at /')).toBeTruthy());
    expect(current).toBe(OTHER.id);
  });

  it('lands where the caller asked when it names a path', async () => {
    renderBoot('/issue/ENG-1');
    await screen.findByText('at /issue/ENG-1');
    await act(async () => {
      await session?.switchTo(OTHER.id, { path: '/issue/OPS-7' });
    });
    await waitFor(() => expect(screen.getByText('at /issue/OPS-7')).toBeTruthy());
  });
});
