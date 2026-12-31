import { bindLocale, isChinese, useChinese } from './locale.ts'
import { createElement, type ReactElement } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { CLIENT_PLATFORMS, PLUGIN_ID } from './client.ts';

export const name = 'release-orchestrator-client' as const;
export const inject = ['slots', 'locale'];

interface ClientPluginSlots {
  inject: (slotName: string, factory: () => () => void) => () => void;
  register: (
    options: Record<string, unknown>,
    component: (props: Record<string, unknown>) => ReactElement,
  ) => () => void;
}

interface ClientPluginContext {
  slots: ClientPluginSlots;
}

const PLATFORM_LABELS: Record<(typeof CLIENT_PLATFORMS)[number], string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
};

function ReleaseOrchestratorSettings(): ReactElement {
  const zh = useChinese()
  return createElement('section', {
    'data-plugin': PLUGIN_ID,
    style: { maxWidth: 760, padding: '24px', lineHeight: 1.5 },
  },
  createElement('h2', null, zh ? '多平台发布编排' : 'Multi-Platform Release Orchestrator'),
  createElement('p', null, zh ? '检查发布准备情况，协调五个平台的七阶段发布流程。' : 'Review release readiness and coordinate the seven-stage release workflow across five supported platforms.'),
  createElement('ul', null,
    ...CLIENT_PLATFORMS.map((platform) => createElement('li', { key: platform }, PLATFORM_LABELS[platform])),
  ),
  createElement('p', null, zh ? '提交应用商店和变更生产环境前，均须经过人工审批。' : 'Store submission and production changes remain behind an explicit human approval gate.'),
  );
}

/** Cordis Client plugin entry consumed from the packaged `./client` export. */
export function apply(ctx: Context): void {
  bindLocale(ctx)
  const slots = (ctx as unknown as ClientPluginContext).slots;
  if (!slots) return;
  slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: PLUGIN_ID,
    order: 60,
    label: () => isChinese() ? '发布编排' : 'Release Orchestrator',
  }, ReleaseOrchestratorSettings));
}
