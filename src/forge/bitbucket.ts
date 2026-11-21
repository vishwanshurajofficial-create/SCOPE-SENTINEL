/**
 * Bitbucket facts client for the merge check.
 *
 * What the API actually costs, measured from the documented specs rather than assumed:
 *   - 1 request   GET /pullrequests/{id}            -> source/destination commit hashes + participants
 *   - 1..N requests GET /diffstat/{src}..{dst}      -> per-path change metadata, pagelen max 5000
 *   - 1..M requests GET /src/{commit}/{path}        -> file text at the exact source commit
 *
 * A 200-file PR is therefore 2 + up to 200 requests, not three. Paths with no analysable content
 * (deleted, binary, too large) are never fetched, and `budget` caps the rest so a huge PR blocks
 * instead of running out of wall-clock mid-analysis. Every failure returns `error`; none throws into
 * the decision, and every error blocks the merge.
 *
 * Scope note (verified against the OpenAPI specs): the PR read needs `read:pullrequest:bitbucket`,
 * but diffstat and `/src/{commit}/{path}` both list `read:repository:bitbucket`.
 *
 * URL construction uses `routeFromAbsolute`, not `route`. `route` rejects any interpolated parameter
 * containing `/` or `..`, and a repository path and a SHA revspec (`aaa..bbb`) both contain those,
 * so the template helper cannot express these two URLs at all. Path segments are validated and
 * percent-encoded here instead, because a PR author controls the file paths in the diffstat.
 */
import { requestBitbucket, routeFromAbsolute, type Response, type Route } from '@forge/api';

/** 512 MB per invocation. Uncompressed source is held as text here, so the cap is on bytes. */
const SOURCE_BYTE_BUDGET = 2_000_000;
/** The documented default is 500 with 5000 the maximum; asking for 5000 gets the most per request. */
const DIFFSTAT_PAGELEN = 5_000;
const API_HOST = 'https://api.bitbucket.org';

/** The payload's UUIDs go straight into a URL path, so their shape is enforced rather than trusted. */
const UUID_SHAPE = /^\{?[0-9a-fA-F-]{8,64}\}?$/;
const SHA = /^[0-9a-f]{7,64}$/i;

function apiRoute(path: string): Route {
  return routeFromAbsolute(`${API_HOST}${path}`);
}

/** Percent-encode each segment; a `/` inside a filename must not become a new path segment. */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export interface ChangeMeta {
  path: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  /** For a rename only: the path that no longer exists at the source revision. */
  oldPath?: string;
  /** "binary" in the diffstat attributes: no text to analyse. */
  binary: boolean;
}

export interface PrFacts {
  sourceSha: string;
  destinationSha: string;
  /** `repoFullName` as the core expects it: `owner/slug`. */
  repoFullName: string;
  participants: readonly { uuid: string; role: string; approved: boolean }[];
}

export interface SourceFile {
  path: string;
  /** Text at exactly `sourceSha`. */
  text: string;
}

export interface Facts {
  pr: PrFacts;
  changes: readonly ChangeMeta[];
  files: readonly SourceFile[];
  /** Set when any part of the fetch failed. A merge check with a fetch error must block. */
  error?: string;
  /** Requests actually issued, so the log line reports real cost rather than a guess. */
  requests: number;
  /** Paths deliberately not fetched, with the reason. Never silently dropped. */
  skipped: readonly { path: string; reason: string }[];
  /** Per-phase wall clock. Network latency stays separate from parsing time in the log. */
  timings: { prMs: number; diffstatMs: number; sourceMs: number };
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function digestItems(payload: unknown): unknown[] | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const values = (payload as { values?: unknown }).values;
  return Array.isArray(values) ? values : null;
}

function changeOf(item: unknown): ChangeMeta | null {
  if (typeof item !== 'object' || item === null) return null;
  const raw = item as Record<string, unknown>;
  const status = raw.status;
  if (status !== 'added' && status !== 'modified' && status !== 'removed' && status !== 'renamed') return null;
  const next = raw.new as Record<string, unknown> | undefined;
  const prev = raw.old as Record<string, unknown> | undefined;
  // A removal has no `new` object; the path is on `old`.
  const path = str(next?.path) ?? str(prev?.path);
  if (path === null) return null;
  const attributes = next?.attributes;
  return {
    path,
    status,
    // A rename removes the old path as well as adding the new one. Keeping both is what stops a
    // protected file being "deleted" by renaming it out of the protected directory.
    ...(status === 'renamed' && str(prev?.path) !== null ? { oldPath: str(prev?.path) as string } : {}),
    binary: attributes === 'binary' || (Array.isArray(attributes) && attributes.includes('binary')),
  };
}

/** Extensions worth parsing. Everything else is a skipped path with a stated reason. */
const ANALYSABLE = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|rs|php|cs|swift|scala|sh)$/i;

/** Hard cap on HTTP requests. On breach the fetch fails closed rather than truncating silently. */
const MAX_REQUESTS = 260;
/** Per-request timeout in ms: a hung request must not consume the whole invocation. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * A local budget, not a platform limit: 260 requests x 10 s each is 43 minutes, so the per-request
 * timeout alone does not bound an invocation. This does, and a slow-loris PR then blocks instead of
 * burning the invocation until the platform kills it.
 */
const TOTAL_BUDGET_MS = 60_000;
/** Diffstat entries held in memory. Bounds the change set a single invocation can be asked to hold. */
const MAX_CHANGES = 5_000;

export interface CheckAddress {
  workspaceUuid: string;
  repositoryUuid: string;
  pullRequestId: number;
}

/** The transport, injected so every failure branch is testable without a Forge runtime. */
export type Transport = (route: Route, init?: { signal?: AbortSignal }) => Promise<Response>;

export async function fetchFacts(address: CheckAddress, request: Transport = requestBitbucket): Promise<Facts> {
  const emptyPr = (): PrFacts => ({
    sourceSha: '',
    destinationSha: '',
    repoFullName: '',
    participants: [],
  });
  const failed = (error: string, requests: number, pr: PrFacts = emptyPr()): Facts => ({
    pr,
    changes: [],
    files: [],
    error,
    requests,
    skipped: [],
    timings: { prMs: 0, diffstatMs: 0, sourceMs: 0 },
  });

  if (!UUID_SHAPE.test(address.workspaceUuid)) return failed('workspace id is not a UUID', 0);
  if (!UUID_SHAPE.test(address.repositoryUuid)) return failed('repository id is not a UUID', 0);
  if (!Number.isInteger(address.pullRequestId) || address.pullRequestId <= 0) {
    return failed('pull request id is not a positive integer', 0);
  }

  let requests = 0;
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  // The payload carries UUIDs and the REST path accepts them verbatim (braces included), so no slug
  // lookup is needed. `UUID_SHAPE` above already excludes `/`, `.`, `?` and `#`, which is what keeps
  // this out of traversal territory; encoding the braces would contradict the documented form.
  const repoBase = `/2.0/repositories/${address.workspaceUuid}/${address.repositoryUuid}`;

  /** Why `get` refused to issue a request, so the caller reports the real cause. */
  let stopReason: string | undefined;

  async function get(path: string): Promise<Response | null> {
    if (requests >= MAX_REQUESTS) { stopReason = 'request budget exhausted'; return null; }
    if (Date.now() > deadline) { stopReason = `time budget of ${TOTAL_BUDGET_MS}ms exhausted`; return null; }
    requests += 1;
    // AbortSignal.timeout bounds every request: the platform's own wall-clock budget is undocumented.
    return request(apiRoute(path), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  }

  let prBody: Record<string, unknown>;
  const prStarted = Date.now();
  try {
    const response = await get(`${repoBase}/pullrequests/${address.pullRequestId}`);
    if (response === null) return failed(`${stopReason} before the pull request could be read`, requests);
    if (!response.ok) return failed(`pull request read returned HTTP ${response.status}`, requests);
    prBody = (await response.json()) as Record<string, unknown>;
  } catch (error) {
    return failed(`pull request read failed: ${error instanceof Error ? error.message : 'unknown'}`, requests);
  }
  const prMs = Date.now() - prStarted;

  const source = prBody.source as Record<string, unknown> | undefined;
  const destination = prBody.destination as Record<string, unknown> | undefined;
  const sourceSha = str((source?.commit as Record<string, unknown> | undefined)?.hash);
  const destinationSha = str((destination?.commit as Record<string, unknown> | undefined)?.hash);
  if (sourceSha === null || !SHA.test(sourceSha)) return failed('pull request source commit hash is missing or not a revision', requests);
  if (destinationSha === null || !SHA.test(destinationSha)) return failed('pull request destination commit hash is missing or not a revision', requests);

  const repoFullName = str((destination?.repository as Record<string, unknown> | undefined)?.full_name) ?? '';
  const participants: { uuid: string; role: string; approved: boolean }[] = [];
  if (Array.isArray(prBody.participants)) {
    for (const entry of prBody.participants) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { user, role, approved } = entry as Record<string, unknown>;
      const uuid = str((user as Record<string, unknown> | undefined)?.uuid);
      // Approval identity is a Bitbucket fact. It is not, and must never be read as, Jira authorization.
      if (uuid !== null) participants.push({ uuid, role: str(role) ?? 'PARTICIPANT', approved: approved === true });
    }
  }
  const pr: PrFacts = { sourceSha, destinationSha, repoFullName, participants };

  // Diffstat: metadata only. Page until `next` is absent; the documented maximum page size is 5000.
  const changes: ChangeMeta[] = [];
  const diffstatStarted = Date.now();
  let next: string | null = `${repoBase}/diffstat/${sourceSha}..${destinationSha}?pagelen=${DIFFSTAT_PAGELEN}`;
  let diffstatError: string | undefined;
  while (next !== null) {
    try {
      const response = await get(next);
      if (response === null) { diffstatError = `${stopReason} while reading the diffstat`; break; }
      if (!response.ok) { diffstatError = `diffstat returned HTTP ${response.status}`; break; }
      const body = (await response.json()) as Record<string, unknown>;
      const items = digestItems(body);
      if (items === null) { diffstatError = 'diffstat response has no values array'; break; }
      for (const item of items) {
        const change = changeOf(item);
        // A malformed entry means the change set is not fully known; that must not read as "no change".
        if (change === null) { diffstatError = 'diffstat entry could not be interpreted'; break; }
        changes.push(change);
        if (changes.length > MAX_CHANGES) { diffstatError = `change set exceeds ${MAX_CHANGES} entries`; break; }
      }
      if (diffstatError !== undefined) break;
      const link = str(body.next);
      // Only follow a `next` that is still this API host; a redirect chain elsewhere is not ours to follow.
      next = link === null ? null : new URL(link).host === 'api.bitbucket.org'
        ? `${new URL(link).pathname}${new URL(link).search}`
        : null;
      if (link !== null && next === null) { diffstatError = 'diffstat pagination pointed outside the Bitbucket API'; break; }
    } catch (error) {
      diffstatError = `diffstat read failed: ${error instanceof Error ? error.message : 'unknown'}`;
      break;
    }
  }
  if (diffstatError !== undefined) return failed(diffstatError, requests, pr);
  const diffstatMs = Date.now() - diffstatStarted;

  // Source at the exact source commit. Keyed to `sourceSha`, never a branch name: what is analysed must
  // be the revision being merged.
  // shortcut: source reads are sequential (concurrency 1), which is bounded but slow for a large PR.
  // Upgrade to a small parallel pool once a deployed probe measures the invocation's wall clock (U23).
  const files: SourceFile[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const sourceStarted = Date.now();
  let bytes = 0;
  let sourceError: string | undefined;
  for (const change of changes) {
    if (change.status === 'removed') { skipped.push({ path: change.path, reason: 'deleted in this revision' }); continue; }
    if (change.binary) {
      // A path we would have parsed, reported as binary, cannot be analysed at all — and skipping it
      // would let a contributor hide a forbidden import behind a NUL byte. Fail closed instead.
      if (ANALYSABLE.test(change.path)) { sourceError = `source file ${change.path} was reported binary and cannot be analysed`; break; }
      skipped.push({ path: change.path, reason: 'binary' });
      continue;
    }
    if (!ANALYSABLE.test(change.path)) { skipped.push({ path: change.path, reason: 'not a source file' }); continue; }
    // A path segment of ".." would climb out of the repository. Refuse it rather than normalise it.
    if (change.path.split('/').some((segment) => segment === '..' || segment === '.')) {
      sourceError = `diffstat path is not a plain repository path: ${change.path}`;
      break;
    }
    try {
      const response = await get(`${repoBase}/src/${sourceSha}/${encodePath(change.path)}`);
      if (response === null) { sourceError = `${stopReason} while reading source files`; break; }
      if (!response.ok) { sourceError = `source read for ${change.path} returned HTTP ${response.status}`; break; }
      // Refuse before buffering: the byte budget below is checked after `text()`, so without this a
      // single enormous file is downloaded into memory in full before being rejected.
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > SOURCE_BYTE_BUDGET - bytes) {
        sourceError = `source byte budget of ${SOURCE_BYTE_BUDGET} exceeded (${change.path} declares ${declared} bytes)`;
        break;
      }
      const text = await response.text();
      bytes += text.length;
      if (bytes > SOURCE_BYTE_BUDGET) { sourceError = `source byte budget of ${SOURCE_BYTE_BUDGET} exceeded`; break; }
      files.push({ path: change.path, text });
    } catch (error) {
      sourceError = `source read for ${change.path} failed: ${error instanceof Error ? error.message : 'unknown'}`;
      break;
    }
  }

  const timings = { prMs, diffstatMs, sourceMs: Date.now() - sourceStarted };
  const facts: Facts = { pr, changes, files, requests, skipped, timings };
  return sourceError === undefined ? facts : { ...facts, error: sourceError };
}
