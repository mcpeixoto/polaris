/**
 * Old identifiers keep working after an issue moves team.
 *
 * The replica only knows an issue by its current identifier, so `/issue/MI-12` misses locally
 * once MI-12 has become ENG-40. The server keeps every identifier an issue has had and
 * `issueByIdentifier` resolves through them, so a local miss asks it once and, when the answer
 * names a different identifier, replaces the route with the current one. Links pasted into
 * chat, commits and documents before the move land on the issue instead of a dead end.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';

import { gql } from '~/sync/api';

export const ISSUE_BY_IDENTIFIER = /* GraphQL */ `
  query IssueByIdentifier($identifier: String!) {
    issueByIdentifier(identifier: $identifier) {
      id
      identifier
    }
  }
`;

export type AliasLookup = 'idle' | 'resolving' | 'settled';

/**
 * Looks `identifier` up on the server while the replica has no issue by that name.
 *
 * `settled` means the server had nothing better to offer — the issue really is gone, or it is
 * the current identifier and the replica has not caught up — and the screen should say what it
 * says about a missing issue. `resolving` is the short window in which saying that would be
 * premature.
 */
export function useIdentifierAlias(identifier: string, missing: boolean): AliasLookup {
  const navigate = useNavigate();
  const [lookup, setLookup] = useState<AliasLookup>('idle');

  useEffect(() => {
    if (!missing || identifier === '') {
      setLookup('idle');
      return;
    }
    const controller = new AbortController();
    setLookup('resolving');
    gql<{ issueByIdentifier: { id: string; identifier: string } | null }>(
      ISSUE_BY_IDENTIFIER,
      { identifier },
      { signal: controller.signal },
    )
      .then((data) => {
        const found = data.issueByIdentifier;
        if (found !== null && found.identifier.toUpperCase() !== identifier.toUpperCase()) {
          // Replace, not push: Back onto the old identifier would only bounce forward again.
          void navigate(`/issue/${found.identifier}`, { replace: true });
          return;
        }
        setLookup('settled');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLookup('settled');
      });
    return () => controller.abort();
  }, [identifier, missing, navigate]);

  return lookup;
}
