import { describe, expect, it } from 'vitest';

import { workspaceNamedByAddress } from './Boot';

/**
 * `?workspace=<url key>` lets a link say which workspace it is for, since the path alone
 * (`/issue/ENG-12`) is the same in every one.
 */
const WORKSPACES = [
  { id: 'w1', urlKey: 'mi' },
  { id: 'w2', urlKey: 'claude' },
];

describe('workspaceNamedByAddress', () => {
  it('picks the workspace whose url key the link names', () => {
    expect(workspaceNamedByAddress(WORKSPACES, '?workspace=claude')).toBe('w2');
  });

  it('accepts the id as well', () => {
    expect(workspaceNamedByAddress(WORKSPACES, '?workspace=w1')).toBe('w1');
  });

  it('ignores a workspace the account is not in, so the link still opens', () => {
    expect(workspaceNamedByAddress(WORKSPACES, '?workspace=elsewhere')).toBeUndefined();
  });

  it('says nothing when the link names none', () => {
    expect(workspaceNamedByAddress(WORKSPACES, '?view=board')).toBeUndefined();
    expect(workspaceNamedByAddress(WORKSPACES, '')).toBeUndefined();
  });
});
