import type { ReactElement } from 'react'
import {
  RELEASE_STAGES,
  type ReleaseRun,
  type ReleaseStageId,
  type StageStatus,
} from '../../types.js'

const STAGE_LABELS: Record<ReleaseStageId, string> = {
  preflight: '1. 契约预检',
  tag_and_freeze: '2. 打标冻结',
  build_and_sign: '3. 五端打包签名',
  store_upload: '4. TestFlight/商店',
  publish_artifacts: '5. Release与双区镜像',
  sync_distribution_and_gitops: '6. 目录与GitOps联动',
  verify_and_announce: '7. 验收与双语文案',
}

function pillClass(status: StageStatus): string {
  if (status === 'succeeded') return 'is-ok'
  if (status === 'failed') return 'is-err'
  if (status === 'running') return 'is-run'
  if (status === 'cancelled') return 'is-warn'
  return ''
}

export function StageTimeline({
  run,
  busy,
  onResumeStage,
}: {
  readonly run: ReleaseRun
  readonly busy: boolean
  readonly onResumeStage: (stageId: ReleaseStageId) => void
}): ReactElement {
  return (
    <div className="dsh-ro-card" data-testid="stage-timeline">
      <div className="dsh-ro-header" style={{ marginBottom: 10 }}>
        <strong style={{ fontSize: 13 }}>七阶段确定性状态机</strong>
        <span className="dsh-ro-pill">{run.status}</span>
      </div>
      <div className="dsh-ro-stage-grid">
        {RELEASE_STAGES.map((stageId) => {
          const st = run.stages[stageId]
          return (
            <div
              key={stageId}
              data-testid={`stage-card-${stageId}`}
              style={{
                padding: 10,
                borderRadius: 8,
                border: '1px solid rgba(128,128,128,0.22)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>{STAGE_LABELS[stageId]}</span>
                <span className={`dsh-ro-pill ${pillClass(st.status)}`}>{st.status}</span>
              </div>
              {st.durationMs !== undefined ? (
                <div style={{ fontSize: 11, opacity: 0.7 }}>
                  耗时 {st.durationMs}ms · 尝试 {st.attempts} 次
                </div>
              ) : null}
              {st.summary ? (
                <div style={{ fontSize: 11, opacity: 0.85 }}>{st.summary}</div>
              ) : null}
              {st.error ? (
                <div style={{ fontSize: 11, color: '#dc2626' }}>{st.error}</div>
              ) : null}
              {(st.status === 'failed' || st.status === 'cancelled' || run.status === 'paused_on_failure') ? (
                <button
                  type="button"
                  className="dsh-ro-btn"
                  disabled={busy}
                  onClick={() => onResumeStage(stageId)}
                >
                  从此阶段续跑
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}
