import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';

/**
 * A link opened in the wrong workspace. The not-found screens ask which of the account's
 * workspaces has the identifier and offer to switch there, keeping the address.
 */

const switchTo = vi.fn();
const resolveIdentifier = vi.fn();
let workspaces = [
  { id: 'w1', name: 'MI', urlKey: 'mi' },
  { id: 'w2', name: 'Claude', urlKey: 'claude' },
];

vi.mock('./Boot', () => ({
  useWorkspaceSession: () => ({ workspaces, currentId: 'w1', switchTo }),
  useOptionalWorkspaceSession: () => ({ workspaces, currentId: 'w1', switchTo }),
}));

vi.mock('~/sync/api', () => ({
  auth: { resolveIdentifier: (id: string) => resolveIdentifier(id) },
}));

const { ElsewhereActions, elsewhereSentence, useElsewhere } = await import('./Elsewhere');

function Screen({ identifier, active = true }: { identifier: string; active?: boolean }) {
  const hits = useElsewhere(identifier, active);
  if (hits.length === 0) return <p>No such issue</p>;
  return (
    <div>
      <p>{elsewhereSentence(identifier, hits)}</p>
      <ElsewhereActions hits={hits} />
    </div>
  );
}

function renderAt(path: string, identifier: string, active = true) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Screen identifier={identifier} active={active} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  switchTo.mockReset();
  resolveIdentifier.mockReset();
  workspaces = [
    { id: 'w1', name: 'MI', urlKey: 'mi' },
    { id: 'w2', name: 'Claude', urlKey: 'claude' },
  ];
});

describe('an identifier that lives in another workspace', () => {
  it('names the workspace and switches there keeping the address', async () => {
    resolveIdentifier.mockResolvedValue([
      { workspaceId: 'w2', workspaceName: 'Claude', urlKey: 'claude', kind: 'issue' },
    ]);
    const user = userEvent.setup();
    renderAt('/issue/CLA-4?tab=activity', 'CLA-4');

    expect(
      await screen.findByText('CLA-4 is not in this workspace. It is in Claude.'),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open in Claude' }));
    expect(switchTo).toHaveBeenCalledWith('w2', { path: '/issue/CLA-4?tab=activity' });
  });

  it('leaves out the workspace already open', async () => {
    resolveIdentifier.mockResolvedValue([
      { workspaceId: 'w1', workspaceName: 'MI', urlKey: 'mi', kind: 'issue' },
    ]);
    renderAt('/issue/MI-1', 'MI-1');
    await waitFor(() => expect(resolveIdentifier).toHaveBeenCalled());
    expect(screen.getByText('No such issue')).toBeTruthy();
  });

  it('does not ask with one workspace, or before the screen has decided it is missing', () => {
    workspaces = [{ id: 'w1', name: 'MI', urlKey: 'mi' }];
    renderAt('/issue/MI-1', 'MI-1');
    workspaces = [
      { id: 'w1', name: 'MI', urlKey: 'mi' },
      { id: 'w2', name: 'Claude', urlKey: 'claude' },
    ];
    renderAt('/issue/MI-2', 'MI-2', false);
    expect(resolveIdentifier).not.toHaveBeenCalled();
  });

  it('keeps the plain not-found when the lookup fails', async () => {
    resolveIdentifier.mockRejectedValue(new Error('offline'));
    renderAt('/issue/CLA-4', 'CLA-4');
    await waitFor(() => expect(resolveIdentifier).toHaveBeenCalled());
    expect(screen.getByText('No such issue')).toBeTruthy();
  });
});
