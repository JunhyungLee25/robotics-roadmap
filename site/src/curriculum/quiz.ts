// Shared by the panel (browser) and the dev server (node), so it imports nothing browser-only. Reading quiz.yaml is
// parse.ts's job, on the server.

/**
 * One way of asking about a topic. `answer` is the 0-based index into `choices`. `T` is how a text is held: markdown in
 * quiz.yaml, or the HTML tree the server renders it to for the page.
 */
export interface Variant<T = string> {
  question: T
  choices: T[]
  answer: number
  explanation: T
  /** heading slug of the lecture section this variant asks about, when it differs from its topic's */
  section?: string
}

/** One principle the quiz checks. A quiz asks one variant per topic. */
export interface Topic<T = string> {
  topic: string
  title: string
  /** GitHub heading slug of the lecture section that teaches the topic; a wrong answer links there */
  section: string
  variants: Variant<T>[]
}

export interface Pick {
  topic: string
  variant: number
}

export interface Answer extends Pick {
  choice: number
  correct: boolean
}

export interface Attempt {
  /** YYYY-MM-DD */
  date: string
  /** Unique attempt identifier for conflict-free multi-device sync */
  id?: string
  /** ISO-8601 submission timestamp for deterministic ordering across devices */
  submittedAt?: string
  answers: Answer[]
}

export interface QuizResult {
  attempts: Attempt[]
}

/** Heading slug of the lecture section to reread after missing `variant` of `topic`. */
export const sectionOf = (topic: Topic<unknown>, variant: number) => topic.variants[variant]?.section ?? topic.section

/** The most recent answer to each topic across all attempts. */
export function latestAnswers(attempts: readonly Attempt[]): Map<string, Answer> {
  const latest = new Map<string, Answer>()
  for (const a of attempts) for (const x of a.answers) latest.set(x.topic, x)
  return latest
}

/**
 * Index of the attempt that cleared the lesson: the first one after which every topic asked so far has its latest answer right.
 * When `requiredTopics` is given (all topics currently in quiz.yaml), every required topic must have a latest correct answer,
 * so adding a new topic to an already-passed custom lesson re-opens the lesson until the new topic is passed.
 */
export function clearedAt(attempts: readonly Attempt[], requiredTopics?: readonly string[]): number {
  const latest = new Map<string, boolean>()
  const hasRequired = requiredTopics !== undefined && requiredTopics.length > 0
  return attempts.findIndex((a) => {
    for (const x of a.answers) latest.set(x.topic, x.correct)
    if (hasRequired) return requiredTopics.every((t) => latest.get(t) === true)
    return latest.size > 0 && [...latest.values()].every(Boolean)
  })
}

/** Topics whose latest answer is wrong: what a retry asks. */
export function wrongTopics(attempts: readonly Attempt[]): string[] {
  return [...latestAnswers(attempts).values()].filter((x) => !x.correct).map((x) => x.topic)
}

/** Topics in `topicIds` that have either never been answered or whose latest answer is wrong. */
export function unpassedTopics(topicIds: readonly string[], attempts: readonly Attempt[]): string[] {
  const latest = latestAnswers(attempts)
  return topicIds.filter((t) => latest.get(t)?.correct !== true)
}

/**
 * Questions for the next attempt. Before the lesson is cleared a retry asks only the topics still wrong or newly added;
 * a first attempt or a retake after clearing asks every topic. Each topic gets the variant after the one it was last asked
 * with, so a retry asks the same principle with a different question.
 */
export function pickVariants(bank: Topic<unknown>[], attempts: readonly Attempt[]): Pick[] {
  const latest = latestAnswers(attempts)
  const topicIds = bank.map((t) => t.topic)
  const cleared = clearedAt(attempts, topicIds) >= 0
  const due = new Set(attempts.length > 0 && !cleared ? unpassedTopics(topicIds, attempts) : [])
  return bank
    .filter(({ topic }) => due.size === 0 || due.has(topic))
    .map(({ topic, variants }) => {
      const prev = latest.get(topic)?.variant
      return { topic, variant: prev === undefined ? 0 : (prev + 1) % variants.length }
    })
}

export function grade(bank: Topic<unknown>[], picks: Pick[], choices: number[]): Answer[] {
  if (picks.length === 0 || choices.length !== picks.length) throw new Error('문항 수가 맞지 않습니다')
  if (new Set(picks.map((p) => p.topic)).size !== picks.length) throw new Error('같은 topic 이 두 번 들어 있습니다')
  return picks.map((p, i) => {
    const topic = bank.find((t) => t.topic === p.topic)
    const variant = topic?.variants[p.variant]
    if (!variant) throw new Error(`${p.topic}: 없는 문항입니다`)
    const choice = choices[i]
    if (!Number.isInteger(choice) || choice < 0 || choice >= variant.choices.length) throw new Error(`${p.topic}: 보기를 고르지 않았습니다`)
    return { ...p, choice, correct: choice === variant.answer }
  })
}

/** Read progress/<id>.json, keeping only well-formed attempts. */
export function parseResult(source: string | null): QuizResult {
  if (!source) return { attempts: [] }
  let doc: unknown
  try {
    doc = JSON.parse(source)
  } catch {
    return { attempts: [] }
  }
  const raw = (doc as { attempts?: unknown } | null)?.attempts
  if (!Array.isArray(raw)) return { attempts: [] }
  const attempts = raw.filter(
    (a): a is Attempt =>
      typeof a?.date === 'string' &&
      (a.id === undefined || typeof a.id === 'string') &&
      (a.submittedAt === undefined || typeof a.submittedAt === 'string') &&
      Array.isArray(a?.answers) &&
      a.answers.every(
        (x: Answer) =>
          typeof x?.topic === 'string' && Number.isInteger(x.variant) && Number.isInteger(x.choice) && typeof x.correct === 'boolean',
      ),
  )
  return { attempts }
}

/** An attempt passes only when every answer is right. */
export const passed = (answers: Answer[]) => answers.length > 0 && answers.every((a) => a.correct)
