package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/peixotolabs/polaris/services/internal/agent"
	"github.com/peixotolabs/polaris/services/internal/auth/oidc"
	"github.com/peixotolabs/polaris/services/internal/authz"
	"github.com/peixotolabs/polaris/services/internal/domain"
	"github.com/peixotolabs/polaris/services/internal/entitlement"
	stripein "github.com/peixotolabs/polaris/services/internal/integrations/stripe"
	"github.com/peixotolabs/polaris/services/internal/mcp"
	"github.com/peixotolabs/polaris/services/internal/platform"
)

// Deps is everything the router needs. Passed as a struct so adding a dependency does not
// churn every caller's argument list.
type Deps struct {
	Service *domain.Service
	Tokens  *Tokens
	Config  platform.Config

	// GraphQL is the gqlgen handler, wired by the caller so this package does not depend
	// on the generated executor.
	GraphQL http.Handler

	// Sync is the WebSocket hub handler. Nil in the api process, which does not serve it.
	Sync http.Handler

	// SocialProviders replaces the Google/Apple issuers. Tests only: it exists so the
	// sign-in path can be exercised against a fake issuer whose keys the test controls.
	// Production leaves it nil and gets the two constants in internal/auth/oidc.
	SocialProviders map[string]oidc.Provider

	// AgentRunner answers the in-app agent's conversations on the request, where somebody
	// is watching. Nil when no model provider is configured, and the streaming endpoint
	// says so rather than hanging.
	AgentRunner *agent.Runner

	// Revision is the git sha stamped into the binary at build time, reported on
	// GET /deployment so a deploy can be checked against the commit it claimed to ship.
	// Empty in tests and in a `go run` build, where there is no sha to stamp.
	Revision string

	// Limits carries the per-caller budgets. Passed in rather than built here because the
	// GraphQL handler needs the same instance: the complexity budget is charged from inside
	// gqlgen, and two limiters would each see half the traffic. Nil means no limiting.
	Limits *Limits
}

// NewRouter builds the HTTP surface.
//
// Everything lives under one hostname so the browser sees one origin: no CORS for
// first-party clients, cookies work everywhere, and the desktop app points at a single
// base URL. The reverse proxy routes these paths to this process; nothing here assumes a
// path prefix.
func NewRouter(d Deps) http.Handler {
	mux := http.NewServeMux()

	auth := &authHandlers{
		svc:       d.Service,
		tokens:    d.Tokens,
		publicURL: d.Config.PublicURL,
		// Secure cookies everywhere except plain-HTTP local development, where the
		// browser would silently drop them and sign-in would appear to do nothing.
		secure: !d.Config.IsDevelopment(),
		// Asked as the permissive question, so that anything other than an explicit
		// POLARIS_REGISTRATION_MODE=open leaves the server invite-only.
		openSignup:    d.Config.OpenSignupAllowed(),
		defaultPlan:   entitlement.Plan(d.Config.DefaultPlan),
		maxWorkspaces: d.Config.MaxWorkspacesPerAccount,
		limits:        d.Limits,
		devAutoLogin:  d.Config.DevAutoLoginAllowed(),
	}

	// --- health -----------------------------------------------------------------
	//
	// Checked before any authentication so a container healthcheck works, and kept free
	// of database access so that "is the process alive" and "is the database reachable"
	// stay separable during an incident.
	//
	// Neither carries a rate limit, deliberately. A probe that gets a 429 is a probe that
	// reports the process unhealthy and gets it restarted, which is a self-inflicted outage
	// caused by the thing that was supposed to prevent one — and the endpoints are a string
	// literal and a Ping, so there is nothing here worth protecting.
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok"))
	})

	// Not a health check: /healthz says the process is alive, this says what it is
	// configured to be. Same reasoning about rate limits applies — it reads no database
	// and holds nothing worth protecting. See deployment.go for why it is anonymous.
	deployment := &deploymentHandlers{cfg: d.Config, revision: d.Revision}
	mux.HandleFunc("GET /deployment", deployment.posture)

	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := d.Service.DB().Ping(ctx); err != nil {
			writeError(w, r, platform.Internal(err))
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ready"))
	})

	// --- auth -------------------------------------------------------------------
	//
	// Every one of these is reachable without a token, so every one of them carries the
	// per-address budget. register and login additionally charge a much tighter per-account
	// budget from inside the handler, where the address being attacked is known — see
	// Limits.LoginAttempt.
	//
	// register is reachable without a token but is not open: on a default install it admits
	// only somebody holding a valid invitation, or the very first account on an install that
	// has none. See the admission notes in internal/domain/account.go. The limiter still runs
	// first, so being refused costs the same budget as being let in.
	mux.Handle("POST /auth/register", d.Limits.Anonymous(http.HandlerFunc(auth.register)))
	mux.Handle("POST /auth/login", d.Limits.Anonymous(http.HandlerFunc(auth.login)))
	mux.Handle("POST /auth/refresh", d.Limits.Anonymous(http.HandlerFunc(auth.refresh)))
	// Registered only when the process opted in. A production binary, and a
	// self-host compose that forces the flag off, do not even have the path —
	// so a Host: localhost probe against a public install is a 404 from the mux
	// rather than a handler that has to remember to refuse.
	if auth.devAutoLogin {
		mux.Handle("POST /auth/dev-session", d.Limits.Anonymous(http.HandlerFunc(auth.devSession)))
	}
	mux.Handle("POST /auth/logout", d.Limits.Anonymous(http.HandlerFunc(auth.logout)))
	mux.Handle("GET /auth/workspaces", RequireAuth(http.HandlerFunc(auth.workspaces)))
	mux.Handle("POST /auth/workspaces", RequireAuth(http.HandlerFunc(auth.createWorkspace)))
	mux.Handle("GET /auth/resolve", RequireAuth(http.HandlerFunc(auth.resolveIdentifier)))
	mux.Handle("POST /auth/invites/accept", RequireAuth(http.HandlerFunc(auth.acceptInvite)))

	// Sign in with Google / Apple. Anonymous by construction — the whole point is that the
	// caller has no session yet — and rate limited like a password attempt. A provider this
	// deployment has not configured is not routed at all; `social.signIn` answers 404 for it
	// rather than pretending to try.
	social := &socialAuthHandlers{
		authHandlers: auth,
		verifier:     oidc.NewVerifier(nil, nil),
		providers:    socialProviders(d),
		// The Services ID the browser needs. Left unset this field is "", the endpoint
		// advertises Apple with no client id, and the button never renders — a zero value
		// that compiles, deploys, and is only visible from outside.
		appleWebClientID: d.Config.AppleWebClientID,
	}
	mux.Handle("POST /auth/oidc/{provider}", d.Limits.Anonymous(http.HandlerFunc(social.signIn)))
	mux.Handle("GET /auth/providers", d.Limits.Anonymous(http.HandlerFunc(social.available)))

	// --- the API ----------------------------------------------------------------
	//
	// The GraphQL limiter is inside RequireAuth, so everything that gets past it has a caller
	// to charge. The anonymous budget is OUTSIDE it, because RequireAuth answering 401 is not
	// free: Authenticate has already spent an indexed read per attempt in AuthenticateApiKey
	// or AuthenticateOauthToken on the way there. Without this wrapper a caller with no token
	// at all was charged to no bucket and got unlimited database round trips.
	//
	// Anonymous no-ops for an identified caller, so authenticated traffic is untouched and
	// only the unidentified path is metered by source address.
	//
	// The development-only GET has no auth guard and falls back to the source address, which
	// is the right answer for a playground.
	if d.GraphQL != nil {
		mux.Handle("POST /graphql", d.Limits.Anonymous(RequireAuth(d.Limits.GraphQL(d.GraphQL))))
		// GET is allowed so that the SDK and integrations can use persisted queries and
		// so a browser can hit the playground in development.
		if d.Config.IsDevelopment() {
			mux.Handle("GET /graphql", d.Limits.GraphQL(d.GraphQL))
		}
	}

	// --- sync -------------------------------------------------------------------
	mux.Handle("GET /sync/bootstrap",
		RequireWorkspace(d.Limits.Bootstrap(&bootstrapHandler{svc: d.Service})))
	if d.Sync != nil {
		// The socket authenticates itself with a hello frame rather than a header,
		// because browsers cannot set headers on a WebSocket handshake.
		//
		// Metered by address, which is the only identity that exists before the hello
		// frame. hub.Register runs only after a successful handshake, so a pre-auth
		// socket was counted by nothing at all — and each attempt costs a token verify
		// plus a principal read. A client stuck in a reconnect loop is a self-inflicted
		// flood on Postgres, and that loop is the failure mode this layer produces most.
		mux.Handle("GET /sync", d.Limits.Anonymous(d.Sync))
	}

	// One guard for all three inbound integrations. They share the same weakness — a
	// signature or token proves the sender and never the freshness — so they share the
	// answer rather than each growing their own.
	replay := platform.NewReplayGuard()

	github := &githubHandlers{
		svc:       d.Service,
		tokens:    d.Tokens,
		cfg:       d.Config,
		publicURL: d.Config.PublicURL,
		secure:    !d.Config.IsDevelopment(),
		replay:    replay,
	}
	// Inbound GitHub traffic is unauthenticated: the signature is the credential.
	// Anonymous budget, because a loop of unsigned posts would otherwise be free.
	mux.Handle("POST /webhooks/github", d.Limits.Anonymous(http.HandlerFunc(github.events)))
	mux.Handle("POST /webhooks/github/commits/{workspaceId}", d.Limits.Anonymous(http.HandlerFunc(github.commits)))
	mux.Handle("GET /auth/github/start", RequireWorkspace(http.HandlerFunc(github.oauthStart)))
	mux.Handle("GET /auth/github/callback", d.Limits.Anonymous(http.HandlerFunc(github.oauthCallback)))

	gitlab := &gitlabHandlers{svc: d.Service, replay: replay}
	mux.Handle("POST /webhooks/gitlab/{workspaceId}", d.Limits.Anonymous(http.HandlerFunc(gitlab.events)))

	// Billing. The webhook is anonymous because Stripe cannot hold a session; it
	// authenticates by signature instead, and refuses everything when no signing secret is
	// configured. The other three are the administrator's own screens.
	billing := &billingHandlers{
		svc: d.Service,
		client: stripein.NewClient(
			d.Config.StripeSecretKey, d.Config.StripeBaseURL, 20*time.Second),
		prices: stripein.PriceMap{
			Pro:        []string{d.Config.StripePriceProMonthly, d.Config.StripePriceProYearly},
			Enterprise: []string{d.Config.StripePriceEnterprise},
		},
		monthly:       d.Config.StripePriceProMonthly,
		yearly:        d.Config.StripePriceProYearly,
		webhookSecret: d.Config.StripeWebhookSecret,
		publicURL:     d.Config.PublicURL,
		automaticTax:  d.Config.StripeAutomaticTax,
		replay:        replay,
	}
	mux.Handle("POST /webhooks/stripe", d.Limits.Anonymous(http.HandlerFunc(billing.webhook)))
	mux.Handle("GET /billing/config", d.Limits.Anonymous(http.HandlerFunc(billing.config)))
	mux.Handle("GET /billing", RequireWorkspace(http.HandlerFunc(billing.state)))
	mux.Handle("POST /billing/checkout", RequireWorkspace(http.HandlerFunc(billing.checkout)))
	mux.Handle("POST /billing/portal", RequireWorkspace(http.HandlerFunc(billing.portal)))

	sentry := &sentryHandlers{svc: d.Service, replay: replay}
	mux.Handle("POST /webhooks/sentry/{workspaceId}", d.Limits.Anonymous(http.HandlerFunc(sentry.events)))

	slack := &slackHandlers{
		svc:           d.Service,
		signingSecret: d.Config.SlackSigningSecret,
		botToken:      d.Config.SlackBotToken,
		publicURL:     d.Config.PublicURL,
	}
	mux.Handle("POST /webhooks/slack/{workspaceId}/command", d.Limits.Anonymous(http.HandlerFunc(slack.command)))
	mux.Handle("POST /webhooks/slack/{workspaceId}/events", d.Limits.Anonymous(http.HandlerFunc(slack.events)))

	email := &emailHandlers{svc: d.Service, cfg: d.Config}
	// Inbound mail is unauthenticated: the shared secret is the credential. Anonymous
	// budget, because a loop of unsigned posts would otherwise be free.
	mux.Handle("POST /webhooks/email", d.Limits.Anonymous(http.HandlerFunc(email.inbound)))

	asks := &askHandlers{svc: d.Service}
	// Public intake: the token in the path is the credential. Anonymous budget, because
	// a guessed-token loop would otherwise be free.
	mux.Handle("GET /asks/{token}", d.Limits.Anonymous(http.HandlerFunc(asks.get)))
	mux.Handle("POST /asks/{token}", d.Limits.Anonymous(http.HandlerFunc(asks.submit)))

	calendars := &cycleCalendarHandlers{svc: d.Service}
	// Public ICS: the token in the path is the credential. Anonymous budget, because
	// a guessed-token loop would otherwise be free.
	mux.Handle("GET /calendars/cycles/{token}", d.Limits.Anonymous(http.HandlerFunc(calendars.feed)))

	agents := &agentHandlers{svc: d.Service, runner: d.AgentRunner}
	// RequireAuth, not the anonymous budget: this runs a model on somebody's account.
	mux.Handle("GET /agent/sessions/{id}/stream",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(agents.stream))))

	// External agents. The built-in one is the worker; every other app user is a process
	// that polls these routes with the OAuth token it was installed under. Same budget as
	// the rest of the authenticated API. A person holding a token is refused in the handler.
	runner := &runnerHandlers{svc: d.Service}
	mux.Handle("POST /runner/v1/claim",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(runner.claim))))
	mux.Handle("POST /runner/v1/runs/{id}/heartbeat",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(runner.heartbeat))))
	mux.Handle("POST /runner/v1/runs/{id}/events",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(runner.events))))
	mux.Handle("POST /runner/v1/runs/{id}/finish",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(runner.finish))))

	// Uploaded images for paste/drop. Upload needs a workspace principal; download is
	// authorised by the capability token in the URL (so <img> and a new tab work without
	// a Bearer header) or by membership when a session is present.
	fileH := &fileHandlers{svc: d.Service}
	mux.Handle("POST /files/upload",
		RequireWorkspace(d.Limits.GraphQL(http.HandlerFunc(fileH.upload))))
	mux.Handle("GET /files/{id}", d.Limits.Anonymous(http.HandlerFunc(fileH.download)))

	oauth := &oauthHandlers{svc: d.Service}
	mux.Handle("POST /oauth/token", d.Limits.Anonymous(http.HandlerFunc(oauth.token)))
	mux.Handle("POST /oauth/revoke", d.Limits.Anonymous(http.HandlerFunc(oauth.revoke)))
	// Unauthenticated on purpose (RFC 7591): an MCP client registers before anyone has
	// signed in. The anonymous budget is what bounds it.
	mux.Handle("POST /oauth/register", d.Limits.Anonymous(http.HandlerFunc(oauth.register)))

	mcpRW := &mcp.Server{Svc: d.Service, PublicURL: d.Config.PublicURL, ReadOnly: false}
	mcpRO := &mcp.Server{Svc: d.Service, PublicURL: d.Config.PublicURL, ReadOnly: true}
	// Same write gate as /mcp. Catalog only changes which tools tools/list names.
	mcpCatalog := &mcp.Server{Svc: d.Service, PublicURL: d.Config.PublicURL, Catalog: true}
	mux.Handle("POST /mcp", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpRW)))
	mux.Handle("GET /mcp", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpRW)))
	mux.Handle("DELETE /mcp", requireMCP(d.Config.PublicURL, mcpRW))
	mux.Handle("POST /mcp/readonly", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpRO)))
	mux.Handle("GET /mcp/readonly", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpRO)))
	mux.Handle("POST /mcp/catalog", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpCatalog)))
	mux.Handle("GET /mcp/catalog", requireMCP(d.Config.PublicURL, d.Limits.GraphQL(mcpCatalog)))
	mux.Handle("DELETE /mcp/catalog", requireMCP(d.Config.PublicURL, mcpCatalog))
	mux.Handle("GET /.well-known/oauth-protected-resource",
		d.Limits.Anonymous(mcp.WellKnownProtectedResource(d.Config.PublicURL)))
	mux.Handle("GET /.well-known/oauth-authorization-server",
		d.Limits.Anonymous(mcp.WellKnownAuthorizationServer(d.Config.PublicURL)))
	// The resource-suffixed forms from RFC 9728 and RFC 8414. Clients differ on which one
	// they probe and a miss reads to them as "not an OAuth-protected resource", so both
	// spellings answer rather than only the one we would have picked.
	mux.Handle("GET /.well-known/oauth-protected-resource/mcp",
		d.Limits.Anonymous(mcp.WellKnownProtectedResource(d.Config.PublicURL)))
	mux.Handle("GET /.well-known/oauth-authorization-server/mcp",
		d.Limits.Anonymous(mcp.WellKnownAuthorizationServer(d.Config.PublicURL)))

	var h http.Handler = mux
	h = Authenticate(d.Tokens, d.Service)(h)
	// Outside Authenticate, so a preflight is answered without a token: a browser sends no
	// credentials on a preflight, so authenticating one would reject every cross-origin
	// request before the real call was ever made.
	h = CORS(d.Config.AllowedOrigins, h)
	h = SecurityHeaders(h)
	h = Recover(h)
	h = RequestID(h)
	h = logRequests(h)
	return h
}

// logRequests emits one line per request with the status and duration.
func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)

		// /healthz is polled every few seconds by the container runtime; logging it
		// would bury everything else.
		if r.URL.Path == "/healthz" {
			return
		}
		platform.Log(r.Context()).Info("request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.status,
			"duration_ms", time.Since(start).Milliseconds())
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// requireMCP is RequireWorkspace with the MCP OAuth challenge. A 401 without
// WWW-Authenticate is a dead end for clients that can do interactive login; the
// header points them at the protected-resource metadata instead.
func requireMCP(publicURL string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := authz.PrincipalFrom(r.Context()); !ok {
			mcp.Unauthorized(w, publicURL)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Flush forwards to the underlying writer. Without it the wrapper silently disables
// streaming, and the bootstrap endpoint buffers its whole snapshot instead of streaming
// it — a bug that only shows up as "the first load is slow".
func (s *statusRecorder) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// socialProviders is the two real issuers, or whatever a test injected.
func socialProviders(d Deps) map[string]oidc.Provider {
	if d.SocialProviders != nil {
		return d.SocialProviders
	}
	return map[string]oidc.Provider{
		"google": oidc.Google(d.Config.GoogleSignInAudiences()),
		"apple":  oidc.Apple(d.Config.AppleSignInAudiences()),
	}
}
