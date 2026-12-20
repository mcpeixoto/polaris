/**
 * The builder's job is to make four surfaces agree on one menu, so the tests are mostly
 * about what it *refuses* to draw: a key cap the caller did not claim, a destructive item
 * nobody asked for, an enabled property on a row this client cannot write.
 */

import { describe, expect, it, vi } from 'vitest';

import type { MenuItem, MenuNode, MenuSubmenu } from '~/components';

import { issueRowMenuItems, type IssueRowMenuTarget } from './rowMenu';

const ONE: IssueRowMenuTarget = {
  count: 1,
  editable: true,
  canSetStatus: true,
  identifier: 'ENG-402',
  estimates: true,
  cycles: true,
};

function items(nodes: readonly MenuNode[]): MenuItem[] {
  return nodes.filter((node): node is MenuItem => node.kind === undefined);
}

function byId(nodes: readonly MenuNode[], id: string): MenuItem | undefined {
  return items(nodes).find((item) => item.id === id);
}

function propertyIds(nodes: readonly MenuNode[]): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'separator') break;
    if (node.kind === undefined) ids.push(node.id);
  }
  return ids;
}

describe('issueRowMenuItems', () => {
  it('offers the properties in Linear density order with icons', () => {
    const nodes = issueRowMenuItems(ONE, { pick: vi.fn() });

    expect(propertyIds(nodes)).toEqual([
      'status',
      'assignee',
      'priority',
      'estimate',
      'due',
      'cycle',
      'project',
      'labels',
    ]);
    for (const id of propertyIds(nodes)) {
      expect(byId(nodes, id)?.icon).toBeTruthy();
    }
  });

  it('omits estimate, cycle and milestone when the target does not support them', () => {
    const nodes = issueRowMenuItems(
      { ...ONE, estimates: false, cycles: false, milestone: false },
      { pick: vi.fn() },
    );

    expect(propertyIds(nodes)).toEqual([
      'status',
      'assignee',
      'priority',
      'due',
      'project',
      'labels',
    ]);
  });

  it('offers milestone only when the surface opts in', () => {
    const withMilestone = issueRowMenuItems({ ...ONE, milestone: true }, { pick: vi.fn() });
    expect(propertyIds(withMilestone)).toContain('milestone');

    const without = issueRowMenuItems(ONE, { pick: vi.fn() });
    expect(propertyIds(without)).not.toContain('milestone');
  });

  it('draws no key cap for a property the caller did not claim a chord for', () => {
    // The sub-issue panel is the reason this is a test and not a convention: `S` is
    // registered there, and it changes the parent's status. A cap it did not ask for would
    // be a promise the surface cannot keep.
    const nodes = issueRowMenuItems(ONE, { pick: vi.fn() }, { status: 's' });

    expect(byId(nodes, 'status')?.keys).toBe('s');
    expect(byId(nodes, 'assignee')?.keys).toBeUndefined();
    expect(byId(nodes, 'priority')?.keys).toBeUndefined();
  });

  it('draws no key caps at all when no chords are passed', () => {
    const nodes = issueRowMenuItems(ONE, { pick: vi.fn() });

    for (const item of items(nodes)) expect(item.keys).toBeUndefined();
  });

  it('disables every property on a row this client cannot write, and nothing else', () => {
    // A search result whose issue is not in the replica: there is no local row to patch, so
    // the write would return silently. Better disabled than a no-op that looks like success.
    const nodes = issueRowMenuItems(
      { count: 1, editable: false, canSetStatus: true, estimates: false, cycles: false },
      { pick: vi.fn(), open: vi.fn(), copyLink: vi.fn() },
    );

    expect(byId(nodes, 'status')?.disabled).toBe(true);
    expect(byId(nodes, 'labels')?.disabled).toBe(true);
    expect(byId(nodes, 'open')?.disabled).toBeFalsy();
    expect(byId(nodes, 'copy-link')?.disabled).toBeFalsy();
  });

  it('disables only status when a selection spans two workflows', () => {
    const nodes = issueRowMenuItems(
      { count: 4, editable: true, canSetStatus: false, estimates: false, cycles: false },
      { pick: vi.fn() },
    );

    expect(byId(nodes, 'status')?.disabled).toBe(true);
    expect(byId(nodes, 'assignee')?.disabled).toBe(false);
  });

  it('omits Delete entirely when the surface offers no delete', () => {
    const nodes = issueRowMenuItems(ONE, { pick: vi.fn(), open: vi.fn() });

    expect(byId(nodes, 'delete')).toBeUndefined();
  });

  it('names the issue when deleting one and counts them when deleting several', () => {
    const single = issueRowMenuItems(ONE, { pick: vi.fn(), askDelete: vi.fn() });
    expect(byId(single, 'delete')?.label).toBe('Delete ENG-402');
    expect(byId(single, 'delete')?.danger).toBe(true);

    const many = issueRowMenuItems(
      { count: 3, editable: true, canSetStatus: true, estimates: false, cycles: false },
      { pick: vi.fn(), askDelete: vi.fn() },
    );
    expect(byId(many, 'delete')?.label).toBe('Delete 3 issues');
  });

  it('offers Move to team on a row and on a selection, with the chord the surface claims', () => {
    const moveToTeam = vi.fn();
    const single = issueRowMenuItems(
      ONE,
      { pick: vi.fn(), moveToTeam },
      { moveToTeam: 'mod+shift+m' },
    );
    const item = byId(single, 'move-to-team');
    expect(item?.label).toBe('Move to team…');
    expect(item?.keys).toBe('mod+shift+m');
    item?.onSelect?.();
    expect(moveToTeam).toHaveBeenCalledTimes(1);

    const many = issueRowMenuItems(
      { count: 3, editable: true, canSetStatus: false, estimates: false, cycles: false },
      { pick: vi.fn(), moveToTeam },
    );
    expect(byId(many, 'move-to-team')?.label).toBe('Move 3 issues to team…');
    // A surface that cannot open the dialogue offers no row for it.
    expect(byId(issueRowMenuItems(ONE, { pick: vi.fn() }), 'move-to-team')).toBeUndefined();
  });

  it('carries the navigation the avatar and the chips gave up', () => {
    const goToAssignee = vi.fn();
    const goToLabel = vi.fn();
    const nodes = issueRowMenuItems(
      { ...ONE, assigneeName: 'Ada Lovelace', labels: [{ id: 'l1', name: 'bug' }] },
      { pick: vi.fn(), goToAssignee, goToLabel },
    );

    byId(nodes, 'go-assignee')?.onSelect();
    expect(goToAssignee).toHaveBeenCalled();

    byId(nodes, 'label-l1')?.onSelect();
    expect(goToLabel).toHaveBeenCalledWith('l1');
  });

  it('folds several labels into a submenu rather than burying the commands under them', () => {
    const nodes = issueRowMenuItems(
      {
        ...ONE,
        labels: [
          { id: 'l1', name: 'bug' },
          { id: 'l2', name: 'design' },
        ],
      },
      { pick: vi.fn(), goToLabel: vi.fn() },
    );

    const submenu = nodes.find(
      (node): node is MenuSubmenu => node.kind === 'submenu' && node.id === 'labels-nav',
    );
    expect(submenu?.items).toHaveLength(2);
  });

  it('offers no navigation when there is nothing to navigate to', () => {
    const nodes = issueRowMenuItems(ONE, { pick: vi.fn(), goToAssignee: vi.fn() });

    expect(byId(nodes, 'go-assignee')).toBeUndefined();
  });

  it('folds copy link and copy id into a Copy submenu', () => {
    const copyLink = vi.fn();
    const copyIdentifier = vi.fn();
    const nodes = issueRowMenuItems(ONE, {
      pick: vi.fn(),
      copyLink,
      copyIdentifier,
    });

    const copy = nodes.find(
      (node): node is MenuSubmenu => node.kind === 'submenu' && node.id === 'copy',
    );
    expect(copy).toBeTruthy();
    const children = items(copy?.items ?? []);
    expect(children.map((item) => item.id)).toEqual(['copy-link', 'copy-id']);
    children[0]?.onSelect();
    children[1]?.onSelect();
    expect(copyLink).toHaveBeenCalled();
    expect(copyIdentifier).toHaveBeenCalled();
  });

  it('offers subscribe, favorite and open in peek when the surface supplies them', () => {
    const toggleSubscribe = vi.fn();
    const toggleFavorite = vi.fn();
    const openInPeek = vi.fn();
    const nodes = issueRowMenuItems(
      { ...ONE, subscribed: true, favorited: false },
      {
        pick: vi.fn(),
        open: vi.fn(),
        openInPeek,
        toggleSubscribe,
        toggleFavorite,
      },
      { subscribe: 'shift+s' },
    );

    expect(byId(nodes, 'subscribe')?.label).toBe('Unsubscribe');
    expect(byId(nodes, 'subscribe')?.keys).toBe('shift+s');
    expect(byId(nodes, 'favorite')?.label).toBe('Add to favourites');
    byId(nodes, 'open-peek')?.onSelect();
    byId(nodes, 'subscribe')?.onSelect();
    byId(nodes, 'favorite')?.onSelect();
    expect(openInPeek).toHaveBeenCalled();
    expect(toggleSubscribe).toHaveBeenCalled();
    expect(toggleFavorite).toHaveBeenCalled();
  });

  it('routes every property through one pick call', () => {
    const pick = vi.fn();
    const nodes = issueRowMenuItems({ ...ONE, milestone: true }, { pick });

    for (const id of propertyIds(nodes)) byId(nodes, id)?.onSelect();

    expect(pick.mock.calls.map(([kind]) => kind)).toEqual([
      'status',
      'assignee',
      'priority',
      'estimate',
      'due',
      'cycle',
      'project',
      'labels',
      'milestone',
    ]);
  });
});
