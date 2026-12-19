import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { CreateWorkspace } from './CreateWorkspace';

/**
 * The form now opens from inside a running workspace too, and the caller there has to switch
 * into the workspace it just made — so the id has to come back out, not just the fact.
 */
vi.mock('~/sync/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/sync/api')>();
  return {
    ...actual,
    auth: {
      createWorkspace: vi.fn(async () => ({ Workspace: { id: 'w-new' } })),
    },
  };
});

describe('CreateWorkspace once the server has made it', () => {
  it('hands the new workspace’s id to the caller', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    render(<CreateWorkspace onCreated={onCreated} />);

    await user.type(screen.getByLabelText('Workspace name'), 'Claude');
    await user.type(screen.getByLabelText('Your name'), 'Miguel');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('w-new'));
  });

  it('draws the way back the caller supplies', () => {
    render(<CreateWorkspace onCreated={vi.fn()} footer={<a href="/">Back to Acme</a>} />);
    expect(screen.getByRole('link', { name: 'Back to Acme' })).toBeTruthy();
  });
});
