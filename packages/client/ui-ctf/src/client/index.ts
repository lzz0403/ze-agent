/** Register the dedicated contest platform as a native DSH main page. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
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
import type { ZeContestSummary } from '@deepseek-ai/dsh-ctf/client'
import type { Config } from '../index.ts'
import { ContestPlatformIcon } from './ContestPlatformIcon.tsx'
import { ContestPlatformPage } from './ContestPlatformPage.tsx'
import { ContestDetailPage } from './ContestDetailPage.tsx'
import { createContestSource } from './contest-source.ts'
import { createContestCatalog } from './contest-catalog.ts'
import { createContestMonitor } from './contest-monitor.ts'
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
export const inject = ['slots', 'locale', 'remote', 'remote.zeCtf', 'uiWorkspace', 'layout']

/**
 * Mount connection setup and one native page per registered contest workspace.
 * @param ctx - Browser plugin scope owning slots and Host Remote operations.
 * @param config - Optional refresh pacing; absence uses five seconds.
 */
export function apply(ctx: ClientContext, config: SyncedConfig<Config>): void {
  const refreshIntervalMs = (): number => config.refreshIntervalMs.get() ?? 5_000
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-ctf: dictionaries')
  const t = ctx.locale.bind(NS)
  const dependencies = {
    platforms: () => ctx.remote.zeCtf.listPlatforms(),
    discover: (request: Parameters<typeof ctx.remote.zeCtf.discoverContest>[0]) => ctx.remote.zeCtf.discoverContest(request),
    start: (request: Parameters<typeof ctx.remote.zeCtf.startContest>[0]) => ctx.remote.zeCtf.startContest(request),
    read: (request: Parameters<typeof ctx.remote.zeCtf.readContest>[0]) => ctx.remote.zeCtf.readContest(request),
    readScheduler: (request: Parameters<typeof ctx.remote.zeCtf.readScheduler>[0]) => ctx.remote.zeCtf.readScheduler(request),
    saveScheduler: (request: Parameters<typeof ctx.remote.zeCtf.saveScheduler>[0]) => ctx.remote.zeCtf.saveScheduler(request),
    review: (request: Parameters<typeof ctx.remote.zeCtf.reviewQuestion>[0]) => ctx.remote.zeCtf.reviewQuestion(request),
  }
  const openSession = (sessionId: string): void => { ctx.uiWorkspace.openSession(brandString<SessionId>(sessionId)) }
  const pages = new Map<string, { id: MainPanelId; dispose: () => void }>()
  const mount = (contest: ZeContestSummary): MainPanelId => {
    const existing = pages.get(contest.workspace)
    if (existing !== undefined) return existing.id
    const id = brandString<MainPanelId>(`ze-contest:${contest.workspace}`)
    const detail = createContestSource(dependencies)
    const monitor = createContestMonitor(detail, contest.workspace, refreshIntervalMs)
    const disposePage = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: id, locale: NS,
      inject: () => ({
        ...detail, hooks: { contest: monitor.observable }, openSession,
        workspace: contest.workspace, platformName: contest.platformName,
        openPlatforms: () => { ctx.layout.selectPanel(PANEL_ID) },
      }),
    }, ContestDetailPage))
    const disposeNavigation = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id, order: 15 + (pages.size + 1) / 10_000, locale: NS,
      label: () => `${contest.platformName} · ${contest.title}`,
    }, ContestPlatformIcon))
    pages.set(contest.workspace, { id, dispose: () => { monitor.dispose(); disposeNavigation(); disposePage() } })
    return id
  }
  const catalog = createContestCatalog(() => ctx.remote.zeCtf.listContests(), (contest) => { ctx.layout.selectPanel(mount(contest)) })
  ctx.effect(() => catalog.hooks.contests.subscribe(() => {
    for (const contest of catalog.hooks.contests.getSnapshot().contests) mount(contest)
  }), 'ui-ctf: contest navigation')
  ctx.effect(() => () => { catalog.dispose(); for (const page of pages.values()) page.dispose(); pages.clear() }, 'ui-ctf: contest pages')
  const source = createContestSource({ ...dependencies, opened: (dashboard) => {
    const platform = source.hooks.contest.getSnapshot().platforms.find(platform => platform.id === dashboard.platformId)
    const platformName = platform?.name ?? dashboard.platformId
    catalog.retain(dashboard, platformName)
  } })
  void source.loadPlatforms()
  void catalog.loadContests()
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    store: createContestFormStore(),
    inject: () => ({ ...source, ...catalog, hooks: { ...source.hooks, ...catalog.hooks }, openSession }),
  }, ContestPlatformPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 15,
    locale: NS,
    label: () => t('panel'),
  }, ContestPlatformIcon))
}
