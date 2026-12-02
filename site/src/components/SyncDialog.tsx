import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { RefreshCw, X } from './icons'
import { Cloud, Download, Upload } from './fork-icons'
import {
  clearSyncToken,
  exportSyncJson,
  getSyncConfig,
  importSyncJson,
  syncNow,
  updateSyncConfig,
  useSyncStatus,
} from '../curriculum/progress'
import { localToday } from '../curriculum/sync'

interface Props {
  onClose(): void
}

function statusLabel(phase: string, dirty: boolean, hasToken: boolean): string {
  if (!hasToken) return '로컬 브라우저에만 저장 중 (토큰 미설정)'
  if (phase === 'syncing') return 'GitHub 와 동기화 중…'
  if (phase === 'offline') return dirty ? '오프라인 — 온라인 복귀 시 자동 동기화 대기' : '오프라인 (최신 캐시 사용 중)'
  if (phase === 'error') return '동기화 오류'
  if (phase === 'synced') return dirty ? '동기화 대기 변경 있음' : '동기화 완료'
  return dirty ? '로컬 변경 대기 중' : '연결 준비됨'
}

function formatSyncTime(iso: string | null): string {
  if (!iso) return '아직 동기화 전'
  try {
    return new Date(iso).toLocaleString('ko-KR', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

export function SyncDialog({ onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const status = useSyncStatus()
  const initial = getSyncConfig()

  const [owner, setOwner] = useState(initial.owner)
  const [repo, setRepo] = useState(initial.repo)
  const [branch, setBranch] = useState(initial.branch)
  const [token, setToken] = useState(initial.token)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  async function onSave() {
    setBusy(true)
    setNotice(null)
    try {
      await updateSyncConfig({
        owner: owner.trim(),
        repo: repo.trim(),
        branch: branch.trim(),
        path: initial.path,
        token: token.trim(),
      })
      setNotice(token.trim() ? '토큰을 저장하고 동기화를 실행했습니다.' : '로컬 전용 모드로 전환했습니다.')
    } finally {
      setBusy(false)
    }
  }

  function onDisconnect() {
    clearSyncToken()
    setToken('')
    setNotice('저장된 PAT 를 브라우저에서 지웠습니다.')
  }

  function onExport() {
    const blob = new Blob([exportSyncJson()], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `robotics-roadmap-progress-${localToday()}.json`
    a.click()
    URL.revokeObjectURL(url)
    setNotice('JSON 백업 파일을 내려받았습니다.')
  }

  async function onImport(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      const res = importSyncJson(text)
      setNotice(`백업을 병합했습니다 (강의 ${res.lessons}개 · 복습 카드 ${res.cards}개).`)
    } catch {
      setNotice('JSON 파일을 읽지 못했습니다.')
    } finally {
      e.target.value = ''
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="quiz-dialog sync-dialog"
      aria-labelledby="sync-dialog-heading"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      <header className="quiz-head">
        <p className="quiz-kicker">
          <Cloud size={13} aria-hidden="true" style={{ verticalAlign: '-2px', marginRight: 6 }} />
          노트북 · 폰 기록 동기화
        </p>
        <button type="button" className="icon-button" onClick={onClose} aria-label="동기화 창 닫기">
          <X size={20} aria-hidden="true" />
        </button>
      </header>

      <div className="quiz-body">
        <h2 id="sync-dialog-heading" className="review-title">
          GitHub <code>progress-data</code> 동기화
        </h2>

        <div className={`sync-status-box is-${status.phase}`}>
          <p className="sync-status-main">{statusLabel(status.phase, status.dirty, status.hasToken)}</p>
          <p className="sync-status-meta">
            대상: {owner}/{repo} ({branch}/{initial.path}) · 최근 동기화: {formatSyncTime(status.lastSyncedAt)}
          </p>
          {status.error && (
            <p className="quiz-error" role="alert">
              {status.error}
            </p>
          )}
        </div>

        <div className="sync-form">
          <label className="sync-field">
            <span>Fine-grained PAT (이 브라우저 localStorage 에만 저장)</span>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="github_pat_..."
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <details className="sync-advanced">
            <summary>저장소 · 브랜치 설정 (기본값 유지 권장)</summary>
            <div className="sync-grid">
              <label className="sync-field">
                <span>Owner</span>
                <input type="text" value={owner} onChange={(e) => setOwner(e.target.value)} />
              </label>
              <label className="sync-field">
                <span>Repo</span>
                <input type="text" value={repo} onChange={(e) => setRepo(e.target.value)} />
              </label>
              <label className="sync-field">
                <span>Branch</span>
                <input type="text" value={branch} onChange={(e) => setBranch(e.target.value)} />
              </label>
            </div>
          </details>

          <div className="sync-actions">
            <button type="button" className="primary-button" onClick={onSave} disabled={busy}>
              {busy ? '저장 중…' : '저장 후 동기화'}
            </button>
            <button
              type="button"
              className="text-button"
              onClick={() => void syncNow()}
              disabled={busy || !status.hasToken}
            >
              <RefreshCw size={15} aria-hidden="true" style={{ marginRight: 6 }} />
              지금 동기화
            </button>
            {status.hasToken && (
              <button type="button" className="text-button" onClick={onDisconnect} disabled={busy}>
                연결 해제
              </button>
            )}
          </div>
        </div>

        <section className="sync-backup">
          <h3>JSON 백업 · 복원</h3>
          <div className="sync-actions">
            <button type="button" className="text-button" onClick={onExport}>
              <Download size={15} aria-hidden="true" style={{ marginRight: 6 }} />
              백업 내보내기
            </button>
            <button type="button" className="text-button" onClick={() => fileRef.current?.click()}>
              <Upload size={15} aria-hidden="true" style={{ marginRight: 6 }} />
              백업 가져오기
            </button>
            <input ref={fileRef} type="file" accept="application/json" onChange={onImport} hidden />
          </div>
        </section>

        <p className="soft-note">
          GitHub Settings → Developer settings → Fine-grained tokens 에서 <strong>robotics-roadmap</strong> 레포 1개만
          선택하고 <strong>Contents: Read and write</strong> 권한만 부여한 토큰을 사용합니다. 지하철 오프라인 구간에서 푼
          기록은 기기에 먼저 저장되고 연결 시 자동 병합됩니다.
        </p>

        {notice && <p className="sync-notice">{notice}</p>}
      </div>

      <footer className="quiz-foot">
        <button type="button" className="primary-button" onClick={onClose}>
          닫기
        </button>
      </footer>
    </dialog>
  )
}
