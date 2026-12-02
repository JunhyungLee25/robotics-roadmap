import { scrollToSettled, sectionElement } from './components/Markdown'

let cancelPending: (() => void) | null = null

/**
 * Navigate to a lesson and scroll + highlight the target section once LessonPanel renders it.
 * Kept outside App.tsx and LessonPanel.tsx so upstream merges never conflict on panel props.
 */
export function jumpToLessonSection(lessonId: string, section: string): void {
  cancelPending?.()
  const targetHash = `#/p/${lessonId}`
  const switchedLesson = window.location.hash !== targetHash
  const previousHeading = sectionElement(section)

  if (switchedLesson) {
    window.location.hash = targetHash
  }

  const highlight = (heading: HTMLElement) => {
    heading.tabIndex = -1
    heading.focus({ preventScroll: true })
    void scrollToSettled(heading).then(() => {
      heading.classList.remove('is-quiz-target')
      void heading.offsetWidth
      heading.classList.add('is-quiz-target')
      heading.addEventListener('animationend', () => heading.classList.remove('is-quiz-target'), { once: true })
    })
  }

  const tryScroll = (): boolean => {
    if (window.location.hash !== targetHash) return false
    const heading = sectionElement(section)
    if (!heading) return false
    if (switchedLesson && heading === previousHeading) return false
    highlight(heading)
    return true
  }

  if (!switchedLesson && tryScroll()) return

  const observer = new MutationObserver(() => {
    if (tryScroll()) cleanup()
  })
  const rafId = window.requestAnimationFrame(() => {
    if (tryScroll()) cleanup()
  })
  const timeoutId = window.setTimeout(() => cleanup(), 8000)
  const cleanup = () => {
    observer.disconnect()
    window.cancelAnimationFrame(rafId)
    window.clearTimeout(timeoutId)
    if (cancelPending === cleanup) cancelPending = null
  }
  cancelPending = cleanup
  observer.observe(document.body, { childList: true, subtree: true })
}
