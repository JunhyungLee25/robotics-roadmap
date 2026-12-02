import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseBank } from '../src/curriculum/parse'
import { clearedAt, latestAnswers, pickVariants, wrongTopics, type Attempt } from '../src/curriculum/quiz'
import {
  addDays,
  applyAttemptToState,
  applyReviewAnswersToState,
  backfillSrs,
  buildReviewBuckets,
  emptySyncState,
  mergeSyncState,
  parseSyncState,
  srsKey,
  updateSrsCard,
  type SyncState,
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

  it('merges laptop and phone states without losing attempts or duplicating synced ones', () => {
    const a1: Attempt = { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 1, correct: true }] }
    const a2: Attempt = { date: '2026-12-03', answers: [{ topic: 't1', variant: 1, choice: 2, correct: false }] }

    let laptop = applyAttemptToState(emptySyncState(), 'act', a1, '2026-12-02T08:00:00Z')
    // Phone already received laptop's synced attempt (same id) before going offline
    let phone = mergeSyncState(emptySyncState(), laptop)
    phone = applyAttemptToState(phone, 'act', a2, '2026-12-03T08:30:00Z')
    laptop = applyAttemptToState(
      laptop,
      'pi0',
      { date: '2026-12-03', answers: [{ topic: 'p1', variant: 0, choice: 0, correct: true }] },
      '2026-12-03T09:00:00Z',
    )

    const merged = mergeSyncState(laptop, phone)
    expect(merged.attempts.act).toHaveLength(2)
    expect(merged.attempts.act[0].id).toBeTruthy()
    expect(merged.attempts.act[0].submittedAt).toBe('2026-12-02T08:00:00Z')
    expect(merged.attempts.pi0).toHaveLength(1)
    expect(merged.srs[srsKey('act', 't1')].correct).toBe(false)
    expect(merged.srs[srsKey('act', 't1')].wrongCount).toBe(1)
    expect(merged.srs[srsKey('pi0', 'p1')].correct).toBe(true)
  })

  it('preserves two independent same-day identical submissions from different devices and keeps latest attempt and SRS aligned', () => {
    const sameAnswer: Attempt = {
      date: '2026-12-02',
      answers: [{ topic: 't1', variant: 0, choice: 1, correct: true }],
    }
    const devA = applyAttemptToState(emptySyncState(), 'act', sameAnswer, '2026-12-02T08:00:00.000Z')
    const devB = applyAttemptToState(emptySyncState(), 'act', sameAnswer, '2026-12-02T18:00:00.000Z')

    expect(devA.attempts.act[0].id).not.toBe(devB.attempts.act[0].id)
    const mergedAB = mergeSyncState(devA, devB)
    const mergedBA = mergeSyncState(devB, devA)
    expect(mergedAB.attempts.act).toHaveLength(2)
    expect(mergedBA.attempts.act).toHaveLength(2)
    expect(mergedAB.attempts.act.map((a) => a.submittedAt)).toEqual([
      '2026-12-02T08:00:00.000Z',
      '2026-12-02T18:00:00.000Z',
    ])

    // Same-day opposite outcomes across two devices: latest attempt and SRS must always agree in both merge orders
    const wrongEarlier = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }] },
      '2026-12-02T08:00:00.000Z',
    )
    const rightLater = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 1, choice: 1, correct: true }] },
      '2026-12-02T09:00:00.000Z',
    )
    for (const m of [mergeSyncState(wrongEarlier, rightLater), mergeSyncState(rightLater, wrongEarlier)]) {
      expect(latestAnswers(m.attempts.act).get('t1')?.correct).toBe(true)
      expect(m.srs[srsKey('act', 't1')].correct).toBe(true)
      expect(m.srs[srsKey('act', 't1')].due).toBe('2026-12-03')
      expect(m.srs[srsKey('act', 't1')].wrongCount).toBe(1)
    }

    const rightEarlier = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 1, correct: true }] },
      '2026-12-02T08:00:00.000Z',
    )
    const wrongLater = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 1, choice: 0, correct: false }] },
      '2026-12-02T09:00:00.000Z',
    )
    for (const m of [mergeSyncState(rightEarlier, wrongLater), mergeSyncState(wrongLater, rightEarlier)]) {
      expect(latestAnswers(m.attempts.act).get('t1')?.correct).toBe(false)
      expect(m.srs[srsKey('act', 't1')].correct).toBe(false)
      expect(m.srs[srsKey('act', 't1')].wrongCount).toBe(1)
    }
  })

  it('orders cross-timezone attempts by actual submittedAt in both merge directions and keeps quiz UI and SRS aligned', () => {
    const branch: Branch = { id: 'core', title: 'Core', summary: 's', color: '#22d3ee', core: true, outer: false }
    const lesson: Lesson = {
      id: 'act',
      title: 'ACT',
      branch: 'core',
      requires: [],
      hours: 1,
      summary: 's',
      papers: [],
      body: '',
      path: 'lessons/act/README.md',
    }
    const c = buildCurriculum(
      { hub: { rings: [] }, trees: [{ id: 't', title: 'T', color: '#fff', angle: 180, branches: ['core'] }], branches: [branch] },
      [lesson],
    )
    const bank = parseBank(`
- topic: t1
  title: T1
  section: s
  variants:
    - { question: q1, choices: [a, b, c, d], answer: 2, explanation: e }
    - { question: q2, choices: [a, b, c, d], answer: 2, explanation: e }
    - { question: q3, choices: [a, b, c, d], answer: 2, explanation: e }
`)

    // KST device: 2026-12-02 00:05 KST (= 2026-12-01T15:05:00.000Z), wrong
    const kstWrong = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }] },
      '2026-12-01T15:05:00.000Z',
    )
    // UTC device: 2026-12-01 15:10 UTC (= 5 minutes later), right
    const utcRight = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-01', answers: [{ topic: 't1', variant: 1, choice: 2, correct: true }] },
      '2026-12-01T15:10:00.000Z',
    )

    const mergedKstToUtc = mergeSyncState(kstWrong, utcRight)
    const mergedUtcToKst = mergeSyncState(utcRight, kstWrong)
    expect(mergedKstToUtc).toEqual(mergedUtcToKst)

    for (const m of [mergedKstToUtc, mergedUtcToKst]) {
      expect(m.attempts.act).toHaveLength(2)
      expect(m.attempts.act.map((a) => a.submittedAt)).toEqual([
        '2026-12-01T15:05:00.000Z',
        '2026-12-01T15:10:00.000Z',
      ])
      // Quiz screen helpers see the later UTC correct attempt as latest
      expect(m.attempts.act.at(-1)?.date).toBe('2026-12-01')
      expect(latestAnswers(m.attempts.act).get('t1')).toMatchObject({ variant: 1, correct: true })
      expect(wrongTopics(m.attempts.act)).toEqual([])
      expect(clearedAt(m.attempts.act, ['t1'])).toBe(1)
      expect(pickVariants(bank, m.attempts.act)).toEqual([{ topic: 't1', variant: 2 }])

      // SRS replays in the exact same order: wrong -> right => stage 0, 1 day after 2026-12-01
      expect(m.srs[srsKey('act', 't1')]).toMatchObject({
        correct: true,
        stage: 0,
        last: '2026-12-01',
        due: '2026-12-02',
        wrongCount: 1,
        lastVariant: 1,
        updatedAt: '2026-12-01T15:10:00.000Z',
      })

      // Dropped from wrong queue; due 1 day after the correct attempt's date
      const sameDayUtc = buildReviewBuckets(m, c, { act: ['t1'] }, '2026-12-01')
      expect(sameDayUtc.wrong).toEqual([])
      expect(sameDayUtc.due).toEqual([])
      const nextDayUtc = buildReviewBuckets(m, c, { act: ['t1'] }, '2026-12-02')
      expect(nextDayUtc.wrong).toEqual([])
      expect(nextDayUtc.due.map((x) => x.topic)).toEqual(['t1'])
    }

    // Explicit timezone offset (+09:00) behaves identically in both merge directions
    const kstOffsetWrong = applyAttemptToState(
      emptySyncState(),
      'act',
      {
        id: 'kst-offset-1',
        date: '2026-12-02',
        submittedAt: '2026-12-02T00:05:00+09:00',
        answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }],
      },
      '2026-12-02T00:05:00+09:00',
    )
    for (const m of [mergeSyncState(kstOffsetWrong, utcRight), mergeSyncState(utcRight, kstOffsetWrong)]) {
      expect(m.attempts.act.map((a) => a.date)).toEqual(['2026-12-02', '2026-12-01'])
      expect(latestAnswers(m.attempts.act).get('t1')?.correct).toBe(true)
      expect(m.srs[srsKey('act', 't1')]).toMatchObject({
        correct: true,
        last: '2026-12-01',
        due: '2026-12-02',
        wrongCount: 1,
      })
      expect(m.updatedAt).toBe('2026-12-01T15:10:00.000Z')
    }

    // Pre-existing mis-ordered JSON self-heals on parseSyncState
    const misorderedParsed = parseSyncState(
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-01T15:10:00.000Z',
        attempts: {
          act: [utcRight.attempts.act[0], kstWrong.attempts.act[0]],
        },
        srs: {},
      }),
    )
    expect(misorderedParsed.attempts.act.map((a) => a.submittedAt)).toEqual([
      '2026-12-01T15:05:00.000Z',
      '2026-12-01T15:10:00.000Z',
    ])
    expect(latestAnswers(misorderedParsed.attempts.act).get('t1')?.correct).toBe(true)
    expect(misorderedParsed.srs[srsKey('act', 't1')]).toMatchObject({
      correct: true,
      last: '2026-12-01',
      due: '2026-12-02',
      wrongCount: 1,
    })

    // Applying an earlier-timestamped KST attempt onto a state with a later UTC attempt preserves timestamp order & SRS
    const outOfOrderApplied = applyAttemptToState(utcRight, 'act', kstWrong.attempts.act[0], '2026-12-01T15:05:00.000Z')
    expect(outOfOrderApplied.attempts.act.map((a) => a.submittedAt)).toEqual([
      '2026-12-01T15:05:00.000Z',
      '2026-12-01T15:10:00.000Z',
    ])
    expect(outOfOrderApplied.srs[srsKey('act', 't1')]).toMatchObject({
      correct: true,
      last: '2026-12-01',
      due: '2026-12-02',
      wrongCount: 1,
    })

    // Reverse outcome: earlier KST right, later UTC wrong -> UTC wrong stays latest and enters wrong queue
    const kstRight = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 2, correct: true }] },
      '2026-12-01T15:05:00.000Z',
    )
    const utcWrong = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-01', answers: [{ topic: 't1', variant: 1, choice: 0, correct: false }] },
      '2026-12-01T15:10:00.000Z',
    )
    for (const m of [mergeSyncState(kstRight, utcWrong), mergeSyncState(utcWrong, kstRight)]) {
      expect(m.attempts.act.map((a) => a.submittedAt)).toEqual([
        '2026-12-01T15:05:00.000Z',
        '2026-12-01T15:10:00.000Z',
      ])
      expect(m.attempts.act.at(-1)?.date).toBe('2026-12-01')
      expect(latestAnswers(m.attempts.act).get('t1')?.correct).toBe(false)
      expect(wrongTopics(m.attempts.act)).toEqual(['t1'])
      expect(clearedAt(m.attempts.act, ['t1'])).toBe(0)
      expect(m.srs[srsKey('act', 't1')]).toMatchObject({
        correct: false,
        stage: 0,
        last: '2026-12-01',
        due: '2026-12-02',
        wrongCount: 1,
        lastVariant: 1,
      })
      expect(buildReviewBuckets(m, c, { act: ['t1'] }, '2026-12-01').wrong.map((x) => x.topic)).toEqual(['t1'])
    }
  })

  it('replays legacy attempts without SRS cards in order so same-day wrong then right clears wrong queue with 1-day due', () => {
    const legacyRaw = JSON.stringify({
      version: 1,
      updatedAt: '',
      attempts: {
        act: [
          { date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }] },
          { date: '2026-12-02', answers: [{ topic: 't1', variant: 1, choice: 2, correct: true }] },
        ],
      },
      srs: {},
    })

    const parsed = parseSyncState(legacyRaw)
    expect(parsed.attempts.act).toHaveLength(2)
    expect(parsed.srs[srsKey('act', 't1')]).toMatchObject({
      correct: true,
      stage: 0,
      last: '2026-12-02',
      due: '2026-12-03',
      wrongCount: 1,
      lastVariant: 1,
    })

    // Direct backfillSrs check as well
    const backfilled = backfillSrs({
      version: 1,
      updatedAt: '',
      attempts: parsed.attempts,
      srs: {},
    })
    expect(backfilled.srs[srsKey('act', 't1')].correct).toBe(true)
    expect(backfilled.srs[srsKey('act', 't1')].due).toBe('2026-12-03')

    const branch: Branch = { id: 'core', title: 'Core', summary: 's', color: '#22d3ee', core: true, outer: false }
    const lesson: Lesson = {
      id: 'act',
      title: 'ACT',
      branch: 'core',
      requires: [],
      hours: 1,
      summary: 's',
      papers: [],
      body: '',
      path: 'lessons/act/README.md',
    }
    const c = buildCurriculum(
      { hub: { rings: [] }, trees: [{ id: 't', title: 'T', color: '#fff', angle: 180, branches: ['core'] }], branches: [branch] },
      [lesson],
    )
    const sameDayBuckets = buildReviewBuckets(parsed, c, { act: ['t1'] }, '2026-12-02')
    expect(sameDayBuckets.wrong).toEqual([])
    expect(sameDayBuckets.due).toEqual([])

    const nextDayBuckets = buildReviewBuckets(parsed, c, { act: ['t1'] }, '2026-12-03')
    expect(nextDayBuckets.wrong).toEqual([])
    expect(nextDayBuckets.due.map((x) => x.topic)).toEqual(['t1'])
  })

  it('orders same-day stamped attempts before 09:00 KST after legacy attempts locally and in both merge directions', () => {
    const branch: Branch = { id: 'core', title: 'Core', summary: 's', color: '#22d3ee', core: true, outer: false }
    const lesson: Lesson = {
      id: 'act',
      title: 'ACT',
      branch: 'core',
      requires: [],
      hours: 1,
      summary: 's',
      papers: [],
      body: '',
      path: 'lessons/act/README.md',
    }
    const c = buildCurriculum(
      { hub: { rings: [] }, trees: [{ id: 't', title: 'T', color: '#fff', angle: 180, branches: ['core'] }], branches: [branch] },
      [lesson],
    )

    const legacyWrongState = parseSyncState(
      JSON.stringify({
        version: 1,
        updatedAt: '',
        attempts: {
          act: [{ date: '2026-12-02', answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }] }],
        },
        srs: {},
      }),
    )

    // 2026-12-02 08:00 KST = 2026-12-01T23:00:00.000Z (before UTC midnight / 09:00 KST)
    const kstMorningRightAttempt: Attempt = {
      date: '2026-12-02',
      answers: [{ topic: 't1', variant: 1, choice: 2, correct: true }],
    }
    const localApplied = applyAttemptToState(legacyWrongState, 'act', kstMorningRightAttempt, '2026-12-01T23:00:00.000Z')
    const standaloneRight = applyAttemptToState(emptySyncState(), 'act', kstMorningRightAttempt, '2026-12-01T23:00:00.000Z')

    const mergedLR = mergeSyncState(legacyWrongState, standaloneRight)
    const mergedRL = mergeSyncState(standaloneRight, legacyWrongState)
    expect(mergedLR).toEqual(mergedRL)

    for (const s of [localApplied, mergedLR, mergedRL]) {
      expect(s.attempts.act).toHaveLength(2)
      expect(s.attempts.act[0].submittedAt).toBeUndefined()
      expect(s.attempts.act[1].submittedAt).toBe('2026-12-01T23:00:00.000Z')
      expect(latestAnswers(s.attempts.act).get('t1')?.correct).toBe(true)
      expect(wrongTopics(s.attempts.act)).toEqual([])
      expect(s.srs[srsKey('act', 't1')]).toMatchObject({
        correct: true,
        stage: 0,
        last: '2026-12-02',
        due: '2026-12-03',
        wrongCount: 1,
        lastVariant: 1,
      })
      const buckets = buildReviewBuckets(s, c, { act: ['t1'] }, '2026-12-02')
      expect(buckets.wrong).toEqual([])
      expect(buckets.due).toEqual([])
    }

    // Even at 00:00:00 UTC+14 (earliest possible start of 2026-12-02 on Earth), stamped still comes after legacy
    const earliestUtc14Right = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 1, choice: 2, correct: true }] },
      '2026-12-01T10:00:00.000Z',
    )
    for (const m of [mergeSyncState(legacyWrongState, earliestUtc14Right), mergeSyncState(earliestUtc14Right, legacyWrongState)]) {
      expect(m.attempts.act[1].submittedAt).toBe('2026-12-01T10:00:00.000Z')
      expect(m.srs[srsKey('act', 't1')].correct).toBe(true)
    }

    // 3-way transitivity & commutativity: legacy 12-02 < KST 12-02 00:05 (15:05Z) < UTC 12-01 15:10 (15:10Z)
    const kstMidnightWrong = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-02', answers: [{ topic: 't1', variant: 1, choice: 0, correct: false }] },
      '2026-12-01T15:05:00.000Z',
    )
    const utcLaterRight = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-01', answers: [{ topic: 't1', variant: 2, choice: 2, correct: true }] },
      '2026-12-01T15:10:00.000Z',
    )
    const triA = mergeSyncState(mergeSyncState(legacyWrongState, kstMidnightWrong), utcLaterRight)
    const triB = mergeSyncState(utcLaterRight, mergeSyncState(kstMidnightWrong, legacyWrongState))
    expect(triA).toEqual(triB)
    expect(triA.attempts.act.map((a) => a.submittedAt ?? 'legacy')).toEqual([
      'legacy',
      '2026-12-01T15:05:00.000Z',
      '2026-12-01T15:10:00.000Z',
    ])
    expect(triA.srs[srsKey('act', 't1')]).toMatchObject({
      correct: true,
      last: '2026-12-01',
      due: '2026-12-02',
      wrongCount: 2,
    })

    // Earlier-day stamped attempt still stays before a later-day legacy attempt
    const earlierStamped = applyAttemptToState(
      emptySyncState(),
      'act',
      { date: '2026-12-01', answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }] },
      '2026-12-01T05:00:00.000Z',
    )
    const laterLegacy = parseSyncState(
      JSON.stringify({
        version: 1,
        updatedAt: '',
        attempts: {
          act: [{ date: '2026-12-05', answers: [{ topic: 't1', variant: 1, choice: 2, correct: true }] }],
        },
        srs: {},
      }),
    )
    for (const m of [mergeSyncState(earlierStamped, laterLegacy), mergeSyncState(laterLegacy, earlierStamped)]) {
      expect(m.attempts.act.map((a) => a.date)).toEqual(['2026-12-01', '2026-12-05'])
      expect(m.srs[srsKey('act', 't1')].correct).toBe(true)
    }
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

describe('progress mid-flight GitHub sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('does not overwrite submissions made while sync is in flight and runs a follow-up sync', async () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    } as Storage

    let remoteState: SyncState = {
      version: 1,
      updatedAt: '2026-12-02T01:00:00.000Z',
      attempts: {
        pi0: [
          {
            id: 'remote-1',
            date: '2026-12-02',
            submittedAt: '2026-12-02T01:00:00.000Z',
            answers: [{ topic: 'p1', variant: 0, choice: 0, correct: true }],
          },
        ],
      },
      srs: {},
    }
    let remoteSha = 'sha-1'
    let putCount = 0
    let releaseFirstGet!: () => void
    const firstGetStarted = new Promise<void>((resolve) => {
      let getCount = 0
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (method === 'GET') {
          getCount += 1
          if (getCount === 1) {
            resolve()
            await new Promise<void>((r) => {
              releaseFirstGet = r
            })
          }
          const content = Buffer.from(`${JSON.stringify(remoteState, null, 2)}\n`, 'utf8').toString('base64')
          return new Response(JSON.stringify({ sha: remoteSha, content }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (method === 'PUT') {
          putCount += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; sha?: string }
          const decoded = Buffer.from(body.content, 'base64').toString('utf8')
          remoteState = JSON.parse(decoded) as SyncState
          remoteSha = `sha-${putCount + 1}`
          return new Response(JSON.stringify({ content: { sha: remoteSha } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response('method not allowed', { status: 405 })
      })
      vi.stubGlobal('fetch', mockFetch)
    })

    vi.stubGlobal('localStorage', fakeStorage)
    vi.resetModules()
    const mod = await import('../src/curriculum/progress')

    // Start syncing while remote GET is suspended mid-flight
    const syncPromise = mod.updateSyncConfig({
      owner: 'mock-owner',
      repo: 'mock-repo',
      branch: 'progress-data',
      path: 'state.json',
      token: 'ghp_mock_token',
    })
    await firstGetStarted

    // User submits an answer while the initial GitHub GET is still in flight
    mod.progress.add('act', {
      date: '2026-12-02',
      answers: [{ topic: 't-midflight', variant: 0, choice: 1, correct: true }],
    })

    // Release the delayed response and wait for sync + automatic follow-up sync to finish
    releaseFirstGet()
    await syncPromise

    // Both remote record and mid-flight submission must exist locally AND on remote
    expect(mod.progress.get().pi0).toHaveLength(1)
    expect(mod.progress.get().act).toHaveLength(1)
    expect(mod.progress.get().act[0].answers[0].topic).toBe('t-midflight')
    expect(putCount).toBeGreaterThanOrEqual(1)
    expect(remoteState.attempts.act).toHaveLength(1)
    expect(remoteState.attempts.pi0).toHaveLength(1)
    expect(remoteState.srs[srsKey('act', 't-midflight')].correct).toBe(true)
  }, 15_000)

  it('does not overwrite submissions made while GitHub PUT is in flight and uploads them in a second PUT', async () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    } as Storage

    let remoteState: SyncState = emptySyncState()
    let remoteSha = 'sha-0'
    let putCount = 0
    let releaseFirstPut!: () => void
    const firstPutStarted = new Promise<void>((resolve) => {
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (method === 'GET') {
          const content = Buffer.from(`${JSON.stringify(remoteState, null, 2)}\n`, 'utf8').toString('base64')
          return new Response(JSON.stringify({ sha: remoteSha, content }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (method === 'PUT') {
          putCount += 1
          const currentPut = putCount
          const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; sha?: string }
          const decoded = Buffer.from(body.content, 'base64').toString('utf8')
          if (currentPut === 1) {
            resolve()
            await new Promise<void>((r) => {
              releaseFirstPut = r
            })
          }
          remoteState = JSON.parse(decoded) as SyncState
          remoteSha = `sha-${currentPut}`
          return new Response(JSON.stringify({ content: { sha: remoteSha } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response('method not allowed', { status: 405 })
      })
      vi.stubGlobal('fetch', mockFetch)
    })

    vi.stubGlobal('localStorage', fakeStorage)
    vi.resetModules()
    const mod = await import('../src/curriculum/progress')

    // Set token cleanly first, then submit #1 to trigger PUT #1
    await mod.updateSyncConfig({
      owner: 'mock-owner',
      repo: 'mock-repo',
      branch: 'progress-data',
      path: 'state.json',
      token: 'ghp_mock_token',
    })
    mod.progress.add('act', {
      date: '2026-12-02',
      answers: [{ topic: 't1', variant: 0, choice: 0, correct: true }],
    })
    await firstPutStarted

    // While PUT #1 is still awaiting response, submit #2
    mod.progress.add('act', {
      date: '2026-12-02',
      answers: [{ topic: 't2', variant: 0, choice: 1, correct: false }],
    })

    releaseFirstPut()
    await mod.syncNow()

    expect(putCount).toBe(2)
    expect(mod.progress.get().act).toHaveLength(2)
    expect(remoteState.attempts.act).toHaveLength(2)
    expect(remoteState.attempts.act.map((a) => a.answers[0].topic)).toEqual(['t1', 't2'])
    expect(remoteState.srs[srsKey('act', 't2')].correct).toBe(false)
  })

  it('merges offline submissions across two open tabs sharing localStorage without losing either tab', async () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    } as Storage

    vi.stubGlobal('localStorage', fakeStorage)
    vi.stubGlobal('navigator', { onLine: false })

    // Open Tab 1 and Tab 2 BEFORE either submits (no storage events fired between them)
    vi.resetModules()
    const tab1 = await import('../src/curriculum/progress')
    vi.resetModules()
    const tab2 = await import('../src/curriculum/progress')

    // Offline submission in Tab 1
    tab1.progress.add('act', {
      date: '2026-12-02',
      submittedAt: '2026-12-02T01:00:00.000Z',
      answers: [{ topic: 't1', variant: 0, choice: 0, correct: false }],
    })

    // Offline submissions in Tab 2 (which still holds stale empty in-memory state)
    tab2.progress.add('pi0', {
      date: '2026-12-02',
      submittedAt: '2026-12-02T01:05:00.000Z',
      answers: [{ topic: 'p1', variant: 0, choice: 1, correct: true }],
    })
    tab2.progress.recordReview([
      { lessonId: 'act', answer: { topic: 't1', variant: 1, choice: 2, correct: true } },
    ])

    // Reopen app (Tab 3) from persisted localStorage: every attempt from both tabs must survive
    vi.resetModules()
    const reloaded = await import('../src/curriculum/progress')
    expect(reloaded.progress.get().act).toHaveLength(2)
    expect(reloaded.progress.get().pi0).toHaveLength(1)
    expect(reloaded.progress.getSrs()[srsKey('act', 't1')]).toMatchObject({
      correct: true,
      wrongCount: 1,
      lastVariant: 1,
    })
    expect(reloaded.progress.getSrs()[srsKey('pi0', 'p1')]).toMatchObject({
      correct: true,
      wrongCount: 0,
    })
  })

  it('preserves and uploads another tab submission written to localStorage while syncNow is in flight', async () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    } as Storage

    let remoteState: SyncState = emptySyncState()
    let remoteSha = 'sha-0'
    let putCount = 0
    let releaseFirstGet!: () => void
    const firstGetStarted = new Promise<void>((resolve) => {
      let getCount = 0
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (method === 'GET') {
          getCount += 1
          if (getCount === 1) {
            resolve()
            await new Promise<void>((r) => {
              releaseFirstGet = r
            })
          }
          const content = Buffer.from(`${JSON.stringify(remoteState, null, 2)}\n`, 'utf8').toString('base64')
          return new Response(JSON.stringify({ sha: remoteSha, content }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (method === 'PUT') {
          putCount += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as { content: string }
          remoteState = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8')) as SyncState
          remoteSha = `sha-${putCount}`
          return new Response(JSON.stringify({ content: { sha: remoteSha } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response('method not allowed', { status: 405 })
      })
      vi.stubGlobal('fetch', mockFetch)
    })

    vi.stubGlobal('localStorage', fakeStorage)
    vi.resetModules()
    const tab1 = await import('../src/curriculum/progress')
    vi.resetModules()
    const tab2 = await import('../src/curriculum/progress')

    const syncPromise = tab2.updateSyncConfig({
      owner: 'mock-owner',
      repo: 'mock-repo',
      branch: 'progress-data',
      path: 'state.json',
      token: 'ghp_mock_token',
    })
    await firstGetStarted

    // While Tab 2's GitHub GET is in flight, Tab 1 writes a new offline-like submission to shared localStorage
    tab1.progress.add('act', {
      date: '2026-12-02',
      submittedAt: '2026-12-02T02:00:00.000Z',
      answers: [{ topic: 't-other-tab', variant: 0, choice: 1, correct: true }],
    })

    releaseFirstGet()
    await syncPromise

    expect(putCount).toBeGreaterThanOrEqual(1)
    expect(tab2.progress.get().act).toHaveLength(1)
    expect(remoteState.attempts.act).toHaveLength(1)
    expect(remoteState.attempts.act[0].answers[0].topic).toBe('t-other-tab')
  })
})

describe('service worker post-deploy offline retention', () => {
  it('retains previous deploy hashed chunks for already-open tabs while serving new deploy HTML on navigation', async () => {
    const swTemplate = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
    const scope = 'https://junhyunglee25.github.io/robotics-roadmap/'

    const cacheStore = new Map<string, Map<string, Response>>()
    const openCache = (name: string) => {
      let bucket = cacheStore.get(name)
      if (!bucket) {
        bucket = new Map<string, Response>()
        cacheStore.set(name, bucket)
      }
      return {
        put: async (req: Request | string, res: Response) => {
          const key = typeof req === 'string' ? req : req.url
          bucket!.set(key, res.clone())
        },
        match: async (req: Request | string, opts?: { ignoreSearch?: boolean }) => {
          const rawUrl = typeof req === 'string' ? req : req.url
          const exact = bucket!.get(rawUrl)
          if (exact) return exact.clone()
          if (opts?.ignoreSearch) {
            const stripped = rawUrl.split('?')[0]
            for (const [k, v] of bucket!.entries()) {
              if (k.split('?')[0] === stripped) return v.clone()
            }
          }
          return undefined
        },
      }
    }
    const fakeCaches = {
      open: async (name: string) => openCache(name),
      keys: async () => [...cacheStore.keys()],
      delete: async (name: string) => cacheStore.delete(name),
    }

    // Seed caches: unrelated repo cache on same GitHub Pages origin, legacy cache, and active v1 precache
    cacheStore.set('other-repo-cache-v1', new Map([['https://junhyunglee25.github.io/other/app.js', new Response('other')]]))
    cacheStore.set('robotics-roadmap-v1', new Map())
    const v1Cache = openCache('robotics-roadmap-pwa-v1')
    await v1Cache.put(`${scope}`, new Response('<html>v1-shell</html>', { headers: { 'Content-Type': 'text/html' } }))
    await v1Cache.put(`${scope}index.html`, new Response('<html>v1-shell</html>', { headers: { 'Content-Type': 'text/html' } }))
    await v1Cache.put(`${scope}assets/ReviewDialog-old.js`, new Response('export const review = "v1"'))
    await v1Cache.put(`${scope}assets/act.quiz-old.js`, new Response('export const quiz = "v1-act"'))

    const v2Files = new Map<string, Response>([
      [`${scope}`, new Response('<html>v2-shell</html>', { headers: { 'Content-Type': 'text/html' } })],
      [`${scope}index.html`, new Response('<html>v2-shell</html>', { headers: { 'Content-Type': 'text/html' } })],
      [`${scope}manifest.webmanifest`, new Response('{}')],
      [`${scope}assets/ReviewDialog-new.js`, new Response('export const review = "v2"')],
      [`${scope}assets/act.quiz-new.js`, new Response('export const quiz = "v2-act"')],
    ])

    let online = true
    const mockFetch = async (input: Request | string) => {
      if (!online) throw new TypeError('Failed to fetch')
      const url = typeof input === 'string' ? input : input.url
      const hit = v2Files.get(url)
      if (!hit) return new Response('not found', { status: 404 })
      return hit.clone()
    }

    const renderedSw = swTemplate
      .replace('__PWA_CACHE_VERSION__', 'v2')
      .replace(
        /\/\* __PWA_PRECACHE_URLS__ \*\/ \[[\s\S]*?\]/,
        JSON.stringify(['./', './index.html', './manifest.webmanifest', './assets/ReviewDialog-new.js', './assets/act.quiz-new.js']),
      )

    const handlers: Record<string, ((ev: any) => void)[]> = {}
    const swSelf = {
      location: new URL(`${scope}sw.js`),
      registration: { scope },
      skipWaiting: async () => {},
      clients: {
        claim: async () => {},
        matchAll: async () => [{ id: 'open-v1-tab' }],
      },
      addEventListener: (type: string, fn: (ev: any) => void) => {
        ;(handlers[type] ??= []).push(fn)
      },
    }

    vm.runInNewContext(renderedSw, {
      self: swSelf,
      caches: fakeCaches,
      fetch: mockFetch,
      Request,
      Response,
      Headers,
      URL,
      Promise,
      Set,
    })

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = []
      for (const fn of handlers[type] ?? []) {
        fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) })
      }
      await Promise.all(waits)
    }

    await runLifecycle('install')
    await runLifecycle('activate')

    // Previous v1 cache and unrelated origin cache survive; legacy robotics-roadmap-v1 is pruned
    expect(cacheStore.has('robotics-roadmap-pwa-v2')).toBe(true)
    expect(cacheStore.has('robotics-roadmap-pwa-v1')).toBe(true)
    expect(cacheStore.has('other-repo-cache-v1')).toBe(true)
    expect(cacheStore.has('robotics-roadmap-v1')).toBe(false)

    // Go offline immediately after v2 activates (open v1 tab never reloaded!)
    online = false
    const dispatchFetch = async (req: Request): Promise<Response | null> => {
      let respPromise: Promise<Response> | null = null
      for (const fn of handlers.fetch ?? []) {
        fn({
          request: req,
          respondWith: (p: Promise<Response>) => {
            respPromise = p
          },
        })
      }
      return respPromise ? await respPromise : null
    }

    // 1. Open v1 tab lazy-loads v1 ReviewDialog & unseen v1 quiz bank offline -> succeeds from retained v1 cache!
    const oldReview = await dispatchFetch(new Request(`${scope}assets/ReviewDialog-old.js`))
    expect(oldReview?.ok).toBe(true)
    expect(await oldReview?.text()).toBe('export const review = "v1"')

    const oldQuiz = await dispatchFetch(new Request(`${scope}assets/act.quiz-old.js`))
    expect(oldQuiz?.ok).toBe(true)
    expect(await oldQuiz?.text()).toBe('export const quiz = "v1-act"')

    // 2. New v2 assets resolve directly from current v2 cache
    const newReview = await dispatchFetch(new Request(`${scope}assets/ReviewDialog-new.js`))
    expect(newReview?.ok).toBe(true)
    expect(await newReview?.text()).toBe('export const review = "v2"')

    // 3. Offline page navigation serves ONLY v2 shell (never v1 HTML)
    const navReq = new Request(scope)
    Object.defineProperty(navReq, 'mode', { value: 'navigate' })
    const navRes = await dispatchFetch(navReq)
    expect(navRes?.ok).toBe(true)
    expect(await navRes?.text()).toBe('<html>v2-shell</html>')

    // 4. Missing asset offline returns network error, NEVER HTML fallback
    const missing = await dispatchFetch(new Request(`${scope}assets/nonexistent.js`))
    expect(missing?.type).toBe('error')

    // 5. GitHub API requests are never intercepted or cached
    const gh = await dispatchFetch(new Request('https://api.github.com/repos/JunhyungLee25/robotics-roadmap/contents/state.json'))
    expect(gh).toBeNull()
  })
})
