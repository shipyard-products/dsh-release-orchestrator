import { useSyncExternalStore } from 'react'

interface HostLocale {
  getLocale(): { active: string }
  subscribe(listener: () => void): () => void
}

let locale: HostLocale | undefined

export function bindLocale(ctx: unknown) {
  locale = (ctx as { locale?: HostLocale }).locale
}

export function isChinese() {
  return /^zh(?:-|$)/i.test(locale?.getLocale().active ?? 'zh')
}

function subscribe(listener: () => void) {
  return locale?.subscribe(listener) ?? (() => {})
}

export function useChinese() {
  return useSyncExternalStore(subscribe, isChinese, isChinese)
}
