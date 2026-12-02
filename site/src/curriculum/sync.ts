import { CONFIG } from '../config'
import { parseResult, type Answer, type Attempt } from './quiz'
import type { Curriculum } from './types'

/** Spaced-repetition state for a single (lessonId, topic) pair. */
export interface SrsCard {
  /** Next due date YYYY-MM-DD (local date) */
  due: string
  /** Index into CONFIG.sync.srsIntervals: 0=1d, 1=3d, 2=7d, 3=14d, 4=30d */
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
  const intervals = CONFIG.sync.srsIntervals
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
  const intervals = CONFIG.sync.srsIntervals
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

export function emptySyncState(): SyncState {
  return { version: 1, updatedAt: '', attempts: {}, srs: {} }
}

/** Backfill missing SRS cards from existing attempts (e.g., initial progress/*.json). */
export function backfillSrs(state: SyncState): SyncState {
  const srs: Record<string, SrsCard> = { ...state.srs }
  for (const [lessonId, list] of Object.entries(state.attempts)) {
    for (const attempt of list) {
      for (const ans of attempt.answers) {
        const key = srsKey(lessonId, ans.topic)
        if (!srs[key]) {
          srs[key] = updateSrsCard(undefined, ans.correct, ans.variant, attempt.date, `${attempt.date}T00:00:00.000Z`)
        }
      }
    }
  }
  return { ...state, srs }
}

function attemptSignature(a: Attempt): string {
  const body = a.answers.map((x) => `${x.topic}:${x.variant}:${x.choice}:${x.correct ? 1 : 0}`).join('|')
  return `${a.date}#${body}`
}

function mergeAttemptLists(local: readonly Attempt[], remote: readonly Attempt[]): Attempt[] {
  // Preserve chronological order while deduplicating identical attempts across devices
  const combined: Attempt[] = []
  const counts = new Map<string, number>()
  const localCounts = new Map<string, number>()
  const remoteCounts = new Map<string, number>()
  for (const a of local) {
    const sig = attemptSignature(a)
    localCounts.set(sig, (localCounts.get(sig) ?? 0) + 1)
  }
  for (const a of remote) {
    const sig = attemptSignature(a)
    remoteCounts.set(sig, (remoteCounts.get(sig) ?? 0) + 1)
  }
  const target = new Map<string, number>()
  for (const sig of new Set([...localCounts.keys(), ...remoteCounts.keys()])) {
    target.set(sig, Math.max(localCounts.get(sig) ?? 0, remoteCounts.get(sig) ?? 0))
  }
  // Interleave by date: remote first for ties, then remaining local
  const ordered = [...remote, ...local].sort((a, b) => a.date.localeCompare(b.date))
  for (const a of ordered) {
    const sig = attemptSignature(a)
    const seen = counts.get(sig) ?? 0
    if (seen < (target.get(sig) ?? 0)) {
      combined.push(a)
      counts.set(sig, seen + 1)
    }
  }
  return combined
}

/** Conflict-free merge of local and remote sync states. */
export function mergeSyncState(local: SyncState, remote: SyncState): SyncState {
  const lessonIds = new Set([...Object.keys(local.attempts), ...Object.keys(remote.attempts)])
  const attempts: Record<string, Attempt[]> = {}
  for (const id of [...lessonIds].sort()) {
    const merged = mergeAttemptLists(local.attempts[id] ?? [], remote.attempts[id] ?? [])
    if (merged.length > 0) attempts[id] = merged
  }

  const cardKeys = new Set([...Object.keys(local.srs), ...Object.keys(remote.srs)])
  const srs: Record<string, SrsCard> = {}
  for (const key of cardKeys) {
    const a = local.srs[key]
    const b = remote.srs[key]
    if (!a) srs[key] = b
    else if (!b) srs[key] = a
    else {
      const newer = a.updatedAt >= b.updatedAt ? a : b
      srs[key] = { ...newer, wrongCount: Math.max(a.wrongCount, b.wrongCount) }
    }
  }

  const updatedAt = local.updatedAt >= remote.updatedAt ? local.updatedAt : remote.updatedAt
  return backfillSrs({ version: 1, updatedAt, attempts, srs })
}

/** Record one lesson attempt into SyncState and update SRS for every answered topic. */
export function applyAttemptToState(
  state: SyncState,
  lessonId: string,
  attempt: Attempt,
  nowIso: string = new Date().toISOString(),
): SyncState {
  const nextAttempts = {
    ...state.attempts,
    [lessonId]: [...(state.attempts[lessonId] ?? []), attempt],
  }
  const nextSrs = { ...state.srs }
  for (const ans of attempt.answers) {
    const key = srsKey(lessonId, ans.topic)
    nextSrs[key] = updateSrsCard(nextSrs[key], ans.correct, ans.variant, attempt.date, nowIso)
  }
  return {
    version: 1,
    updatedAt: nowIso,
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
        const parsed = parseResult(JSON.stringify({ attempts: list })).attempts
        if (parsed.length > 0) attempts[id] = parsed
      }
    }
    const srs: Record<string, SrsCard> = {}
    if (doc.srs && typeof doc.srs === 'object') {
      for (const [k, v] of Object.entries(doc.srs)) {
        if (isValidSrsCard(v)) srs[k] = v
      }
    }
    return backfillSrs({
      version: 1,
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : '',
      attempts,
      srs,
    })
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

export function loadLocalState(): SyncState {
  return parseSyncState(storage()?.getItem(CONFIG.sync.stateKey) ?? null)
}

export function saveLocalState(state: SyncState) {
  try {
    storage()?.setItem(CONFIG.sync.stateKey, JSON.stringify(state))
  } catch {
    // ignore quota/private-mode storage failure
  }
}

export function isLocalDirty(): boolean {
  return storage()?.getItem(CONFIG.sync.dirtyKey) === '1'
}

export function setLocalDirty(dirty: boolean) {
  try {
    if (dirty) storage()?.setItem(CONFIG.sync.dirtyKey, '1')
    else storage()?.removeItem(CONFIG.sync.dirtyKey)
  } catch {
    // ignore
  }
}

export function defaultSyncConfig(): SyncConfig {
  return {
    owner: CONFIG.sync.owner,
    repo: CONFIG.sync.repo,
    branch: CONFIG.sync.branch,
    path: CONFIG.sync.path,
    token: '',
  }
}

export function loadSyncConfig(): SyncConfig {
  const base = defaultSyncConfig()
  try {
    const raw = storage()?.getItem(CONFIG.sync.configKey)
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
    storage()?.setItem(CONFIG.sync.configKey, JSON.stringify(cfg))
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
