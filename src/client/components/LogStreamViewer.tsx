import { useState, type ReactElement } from 'react'
import {
  RELEASE_PLATFORMS,
  RELEASE_STAGES,
  type ReleaseLogEntry,
  type ReleasePlatform,
  type ReleaseRun,
  type ReleaseStageId,
} from '../../types.js'

export function LogStreamViewer({
  run,
  logs,
}: {
  readonly run: ReleaseRun | null
  readonly logs: readonly ReleaseLogEntry[]
}): ReactElement {
  const [stageFilter, setStageFilter] = useState<string>('all')
  const [platformFilter, setPlatformFilter] = useState<string>('all')

  const filtered = logs.filter((entry) => {
    if (stageFilter !== 'all' && entry.stageId !== stageFilter) return false
    if (platformFilter !== 'all' && entry.platform !== platformFilter) return false
    return true
  })

  return (
    <div className="dsh-ro-card" data-testid="log-stream-viewer">
      <div className="dsh-ro-header" style={{ marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }}>实时脱敏日志流 ({filtered.length})</strong>
        <div className="dsh-ro-row">
          <select
            className="dsh-ro-select"
            value={stageFilter}
            onChange={(e) => setStageFilter(e.target.value)}
            aria-label="Filter logs by stage"
          >
            <option value="all">全部阶段</option>
            {RELEASE_STAGES.map((s: ReleaseStageId) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <select
            className="dsh-ro-select"
            value={platformFilter}
            onChange={(e) => setPlatformFilter(e.target.value)}
            aria-label="Filter logs by platform"
          >
            <option value="all">全部平台</option>
            {RELEASE_PLATFORMS.map((p: ReleasePlatform) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="dsh-ro-logs">
        {filtered.length === 0 ? (
          <div style={{ opacity: 0.65 }}>暂无日志输出。</div>
        ) : (
          filtered.map((entry) => (
            <div
              key={entry.seq}
              style={{
                color:
                  entry.level === 'error'
                    ? '#dc2626'
                    : entry.level === 'warn'
                      ? '#d97706'
                      : 'inherit',
              }}
            >
              [{entry.seq}] [{entry.source}]
              {entry.stageId ? ` [${entry.stageId}]` : ''}
              {entry.platform ? ` [${entry.platform}]` : ''} {entry.message}
            </div>
          ))
        )}
      </div>

      {run?.announcementDraft ? (
        <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>中文发布草稿</div>
            <pre className="dsh-ro-logs" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
              {run.announcementDraft.zh}
            </pre>
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>English Announcement Draft</div>
            <pre className="dsh-ro-logs" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
              {run.announcementDraft.en}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  )
}
