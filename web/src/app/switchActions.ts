/**
 * One keystroke to any workspace, two to any team.
 *
 * ## Why not ⌘1…⌘9
 *
 * That is the chord people arrive expecting, and it is the one a web page cannot have: every
 * browser takes ⌘1…⌘9 (Ctrl on Windows and Linux) for its own tabs before the page sees the
 * keystroke. So workspaces bind **Ctrl+N** — free in every browser on a Mac — and **Alt+N**,
 * which is free on Windows and is what the other hand finds. The desktop app gets both.
 *
 * Teams get the `G` sequence the rest of navigation already uses: `G` `1` is the first team
 * under "Your teams", in the order the sidebar draws them, so the number is the one on
 * screen rather than one to remember.
 *
 * Only the first nine get a binding. The rest are still registered, without keys, so the
 * command menu can reach every workspace and team by name.
 */

import type { Action } from '~/keys';
import type { Workspace } from '~/sync/api';

/** What the palette is seeded with when `O` `W` has no sidebar menu to open. */
export const SWITCH_WORKSPACE_PREFIX = 'Switch to ';

const DIGIT_LIMIT = 9;

/** The chords for the workspace in position `index`, or none past the ninth. */
export function workspaceChords(index: number): readonly string[] {
  if (index < 0 || index >= DIGIT_LIMIT) return [];
  const n = index + 1;
  return [`ctrl+${n}`, `alt+${n}`];
}

/** The hint a menu draws for that workspace — the first chord, the one a Mac shows. */
export function workspaceChordHint(index: number): string | undefined {
  return workspaceChords(index)[0];
}

/** The sequence for the team in position `index`, or none past the ninth. */
export function teamChords(index: number): readonly string[] {
  if (index < 0 || index >= DIGIT_LIMIT) return [];
  return [`g ${index + 1}`];
}

/**
 * An action id segment from a UUID. The registry wants every segment to start with a letter
 * and carry no hyphens; keyed on the id rather than the position so the command menu's
 * recency ranking follows the workspace, not the slot it happens to sit in.
 */
function idSegment(prefix: string, uuid: string): string {
  return `${prefix}${uuid.replace(/[^a-zA-Z0-9]/g, '')}`;
}

export function workspaceSwitchActions(
  workspaces: readonly Pick<Workspace, 'id' | 'name'>[],
  currentId: string,
  switchTo: (id: string) => unknown,
): Action[] {
  return workspaces.map((workspace, index) => ({
    id: `workspace.switch.${idSegment('w', workspace.id)}`,
    title: `${SWITCH_WORKSPACE_PREFIX}${workspace.name}`,
    keys: workspaceChords(index),
    group: 'Workspaces',
    // The current one stays registered so the numbers do not shift under the person
    // pressing them; choosing it is simply a no-op rather than a reload of what is open.
    run: () => {
      if (workspace.id === currentId) return;
      void switchTo(workspace.id);
    },
  }));
}

export function teamJumpActions(
  teams: readonly { id: string; key: string; name: string }[],
  go: (path: string) => unknown,
): Action[] {
  return teams.map((team, index) => ({
    id: `team.go.${idSegment('t', team.id)}`,
    title: `Go to team ${team.name}`,
    keys: teamChords(index),
    group: 'Navigation',
    run: () => {
      void go(`/team/${team.key}/home`);
    },
  }));
}
