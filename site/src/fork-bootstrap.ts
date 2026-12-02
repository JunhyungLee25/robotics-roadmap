// Fork bootstrap loaded from src/main.tsx in a single line to keep upstream main.tsx conflict-free.
import './styles-fork.css'

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {})
  })
}
