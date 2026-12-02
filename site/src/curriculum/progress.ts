import { useSyncExternalStore } from 'react'
import { initialAttempts, topicIdsOf } from './load'
import { clearedAt, type Answer, type Attempt } from './quiz'
import {
  applyAttemptToState,
  applyReviewAnswersToState,
  backfillSrs,
  isLocalDirty,
  loadLocalState,
  loadSyncConfig,
  mergeSyncState,
  parseSyncState,
  saveLocalState,
  saveSyncConfig,
  setLocalDirty,
  syncStateWithGitHub,
  type SrsCard,
  type SyncConfig,
  type SyncState,
  type SyncStatus,
} from './sync'
import type { Curriculum, NodeState, Status } from './types'

/** Quiz attempts per lesson id, as recorded in progress/<id>.json and synced via progress-data/state.json. */
export type ProgressFile = Readonly<Record<string, readonly Attempt[]>>

function buildInitialState(): SyncState {
  const fromFiles: SyncState = backfillSrs({
    version: 1,
    updatedAt: '',
    attempts: Object.fromEntries(Object.entries(initialAttempts).map(([k, v]) => [k, [...v]])),
    srs: {},
  })
  return mergeSyncState(loadLocalState(), fromFiles)
}

let state: SyncState = buildInitialState()
let syncConfig: SyncConfig = loadSyncConfig()
let syncStatus: SyncStatus = {
  phase: syncConfig.token ? 'local' : 'local',
  dirty: isLocalDirty(),
  lastSyncedAt: null,
  error: null,
  hasToken: Boolean(syncConfig.token),
}

const listeners = new Set<() => void>()
const statusListeners = new Set<() => void>()
let inflight: Promise<void> | null = null

function emitState() {
  listeners.forEach((l) => l())
}

function emitStatus() {
  statusListeners.forEach((l) => l())
}

function setStatus(patch: Partial<SyncStatus>) {
  syncStatus = { ...syncStatus, ...patch }
  emitStatus()
}

function commitLocal(next: SyncState, markDirty: boolean) {
  state = next
  saveLocalState(next)
  if (markDirty) {
    setLocalDirty(true)
    setStatus({ dirty: true })
  }
  emitState()
}

export async function syncNow(): Promise<void> {
  if (!syncConfig.token) {
    setStatus({ phase: 'local', hasToken: false, error: null })
    return
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setStatus({ phase: 'offline', error: null })
    return
  }
  if (inflight) return inflight

  setStatus({ phase: 'syncing', error: null })
  inflight = (async () => {
    try {
      const merged = await syncStateWithGitHub(syncConfig, state, syncStatus.dirty)
      state = merged
      saveLocalState(merged)
      setLocalDirty(false)
      emitState()
      setStatus({
        phase: 'synced',
        dirty: false,
        lastSyncedAt: new Date().toISOString(),
        error: null,
        hasToken: true,
      })
    } catch (e) {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false
      setStatus({
        phase: offline ? 'offline' : 'error',
        error: offline ? null : e instanceof Error ? e.message : String(e),
      })
    } finally {
      inflight = null
    }
  })()
  return inflight
}

export function getSyncConfig(): SyncConfig {
  return syncConfig
}

export async function updateSyncConfig(next: SyncConfig): Promise<void> {
  syncConfig = { ...next, token: next.token.trim() }
  saveSyncConfig(syncConfig)
  setStatus({ hasToken: Boolean(syncConfig.token), error: null })
  if (syncConfig.token) await syncNow()
  else setStatus({ phase: 'local', lastSyncedAt: null })
}

export function clearSyncToken() {
  syncConfig = { ...syncConfig, token: '' }
  saveSyncConfig(syncConfig)
  setStatus({ phase: 'local', hasToken: false, error: null })
}

export function exportSyncJson(): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

export function importSyncJson(raw: string): { lessons: number; cards: number } {
  const parsed = parseSyncState(raw)
  const merged = mergeSyncState(state, parsed)
  commitLocal(merged, true)
  if (syncConfig.token) void syncNow()
  return { lessons: Object.keys(merged.attempts).length, cards: Object.keys(merged.srs).length }
}

// Auto-sync on startup, reconnect, and app resume (Android PWA)
if (typeof window !== 'undefined') {
  if (syncConfig.token) void syncNow()
  window.addEventListener('online', () => {
    if (syncConfig.token) void syncNow()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && syncConfig.token) void syncNow()
  })
}

export const progress = {
  get: (): ProgressFile => state.attempts,
  getState: (): SyncState => state,
  getSrs: (): Readonly<Record<string, SrsCard>> => state.srs,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  /** Record a lesson quiz attempt locally (and trigger GitHub sync when configured). */
  add(id: string, attempt: Attempt) {
    commitLocal(applyAttemptToState(state, id, attempt), true)
    if (syncConfig.token) void syncNow()
  },
  /** Record cross-lesson review answers (updates both map attempts and SRS). */
  recordReview(items: readonly { lessonId: string; answer: Answer }[]) {
    if (items.length === 0) return
    commitLocal(applyReviewAnswersToState(state, items), true)
    if (syncConfig.token) void syncNow()
  },
}

export function useProgress(): ProgressFile {
  return useSyncExternalStore(progress.subscribe, progress.get, progress.get)
}

export function useSyncState(): SyncState {
  return useSyncExternalStore(progress.subscribe, progress.getState, progress.getState)
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l)
      return () => statusListeners.delete(l)
    },
    () => syncStatus,
    () => syncStatus,
  )
}

export function attemptsOf(p: ProgressFile, id: string): readonly Attempt[] {
  return p[id] ?? []
}

/** done once every current topic of the lesson has been passed (adding a new topic re-opens the lesson) */
export function statusOf(p: ProgressFile, id: string, requiredTopics?: readonly string[]): Status {
  const attempts = attemptsOf(p, id)
  const required = requiredTopics ?? topicIdsOf(id)
  if (clearedAt(attempts, required.length > 0 ? required : undefined) >= 0) return 'done'
  return attempts.length > 0 ? 'in_progress' : 'todo'
}

/** date of the attempt that cleared all current topics */
export function passedOn(p: ProgressFile, id: string, requiredTopics?: readonly string[]): string | undefined {
  const attempts = attemptsOf(p, id)
  const required = requiredTopics ?? topicIdsOf(id)
  return attempts[clearedAt(attempts, required.length > 0 ? required : undefined)]?.date
}

export function nodeState(c: Curriculum, p: ProgressFile, id: string): NodeState {
  const s = statusOf(p, id)
  if (s !== 'todo') return s
  return c.byId.get(id)!.requires.every((r) => statusOf(p, r) === 'done') ? 'available' : 'locked'
}
