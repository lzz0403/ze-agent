/** Register the dedicated contest platform as a native DSH main page. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ContestPlatformIcon } from './ContestPlatformIcon.tsx'
import { ContestPlatformPage } from './ContestPlatformPage.tsx'
import { createContestSource, type ContestPlatformInjected } from './contest-source.ts'
import { createContestFormStore } from './form-store.ts'
import { en, NS, zh, type ContestLocaleKey } from './locales.ts'

const PANEL_ID = 'ze-contest' as MainPanelId

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Dedicated Ze Agent contest platform copy. */
    'ze-contest': ContestLocaleKey
  }
}

/** Required browser services for the native main page and Session navigation. */
export const inject = ['slots', 'locale', 'remote', 'remote.zeCtf', 'uiWorkspace']

/** Mount the native contest page and its sidebar entry. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-ctf: dictionaries')
  const t = ctx.locale.bind(NS)
  const source = createContestSource({
    platforms: () => ctx.remote.zeCtf.listPlatforms(),
    discover: request => ctx.remote.zeCtf.discoverContest(request),
    start: request => ctx.remote.zeCtf.startContest(request),
    read: request => ctx.remote.zeCtf.readContest(request),
    readScheduler: request => ctx.remote.zeCtf.readScheduler(request),
    saveScheduler: request => ctx.remote.zeCtf.saveScheduler(request),
    review: request => ctx.remote.zeCtf.reviewQuestion(request),
  })
  void source.loadPlatforms()
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    store: createContestFormStore(),
    inject: (): ContestPlatformInjected => ({
      ...source,
      openSession: (sessionId) => { ctx.uiWorkspace.openSession(brandString<SessionId>(sessionId)) },
    }),
  }, ContestPlatformPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 15,
    locale: NS,
    label: () => t('panel'),
  }, ContestPlatformIcon))
}
