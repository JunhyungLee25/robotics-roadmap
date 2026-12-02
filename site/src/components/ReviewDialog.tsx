import type { Root } from 'hast'
import 'katex/dist/katex.min.css'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, Check, ChevronRight, X } from './icons'
import { Repeat } from './fork-icons'
import { Markdown } from './Markdown'
import { loadBank, quizTopics } from '../curriculum/load'
import { progress, useSyncState } from '../curriculum/progress'
import { sectionOf, type Answer, type Topic } from '../curriculum/quiz'
import {
  buildReviewBuckets,
  intervalDaysForStage,
  localToday,
  srsKey,
  type ReviewItem,
} from '../curriculum/sync'
import type { Curriculum } from '../curriculum/types'

type Mode = 'auto' | 'wrong' | 'custom-new' | 'practice'
type SetSize = 5 | 10 | 0 // 0 = all

interface LoadedQuestion {
  item: ReviewItem
  topic: Topic<Root>
  variant: number
}

interface GradedQuestion extends LoadedQuestion {
  answer: Answer
}

interface Props {
  curriculum: Curriculum
  onClose(): void
  onJumpToLesson(lessonId: string, section: string): void
}

export function ReviewDialog({ curriculum, onClose, onJumpToLesson }: Props) {
  const syncState = useSyncState()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const today = localToday()

  const buckets = useMemo(
    () => buildReviewBuckets(syncState, curriculum, quizTopics, today),
    [syncState, curriculum, today],
  )

  const autoQueue = useMemo(() => [...buckets.wrong, ...buckets.due], [buckets])
  const defaultMode: Mode =
    autoQueue.length > 0 ? 'auto' : buckets.customNew.length > 0 ? 'custom-new' : 'practice'

  const [mode, setMode] = useState<Mode>(defaultMode)
  const [setSize, setSetSize] = useState<SetSize>(5)
  const [phase, setPhase] = useState<'setup' | 'loading' | 'take' | 'result'>('setup')
  const [questions, setQuestions] = useState<LoadedQuestion[]>([])
  const [choices, setChoices] = useState<(number | null)[]>([])
  const [step, setStep] = useState(0)
  const [results, setResults] = useState<GradedQuestion[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  useEffect(() => {
    if (phase === 'take') {
      headingRef.current?.focus({ preventScroll: true })
      headingRef.current?.closest('.quiz-body')?.scrollTo({ top: 0 })
    }
  }, [phase, step])

  const selectedPool: ReviewItem[] = useMemo(() => {
    if (mode === 'auto') return autoQueue
    if (mode === 'wrong') return buckets.wrong
    if (mode === 'custom-new') return buckets.customNew
    return buckets.practice
  }, [mode, autoQueue, buckets])

  const plannedCount = setSize === 0 ? selectedPool.length : Math.min(setSize, selectedPool.length)

  async function startSession() {
    const picked = setSize === 0 ? selectedPool : selectedPool.slice(0, setSize)
    if (picked.length === 0) return
    setError(null)
    setPhase('loading')
    try {
      const lessonIds = [...new Set(picked.map((x) => x.lessonId))]
      const bankEntries = await Promise.all(lessonIds.map(async (id) => [id, await loadBank(id)] as const))
      const bankMap = new Map<string, Topic<Root>[]>(bankEntries)
      const loaded: LoadedQuestion[] = []
      for (const item of picked) {
        const bank = bankMap.get(item.lessonId)
        const topic = bank?.find((t) => t.topic === item.topic)
        if (!topic || topic.variants.length === 0) continue
        const variant = item.lastVariant === null ? 0 : (item.lastVariant + 1) % topic.variants.length
        loaded.push({ item, topic, variant })
      }
      if (loaded.length === 0) {
        setError('불러올 문항이 없습니다.')
        setPhase('setup')
        return
      }
      setQuestions(loaded)
      setChoices(loaded.map(() => null))
      setStep(0)
      setPhase('take')
    } catch (e) {
      setError(`문항을 불러오지 못했습니다: ${e instanceof Error ? e.message : String(e)}`)
      setPhase('setup')
    }
  }

  function submit() {
    const graded: GradedQuestion[] = questions.map((q, i) => {
      const choice = choices[i] ?? 0
      const v = q.topic.variants[q.variant]
      const answer: Answer = {
        topic: q.topic.topic,
        variant: q.variant,
        choice,
        correct: choice === v.answer,
      }
      return { ...q, answer }
    })
    progress.recordReview(graded.map((g) => ({ lessonId: g.item.lessonId, answer: g.answer })))
    setResults(graded)
    setPhase('result')
  }

  const current = questions[step]
  const currentVariant = current ? current.topic.variants[current.variant] : undefined
  const chosen = choices[step]
  const isLast = step === questions.length - 1

  const wrongResults = results.filter((r) => !r.answer.correct)
  const rightResults = results.filter((r) => r.answer.correct)

  return (
    <dialog
      ref={dialogRef}
      className="quiz-dialog"
      aria-labelledby="review-dialog-heading"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      <header className="quiz-head">
        <p className="quiz-kicker">
          <Repeat size={13} aria-hidden="true" style={{ verticalAlign: '-2px', marginRight: 6 }} />
          오답 · 복습 퀴즈
        </p>
        <button type="button" className="icon-button" onClick={onClose} aria-label="복습 창 닫기">
          <X size={20} aria-hidden="true" />
        </button>
        {phase === 'take' && questions.length > 0 && (
          <div className="quiz-progress" aria-hidden="true">
            <span style={{ width: `${((step + 1) / questions.length) * 100}%` }} />
          </div>
        )}
      </header>

      <div className="quiz-body">
        {phase === 'setup' && (
          <div className="review-setup">
            <h2 id="review-dialog-heading" className="review-title">
              출퇴근 복습 세트
            </h2>
            <p className="quiz-card-text">
              여러 강의의 오답과 복습 시점이 된 개념을 모아 다른 변형 문항으로 다시 풉니다. 맞히면 1일 → 3일 → 7일 → 14일 → 30일
              간격으로 늘어나고, 틀리면 다음 날 다시 출제됩니다.
            </p>

            <div className="review-stats" role="group" aria-label="복습 대상 선택">
              <button
                type="button"
                className={`review-mode ${mode === 'auto' ? 'is-on' : ''}`}
                onClick={() => setMode('auto')}
                disabled={autoQueue.length === 0}
              >
                <span className="review-mode-count">{autoQueue.length}</span>
                <span className="review-mode-label">오답 + 복습 도래</span>
                <span className="review-mode-sub">
                  오답 {buckets.wrong.length} · 도래 {buckets.due.length}
                </span>
              </button>

              <button
                type="button"
                className={`review-mode ${mode === 'wrong' ? 'is-on' : ''}`}
                onClick={() => setMode('wrong')}
                disabled={buckets.wrong.length === 0}
              >
                <span className="review-mode-count">{buckets.wrong.length}</span>
                <span className="review-mode-label">오답만 집중</span>
                <span className="review-mode-sub">최근 틀린 개념</span>
              </button>

              {buckets.customNew.length > 0 && (
                <button
                  type="button"
                  className={`review-mode ${mode === 'custom-new' ? 'is-on' : ''}`}
                  onClick={() => setMode('custom-new')}
                >
                  <span className="review-mode-count">{buckets.customNew.length}</span>
                  <span className="review-mode-label">새 커스텀 개념</span>
                  <span className="review-mode-sub">아직 안 푼 추가 문항</span>
                </button>
              )}

              <button
                type="button"
                className={`review-mode ${mode === 'practice' ? 'is-on' : ''}`}
                onClick={() => setMode('practice')}
                disabled={buckets.practice.length === 0}
              >
                <span className="review-mode-count">{buckets.practice.length}</span>
                <span className="review-mode-label">학습한 개념 복습</span>
                <span className="review-mode-sub">복습일 가까운 순</span>
              </button>
            </div>

            {selectedPool.length > 0 ? (
              <div className="review-size">
                <span>문항 수</span>
                <div className="review-size-chips" role="group" aria-label="문항 수">
                  {([5, 10, 0] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`quiz-attempt ${setSize === sz ? 'is-pass' : ''}`}
                      aria-pressed={setSize === sz}
                      onClick={() => setSetSize(sz)}
                    >
                      {sz === 0 ? `전체 (${selectedPool.length})` : `${sz}문항`}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <p className="soft-note">
                아직 복습할 문항이 없습니다. 지도에서 강의 퀴즈를 먼저 풀어 보세요.
              </p>
            )}

            {error && (
              <p className="quiz-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        {phase === 'loading' && (
          <p id="review-dialog-heading" className="quiz-card-text" aria-busy="true">
            복습 문항 불러오는 중…
          </p>
        )}

        {phase === 'take' && current && currentVariant && (
          <fieldset className="quiz-question">
            <legend className="sr-only">
              {step + 1}번 문항 / 전체 {questions.length}문항
            </legend>
            <p className="quiz-step">
              {step + 1} / {questions.length} · <span style={{ color: current.item.branchColor }}>{current.item.lessonTitle}</span> ·{' '}
              {current.topic.title}
            </p>
            <h2 id="review-dialog-heading" ref={headingRef} tabIndex={-1} className="sr-only">
              {step + 1}번 문항
            </h2>
            <Markdown lessonId={current.item.lessonId} tree={currentVariant.question} />
            <div className="quiz-choices">
              {currentVariant.choices.map((choice, i) => (
                <label key={i} className={`quiz-choice ${chosen === i ? 'is-on' : ''}`}>
                  <input
                    type="radio"
                    name={`rev-${step}`}
                    checked={chosen === i}
                    onChange={() => setChoices((prev) => prev.map((c, j) => (j === step ? i : c)))}
                  />
                  <span className="quiz-choice-key" aria-hidden="true">
                    {i + 1}
                  </span>
                  <Markdown lessonId={current.item.lessonId} tree={choice} inline />
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {phase === 'result' && (
          <div className="quiz-results">
            <h2 id="review-dialog-heading" className={wrongResults.length === 0 ? 'is-pass' : 'is-fail'}>
              {rightResults.length} / {results.length} 정답
            </h2>
            <p className="quiz-verdict">
              {wrongResults.length === 0
                ? '모든 복습 문항을 맞혔습니다. 다음 복습 간격이 자동으로 늘어났습니다.'
                : `틀린 문항 ${wrongResults.length}개는 내일 다시 출제됩니다. 해설을 읽거나 강의 절로 이동해 확인하세요.`}
            </p>

            {wrongResults.length > 0 && (
              <ol className="quiz-review">
                {wrongResults.map((r) => (
                  <ReviewResultRow
                    key={`${r.item.lessonId}:${r.topic.topic}`}
                    row={r}
                    nextCard={syncState.srs[srsKey(r.item.lessonId, r.topic.topic)]}
                    onJump={onJumpToLesson}
                  />
                ))}
              </ol>
            )}

            {rightResults.length > 0 &&
              (wrongResults.length > 0 ? (
                <details className="quiz-right">
                  <summary>
                    <ChevronRight size={16} aria-hidden="true" /> 맞힌 문항 {rightResults.length}개
                  </summary>
                  <ol className="quiz-review">
                    {rightResults.map((r) => (
                      <ReviewResultRow
                        key={`${r.item.lessonId}:${r.topic.topic}`}
                        row={r}
                        nextCard={syncState.srs[srsKey(r.item.lessonId, r.topic.topic)]}
                        onJump={onJumpToLesson}
                      />
                    ))}
                  </ol>
                </details>
              ) : (
                <ol className="quiz-review">
                  {rightResults.map((r) => (
                    <ReviewResultRow
                      key={`${r.item.lessonId}:${r.topic.topic}`}
                      row={r}
                      nextCard={syncState.srs[srsKey(r.item.lessonId, r.topic.topic)]}
                      onJump={onJumpToLesson}
                    />
                  ))}
                </ol>
              ))}
          </div>
        )}
      </div>

      <footer className="quiz-foot">
        {phase === 'setup' && (
          <>
            <button type="button" className="text-button" onClick={onClose}>
              닫기
            </button>
            <button type="button" className="primary-button" onClick={startSession} disabled={plannedCount === 0}>
              {plannedCount > 0 ? `복습 시작 (${plannedCount}문항)` : '복습할 문항 없음'}
            </button>
          </>
        )}
        {phase === 'loading' && (
          <button type="button" className="text-button" onClick={onClose}>
            닫기
          </button>
        )}
        {phase === 'take' && (
          <>
            <button type="button" className="text-button" onClick={() => setStep(step - 1)} disabled={step === 0}>
              이전
            </button>
            {isLast ? (
              <button type="button" className="primary-button" onClick={submit} disabled={chosen == null}>
                제출
              </button>
            ) : (
              <button type="button" className="primary-button" onClick={() => setStep(step + 1)} disabled={chosen == null}>
                다음
              </button>
            )}
          </>
        )}
        {phase === 'result' && (
          <>
            <button type="button" className="text-button" onClick={() => setPhase('setup')}>
              복습 목록으로
            </button>
            <button type="button" className="primary-button" onClick={onClose}>
              닫기
            </button>
          </>
        )}
      </footer>
    </dialog>
  )
}

function ReviewResultRow({
  row,
  nextCard,
  onJump,
}: {
  row: GradedQuestion
  nextCard: { due: string; stage: number; correct: boolean } | undefined
  onJump(lessonId: string, section: string): void
}) {
  const v = row.topic.variants[row.variant]
  const sec = sectionOf(row.topic, row.variant)
  const intervalDays = nextCard ? intervalDaysForStage(nextCard.stage) : 1
  return (
    <li className={row.answer.correct ? 'is-correct' : 'is-wrong'}>
      <p className="quiz-review-title">
        {row.answer.correct ? <Check size={16} aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
        <span className="sr-only">{row.answer.correct ? '정답' : '오답'}</span>
        <span>
          <span style={{ color: row.item.branchColor, marginRight: 6 }}>[{row.item.lessonTitle}]</span>
          {row.topic.title}
        </span>
      </p>
      {nextCard && (
        <p className="review-next-due">
          다음 복습: {nextCard.due} ({row.answer.correct ? `${intervalDays}일 간격` : '내일 재출제'})
        </p>
      )}
      <Markdown lessonId={row.item.lessonId} tree={v.question} />
      <dl>
        {!row.answer.correct && (
          <>
            <dt>고른 답</dt>
            <dd>
              <Markdown lessonId={row.item.lessonId} tree={v.choices[row.answer.choice]} inline />
            </dd>
          </>
        )}
        <dt>정답</dt>
        <dd>
          <Markdown lessonId={row.item.lessonId} tree={v.choices[v.answer]} inline />
        </dd>
      </dl>
      <Markdown lessonId={row.item.lessonId} tree={v.explanation} />
      <button type="button" className="text-button quiz-reread" onClick={() => onJump(row.item.lessonId, sec)}>
        <BookOpen size={15} aria-hidden="true" />
        <span>
          강의에서 읽기 · <span className="quiz-reread-heading">{row.item.lessonTitle}</span>
        </span>
      </button>
    </li>
  )
}
