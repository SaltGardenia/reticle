import { readFileSync } from 'node:fs';
import {
  DEFAULT_ASSERT_TIMEOUT_MS,
  ReticleTool,
  asString as asText,
  type SeedCookie,
  type SeedStorage,
} from '@reticlehq/core';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { decideOpen } from '@/command/cli/launch/cli-launch.js';
import {
  acquireLease,
  connectOverSse,
  endpointFor,
  refusalText,
  releaseLease,
  verdictOf,
  type ToolCaller,
} from './daemon-link/daemon-client.js';

// Re-exported so every existing importer of the daemon link through this file is unaffected.
export {
  acquireLease,
  connectOverSse,
  endpointFor,
  refusalText,
  releaseLease,
  verdictOf,
  type ToolCaller,
} from './daemon-link/daemon-client.js';

/**
 * A verdict from the CLI, against the daemon that is already running.
 *
 * THE DEAD END THIS REMOVES. The tools are not loaded in the client, and there is no other supported
 * way to reach a verdict from that state. The shape is always the same: the app is instrumented, the
 * daemon is healthy, `doctor` shows a live connected page, and the client (Codex, Cursor Cloud, Antigravity,
 * Gemini CLI, or a Claude Code session whose MCP link dropped) exposes no `reticle_*` tools, because
 * they load only at client startup. The documented CLI fallback then refused, because the daemon
 * already owned the port — precisely the state a successful install leaves you in. The other CLI
 * verdict paths need saved flows, and a first-install project has none. And our own guidance says
 * never to stop the daemon, because that kills the agent's MCP link.
 *
 * So an agent held a live, correctly-wired app and no path to a verdict short of a human restarting
 * their editor.
 *
 * HOW, AND WHY IT ADDS NO NEW SURFACE. The full tool surface is already drivable over the daemon's
 * HTTP/SSE transport with a hand-written client. That transport is not opt-in — `start()` calls `attachMcp` unconditionally, so every daemon has it. So
 * this asks the running daemon the same questions an agent would, over the same transport, using the
 * MCP client the SDK already ships. Nothing new is exposed and nothing is bound: the daemon keeps
 * the port, the agent keeps its link, and there is nothing to stop.
 *
 * It is deliberately the CLI equivalent of ONE `act_and_wait`: navigate, then assert. A CLI that
 * grew its own scripting language would be a second way to express a journey, competing with flows
 * and drifting from them.
 */

/** What a one-shot verdict reports back to the caller. */
export interface AdhocVerdict {
  /** Process exit code: 0 only when the predicate was PROVED. */
  code: number;
  /** Lines to print, in order. */
  lines: string[];
}

interface AdhocVerdictOptions {
  port: number;
  /** Navigated to first when given; omitted to assert against wherever the session already is. */
  url?: string;
  /** The predicate, already parsed from the caller's JSON. */
  predicate: unknown;
  /**
   * Which connected tab to drive and grade. Omitted means "whatever is connected".
   *
   * It was parsed by `parseVerifySuffix` and never passed on, so with more than one tab open the
   * call failed with "multiple sessions connected — pass sessionId to target one" and there was no
   * way to follow that advice from here. Worse than a dead end: with several tabs it also graded
   * against whichever one the daemon picked.
   */
  sessionId?: string;
  token?: string;
  /** The caller's project `.reticle`: a lease opened here writes its runs there. */
  root?: string;
  /** Injected so a test does not need a live daemon. */
  connect?: (endpoint: URL) => Promise<ToolCaller>;
  /**
   * The tabs the daemon has connected, so a url with none on its origin can be opened here rather
   * than refused. Absent = never lease, which is the old behaviour and what the unit tests that do
   * not care get.
   */
  sessions?: () => Promise<readonly { url: string; sessionId?: string }[]>;
  /**
   * How long the predicate may take to come true, from `--timeout`. It was parsed and never passed
   * on, and the one-shot assert judged about a second after navigating, while the request the
   * predicate named was usually still in flight (#1533).
   */
  timeoutMs?: number;
  /**
   * A Playwright `storageState()` file to seed a NEW leased tab from (#1714). Never grades a tab
   * that is already connected: that tab belongs to whoever is signed in on it.
   */
  storageState?: string;
}

/**
 * Open `url` in a Reticle-leased browser when the daemon has no tab on its origin.
 *
 * `{}` means a tab is already there (drive it); `{ leased }` names the lease this call opened, which
 * the caller must hand to `releaseLease`; `{ failed }` is the lease's own refusal, as lines to print —
 * a missing browser, an app that is not up — so nothing is asserted against a page that never opened.
 *
 * A seed ALWAYS leases, even when a tab already shows the url: reusing that tab would grade the
 * session it was signed in as, not the state this check was asked to prove (#1714).
 */
export async function leaseIfNoTab(
  caller: ToolCaller,
  url: string,
  sessions: () => Promise<readonly { url: string }[]>,
  /** The caller's project `.reticle`, so the lease's runs land where this command looks. */
  root?: string,
  seedStorage?: SeedStorage,
): Promise<{ leased?: string; alreadyAt?: boolean } | { failed: string[] }> {
  if (seedStorage !== undefined) {
    return acquireLease(caller, url, false, root, seedStorage);
  }
  const open = [...(await sessions())];
  if ('open' !== decideOpen(open, url).action) {
    return open.some((s) => sameDocument(s.url, url)) ? { alreadyAt: true } : {};
  }
  return acquireLease(caller, url, false, root);
}

/**
 * Whether the tab named by `sessionId` already shows `url`'s document.
 *
 * Read from the same status the unpinned path reads. A status read that fails, or a session the
 * daemon does not list, answers false: navigating is the old behaviour, so a doubt costs a reload
 * rather than an assert against a page that is not there.
 */
async function pinnedTabIsAt(
  sessions: () => Promise<readonly { url: string; sessionId?: string }[]>,
  sessionId: string,
  url: string,
): Promise<boolean> {
  try {
    const pinned = (await sessions()).find((s) => s.sessionId === sessionId);
    return pinned !== undefined && sameDocument(pinned.url, url);
  } catch {
    return false;
  }
}

/**
 * Whether two urls name the same document, ignoring a trailing slash and the hash.
 *
 * `verify <url>` navigated a tab already showing that url, which reloads it. In a desktop window
 * that reload is a disconnect: the assert ran against a session that was gone ~20ms later and
 * answered `unknown — session disconnected`.
 */
function sameDocument(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const path = (u: URL): string => u.pathname.replace(/\/+$/, '');
    return x.origin === y.origin && path(x) === path(y) && x.search === y.search;
  } catch {
    return false;
  }
}

/** The same-site values Playwright writes, and the only ones the seed schema accepts. */
const SAME_SITE_VALUES = new Set(['Strict', 'Lax', 'None']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return 'object' === typeof value && null !== value && !Array.isArray(value);
}

function cookieFrom(raw: unknown, index: number): SeedCookie {
  if (!isRecord(raw)) {
    throw new Error(`cookie ${String(index + 1)} is not an object`);
  }
  const name = raw['name'];
  const value = raw['value'];
  if ('string' !== typeof name || 'string' !== typeof value) {
    throw new Error(`cookie ${String(index + 1)} needs string name and value`);
  }
  const cookie: SeedCookie = { name, value };
  const domain = raw['domain'];
  if ('string' === typeof domain && domain.length > 0) {
    cookie.domain = domain;
  }
  const path = raw['path'];
  if ('string' === typeof path && path.length > 0) {
    cookie.path = path;
  }
  if ('boolean' === typeof raw['httpOnly']) {
    cookie.httpOnly = raw['httpOnly'];
  }
  if ('boolean' === typeof raw['secure']) {
    cookie.secure = raw['secure'];
  }
  const sameSite = raw['sameSite'];
  if (sameSite !== undefined) {
    if ('string' !== typeof sameSite || !SAME_SITE_VALUES.has(sameSite)) {
      throw new Error(
        `cookie ${String(index + 1)} has an unknown sameSite ${JSON.stringify(sameSite)}`,
      );
    }
    cookie.sameSite = sameSite as 'Strict' | 'Lax' | 'None';
  }
  const expires = raw['expires'];
  // Playwright writes -1 for a session cookie; the seed schema omits the field instead.
  if ('number' === typeof expires && Number.isFinite(expires) && expires >= 0) {
    cookie.expires = expires;
  }
  return cookie;
}

function localStorageFor(raw: unknown, index: number): Record<string, string> {
  if (raw === undefined) {
    return {};
  }
  if (!Array.isArray(raw)) {
    throw new Error(`origins[${String(index)}].localStorage is not an array`);
  }
  const local: Record<string, string> = {};
  for (const [entryIndex, entry] of raw.entries()) {
    if (
      !isRecord(entry) ||
      'string' !== typeof entry['name'] ||
      'string' !== typeof entry['value']
    ) {
      throw new Error(
        `origins[${String(index)}].localStorage[${String(entryIndex)}] needs string name and value`,
      );
    }
    local[entry['name']] = entry['value'];
  }
  return local;
}

/**
 * Convert a Playwright `storageState()` export into the `seedStorage` a lease takes.
 *
 * The export is `{ cookies: [...], origins: [{ origin, localStorage: [...] }] }`; the seed schema
 * is `{ cookies, local }`, where `local` is one flat record. A lease navigates one origin, so only
 * the entry whose origin matches the verified url contributes `local`; every cookie is
 * context-wide and is kept as written.
 *
 * Strict on purpose: a malformed file, or one that seeds nothing for this url, is refused before a
 * browser opens. Silently seeding less than the caller asked would grade a page that is not signed
 * in and report the auth check as a real failure.
 */
export function seedStorageFromStorageState(raw: unknown, targetUrl: string): SeedStorage {
  if (!isRecord(raw)) {
    throw new Error('the file is not a Playwright storageState() object');
  }
  let targetOrigin: string;
  try {
    targetOrigin = new URL(targetUrl).origin;
  } catch {
    throw new Error(`the verified url ${JSON.stringify(targetUrl)} is not a valid url`);
  }

  const rawCookies = raw['cookies'];
  if (rawCookies !== undefined && !Array.isArray(rawCookies)) {
    throw new Error('cookies is not an array');
  }
  const cookies = (rawCookies ?? []).map(cookieFrom);

  let local: Record<string, string> | undefined;
  const rawOrigins = raw['origins'];
  if (rawOrigins !== undefined && !Array.isArray(rawOrigins)) {
    throw new Error('origins is not an array');
  }
  for (const [index, entry] of (rawOrigins ?? []).entries()) {
    if (!isRecord(entry) || 'string' !== typeof entry['origin']) {
      throw new Error(`origins[${String(index)}] needs a string origin`);
    }
    let entryOrigin: string;
    try {
      entryOrigin = new URL(entry['origin']).origin;
    } catch {
      throw new Error(`origins[${String(index)}].origin is not a valid url`);
    }
    if (entryOrigin !== targetOrigin) {
      continue;
    }
    const entries = localStorageFor(entry['localStorage'], index);
    local = { ...(local ?? {}), ...entries };
  }

  if (0 === cookies.length && local === undefined) {
    throw new Error(
      `the storage state has no cookies and no localStorage for ${targetOrigin}, so it would seed nothing`,
    );
  }
  return {
    ...(cookies.length > 0 ? { cookies } : {}),
    ...(local === undefined ? {} : { local }),
  };
}

/** Read and convert the `--storage-state` file, or say why it cannot be used. */
function readSeedStorage(path: string, targetUrl: string): SeedStorage {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`cannot read ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  return seedStorageFromStorageState(raw, targetUrl);
}

/** How long `--expect` waits without a `--timeout`: the wait form's own default. */
const DEFAULT_EXPECT_WAIT_MS = DEFAULT_ASSERT_TIMEOUT_MS;
/** Room for the daemon to answer after the wait it was given has run out. */
const WAIT_CALL_SLACK_MS = 5_000;

/**
 * The longest one `reticle_assert` call waits: its `timeout_ms` cap, one MCP request less slack.
 * Named here rather than imported, because this directory does not reach the tool layer; pinned
 * equal to `MAX_BLOCKING_WAIT_MS` by adhoc-verdict.test.ts so the two cannot drift apart.
 */
export const ASSERT_MAX_WAIT_MS = 55_000;

/**
 * A refusal `reticle_run` hands back as an `{ error }` payload. The run route answers a tool's
 * refusal as data, not as `isError`, so `refusalText` alone read it as a verdict and printed
 * `verified: unknown` with the JSON instead of the sentence.
 */
function runRefusal(result: unknown): string | undefined {
  const said = verdictOf(result, 'error')?.['error'];
  return refusalText(result) ?? ('string' === typeof said ? said : undefined);
}

/** The `reticle_assert` action that waits for a predicate within a budget. */
const ASSERT_WAIT_ACTION = 'wait';

/**
 * The refusal of a daemon whose `reticle_assert` takes no `action`: every surface but the merged
 * one, where `reticle_wait_for` is still a tool of its own.
 */
const REFUSES_ACTION = /unknown parameter[^\n]*\baction\b/i;

/**
 * One wait for the predicate, through `reticle_assert { action: "wait" }` (#2144).
 *
 * It went through `reticle_run { tool: "reticle_wait_for" }`. That name was merged into
 * `reticle_assert`, and a 3.9.0 daemon answered it with "reticle_wait_for was merged into
 * reticle_assert", so every `--expect` with a long `--timeout` printed `verified: unknown`. A daemon
 * whose `reticle_assert` takes no action still has `reticle_wait_for` as a tool, so that is the
 * one place the name is still used.
 */
async function waitOnce(
  caller: ToolCaller,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  const waited = await caller.call(
    ReticleTool.ASSERT,
    { action: ASSERT_WAIT_ACTION, ...args },
    timeoutMs,
  );
  const refused = runRefusal(waited);
  if (refused === undefined || !REFUSES_ACTION.test(refused)) {
    return waited;
  }
  return caller.call(ReticleTool.RUN, { tool: ReticleTool.WAIT_FOR, args }, timeoutMs);
}

/**
 * Wait for the expectation, then grade it with ONE `reticle_assert` (#1533).
 *
 * The grade is the final `reticle_assert`'s: it journals, captures the assertion, and carries
 * `verifiedReason`, contradictions and coverage. `reticle_assert` already waits when
 * `timeout_ms > 0`, up to one request. A longer budget spends the part one assert cannot hold in
 * `reticle_assert { action: "wait" }` first, following `resume_ms`, and then asserts. No `since` is
 * passed by either: both default to the same last-act cursor, and nothing here acts in between.
 */
async function waitForExpectation(
  caller: ToolCaller,
  predicate: unknown,
  pin: { sessionId?: string },
  timeoutMs: number | undefined,
): Promise<{ result: unknown } | { refused: string } | { timedOutMs: number }> {
  const budget = Math.max(0, timeoutMs ?? DEFAULT_EXPECT_WAIT_MS);
  let settle = budget - ASSERT_MAX_WAIT_MS;
  while (0 < settle) {
    // The daemon blocks no longer than one request allows and answers resume_ms past that, so the
    // budget plus slack always outlasts the call.
    const waited = await waitOnce(
      caller,
      { predicate, timeout_ms: settle, ...pin },
      settle + WAIT_CALL_SLACK_MS,
    );
    const refused = runRefusal(waited);
    if (refused !== undefined) {
      return { refused };
    }
    // In the shape `reticle_assert` answers: a final answer carries `verified`, and only a wait
    // that the per-call cap stopped carries `resume_ms` without one.
    const report = verdictOf(waited, 'resume_ms');
    const resume = report?.['resume_ms'];
    if (
      report?.['verified'] !== undefined ||
      'number' !== typeof resume ||
      resume <= 0 ||
      resume >= settle
    ) {
      break;
    }
    settle = resume;
  }
  const assertMs = Math.min(budget, ASSERT_MAX_WAIT_MS);
  const deadlineMs = assertMs + WAIT_CALL_SLACK_MS;
  try {
    return {
      result: await caller.call(
        ReticleTool.ASSERT,
        { predicate, timeout_ms: assertMs, ...pin },
        deadlineMs,
      ),
    };
  } catch (error) {
    // The daemon can still reach a verdict after this call stops waiting. The raw MCP error does not
    // say that, so name the wait and the next step (#2443).
    if (isRequestTimeout(error)) {
      return { timedOutMs: deadlineMs };
    }
    throw error;
  }
}

/** The MCP SDK rejects a call that outlives its deadline with this code. */
function isRequestTimeout(error: unknown): boolean {
  return error instanceof McpError && Number(ErrorCode.RequestTimeout) === error.code;
}

/** What `--expect` prints when the final assert call outlives its deadline. */
export function assertTimedOutLines(deadlineMs: number): string[] {
  return [
    'verified: unknown',
    `reason: the daemon did not answer within ${String(deadlineMs)} ms`,
    'Run the command again with a longer `--timeout`.',
  ];
}

/** `verified` is the only field that decides the exit code. Everything else is for the reader. */
const PROVED = 'yes';

/**
 * Navigate (optionally) and assert, against the daemon already on this port.
 *
 * Exit code 0 ONLY for `verified: "yes"`. `unknown` exits non-zero on purpose: it means Reticle could
 * not tell what happened, and a CI step that treats "could not tell" as success is the false green
 * this whole product exists to prevent.
 */
export async function runAdhocVerdict(options: AdhocVerdictOptions): Promise<AdhocVerdict> {
  let seedStorage: SeedStorage | undefined;
  if (options.storageState !== undefined) {
    if (options.url === undefined || 0 === options.url.length) {
      return {
        code: 1,
        lines: ['verified: unknown', '--storage-state needs the url to open and seed'],
      };
    }
    try {
      seedStorage = readSeedStorage(options.storageState, options.url);
    } catch (error) {
      return {
        code: 1,
        lines: [
          'verified: unknown',
          `--storage-state: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
    if (options.sessionId !== undefined || options.sessions === undefined) {
      return {
        code: 1,
        lines: [
          'verified: unknown',
          'a seeded verdict must lease its own tab, so it cannot pin a session or run without the daemon tab list',
        ],
      };
    }
  }
  const connect = options.connect ?? connectOverSse;
  let caller: ToolCaller;
  try {
    caller = await connect(endpointFor(options.port, options.token));
  } catch (error) {
    return {
      code: 1,
      lines: [
        `could not reach the daemon on port ${String(options.port)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'It answers `reticle status`; if that works and this does not, the daemon is older than this CLI.',
      ],
    };
  }
  let leased: string | undefined;
  try {
    // Spread rather than set: an explicit `sessionId: undefined` is a key the tools reject as an
    // unknown parameter, which would turn "no tab named" into a refusal.
    const url = options.url !== undefined && options.url.length > 0 ? options.url : undefined;
    // A url and no tab on its origin: this used to refuse with "open the app first" and name some
    // OTHER listening port as the one to open. The caller already said which url; open it here, in
    // a Reticle browser, and hand the lease back when the verdict is in.
    let alreadyAt = false;
    // A named tab gets the same same-document rule: navigating to the url it already shows is a
    // reload, which throws away client-only state (page 2, a half-filled form) and in a desktop
    // window disconnects the session the assert is about to read (#1409).
    if (url !== undefined && options.sessionId !== undefined && options.sessions !== undefined) {
      alreadyAt = await pinnedTabIsAt(options.sessions, options.sessionId, url);
    }
    if (url !== undefined && options.sessionId === undefined && options.sessions !== undefined) {
      const opened = await leaseIfNoTab(caller, url, options.sessions, options.root, seedStorage);
      if ('failed' in opened) {
        return { code: 1, lines: ['verified: unknown', ...opened.failed] };
      }
      leased = opened.leased;
      alreadyAt = true === opened.alreadyAt;
    }
    const aimed = options.sessionId ?? leased;
    const pin = aimed === undefined ? {} : { sessionId: aimed };
    // A fresh lease, or a tab already showing this url, is already AT it; navigating again would
    // only reload the page — and reload a desktop window out from under the assert.
    if (url !== undefined && leased === undefined && !alreadyAt) {
      await caller.call(ReticleTool.NAVIGATE, { url, ...pin });
    }
    const waited = await waitForExpectation(caller, options.predicate, pin, options.timeoutMs);
    if ('refused' in waited) {
      return { code: 1, lines: ['verified: unknown', waited.refused] };
    }
    if ('timedOutMs' in waited) {
      return { code: 1, lines: assertTimedOutLines(waited.timedOutMs) };
    }
    const result = waited.result;
    const refusal = refusalText(result);
    if (refusal !== undefined) {
      return { code: 1, lines: [`verified: unknown`, refusal] };
    }
    const verdict = verdictOf(result);
    // Narrowed rather than stringified: these arrive as `unknown` off a record, and a verdict field
    // that is accidentally an object must not print as `[object Object]` in the one line a reader
    // acts on.
    const verified = asText(verdict?.['verified']);
    const reason = asText(verdict?.['verifiedReason']) ?? asText(verdict?.['failureReason']);
    const lines = [
      `verified: ${verified ?? 'unknown'}`,
      ...(reason === undefined ? [] : [`reason: ${reason}`]),
      JSON.stringify(verdict ?? result, null, 2),
    ];
    return { code: PROVED === verified ? 0 : 1, lines };
  } catch (error) {
    return {
      code: 1,
      lines: [
        `the verdict could not be taken: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  } finally {
    if (leased !== undefined) {
      await releaseLease(caller, leased);
    }
    await caller.close().catch(() => undefined);
  }
}

const EXPLORE_ACTION = 'explore';
const DRIVE_RUNNING = 'running';
/** The most one explore call waits on its drive (the tool's own ceiling), and the call's slack. */
const EXPLORE_WAIT_MAX_S = 240;
const CALL_SLACK_MS = 15_000;
const MS_PER_S = 1000;

/**
 * One Harness drive through the daemon, polled to its end or until `budgetMs` runs out.
 *
 * An explore answers `{ status: "running", runId }` when its drive outlasts the call's wait, so a
 * caller that wants the finished report asks again by `runId` rather than starting a second drive.
 */
export async function exploreToEnd(
  caller: ToolCaller,
  args: Record<string, unknown>,
  budgetMs: number,
  now: () => number = Date.now,
): Promise<unknown> {
  const deadline = now() + budgetMs;
  const ask = (more: Record<string, unknown>): Promise<unknown> => {
    const wait = Math.max(
      0,
      Math.min(EXPLORE_WAIT_MAX_S, Math.floor((deadline - now() - CALL_SLACK_MS) / MS_PER_S)),
    );
    return caller.call(
      ReticleTool.VERIFY,
      { ...more, action: EXPLORE_ACTION, wait },
      wait * MS_PER_S + CALL_SLACK_MS,
    );
  };
  let result = await ask(args);
  for (;;) {
    const report = verdictOf(result, 'status');
    const runId = report?.['runId'];
    if (DRIVE_RUNNING !== report?.['status'] || 'string' !== typeof runId || now() >= deadline) {
      return result;
    }
    result = await ask({ runId });
  }
}
