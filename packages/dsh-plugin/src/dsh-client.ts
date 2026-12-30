import { createElement, type ReactElement } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { CLIENT_PLATFORMS, PLUGIN_ID } from './client.ts';

export const name = 'release-orchestrator-client' as const;
export const inject = ['slots'];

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
  return createElement('section', {
    'data-plugin': PLUGIN_ID,
    style: { maxWidth: 760, padding: '24px', lineHeight: 1.5 },
  },
  createElement('h2', null, 'Multi-Platform Release Orchestrator'),
  createElement('p', null, 'Review release readiness and coordinate the seven-stage release workflow across five supported platforms.'),
  createElement('ul', null,
    ...CLIENT_PLATFORMS.map((platform) => createElement('li', { key: platform }, PLATFORM_LABELS[platform])),
  ),
  createElement('p', null, 'Store submission and production changes remain behind an explicit human approval gate.'),
  );
}

/** Cordis Client plugin entry consumed from the packaged `./client` export. */
export function apply(ctx: Context): void {
  const slots = (ctx as unknown as ClientPluginContext).slots;
  if (!slots) return;
  slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: PLUGIN_ID,
    order: 60,
    label: () => 'Release Orchestrator',
  }, ReleaseOrchestratorSettings));
}
