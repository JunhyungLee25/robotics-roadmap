import { lazy, Suspense, useCallback, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Cloud, CloudOff, Repeat } from './fork-icons'
import { SyncDialog } from './SyncDialog'
import { quizTopics } from '../curriculum/load'
import { useSyncState, useSyncStatus } from '../curriculum/progress'
import { buildReviewBuckets, localToday } from '../curriculum/sync'
import type { Curriculum } from '../curriculum/types'
import { jumpToLessonSection } from '../fork-jump'

const ReviewDialog = lazy(() => import('./ReviewDialog').then((m) => ({ default: m.ReviewDialog })))

/**
 * Fork-only TopBar controls (commute review queue + GitHub sync) and their modal dialogs.
 * Self-contained so upstream App.tsx stays untouched and Chrome.tsx needs only a one-line hook.
 */
export function ForkTopBarActions({ curriculum }: { curriculum: Curriculum }) {
  const syncState = useSyncState()
  const syncStatus = useSyncStatus()
  const [showReview, setShowReview] = useState(false)
  const [showSync, setShowSync] = useState(false)

  const reviewDueCount = useMemo(() => {
    const b = buildReviewBuckets(syncState, curriculum, quizTopics, localToday())
    return b.wrong.length + b.due.length
  }, [syncState, curriculum])

  const handleJump = useCallback((lessonId: string, section: string) => {
    setShowReview(false)
    jumpToLessonSection(lessonId, section)
  }, [])

  const syncDotClass = !syncStatus.hasToken
    ? ''
    : syncStatus.phase === 'error'
      ? 'is-error'
      : syncStatus.phase === 'offline' || syncStatus.dirty
        ? 'is-pending'
        : syncStatus.phase === 'synced'
          ? 'is-ok'
          : ''

  return (
    <>
      <button type="button" className="text-button topbar-review" onClick={() => setShowReview(true)} aria-label="오답·복습 퀴즈">
        <Repeat size={15} aria-hidden="true" />
        <span className="topbar-review-label">오답·복습</span>
        <span className="topbar-review-short" aria-hidden="true">
          복습
        </span>
        {reviewDueCount > 0 && <span className="topbar-badge">{reviewDueCount}</span>}
      </button>
      <button
        type="button"
        className={`icon-button topbar-sync ${syncDotClass}`}
        onClick={() => setShowSync(true)}
        aria-label="동기화 설정"
        title="동기화 설정"
      >
        {syncStatus.phase === 'offline' ? <CloudOff size={19} aria-hidden="true" /> : <Cloud size={19} aria-hidden="true" />}
        {syncDotClass && <span className="sync-dot" aria-hidden="true" />}
      </button>

      {showReview &&
        createPortal(
          <Suspense fallback={null}>
            <ReviewDialog curriculum={curriculum} onClose={() => setShowReview(false)} onJumpToLesson={handleJump} />
          </Suspense>,
          document.body,
        )}

      {showSync && createPortal(<SyncDialog onClose={() => setShowSync(false)} />, document.body)}
    </>
  )
}
