import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

/**
 * Fork-only Vite plugin (kept outside vite.config.ts to prevent upstream merge conflicts).
 * Injects the build's precache list (app shell, ReviewDialog, LessonPanel, KaTeX woff2 fonts, and all quiz banks)
 * plus a content-derived cache version into dist/sw.js so offline PWA cold starts work even for never-opened quizzes.
 */
export function pwaPrecache(): Plugin {
  const swTemplatePath = fileURLToPath(new URL('./public/sw.js', import.meta.url))
  const placeholderRe = /\/\* __PWA_PRECACHE_URLS__ \*\/ \[[\s\S]*?\]/
  let outDir = fileURLToPath(new URL('./dist', import.meta.url))

  return {
    name: 'pwa-precache',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    writeBundle(_options, bundle) {
      const staticShell = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png']
      const dynamicEntries: string[] = []
      const hash = createHash('sha256')

      for (const rel of ['index.html', 'manifest.webmanifest']) {
        try {
          hash.update(rel).update(readFileSync(path.join(outDir, rel)))
        } catch {
          // ignore if absent
        }
      }

      for (const [fileName, item] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        if (fileName.startsWith('lessons/') || fileName === 'sw.js') continue
        if (item.type === 'chunk') {
          const facade = item.facadeModuleId ?? ''
          // Exclude heavy full lecture README bodies, intro animations, and on-demand Remotion player from initial precache
          if (
            facade.endsWith('README.md?lesson') ||
            /[/\\]src[/\\]animations[/\\]/.test(facade) ||
            /[/\\]node_modules[/\\](?:@remotion|remotion)[/\\]/.test(facade)
          ) {
            continue
          }
          dynamicEntries.push(`./${fileName}`)
          hash.update(fileName).update(item.code)
        } else if (item.type === 'asset') {
          if (fileName.endsWith('.css') || (fileName.startsWith('assets/KaTeX_') && fileName.endsWith('.woff2'))) {
            dynamicEntries.push(`./${fileName}`)
            hash.update(fileName).update(item.source)
          }
        }
      }

      const precacheUrls = [...new Set([...staticShell, ...dynamicEntries])]
      const version = hash.digest('hex').slice(0, 12)
      const template = readFileSync(swTemplatePath, 'utf8').replace(/\r\n/g, '\n')
      if (!template.includes('__PWA_CACHE_VERSION__') || !placeholderRe.test(template)) {
        throw new Error('site/public/sw.js is missing PWA build placeholders')
      }
      const rendered = template
        .replace('__PWA_CACHE_VERSION__', version)
        .replace(placeholderRe, JSON.stringify(precacheUrls, null, 2))
      writeFileSync(path.join(outDir, 'sw.js'), rendered, 'utf8')
    },
  }
}
