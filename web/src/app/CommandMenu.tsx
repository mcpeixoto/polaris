/**
 * The command menu.
 *
 * Commands still come from the keymap registry. Prefixes (`>`, `#`, `@`) are how the
 * same box also jumps to issues and people already in the replica — inventory 7.1's
 * scoped prefixes, without a second search surface.
 *
 * An unprefixed query also reaches the rest of the workspace: projects, initiatives, cycles,
 * documents and saved views, each under its own heading. They are here because this is how
 * people get anywhere in this product, and a palette that could not name a project made the
 * project list the only route to one.
 *
 * Highlighting an issue mounts the same Peek panel the list uses, floated beside the
 * palette — Linear's glance-while-arrowing — and clears it when the highlight leaves
 * issues or the menu closes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { useEngine, useQuery } from '~/app/context';
import { Avatar, Kbd, StateIcon } from '~/components';
import { useFocusTrap } from '~/hooks/useFocusTrap';
import { useViewerId } from '~/hooks/useViewer';
import { usePresence } from '~/hooks/usePresence';
import { type Action, type Platform } from '~/keys';
import { os } from '~/platform/runtime';
import type { UUID } from '~/store';

import {
  buildIssueIndex,
  matchNamedEntities,
  matchUsers,
  parseCommandQuery,
  rankActions,
  searchIssueIndex,
  type CommandScope,
  type EntityHit,
} from './commandMenuQuery';
import {
  load as loadRecents,
  record as recordRecent,
  save as saveRecents,
  type RecentUses,
} from './commandMenuRecents';
import { commandGlyph } from './commandMenuGlyphs';
import { CommandMenuIssuePeek, useCommandMenuPeekEnabled } from './commandMenuPeek';
import { useKeymap } from './keymap';
import styles from './CommandMenu.module.css';

type Row =
  | { kind: 'action'; id: string; group: string; action: Action }
  | { kind: 'entity'; id: string; group: string; hit: EntityHit };

export function CommandMenu({
  open,
  onClose,
  initialQuery = '',
}: {
  open: boolean;
  onClose: () => void;
  /**
   * What the box holds when it opens. A command that has no anchor on screen to hang its own
   * menu from — switching workspace with the sidebar collapsed — opens the palette already
   * narrowed to the commands it would have listed, instead of being withdrawn.
   */
  initialQuery?: string;
}) {
  const { registry, context } = useKeymap();
  const engine = useEngine();
  const navigate = useNavigate();
  const viewerId = useViewerId();
  const peekEnabled = useCommandMenuPeekEnabled();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /**
   * Whether the pointer has moved since the last arrow key.
   *
   * Arrowing down scrolls the list under a stationary pointer, which fires `mouseenter` on
   * whatever row slides beneath it and drags the cursor back to where the mouse happens to
   * be. The stylesheet already refused `:hover` for exactly this reason and then the
   * behaviour came back through JavaScript. So hover only claims the cursor after the pointer
   * has actually moved.
   */
  const pointerMovedRef = useRef(false);

  // Read once per open rather than per render: this is storage, and the palette re-renders on
  // every keystroke.
  const [recents, setRecents] = useState<RecentUses>(loadRecents);

  // Held on screen for the length of its exit. The two memos below switch from `open` to
  // `present` with it: they are what the panel is drawing, and a list that empties itself
  // halfway through a fade shows the user the surface being dismantled rather than leaving.
  const { present, exitProps } = usePresence(open, backdropRef);

  const candidates = useMemo(() => {
    if (!present) return [];
    return (
      registry
        .listForContext(context)
        .filter((a) => !a.hidden)
        // Both gates, because `invoke` honours both: an action offered here and then refused
        // on click is the "command that does nothing" this menu exists not to be. They are
        // one rule to every surface except the help overlay, which lists a merely-disabled
        // shortcut on purpose — see `available` in `keys/types.ts`.
        .filter(
          (a) =>
            (a.available?.({ source: 'menu', context }) ?? true) &&
            a.enabled?.({ source: 'menu', context }) !== false,
        )
    );
  }, [present, registry, context]);

  const parsed = useMemo(() => parseCommandQuery(query), [query]);

  /*
    The searchable form of every issue, rebuilt when the issues or the teams change and not
    when a character is typed.

    Subscribing through `useQuery` rather than memoising on `engine.store` is what makes that
    true: the store is one long-lived object, so a memo keyed on it would never invalidate,
    while a memo keyed on the needle would rebuild the whole index per keystroke — which is
    what this replaced. Teams are in the dependency list because an issue's identifier is
    built from its team's key.
  */
  const issueIndex = useQuery(buildIssueIndex, ['issue', 'team', 'workflowState']);

  const rows = useMemo((): Row[] => {
    if (!present) return [];
    const out: Row[] = [];
    const showCommands = parsed.scope === 'command' || parsed.scope === 'mixed';
    const showIssues =
      parsed.scope === 'issue' || (parsed.scope === 'mixed' && parsed.needle !== '');
    const showUsers = parsed.scope === 'user';
    /*
      Named entities answer an unprefixed search only. `#` is the issue prefix and `@` the
      people one, and a scoped query means the person has already said what they are looking
      for — putting five projects under `#eng` would be answering a different question.
    */
    const showEntities = parsed.scope === 'mixed' && parsed.needle !== '';

    if (showCommands) {
      const ranked = rankActions(candidates, parsed.needle, recents);
      /*
        On an empty query the top of the list is given its own heading.

        `rankActions` has already sorted these to the front, so this only names them. It is
        worth naming: without a heading the palette opens on four commands in an order the
        user cannot account for, and "Recent" is the one word that explains it. With a needle
        typed there is no such section — the order is then an answer to the query, and
        labelling part of it "Recent" would claim the ranking was about history when it is
        not.
      */
      const recentCount = parsed.needle === '' ? recentlyUsed(ranked, recents) : 0;
      ranked.forEach((action, index) => {
        const group = index < recentCount ? 'Recent' : (action.group ?? 'Commands');
        out.push({ kind: 'action', id: action.id, group, action });
      });
    }
    if (showIssues) {
      for (const hit of searchIssueIndex(issueIndex, parsed.needle)) {
        out.push({ kind: 'entity', id: `issue:${hit.id}`, group: 'Issues', hit });
      }
    }
    if (showEntities) {
      // Same gate as the issues: named entities join the list once there is something to
      // match them against. On an empty query the palette is the list of what this screen
      // can do, and pouring the whole workspace into it would bury that.
      for (const section of matchNamedEntities(engine.store, parsed.needle, viewerId)) {
        for (const hit of section.hits) {
          out.push({ kind: 'entity', id: `${section.kind}:${hit.id}`, group: section.group, hit });
        }
      }
    }
    if (showUsers) {
      for (const hit of matchUsers(engine.store, parsed.needle)) {
        out.push({ kind: 'entity', id: `user:${hit.id}`, group: 'People', hit });
      }
    }
    return out;
  }, [present, candidates, parsed, recents, issueIndex, engine.store, viewerId]);

  /*
    Tab stays inside, and focus goes back where it came from.

    The panel says `role="dialog"` and `aria-modal="true"` and had neither: Tab walked
    straight out of the query box into the sidebar behind the scrim, and Escape left focus on
    `<body>`, so the next `J` or `K` — in a product driven by them — went nowhere at all. This
    is the most-used surface in the application, so it was also the most-felt.
  */
  useFocusTrap(panelRef, open, { initialFocus: inputRef });

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setActive(0);
    pointerMovedRef.current = false;
    setRecents(loadRecents());
  }, [open, initialQuery]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const run = useCallback(
    (row: Row) => {
      onClose();
      if (row.kind === 'action') {
        // Recorded on the way out rather than on success: what the palette is learning is
        // what this person reaches for, and a command that refused is still one they reached
        // for. Written through straight away so a reload does not lose the session's history.
        const next = recordRecent(loadRecents(), row.action.id, Date.now());
        saveRecents(next);
        setRecents(next);
      }
      queueMicrotask(() => {
        if (row.kind === 'action') {
          void registry.invoke(row.action.id, { source: 'menu', context });
        } else {
          void navigate(row.hit.href);
        }
      });
    },
    [onClose, registry, context, navigate],
  );

  const onInputKeyDown = (event: React.KeyboardEvent) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        pointerMovedRef.current = false;
        setActive((i) => (rows.length === 0 ? 0 : (i + 1) % rows.length));
        break;
      case 'ArrowUp':
        event.preventDefault();
        pointerMovedRef.current = false;
        setActive((i) => (rows.length === 0 ? 0 : (i - 1 + rows.length) % rows.length));
        break;
      case 'Home':
        event.preventDefault();
        setActive(0);
        break;
      case 'End':
        event.preventDefault();
        setActive(Math.max(0, rows.length - 1));
        break;
      case 'Enter': {
        event.preventDefault();
        const chosen = rows[active];
        if (chosen) run(chosen);
        break;
      }
    }
  };

  /**
   * Escape closes the menu from wherever focus is, including outside the panel.
   *
   * It used to be handled on the query input alone, which holds exactly while focus is in
   * the query input. It is not always: an empty result set leaves focus on the panel, and a
   * screen still mounting under the menu can pull focus to itself — the trap restores it,
   * but a keystroke in that window lands on whatever holds focus at the time. Escape then
   * reached an element with no handler and the modal stayed up over a screen whose own keys
   * it was now covering, with the mouse the only way out. CI caught it on one screen; it
   * would not reproduce on a fast machine, which is what a focus race looks like.
   *
   * A document listener rather than a handler on the panel, because a handler on the panel
   * can only see keys that happen inside the panel, and the failure is precisely that they
   * did not.
   */
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    // Guarded because this is decoration, not behaviour: jsdom lays nothing out and does not
    // implement scrollIntoView, and a cursor that cannot scroll is still a cursor.
    if (el !== null && el !== undefined && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [active]);

  if (!present) return null;

  const activeRow = rows[active];
  /*
    Linear peeks the highlighted issue while arrowing the palette. Same Peek panel as the
    list, floated beside the menu. Cleared when the highlight leaves issues or the menu
    closes (`present` falls with the exit). Gated on `peekEnabled` so unit tests that mock
    a thin context never mount Peek; AppShell wraps the menu with CommandMenuPeekEnabled.
  */
  const peekIssueId: UUID | null =
    peekEnabled && activeRow?.kind === 'entity' && activeRow.id.startsWith('issue:')
      ? activeRow.hit.id
      : null;

  return (
    <div ref={backdropRef} className={styles.backdrop} onMouseDown={onClose} {...exitProps}>
      <div className={styles.stage}>
        <div
          ref={panelRef}
          className={styles.panel}
          role="dialog"
          aria-modal="true"
          aria-label="Command menu"
          // The trap's fallback focus target when the panel holds nothing focusable, which is
          // the empty-result case. Programmatic only.
          tabIndex={-1}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className={styles.inputRow}>
            <input
              ref={inputRef}
              className={styles.input}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder="Type a command or search…"
              aria-label="Search commands"
              aria-controls="command-menu-results"
              aria-activedescendant={activeRow ? `command-${activeRow.id}` : undefined}
              role="combobox"
              aria-expanded="true"
              autoComplete="off"
              spellCheck={false}
            />
            {/* The scoping grammar, where the eye lands after the placeholder. It used to be
                the placeholder itself, which made the box read as a syntax reference rather
                than a search field; the sentence form survives in the empty state, which is
                where somebody who typed the wrong thing is looking. */}
            <span className={styles.grammar} aria-hidden="true">
              <span className={styles.grammarItem}>
                <span className={styles.prefix}>&gt;</span> commands
              </span>
              <span className={styles.grammarItem}>
                <span className={styles.prefix}>#</span> issues
              </span>
              <span className={styles.grammarItem}>
                <span className={styles.prefix}>@</span> people
              </span>
            </span>
          </div>

          <ul
            className={styles.results}
            id="command-menu-results"
            role="listbox"
            ref={listRef}
            onPointerMove={() => {
              pointerMovedRef.current = true;
            }}
          >
            {rows.length === 0 && (
              <li className={styles.empty} role="presentation">
                <span className={styles.emptyTitle}>{emptyTitle(parsed.scope, parsed.needle)}</span>
                <span className={styles.emptyHint}>
                  Try &gt; for commands, # for issues, @ for people, or press Esc
                </span>
              </li>
            )}
            {grouped(rows).flatMap((section) => {
              const header = (
                <li key={`group-${section.key}`} className={styles.groupHeader} role="presentation">
                  {section.group}
                </li>
              );
              const items = section.rows.map((row) => {
                const i = rows.indexOf(row);
                return (
                  <li
                    key={row.id}
                    id={`command-${row.id}`}
                    role="option"
                    aria-selected={i === active}
                    data-active={i === active}
                    className={styles.item}
                    onMouseEnter={() => {
                      if (pointerMovedRef.current) setActive(i);
                    }}
                    onClick={() => run(row)}
                  >
                    <span className={styles.icon}>{rowGlyph(row)}</span>
                    <span className={styles.title}>
                      {row.kind === 'action' ? row.action.title : row.hit.title}
                    </span>
                    {/* The metadata the row already computed and used to throw away. An
                        identifier beside an issue, a handle beside a person: the thing that
                        tells two similarly-titled rows apart, in the densest picker in the
                        product. */}
                    {row.kind === 'entity' && row.hit.hint !== '' && (
                      <span className={styles.hint}>{row.hit.hint}</span>
                    )}
                    {row.kind === 'action' && row.action.keys?.[0] && (
                      // The registry's own handwriting. This drew its own <kbd> and formatted
                      // the spec by hand, which is a second opinion about how a chord is
                      // spelled in the surface people learn chords from.
                      <Kbd keys={row.action.keys[0]} platform={platform()} />
                    )}
                  </li>
                );
              });
              return [header, ...items];
            })}
          </ul>
        </div>

        {/*
          Mounted only while an issue is highlighted. Instant unmount when the highlight
          leaves is the same bargain the list accepts when the cursor clears. Clicks on the
          glance must not dismiss the menu the way a scrim click does.
        */}
        {peekIssueId !== null ? (
          <div className={styles.peekSlot} onMouseDown={(e) => e.stopPropagation()}>
            <CommandMenuIssuePeek issueId={peekIssueId} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * How many of the ranked commands are there because this person has run them.
 *
 * Capped, because "Recent" stops meaning anything once it is half the list — and the cap is
 * what keeps the heading honest on a workspace where somebody has used thirty commands.
 */
const RECENT_HEADING_LIMIT = 5;

function recentlyUsed(ranked: readonly Action[], recents: RecentUses): number {
  let count = 0;
  for (const action of ranked) {
    if (recents[action.id] === undefined || count === RECENT_HEADING_LIMIT) break;
    count += 1;
  }
  return count;
}

/**
 * Runs of rows that share a group, in the order they were ranked.
 *
 * Adjacent runs only, deliberately: the ranking decides what the reader sees first, and
 * hoisting a later row up to join an earlier heading of the same name would reorder the
 * results to tidy the headings. So one group CAN legitimately appear more than once —
 * `Issues` as a command group and `Issues` as matched issues is the common case.
 *
 * Which is why each section carries a key rather than being keyed by its name at the call
 * site. Two sections named `Issues` gave two `group-Issues` keys, and React answered with
 * "Encountered two children with the same key" on every keystroke that produced one.
 */
export function grouped<T extends { group: string }>(
  rows: readonly T[],
): { key: string; group: string; rows: T[] }[] {
  const sections: { key: string; group: string; rows: T[] }[] = [];
  for (const row of rows) {
    const last = sections[sections.length - 1];
    if (last !== undefined && last.group === row.group) last.rows.push(row);
    else sections.push({ key: `${sections.length}-${row.group}`, group: row.group, rows: [row] });
  }
  return sections;
}

/**
 * What "nothing" is, in the terms the query asked the question in.
 *
 * The box said "No matching command" whatever had been typed into it, so `#zz` — a search of
 * the issues in the replica — answered about commands, and a first-run workspace with no
 * issues in it at all read as a menu that had lost them. Which kind of empty this is, is the
 * whole of what the reader needs: an empty *result* is retyped, an empty *set* is not.
 *
 * This is deliberately not `EmptyState`, which is the rule for an empty list everywhere else.
 * That component holds itself invisible for --duration-normal before fading in, because a
 * local-first list renders before its rows have arrived and "No issues yet" must not flash on
 * the way to a full screen. Nothing here is waiting on a socket — the rows are ranked
 * synchronously from the replica on the keystroke — so the same delay would be a fifth of a
 * second of blank panel after every unmatched character.
 */
function emptyTitle(scope: CommandScope, needle: string): string {
  if (needle === '') {
    if (scope === 'issue') return 'No issues in this workspace yet';
    if (scope === 'user') return 'Nobody in this workspace yet';
    return 'Nothing to run on this screen';
  }
  if (scope === 'issue') return `No issue matches “${needle}”`;
  if (scope === 'user') return `Nobody matches “${needle}”`;
  if (scope === 'command') return `No command matches “${needle}”`;
  return `Nothing matches “${needle}”`;
}

/**
 * The glyph at the left of a row: an issue's state, a person's avatar, a command's group.
 *
 * Decorative in every case — the row's text already says what it is, and a screen reader
 * hearing "Started, DES-5 Bulk status change" has been told the state twice.
 */
function rowGlyph(row: Row) {
  if (row.kind === 'action') return commandGlyph(row.action.group);
  if (row.id.startsWith('user:')) {
    return <Avatar name={row.hit.title} src={row.hit.avatar} size="xs" decorative />;
  }
  // A named entity has no glyph of its own, and its heading is exactly what kind of thing it
  // is — so the group's icon is the right one, drawn by the same function the commands use.
  if (!row.id.startsWith('issue:')) return commandGlyph(row.group);
  const state = row.hit.state;
  if (state === undefined) return commandGlyph('Issues');
  return <StateIcon category={state.category} color={state.color} decorative />;
}

function platform(): Platform {
  return os === 'mac' ? 'mac' : 'other';
}
