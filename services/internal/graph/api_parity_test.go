package graph_test

import (
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/vektah/gqlparser/v2"
	"github.com/vektah/gqlparser/v2/ast"

	"github.com/peixotolabs/polaris/services/internal/domain"
)

// Acceptance test 9 in docs/07-milestones/00-milestone-0.md:
//
//	Every M0 mutation is reachable from a personal API key over POST /graphql with the
//	same result as the UI. There is no endpoint the web app uses that the API does not
//	expose.
//
// That promise is the load-bearing architectural constraint of the whole product — the
// integrations, the agents and the mobile clients all sit on the same API the web app
// uses — and it is exactly the kind of promise that erodes one convenient shortcut at a
// time. This test makes the erosion fail the build.
//
// It works by reflection over the domain API rather than by a hand-maintained list,
// because a hand-maintained list is itself something somebody has to remember to update,
// which is the failure being prevented.

// notInTheAPI names domain methods that deliberately have no GraphQL mutation, each with
// the reason. Anything not listed here and not in the schema fails the test.
//
// Adding an entry is a decision that should be argued for in review, which is the point
// of making it a visible edit to this map rather than a silent omission.
var notInTheAPI = map[string]string{
	// Both are writes, and both are deliberately unreachable from the public API. The plan is
	// a fact about a subscription rather than something a request may set — the same rule
	// testutil/fixture.go states about the column it writes. Exposing either would let a
	// caller put their own workspace on any plan.
	"ApplySubscription": "billing only: applies a provider subscription to a workspace's plan",
	"SweepLapsedPlans":  "worker cron: marks and clears plan_lapsed_at past the grace window",

	// Auth is REST, not GraphQL: sign-in has to set an HttpOnly cookie, and a GraphQL
	// mutation that sets cookies as a side effect is both surprising and impossible to
	// express in the schema.
	// Both agent writes are reachable, just not under these names. Approving and declining
	// a proposal are applyAgentProposal and rejectAgentProposal, which go through the
	// executor so the approved steps actually run — a mutation that only flipped the
	// column would mark work done without doing it. The sweep is a cron.
	"MarkAgentProposal":  "reached as applyAgentProposal / rejectAgentProposal (see composite below)",
	"SweepAgentSessions": "worker cron: retention, and requeueing runs that died mid-turn",
	// The agent's internals. None is a write a caller performs: the run claims a
	// conversation, resolves whose permissions it acts with, mints the agent's own user
	// row on first use, and is told at start-up whether a provider exists at all.
	// Credit accounting. A charge is a consequence of a run rather than something a caller
	// asks for, the pre-flight check is a read the run performs on itself, and the metering
	// switch is process config. Adding credits IS a caller action, and is grantAgentCredits.
	"ChargeAgentRun":          "internal: charged from the provider's reported usage after a turn",
	"CheckAgentCredits":       "internal: the run's own pre-flight, before any model call",
	"SetAgentMetered":         "process config: whether this deployment meters, set at start-up",
	"StartAgentRunFor":        "internal: the interactive claim, taken by the streaming endpoint",
	"EnsureAgentIdentity":     "internal: mints the workspace's agent user on first use",
	"ResolvePrincipalForUser": "internal: a queued run has a user id and no request to resolve one from",
	"SetAgentEnabled":         "process config: whether a model provider is configured, set at start-up",
	"AddAgentTurn":            "written by a run, not a request: internal/agent stores what the model answered",
	"MarkAgentSessionFailed":  "written by a run when it gives up; there is no turn to show, only a reason",
	"StartQueuedAgentRun":     "worker claim: takes the oldest queued conversation, FOR UPDATE SKIP LOCKED",
	"StartDueDelegatedRun":    "worker cron: claims one due built-in delegation and opens its session",
	"EnsureAgentIdentities":   "worker cron: mints the built-in agent for workspaces that predate it",
	// The external runner. These are the POST /runner/v1 routes an installed app polls;
	// a GraphQL mutation would put the same queue on the session API the product's own
	// client uses, which is the wrong caller.
	"StartRunnerClaim":    "POST /runner/v1/claim — an external runner takes its oldest due delegation",
	"MarkRunnerHeartbeat": "POST /runner/v1/runs/{id}/heartbeat — keeps an external run from being requeued",
	"CreateRunnerComment": "POST /runner/v1/runs/{id}/events — the runner posts a comment as the agent",
	"MarkRunnerFinished":  "POST /runner/v1/runs/{id}/finish — the runner reports how the run ended",

	// Registration is unauthenticated by specification (RFC 7591): the client is asking
	// for an identity before anybody has signed in, so there is no session for a GraphQL
	// request to carry. The sweep behind it is a cron, like SweepLapsedPlans above.
	"RegisterDynamicClient":   "POST /oauth/register — RFC 7591, unauthenticated by specification",
	"SweepIdleDynamicClients": "worker cron: expires self-registered clients nobody came back for",

	"Register":         "POST /auth/register",
	"SignInWithSocial": "POST /auth/oidc/{provider} — same cookie, same reason",
	"Login":            "POST /auth/login",
	"LoginDev":         "POST /auth/dev-session — loopback-only cookie mint; never GraphQL",
	"RefreshSession":   "POST /auth/refresh",
	"RevokeSession":    "POST /auth/logout",
	"CreateWorkspace":  "POST /auth/workspaces — there is no workspace to scope it to yet",
	"AcceptInvite":     "POST /auth/invites/accept — same reason",

	// Server-side only. No caller outside the process should be able to invoke these.
	"PruneChangeLog":            "worker cron",
	"PruneIdempotencyKeys":      "worker cron",
	"PruneExpiredSessions":      "worker cron",
	"PruneWebhookDeliveries":    "worker cron",
	"PruneDrafts":               "worker cron",
	"EnsureChangeLogPartitions": "worker cron",
	"RevokeAllSessions":         "kills every device including this one; the settings screen uses RevokeOtherSessions",
	"ExchangeOauthToken":        "POST /oauth/token",
	"RevokeOauthToken":          "POST /oauth/revoke",
	// The retention sweep. Deliberately not reachable by a caller: its cutoff is
	// IssueRestoreWindow and nothing else, and a mutation that let somebody choose it would
	// be a way to defeat the recovery window the trash exists to be. What a caller can do —
	// empty their own workspace's trash, admin-only — is purgeDeletedIssues.
	"PurgeExpiredIssues":    "worker cron",
	"SweepDueNotifications": "worker cron",

	// Not a mutation at all — it matches the "Resolve" verb but reads a principal. It is
	// called by the auth middleware and the socket handshake, never by a caller.
	"ResolvePrincipal": "a read; the verb prefix is a false positive",
	// Also a read. It asks across every workspace an account belongs to, which a GraphQL
	// request — a principal inside one workspace — cannot express; GET /auth/resolve serves it.
	"ResolveIdentifierAcrossWorkspaces": "a read across the account's workspaces; served by GET /auth/resolve",

	"SetGitHubCommentPoster": "composition root: wires the GitHub HTTP client, not a caller mutation",
	"SetGitLabCommentPoster": "composition root: wires the GitLab HTTP client, not a caller mutation",
	"SetFileStore":           "composition root: wires object storage for paste/drop uploads, not a caller mutation",

	// Multipart uploads are not GraphQL: the browser posts a file body, and the download
	// URL is a capability token so <img> and a new tab work without a Bearer header.
	"UploadImage": "POST /files/upload — multipart image upload for paste/drop",

	// M1 scope. Listed so the omission is a decision rather than an oversight.
	"InviteToWorkspace": "M1: the invite UI ships with member management",
	"RevokeInvite":      "M1",
}

// mutatingPrefixes are the verbs that mark a domain method as a write.
var mutatingPrefixes = []string{
	"Create", "Update", "Delete", "Archive", "Set", "Add", "Remove", "Clear",
	"Suspend", "Resolve", "Accept", "Decline", "Snooze", "Unsnooze", "Mark", "Revoke", "Invite", "Register", "Unregister", "Login",
	"Rotate", "Prune", "Ensure", "Refresh", "Purge", "Restore", "Retire", "Unretire", "Move", "Start", "Link", "Merge",
	"Leave", "Apply", "Sweep", "Send", "Grant", "Transfer",
}

func TestAPIParity_EveryDomainMutationIsReachableOverGraphQL(t *testing.T) {
	schema := loadSchema(t)

	mutationFields := map[string]bool{}
	if schema.Mutation != nil {
		for _, f := range schema.Mutation.Fields {
			mutationFields[strings.ToLower(f.Name)] = true
		}
	}
	if len(mutationFields) == 0 {
		t.Fatal("the schema declares no mutations at all")
	}

	svcType := reflect.TypeOf(&domain.Service{})
	var missing []string

	for i := range svcType.NumMethod() {
		name := svcType.Method(i).Name
		if !isMutating(name) {
			continue
		}
		if reason, ok := notInTheAPI[name]; ok {
			if reason == "" {
				t.Errorf("%s is excluded from the API with no reason given", name)
			}
			continue
		}
		if !mutationFields[strings.ToLower(name)] {
			missing = append(missing, name)
		}
	}

	for _, name := range missing {
		t.Errorf(
			"domain.Service.%s writes data but has no GraphQL mutation.\n"+
				"Every mutation the product performs must be reachable from the public API — that is\n"+
				"what stops integrations and agents becoming second-class. Either add a field to\n"+
				"schema/schema.graphql, or add %s to notInTheAPI with the reason it is exempt.",
			name, name)
	}
}

// TestAPIParity_NoOrphanedMutations catches the other direction: a schema field with
// nothing behind it. gqlgen would fail to build in that case, but only once somebody
// regenerates — this fails immediately and says why.
func TestAPIParity_EverySchemaMutationHasADomainMethod(t *testing.T) {
	schema := loadSchema(t)
	if schema.Mutation == nil {
		t.Fatal("the schema declares no Mutation type")
	}

	svcType := reflect.TypeOf(&domain.Service{})
	methods := map[string]bool{}
	for i := range svcType.NumMethod() {
		methods[strings.ToLower(svcType.Method(i).Name)] = true
	}

	// Schema fields whose resolver legitimately composes several domain calls rather than
	// mapping one-to-one.
	composite := map[string]string{
		"archiveworkflowstate": "domain.ArchiveWorkflowState",
		// Both go through domain.MarkAgentProposal and then run the approved steps via
		// internal/agent's executor. A mutation that only flipped the column would record
		// the work as done without doing it, so the composition is the point.
		"applyagentproposal":  "domain.MarkAgentProposal + agent.Executor",
		"rejectagentproposal": "domain.MarkAgentProposal",
	}

	for _, f := range schema.Mutation.Fields {
		name := strings.ToLower(f.Name)
		if methods[name] || composite[name] != "" {
			continue
		}
		t.Errorf("schema mutation %q has no matching domain.Service method — the field would resolve to nothing", f.Name)
	}
}

// TestAPIParity_MutationsCarryIdempotencyKeys asserts that every mutation a syncing client
// issues accepts clientId and opId.
//
// Without them a dropped response makes the client's outbox replay a write that already
// happened, and the user gets a duplicate they cannot account for. Workspace-configuration
// mutations are exempt: they are made by a person clicking a button in settings, not by a
// queue that replays.
func TestAPIParity_ClientMutationsAcceptIdempotencyKeys(t *testing.T) {
	schema := loadSchema(t)
	if schema.Mutation == nil {
		t.Fatal("the schema declares no Mutation type")
	}

	// The mutations a client queues in its offline outbox.
	needsKeys := map[string]bool{
		"createIssue": true, "updateIssue": true, "archiveIssue": true, "deleteIssue": true,
		"createComment": true, "updateComment": true, "resolveComment": true, "deleteComment": true,
	}

	for _, f := range schema.Mutation.Fields {
		if !needsKeys[f.Name] {
			continue
		}
		args := map[string]bool{}
		for _, a := range f.Arguments {
			args[a.Name] = true
		}
		if !args["clientId"] || !args["opId"] {
			t.Errorf("mutation %q is queued by the client but does not accept clientId and opId; "+
				"a retry after a dropped response would apply it twice", f.Name)
		}

		hasDirective := false
		for _, d := range f.Directives {
			if d.Name == "idempotent" {
				hasDirective = true
			}
		}
		if !hasDirective {
			t.Errorf("mutation %q should carry @idempotent so the schema itself documents that it is safe to retry", f.Name)
		}
	}
}

func loadSchema(t *testing.T) *ast.Schema {
	t.Helper()

	// Read from the repository rather than from a generated copy, so this asserts against
	// the contract as published.
	raw, err := os.ReadFile("../../../schema/schema.graphql")
	if err != nil {
		t.Fatalf("read schema: %v", err)
	}
	schema, gqlErr := gqlparser.LoadSchema(&ast.Source{Name: "schema.graphql", Input: string(raw)})
	if gqlErr != nil {
		t.Fatalf("parse schema: %v", gqlErr)
	}
	return schema
}

func isMutating(name string) bool {
	for _, prefix := range mutatingPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}
