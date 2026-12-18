import type { ReactElement } from 'react'
import { RELEASE_PLATFORMS, type ReleasePlatform, type ReleaseRun } from '../../types.js'

const PLATFORM_LABELS: Record<ReleasePlatform, string> = {
  macos: 'macOS',
  ios: 'iOS',
  android: 'Android',
  windows: 'Windows',
  linux: 'Linux',
}

export function PlatformMatrixGrid({
  run,
  busy,
  onRetryPlatform,
}: {
  readonly run: ReleaseRun
  readonly busy: boolean
  readonly onRetryPlatform: (platform: ReleasePlatform) => void
}): ReactElement {
  return (
    <div className="dsh-ro-card" data-testid="platform-matrix-grid">
      <div className="dsh-ro-header" style={{ marginBottom: 10 }}>
        <strong style={{ fontSize: 13 }}>五端并行进度矩阵（明确排除 HarmonyOS）</strong>
        <span style={{ fontSize: 11, opacity: 0.72 }}>
          Tag: <code>{run.tag}</code> · Build: <code>{run.buildNumber}</code>
        </span>
      </div>
      <div className="dsh-ro-grid">
        {RELEASE_PLATFORMS.map((platform) => {
          const p = run.platforms[platform]
          const pillCls =
            p.status === 'succeeded'
              ? 'is-ok'
              : p.status === 'failed'
                ? 'is-err'
                : p.status === 'running'
                  ? 'is-run'
                  : ''
          return (
            <div
              key={platform}
              data-testid={`platform-card-${platform}`}
              style={{
                padding: 10,
                borderRadius: 8,
                border: '1px solid rgba(128,128,128,0.22)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 13 }}>{PLATFORM_LABELS[platform]}</strong>
                <span className={`dsh-ro-pill ${pillCls}`}>{p.status}</span>
              </div>
              <div style={{ fontSize: 11, opacity: 0.75 }}>
                后端: <code>{p.backend}</code>
                {p.durationMs !== undefined ? ` · ${p.durationMs}ms` : ''}
              </div>
              {p.artifacts.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: 14, fontSize: 11 }}>
                  {p.artifacts.map((art) => (
                    <li key={art.filename}>
                      <code>{art.filename}</code>
                      <div className="dsh-ro-mono" style={{ opacity: 0.7 }}>
                        sha256:{art.sha256.slice(0, 12)} {art.signed ? '· 已签名' : ''}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div style={{ fontSize: 11, opacity: 0.6 }}>尚无产物</div>
              )}
              {p.storeUpload ? (
                <div style={{ fontSize: 11 }}>
                  商店: <code>{p.storeUpload.target}</code> ({p.storeUpload.status})
                </div>
              ) : null}
              {p.error ? (
                <div style={{ fontSize: 11, color: '#dc2626' }}>{p.error}</div>
              ) : null}
              {p.enabled && (p.status === 'failed' || run.status === 'paused_on_failure') ? (
                <button
                  type="button"
                  className="dsh-ro-btn"
                  disabled={busy}
                  onClick={() => onRetryPlatform(platform)}
                >
                  仅重试 {PLATFORM_LABELS[platform]}
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}
