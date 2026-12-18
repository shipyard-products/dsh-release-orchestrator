import { createElement, type ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { ReleaseConsoleView } from './components/ReleaseConsoleView.js'
import { ReleaseSettingsPage } from './components/ReleaseSettingsPage.js'
import { RELEASE_ORCHESTRATOR_CSS } from './styles.js'

export * from './components/AcpAgentBar.js'
export * from './components/LogStreamViewer.js'
export * from './components/PlatformMatrixGrid.js'
export * from './components/ReleaseConsoleView.js'
export * from './components/ReleaseSettingsPage.js'
export * from './components/StageTimeline.js'
export * from './transport.js'
export * from './styles.js'
export * from '../types.js'

interface LooseSlots {
  inject(name: string, factory: () => () => void): () => void
  register(
    options: Record<string, unknown>,
    component: (props: Record<string, unknown>) => ReactElement | null,
  ): () => void
}

interface LocaleServiceLike {
  register?(ns: string, lang: string, dict: Record<string, unknown>): () => void
  bind?(ns: string): (key: string) => string
}

const NS = 'release-orchestrator'

const LOCALE_COPY = {
  zh: {
    nav: '多端发版',
    settings: '多端发版编排',
  },
  en: {
    nav: 'Release',
    settings: 'Release Orchestrator',
  },
}

function ReleaseIcon({ size = 16 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2v8m0-8 3 3M8 2 5 5" />
      <rect x="2.5" y="10.5" width="11" height="3.5" rx="1.2" />
    </svg>
  )
}

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  const client = ctx as unknown as {
    slots?: LooseSlots
    locale?: LocaleServiceLike
    get?<T = unknown>(key: string): T | undefined
    effect(fn: () => (() => void) | void, label?: string): void
  }

  if (!client.slots) return

  if (typeof document !== 'undefined') {
    client.effect(() => {
      const styleEl = document.createElement('style')
      styleEl.dataset.plugin = '@ai-workspace-lab/dsh-release-orchestrator'
      styleEl.textContent = RELEASE_ORCHESTRATOR_CSS
      document.head.appendChild(styleEl)
      return () => {
        styleEl.remove()
      }
    }, 'dsh-release-orchestrator: styles')
  }

  const localeService = client.get?.<LocaleServiceLike>('locale') ?? client.locale

  if (localeService?.register) {
    client.effect(
      () => localeService.register?.(NS, 'en', LOCALE_COPY.en),
      'dsh-release-orchestrator: en locale',
    )
    client.effect(
      () => localeService.register?.(NS, 'zh', LOCALE_COPY.zh),
      'dsh-release-orchestrator: zh locale',
    )
  }

  const t = localeService?.bind?.(NS)

  client.slots.inject('main', () =>
    client.slots!.register(
      {
        name: 'main',
        key: 'release-orchestrator',
      },
      () => createElement(ReleaseConsoleView, {}),
    ),
  )

  client.slots.inject('sidebar.panellist', () =>
    client.slots!.register(
      {
        name: 'sidebar.panellist',
        id: 'release-orchestrator',
        order: 35,
        label: () => (t ? t('nav') : '多端发版'),
      },
      ({ size }: { size?: number }) => createElement(ReleaseIcon, { size }),
    ),
  )

  client.slots.inject('settings.section', () =>
    client.slots!.register(
      {
        name: 'settings.section',
        id: 'release-orchestrator',
        order: 45,
        label: () => (t ? t('settings') : '多端发版编排'),
        locale: NS,
      },
      () => createElement(ReleaseSettingsPage, {}),
    ),
  )
}
