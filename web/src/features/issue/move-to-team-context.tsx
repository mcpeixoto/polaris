/**
 * Opens "Move to team…" from any surface that knows which issues it is about.
 *
 * The same request pipe as the composer's: a list row, the detail header and the command menu
 * all ask, and one dialogue mounted by the shell answers. One owner means the dialogue
 * survives the route it navigates — moving the issue you are reading takes you to its new
 * identifier, and a dialogue owned by the old page would unmount mid-confirm.
 */

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { offerSuccess } from '~/features/toast/ToastHost';
import type { UUID } from '~/store';

import { relocatedPath, type TransferPlan } from './moveToTeam';
import { MoveToTeamModal } from './MoveToTeamModal';

export interface MoveToTeamHandle {
  open(issueIds: readonly UUID[]): void;
}

const MoveToTeamContext = createContext<MoveToTeamHandle | null>(null);

export function MoveToTeamProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [issueIds, setIssueIds] = useState<readonly UUID[] | null>(null);

  const open = useCallback((ids: readonly UUID[]) => {
    if (ids.length > 0) setIssueIds(ids);
  }, []);
  const handle = useMemo(() => ({ open }), [open]);

  const onMoved = (plan: TransferPlan) => {
    setIssueIds(null);
    const [first] = plan.items;
    offerSuccess({
      title:
        plan.items.length === 1 && first !== undefined
          ? `Moved ${first.oldIdentifier} to ${first.newIdentifier}`
          : `Moved ${String(plan.items.length)} issues`,
    });
    // Replace rather than push: Back onto the old identifier would only resolve through the
    // alias and bounce forward again, which reads as a broken Back button.
    const next = relocatedPath(location.pathname, plan);
    if (next !== null) void navigate(next, { replace: true });
  };

  return (
    <MoveToTeamContext.Provider value={handle}>
      {children}
      <MoveToTeamModal
        open={issueIds !== null}
        issueIds={issueIds ?? []}
        onClose={() => setIssueIds(null)}
        onMoved={onMoved}
      />
    </MoveToTeamContext.Provider>
  );
}

/**
 * The handle, or null where there is no shell above.
 *
 * Optional for the same reason the composer's is: the row menu is mounted on its own by
 * several tests, and an item that cannot open is better omitted than worth a crash.
 */
export function useOptionalMoveToTeam(): MoveToTeamHandle | null {
  return useContext(MoveToTeamContext);
}
