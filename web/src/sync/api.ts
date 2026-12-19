/**
 * The API client: one place that talks HTTP.
 *
 * Everything the app does over the network goes through here — GraphQL queries and
 * mutations, the auth endpoints, and the bootstrap stream. Concentrating it means access
 * token refresh, the workspace header and error normalisation are implemented once
 * instead of being reinvented per feature.
 */

import { apiUrl, credentialsMode } from './endpoint';

export type ErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'UNAUTHENTICATED'
  | 'CONFLICT'
  | 'RATELIMITED'
  // One operation over the per-query complexity ceiling. Not a rate limit however much it
  // reads like one: a budget refills and this does not, so nothing should retry it. It is
  // absent from `isRetriable` in engine.ts deliberately.
  | 'QUERY_TOO_COMPLEX'
  | 'PLAN_LIMIT'
  | 'INTERNAL'
  | 'NETWORK';

/**
 * The structure a PLAN_LIMIT refusal carries besides its sentence.
 *
 * The server has always known which feature was refused, which plan would permit it and
 * which ceiling was hit — `entitlement.Details` on the Go side — and both transports now
 * send it: GraphQL merges these keys into `extensions` beside `code`, and the REST handlers
 * flatten the same names into the 402 body. One shape, so a paywall reads the same whichever
 * endpoint answered.
 *
 * Every field is optional because the server omits what it does not know, and because a
 * deployment running an older API answers with none of them. A reader must treat all-absent
 * as "no structure offered" and fall back to the message, never as "no upgrade exists" —
 * guessing the second is how a paying customer gets told to buy the plan they are on.
 */
export interface PaywallDetails {
  /** The workspace's plan at the moment of refusal. */
  readonly plan?: string;
  /** The cheapest plan that would permit it. Absent when no plan would. */
  readonly needsPlan?: string;
  /** Set on a feature refusal. Exactly one of `feature` and `limit` is present. */
  readonly feature?: string;
  /** Set on a ceiling refusal: `seats`, `teams`, `history_days`. */
  readonly limit?: string;
  /** The ceiling that was hit. Meaningful only alongside `limit`, and 0 is a real value. */
  readonly cap?: number;
  /** Billing lapsed rather than the plan not including this. A different screen entirely. */
  readonly lapsed?: boolean;
}

/**
 * Picks the paywall fields out of a wire payload.
 *
 * Written defensively rather than cast, because this object came off the network: a
 * `cap` that arrived as a string would otherwise reach a template and render
 * "limited to [object Object]" at a customer. Anything of the wrong type is dropped, which
 * degrades to the plain message — the same place a client with no structure at all lands.
 */
function readPaywall(source: Record<string, unknown> | undefined): PaywallDetails | undefined {
  if (source === undefined) return undefined;
  const details: {
    plan?: string;
    needsPlan?: string;
    feature?: string;
    limit?: string;
    cap?: number;
    lapsed?: boolean;
  } = {};
  for (const key of ['plan', 'needsPlan', 'feature', 'limit'] as const) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') details[key] = value;
  }
  if (typeof source.cap === 'number' && Number.isFinite(source.cap)) details.cap = source.cap;
  if (source.lapsed === true) details.lapsed = true;
  return Object.keys(details).length === 0 ? undefined : details;
}

/** How long a 429 asked the caller to wait, in milliseconds. */
export interface ApiErrorDetails {
  readonly field?: string | undefined;
  readonly paywall?: PaywallDetails | undefined;
  /**
   * From the `Retry-After` header, in milliseconds.
   *
   * Carried on the error rather than read at the call site because the only caller that can
   * act on it — the outbox drain — is several frames removed from the response, and a rate
   * limit the client answers with its own guess is a rate limit the client keeps hitting.
   */
  readonly retryAfterMs?: number | undefined;
  /**
   * The per-field errors a partially successful GraphQL response carried.
   *
   * Present when the response was thrown away because it had no usable `data`; a response
   * that *did* carry data is returned rather than thrown (see `gqlDetailed`).
   */
  readonly partial?: readonly GraphQLError[] | undefined;
}

/** A failure the UI can branch on without string-matching a message. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly field?: string;
  /**
   * Present only on a PLAN_LIMIT refusal, and not on every one of those — see
   * `PaywallDetails`. `features/admin/entitlements.ts` turns it into an upgrade destination.
   */
  readonly paywall?: PaywallDetails;
  readonly retryAfterMs?: number;
  readonly partial?: readonly GraphQLError[];

  constructor(
    code: ErrorCode,
    message: string,
    field?: string,
    paywall?: PaywallDetails,
    details: ApiErrorDetails = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.field = field ?? details.field;
    this.paywall = paywall ?? details.paywall;
    this.retryAfterMs = details.retryAfterMs;
    this.partial = details.partial;
  }

  /**
   * True when the request never reached the server, so the caller should keep the
   * mutation queued rather than roll it back. Distinguishing this from a rejection is
   * the whole difference between "you are offline" and "that was not allowed".
   */
  get isOffline(): boolean {
    return this.code === 'NETWORK';
  }

  get isAuthFailure(): boolean {
    return this.code === 'UNAUTHENTICATED';
  }
}

interface Session {
  accessToken: string;
  expiresAt: number;
  accountId: string;
}

/**
 * Auth state lives in memory, not localStorage.
 *
 * The refresh token is an HttpOnly cookie the page cannot read; the access token is
 * short-lived and deliberately not persisted, so a stored XSS cannot lift a credential
 * out of storage on a later visit. The cost is one refresh call per page load, which
 * happens during boot anyway.
 */
let session: Session | null = null;
let workspaceId: string | null = null;
let refreshInFlight: Promise<RestoreResult> | null = null;

/**
 * What asking `/auth/refresh` actually answered.
 *
 * `refresh()` collapses all three into `Session | null`. That collapse is a bug at the
 * call sites that have to tell a refusal from a silence: the boot sequence, which read
 * `null` as "signed out" and put a password field in front of somebody whose complete
 * replica was sitting on disk, because their train went into a tunnel; and `request()`,
 * which read the same `null` as "sign out" after a 401, which is how a laptop waking
 * from sleep dumped a still-valid cookie on the sign-in card. A refused credential and
 * an unanswered question are different facts and the product does different things about
 * them — sign in, versus stay in the workspace / keep the mutation queued — so those
 * callers are given all three.
 */
export type RestoreResult =
  /** The cookie was spent for a new access token. */
  | { kind: 'session' }
  /** The server refused the credential. There is nothing to restore. */
  | { kind: 'signed-out' }
  /** The question never got an answer: no network, or the API is down. */
  | { kind: 'unreachable' };

/**
 * A note to the next page load that this browser has a refresh cookie worth spending a
 * round trip on.
 *
 * The cookie itself is HttpOnly, which is the point of it — so the only way the app can
 * know whether asking `/auth/refresh` is a question or a formality is to remember that it
 * once had an answer. Without that, every cold boot asks, every first-ever visitor is
 * told 401, and the browser draws that in red: a console error on the sign-in page, where
 * it is *guaranteed*, teaching everybody who works here that red lines are background
 * noise. It also costs a request, which on the public ask form is half of an anonymous
 * IP's rate-limit budget spent learning nothing.
 *
 * This is a hint and never a credential. It grants nothing: the cookie is still the only
 * thing that mints a session, and a browser holding a forged hint gets the same 401 it
 * would have got anyway. The failure modes both point the safe way — a hint that outlives
 * its cookie costs exactly one honest 401, and a missing hint costs a sign-in form.
 */
const SESSION_HINT_KEY = 'polaris.session';

function rememberSessionExists(): void {
  try {
    localStorage.setItem(SESSION_HINT_KEY, '1');
  } catch {
    // Safari private mode and sandboxed iframes throw. See `sessionMayExist`.
  }
}

function forgetSession(): void {
  try {
    localStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    /* see above */
  }
}

/**
 * Whether a session restore is worth attempting on this browser.
 *
 * Fails *open*: a browser that cannot read storage at all is told to go ahead and ask, so
 * the worst case of a locked-down profile is the console error we had before rather than a
 * user who can never stay signed in.
 */
export function sessionMayExist(): boolean {
  try {
    return localStorage.getItem(SESSION_HINT_KEY) !== null;
  } catch {
    return true;
  }
}

const onAuthLostCallbacks = new Set<() => void>();

export function onAuthLost(fn: () => void): () => void {
  onAuthLostCallbacks.add(fn);
  return () => onAuthLostCallbacks.delete(fn);
}

export function setWorkspace(id: string | null): void {
  workspaceId = id;
}

export function currentWorkspace(): string | null {
  return workspaceId;
}

export function currentAccessToken(): string | null {
  return session?.accessToken ?? null;
}

export function isSignedIn(): boolean {
  return session !== null;
}

function storeSession(body: {
  accessToken: string;
  expiresIn: number;
  accountId: string;
}): Session {
  session = {
    accessToken: body.accessToken,
    // Refresh a minute early. Racing the expiry means a request occasionally goes out
    // with a token that expires in transit, and the user sees a spurious sign-out.
    expiresAt: Date.now() + (body.expiresIn - 60) * 1000,
    accountId: body.accountId,
  };
  rememberSessionExists();
  return session;
}

/**
 * Drops the in-memory access token and tells the app the session is gone.
 *
 * `forgetHint` is separate because the two failures look identical at the call site and cost
 * wildly different things. A refresh that failed because the API was unreachable — wifi off,
 * or the API container restarting behind the proxy — says nothing about whether the refresh
 * cookie is still good. Forgetting the hint on that is what strands the user: `Boot` reads a
 * missing hint as "this browser has never held a session" and stops asking, so the session is
 * unrecoverable even after the network comes back and they have to type their password again.
 *
 * The asymmetry decides the default. Keeping a hint whose cookie really did die costs exactly
 * one honest 401 on the next boot. Dropping a hint whose cookie is still valid costs a
 * re-login. So the hint is forgotten only when the server actually said the credential is no
 * good, never merely because the answer did not arrive.
 */
function clearSession({ forgetHint = true }: { forgetHint?: boolean } = {}): void {
  session = null;
  if (forgetHint) forgetSession();
  for (const fn of onAuthLostCallbacks) fn();
}

/**
 * What a status code means on its own, before anything in the body is read.
 *
 * The status is the one part of a failure no intermediary can omit while still being an
 * intermediary. A body is optional, may be JSON that simply has no `error` key, and may have
 * been written by a proxy that has never heard of this application.
 */
function codeForStatus(status: number): ErrorCode | undefined {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATELIMITED';
  if (status === 402) return 'PLAN_LIMIT';
  if (status === 409) return 'CONFLICT';
  if (status === 400 || status === 422) return 'VALIDATION';
  return undefined;
}

/**
 * `Retry-After`, in milliseconds, in either form the header is allowed to take.
 *
 * Returns undefined for anything unparseable rather than guessing: a caller with no number
 * falls back to its own backoff, which is worse than the server's answer and much better
 * than a `NaN` timeout that fires immediately.
 */
export function retryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === '') return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

async function parseError(res: Response): Promise<ApiError> {
  // The status is applied first and unconditionally. Doing it in the `catch` of the JSON
  // parse — which is where it used to live — meant a 401 whose body happened to be
  // well-formed JSON with no `error` key kept the `INTERNAL` default, so `isAuthFailure` was
  // false, the session was never cleared, and the user sat signed-out-but-not-signed-out.
  let code: ErrorCode = codeForStatus(res.status) ?? 'INTERNAL';
  let message = res.statusText || 'request failed';
  let field: string | undefined;
  let paywall: PaywallDetails | undefined;

  try {
    const body = (await res.json()) as {
      error?: { code?: string; message?: string; field?: string } & Record<string, unknown>;
    };
    if (body.error) {
      // The application's own classification refines the status when it offers one; it
      // never gets to erase it by being absent.
      if (typeof body.error.code === 'string' && body.error.code !== '') {
        code = body.error.code as ErrorCode;
      }
      message = body.error.message ?? message;
      field = body.error.field;
      // Read on every failure rather than only on a 402: the status and the code are the
      // server's classification, and gating this on one of them would mean a refusal that
      // arrived with a status the proxy rewrote quietly lost its upgrade destination.
      paywall = readPaywall(body.error);
    }
  } catch {
    // A non-JSON body means the proxy answered, not the app. The status is all there is,
    // and it has already been read.
  }

  return new ApiError(code, message, field, paywall, {
    // Read defensively: a `Response` always has headers, and the test doubles and service
    // workers that stand in for one do not always bother.
    retryAfterMs: retryAfterMs(res.headers?.get('Retry-After') ?? null),
  });
}

/** What a registration may carry besides the credentials. */
export interface RegisterOptions {
  /**
   * The invitation this registration redeems.
   *
   * On a default install it is what admits the caller at all: `POLARIS_REGISTRATION_MODE`
   * is `invite`, and registration without a token is refused for everybody except the very
   * first account on an empty server.
   *
   * It travels ON the register call rather than being exchanged first, and the server
   * creates the account and the workspace membership in one transaction. That is why the
   * caller must NOT follow this with `acceptInvite`: the membership already exists, and the
   * token has been spent.
   */
  readonly inviteToken?: string | undefined;
  /** The name the invited person takes in the workspace. Ignored without an invitation. */
  readonly displayName?: string | undefined;
}

/** Auth endpoints. These are the only calls that work without an access token. */
export const auth = {
  async register(email: string, password: string, opts: RegisterOptions = {}) {
    return post<{
      accessToken: string;
      expiresIn: number;
      accountId: string;
      workspaces: Workspace[];
    }>('/auth/register', {
      email,
      password,
      // Spread rather than passed as `inviteToken: opts.inviteToken`: the handler decodes
      // with DisallowUnknownFields, and while `JSON.stringify` does drop an `undefined`
      // value, writing the keys unconditionally is one refactor away from sending `null` —
      // which is a present field of the wrong type and a 400 on the one call somebody makes
      // once, from an email link, with no obvious way to retry.
      ...(opts.inviteToken === undefined ? null : { inviteToken: opts.inviteToken }),
      ...(opts.displayName === undefined ? null : { displayName: opts.displayName }),
    }).then((body) => {
      storeSession(body);
      return body;
    });
  },

  async login(email: string, password: string) {
    return post<{
      accessToken: string;
      expiresIn: number;
      accountId: string;
      workspaces: Workspace[];
    }>('/auth/login', { email, password }).then((body) => {
      storeSession(body);
      return body;
    });
  },

  /**
   * Which sign-in providers this server offers, and the client ids the browser SDKs need.
   *
   * Read before the buttons are rendered, so a deployment with no Google client id shows no
   * Google button rather than one that opens a popup and fails. Anonymous: the whole point
   * is that the caller has no session yet.
   */
  async providers() {
    return request<{
      providers: ('google' | 'apple')[];
      googleClientId: string;
      appleClientId: string;
      openSignup: boolean;
    }>('/auth/providers', { method: 'GET', skipAuth: true });
  },

  /**
   * Exchanges a provider's ID token for a Polaris session.
   *
   * Same response as `login`, deliberately: everything downstream — the stored access token,
   * the workspace list, the refresh cookie — must not care which way in was used.
   */
  async signInWithOIDC(
    provider: 'google' | 'apple',
    input: { idToken: string; nonce?: string; displayName?: string; inviteToken?: string },
  ) {
    return post<{
      accessToken: string;
      expiresIn: number;
      accountId: string;
      workspaces: Workspace[];
    }>(`/auth/oidc/${provider}`, {
      idToken: input.idToken,
      // Written only when present, for the reason `register` gives above: the handler
      // decodes with DisallowUnknownFields and a `null` is a present field of the wrong type.
      ...(input.nonce === undefined ? null : { nonce: input.nonce }),
      ...(input.displayName === undefined ? null : { displayName: input.displayName }),
      ...(input.inviteToken === undefined ? null : { inviteToken: input.inviteToken }),
    }).then((body) => {
      storeSession(body);
      return body;
    });
  },

  async logout() {
    try {
      await post('/auth/logout', {});
    } finally {
      clearSession();
    }
  },

  /**
   * Exchanges the refresh cookie for a new access token.
   *
   * Concurrent callers share one in-flight request. Without that, a page load firing five
   * queries at once sends five refreshes. The cookie is not rotated, so the extras would
   * still succeed, but they would also stampede the session row on every boot.
   */
  async refresh(): Promise<Session | null> {
    const result = await auth.restore();
    // Reads the module's own session rather than threading one out of `restore`: the two are
    // written in the same tick and `Session` is deliberately not part of this module's public
    // surface.
    return result.kind === 'session' ? session : null;
  },

  /**
   * The same exchange, with its answer intact.
   *
   * `refresh` is the ordinary form and stays the ordinary form — almost every caller only
   * wants to know whether it now holds a token. This is for the caller that has to tell a
   * refusal from a silence; see `RestoreResult`.
   */
  async restore(): Promise<RestoreResult> {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      try {
        const body = await post<{ accessToken: string; expiresIn: number; accountId: string }>(
          '/auth/refresh',
          {},
          { skipAuth: true },
        );
        storeSession(body);
        return { kind: 'session' } as const;
      } catch (error) {
        // Only an UNAUTHENTICATED answer proves the cookie is spent. A network error or a
        // 5xx means the question never got an answer, and neither the hint nor the in-memory
        // session may be dropped for it.
        //
        // `clearSession` always fires `onAuthLost`, and Boot treats that as a real logout —
        // which is what used to dump a laptop on the sign-in card after sleep. The access
        // JWT is dead after fifteen minutes in the lid, the network is still coming back,
        // and the refresh cookie (thirty days) was never judged. Signing the user out of
        // that is the opposite of the documented promise.
        const credentialRefused = error instanceof ApiError && error.isAuthFailure;
        if (credentialRefused) {
          clearSession({ forgetHint: true });
          return { kind: 'signed-out' } as const;
        }
        return { kind: 'unreachable' } as const;
      } finally {
        refreshInFlight = null;
      }
    })();

    return refreshInFlight;
  },

  /**
   * Asks the API to mint a local-dev session cookie, the same shape as refresh.
   *
   * Only the server decides whether this is allowed. Callers that are not on
   * loopback should not hit it; when they do, the response is a 404 and this
   * returns null the same way a missing refresh cookie does.
   */
  async devSession(): Promise<Session | null> {
    try {
      const body = await post<{ accessToken: string; expiresIn: number; accountId: string }>(
        '/auth/dev-session',
        {},
        { skipAuth: true },
      );
      return storeSession(body);
    } catch {
      return null;
    }
  },

  async listWorkspaces(): Promise<Workspace[]> {
    const body = await request<{ workspaces: Workspace[] }>('/auth/workspaces', { method: 'GET' });
    return body.workspaces;
  },

  /**
   * Which of the account's workspaces an issue identifier (`ENG-12`) or team key names
   * something visible in. Addresses carry no workspace, so a link opened in the wrong one
   * asks this before saying "No such issue".
   */
  async resolveIdentifier(identifier: string): Promise<IdentifierHit[]> {
    const body = await request<{ hits: IdentifierHit[] }>(
      `/auth/resolve?identifier=${encodeURIComponent(identifier)}`,
      { method: 'GET' },
    );
    return body.hits;
  },

  async createWorkspace(input: CreateWorkspaceInput) {
    return post<CreateWorkspaceResult>('/auth/workspaces', input);
  },

  async acceptInvite(token: string, displayName?: string) {
    return post<{ user: unknown; workspaceId: string }>('/auth/invites/accept', {
      token,
      displayName,
    });
  },
};

/**
 * Billing.
 *
 * REST and not GraphQL, deliberately: none of it is workspace data on the replica. A
 * checkout URL is a one-shot redirect that must never be cached, and the config flag is read
 * by the marketing pages, which have no session, no workspace header and no sync engine.
 */
export interface BillingState {
  /** Whether this deployment can sell anything at all. False on every self-host. */
  enabled: boolean;
  plan: string;
  status: string;
  seatsUsed: number;
  seatsPaid: number | null;
  currentPeriodEnd: string | null;
  lapsed: boolean;
  hasSubscription: boolean;
  /** Whether there is a Stripe customer to open the portal for. */
  canManage: boolean;
}

export const billing = {
  /**
   * Whether checkout exists on this server. Read without a session, because the pricing
   * page is rendered for people who do not have one.
   */
  async configured(): Promise<boolean> {
    const body = await request<{ enabled: boolean }>('/billing/config', {
      method: 'GET',
      skipAuth: true,
    });
    return body.enabled;
  },

  state() {
    return request<BillingState>('/billing', { method: 'GET' });
  },

  /** Opens a Stripe Checkout session and returns the URL to send the browser to. */
  async checkout(interval: 'monthly' | 'yearly') {
    const body = await post<{ url: string }>('/billing/checkout', { interval });
    return body.url;
  },

  /** Opens Stripe's billing portal, where the card and the cancellation live. */
  async portal() {
    const body = await post<{ url: string }>('/billing/portal', {});
    return body.url;
  },
};

export const asks = {
  get(token: string) {
    return request<{ name: string; description: string; teamName: string }>(`/asks/${token}`, {
      method: 'GET',
      skipAuth: true,
    });
  },

  submit(
    token: string,
    body: {
      title: string;
      description: string;
      requesterName: string;
      requesterEmail: string;
    },
  ) {
    return post<{ ok: string }>(`/asks/${token}`, body, { skipAuth: true });
  },
};

export interface Workspace {
  id: string;
  name: string;
  urlKey: string;
  logoUrl?: string | null;
  plan: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkspaceInput {
  name: string;
  urlKey?: string;
  userName: string;
  userDisplayName?: string;
  userTimezone?: string;
  firstTeamKey?: string;
  firstTeamName?: string;
}

export interface IdentifierHit {
  workspaceId: string;
  workspaceName: string;
  urlKey: string;
  kind: 'issue' | 'team';
}

export interface CreateWorkspaceResult {
  Workspace: Workspace;
  User: unknown;
  Team: unknown;
  States: unknown[];
  Version: number;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  skipAuth?: boolean;
  /** Set internally to stop a refresh loop. */
  isRetry?: boolean;
  signal?: AbortSignal;
  /** Overrides `REQUEST_TIMEOUT_MS`. Zero disables the timeout entirely. */
  timeoutMs?: number;
}

/**
 * How long any single request may hang before it is abandoned.
 *
 * `fetch` has no timeout of its own: a captive portal, a dead load balancer or a proxy that
 * accepted the connection and then stopped reading leaves the promise pending for as long as
 * the tab lives. For a mutation that is the worst outcome available — the op is neither
 * retried nor rolled back, and the user's edit sits in a queue nothing will ever move.
 *
 * Thirty seconds because it has to clear a slow mobile round trip on a large mutation
 * without being indistinguishable from forever.
 */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * One signal that aborts when any of its inputs do.
 *
 * `AbortSignal.any` is the right tool and is not everywhere yet — Safari shipped it in 17.4,
 * and the packaged desktop app pins its own runtime — so the fallback is written out rather
 * than assumed. Both paths return a signal; neither returns undefined, because a request
 * with no timeout is the bug this exists to fix.
 */
function combineSignals(signals: readonly AbortSignal[]): AbortSignal {
  const live = signals.filter((s): s is AbortSignal => s !== undefined);
  if (live.length === 1) return live[0]!;
  const any = (AbortSignal as unknown as { any?: (s: readonly AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return any(live);

  const controller = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * A timeout signal, without depending on `AbortSignal.timeout`.
 *
 * Returns the controller too, so the timer can be cleared: an uncleared 30-second timer per
 * request keeps the callback — and everything it closes over — alive long after the response
 * landed, which on a busy list view is thousands of them.
 */
function timeoutSignal(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (!opts.skipAuth) {
    // Refresh proactively when the token is about to expire, rather than reactively on a
    // 401. Reacting means every request has a chance of costing two round trips.
    if (session && session.expiresAt <= Date.now()) {
      await auth.refresh();
    }
    if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  }
  if (workspaceId) headers['X-Polaris-Workspace'] = workspaceId;

  const budget = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timeout = budget > 0 ? timeoutSignal(budget) : null;
  const signals: AbortSignal[] = [];
  if (opts.signal) signals.push(opts.signal);
  if (timeout) signals.push(timeout.signal);

  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      method: opts.method ?? 'POST',
      headers,
      // The refresh token is an HttpOnly cookie, so credentials must be sent. Which mode
      // that takes depends on where the server is: same-origin on the web, and `include`
      // in the desktop app, which is cross-origin to its server by construction.
      credentials: credentialsMode(),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      ...(signals.length > 0 ? { signal: combineSignals(signals) } : null),
    });
  } catch (err) {
    // fetch rejects only on a network-level failure. Everything else is a status code,
    // and conflating the two is how an offline client throws away a queued mutation.
    //
    // A timeout lands here too, and lands as NETWORK deliberately: nothing was learned about
    // the mutation, so it must stay queued rather than be rolled back off the user's screen.
    const timedOut = timeout?.signal.aborted === true && opts.signal?.aborted !== true;
    throw new ApiError(
      'NETWORK',
      timedOut
        ? 'the server did not answer in time'
        : err instanceof Error
          ? err.message
          : 'network unavailable',
    );
  } finally {
    timeout?.done();
  }

  if (res.status === 401 && !opts.skipAuth && !opts.isRetry) {
    // The token expired sooner than expected — a clock skew, or it was revoked. One
    // refresh and one retry; a second *refusal* is a real sign-out. An unanswered
    // refresh is not: after sleep the access JWT is dead and the network is still
    // coming back, and treating that 401 as logout is what dumped people on the
    // sign-in card with a live cookie. `refresh()` collapses the two into `null`,
    // so this has to read `restore()`'s discriminant.
    const restored = await auth.restore();
    if (restored.kind === 'session') return request<T>(path, { ...opts, isRetry: true });
    if (restored.kind === 'unreachable') {
      throw new ApiError('NETWORK', 'network unavailable');
    }
  }

  if (!res.ok) {
    const err = await parseError(res);
    if (err.isAuthFailure) clearSession();
    throw err;
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function post<T>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
  return request<T>(path, { ...opts, method: 'POST', body });
}

/** A GraphQL error as the server's presenter emits it. */
export interface GraphQLError {
  message: string;
  /**
   * Which field failed. Present on a per-field error and absent on a top-level one, and that
   * is the whole difference between "one nullable field could not be resolved" and "this
   * operation did not happen".
   */
  path?: readonly (string | number)[];
  /**
   * `code` and `field` are the contract every client branches on. A PLAN_LIMIT error also
   * carries the paywall's structure here — see `PaywallDetails` — merged in flat beside
   * them by the server's presenter, which is why this is an open record rather than the
   * two named keys it used to be.
   */
  extensions?: { code?: string; field?: string } & Record<string, unknown>;
}

/**
 * Executes a GraphQL operation.
 *
 * Mutations carry clientId and opId so that a retry after a dropped response returns the
 * original result instead of applying the write a second time. That pairing is what makes
 * the offline outbox safe to replay.
 */
export async function gql<T>(
  query: string,
  variables?: Record<string, unknown>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  return (await gqlDetailed<T>(query, variables, opts)).data;
}

/** What a GraphQL call actually answered with: the data, and whatever it could not resolve. */
export interface GraphQLResult<T> {
  readonly data: T;
  /**
   * Per-field failures the response carried anyway. Empty on an ordinary success.
   *
   * A caller that renders one of these fields can say so; a caller that does not is
   * unaffected, which is the point of returning rather than throwing.
   */
  readonly errors: readonly GraphQLError[];
}

/**
 * The same call, keeping what a partially successful response carried.
 *
 * The API's contract is explicit that a query "can partially succeed with HTTP 200 while
 * returning errors for individual fields". Throwing on `errors[0]` regardless discarded a
 * whole good result over one nullable field — and on a *mutation* it was worse than that:
 * the engine's catch treated it as a rejection and reverted the optimistic patch for a write
 * the server had already performed, so the user watched their own change undo itself and the
 * replica stayed wrong until the next delta.
 *
 * So the rule is about what the response permits, not about whether `errors` is empty: a
 * response with usable `data` is a result. It is thrown only when there is no data to hand
 * back, or when an error names no `path` — a top-level failure, which is the shape an
 * authorisation refusal or a validation error arrives in, and the shape the outbox needs to
 * see in order to roll anything back.
 */
export async function gqlDetailed<T>(
  query: string,
  variables?: Record<string, unknown>,
  opts: { signal?: AbortSignal } = {},
): Promise<GraphQLResult<T>> {
  const body = await request<{ data?: T | null; errors?: GraphQLError[] }>('/graphql', {
    method: 'POST',
    body: { query, variables },
    signal: opts.signal,
  });

  const errors = body.errors ?? [];
  const fatal = errors.find((err) => err.path === undefined || err.path.length === 0);
  const hasData = body.data !== undefined && body.data !== null;

  if (fatal || !hasData) {
    const first = fatal ?? errors[0];
    if (first) {
      throw new ApiError(
        (first.extensions?.code as ErrorCode) ?? 'INTERNAL',
        first.message,
        first.extensions?.field,
        readPaywall(first.extensions),
        { partial: errors },
      );
    }
    throw new ApiError('INTERNAL', 'the server returned no data');
  }

  return { data: body.data as T, errors };
}

/** Exposed for the bootstrap stream, which needs the raw headers rather than JSON. */
export function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  if (workspaceId) headers['X-Polaris-Workspace'] = workspaceId;
  return headers;
}

/** Ensures a valid access token before a long-lived operation such as the socket handshake. */
export async function ensureFreshToken(): Promise<string | null> {
  if (session && session.expiresAt <= Date.now()) await auth.refresh();
  return session?.accessToken ?? null;
}
