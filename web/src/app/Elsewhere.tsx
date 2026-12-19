/**
 * "This is in another of your workspaces."
 *
 * Web addresses carry no workspace — `/issue/ENG-12` is the same path in every one — so a
 * link copied in one workspace and opened while another is current landed on "No such
 * issue", and the only way through was to guess which workspace it came from. The not-found
 * screens now ask the server which of the account's workspaces the identifier lives in and
 * offer to switch, keeping the address so the switch opens the thing itself.
 */

import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';

import { Button } from '~/components';
import { auth, type IdentifierHit } from '~/sync/api';

import { useOptionalWorkspaceSession, useWorkspaceSession } from './Boot';

/**
 * The other workspaces `identifier` names something in, or `[]`. Asks only while `active` —
 * the screens call this unconditionally (it is a hook) but it means something only once they
 * have decided the thing is missing here.
 */
export function useElsewhere(identifier: string, active: boolean): readonly IdentifierHit[] {
  // Optional: the not-found screens also render outside a running workspace, where there
  // is no other workspace to send anybody to.
  const session = useOptionalWorkspaceSession();
  const currentId = session?.currentId ?? '';
  const [hits, setHits] = useState<readonly IdentifierHit[]>([]);
  // With one workspace there is nowhere else for it to be, and no request worth making.
  const worthAsking =
    active && identifier !== '' && session !== null && session.workspaces.length > 1;

  useEffect(() => {
    if (!worthAsking) {
      setHits([]);
      return;
    }
    let live = true;
    auth
      .resolveIdentifier(identifier)
      .then((found) => {
        if (live) setHits(found.filter((hit) => hit.workspaceId !== currentId));
      })
      // Best-effort. The screen already says what it can about this workspace; failing to
      // ask about the others is no reason to say anything worse.
      .catch(() => {
        if (live) setHits([]);
      });
    return () => {
      live = false;
    };
  }, [worthAsking, identifier, currentId]);

  return hits;
}

/** One button per workspace that has it, switching there and opening the same address. */
export function ElsewhereActions({ hits }: { hits: readonly IdentifierHit[] }) {
  const { switchTo } = useWorkspaceSession();
  const { pathname, search } = useLocation();
  return (
    <>
      {hits.map((hit) => (
        <Button
          key={hit.workspaceId}
          variant="primary"
          onClick={() => void switchTo(hit.workspaceId, { path: `${pathname}${search}` })}
        >
          Open in {hit.workspaceName}
        </Button>
      ))}
    </>
  );
}

/** The sentence the screen says instead of "Nothing in this workspace…". */
export function elsewhereSentence(identifier: string, hits: readonly IdentifierHit[]): string {
  const names = hits.map((hit) => hit.workspaceName);
  const where =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
  return `${identifier} is not in this workspace. It is in ${where}.`;
}
