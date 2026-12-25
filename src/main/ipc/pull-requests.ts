/**
 * Reviews IPC: pull request reads, the human writes, and the source control
 * accounts behind them. Registered on every host (Electron IPC, the phone's WS/TCP, the
 * headless server), so the backend that owns the projects answers. The
 * credential channels are admin-scoped by prefix in `shared/device-auth.ts`,
 * the write channels one by one.
 *
 * The service is module-level so its caches survive a window being closed
 * and reopened (which re-registers the handlers).
 */
import { execFile } from 'node:child_process'
import type { BackendHost } from '../backend/host'
import {
  PullRequestChannels,
  PullRequestPhoneChannels,
  PullRequestWriteChannels,
  SourceControlChannels,
} from '@shared/ipc-channels'
import {
  prKey,
  type GithubAccountState,
  type PrListData,
  type PrRef,
  type PrResult,
  type PrState,
  type SourceControlStatus,
  type SourceControlTestResult,
} from '@shared/pull-requests'
import { applyHidden } from '@shared/pull-request-groups'
import { parseRepoRefs } from '@shared/pull-request-hidden-repos'
import {
  canLinkToProject,
  isPrRef,
  type PrHistoryScanResult,
  type PrLink,
  type PrLinkChat,
  type PrLinkResult,
} from '@shared/pull-request-links'
import {
  getConversationByThreadId,
  getProjects,
  hidePullRequest,
  hidePullRequestRepos,
  linkConversationPullRequest,
  linkedPullRequestKeys,
  listHiddenPullRequestRepos,
  listHiddenPullRequests,
  listUnscannedPullRequestHistoryScanTargets,
  listConversationPullRequests,
  listLinkableChats,
  listPullRequestChats,
  markPullRequestHistoryScanned,
  resolveRootThreadId,
  setPullRequestLinkState,
  unhidePullRequest,
  unhidePullRequestKeys,
  unhidePullRequestRepos,
  unlinkConversationPullRequest,
} from '../db/database'
import { listHubChildren } from '../db/hubs'
import type { RuntimeEventBus } from '../provider/event-bus'
import type { PrReading } from '@shared/chat-snooze'
import type { BridgePrReading } from '../bridge/evidence'
import { storeConversationSettled } from '../conversations/chat-settle'
import { createSettleOnMerge, type SettleOnMerge } from '../pull-requests/settle-on-merge'
import { PullRequestAutoLinker } from '../pull-requests/auto-link'
import { PullRequestLinkSync } from '../pull-requests/link-sync'
import {
  MAX_HISTORY_SCAN_CHARS,
  scanPendingPullRequestHistory,
  scanPullRequestHistoryForConversation,
  type PullRequestHistoryScanDeps,
} from '../pull-requests/history-scan'
import { readConversationHistory } from '../pull-requests/history-source'
import { getSafeStorage, userDataDir } from '../runtime'
import { createMainLogger } from '../logger'
import { BitbucketClient, BitbucketProvider, testBitbucket } from '../pull-requests/bitbucket'
import { BitbucketCredentialStore, CredentialStoreError, validateBitbucketInput } from '../pull-requests/credentials'
import { GitHubProvider } from '../pull-requests/github'
import { PrHostError } from '../pull-requests/provider'
import { PullRequestService } from '../pull-requests/service'
import { phoneWrite } from '../pull-requests/phone-write-gate'
import { createDemoPullRequestService } from '../pull-requests/demo'
import { setAgentPullRequestAccess } from '../mcp/pr-tools'
import { currentBranch, hasNoRemote, remoteHasBranch } from '../pull-requests/branch-check'
import { resolveRepoDir, scanChildRepoDirs } from '../pull-requests/project-repos'

const log = createMainLogger('ipc:pull-requests')
const DEMO = process.env.SB_DEMO_ADAPTER === '1'
const HISTORY_SCAN_START_DELAY_MS = 2_000

function readRemotes(projectPath: string): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', ['-C', projectPath, 'remote', '-v'], { timeout: 5_000 }, (err, stdout) => {
      if (err) {
        log.debug('git remote -v failed', { projectPath, err: err.message })
        resolve('')
        return
      }
      resolve(String(stdout))
    })
  })
}

const credentials = new BitbucketCredentialStore(userDataDir, getSafeStorage)
const github = new GitHubProvider()
let bitbucket: { provider: BitbucketProvider; creds: object } | null = null

function bitbucketProvider(): BitbucketProvider | null {
  const creds = credentials.read()
  if (!creds) return null
  if (bitbucket?.creds !== creds) bitbucket = { provider: new BitbucketProvider(new BitbucketClient(creds)), creds }
  return bitbucket.provider
}

let service: PullRequestService | null = null
function getService(): PullRequestService {
  service ??= DEMO
    ? createDemoPullRequestService(listHiddenPullRequestRepos)
    : new PullRequestService({
        listProjects: () => getProjects().map((p) => p.path),
        readRemotes,
        scanChildRepos: scanChildRepoDirs,
        github: () => github,
        bitbucket: bitbucketProvider,
        bitbucketState: () => credentials.status(),
        hiddenRepos: listHiddenPullRequestRepos,
      })
  return service
}

async function githubState(): Promise<GithubAccountState> {
  if (DEMO) return { state: 'signed_in', login: 'tejas' }
  try {
    return { state: 'signed_in', login: await github.viewerLogin() }
  } catch (err) {
    if (err instanceof PrHostError) {
      if (err.error.kind === 'gh_missing') return { state: 'gh_missing' }
      if (err.error.kind === 'token_rejected') return { state: 'signed_out' }
      return { state: 'unknown', message: err.error.message }
    }
    log.warn('reading the gh login failed', err)
    return { state: 'unknown', message: 'Could not run gh.' }
  }
}

/** `created`: an agent opened this PR, so a Reviews screen that is showing refreshes its list. */
let notifyLinks: (conversationId: string, created?: boolean) => void = () => {}
let backgroundHistoryScanStarted = false

/**
 * The last failure automatic linking hit per root chat, in memory: the agent
 * reads it through `list_thread_pull_requests`. A restart forgets it, like
 * the failure would be retried anyway.
 */
const linkProblems = new Map<string, { at: number; message: string }>()

function recordLinkProblem(threadId: string, message: string): void {
  linkProblems.set(resolveRootThreadId(threadId), { at: Date.now(), message })
}

/** What the PR code asks about a chat before a merge settles it. */
export interface LinkedChatActivity {
  busy: (threadId: string) => boolean
  needsUser: (threadId: string) => boolean
}

let settleOnMerge: (chatId: string, prNumber: number) => void = () => {}
let settleOnMergeRetries: SettleOnMerge | null = null

/**
 * Stores a PR's state on its links and returns the chats whose link changed.
 * A change to merged settles each such chat, once per change: at once when it
 * is idle, else when its turn ends (see `settle-on-merge.ts`).
 */
function storeLinkState(ref: PrRef, state: PrState, observedAt = Date.now()): string[] {
  let changed: string[]
  try {
    changed = setPullRequestLinkState(ref, state, observedAt)
  } catch (err) {
    log.warn('storing a linked pull request state failed', { number: ref.number, err: String(err) })
    return []
  }
  if (state === 'merged') for (const chatId of changed) settleOnMerge(chatId, ref.number)
  return changed
}

/** Keys of every linked PR, so a list read writes state only for those. */
function readLinkedPrKeys(): Set<string> {
  try {
    return linkedPullRequestKeys()
  } catch (err) {
    log.warn('reading linked pull request keys failed', { err: String(err) })
    return new Set()
  }
}

/**
 * Auto-links PRs named in a chat's output (see `pull-requests/auto-link.ts`)
 * and tells clients when any chat's links change. Re-attach with each new
 * registry and host, like the push notifier.
 */
export function attachPullRequestAutoLink(
  bus: RuntimeEventBus,
  host: BackendHost,
  chats: LinkedChatActivity,
): () => void {
  notifyLinks = (conversationId, created) =>
    host.emit(PullRequestChannels.LINKS_CHANGED, { conversationId, ...(created ? { created: true } : {}) })
  settleOnMergeRetries?.cancel()
  const settler = createSettleOnMerge({
    readChat: (chatId) => {
      const row = getConversationByThreadId(chatId)
      if (!row) return null
      return {
        id: row.id,
        settledAt: row.settled_at ?? null,
        linkedStates: listConversationPullRequests(row.id).map((link) => link.state ?? null),
        hasChildren: listHubChildren(row.id, { includeSettled: true }).length > 0,
      }
    },
    rootOf: resolveRootThreadId,
    busy: chats.busy,
    needsUser: chats.needsUser,
    store: (id, settledAt, prNumber) => storeConversationSettled(host, id, settledAt, { prNumber }),
  })
  settleOnMergeRetries = settler
  settleOnMerge = settler.settle
  const linker = new PullRequestAutoLinker({
    conversationFor: (threadId) => {
      const row = getConversationByThreadId(threadId)
      return row ? { id: row.id, projectPath: row.project_path, cwd: row.worktree_path || row.project_path } : null
    },
    projectRepos: (projectPath) => getService().projectRepos(projectPath),
    repoForProject: (projectPath) => getService().repoFor(projectPath),
    link: (conversationId, ref) => linkConversationPullRequest(conversationId, ref, 'auto'),
    notify: (conversationId) => notifyLinks(conversationId),
    problem: recordLinkProblem,
  })
  const sync = new PullRequestLinkSync({
    conversationFor: (threadId) => {
      const row = getConversationByThreadId(threadId)
      return row ? { id: row.id, projectPath: row.project_path, cwd: row.worktree_path || row.project_path } : null
    },
    projectRepos: (projectPath) => getService().projectRepos(projectPath),
    reposFor: (dir) => getService().reposFor(dir),
    currentBranch: (cwd) => currentBranch(cwd),
    openPullRequestFor: (repo, branch) => getService().openPullRequestFor(repo, branch),
    linkedPrs: (chatId) => listConversationPullRequests(chatId),
    link: (chatId, ref) => linkConversationPullRequest(chatId, ref, 'auto'),
    prState: async (ref) => {
      const read = await getService().detail(ref)
      return read.ok ? { ok: true, data: read.data.state } : read
    },
    setState: storeLinkState,
    notify: (chatId) => notifyLinks(chatId),
    problem: recordLinkProblem,
  })
  const stopLinker = bus.subscribe((event) => void linker.onEvent(event))
  // The demo adapter's fixture stays as seeded, for the visual harness.
  const stopSync = DEMO ? () => {} : bus.subscribe((event) => void sync.onEvent(event))
  const stopSettler = bus.subscribe((event) => settler.onEvent(event))
  return () => {
    stopLinker()
    stopSettler()
    stopSync()
    settler.cancel()
    if (settleOnMergeRetries === settler) {
      settleOnMergeRetries = null
      settleOnMerge = () => {}
    }
  }
}

/** `github:owner/repo#512` (`prKey`) back to a ref, or null. */
function refFromKey(key: string): PrRef | null {
  const m = /^(github|bitbucket):([^/]+)\/(.+)#(\d+)$/.exec(key)
  return m ? { host: m[1] as PrRef['host'], owner: m[2], name: m[3], number: Number(m[4]) } : null
}

/** A PR read for the snooze PR wake (`shared/chat-snooze.ts`), by `prKey`; null when it cannot be read. */
export async function readPullRequestForSnooze(key: string): Promise<PrReading | null> {
  const ref = refFromKey(key)
  if (!ref) return null
  const read = await getService().detail(ref)
  if (!read.ok) return null
  const changes = read.data.activity
    .filter((a) => a.kind === 'reviewed' && a.summary === 'requested changes')
    .map((a) => a.at)
  return {
    number: ref.number,
    state: read.data.state,
    updatedAt: read.data.updatedAt,
    headSha: read.data.headSha,
    checksFailed: read.data.checks.state === 'failure',
    changesRequestedAt: changes.length > 0 ? Math.max(...changes) : null,
  }
}

/**
 * A linked pull request as the Instinct bridge's evidence reads it. Null when
 * the host could not be read, which the projection reports as `unavailable`,
 * never as "no pull request".
 */
export async function readPullRequestForBridge(ref: PrRef): Promise<BridgePrReading | null> {
  const read = await getService().detail(ref)
  if (!read.ok) return null
  const { url, sourceBranch, state, headSha, checks } = read.data
  return {
    url,
    sourceBranch: sourceBranch || null,
    state,
    headSha,
    checks: { state: checks.state, total: checks.total, passed: checks.passed, failed: checks.failed },
  }
}

/** A snooze PR read found the PR merged: settle the chat by the same rule as a linked PR's merge. */
export function settleChatOnMerge(chatId: string, prNumber: number): void {
  settleOnMerge(chatId, prNumber)
}

function registerLinkHandlers(host: BackendHost): void {
  host.handle(PullRequestChannels.LINKS, (threadId: unknown): PrLink[] =>
    typeof threadId === 'string' ? listConversationPullRequests(threadId) : [],
  )
  host.handle(PullRequestChannels.LINKED_CHATS, (ref: unknown): PrLinkChat[] =>
    isPrRef(ref) ? listPullRequestChats(ref) : [],
  )
  host.handle(PullRequestChannels.LINKABLE_CHATS, async (ref: unknown): Promise<PrLinkChat[]> =>
    isPrRef(ref) ? listLinkableChats(await getService().projectPathsFor(ref)) : [],
  )

  // Same rule as the auto-link: only a PR of a repository the chat's project covers.
  host.handle(PullRequestChannels.LINK, async (threadId: unknown, ref: unknown): Promise<PrLinkResult> => {
    if (typeof threadId !== 'string' || !isPrRef(ref)) return { ok: false, message: 'Not a chat and a pull request.' }
    const chat = getConversationByThreadId(threadId)
    if (!chat) return { ok: false, message: 'That chat no longer exists.' }
    if (!canLinkToProject(ref, await getService().projectRepos(chat.project_path))) {
      return { ok: false, message: "This pull request is not on a repository of that chat's project." }
    }
    if (linkConversationPullRequest(chat.id, ref, 'manual')) notifyLinks(chat.id)
    return { ok: true }
  })

  host.handle(PullRequestChannels.UNLINK, (threadId: unknown, ref: unknown): PrLinkResult => {
    if (typeof threadId !== 'string' || !isPrRef(ref)) return { ok: false, message: 'Not a chat and a pull request.' }
    if (unlinkConversationPullRequest(threadId, ref)) notifyLinks(resolveRootThreadId(threadId))
    return { ok: true }
  })

  // Re-scans one chat on request, scanned before or not; same rules as the background scan.
  host.handle(PullRequestChannels.HISTORY_SCAN, async (threadId: unknown): Promise<PrHistoryScanResult> => {
    if (typeof threadId !== 'string') return { ok: false, message: 'Not a chat.' }
    const chat = getConversationByThreadId(threadId)
    if (!chat) return { ok: false, message: 'This chat has no Switchboard record to link to.' }
    try {
      const { linked, capped } = await scanPullRequestHistoryForConversation(
        { id: chat.id, projectPath: chat.project_path, worktreePath: chat.worktree_path },
        historyScanDeps(),
      )
      return { ok: true, linked, capped, capChars: MAX_HISTORY_SCAN_CHARS }
    } catch (err) {
      log.warn('scanning a chat for pull requests failed', { threadId, err: String(err) })
      recordLinkProblem(chat.id, `Scanning this chat's history for pull requests failed: ${String(err)}`)
      return { ok: false, message: 'Could not read this chat; see the log.' }
    }
  })
}

function historyScanDeps(): PullRequestHistoryScanDeps {
  return {
    listUnscanned: listUnscannedPullRequestHistoryScanTargets,
    readHistory: readConversationHistory,
    projectRepos: (projectPath) => getService().projectRepos(projectPath),
    repoForProject: (projectPath) => getService().repoFor(projectPath),
    link: (conversationId, ref) => linkConversationPullRequest(conversationId, ref, 'auto'),
    notify: (conversationId) => notifyLinks(conversationId),
    markScanned: (conversationId) => markPullRequestHistoryScanned(conversationId),
    problem: recordLinkProblem,
  }
}

/**
 * Scans the stored history of every chat not scanned yet, once, shortly after
 * launch. Call after `attachPullRequestAutoLink`, so new links reach clients.
 */
export function startPullRequestHistoryScan(): void {
  // The demo adapter's fixture stays as seeded, for the visual harness.
  if (backgroundHistoryScanStarted || DEMO) return
  backgroundHistoryScanStarted = true
  setTimeout(() => {
    void scanPendingPullRequestHistory(historyScanDeps())
      .then((results) => {
        if (results.length === 0) return
        log.info('pull request history scan finished', {
          chats: results.length,
          linked: results.reduce((sum, result) => sum + result.linked, 0),
          capped: results.filter((result) => result.capped).length,
        })
      })
      .catch((err) => {
        log.warn('pull request history scan failed', err)
      })
  }, HISTORY_SCAN_START_DELAY_MS)
}

/** Marks the PRs the user hid, and clears the hides whose PR came back (`hiddenComesBack`). */
function withHidden(result: PrResult<PrListData>): PrResult<PrListData> {
  if (!result.ok) return result
  try {
    const { hidden, cameBack } = applyHidden(result.data.prs, listHiddenPullRequests(), result.data.fetchedAt)
    if (cameBack.length > 0) {
      unhidePullRequestKeys(cameBack)
      log.info('hidden pull requests came back', { count: cameBack.length })
    }
    return { ok: true, data: { ...result.data, hidden } }
  } catch (err) {
    log.warn('reading hidden pull requests failed', err)
    return result
  }
}

function registerHideHandlers(host: BackendHost): void {
  const toggle =
    (hide: boolean) =>
    (ref: unknown): { ok: boolean; message?: string } => {
      if (!isPrRef(ref)) return { ok: false, message: 'Not a pull request.' }
      try {
        if (hide) hidePullRequest(ref)
        else unhidePullRequest(ref)
        return { ok: true }
      } catch (err) {
        log.warn('saving a hidden pull request failed', err)
        return { ok: false, message: 'Could not save that; see the log.' }
      }
    }
  host.handle(PullRequestChannels.HIDE, toggle(true))
  host.handle(PullRequestChannels.UNHIDE, toggle(false))

  const toggleRepos =
    (hide: boolean) =>
    (value: unknown): { ok: boolean; message?: string } => {
      const repos = parseRepoRefs(value)
      if (!repos) return { ok: false, message: 'Not a list of repositories.' }
      try {
        if (hide) hidePullRequestRepos(repos)
        else unhidePullRequestRepos(repos)
        log.info(hide ? 'repositories hidden from Reviews' : 'repositories shown in Reviews again', {
          count: repos.length,
        })
        return { ok: true }
      } catch (err) {
        log.warn('saving hidden repositories failed', err)
        return { ok: false, message: 'Could not save that; see the log.' }
      }
    }
  host.handle(PullRequestChannels.HIDE_REPOS, toggleRepos(true))
  host.handle(PullRequestChannels.UNHIDE_REPOS, toggleRepos(false))
}

/** A merge or decline from Reviews: the PR's links show it at once rather than at the next sync. */
function afterTerminalWrite<T>(ref: unknown, state: PrState, result: PrResult<T>): PrResult<T> {
  if (result.ok && isPrRef(ref)) for (const chatId of storeLinkState(ref, state)) notifyLinks(chatId)
  return result
}

export function registerPullRequestHandlers(host: BackendHost): void {
  registerLinkHandlers(host)
  registerHideHandlers(host)
  // The agent tools of the Switchboard MCP server read and write through the
  // same service, so the host re-reads and validation apply to them too.
  setAgentPullRequestAccess({
    linkedPrs: (chatId) => listConversationPullRequests(chatId).map((link) => link.ref),
    detail: (ref) => getService().detail(ref),
    conversations: (ref) => getService().conversations(ref),
    files: (ref) => getService().files(ref),
    reply: (ref, input) => getService().reply(ref, input),
    setResolved: (ref, input, resolved) => getService().setResolved(ref, input, resolved),
    rerunCheck: (ref, input) => getService().rerunCheck(ref, input),
    inlineComment: (ref, input) => getService().inlineComment(ref, input),
    submitReview: (ref, input) => getService().submitReview(ref, input),
    chatProject: (chatId) => getConversationByThreadId(chatId)?.project_path ?? null,
    repoFor: (dir) => getService().repoFor(dir),
    projectRepos: (projectPath, opts) => getService().projectRepos(projectPath, opts),
    resolveRepoDir: (projectPath, repoPath) => resolveRepoDir(projectPath, repoPath),
    hasNoRemote: (dir) => hasNoRemote(dir),
    currentBranch: (cwd) => currentBranch(cwd),
    remoteHasBranch: (cwd, repo, branch) => remoteHasBranch(cwd, repo, branch),
    defaultBranch: (repo) => getService().defaultBranch(repo),
    openPullRequestFor: (repo, branch) => getService().openPullRequestFor(repo, branch),
    createPullRequest: (repo, input) => getService().createPullRequest(repo, input),
    reviewerPool: (repo) => getService().reviewerPool(repo),
    // An explicit ask, like Reviews' "Link to chat": it relinks one the user unlinked before.
    linkToChat: (chatId, ref, created) => {
      let added = false
      try {
        added = linkConversationPullRequest(chatId, ref, created ? 'created' : 'agent')
      } catch (err) {
        // The PR exists either way; the agent must still hear its URL, not a failure it would retry.
        log.warn('linking an agent-opened pull request failed', { number: ref.number, err: String(err) })
        if (created) notifyLinks(resolveRootThreadId(chatId), created)
        return false
      }
      if (added || created) notifyLinks(resolveRootThreadId(chatId), created)
      return true
    },
    links: (chatId) => listConversationPullRequests(chatId),
    unlinkFromChat: (chatId, ref) => {
      const removed = unlinkConversationPullRequest(chatId, ref)
      if (removed) notifyLinks(resolveRootThreadId(chatId))
      return removed
    },
    linkProblem: (chatId) => linkProblems.get(resolveRootThreadId(chatId)) ?? null,
  })
  host.handle(PullRequestChannels.LIST, async () => {
    const startedAt = Date.now()
    const result = withHidden(await getService().list())
    // The list is a free state read for every linked PR in it, as of when it started.
    if (result.ok) {
      const linked = readLinkedPrKeys()
      const changed = new Set(
        result.data.prs
          .filter((pr) => linked.has(prKey(pr.ref)))
          .flatMap((pr) => storeLinkState(pr.ref, pr.state, startedAt)),
      )
      for (const chatId of changed) notifyLinks(chatId)
    }
    return result
  })
  host.handle(PullRequestChannels.DETAIL, (ref: unknown) => getService().detail(ref))
  host.handle(PullRequestChannels.FILES, (ref: unknown) => getService().files(ref))
  host.handle(PullRequestChannels.CONVERSATIONS, (ref: unknown) => getService().conversations(ref))
  host.handle(PullRequestChannels.CHECKS, (ref: unknown) => getService().checks(ref))
  host.handle(PullRequestChannels.REVIEWER_CANDIDATES, (ref: unknown) => getService().reviewerCandidates(ref))

  host.handle(PullRequestPhoneChannels.WRITE_ACCOUNT, (ref: unknown) => getService().writeAccount(ref))
  host.handle(
    PullRequestWriteChannels.REPLY,
    phoneWrite('reply', getService, (ref, input) => getService().reply(ref, input)),
  )
  host.handle(
    PullRequestWriteChannels.RESOLVE,
    phoneWrite('resolve', getService, (ref, input) => getService().setResolved(ref, input, true)),
  )
  host.handle(PullRequestWriteChannels.UNRESOLVE, (ref: unknown, input: unknown) =>
    getService().setResolved(ref, input, false),
  )
  host.handle(
    PullRequestWriteChannels.COMMENT,
    phoneWrite('comment', getService, (ref, input) => getService().comment(ref, input)),
  )
  host.handle(PullRequestWriteChannels.INLINE_COMMENT, (ref: unknown, input: unknown) =>
    getService().inlineComment(ref, input),
  )
  host.handle(
    PullRequestWriteChannels.SUBMIT_REVIEW,
    phoneWrite('review', getService, (ref, input) => getService().submitReview(ref, input)),
  )
  host.handle(PullRequestWriteChannels.MERGE, async (ref: unknown, input: unknown) =>
    afterTerminalWrite(ref, 'merged', await getService().merge(ref, input)),
  )
  host.handle(PullRequestWriteChannels.RERUN_CHECK, (ref: unknown, input: unknown) =>
    getService().rerunCheck(ref, input),
  )
  host.handle(PullRequestWriteChannels.ADD_REVIEWER, (ref: unknown, input: unknown) =>
    getService().addReviewer(ref, input),
  )
  host.handle(PullRequestWriteChannels.REMOVE_REVIEWER, (ref: unknown, input: unknown) =>
    getService().removeReviewer(ref, input),
  )
  host.handle(PullRequestWriteChannels.DECLINE, async (ref: unknown) =>
    afterTerminalWrite(ref, 'closed', await getService().decline(ref)),
  )

  host.handle(SourceControlChannels.STATUS, async (): Promise<SourceControlStatus> => ({
    bitbucket: DEMO ? { state: 'configured', email: 'tejas@example.com' } : credentials.status(),
    github: await githubState(),
  }))

  host.handle(SourceControlChannels.SET_BITBUCKET, (input: unknown): { ok: boolean; message?: string } => {
    try {
      credentials.save(validateBitbucketInput(input))
      return { ok: true }
    } catch (err) {
      if (err instanceof CredentialStoreError) return { ok: false, message: err.message }
      log.error('saving Bitbucket credentials failed', err instanceof Error ? err.message : 'error')
      return { ok: false, message: 'Saving failed; see the log.' }
    }
  })

  // A failed removal still rejects, so the Settings card reports it instead of showing the account as gone.
  host.handle(SourceControlChannels.REMOVE_BITBUCKET, () => {
    try {
      credentials.remove()
    } catch (err) {
      log.error('removing Bitbucket credentials failed', err instanceof Error ? err.message : 'error')
      throw err
    }
    bitbucket = null
    return { ok: true }
  })

  /** Tests the saved account, or the email + token typed in the form before saving. */
  host.handle(
    SourceControlChannels.TEST,
    async (hostName: unknown, input?: unknown): Promise<SourceControlTestResult> => {
      if (hostName === 'github') {
        const state = await githubState()
        if (state.state === 'signed_in') return { ok: true, message: `Signed in to gh as ${state.login}.` }
        if (state.state === 'gh_missing')
          return {
            ok: false,
            message: 'gh is not installed where the backend runs. Install it, then run gh auth login.',
          }
        if (state.state === 'signed_out')
          return { ok: false, message: 'gh is signed out. Run gh auth login in a terminal.' }
        return { ok: false, message: state.message }
      }
      if (hostName !== 'bitbucket') return { ok: false, message: 'Unknown host.' }
      if (DEMO) return { ok: true, message: 'Signed in as Tejas.\nAll 3 project repositories are readable.' }
      if (credentials.status().state === 'needs_desktop')
        return { ok: false, message: 'Bitbucket needs the desktop app in this release.' }
      let creds
      try {
        creds = input ? validateBitbucketInput(input) : credentials.read()
      } catch (err) {
        if (err instanceof CredentialStoreError) return { ok: false, message: err.message }
        throw err
      }
      if (!creds) return { ok: false, message: 'Enter an email and API token first.' }
      const repos = [...(await getService().detect()).repos.values()]
        .map((e) => e.repo)
        .filter((r) => r.host === 'bitbucket')
      return testBitbucket(new BitbucketClient(creds), repos)
    },
  )
}
