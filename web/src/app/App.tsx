/**
 * Routes.
 *
 * The same routes serve the web app and the Electron shell, so a deep link
 * (`polaris://issue/ENG-123`) maps one-to-one onto a path and the desktop app needs no
 * routing of its own — it translates the URL and hands it to the router here.
 */

import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router';

import { Button, EmptyState } from '~/components';
import { useDocumentTitle } from '~/hooks/useDocumentTitle';
import { useViewerRole } from '~/hooks/useViewer';
import { onDeepLink } from '~/platform/runtime';
import { hasServer } from '~/sync/endpoint';
import { UndoToast } from '~/features/undo/UndoToast';
import { AcceptInvite } from '~/views/AcceptInvite';
import { AskFormPage } from '~/views/AskFormPage';
import { ConnectServer } from '~/views/ConnectServer';
import { Inbox } from '~/views/Inbox';
import { IssueDetail } from '~/views/IssueDetail';
import { IssueList } from '~/views/IssueList';
import { MyIssues } from '~/views/MyIssues';
import { SignIn } from '~/views/SignIn';
import { SignUp } from '~/views/SignUp';
import { CreateIssueModal } from '~/features/issue/CreateIssueModal';
import { CreateProjectModal } from '~/features/projects/CreateProjectModal';
import { CreateInitiativeModal } from '~/features/initiatives/CreateInitiativeModal';
import { CreateCustomerModal } from '~/features/customers/CreateCustomerModal';
import { CreateCustomerRequestModal } from '~/features/customers/CreateCustomerRequestModal';
import { CreateDashboardModal } from '~/features/dashboards/CreateDashboardModal';
import { CreateDocumentModal } from '~/features/documents/CreateDocumentModal';
import { getPrefs } from '~/features/prefs/prefs';
import { ToastHost } from '~/features/toast/ToastHost';
import { useQuery } from './context';
import { AppShell } from './AppShell';
import { Boot, rememberWorkspace, useWorkspaceSession } from './Boot';
import { ErrorBoundary } from './ErrorBoundary';
import { RouteFallback, fallbackVariantFor } from './RouteFallback';
import { KeymapProvider } from './keymap';

/*
 * The cold screens, loaded when they are first opened rather than before the issue list
 * paints.
 *
 * Every screen in this file used to be a static import, so the entry chunk carried the audit
 * log, the dashboard renderer, every integration settings form and the marketing pages —
 * downloaded and parsed by every user on every cold load, in front of the one list that is
 * actually the product. Splitting them is not a micro-optimisation; it is the difference
 * between the first paint waiting on the code for the screen in front of you and waiting on
 * the code for all ninety.
 *
 * What stays eager is the short list above: the shell's own hot routes, the sign-in pages
 * that are the first paint for anybody signed out, and the create modals, which open on a
 * keystroke and must not arrive a chunk-fetch later than the key that asked for them.
 *
 * `lazy` needs a default export and these modules are all named exports, which is what the
 * one-line async wrapper is for — the same shape `DevGallery` below already uses.
 */
const AdHocIssues = lazy(async () => ({
  default: (await import('~/views/AdHocIssues')).AdHocIssues,
}));
const ApiKeys = lazy(async () => ({ default: (await import('~/views/ApiKeys')).ApiKeys }));
const Archives = lazy(async () => ({ default: (await import('~/views/Archives')).Archives }));
const AskSettings = lazy(async () => ({
  default: (await import('~/views/AskSettings')).AskSettings,
}));
const AuditLog = lazy(async () => ({ default: (await import('~/views/AuditLog')).AuditLog }));
const AuthorisedApps = lazy(async () => ({
  default: (await import('~/views/AuthorisedApps')).AuthorisedApps,
}));
const BillingSettings = lazy(async () => ({
  default: (await import('~/views/BillingSettings')).BillingSettings,
}));
const CreateIssueFromUrl = lazy(async () => ({
  default: (await import('~/views/CreateIssueFromUrl')).CreateIssueFromUrl,
}));
const CreateWorkspace = lazy(async () => ({
  default: (await import('~/views/CreateWorkspace')).CreateWorkspace,
}));
const CustomerDetail = lazy(async () => ({
  default: (await import('~/views/CustomerDetail')).CustomerDetail,
}));
const CustomerRequestSettings = lazy(async () => ({
  default: (await import('~/views/CustomerRequestSettings')).CustomerRequestSettings,
}));
const Customers = lazy(async () => ({ default: (await import('~/views/Customers')).Customers }));
const CycleDetail = lazy(async () => ({
  default: (await import('~/views/CycleDetail')).CycleDetail,
}));
const Cycles = lazy(async () => ({ default: (await import('~/views/Cycles')).Cycles }));
const DashboardDetail = lazy(async () => ({
  default: (await import('~/views/DashboardDetail')).DashboardDetail,
}));
const Dashboards = lazy(async () => ({ default: (await import('~/views/Dashboards')).Dashboards }));
const DeletedTeams = lazy(async () => ({
  default: (await import('~/views/DeletedTeams')).DeletedTeams,
}));
const DocumentDetail = lazy(async () => ({
  default: (await import('~/views/DocumentDetail')).DocumentDetail,
}));
const Documents = lazy(async () => ({ default: (await import('~/views/Documents')).Documents }));
const Drafts = lazy(async () => ({ default: (await import('~/views/Drafts')).Drafts }));
const ExportSettings = lazy(async () => ({
  default: (await import('~/views/ExportSettings')).ExportSettings,
}));
const ImportSettings = lazy(async () => ({
  default: (await import('~/views/ImportSettings')).ImportSettings,
}));
const GitHubSettings = lazy(async () => ({
  default: (await import('~/views/GitHubSettings')).GitHubSettings,
}));
const GitLabSettings = lazy(async () => ({
  default: (await import('~/views/GitLabSettings')).GitLabSettings,
}));
const InitiativeActivity = lazy(async () => ({
  default: (await import('~/views/ProjectActivity')).InitiativeActivity,
}));
const InitiativeDetail = lazy(async () => ({
  default: (await import('~/views/InitiativeDetail')).InitiativeDetail,
}));
const InitiativeLabelSettings = lazy(async () => ({
  default: (await import('~/features/initiative-labels/InitiativeLabelSettings'))
    .InitiativeLabelSettings,
}));
const InitiativeShell = lazy(async () => ({
  default: (await import('~/views/InitiativeShell')).InitiativeShell,
}));
const Initiatives = lazy(async () => ({
  default: (await import('~/views/Initiatives')).Initiatives,
}));
const IntegrationDirectory = lazy(async () => ({
  default: (await import('~/views/IntegrationDirectory')).IntegrationDirectory,
}));
const LabelSettings = lazy(async () => ({
  default: (await import('~/features/labels/LabelSettings')).LabelSettings,
}));
const LabelView = lazy(async () => ({ default: (await import('~/views/LabelView')).LabelView }));
const Downloads = lazy(async () => ({ default: (await import('~/views/Downloads')).Downloads }));
const Landing = lazy(async () => ({ default: (await import('~/views/Landing')).Landing }));
const McpSettings = lazy(async () => ({
  default: (await import('~/views/McpSettings')).McpSettings,
}));
const MemberSettings = lazy(async () => ({
  default: (await import('~/views/MemberSettings')).MemberSettings,
}));
const NotificationSettings = lazy(async () => ({
  default: (await import('~/views/NotificationSettings')).NotificationSettings,
}));
const OAuthApps = lazy(async () => ({ default: (await import('~/views/OAuthApps')).OAuthApps }));
const OAuthAuthorize = lazy(async () => ({
  default: (await import('~/views/OAuthAuthorize')).OAuthAuthorize,
}));
const Preferences = lazy(async () => ({
  default: (await import('~/views/Preferences')).Preferences,
}));
const Pricing = lazy(async () => ({ default: (await import('~/views/Pricing')).Pricing }));
const ProfileSettings = lazy(async () => ({
  default: (await import('~/views/ProfileSettings')).ProfileSettings,
}));
const ProjectActivity = lazy(async () => ({
  default: (await import('~/views/ProjectActivity')).ProjectActivity,
}));
const ProjectAttachedView = lazy(async () => ({
  default: (await import('~/views/ProjectAttachedView')).ProjectAttachedView,
}));
const ProjectIssues = lazy(async () => ({
  default: (await import('~/views/ProjectIssues')).ProjectIssues,
}));
const ProjectLabelSettings = lazy(async () => ({
  default: (await import('~/features/project-labels/ProjectLabelSettings')).ProjectLabelSettings,
}));
const ProjectOverview = lazy(async () => ({
  default: (await import('~/views/ProjectOverview')).ProjectOverview,
}));
const ProjectShell = lazy(async () => ({
  default: (await import('~/views/ProjectShell')).ProjectShell,
}));
const ProjectStatusSettings = lazy(async () => ({
  default: (await import('~/features/projects/ProjectStatusSettings')).ProjectStatusSettings,
}));
const ProjectUpdateSettings = lazy(async () => ({
  default: (await import('~/views/ProjectUpdateSettings')).ProjectUpdateSettings,
}));
const Projects = lazy(async () => ({ default: (await import('~/views/Projects')).Projects }));
const Pulse = lazy(async () => ({ default: (await import('~/views/Pulse')).Pulse }));
const PulseSettings = lazy(async () => ({
  default: (await import('~/views/PulseSettings')).PulseSettings,
}));
const SavedView = lazy(async () => ({ default: (await import('~/views/SavedView')).SavedView }));
const Search = lazy(async () => ({ default: (await import('~/views/Search')).Search }));
const SentrySettings = lazy(async () => ({
  default: (await import('~/views/SentrySettings')).SentrySettings,
}));
const Sessions = lazy(async () => ({ default: (await import('~/views/Sessions')).Sessions }));
const SlaSettings = lazy(async () => ({
  default: (await import('~/views/SlaSettings')).SlaSettings,
}));
const SlackSettings = lazy(async () => ({
  default: (await import('~/views/SlackSettings')).SlackSettings,
}));
const TeamHome = lazy(async () => ({ default: (await import('~/views/TeamHome')).TeamHome }));
const TeamSettings = lazy(async () => ({
  default: (await import('~/views/TeamSettings')).TeamSettings,
}));
const TeamsSettings = lazy(async () => ({
  default: (await import('~/views/TeamsSettings')).TeamsSettings,
}));
const Templates = lazy(async () => ({ default: (await import('~/views/Templates')).Templates }));
const Trash = lazy(async () => ({ default: (await import('~/views/Trash')).Trash }));
const Triage = lazy(async () => ({ default: (await import('~/views/Triage')).Triage }));
const UserView = lazy(async () => ({ default: (await import('~/views/UserView')).UserView }));
const Webhooks = lazy(async () => ({ default: (await import('~/views/Webhooks')).Webhooks }));
const WorkspaceSettings = lazy(async () => ({
  default: (await import('~/views/WorkspaceSettings')).WorkspaceSettings,
}));

/**
 * The component gallery, in development builds and nowhere else.
 *
 * The ternary is what keeps it out of production, and it is deliberately written so that
 * the bundler can see the answer. Vite substitutes `import.meta.env.DEV` with the literal
 * `false` before Rollup runs, at which point this is `false ? import(…) : null` — an
 * unreachable dynamic import, which Rollup drops along with the module behind it and its
 * stylesheet. The gallery is therefore absent from a production bundle rather than merely
 * unreachable in one, and `pnpm vite build` is the check: nothing in dist/ mentions it.
 *
 * `lazy` rather than a static import for the same reason. A static import would put the
 * gallery in the entry chunk's module graph and rely on tree-shaking to notice the CSS
 * module side effect is unwanted, which is a thing to hope for rather than a thing to
 * rely on.
 */
const DevGallery = import.meta.env.DEV
  ? lazy(async () => ({ default: (await import('~/views/Gallery')).Gallery }))
  : null;

export function App() {
  /*
    Before everything, and matched against the address bar rather than declared as a Route.

    The gallery's whole value is that it renders on a cold browser with no account: no
    session, no workspace, no replica, no sync engine. Every Route in this file is inside
    Boot, and Boot's first act is to ask whether there is a session — so a Route could not
    have been it. Even the `hasServer()` question below is one the gallery has no business
    answering, since it makes no requests at all.
  */
  if (DevGallery !== null && window.location.pathname === '/gallery') {
    return (
      <Suspense fallback={null}>
        <DevGallery />
      </Suspense>
    );
  }

  // Before the router, because there is nothing to route to.
  //
  // A desktop app with no server configured cannot sign in, cannot bootstrap and cannot
  // render a single screen that means anything — every one of them would fail on its first
  // request with a network error that says nothing about the actual problem. Asking the
  // question first is both simpler and the only honest thing to show. Always true on the
  // web, where the page was served by its own API.
  if (!hasServer()) return <ConnectServer />;

  return (
    <BrowserRouter>
      <KeymapProvider>
        <Boot
          renderSignedOut={({ onSignedIn }) => (
            /* Landing and Pricing are split out of the entry chunk, so the anonymous routes
               need a boundary to suspend against too. `null` rather than a skeleton here:
               these are whole marketing pages, and a page-shaped shimmer for the few
               milliseconds a chunk takes reads as a layout glitch rather than as loading. */
            <Suspense fallback={null}>
              <Routes>
                <Route path="/" element={<Landing />} />
                {/* Same page, bookmarkable even after a tester has a session — see
                  SignedInShell. Anonymous `/` is the marketing surface; authenticated `/`
                  is still the first team's issue list. */}
                <Route path="/welcome" element={<Landing />} />
                <Route path="/downloads" element={<Downloads />} />
                {/* Declared before the catch-all, which renders the sign-in form: without
                  this route /pricing showed a password field to somebody who had asked
                  what it costs. Also routed in SignedInShell — see the note there. */}
                <Route path="/pricing" element={<Pricing />} />
                <Route path="/signin" element={<SignIn onSignedIn={onSignedIn} />} />
                <Route path="/signup" element={<SignUp onSignedIn={onSignedIn} />} />
                {/* The invitation link is followed from an email, so it has to survive
                  landing on a signed-out browser rather than bouncing to /signin and
                  losing the token. */}
                <Route
                  path="/invite/:token"
                  element={<AcceptInviteAndEnter onJoined={onSignedIn} />}
                />
                <Route path="/ask/:token" element={<AskFormPage />} />
                {/* Unknown paths stay on sign-in so a deep link like /team/ENG is still
                  the URL after the session is restored. */}
                <Route path="*" element={<SignIn onSignedIn={onSignedIn} />} />
              </Routes>
            </Suspense>
          )}
          renderNoWorkspace={({ onCreated }) => (
            <Suspense fallback={null}>
              <Routes>
                <Route
                  path="/invite/:token"
                  element={<AcceptInviteAndEnter onJoined={onCreated} />}
                />
                <Route path="/ask/:token" element={<AskFormPage />} />
                <Route path="*" element={<CreateWorkspace onCreated={onCreated} />} />
              </Routes>
            </Suspense>
          )}
        >
          <DeepLinks />
          {/*
            The outer boundary, and the reason there are two.

            This one catches what takes the chrome with it — a throw in the shell itself, in
            the nav, in a provider — where there is no sidebar left to keep alive and the only
            honest offer is a reload. It has no `resetKey`, because when the shell is what
            crashed there is nowhere to navigate to that would not crash on the way. The inner
            one, around the routed view below, is the one that recovers.
          */}
          <ErrorBoundary title="Polaris crashed">
            <SignedInShell />
          </ErrorBoundary>
          {/*
            Mounted once, outside the routes, because an undo has to outlive the screen the
            action was taken on: deleting an issue from its own detail page navigates away,
            and a toast that unmounted with the page would take the only way back with it.
            Mounting a second one throws at startup — the keymap registry refuses the
            duplicate `undo.last` binding — which is the intended way to find out.
          */}
          <UndoToast />
          {/*
            And the other toast host, mounted once for the same reason: the mutation whose
            failure it reports is very often the one that navigated away from the screen that
            made it. It is a separate surface from the undo toast on purpose — see
            features/toast/toast.ts — because the two make different promises about how many
            messages are visible at a time.
          */}
          <ToastHost />
        </Boot>
      </KeymapProvider>
    </BrowserRouter>
  );
}

/**
 * Workspace chrome, or the marketing page at `/welcome`.
 *
 * Authenticated `/` still honours Preferences (first team, My Issues, Inbox, Drafts).
 * `/welcome` is the way to look at the poster while signed in, without signing out.
 *
 * Exported for its test, which covers the auth paths below without booting a workspace.
 */
export function SignedInShell() {
  const { pathname } = useLocation();
  /*
    The address the session was created at, which is not an address the product has.

    Signing in does not navigate: the signed-out catch-all leaves the URL alone on purpose,
    so a deep link like /team/ENG survives the form, and social sign-in comes back to
    /signin because that is the redirect URI registered with the provider. Both leave the
    browser sitting on an auth path the moment the session appears, and the catch-all at the
    bottom of this shell answered that with "Nothing in this workspace answers to /signin" —
    a 404 as the first thing seen after a sign-in that worked.

    Replaced rather than pushed, so Back leads to wherever the person came from rather than
    to the same dead end.
  */
  if (pathname === '/signin' || pathname === '/signup') return <Navigate to="/" replace />;
  // The packaged desktop app boots at app://polaris/index.html, so the entry document is the
  // first pathname the router sees — including right after sign-in. It is not a route.
  if (pathname === '/index.html') return <Navigate to="/" replace />;
  if (pathname === '/welcome') return <Landing />;
  if (pathname === '/downloads') return <Downloads />;
  /*
    Pricing is routed for signed-in people too, and outside AppShell for the same reason
    /welcome is: it is a public page, and the sidebar behind it would belong to a workspace
    the reader is deciding whether to keep paying for.

    Not optional. Every paywall in the product now links here — see
    features/admin/entitlements.ts — and inside the shell the catch-all below would have
    swallowed /pricing and dropped the reader on their own issue list, which reads as the
    upgrade link being broken.
  */
  if (pathname === '/pricing') return <Pricing />;
  if (pathname === '/oauth/authorize') return <OAuthAuthorize />;
  if (pathname.startsWith('/ask/')) return <AskFormPage />;
  // An invitation link is followed from an email, on whatever browser the email was opened
  // in — and that browser is very often already signed in to the workspace the person
  // already works in. Without this the link falls through to the catch-all below and lands
  // them silently back on their own issue list, invitation unspent and nothing said.
  if (pathname.startsWith('/invite/')) return <AcceptInviteHere />;
  // Outside the shell for the reason the invitation is: the sidebar would belong to the
  // workspace being left, and this page is about making the next one.
  if (pathname === '/workspaces/new') return <CreateWorkspaceHere />;

  return (
    <AppShell
      renderCreateIssue={({ open, onClose, seed, onFiling, onCreated }) => (
        <CreateIssueModal
          open={open}
          onClose={onClose}
          seed={seed}
          onFiling={onFiling}
          onCreated={onCreated}
        />
      )}
      renderCreateProject={({ open, onClose }) => (
        <CreateProjectModal open={open} onClose={onClose} />
      )}
      renderCreateInitiative={({ open, onClose }) => (
        <CreateInitiativeModal open={open} onClose={onClose} />
      )}
      renderCreateCustomer={({ open, onClose }) => (
        <CreateCustomerModal open={open} onClose={onClose} />
      )}
      renderCreateCustomerRequest={({ open, onClose }) => (
        <CreateCustomerRequestModal open={open} onClose={onClose} />
      )}
      renderCreateDashboard={({ open, onClose }) => (
        <CreateDashboardModal open={open} onClose={onClose} />
      )}
      renderCreateDocument={({ open, onClose }) => (
        <CreateDocumentModal open={open} onClose={onClose} />
      )}
    >
      {/*
        The inner boundary, keyed on the path.

        Its job is the opposite of the outer one's: keep everything *except* the pane alive.
        The sidebar, the keymap, the sync engine and the connection indicator all survive a
        screen that threw, so the recovery is pressing `G` `I` rather than reloading the
        application — and because `resetKey` is the pathname, navigating away is itself the
        reset. A crash is then an incident rather than a state the session is stuck in.

        Suspense sits inside it rather than outside, so a chunk that fails to load — an
        offline reload against a deployed build whose assets have rotated — surfaces as the
        crash card with a Reload rather than as a permanently blank pane.
      */}
      <ErrorBoundary resetKey={pathname} action={<GoHome />}>
        <Suspense fallback={<RouteFallback variant={fallbackVariantFor(pathname)} />}>
          <Routes>
            <Route path="/" element={<HomeRedirect />} />
            <Route path="/my-issues" element={<MyIssues />} />
            <Route path="/my-issues/created" element={<MyIssues />} />
            <Route path="/my-issues/subscribed" element={<MyIssues />} />
            <Route path="/my-issues/activity" element={<MyIssues />} />
            <Route path="/inbox" element={<Inbox />} />
            <Route path="/pulse" element={<Pulse />} />
            <Route path="/search" element={<Search />} />
            <Route path="/drafts" element={<Drafts />} />
            <Route path="/new" element={<CreateIssueFromUrl />} />
            <Route path="/projects" element={<Projects />} />
            {/* The workspace-wide list. The team and project routes below keep their
                narrower scope; this one is what the sidebar row points at. */}
            <Route path="/documents" element={<Documents />} />
            <Route
              path="/initiatives"
              element={
                <MembersOnly>
                  <Initiatives />
                </MembersOnly>
              }
            />
            <Route
              path="/initiative/:initiativeId"
              element={
                <MembersOnly>
                  <InitiativeShell />
                </MembersOnly>
              }
            >
              <Route index element={<InitiativeDetail />} />
              <Route path="activity" element={<InitiativeActivity />} />
            </Route>
            <Route path="/customers" element={<Customers />} />
            <Route path="/customer/:customerId" element={<CustomerDetail />} />
            <Route
              path="/dashboards"
              element={
                <MembersOnly>
                  <Dashboards />
                </MembersOnly>
              }
            />
            <Route
              path="/dashboard/:dashboardId"
              element={
                <MembersOnly>
                  <DashboardDetail />
                </MembersOnly>
              }
            />
            <Route path="/view/:viewId" element={<SavedView />} />
            <Route path="/label/:labelId" element={<LabelView />} />
            <Route path="/user/:userId" element={<UserView />} />
            <Route path="/team/:teamKey" element={<IssueList />} />
            <Route path="/team/:teamKey/home" element={<TeamHome />} />
            <Route path="/team/:teamKey/new" element={<CreateIssueFromUrl />} />
            <Route path="/team/:teamKey/projects" element={<Projects />} />
            <Route path="/team/:teamKey/cycles" element={<Cycles />} />
            <Route path="/team/:teamKey/triage" element={<Triage />} />
            <Route path="/team/:teamKey/archives" element={<Archives />} />
            <Route path="/team/:teamKey/documents" element={<Documents />} />
            <Route path="/team/:teamKey/settings" element={<TeamSettings />} />
            <Route path="/issues/:identifiers" element={<AdHocIssues />} />
            <Route path="/issue/:identifier" element={<IssueDetail />} />
            <Route path="/project/:projectId" element={<ProjectShell />}>
              <Route index element={<ProjectOverview />} />
              <Route path="issues" element={<ProjectIssues />} />
              <Route path="view/:viewId" element={<ProjectAttachedView />} />
              <Route path="activity" element={<ProjectActivity />} />
              {/* Inside the shell, not beside it: routed as a sibling, opening a project's
                  documents dropped the header, the tabs and the properties rail, so the
                  reader left the project by clicking one of its own tabs. */}
              <Route path="documents" element={<Documents />} />
            </Route>
            <Route path="/document/:documentId" element={<DocumentDetail />} />
            <Route path="/cycle/:cycleId" element={<CycleDetail />} />
            {/*
          The door into settings, and the only route here that belongs to no screen.

          It used to render the workspace general form, which is admin-only — so a member
          following `G S`, or the Settings entry in the workspace menu, arrived at "Only
          admins can open this". Profile is the one settings page every role has, including
          a guest, so that is where the mode opens.
        */}
            <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
            <Route
              path="/settings/workspace"
              element={
                <AdminOnly>
                  <WorkspaceSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/billing"
              element={
                <AdminOnly>
                  <BillingSettings />
                </AdminOnly>
              }
            />
            <Route path="/settings/profile" element={<ProfileSettings />} />
            <Route
              path="/settings/members"
              element={
                <MembersOnly>
                  <MemberSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/labels"
              element={
                <MembersOnly>
                  <LabelSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/project-labels"
              element={
                <AdminOnly>
                  <ProjectLabelSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/initiative-labels"
              element={
                <AdminOnly>
                  <InitiativeLabelSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/project-statuses"
              element={
                <AdminOnly>
                  <ProjectStatusSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/project-updates"
              element={
                <AdminOnly>
                  <ProjectUpdateSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/pulse"
              element={
                <AdminOnly>
                  <PulseSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/customers"
              element={
                <AdminOnly>
                  <CustomerRequestSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/slas"
              element={
                <AdminOnly>
                  <SlaSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/audit-log"
              element={
                <AdminOnly>
                  <AuditLog />
                </AdminOnly>
              }
            />
            <Route path="/settings/notifications" element={<NotificationSettings />} />
            <Route path="/settings/preferences" element={<Preferences />} />
            <Route
              path="/settings/templates"
              element={
                <MembersOnly>
                  <Templates />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/api-keys"
              element={
                <MembersOnly>
                  <ApiKeys />
                </MembersOnly>
              }
            />
            <Route path="/settings/sessions" element={<Sessions />} />
            <Route path="/settings/authorised-apps" element={<AuthorisedApps />} />
            <Route
              path="/settings/mcp"
              element={
                <MembersOnly>
                  <McpSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/asks"
              element={
                <MembersOnly>
                  <AskSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/oauth-apps"
              element={
                <AdminOnly>
                  <OAuthApps />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/integrations"
              element={
                <MembersOnly>
                  <IntegrationDirectory />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/webhooks"
              element={
                <AdminOnly>
                  <Webhooks />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/github"
              element={
                <AdminOnly>
                  <GitHubSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/gitlab"
              element={
                <AdminOnly>
                  <GitLabSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/sentry"
              element={
                <AdminOnly>
                  <SentrySettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/slack"
              element={
                <AdminOnly>
                  <SlackSettings />
                </AdminOnly>
              }
            />
            <Route
              path="/settings/import"
              element={
                <MembersOnly>
                  <ImportSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/export"
              element={
                <MembersOnly>
                  <ExportSettings />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/trash"
              element={
                <MembersOnly>
                  <Trash />
                </MembersOnly>
              }
            />
            <Route
              path="/settings/deleted-teams"
              element={
                <MembersOnly>
                  <DeletedTeams />
                </MembersOnly>
              }
            />
            {/* The wildcard is the `/new` segment: creating a team is an address rather
                than component state, so the empty-workspace screen can navigate straight to
                it and a person can send somebody the link. */}
            <Route
              path="/settings/teams/*"
              element={
                <MembersOnly>
                  <TeamsSettings />
                </MembersOnly>
              }
            />
            {/* An unknown path says so rather than rewriting itself.

            It used to redirect to the user's own issue list, which is the same argument
            `AdminOnly` below rejects for members: bouncing silently "reads as a broken link
            rather than an answer", and it destroys the evidence — the address the user
            actually followed — on the way. The signed-out catch-all still redirects, because
            there the intent is different: it is holding a deep link until there is a session
            to open it with. */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    </AppShell>
  );
}

/**
 * A screen the workspace has and a guest does not.
 *
 * A guest is team-scoped: no workspace-wide surfaces — initiatives, dashboards, customers,
 * Pulse — and no settings beyond their own account. See
 * `docs/01-features/17-admin-security-permissions.md`, "Guests".
 *
 * The role is asked of the session and never of the replica. A guest's replica carries no
 * `user` rows at all — the directory is workspace-scoped and `sync.go` does not hand it to
 * guests — so `useViewer()` is permanently null for exactly the person these gates exist
 * to exclude, and the three leaks fixed before this one were all that null being read as
 * "not a guest". `useViewerRole` answers from the session query, which answers for
 * everybody.
 *
 * `null` renders the screen rather than redirecting: it means the session has not answered
 * yet, and bouncing a member off Settings for the width of one round trip would be a bug
 * of its own. The nav that points here reads the same unknown the other way, as closed, so
 * nothing offers the door until the answer is in — this is the second lock on a URL typed
 * by hand, and the server is the third.
 */
function MembersOnly({ children }: { children: ReactNode }) {
  const role = useViewerRole();
  if (role === 'guest') return <Navigate to="/" replace />;
  return <>{children}</>;
}

/**
 * A workspace administration screen, which a plain member does not get either.
 *
 * `MembersOnly` was the only wrapper here, so every Administration route was open to
 * anybody who was not a guest — and the sidebar named them all, because `showAdminSettings`
 * in `AppShell` was assigned `notGuest`. The role table in
 * `docs/01-features/17-admin-security-permissions.md` gives Member "no workspace
 * administration pages", and the server agrees: everything behind these routes answers to
 * `Role.IsAdmin()`. Reached as a member, `/settings/webhooks` drew a page shell, a New
 * webhook button and "Webhooks could not be fetched. Only admins can read them."
 *
 * Which routes are wrapped is decided by what the server does, not by which sidebar block a
 * screen sits in. Members, Labels, Templates, API keys, MCP, Asks, Integrations, Export,
 * Trash and Deleted teams all carry something a non-admin may actually do, and stay on
 * `MembersOnly`. Import stays there too, beside Export: a member who types the address
 * gets the page, and the page says that starting one is an administrator's job. The
 * server is what enforces it. Wrapping the route in `AdminOnly` would replace that
 * sentence with the generic administration refusal.
 *
 * The two refusals differ because the two audiences do. A guest is sent home, as every
 * other guest gate here does: they have no business knowing the page exists. A member is
 * told, in place — they can see the entry in a colleague's screen share and type the
 * address, and bouncing them to the issue list silently reads as a broken link rather than
 * an answer.
 *
 * `null` — the session has not answered — renders the screen, for the same reason
 * `MembersOnly` does: bouncing an admin off their own settings for the width of one round
 * trip would be a bug of its own, and the nav reads the same unknown the other way, as
 * closed. The server is the lock; this is the sign on the door.
 */
function AdminOnly({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const role = useViewerRole();
  if (role === 'guest') return <Navigate to="/" replace />;
  if (role === 'member') {
    return (
      <EmptyState
        title="Only admins can open this"
        description="This is a workspace administration page. Ask an admin of this workspace if something here needs changing."
        action={
          <Button onClick={() => void navigate('/settings/profile')}>Your own settings</Button>
        }
      />
    );
  }
  return <>{children}</>;
}

/**
 * An invitation followed by somebody who is not in a workspace yet — no account at all, or
 * an account with nothing in it.
 *
 * The boot sequence carries on in place from here; there is no replica to tear down. What
 * this adds is leaving the URL behind, which is not optional: the shell that is about to
 * mount has its own `/invite/:token` route, and a token still sitting in the address bar
 * would render the join screen a second time, on top of a workspace that had just been
 * joined and an invitation that had just been spent.
 */
function AcceptInviteAndEnter({ onJoined }: { onJoined: (workspaceId?: string) => void }) {
  const navigate = useNavigate();
  return (
    <AcceptInvite
      onAccepted={(workspaceId) => {
        void navigate('/', { replace: true });
        onJoined(workspaceId);
      }}
    />
  );
}

/**
 * An invitation followed by somebody who is already inside a workspace.
 *
 * Outside `AppShell`, because joining is not something done from within a workspace — the
 * sidebar behind it would be the *other* one's.
 *
 * Accepting reloads rather than swapping the workspace in place. Everything on this screen
 * belongs to the workspace being left — the replica, the engine, the keymap, the remembered
 * route — and reopening from boot is the only way to be sure none of it is carried across.
 * Remembering the new workspace first is what makes that load land in the one just joined
 * instead of dropping the person back where they started.
 */
/**
 * Creating another workspace from inside one.
 *
 * The same form first run uses, opened from the workspace menu. Once the server has made it,
 * this switches straight into it — landing on `/` there, since `/workspaces/new` is not a
 * page anybody wants to come back to.
 */
function CreateWorkspaceHere() {
  const session = useWorkspaceSession();
  return (
    <Suspense fallback={null}>
      <CreateWorkspace
        onCreated={(workspaceId) => {
          if (workspaceId === undefined) {
            location.assign('/');
            return;
          }
          void session.switchTo(workspaceId);
        }}
        footer={<Link to="/">Back to {currentWorkspaceName(session)}</Link>}
      />
    </Suspense>
  );
}

function currentWorkspaceName(session: ReturnType<typeof useWorkspaceSession>): string {
  return session.workspaces.find((w) => w.id === session.currentId)?.name ?? 'your workspace';
}

function AcceptInviteHere() {
  return (
    <Routes>
      <Route
        path="/invite/:token"
        element={
          <AcceptInvite
            onAccepted={(workspaceId) => {
              if (workspaceId !== undefined) rememberWorkspace(workspaceId);
              location.assign('/');
            }}
          />
        }
      />
    </Routes>
  );
}

/**
 * The way out of a crashed pane, offered beside Reload.
 *
 * A component rather than an inline element because `ErrorBoundary` is a class and cannot
 * call `useNavigate` for itself, and because a full page load is exactly what this is trying
 * to avoid: the shell, the keymap and the sync engine are all still alive behind the card.
 */
function GoHome() {
  const navigate = useNavigate();
  return <Button onClick={() => void navigate('/')}>Go home</Button>;
}

/**
 * An address the product does not have.
 *
 * It quotes the path back, because the only person who can act on a 404 is the one holding
 * the link, and "Page not found" without saying which page is a dead end dressed as an
 * answer.
 *
 * Exported for its test, which would otherwise have to boot the whole shell to reach the one
 * route that renders it.
 */
export function NotFound() {
  const { pathname } = useLocation();
  const navigate = useNavigate();

  useDocumentTitle(['Page not found']);

  return (
    <EmptyState
      title="Page not found"
      description={`Nothing in this workspace answers to ${pathname}.`}
      action={<Button onClick={() => void navigate('/')}>Go home</Button>}
    />
  );
}

/**
 * Sends the user to the view they asked to land on.
 *
 * The default is still the first team's issue list — that is the product — but Preferences
 * can point launch at My Issues, Inbox or Drafts instead. A missing team still falls
 * through to the empty-state rather than inventing a dashboard.
 */
function HomeRedirect() {
  const prefs = getPrefs();
  if (prefs.homeView === 'my-issues') return <Navigate to="/my-issues" replace />;
  if (prefs.homeView === 'inbox') return <Navigate to="/inbox" replace />;
  if (prefs.homeView === 'drafts') return <Navigate to="/drafts" replace />;
  return <FirstTeam />;
}

/**
 * Sends the user to their first team's issue list.
 *
 * Authenticated `/` is a real list rather than an empty dashboard, because the issue list
 * IS the product and anything else is a screen to click through on the way to it. The
 * marketing page lives on anonymous `/` and on `/welcome`.
 */
function FirstTeam() {
  const navigate = useNavigate();
  const teams = useQuery(
    (store) => [...store.teams.values()].sort((a, b) => a.key.localeCompare(b.key)),
    ['team'],
  );
  const first = teams[0];
  /*
    A workspace with no team is a first run, not an unbuilt feature.

    This rendered `<NotYet feature="A team" milestone="create one in settings" />` — which
    drew "A team / Not built yet — scheduled for create one in settings." at the authenticated
    landing address, inside a `role="status"` live region that announced the whole thing on
    arrival. It was ungrammatical, untrue, and offered nothing to press. Teams are the thing
    everything else in the product hangs off, so the one screen that says a workspace has none
    is the one screen that has to offer making one.
  */
  if (!first) {
    return (
      <EmptyState
        title="No teams yet"
        description="Teams hold issues, cycles and projects. Create one to get started."
        action={<Button onClick={() => void navigate('/settings/teams/new')}>Create team</Button>}
      />
    );
  }
  return <Navigate to={`/team/${first.key}`} replace />;
}

/**
 * Routes deep links from the desktop shell.
 *
 * A no-op subscription on the web, where the browser handles the URL itself. Mounted
 * inside the router because it needs `useNavigate`, and inside Boot because a deep link
 * that arrives before the workspace is open has nowhere to navigate to.
 */
function DeepLinks() {
  const navigate = useNavigate();
  useEffect(() => onDeepLink((route) => void navigate(route)), [navigate]);
  return null;
}
