import { describe, expect, it } from 'vitest'
import { parseBank } from '../src/curriculum/parse'
import { clearedAt, pickVariants, type Attempt } from '../src/curriculum/quiz'
import {
  addDays,
  applyAttemptToState,
  applyReviewAnswersToState,
  buildReviewBuckets,
  emptySyncState,
  mergeSyncState,
  srsKey,
  updateSrsCard,
} from '../src/curriculum/sync'
import { buildCurriculum } from '../src/curriculum/graph'
import type { Branch, Lesson } from '../src/curriculum/types'

describe('srs & sync', () => {
  it('advances SRS intervals 1 -> 3 -> 7 -> 14 -> 30 days and resets to 1 day on wrong', () => {
    const c0 = updateSrsCard(undefined, true, 0, '2026-12-02', '2026-12-02T01:00:00Z')
    expect(c0.stage).toBe(0)
    expect(c0.due).toBe('2026-12-03')

    // Same-day repeat keeps stage 0
    const sameDay = updateSrsCard(c0, true, 1, '2026-12-02', '2026-12-02T05:00:00Z')
    expect(sameDay.stage).toBe(0)
    expect(sameDay.due).toBe('2026-12-03')

    // Subsequent review days step through 3, 7, 14, 30, 30
    const c1 = updateSrsCard(c0, true, 1, '2026-12-03', '2026-12-03T01:00:00Z')
    expect(c1.stage).toBe(1)
    expect(c1.due).toBe(addDays('2026-12-03', 3))

    const c2 = updateSrsCard(c1, true, 2, '2026-12-06', '2026-12-06T01:00:00Z')
    expect(c2.stage).toBe(2)
    expect(c2.due).toBe(addDays('2026-12-06', 7))

    const c3 = updateSrsCard(c2, true, 0, '2026-12-13', '2026-12-13T01:00:00Z')
    expect(c3.stage).toBe(3)
    expect(c3.due).toBe(addDays('2026-12-13', 14))

    const c4 = updateSrsCard(c3, true, 1, '2026-12-27', '2026-12-27T01:00:00Z')
    expect(c4.stage).toBe(4)
    expect(c4.due).toBe(addDays('2026-12-27', 30))

    // Wrong answer resets stage to 0 (next day) and increments wrongCount
    const wrong = updateSrsCard(c4, false, 2, '2027-01-26', '2027-01-26T01:00:00Z')
    expect(wrong.stage).toBe(0)
    expect(wrong.due).toBe('2027-01-27')
    expect(wrong.correct).toBe(false)
    expect(wrong.wrongCount).toBe(1)
  })

  it('merges laptop and phone states without losing attempts or duplicating identical ones', () => {
    const a1: Attempt = { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 1, correct: true }] }
    const a2: Attempt = { date: '2026-12-03', answers: [{ topic: 't1', variant: 1, choice: 2, correct: false }] }

    let laptop = applyAttemptToState(emptySyncState(), 'act', a1, '2026-12-02T08:00:00Z')
    let phone = applyAttemptToState(emptySyncState(), 'act', a1, '2026-12-02T08:00:00Z')
    phone = applyAttemptToState(phone, 'act', a2, '2026-12-03T08:30:00Z')
    laptop = applyAttemptToState(
      laptop,
      'pi0',
      { date: '2026-12-03', answers: [{ topic: 'p1', variant: 0, choice: 0, correct: true }] },
      '2026-12-03T09:00:00Z',
    )

    const merged = mergeSyncState(laptop, phone)
    expect(merged.attempts.act).toHaveLength(2)
    expect(merged.attempts.pi0).toHaveLength(1)
    expect(merged.srs[srsKey('act', 't1')].correct).toBe(false)
    expect(merged.srs[srsKey('act', 't1')].wrongCount).toBe(1)
    expect(merged.srs[srsKey('pi0', 'p1')].correct).toBe(true)
  })

  it('re-opens a cleared custom lesson when a new topic is added to quiz.yaml', () => {
    const bankWithNew = parseBank(`
- topic: a
  title: A
  section: s
  variants:
    - { question: q1, choices: [w, x, y, z], answer: 0, explanation: e }
    - { question: q2, choices: [w, x, y, z], answer: 1, explanation: e }
- topic: b
  title: B
  section: s
  variants:
    - { question: q1, choices: [w, x, y, z], answer: 2, explanation: e }
    - { question: q2, choices: [w, x, y, z], answer: 3, explanation: e }
`)
    const passedOldOnly: Attempt = {
      date: '2026-12-02',
      answers: [{ topic: 'a', variant: 0, choice: 0, correct: true }],
    }
    expect(clearedAt([passedOldOnly], ['a'])).toBe(0)
    expect(clearedAt([passedOldOnly], ['a', 'b'])).toBe(-1)
    expect(pickVariants(bankWithNew, [passedOldOnly])).toEqual([{ topic: 'b', variant: 0 }])

    const passedNew: Attempt = {
      date: '2026-12-03',
      answers: [{ topic: 'b', variant: 0, choice: 2, correct: true }],
    }
    expect(clearedAt([passedOldOnly, passedNew], ['a', 'b'])).toBe(1)
  })

  it('builds wrong, due, custom-new, and practice review buckets across lessons', () => {
    const branch: Branch = { id: 'core', title: 'Core', summary: 's', color: '#22d3ee', core: true, outer: false }
    const makeLesson = (id: string, requires: string[]): Lesson => ({
      id,
      title: id,
      branch: 'core',
      requires,
      hours: 1,
      summary: 's',
      papers: [],
      body: '',
      path: `lessons/${id}/README.md`,
    })
    const c = buildCurriculum(
      { hub: { rings: [] }, trees: [{ id: 't', title: 'T', color: '#fff', angle: 180, branches: ['core'] }], branches: [branch] },
      [makeLesson('act', []), makeLesson('my-vla-serving', ['act'])],
    )
    const topics = { act: ['t-wrong', 't-due'], 'my-vla-serving': ['t-new'] }
    let s = emptySyncState()
    s = applyReviewAnswersToState(
      s,
      [
        { lessonId: 'act', answer: { topic: 't-wrong', variant: 0, choice: 1, correct: false } },
        { lessonId: 'act', answer: { topic: 't-due', variant: 0, choice: 0, correct: true } },
      ],
      '2026-12-01',
      '2026-12-01T08:00:00Z',
    )
    const buckets = buildReviewBuckets(s, c, topics, '2026-12-02')
    expect(buckets.wrong.map((x) => x.topic)).toEqual(['t-wrong'])
    expect(buckets.due.map((x) => x.topic)).toEqual(['t-due'])
    expect(buckets.customNew.map((x) => x.topic)).toEqual(['t-new'])
    expect(buckets.practice).toHaveLength(2)
  })
})
