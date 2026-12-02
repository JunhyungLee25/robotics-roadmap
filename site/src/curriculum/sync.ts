import { FORK_CONFIG } from '../fork-config'
import { parseResult, type Answer, type Attempt } from './quiz'
import type { Curriculum } from './types'

/** Spaced-repetition state for a single (lessonId, topic) pair. */
export interface SrsCard {
  /** Next due date YYYY-MM-DD (local date) */
  due: string
  /** Index into FORK_CONFIG.sync.srsIntervals: 0=1d, 1=3d, 2=7d, 3=14d, 4=30d */
  stage: number
  /** Last reviewed date YYYY-MM-DD */
  last: string
  /** Latest correctness */
  correct: boolean
  /** Lifetime wrong answer count */
  wrongCount: number
  /** Last variant index shown */
  lastVariant: number
  /** ISO timestamp for deterministic last-write-wins merge */
  updatedAt: string
}

export interface SyncState {
  version: 1
  updatedAt: string
  attempts: Record<string, Attempt[]>
  srs: Record<string, SrsCard>
}

export interface SyncConfig {
  owner: string
  repo: string
  branch: string
  path: string
  token: string
}

export type SyncPhase = 'local' | 'syncing' | 'synced' | 'offline' | 'error'

export interface SyncStatus {
  phase: SyncPhase
  dirty: boolean
  lastSyncedAt: string | null
  error: string | null
  hasToken: boolean
}

export type ReviewReason = 'wrong' | 'due' | 'custom-new' | 'practice'

export interface ReviewItem {
  lessonId: string
  lessonTitle: string
  branchColor: string
  topic: string
  reason: ReviewReason
  due: string | null
  stage: number
  wrongCount: number
  lastVariant: number | null
}

export interface ReviewBuckets {
  wrong: ReviewItem[]
  due: ReviewItem[]
  customNew: ReviewItem[]
  practice: ReviewItem[]
}

export const srsKey = (lessonId: string, topic: string) => `${lessonId}:${topic}`

/** Local YYYY-MM-DD date string (avoids UTC day rollover at 09:00 KST). */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** Add `days` to a YYYY-MM-DD date without local DST/timezone drift. */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000)
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

export function intervalDaysForStage(stage: number): number {
  const intervals = FORK_CONFIG.sync.srsIntervals
  return intervals[Math.max(0, Math.min(stage, intervals.length - 1))]
}

/**
 * Simple SRS schedule:
 * - Wrong: reset to stage 0 (1 day)
 * - Correct on first try or after a wrong answer: stage 0 (1 day)
 * - Correct on a later day (today > prev.last): advance stage 0->1->2->3->4 (1->3->7->14->30 days)
 * - Correct again on the same day: keep current stage so same-day retakes do not skip intervals
 */
export function updateSrsCard(
  prev: SrsCard | undefined,
  correct: boolean,
  variant: number,
  today: string = localToday(),
  nowIso: string = new Date().toISOString(),
): SrsCard {
  const intervals = FORK_CONFIG.sync.srsIntervals
  if (!correct) {
    return {
      due: addDays(today, intervals[0]),
      stage: 0,
      last: today,
      correct: false,
      wrongCount: (prev?.wrongCount ?? 0) + 1,
      lastVariant: variant,
      updatedAt: nowIso,
    }
  }
  let nextStage = 0
  if (prev && prev.correct) {
    nextStage = prev.last < today ? Math.min(prev.stage + 1, intervals.length - 1) : prev.stage
  }
  return {
    due: addDays(today, intervals[nextStage]),
    stage: nextStage,
    last: today,
    correct: true,
    wrongCount: prev?.wrongCount ?? 0,
    lastVariant: variant,
    updatedAt: nowIso,
  }
}

let attemptSeq = 0

/** Generate a globally unique attempt id (falls back cleanly in environments without crypto.randomUUID). */
export function createAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  attemptSeq += 1
  return `att-${Date.now().toString(36)}-${attemptSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function emptySyncState(): SyncState {
  return { version: 1, updatedAt: '', attempts: {}, srs: {} }
}

const MAX_EAST_TZ_OFFSET_MS = 14 * 60 * 60 * 1000

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function validSubmittedAt(attempt: Attempt): { iso: string; ms: number } | null {
  const raw = attempt.submittedAt?.trim()
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? null : { iso: raw, ms }
}

/**
 * Earliest UTC instant at which local calendar date `YYYY-MM-DD` can start anywhere on Earth (UTC+14:00).
 * Keeps legacy date-only attempts before same-day timestamped attempts in all timezones (e.g. 00:00-08:59 KST)
 * while preserving a strict, timezone-independent weak ordering across legacy and timestamped records.
 */
function legacyStartMs(date: string): number {
  const dateMs = Date.parse(`${date}T00:00:00.000Z`)
  return Number.isNaN(dateMs) ? Number.NEGATIVE_INFINITY : dateMs - MAX_EAST_TZ_OFFSET_MS
}

function legacyAttemptTimestamp(date: string): string {
  const ms = legacyStartMs(date)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : `${date}T00:00:00.000Z`
}

function attemptTimestamp(attempt: Attempt): string {
  return validSubmittedAt(attempt)?.iso ?? legacyAttemptTimestamp(attempt.date)
}

function compareIsoTimestamps(a: string, b: string): number {
  const ta = a ? Date.parse(a) : Number.NaN
  const tb = b ? Date.parse(b) : Number.NaN
  const aValid = !Number.isNaN(ta)
  const bValid = !Number.isNaN(tb)
  if (aValid && bValid && ta !== tb) return ta < tb ? -1 : 1
  if (aValid !== bValid) return aValid ? 1 : -1
  return compareCodeUnit(a, b)
}

function laterIso(a: string, b: string): string {
  return compareIsoTimestamps(a, b) >= 0 ? a : b
}

function attemptSortKey(attempt: Attempt): { ms: number; hasValidTs: boolean; iso: string } {
  const valid = validSubmittedAt(attempt)
  if (valid) return { ms: valid.ms, hasValidTs: true, iso: valid.iso }
  return {
    ms: legacyStartMs(attempt.date),
    hasValidTs: false,
    iso: '',
  }
}

function replayTopicCards(
  attempts: Readonly<Record<string, readonly Attempt[]>>,
  existingSrs: Readonly<Record<string, SrsCard>>,
  onlyMissing: boolean,
): Record<string, SrsCard> {
  const srs: Record<string, SrsCard> = { ...existingSrs }
  const hadCard = new Set(Object.keys(existingSrs))

  for (const [lessonId, rawList] of Object.entries(attempts)) {
    const list = sortAttempts(rawList)
    const replayed = new Map<string, { card: SrsCard; lastHasSubmittedAt: boolean }>()
    for (const attempt of list) {
      const valid = validSubmittedAt(attempt)
      const ts = valid?.iso ?? legacyAttemptTimestamp(attempt.date)
      const hasTs = valid !== null
      for (const ans of attempt.answers) {
        const key = srsKey(lessonId, ans.topic)
        if (onlyMissing && hadCard.has(key)) continue
        const prev = replayed.get(key)?.card
        replayed.set(key, {
          card: updateSrsCard(prev, ans.correct, ans.variant, attempt.date, ts),
          lastHasSubmittedAt: hasTs,
        })
      }
    }
    for (const [key, { card, lastHasSubmittedAt }] of replayed) {
      const prevExisting = existingSrs[key]
      if (
        !onlyMissing &&
        !lastHasSubmittedAt &&
        prevExisting &&
        prevExisting.due === card.due &&
        prevExisting.stage === card.stage &&
        prevExisting.last === card.last &&
        prevExisting.correct === card.correct &&
        prevExisting.wrongCount === card.wrongCount &&
        prevExisting.lastVariant === card.lastVariant
      ) {
        srs[key] = prevExisting
      } else {
        srs[key] = card
      }
    }
  }
  return srs
}

/** Backfill missing SRS cards by replaying existing attempts in order from first to last. */
export function backfillSrs(state: SyncState): SyncState {
  const attempts: Record<string, Attempt[]> = {}
  for (const [id, list] of Object.entries(state.attempts)) {
    if (list.length > 0) attempts[id] = sortAttempts(list)
  }
  return { ...state, attempts, srs: replayTopicCards(attempts, state.srs, true) }
}

function legacyAttemptSignature(a: Attempt): string {
  const body = a.answers.map((x) => `${x.topic}:${x.variant}:${x.choice}:${x.correct ? 1 : 0}`).join('|')
  return `${a.date}#${body}`
}

interface IndexedAttempt {
  attempt: Attempt
  index: number
  tieKey: string
}

function compareIndexedAttempts(x: IndexedAttempt, y: IndexedAttempt): number {
  const kx = attemptSortKey(x.attempt)
  const ky = attemptSortKey(y.attempt)
  if (kx.ms !== ky.ms) return kx.ms < ky.ms ? -1 : 1
  if (kx.hasValidTs !== ky.hasValidTs) return kx.hasValidTs ? 1 : -1
  const byId = compareCodeUnit(x.attempt.id?.trim() ?? '', y.attempt.id?.trim() ?? '')
  if (byId !== 0) return byId
  const byDate = compareCodeUnit(x.attempt.date, y.attempt.date)
  if (byDate !== 0) return byDate
  const byIso = compareCodeUnit(kx.iso, ky.iso)
  if (byIso !== 0) return byIso
  if (x.index !== y.index) return x.index - y.index
  return compareCodeUnit(x.tieKey, y.tieKey)
}

/** Order attempts deterministically by actual submission instant (falling back to date for legacy records). */
export function sortAttempts(list: readonly Attempt[]): Attempt[] {
  if (list.length <= 1) return [...list]
  return list
    .map((attempt, index): IndexedAttempt => ({
      attempt,
      index,
      tieKey: attempt.id?.trim() || legacyAttemptSignature(attempt),
    }))
    .sort(compareIndexedAttempts)
    .map((entry) => entry.attempt)
}

function mergeAttemptLists(local: readonly Attempt[], remote: readonly Attempt[]): Attempt[] {
  const entries: IndexedAttempt[] = []

  // 1. Stamped attempts (with unique `id`): deduplicate strictly by `id` so independent same-day submissions are preserved
  const byId = new Map<string, IndexedAttempt>()
  const addStamped = (list: readonly Attempt[]) => {
    list.forEach((a, index) => {
      const id = a.id?.trim()
      if (!id) return
      const existing = byId.get(id)
      if (!existing) {
        byId.set(id, { attempt: a, index, tieKey: id })
      } else if (!validSubmittedAt(existing.attempt) && validSubmittedAt(a)) {
        byId.set(id, { attempt: a, index: Math.min(existing.index, index), tieKey: id })
      }
    })
  }
  addStamped(remote)
  addStamped(local)
  entries.push(...byId.values())

  // 2. Legacy attempts (no `id`): preserve backward compatibility with multiset deduplication per signature
  const legacyLocal = local.map((a, index) => ({ a, index })).filter((x) => !x.a.id?.trim())
  const legacyRemote = remote.map((a, index) => ({ a, index })).filter((x) => !x.a.id?.trim())
  if (legacyLocal.length > 0 || legacyRemote.length > 0) {
    const localCounts = new Map<string, number>()
    const remoteCounts = new Map<string, number>()
    for (const { a } of legacyLocal) {
      const sig = legacyAttemptSignature(a)
      localCounts.set(sig, (localCounts.get(sig) ?? 0) + 1)
    }
    for (const { a } of legacyRemote) {
      const sig = legacyAttemptSignature(a)
      remoteCounts.set(sig, (remoteCounts.get(sig) ?? 0) + 1)
    }
    const target = new Map<string, number>()
    for (const sig of new Set([...localCounts.keys(), ...remoteCounts.keys()])) {
      target.set(sig, Math.max(localCounts.get(sig) ?? 0, remoteCounts.get(sig) ?? 0))
    }
    const seen = new Map<string, number>()
    const primary = legacyLocal.length >= legacyRemote.length ? legacyLocal : legacyRemote
    const secondary = primary === legacyLocal ? legacyRemote : legacyLocal
    for (const { a, index } of [...primary, ...secondary]) {
      const sig = legacyAttemptSignature(a)
      const count = seen.get(sig) ?? 0
      if (count < (target.get(sig) ?? 0)) {
        entries.push({ attempt: a, index, tieKey: sig })
        seen.set(sig, count + 1)
      }
    }
  }

  entries.sort(compareIndexedAttempts)
  return entries.map((e) => e.attempt)
}

/** Conflict-free merge of local and remote sync states, reconciling SRS deterministically from merged attempts. */
export function mergeSyncState(local: SyncState, remote: SyncState): SyncState {
  const lessonIds = new Set([...Object.keys(local.attempts), ...Object.keys(remote.attempts)])
  const attempts: Record<string, Attempt[]> = {}
  for (const id of [...lessonIds].sort()) {
    const merged = mergeAttemptLists(local.attempts[id] ?? [], remote.attempts[id] ?? [])
    if (merged.length > 0) attempts[id] = merged
  }

  const cardKeys = new Set([...Object.keys(local.srs), ...Object.keys(remote.srs)])
  const baseSrs: Record<string, SrsCard> = {}
  for (const key of cardKeys) {
    const a = local.srs[key]
    const b = remote.srs[key]
    if (!a) baseSrs[key] = b
    else if (!b) baseSrs[key] = a
    else {
      const newer = compareIsoTimestamps(a.updatedAt, b.updatedAt) >= 0 ? a : b
      baseSrs[key] = { ...newer, wrongCount: Math.max(a.wrongCount, b.wrongCount) }
    }
  }

  const srs = replayTopicCards(attempts, baseSrs, false)
  const updatedAt = laterIso(local.updatedAt, remote.updatedAt)
  return { version: 1, updatedAt, attempts, srs }
}

/** Record one lesson attempt (with unique id + submittedAt) into SyncState and update SRS for every answered topic. */
export function applyAttemptToState(
  state: SyncState,
  lessonId: string,
  attempt: Attempt,
  nowIso: string = new Date().toISOString(),
): SyncState {
  const validTs = validSubmittedAt(attempt)?.iso
  const stamped: Attempt = {
    ...attempt,
    id: attempt.id && attempt.id.trim() ? attempt.id.trim() : createAttemptId(),
    submittedAt: validTs ?? nowIso,
  }
  const existingList = state.attempts[lessonId] ?? []
  const combined = [...existingList, stamped]
  const sorted = sortAttempts(combined)
  const nextAttempts = {
    ...state.attempts,
    [lessonId]: sorted,
  }
  const appendedAtEnd =
    sorted.length === combined.length &&
    sorted[sorted.length - 1] === stamped &&
    existingList.every((item, idx) => sorted[idx] === item)
  let nextSrs: Record<string, SrsCard>
  if (appendedAtEnd) {
    nextSrs = { ...state.srs }
    for (const ans of stamped.answers) {
      const key = srsKey(lessonId, ans.topic)
      nextSrs[key] = updateSrsCard(nextSrs[key], ans.correct, ans.variant, stamped.date, attemptTimestamp(stamped))
    }
  } else {
    nextSrs = replayTopicCards({ [lessonId]: sorted }, state.srs, false)
  }
  const updatedAt = laterIso(attemptTimestamp(stamped), state.updatedAt)
  return {
    version: 1,
    updatedAt,
    attempts: nextAttempts,
    srs: nextSrs,
  }
}

/** Record cross-lesson review answers grouped by lessonId so map status & SRS both update. */
export function applyReviewAnswersToState(
  state: SyncState,
  items: readonly { lessonId: string; answer: Answer }[],
  today: string = localToday(),
  nowIso: string = new Date().toISOString(),
): SyncState {
  const byLesson = new Map<string, Answer[]>()
  for (const { lessonId, answer } of items) {
    const list = byLesson.get(lessonId) ?? []
    list.push(answer)
    byLesson.set(lessonId, list)
  }
  let next = state
  for (const [lessonId, answers] of byLesson) {
    next = applyAttemptToState(next, lessonId, { date: today, answers }, nowIso)
  }
  return next
}

function isValidSrsCard(v: unknown): v is SrsCard {
  const c = v as Partial<SrsCard> | null
  return (
    !!c &&
    typeof c.due === 'string' &&
    typeof c.stage === 'number' &&
    Number.isInteger(c.stage) &&
    typeof c.last === 'string' &&
    typeof c.correct === 'boolean' &&
    typeof c.wrongCount === 'number' &&
    typeof c.lastVariant === 'number' &&
    typeof c.updatedAt === 'string'
  )
}

export function parseSyncState(raw: string | null): SyncState {
  if (!raw) return emptySyncState()
  try {
    const doc = JSON.parse(raw) as Partial<SyncState> | null
    if (!doc || typeof doc !== 'object') return emptySyncState()
    const attempts: Record<string, Attempt[]> = {}
    if (doc.attempts && typeof doc.attempts === 'object') {
      for (const [id, list] of Object.entries(doc.attempts)) {
        const parsed = sortAttempts(parseResult(JSON.stringify({ attempts: list })).attempts)
        if (parsed.length > 0) attempts[id] = parsed
      }
    }
    const srs: Record<string, SrsCard> = {}
    if (doc.srs && typeof doc.srs === 'object') {
      for (const [k, v] of Object.entries(doc.srs)) {
        if (isValidSrsCard(v)) srs[k] = v
      }
    }
    return {
      version: 1,
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : '',
      attempts,
      srs: replayTopicCards(attempts, srs, false),
    }
  } catch {
    return emptySyncState()
  }
}

/** Build commute review queues across all lessons: wrong first, then SRS due, plus custom-new & practice. */
export function buildReviewBuckets(
  state: SyncState,
  curriculum: Curriculum,
  quizTopics: Readonly<Record<string, readonly string[]>>,
  today: string = localToday(),
): ReviewBuckets {
  const wrong: ReviewItem[] = []
  const due: ReviewItem[] = []
  const customNew: ReviewItem[] = []
  const practice: ReviewItem[] = []

  const branchColor = new Map(curriculum.branches.map((b) => [b.id, b.color]))

  for (const lesson of curriculum.lessons) {
    const topics = quizTopics[lesson.id] ?? []
    if (topics.length === 0) continue
    const color = branchColor.get(lesson.branch) ?? '#22d3ee'
    const isCustom = lesson.id.startsWith('my-')

    for (const topic of topics) {
      const card = state.srs[srsKey(lesson.id, topic)]
      if (!card) {
        if (isCustom) {
          customNew.push({
            lessonId: lesson.id,
            lessonTitle: lesson.title,
            branchColor: color,
            topic,
            reason: 'custom-new',
            due: null,
            stage: 0,
            wrongCount: 0,
            lastVariant: null,
          })
        }
        continue
      }

      const base = {
        lessonId: lesson.id,
        lessonTitle: lesson.title,
        branchColor: color,
        topic,
        due: card.due,
        stage: card.stage,
        wrongCount: card.wrongCount,
        lastVariant: card.lastVariant,
      }

      if (!card.correct) {
        wrong.push({ ...base, reason: 'wrong' })
      } else if (card.due <= today) {
        due.push({ ...base, reason: 'due' })
      }
      practice.push({ ...base, reason: 'practice' })
    }
  }

  wrong.sort((a, b) => b.wrongCount - a.wrongCount || (a.due ?? '').localeCompare(b.due ?? ''))
  due.sort((a, b) => (a.due ?? '').localeCompare(b.due ?? '') || b.wrongCount - a.wrongCount)
  practice.sort((a, b) => (a.due ?? '').localeCompare(b.due ?? '') || b.wrongCount - a.wrongCount)

  return { wrong, due, customNew, practice }
}

// ---------- localStorage persistence (safe in non-browser Vitest env) ----------

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function readRawLocalState(): string | null {
  return storage()?.getItem(FORK_CONFIG.sync.stateKey) ?? null
}

export function loadLocalState(): SyncState {
  return parseSyncState(readRawLocalState())
}

export function saveLocalState(state: SyncState) {
  try {
    storage()?.setItem(FORK_CONFIG.sync.stateKey, JSON.stringify(state))
  } catch {
    // ignore quota/private-mode storage failure
  }
}

export function isLocalDirty(): boolean {
  return storage()?.getItem(FORK_CONFIG.sync.dirtyKey) === '1'
}

export function setLocalDirty(dirty: boolean) {
  try {
    if (dirty) storage()?.setItem(FORK_CONFIG.sync.dirtyKey, '1')
    else storage()?.removeItem(FORK_CONFIG.sync.dirtyKey)
  } catch {
    // ignore
  }
}

export function defaultSyncConfig(): SyncConfig {
  return {
    owner: FORK_CONFIG.sync.owner,
    repo: FORK_CONFIG.sync.repo,
    branch: FORK_CONFIG.sync.branch,
    path: FORK_CONFIG.sync.path,
    token: '',
  }
}

export function loadSyncConfig(): SyncConfig {
  const base = defaultSyncConfig()
  try {
    const raw = storage()?.getItem(FORK_CONFIG.sync.configKey)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<SyncConfig>
    return {
      owner: typeof parsed.owner === 'string' && parsed.owner.trim() ? parsed.owner.trim() : base.owner,
      repo: typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : base.repo,
      branch: typeof parsed.branch === 'string' && parsed.branch.trim() ? parsed.branch.trim() : base.branch,
      path: typeof parsed.path === 'string' && parsed.path.trim() ? parsed.path.trim() : base.path,
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
    }
  } catch {
    return base
  }
}

export function saveSyncConfig(cfg: SyncConfig) {
  try {
    storage()?.setItem(FORK_CONFIG.sync.configKey, JSON.stringify(cfg))
  } catch {
    // ignore
  }
}

// ---------- GitHub Contents API (progress-data branch) ----------

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function fromBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

interface RemoteFile {
  sha: string | null
  state: SyncState
  rawJson: string | null
}

async function fetchRemoteState(cfg: SyncConfig): Promise<RemoteFile> {
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${cfg.path}?ref=${encodeURIComponent(cfg.branch)}`
  const res = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${cfg.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (res.status === 404) return { sha: null, state: emptySyncState(), rawJson: null }
  if (res.status === 401 || res.status === 403) {
    throw new Error('PAT 권한 오류: 이 fork 레포의 Contents (Read & Write) 권한을 확인하세요')
  }
  if (!res.ok) throw new Error(`GitHub 조회 실패 (${res.status})`)
  const data = (await res.json()) as { sha?: string; content?: string }
  const text = data.content ? fromBase64Utf8(data.content) : null
  return { sha: data.sha ?? null, state: parseSyncState(text), rawJson: text }
}

async function putRemoteState(cfg: SyncConfig, state: SyncState, sha: string | null): Promise<Response> {
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${cfg.path}`
  const serialized = `${JSON.stringify(state, null, 2)}\n`
  return fetch(url, {
    method: 'PUT',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      message: `Sync quiz progress (${localToday()})`,
      content: toBase64Utf8(serialized),
      branch: cfg.branch,
      ...(sha ? { sha } : {}),
    }),
  })
}

/**
 * Pull remote state, merge conflict-free with local state, and push back when needed.
 * Retries once on HTTP 409 (concurrent update from another device).
 */
export async function syncStateWithGitHub(cfg: SyncConfig, local: SyncState, dirty: boolean): Promise<SyncState> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const remote = await fetchRemoteState(cfg)
    const merged = mergeSyncState(local, remote.state)
    const mergedText = `${JSON.stringify(merged, null, 2)}\n`
    const remoteChanged = remote.rawJson === null || remote.rawJson.trim() !== mergedText.trim()

    if (!dirty && !remoteChanged) return merged

    const res = await putRemoteState(cfg, merged, remote.sha)
    if (res.status === 409 && attempt === 0) continue
    if (res.status === 401 || res.status === 403) {
      throw new Error('PAT 쓰기 권한 오류: Contents (Read & Write)와 progress-data 브랜치를 확인하세요')
    }
    if (res.status === 404 || res.status === 422) {
      throw new Error(`브랜치 "${cfg.branch}" 를 찾을 수 없습니다. 레포에 progress-data 브랜치가 있는지 확인하세요`)
    }
    if (!res.ok) throw new Error(`GitHub 저장 실패 (${res.status})`)
    return merged
  }
  throw new Error('동시 수정 충돌로 저장에 실패했습니다. 다시 시도해 주세요')
}
