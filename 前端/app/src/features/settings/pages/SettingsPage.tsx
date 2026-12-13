import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, DragEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react"
import { useNavigate, useParams, useSearchParams } from "react-router"
import { createPortal } from "react-dom"
import {
  Check,
  Clipboard,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  FileText,
  GripVertical,
  Home,
  PlaySquare,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  Trash2,
  TriangleAlert,
  Upload,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { AppearanceColorPicker } from "@/features/settings/components/AppearanceColorPicker"
import { StorageSettings } from "../components/StorageSettings"
import { DownloadSettings } from "../components/DownloadSettings"
import { SettingsToggle as Toggle } from "../components/SettingsToggle"
import { SourcesSettings } from "../components/SourcesSettings"
import { SettingsDialog } from "../components/SettingsDialog"
import { SettingsLeaveGuard } from "../components/SettingsLeaveGuard"
import { AiSetupGuide } from "../components/AiSetupGuide"
import "../components/ai-settings.css"
import { SettingsNavigation, type SettingsNavId } from "../components/SettingsNavigation"
import { AboutSettings, GeneralSettings, UpdateSettings } from "../components/SystemSettings"
import { SystemSettingsRow, SystemSettingsSection } from "../components/SystemSettingsLayout"
import { toHavenError } from "@/lib/ipc/errors"
import { getHavenClientMode } from "@/lib/ipc/runtime"
import type { AppearanceAssetKindWire, AppearanceAssetWire, ComicSettingsValue, AppearanceSettingsValue, PlaybackSettingsValue, PreferenceComicPatchWire, PreferenceGetResult, PreferenceReadingPatchWire, PreferenceTargetWire, PrivacySettingsValue, ReadingFontFamilyWire, ReadingPatchWire, ReadingSettingsValue, SettingsSectionWire, SettingsValue, ThemeWire, UiFontPresetWire, WallpaperSelection } from "@/lib/ipc/settings-wire"
import type { SettingsFormController } from "@/features/settings/lib/useSettingsForm"
import { useSettingsForm } from "@/features/settings/lib/useSettingsForm"
import { useAiProviderSettings, type AiProviderSettingsController } from "@/features/settings/lib/useAiProviderSettings"
import { INSECURE_ENDPOINT_CODE, LOCALHOST_ALIAS_ENDPOINT_CODE, NO_MODEL_SELECTED, isLocalhostAliasEndpoint } from "@/features/settings/ipc/ai-provider-gateway"
import { useAgentBrokerSettings } from "@/features/settings/lib/useAgentBrokerSettings"
import { useAgentSkills } from "@/features/settings/lib/useAgentSkills"
import { useMcpClientConfig } from "@/features/settings/lib/useMcpClientConfig"
import {
  mcpClientActionLabel,
  mcpClientStateLabel,
  mcpClientStatusNote,
  type McpClientTargetStatusWire,
} from "@/features/settings/ipc/mcp-client-gateway"
import {
  NO_BUILTIN_SKILLS,
  agentSkillActionLabel,
  agentSkillCharsLabel,
  agentSkillIsEffective,
  agentSkillToggleTarget,
  agentSkillStateLabel,
} from "@/features/settings/ipc/agent-skill-gateway"
import {
  AGENT_BROKER_CLIENT_TEMPLATES,
  AGENT_BROKER_TEMPLATE_NOTE,
  buildAgentBrokerMcpTemplate,
  type AgentBrokerClientTemplateId,
} from "@/features/settings/ipc/agent-broker-gateway"
import { settingsGateway } from "@/features/settings/ipc/gateway"
import { appearanceGateway } from "@/features/settings/ipc/appearance-gateway"
import { clearArtworkCache, clearSearchHistory } from "@/features/settings/ipc/privacy-gateway"
import type { AgentBrokerStatusDto } from "@/lib/ipc/generated/wire"
import {
  DENSITY_OPTIONS,
  LAUNCH_PAGE_OPTIONS,
  PLAYBACK_RATE_OPTIONS,
  READING_CUSTOM_APPEARANCE_HINT,
  READING_CUSTOM_BACKGROUND_LABEL,
  READING_CUSTOM_COLOR_DISABLED_HINT,
  READING_CUSTOM_FONT_HINT,
  READING_CUSTOM_FONT_INVALID_HINT,
  READING_CUSTOM_FONT_LABEL,
  READING_CUSTOM_FONT_PLACEHOLDER,
  READING_CUSTOM_TEXT_LABEL,
  READING_FONT_PREVIEW_CLASS,
  READING_FONT_SIZE_OPTIONS,
  READING_LINE_HEIGHT_OPTIONS,
  READING_PAGE_SUBMODE_OPTIONS,
  READING_PAGINATION_MODE_OPTIONS,
  READING_PREVIEW_FULL_MEASURE_PX,
  READING_THEME_OPTIONS,
  READING_WIDTH_OPTIONS,
  SIDEBAR_OPTIONS,
  THEME_OPTIONS,
  INTERFACE_FONT_MODE_DETAILS,
  INTERFACE_FONT_MODE_OPTIONS,
  customFontFamilyCommit,
  customReadingColorInputValue,
  customReadingColorPatch,
  optionLabel,
  optionValue,
  readingFontLabel,
  readingFontPickerOptions,
  readingPageSubMode,
  readingPaginationMode,
  readingPaginationWire,
  readingPreviewFontLabel,
  readingPreviewMeasureRatio,
  readingPreviewPalette,
  readingThemePatch,
  readingThemeSwatch,
  type ReadingPageSubMode,
  type ReadingPaginationMode,
} from "@/features/settings/lib/settingsDisplay"
import {
  READING_CUSTOM_BACKGROUND_FALLBACK,
  READING_CUSTOM_TEXT_FALLBACK,
  resolveCustomFontFamilyCss,
  resolveReadingPresentation,
} from "@/features/reader/lib/reading-settings-mapping"
import {
  publishSettingsRuntimeValue,
  reloadSettingsRuntime,
  useSettingsRuntimeStatus,
} from "@/features/settings/lib/settings-runtime-state"
import {
  describeResolvedInterfaceFont,
  filterFontFamilies,
  filterInterfaceFontAssets,
  fontFamilyPreviewStyle,
  importedFontCssFamily,
  INTERFACE_FONT_PRESET_STACKS,
  resolveInterfaceFont,
} from "@/features/settings/lib/interface-font"
import {
  useInjectedFontFace,
  useInterfaceFontAssets,
  useSystemFontFamilies,
} from "@/features/settings/lib/useInterfaceFonts"
import { interfaceFontGateway } from "@/features/settings/ipc/interface-font-gateway"
import type {
  InterfaceFontAsset,
  InterfaceFontModeWire,
} from "@/lib/ipc/interface-font-wire"
import { controlledResourceUri } from "@/lib/artwork-url"
import type { SettingsFeatureSearchMatch } from "@/features/settings/lib/settings-navigation"
import {
  isSettingsSectionId,
  type SettingsRegistryEntry,
  type SettingsSectionId,
  type FeatureId,
} from "@/features/settings/lib/settings-registry"
import { AiAssistantDialog } from "@/features/settings/components/ai-assistant/AiAssistantDialog"
import { ERROR_REPORT_LEVEL_LABELS } from "@/features/settings/ipc/error-report-gateway"
import { useErrorReport } from "@/features/settings/lib/useErrorReport"
import { useNotice } from "@/app/notice-center/notice-context"
import {
  READING_OVERVIEW_WINDOW_LABEL,
  contentCategoryLabel,
  formatReadingDuration,
  formatReadingStreak,
  hasReadingOverviewData,
  readingOverviewStats,
  type ReadingOverviewState,
} from "@/features/settings/lib/reading-overview"
import { useReadingOverview } from "@/features/settings/lib/useReadingOverview"
import {
  THEME_PRESETS,
  normalizeAppTheme,
  paletteColorInputValue,
  themePresetAppTheme,
  withAccentColor,
  withPaletteRoleColor,
  type PaletteColorRole,
  type ThemePresetId,
} from "@/features/settings/lib/appearance-palette"
import {
  appearanceAssetRequestUri,
  installAppearanceFontPreview,
  requestWallpaperRetry,
  useHomeWallpaperFailure,
  useSystemPreference,
  useWallpaperRetryEpoch,
} from "@/features/settings/lib/appearance-runtime"
import { UI_FONT_PRESETS, uiFontCssStack } from "@/features/settings/lib/appearance-fonts"
import { querySystemFontCatalog, searchSystemFonts, type SystemFontCatalogResult, type SystemFontEntry } from "@/features/settings/lib/system-font-catalog"
import {
  appearanceAssetDeleteBlockedReason,
  appearanceAssetLabel,
  isUsableAppearanceAsset,
  useAppearanceAssets,
  type AppearanceAssetActionResult,
  type AppearanceAssetDeleteSelections,
  type AppearanceAssetLists,
  type AppearanceAssetSelection,
  type AppearanceAssetsController,
} from "@/features/settings/lib/useAppearanceAssets"
import {
  OVERVIEW_MODULES,
  OVERVIEW_MODULE_SIZES,
  overviewModuleLabel,
  overviewModuleSettingsToLayout,
  type OverviewModuleId,
  type OverviewModulePlacement,
  type OverviewModuleSize,
} from "@/features/settings/lib/overview-layout"
import { overviewModuleColumnSpan } from "@/lib/ipc/settings-wire"
import {
  useOverviewLayout,
  type OverviewLayoutController,
} from "@/features/settings/lib/useOverviewLayout"
import {
  overviewLayoutProjection,
  type OverviewLayoutProjection,
} from "@/features/settings/lib/overview-layout-projection"

type SettingsFormSet = {
  general: SettingsFormController
  appearance: SettingsFormController
  playback: SettingsFormController
  reading: SettingsFormController
  comic: SettingsFormController
  downloads: SettingsFormController
  privacy: SettingsFormController
}

type RegisterSettingsSectionReloader = (
  section: SettingsSectionId,
  reload: () => void,
) => () => void


type ResourcePreferenceContext = {
  workId: string | null
  editionId: string
  mediaItemId: string
}

function parseResourcePreferenceContext(searchParams: URLSearchParams): ResourcePreferenceContext | null {
  const editionId = searchParams.get("editionId")?.trim()
  const mediaItemId = searchParams.get("mediaItemId")?.trim()
  if (!editionId || !mediaItemId) return null
  return {
    workId: searchParams.get("workId")?.trim() || null,
    editionId,
    mediaItemId,
  }
}

export function SettingsPage({ protectRouteLeave = false }: { protectRouteLeave?: boolean } = {}) {
  if (getHavenClientMode() === "unavailable") {
    return <SettingsUnavailableState />
  }
  return <SettingsContent protectRouteLeave={protectRouteLeave} />
}

function SettingsUnavailableState() {
  return (
    <div className="flex h-full min-h-0 items-center justify-center bg-[var(--haven-settings-control)] px-6">
      <section
        aria-live="polite"
        className="w-full max-w-[560px] rounded-[20px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] p-8 text-center shadow-[0_20px_60px_rgba(0,0,0,0.06)]"
      >
        <Settings2 className="mx-auto h-10 w-10 text-[var(--haven-settings-muted)]" strokeWidth={1.7} />
        <h1 className="mt-4 text-xl font-semibold text-[var(--haven-settings-foreground)]">设置暂不可用</h1>
        <p className="mt-2 text-sm leading-6 text-[var(--haven-settings-muted-strong)]">
          当前运行环境不支持应用数据访问，请在栖阅桌面应用内打开设置。
        </p>
      </section>
    </div>
  )
}

/**
 * 运行时设置读盘失败时的用户可见提示。
 *
 * AppRoot 会在读盘失败后把外观/启动页投影收敛到契约默认值；这不是一份可以被当成
 * 用户已保存配置的结果，所以设置页必须把「当前使用默认值」和「可以重读」明确说出来。
 * 组件本身只消费状态，不自行触达 IPC；重读仍然通过 settings-runtime-state 的统一入口
 * 让 AppRoot 重跑原来的加载 effect。
 */
export function SettingsRuntimeStatusNotice({
  status,
  onRetry,
}: {
  status: "loading" | "ready" | "degraded"
  onRetry: () => void
}) {
  if (status !== "degraded") return null

  return (
    <div
      role="alert"
      className="mb-[24px] flex w-full items-start gap-[12px] rounded-[14px] border border-[var(--haven-settings-danger-20)] bg-[var(--haven-settings-danger-surface)] px-[16px] py-[13px] text-[var(--haven-settings-foreground)]"
    >
      <TriangleAlert className="mt-[1px] h-[17px] w-[17px] shrink-0 text-[var(--haven-settings-danger)]" strokeWidth={1.8} />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium leading-5">外观配置读取不完整</p>
        <p className="mt-[2px] text-[12px] leading-5 text-[var(--haven-settings-muted-strong)]">
          当前页面使用安全默认值，不会覆盖已保存配置。重新读取后可恢复你的外观设置。
        </p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex shrink-0 items-center gap-[6px] rounded-[9px] border border-[var(--haven-settings-danger-20)] px-[10px] py-[7px] text-[12px] font-medium text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-danger-06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-danger-20)]"
      >
        <RefreshCw className="h-[13px] w-[13px]" strokeWidth={1.8} />
        重新读取
      </button>
    </div>
  )
}

function SettingsContent({ protectRouteLeave }: { protectRouteLeave: boolean }) {
  const navigate = useNavigate()
  const { section: sectionParam } = useParams<{ section?: string }>()
  const [searchParams] = useSearchParams()
  const isLegacySkillsRoute = sectionParam === "skills"
  const [searchDestination, setSearchDestination] = useState<SettingsFeatureSearchMatch | null>(null)
  const contentRef = useRef<HTMLElement>(null)
  // 只有登记表里的分区可导航；未知或已隐藏的分区（sync / 拼错的名字）一律回落到
  // 总览，而不是渲染一块不可用的占位。
  const requestedNavId: SettingsNavId | null = isLegacySkillsRoute
    ? "ai"
    : sectionParam === "overview"
    ? "overview"
    : sectionParam !== undefined && isSettingsSectionId(sectionParam)
      ? sectionParam
      : null
  const activeNavId: SettingsNavId = requestedNavId ?? "overview"
  const activeSection = activeNavId === "overview" ? null : activeNavId
  const [aiSettingsOpen, setAiSettingsOpen] = useState(isLegacySkillsRoute)
  const aiSettingsTitleId = useId()
  /**
   * 面板的三条关闭入口（关闭按钮 / Escape / 点击遮罩）共用的守卫状态。
   *
   * 草稿只活在 `AiSettings` 里、关闭动作由 `SettingsDialog` 发起，所以这里只收两条**事实**
   * 信号，不复制草稿本身——复制一份就等于多出一个会和真实草稿分歧的事实源。
   */
  const [aiSettingsDirty, setAiSettingsDirty] = useState(false)
  const [aiSettingsBusy, setAiSettingsBusy] = useState(false)
  const [aiCloseConfirmOpen, setAiCloseConfirmOpen] = useState(false)
  // AI 工作台与设置面板共享控制器；进入 AI 分区就读取保存的配置。
  const ai = useAiProviderSettings({ enabled: activeSection === "ai" })
  /**
   * 用户**显式**放弃草稿的入口（关闭面板 → 确认放弃）。写入在途时 Hook 会拒绝——放弃
   * 不能假装取消一次还没有结论的写入。页面不另存一份草稿或第二个控制器。
   */
  const discardAiDraftIntent = ai.discardDraftIntent
  /**
   * 草稿**属主被销毁**的入口（切走分区 / 路由离开 / 面板卸载）。
   *
   * 面板可以随分区 / 路由消失，而控制器活在页面之上：不作废的话，失败保存的重放请求会
   * 活过它写的那份草稿，被下一次打开面板的「重试」重放。销毁不是用户的取消动作——浏览器
   * 历史不会等关闭守卫——所以写入在途时**也**作废（写入照旧走完，迟到的失败只是不再带回
   * 一份可重放的输入）。
   */
  const disposeAiDraftOwner = ai.disposeDraftOwner
  const abandonAiDraft = useCallback(() => { disposeAiDraftOwner() }, [disposeAiDraftOwner])
  const handleAiDirtyChange = useCallback((dirty: boolean) => { setAiSettingsDirty(dirty) }, [])
  const handleAiBusyChange = useCallback((busy: boolean) => { setAiSettingsBusy(busy) }, [])
  /**
   * 关闭面板：唯一一处真正把它关掉的地方，顺带把守卫状态复位，避免下次打开带着旧事实。
   *
   * 关闭会销毁持有草稿的 `AiSettings`，因此它也是一条**草稿作废**边界：
   * "保存失败 → 关闭 → 确认放弃 → 重新打开 → 重试"不能把已销毁的草稿写回本机。
   * 写入在途时 `discardDraftIntent` 会拒绝，这里就不再关闭（那一次写入还没有结论）。
   */
  const closeAiSettings = useCallback(() => {
    if (!discardAiDraftIntent()) return
    setAiCloseConfirmOpen(false)
    setAiSettingsDirty(false)
    setAiSettingsBusy(false)
    setAiSettingsOpen(false)
    setSearchDestination(null)
  }, [discardAiDraftIntent])
  /** 在途写入一律不关（那次写入的结果只挂在即将消失的界面上）；有未保存输入先确认。 */
  const requestCloseAiSettings = useCallback(() => {
    if (aiSettingsBusy) return
    if (!aiSettingsDirty) {
      closeAiSettings()
      return
    }
    setAiCloseConfirmOpen(true)
  }, [aiSettingsBusy, aiSettingsDirty, closeAiSettings])
  const openAiSettings = useCallback(() => {
    setAiCloseConfirmOpen(false)
    setAiSettingsOpen(true)
  }, [])
  /** 确认框挂起期间面板没被冻结：草稿被保存或放弃后，"还有未保存的配置"就不再成立。 */
  useEffect(() => {
    if (aiCloseConfirmOpen && !aiSettingsDirty) setAiCloseConfirmOpen(false)
  }, [aiCloseConfirmOpen, aiSettingsDirty])
  const aiSelection = useMemo<AiProviderSelection>(() => ({
    controller: ai,
    onOpenSettings: () => { setSearchDestination(null); openAiSettings() },
  }), [ai, openAiSettings])

  const aiProfileId = aiSelection.controller.selectedProfile?.profileId ?? null

  // 没有表单控制器的分区（「智能功能」/「内置技能」）把自己的重读入口登记在这里，
  // 「重新加载配置」按当前分区转调，页面不需要知道具体 hook。
  const sectionReloaders = useRef(new Map<SettingsSectionId, Set<() => void>>())
  const registerSectionReloader = useCallback<RegisterSettingsSectionReloader>((section, reload) => {
    const reloaders = sectionReloaders.current.get(section) ?? new Set<() => void>()
    reloaders.add(reload)
    sectionReloaders.current.set(section, reloaders)
    return () => {
      reloaders.delete(reload)
      if (reloaders.size === 0) sectionReloaders.current.delete(section)
    }
  }, [])

  const resourceQuery = searchParams.toString()
  const resourceContext = useMemo(() => parseResourcePreferenceContext(new URLSearchParams(resourceQuery)), [resourceQuery])

  // Each settings section is a separate destination. Do not carry a long
  // section's scroll offset into the next section; search targeting below may
  // still scroll to its specific feature in the same navigation.
  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    if (typeof content.scrollTo === "function") content.scrollTo({ top: 0, behavior: "auto" })
    else content.scrollTop = 0
  }, [activeNavId])

  useLayoutEffect(() => {
    if (!searchDestination || activeNavId !== (searchDestination.navId ?? searchDestination.section)) return
    const inAiSettings = searchDestination.section === "ai" && searchDestination.featureId !== "ai.recommendation"
    // 模态表单负责自己的初始焦点，避免父子生命周期互相覆盖。
    if (inAiSettings) return
    const scope = contentRef.current
    if (!scope) return
    const target = scope.querySelector<HTMLElement>(`[data-settings-features~="${searchDestination.featureId}"]`)
      ?? scope.querySelector<HTMLElement>("h2") ?? scope
    target.tabIndex = -1
    target.focus({ preventScroll: true })
    target.scrollIntoView?.({ block: "center", behavior: "auto" })
    setSearchDestination(null)
  }, [activeNavId, searchDestination])

  const { push } = useNotice()
  const showNotice = useCallback((message: string) => {
    push({ kind: "info", title: "设置", message, dedupeKey: `settings:${message}` })
  }, [push])

  const onFormSaved = (changed: boolean, value: SettingsValue) => {
    // App Shell 只接收已成功写入 Rust Settings 的短生命周期投影；不建立第二事实源。
    publishSettingsRuntimeValue(value)
    if (changed) showNotice("已保存")
  }

  // 已接入分区表单（General / Appearance / Playback / Privacy；FE-SETTINGS-001）。
  // changed=true 才提示"已保存"；changed=false（幂等）静默收敛，不制造假保存状态。
  const generalForm = useSettingsForm("general", settingsGateway, onFormSaved)
  const appearanceForm = useSettingsForm("appearance", settingsGateway, onFormSaved)
  const playbackForm = useSettingsForm("playback", settingsGateway, onFormSaved)
  const readingForm = useSettingsForm("reading", settingsGateway, onFormSaved)
  const comicForm = useSettingsForm("comic", settingsGateway, onFormSaved)
  const downloadsForm = useSettingsForm("downloads", settingsGateway, onFormSaved)
  const privacyForm = useSettingsForm("privacy", settingsGateway, onFormSaved)
  const forms = { general: generalForm, appearance: appearanceForm, playback: playbackForm, reading: readingForm, comic: comicForm, downloads: downloadsForm, privacy: privacyForm }
  // Only these explicit CAS forms belong to the route guard. AI, layout,
  // assets and immediate operations retain their existing ownership.
  const ordinaryForms = Object.values(forms)
  /**
   * 栖伴成功写入后的失效通知：只按分区名回源读取 authoritative 快照，
   * 不把回执里的 before/after 当成已保存值写进表单。保留本地草稿：Hook 会用
   * `buildSettingsPatch(oldSaved, oldDraft)` 只重放用户自己改过的字段。
   */
  const applyExternalSettingsSections = useCallback((sections: readonly SettingsSectionWire[]) => {
    const bySection: Record<SettingsSectionWire, SettingsFormController> = {
      general: generalForm,
      appearance: appearanceForm,
      playback: playbackForm,
      reading: readingForm,
      comic: comicForm,
      downloads: downloadsForm,
      privacy: privacyForm,
    }
    for (const section of sections) bySection[section].reload({ preserveDraft: true })
  }, [generalForm, appearanceForm, playbackForm, readingForm, comicForm, downloadsForm, privacyForm])
  // 阅读总览：真实聚合（7 天窗口 + 当前环境的显式 UTC 偏移）。loading / empty / ready /
  // error 四态都由后端事实决定，页面不再持有一份手写的统计。
  const readingOverview = useReadingOverview()
  const readingOverviewState: ReadingOverviewState = readingOverview.state
  // 总览布局只读一次、只持有一个 revision：总览渲染器与外观分区里的布局编辑器共用同一份
  // 状态，因此「编辑器保存后总览立刻按新排列渲染」是同一次读取的结果，而不是两个各自
  // 缓存的副本。两个独立 hook 实例会让编辑器拿着过期 revision 去保存。
  const overviewLayout = useOverviewLayout(appearanceGateway, showNotice)
  const overviewLayoutState = overviewLayout.state
  // 外观资产列表保持页面级状态，分区切换不会丢掉导入 / 删除的异步结果。
  const appearanceAssets = useAppearanceAssets(
    appearanceAssetSelection(appearanceForm),
    appearanceGateway,
    activeNavId === "appearance",
  )
  const runtimeStatus = useSettingsRuntimeStatus()

  useEffect(() => {
    if (isLegacySkillsRoute) setAiSettingsOpen(true)
  }, [isLegacySkillsRoute])

  const selectSection = (section: SettingsNavId) => {
    if (section === "sync") return
    if (section !== "overview" && !isSettingsSectionId(section)) return
    setSearchDestination(null)
    // 切走 AI 分区会卸载面板（及它的草稿），控制器却留在页面上：失败重放必须一起作废。
    // 只作废，不关闭任何东西——切走时面板本来就会消失。
    if (section === "ai") {
      abandonAiDraft()
      setAiSettingsOpen(false)
    }
    navigate(`/settings/${section}`, { replace: true })
  }

  return (
    <div className="settings-page h-full min-h-0 overflow-hidden bg-[var(--haven-settings-background)] text-[var(--haven-settings-foreground)]">
      <div className="mx-auto h-full min-h-0 w-full overflow-hidden px-0 pb-0 pt-0">
        <div className="settings-layout h-full min-h-0 overflow-hidden rounded-[24px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-background)] shadow-none">
          <SettingsNavigation activeId={activeNavId} onSelectSection={selectSection} onSelectFeature={(match) => {
            selectSection(match.navId ?? match.section)
            setSearchDestination(match)
            if (match.section === "ai") {
              if (match.featureId === "ai.recommendation") setAiSettingsOpen(false)
              else openAiSettings()
            }
          }} />

          <section ref={contentRef} className="settings-scrollbar-hidden min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--haven-settings-background)] p-[24px] pb-[112px] sm:p-[32px] sm:pb-[112px] lg:px-[52px] lg:pb-[112px] lg:pt-[24px]">
            <div className="mx-auto w-full max-w-[1240px]">
              <SettingsRuntimeStatusNotice status={runtimeStatus} onRetry={reloadSettingsRuntime} />
            </div>
            <div className={cn("mx-auto w-full", activeSection === "ai" ? "max-w-[1108px]" : activeSection ? "max-w-[1052px]" : "max-w-[1080px]")}>
              <div className={cn("relative min-w-0 w-full space-y-6", activeSection === "ai" && "min-h-0")} data-settings-features={activeSection === "ai" ? "ai.recommendation" : undefined} tabIndex={activeSection === "ai" ? -1 : undefined}>
                {activeNavId === "overview"
                  ? <SettingsOverview
                      state={readingOverviewState}
                      forms={forms}
                      layout={overviewLayoutProjection(overviewLayoutState)}
                      onSelectSection={selectSection}
                      onRetryOverview={readingOverview.reload}
                      onRetryLayout={overviewLayout.reload}
                    />
                  : activeSection === "ai"
                    ? <>
                      {ai.state.loadError && <div role="alert" className="rounded-2xl border border-[var(--haven-settings-border)] px-4 py-3 text-sm">
                        <span>{ai.state.loadError.message}</span>
                        <button type="button" onClick={() => { void ai.reload() }} className="ml-3 font-semibold text-[var(--haven-settings-primary)]">重新读取</button>
                      </div>}
                      <AiAssistantDialog
                        open
                        embedded
                        onOpenChange={() => undefined}
                        onOpenSettings={aiSelection.onOpenSettings}
                        profileId={ai.state.loadError ? null : aiProfileId}
                        providerLoading={ai.state.loading || ai.state.loadError !== null}
                        providerSummary={ai.state.loadError || !ai.selectedProfile
                          ? null
                          : !ai.selectedProfile.enabled
                            ? `${ai.selectedProfile.displayName} · 已停用`
                            : ai.selectedProfile.selectedModelId
                              ? `${ai.selectedProfile.displayName} · ${ai.selectedProfile.selectedModelId}`
                              : `${ai.selectedProfile.displayName} · 未选默认模型`}
                        providerReady={Boolean(
                          !ai.state.loadError
                          && ai.selectedProfile?.enabled
                          && ai.selectedProfile?.selectedModelId,
                        )}
                        onSettingsApplied={applyExternalSettingsSections}
                      />
                    </>
                    : activeSection && renderSettingsSection(
                      activeSection,
                      forms,
                      showNotice,
                      resourceContext,
                      overviewLayout,
                      appearanceAssets,
                    )}
                {activeSection === "ai" && aiSettingsOpen && (
                  <SettingsDialog
                    title="AI 设置"
                    titleId={aiSettingsTitleId}
                    description="管理模型服务、外部 Agent / MCP 接入与本机 Skills。"
                    initialFocusSelector={searchDestination?.section === "ai" ? `[data-settings-features~="${searchDestination.featureId}"]` : undefined}
                    closeLabel="关闭 AI 设置"
                    busy={aiSettingsBusy || aiCloseConfirmOpen}
                    onClose={requestCloseAiSettings}
                  >
                      {aiCloseConfirmOpen && (
                        <AiSettingsDraftCloseConfirm
                          busy={aiSettingsBusy}
                          onKeepEditing={() => setAiCloseConfirmOpen(false)}
                          onDiscard={closeAiSettings}
                        />
                      )}
                      <div className="ai-settings-layout">
                        <AiSettings
                          aiSelection={aiSelection}
                          showNotice={showNotice}
                          registerReloader={registerSectionReloader}
                          onDirtyChange={handleAiDirtyChange}
                          onBusyChange={handleAiBusyChange}
                        />
                        <SkillsSettings showNotice={showNotice} registerReloader={registerSectionReloader} />
                      </div>
                  </SettingsDialog>
                )}
              </div>
            </div>
          </section>
        </div>
      </div>
      {protectRouteLeave && <SettingsLeaveGuard
        dirty={ordinaryForms.some((form) => form.isDirty && !form.isSaving)}
        saving={ordinaryForms.some((form) => form.isSaving)}
      />}
    </div>
  )
}

type ReadingOverviewMetric = {
  label: string
  value: string
  foot: string
  dark?: boolean
}

/**
 * 总览错误态的固定文案。
 *
 * 「读不到」与「没有记录」是两种不同的事实：前者可以说清是读取失败、并给出重试，
 * 后者才能说「暂无本机阅读记录」。错误态绝不能借用空态那句话——那会把一次失败的
 * 读取伪装成一份「你确实什么都没读」的结论。
 */
const OVERVIEW_UNAVAILABLE_VALUE = "不可用"
const OVERVIEW_ERROR_TITLE = "统计暂时不可用"
const OVERVIEW_ERROR_HINT = "读取失败，请重试。"

/** A current preference needs a same-section saved snapshot, not the form's draft or default fallback. */
function overviewSavedPreference(form: SettingsFormController, label: (saved: SettingsValue) => string | null): string {
  const { state } = form
  if (state.status === "loading") return "正在读取…"
  return ("saved" in state ? label(state.saved) : null) ?? "未能读取"
}

/**
 * 总览渲染器：页头 + 按**已保存布局**排列的模块。
 *
 * 页头（标题与统计范围）与阅读统计错误横幅**不是**可管理的模块，因此不参与布局：它们
 * 是页面的身份与失败事实，做成可隐藏的模块等于允许用户把一次读取失败藏起来。
 *
 * 模块排列来自 `layout`（见 [`overviewLayoutProjection`]）：`order` 决定 DOM 顺序，
 * **存储里的 `row` / `column` 决定它在三列网格里的起始格**，档位决定它占几列。位置不再由
 * CSS 自动猜（旧实现是写死的四段，坐标只挂在 data 属性上、不参与任何摆放），但也不接受
 * 任意坐标——见 `overview-layout.ts` 对「确定性网格摆放」的说明。
 * 三列网格只在 `xl` 分列，坐标因此也只在 `xl` 生效（见 index.css 的
 * `.haven-overview-module-positioned`）；窄屏保持自然单列流。
 * 导出是为了让状态语义（loading / empty / ready / error）能被直接挂载断言。
 */
export function SettingsOverview({ state, forms, layout, onSelectSection, onRetryOverview, onRetryLayout }: { state: ReadingOverviewState; forms: SettingsFormSet; layout: OverviewLayoutProjection; onSelectSection: (section: SettingsNavId) => void; onRetryOverview: () => void; onRetryLayout: () => void }) {
  const stats = readingOverviewStats(state)
  const hasData = state.status === "ready" && hasReadingOverviewData(stats)
  const isLoading = state.status === "loading"
  const isError = state.status === "error"
  const preferences = [
    { label: "当前主题", value: overviewSavedPreference(forms.appearance, (saved) =>
      saved.section === "appearance" ? optionLabel(THEME_OPTIONS, saved.theme) : null), section: "appearance" as const },
    { label: "阅读字体", value: overviewSavedPreference(forms.reading, (saved) =>
      saved.section === "reading" ? readingFontLabel(saved.fontFamily) : null), section: "reading" as const },
    { label: "启动页", value: overviewSavedPreference(forms.general, (saved) =>
      saved.section === "general" ? optionLabel(LAUNCH_PAGE_OPTIONS, saved.launchPage) : null), section: "general" as const },
    { label: "默认播放倍速", value: overviewSavedPreference(forms.playback, (saved) =>
      saved.section === "playback" ? optionLabel(PLAYBACK_RATE_OPTIONS, saved.defaultPlaybackRate) : null), section: "playback" as const },
  ]
  // 四种状态各自的取值/脚注：loading 说在读、error 说读不到、ready 有数据才下结论、
  // empty 才是真正的「暂无记录」。
  const metricValue = (ready: string) =>
    isLoading ? "…" : isError ? OVERVIEW_UNAVAILABLE_VALUE : ready
  const metricFoot = (ready: string) =>
    isLoading ? "正在读取" : isError ? OVERVIEW_ERROR_TITLE : hasData ? ready : "暂无本机阅读记录"
  const metrics: ReadingOverviewMetric[] = [
    {
      label: "首选类型",
      value: metricValue(contentCategoryLabel(stats.summary.preferredType)),
      foot: metricFoot("按阅读时长计算"),
    },
    {
      label: "最长连续",
      value: metricValue(formatReadingStreak(stats.summary.longestStreakDays)),
      foot: metricFoot("连续活跃阅读日"),
    },
    {
      label: "日均时长",
      value: metricValue(formatReadingDuration(stats.summary.averageDailyMinutes)),
      foot: metricFoot(`按${READING_OVERVIEW_WINDOW_LABEL}计算`),
    },
    {
      // 后端算的是「窗口末尾最近 7 个本地日」，不是自然周：跨周也照样取满 7 天。
      // 因此标签与脚注都只能说「最近 7 天」，说「本周」等于给用户一个后端从没算过的范围。
      label: READING_OVERVIEW_WINDOW_LABEL,
      value: metricValue(formatReadingDuration(stats.summary.recentSevenDayMinutes)),
      foot: metricFoot(`本地时间 · ${READING_OVERVIEW_WINDOW_LABEL}`),
      dark: true,
    },
  ]
  const rangeLabel = state.status === "empty" || state.status === "ready"
    ? `${stats.range.startLocalDate} 至 ${stats.range.endLocalDate}`
    : READING_OVERVIEW_WINDOW_LABEL
  const moduleContext: OverviewModuleContext = { state, preferences, metrics, onSelectSection }

  return (
    <div className="w-full max-w-[1044px] space-y-[34px] pb-[24px]" data-settings-features="reading.overview" tabIndex={-1}>
      <header className="flex items-start justify-between gap-6">
        <div>
          <p className="text-[11px] font-normal tracking-[0.1em] text-[var(--haven-settings-muted-subtle)]">READING OVERVIEW / PERSONAL SIGNAL</p>
          <h2 className="mt-[8px] text-[31px] font-bold leading-[1.12] tracking-[-0.025em] text-[var(--haven-settings-foreground)]">总览</h2>
          <p className="mt-[10px] max-w-[720px] text-[15px] leading-6 text-[var(--haven-settings-muted-subtle)]">先看你花了多少时间，再看你把时间交给了什么。</p>
        </div>
        <div className="shrink-0 pt-[18px] text-right">
          <div className="flex h-[25px] w-[164px] items-center justify-center rounded-full border border-[var(--haven-settings-border)] text-[10px] text-[var(--haven-settings-muted-subtle)]">{READING_OVERVIEW_WINDOW_LABEL}</div>
          <p className="mt-[13px] text-[10px] text-[var(--haven-settings-muted-subtle)]">{state.status === "empty" || state.status === "ready" ? `${stats.range.timezone} · ${rangeLabel}` : "统计范围 · 本机阅读记录"}</p>
        </div>
      </header>

      {state.status === "error" && (
        <div role="alert" className="flex items-center justify-between gap-4 rounded-[14px] border border-[var(--haven-settings-danger-20)] bg-[var(--haven-settings-danger-surface)] px-[16px] py-[12px] text-[12px] text-[var(--haven-settings-danger)]">
          <span>阅读统计暂时不可用：{state.message}</span>
          <button type="button" onClick={onRetryOverview} className="shrink-0 rounded-full border border-[var(--haven-settings-danger-20)] px-[10px] py-[4px] text-[11px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-card-hover)]">重试</button>
        </div>
      )}

      {/* 布局读不到时绝不能装作「这就是你保存的排列」：横幅说明当前显示的是默认布局，
          并给出重新读取的入口。这与 stats 的错误态是两件独立的事（一个读不到统计，
          一个读不到排列），所以各自有自己的横幅。 */}
      {layout.status === "error" && (
        <div role="alert" className="flex items-center justify-between gap-4 rounded-[14px] border border-[var(--haven-settings-danger-20)] bg-[var(--haven-settings-danger-surface)] px-[16px] py-[12px] text-[12px] text-[var(--haven-settings-danger)]">
          <span>总览布局暂时不可用：{layout.message} 以下按默认布局显示，不会覆盖你保存过的排列。</span>
          <button type="button" onClick={onRetryLayout} className="shrink-0 rounded-full border border-[var(--haven-settings-danger-20)] px-[10px] py-[4px] text-[11px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-card-hover)]">重新读取布局</button>
        </div>
      )}

      {layout.status === "ready" && layout.stale && (
        <p role="status" className="rounded-[14px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-[16px] py-[10px] text-[11px] leading-5 text-[var(--haven-settings-muted-strong)]">
          总览布局可能已被其他窗口更新；以下按最近一次读取到的排列显示。
        </p>
      )}

      {layout.status === "loading" ? (
        <p role="status" className="text-[12px] text-[var(--haven-settings-muted)]">正在读取总览布局…</p>
      ) : layout.placements.length === 0 ? (
        <div className="rounded-[22px] border border-dashed border-[var(--haven-settings-border)] px-[20px] py-[28px] text-center">
          <p className="text-[14px] font-semibold text-[var(--haven-settings-foreground)]">已隐藏全部总览模块</p>
          <p className="mt-[6px] text-[12px] leading-5 text-[var(--haven-settings-muted)]">
            这是你保存过的排列，不是读取失败。可在「外观 › 总览布局」里重新打开需要的模块，页头与统计范围始终保留。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-x-[16px] gap-y-[34px] xl:grid-cols-3" aria-label="总览模块">
          {layout.placements.map((placement) => (
            <div
              key={placement.module}
              data-overview-module={placement.module}
              data-overview-module-size={placement.size}
              data-overview-module-row={placement.row}
              data-overview-module-column={placement.column}
              style={{
                "--haven-overview-module-row": placement.row + 1,
                "--haven-overview-module-column": placement.column + 1,
              } as OverviewModulePositionStyle}
              className={cn("haven-overview-module-positioned min-w-0", OVERVIEW_MODULE_SPAN_CLASS[placement.size])}
            >
              {renderOverviewModule(placement, moduleContext)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** 档位 → 模块在外层三列网格里占几列（与 Rust `OverviewModuleSize::column_span` 同源）。 */
const OVERVIEW_MODULE_SPAN_CLASS: Record<OverviewModuleSize, string> = {
  small: "xl:col-span-1",
  medium: "xl:col-span-2",
  large: "xl:col-span-3",
}

/**
 * 摆放坐标以 CSS 自定义属性交给 index.css 里的 `xl` 媒体查询（`.haven-overview-module-positioned`）。
 *
 * 为什么不是内联的 `gridRow` / `gridColumn`：三列网格只在 `xl` 生效，窄屏是自然单列流，
 * 而内联样式没有断点，因此坐标交给自定义属性，断点由 CSS 控制。
 *
 * 取值是 **1 基**的网格线编号：存储里的 `row` / `column` 是 0 基的起始格。
 */
type OverviewModulePositionStyle = CSSProperties & {
  "--haven-overview-module-row": number
  "--haven-overview-module-column": number
}

/**
 * 模块**内部**的卡片网格。
 *
 * 必须跟着档位走：把「当前偏好」放进 1/3 宽的格子里却仍然排四列，卡片会被挤成一条
 * 无法阅读的窄条。基准列数沿用升级前的那一套（偏好从 `sm` 起两列、指标从 `md` 起两列），
 * 只在 `xl`——也就是外层网格真正分列的那一档——按档位覆盖。
 */
const OVERVIEW_MODULE_INNER_COLUMNS: Record<OverviewModuleSize, string> = {
  small: "xl:grid-cols-1",
  medium: "xl:grid-cols-2",
  large: "xl:grid-cols-4",
}

type OverviewModuleContext = {
  state: ReadingOverviewState
  preferences: Array<{ label: string; value: string; section: SettingsNavId }>
  metrics: ReadingOverviewMetric[]
  onSelectSection: (section: SettingsNavId) => void
}

/**
 * 一个总览模块的实际渲染。
 *
 * 每个分支都是升级前那一段真实内容原样搬进来（同一批卡片、同一批图表组件），因此
 * 「模块化」没有改变任何一块的内容或空/错态语义，只改变了它们的位置与宽度。
 *
 * `default` 分支在类型上不可达：`OverviewModuleId` 是闭合联合，而落到这里的未知 ID 早已
 * 被 `layoutToOverviewModulePlacements` 丢掉。这里返回 null 不是「静默回落」，而是让闭合
 * 联合新增成员时能在类型检查里暴露出来。
 */
function renderOverviewModule(
  placement: OverviewModulePlacement,
  context: OverviewModuleContext,
): ReactNode {
  switch (placement.module) {
    case "preferences":
      return (
        <section className={cn("grid gap-[14px] sm:grid-cols-2", OVERVIEW_MODULE_INNER_COLUMNS[placement.size])} aria-label="当前偏好">
          {context.preferences.map((preference) => (
            <button
              key={preference.label}
              type="button"
              onClick={() => context.onSelectSection(preference.section)}
              className="group min-h-[112px] rounded-[22px] bg-[var(--haven-settings-card)] p-[20px] text-left transition-colors hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]"
            >
              <div className="flex items-center justify-between gap-3">
                <p className="text-[11px] text-[var(--haven-settings-muted-subtle)]">{preference.label}</p>
                <ChevronRight className="h-[14px] w-[14px] text-[var(--haven-settings-muted-faint)] transition-transform group-hover:translate-x-0.5" strokeWidth={1.8} aria-hidden="true" />
              </div>
              <p className="mt-[15px] truncate text-[19px] font-semibold leading-none tracking-[-0.03em] text-[var(--haven-settings-foreground)]">{preference.value}</p>
              <p className="mt-[13px] text-[10px] text-[var(--haven-settings-muted-faint)]">前往设置</p>
            </button>
          ))}
        </section>
      )
    case "metrics":
      return (
        <section className={cn("grid gap-[14px] md:grid-cols-2", OVERVIEW_MODULE_INNER_COLUMNS[placement.size])} aria-label="阅读指标">
          {context.metrics.map((metric) => <ReadingOverviewMetricCard key={metric.label} metric={metric} />)}
        </section>
      )
    case "reading-minutes":
      return <ReadingMinutesChart state={context.state} />
    case "type-share":
      return <ReadingTypeShareChart state={context.state} />
    case "reading-heatmap":
      return <ReadingHeatmap state={context.state} />
    default:
      return null
  }
}

function ReadingOverviewMetricCard({ metric }: { metric: ReadingOverviewMetric }) {
  return (
    <article className={cn("min-h-[138px] rounded-[22px] p-[23px]", metric.dark ? "bg-[var(--haven-settings-strong-surface)] text-[var(--haven-settings-strong-foreground)]" : "bg-[var(--haven-settings-card)] text-[var(--haven-settings-foreground)]")}>
      <div className="flex items-center justify-between gap-3">
        <p className={cn("text-[11px]", metric.dark ? "text-[var(--haven-settings-strong-foreground)]/75" : "text-[var(--haven-settings-muted-subtle)]")}>{metric.label}</p>
        <span className={cn("h-[8px] w-[8px] rounded-full", metric.dark ? "bg-[var(--haven-settings-strong-foreground)]" : "bg-[var(--haven-settings-strong-surface)]")} aria-hidden="true" />
      </div>
      <p className={cn("mt-[12px] text-[28px] font-bold leading-none tracking-[-0.04em]", metric.dark ? "text-[var(--haven-settings-strong-foreground)]" : "text-[var(--haven-settings-foreground)]")}>{metric.value}</p>
      <div className={cn("mt-[19px] border-t pt-[11px] text-[10px]", metric.dark ? "border-[var(--haven-settings-strong-foreground)]/30 text-[var(--haven-settings-strong-foreground)]/75" : "border-[var(--haven-settings-border)] text-[var(--haven-settings-muted-subtle)]")}>{metric.foot}</div>
    </article>
  )
}

const OVERVIEW_CHART_SHELL = "flex h-full min-h-[328px] min-w-0 flex-col rounded-[22px] bg-[var(--haven-settings-card)] p-[24px]"
const OVERVIEW_CHART_FOOTER = "mt-[14px] pt-[2px] text-[10px] leading-5 text-[var(--haven-settings-muted-faint)]"

function ReadingMinutesChart({ state }: { state: ReadingOverviewState }) {
  const items = readingOverviewStats(state).dailyMinutes
  const hasData = items.some((item) => item.minutes > 0)
  const maxMinutes = Math.max(...items.map((item) => item.minutes), 1)

  return (
    <section className={OVERVIEW_CHART_SHELL} aria-label="过去七天阅读时长">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-[18px] font-bold tracking-[-0.025em] text-[var(--haven-settings-foreground)]">每日阅读时长</h3>
          <p className="mt-[5px] text-[11px] text-[var(--haven-settings-muted-subtle)]">过去 7 天 · 阅读时长</p>
        </div>
        <span className="shrink-0 pt-[3px] text-[10px] text-[var(--haven-settings-muted-subtle)]">阅读分钟</span>
      </div>
      <div className="mt-[20px] flex min-h-[166px] flex-1 items-center justify-center border-t border-b border-[var(--haven-settings-border)]">
        {state.status === "loading" ? (
          <p className="text-[12px] text-[var(--haven-settings-muted-subtle)]" aria-live="polite">正在读取阅读数据…</p>
        ) : state.status === "error" ? (
          <div className="text-center" role="status">
            <p className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">{OVERVIEW_ERROR_TITLE}</p>
            <p className="mt-[6px] text-[10px] text-[var(--haven-settings-muted-faint)]">{OVERVIEW_ERROR_HINT}</p>
          </div>
        ) : hasData ? (
          <div className="flex h-[166px] w-full items-end justify-between gap-2 px-[8px] pb-[18px] pt-[18px]">
            {items.map((item) => (
              <div key={item.localDate} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-[8px]">
                <span className="text-[9px] text-[var(--haven-settings-muted-subtle)]">{item.minutes > 0 ? `${Math.round(item.minutes)}M` : ""}</span>
                <div className="flex h-[106px] w-full items-end justify-center">
                  <div
                    className="w-full max-w-[38px] rounded-t-[8px] bg-[var(--haven-settings-muted-strong)] transition-[height] duration-300"
                    style={{ height: `${item.minutes > 0 ? Math.max(8, (item.minutes / maxMinutes) * 100) : 3}%` }}
                    aria-label={`${item.label} ${Math.round(item.minutes)} 分钟`}
                  />
                </div>
                <span className="text-[9px] text-[var(--haven-settings-muted-subtle)]">{item.label}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-center">
            <p className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">暂无阅读数据</p>
            <p className="mt-[6px] text-[10px] text-[var(--haven-settings-muted-faint)]">开始阅读后，这里会显示最近 7 天的阅读时长。</p>
          </div>
        )}
      </div>
      <p className={OVERVIEW_CHART_FOOTER}>来源 · 本机阅读记录</p>
    </section>
  )
}

function ReadingTypeShareChart({ state }: { state: ReadingOverviewState }) {
  const shares = readingOverviewStats(state).typeShares.filter((item) => item.minutes > 0)
  const hasData = shares.length > 0
  // 「读不到」时圆环与图例都必须说读取失败：把它们显示成「无 / 暂无数据」等于替用户
  // 断言「这段时间没有阅读」，而那正是错误态无从知道的事。
  const isError = state.status === "error"
  const totalMinutes = shares.reduce((total, item) => total + item.minutes, 0)
  const colors = [
    "var(--haven-settings-strong-surface)",
    "var(--haven-settings-muted-strong)",
    "var(--haven-settings-muted)",
    "var(--haven-settings-muted-faint)",
  ]
  let angle = 0
  const gradient = shares.map((share, index) => {
    const start = angle
    angle += (share.minutes / Math.max(totalMinutes, 1)) * 360
    return `${colors[index % colors.length]} ${start}deg ${angle}deg`
  }).join(", ")

  return (
    <section className={OVERVIEW_CHART_SHELL} aria-label="作品类型占比">
      <h3 className="text-[18px] font-bold tracking-[-0.025em] text-[var(--haven-settings-foreground)]">作品类型分布</h3>
      <p className="mt-[5px] text-[11px] text-[var(--haven-settings-muted-subtle)]">按阅读时长计算</p>
      <div className="mt-[20px] flex min-h-[166px] flex-1 flex-wrap items-center justify-center gap-[18px] py-[10px]">
        <div className="relative h-[144px] w-[144px] shrink-0 rounded-full" style={{ background: hasData ? `conic-gradient(${gradient})` : "var(--haven-settings-control)" }}>
          <div className="absolute inset-[27px] flex flex-col items-center justify-center rounded-full bg-[var(--haven-settings-card)]">
            <span className="text-[22px] font-bold leading-none tracking-[-0.04em] text-[var(--haven-settings-muted-strong)]">{hasData ? `${Math.round(shares[0]?.percentage ?? 0)}%` : isError ? "—" : "无"}</span>
            <span className="mt-[5px] text-[10px] text-[var(--haven-settings-muted-subtle)]">{hasData ? contentCategoryLabel(shares[0]?.category ?? null) : isError ? OVERVIEW_UNAVAILABLE_VALUE : "暂无数据"}</span>
          </div>
        </div>
        <div className="min-w-[120px] flex-1">
          {hasData ? (
            <div className="space-y-[8px]">
              {shares.map((share, index) => (
                <div key={share.category} className="flex items-center justify-between gap-3 text-[10px]">
                  <span className="flex min-w-0 items-center gap-2 text-[var(--haven-settings-muted-strong)]"><span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: colors[index % colors.length] }} />{contentCategoryLabel(share.category)}</span>
                  <span className="shrink-0 text-[var(--haven-settings-muted-subtle)]">{Math.round(share.percentage)}%</span>
                </div>
              ))}
            </div>
          ) : isError ? (
            <p className="text-[11px] leading-5 text-[var(--haven-settings-muted-subtle)]">{OVERVIEW_ERROR_TITLE}：{OVERVIEW_ERROR_HINT}</p>
          ) : (
            <p className="text-[11px] leading-5 text-[var(--haven-settings-muted-subtle)]">开始阅读后，这里会显示图书、漫画、影视与报刊的占比。</p>
          )}
        </div>
      </div>
      <p className={OVERVIEW_CHART_FOOTER}>来源 · 本机阅读记录 · 类型分布</p>
    </section>
  )
}

function ReadingHeatmap({ state }: { state: ReadingOverviewState }) {
  const heatmap = readingOverviewStats(state).heatmap
  const cells = heatmap.cells.filter((cell) => cell.minutes > 0)
  const hours = Array.from(new Set(heatmap.cells.map((cell) => cell.hour))).sort((a, b) => a - b)
  const hasData = cells.length > 0
  const maxMinutes = Math.max(...cells.map((cell) => cell.minutes), 1)
  const dayLabels = ["一", "二", "三", "四", "五", "六", "日"]
  const cellMap = new Map(heatmap.cells.map((cell) => [`${cell.dayOfWeek}:${cell.hour}`, cell.minutes]))
  // 错误态与空态必须分开：热力图的「无高峰 / 暂无本机阅读记录」是在断言这段时间没有
  // 阅读，而读取失败时页面根本不知道这件事。
  const isError = state.status === "error"
  const peak = heatmap.peakStartHour != null && heatmap.peakEndHour != null
    ? `${heatmap.peakStartHour}–${heatmap.peakEndHour} 点`
    : isError ? OVERVIEW_UNAVAILABLE_VALUE : "无"
  const heatmapGrid = hours.flatMap((hour) => [
    <span key={`hour-${hour}`} className="text-right">{String(hour).padStart(2, "0")}</span>,
    ...dayLabels.map((_, index) => {
      const minutes = cellMap.get(`${index + 1}:${hour}`) ?? 0
      return <span key={`${hour}-${index}`} title={`${hour} 点 · ${Math.round(minutes)} 分钟`} className="h-[10px] rounded-full" style={{ backgroundColor: minutes > 0 ? `color-mix(in srgb, var(--haven-settings-strong-surface) ${Math.round((0.18 + (minutes / maxMinutes) * 0.72) * 100)}%, transparent)` : "var(--haven-settings-control)" }} />
    }),
  ])

  return (
    <section className="min-h-[204px] rounded-[22px] bg-[var(--haven-settings-card)] p-[28px]" aria-label="阅读时段热力图">
      <div>
        <h3 className="text-[18px] font-bold tracking-[-0.025em] text-[var(--haven-settings-foreground)]">阅读时段</h3>
        <p className="mt-[5px] text-[11px] text-[var(--haven-settings-muted-subtle)]">最近 7 天 · 按阅读时长着色</p>
      </div>
      <div className="mt-[18px] grid gap-[24px] md:grid-cols-[260px_minmax(0,1fr)]">
        <div className="border-r border-[var(--haven-settings-border)] pr-[24px]">
          <p className="text-[10px] text-[var(--haven-settings-muted-subtle)]">高峰时段</p>
          <p className="mt-[8px] text-[26px] font-normal leading-none tracking-[-0.035em] text-[var(--haven-settings-foreground)]">{peak}</p>
          <p className="mt-[8px] text-[11px] text-[var(--haven-settings-muted-subtle)]">{hasData ? "阅读时长最集中" : isError ? OVERVIEW_ERROR_TITLE : "暂无本机阅读记录"}</p>
        </div>
        <div className="flex min-h-[94px] items-center justify-center border border-dashed border-[var(--haven-settings-border)] px-[24px] text-center">
          {hasData ? (
            <div className="grid w-full grid-cols-[28px_repeat(7,minmax(0,1fr))] items-center gap-[5px] text-[9px] text-[var(--haven-settings-muted-subtle)]">
              <span aria-hidden="true" />
              {dayLabels.map((label) => <span key={label} className="text-center">{label}</span>)}
              {heatmapGrid}
            </div>
          ) : isError ? (
            <div role="status">
              <p className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">{OVERVIEW_ERROR_TITLE}</p>
              <p className="mt-[6px] text-[10px] text-[var(--haven-settings-muted-faint)]">{OVERVIEW_ERROR_HINT}</p>
            </div>
          ) : (
            <div>
              <p className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">暂无阅读数据</p>
              <p className="mt-[6px] text-[10px] text-[var(--haven-settings-muted-faint)]">开始阅读后，会显示最近 7 天的阅读时段。</p>
            </div>
          )}
        </div>
      </div>
      <p className="mt-[10px] text-[10px] text-[var(--haven-settings-muted-faint)]">来源 · 本机阅读记录 · 最近 7 天</p>
    </section>
  )
}

/**
 * 分区渲染：登记表里的每个分区都有自己的真实组件。
 *
 * 没有 `sync` 分支——它不在登记表里，也就是不可导航、不可渲染。栖伴入口挂在
 * 「智能功能」分区上（`ai.recommendation`，绑定 `aiSettingsRecommendationGenerate`）：
 * 模型服务已经通过 A2 AI Provider 切片接入，请求仍只生成 pending 提案，批准只能回到
 * 这个界面完成。
 *
 * 未知分区**绝不回落到通用设置**：那会把「这里没有渲染器」伪装成一个看起来正常的
 * 通用页面，用户以为自己在改 A，实际改的是 B。漏注册是开发期错误，所以这里渲染一个
 * 说清楚的不可用态；settings-registry.test.ts 另外钉住「登记表的每个 id 都必须有
 * 自己的 case」，让新增分区在测试里就暴露，而不是等用户看见一个错的分区。
 */

/**
 * 分区之上的 AI Provider 接线。
 *
 * 由 `SettingsContent` 持有并传给「智能功能」分区：工作台（栖伴）与「AI 设置」面板拿到的是
 * **同一个控制器实例**，因此分区切换（组件重新挂载）不会把选择重置成列表第一项——那会让
 * 栖伴的请求静默改投另一个 Provider——两边也永远不会对"当前选中的是哪一个"产生分歧。
 */
type AiProviderSelection = {
  controller: AiProviderSettingsController
  /** 打开共享控制器的 AI 设置面板。 */
  onOpenSettings: () => void
}

function renderSettingsSection(
  section: SettingsRegistryEntry["id"],
  forms: SettingsFormSet,
  showNotice: (message: string) => void,
  resourceContext: ResourcePreferenceContext | null,
  overviewLayout: OverviewLayoutController,
  appearanceAssets: AppearanceAssetsController,
) {
  switch (section) {
    case "appearance":
      return (
        <AppearanceSettings
          form={forms.appearance}
          showNotice={showNotice}
          overviewLayout={overviewLayout}
          assets={appearanceAssets}
        />
      )
    case "playback":
      return <PlaybackSettings form={forms.playback} />
    case "reading":
      return <ReadingSettings form={forms.reading} resourceContext={resourceContext} showNotice={showNotice} />
    case "comic":
      return <ComicSettings form={forms.comic} resourceContext={resourceContext} showNotice={showNotice} />
    case "sources":
      return <SourcesSettings showNotice={showNotice} />
    case "storage":
      return <StorageSettings showNotice={showNotice} />
    case "downloads":
      return <DownloadSettings form={forms.downloads} />
    case "updates":
      return <UpdateSettings showNotice={showNotice} />
    case "privacy":
      return <PrivacySettings form={forms.privacy} showNotice={showNotice} />
    case "about":
      return <AboutSettings diagnostics={<ErrorReportSettings />} />
    case "general":
      return <GeneralSettings form={forms.general} />
    default:
      return <SettingsSectionUnavailable section={section} />
  }
}

/**
 * 没有渲染器的分区：登记表里存在、但 `renderSettingsSection` 还没有对应的 case。
 *
 * 这不是给用户准备的功能，而是把「开发期漏注册」变成一个看得见的错误——显示通用设置
 * 会让人以为分区是正常的，从而把配置改到错误的位置。导出以便组件测试直接挂载。
 */
export function SettingsSectionUnavailable({ section }: { section: string }) {
  return (
    <div aria-label={section} role="alert" className="px-2 pb-2 pt-2">
      <h2 className="text-[28px] font-bold tracking-[-0.025em] text-[var(--haven-settings-foreground)]">该设置分区暂未注册渲染器</h2>
      <p className="mt-1.5 max-w-2xl text-[14px] leading-6 text-[var(--haven-settings-muted-strong)]">
        分区「{section}」在设置登记表里存在，但设置页没有对应它的渲染器。为避免把配置写到错误的分区，
        这里不显示任何设置项；请更新设置页后再打开该分区。
      </p>
    </div>
  )
}

function SettingsIntro({ section, title, description }: { section: string; title: string; description: string }) {
  return (
    <div aria-label={section} className="px-2 pb-2 pt-2">
      <h2 className="text-[28px] font-bold tracking-[-0.025em] text-[var(--haven-settings-foreground)]">{title}</h2>
      <p className="mt-1.5 max-w-2xl text-[14px] leading-6 text-[var(--haven-settings-muted-strong)]">{description}</p>
    </div>
  )
}

function SettingsGroup({ title, description, children, action, features }: { title: string; description?: string; children: ReactNode; action?: ReactNode; features?: readonly FeatureId[] }) {
  return (
    <section className="mb-6 last:mb-0" data-settings-features={features?.join(" ")} tabIndex={features ? -1 : undefined}>
      <div className="flex items-start justify-between gap-3 px-2 pb-2">
        <div className="min-w-0">
          <h3 className="text-[11px] font-semibold tracking-[0.12em] uppercase text-[var(--haven-settings-muted)]">{title}</h3>
          {description && <p className="mt-1 text-[12px] leading-5 text-[var(--haven-settings-muted)]">{description}</p>}
        </div>
        {action}
      </div>
      <div className="overflow-hidden rounded-[14px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] shadow-[0_2px_8px_rgba(0,0,0,0.02)]">
        {children}
      </div>
    </section>
  )
}

function SettingRow({ title, description, children, icon, danger = false }: { title: string; description?: string; children: ReactNode; icon?: ReactNode; danger?: boolean }) {
  return (
    <div data-settings-row="true" className="group/row flex min-h-[68px] items-center gap-4 border-b border-[var(--haven-settings-border-subtle)] px-6 py-4 transition-colors hover:bg-[var(--haven-settings-card-hover)] last:border-b-0">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        {icon && <span className="flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg bg-[var(--haven-settings-control)] text-[var(--haven-settings-muted)] transition-colors group-hover/row:text-[var(--haven-settings-primary)]">{icon}</span>}
        <div className="min-w-0">
          <p className={cn("text-[14px] font-semibold tracking-[-0.005em]", danger ? "text-[var(--haven-settings-danger)]" : "text-[var(--haven-settings-foreground)]")}>{title}</p>
          {description && <p className="mt-1 max-w-[520px] text-[12px] leading-[1.65] text-[var(--haven-settings-muted)]">{description}</p>}
        </div>
      </div>
      <div className="shrink-0 sm:ml-8">{children}</div>
    </div>
  )
}

function appearanceDisplayValue(form: SettingsFormController): AppearanceSettingsValue {
  const value = form.displayValue
  if (value.section === "appearance") return value
  return { section: "appearance", theme: "system", density: "comfortable", sidebar: "auto", reduceMotion: false, interfaceFontMode: "system" }
}

/**
 * 外观表单的草稿与最近一次成功读取的持久化选择。
 *
 * 未保存草稿用于避免用户误删正在配置的资产；saved 用于保护运行时真正正在使用的资产。
 * 尚未读取到持久化值时 saved 为 null，删除守卫会失败关闭。
 */
function appearanceAssetSelection(form: SettingsFormController): AppearanceAssetDeleteSelections {
  const toSelection = (value: AppearanceSettingsValue): AppearanceAssetSelection => ({
    fontAssetId: value.customFontAssetId ?? null,
    wallpaper: value.wallpaper,
  })
  const saved = "saved" in form.state && form.state.saved.section === "appearance"
    ? form.state.saved
    : null
  return {
    draft: toSelection(appearanceDisplayValue(form)),
    saved: saved ? toSelection(saved) : null,
  }
}

function privacyDisplayValue(form: SettingsFormController): PrivacySettingsValue {
  const value = form.displayValue
  if (value.section === "privacy") return value
  return { section: "privacy", searchHistory: true, playbackHistory: true }
}

function playbackDisplayValue(form: SettingsFormController): PlaybackSettingsValue {
  const value = form.displayValue
  if (value.section === "playback") return value
  return { section: "playback", defaultPlaybackRate: "one", autoResume: true, autoNext: true }
}

function readingDisplayValue(form: SettingsFormController): ReadingSettingsValue {
  const value = form.displayValue
  if (value.section === "reading") return value
  return {
    section: "reading",
    fontFamily: "serif",
    customFontFamily: null,
    fontSize: "medium",
    lineHeight: "comfortable",
    contentWidth: "medium",
    theme: "warm",
    customBackground: null,
    customText: null,
    fontWeight: "regular",
    letterSpacing: "normal",
    systemAuto: true,
    pagination: "scroll",
  }
}

function comicDisplayValue(form: SettingsFormController): ComicSettingsValue {
  const value = form.displayValue
  if (value.section === "comic") return value
  return { section: "comic", viewMode: "single", direction: "rtl", pageGap: "twelve", preloadPages: "three" }
}

function SelectControl({ value, options, onChange, ariaLabel, disabled = false }: { value: string; options: string[]; onChange: (value: string) => void; ariaLabel: string; disabled?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const selectedIndex = Math.max(0, options.indexOf(value))
  const [isOpen, setIsOpen] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(selectedIndex)
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({})
  const [menuContainer, setMenuContainer] = useState<HTMLElement | null>(null)

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return

    const rect = trigger.getBoundingClientRect()
    const viewportGap = 12
    const menuWidth = Math.max(rect.width, 160)
    const estimatedHeight = Math.min(260, options.length * 36 + 8)
    const canOpenAbove = rect.top > estimatedHeight + viewportGap
    const shouldOpenAbove = window.innerHeight - rect.bottom < estimatedHeight + viewportGap && canOpenAbove
    const maxTop = Math.max(viewportGap, window.innerHeight - estimatedHeight - viewportGap)
    const top = shouldOpenAbove
      ? Math.max(viewportGap, rect.top - estimatedHeight - 8)
      : Math.min(maxTop, rect.bottom + 8)
    const left = Math.min(
      Math.max(viewportGap, rect.right - menuWidth),
      Math.max(viewportGap, window.innerWidth - menuWidth - viewportGap)
    )

    setMenuStyle({
      left,
      maxHeight: Math.min(260, Math.max(120, window.innerHeight - viewportGap * 2)),
      position: "fixed",
      top,
      width: menuWidth,
      zIndex: 100,
    })
  }, [options.length])

  const openMenu = () => {
    if (disabled) return
    setMenuContainer(triggerRef.current?.closest("dialog") ?? document.body)
    setHighlightedIndex(selectedIndex)
    updateMenuPosition()
    setIsOpen(true)
  }

  const selectOption = (option: string) => {
    onChange(option)
    setIsOpen(false)
    triggerRef.current?.focus()
  }

  useEffect(() => {
    if (!isOpen) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setIsOpen(false)
    }
    const handleReposition = () => updateMenuPosition()

    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("scroll", handleReposition, true)
    window.addEventListener("resize", handleReposition)
    const frame = window.requestAnimationFrame(handleReposition)

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("scroll", handleReposition, true)
      window.removeEventListener("resize", handleReposition)
      window.cancelAnimationFrame(frame)
    }
  }, [isOpen, updateMenuPosition])

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || options.length === 0) return

    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (!isOpen) {
        openMenu()
      } else {
        setHighlightedIndex((current) => (current + 1) % options.length)
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      if (!isOpen) {
        openMenu()
      } else {
        setHighlightedIndex((current) => (current - 1 + options.length) % options.length)
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      if (!isOpen) {
        openMenu()
      } else {
        selectOption(options[highlightedIndex])
      }
    } else if (event.key === "Escape" && isOpen) {
      event.preventDefault()
      setIsOpen(false)
    }
  }

  return (
    <div ref={rootRef} className="relative">
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          aria-controls={menuId}
          aria-expanded={isOpen}
          aria-activedescendant={isOpen ? `${menuId}-option-${highlightedIndex}` : undefined}
          aria-haspopup="listbox"
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            "inline-flex h-[36px] min-w-[140px] max-w-[280px] cursor-pointer items-center justify-between gap-[12px] rounded-xl border bg-[var(--haven-settings-control)] px-[12px] text-[14px] font-medium text-[var(--haven-settings-foreground)] outline-none transition-all hover:bg-[var(--haven-settings-card-hover)]",
            isOpen ? "border-[var(--haven-settings-primary)] ring-4 ring-[var(--haven-settings-primary-10)]" : "border-[var(--haven-settings-control-border)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--haven-settings-primary)]",
            disabled && "cursor-not-allowed opacity-50"
          )}
        >
          <span className="min-w-0 flex-1 truncate text-right">{value}</span>
          <ChevronDown className={cn("h-[16px] w-[16px] shrink-0 text-[var(--haven-settings-muted)] transition-transform duration-200", isOpen && "rotate-180 text-[var(--haven-settings-primary)]")} strokeWidth={2.2} />
        </button>

      {isOpen && menuContainer && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="listbox"
          aria-label={ariaLabel}
          style={menuStyle}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return
            event.preventDefault()
            event.stopPropagation()
            setIsOpen(false)
            triggerRef.current?.focus()
          }}
          className="settings-scrollbar-hidden overflow-y-auto rounded-[12px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] p-[4px] shadow-[0_14px_36px_rgba(0,0,0,0.16),0_2px_8px_rgba(0,0,0,0.06)] backdrop-blur-xl"
        >
          {options.map((option, index) => {
            const isSelected = option === value
            const isHighlighted = index === highlightedIndex
            return (
              <button
                key={option}
                id={`${menuId}-option-${index}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setHighlightedIndex(index)}
                onClick={() => selectOption(option)}
                className={cn(
                  "flex min-h-[34px] w-full items-center justify-between gap-[8px] rounded-[8px] px-[10px] text-right text-[13px] font-medium transition-colors",
                  isSelected
                    ? "bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)]"
                    : isHighlighted
                      ? "bg-[var(--haven-settings-primary-08)] text-[var(--haven-settings-primary)]"
                      : "text-[var(--haven-settings-foreground)] hover:bg-[var(--haven-settings-primary-08)] hover:text-[var(--haven-settings-primary)]"
                )}
              >
                <span className="min-w-0 flex-1 truncate">{option}</span>
                {isSelected && <CircleCheck className="h-[14px] w-[14px] shrink-0" strokeWidth={2.4} />}
              </button>
            )
          })}
        </div>,
        menuContainer
      )}
    </div>
  )
}

function SegmentedControl({ value, options, onChange, ariaLabel, disabled = false }: { value: string; options: string[]; onChange: (value: string) => void; ariaLabel: string; disabled?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-1 rounded-xl bg-[var(--haven-settings-control)] p-1" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option}
          type="button"
          // 选中态此前只有视觉差异；补上 aria-pressed 后读屏与测试都能确认选中的是哪一项。
          aria-pressed={option === value}
          disabled={disabled}
          onClick={() => onChange(option)}
          className={cn(
            "rounded-[8px] px-3.5 py-1.5 text-[13px] font-medium transition-all duration-200",
            option === value ? "bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)] shadow-sm" : "text-[var(--haven-settings-muted-strong)] hover:bg-[var(--haven-settings-card-hover)] hover:text-[var(--haven-settings-foreground)]",
            disabled && "cursor-not-allowed opacity-50"
          )}
        >
          {option}
        </button>
      ))}
    </div>
  )
}

/** 表单状态栏：loading / saving / dirty / saved；dirty 时显示"保存修改"（空 patch 永不进入 dirty）。 */
function SettingsFormStatusBar({ form, onReset }: { form: SettingsFormController; onReset: () => void }) {
  const state = form.state
  const unavailable = state.status === "loading" || state.status === "load-error"
  let status: ReactNode
  if (state.status === "loading") {
    status = <span className="flex items-center gap-2 text-[13px] text-[var(--haven-settings-muted)]"><RefreshCw className="h-[16px] w-[16px] animate-spin" strokeWidth={2.2} />正在加载…</span>
  } else if (state.status === "saving") {
    status = <span className="flex items-center gap-2 text-[13px] text-[var(--haven-settings-muted-strong)]"><RefreshCw className="h-[16px] w-[16px] animate-spin" strokeWidth={2.2} />正在保存…</span>
  } else if (state.status === "load-error") {
    status = <span role="status" className="flex items-center gap-2 text-[13px] text-[var(--haven-settings-danger)]"><TriangleAlert className="h-[16px] w-[16px]" strokeWidth={2.2} />设置读取失败，修改已暂停</span>
  } else if (form.isDirty) {
    status = <span className="flex items-center gap-2 text-[13px] font-medium text-[var(--haven-settings-warning)]"><TriangleAlert className="h-[16px] w-[16px]" strokeWidth={2.2} />有未保存的修改</span>
  } else {
    status = <span className="flex items-center gap-2 text-[13px] text-[var(--haven-settings-muted-strong)]"><CircleCheck className="h-[16px] w-[16px] text-[#34c759]" strokeWidth={2.2} />所有设置已保存</span>
  }

  return (
    <div className="mx-6 mb-1 flex items-center justify-between gap-4 border-b border-[var(--haven-settings-border-subtle)] py-4">
      <div className="flex items-center gap-2 text-[13px] text-[var(--haven-settings-muted-strong)]">{status}</div>
      <div className="flex items-center gap-6">
        {form.isDirty && (
          <button
            type="button"
            onClick={() => form.save()}
            disabled={form.isSaving}
            className="text-[13px] font-semibold text-[var(--haven-settings-primary)] transition-colors hover:text-[var(--haven-settings-primary-hover)] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            保存修改
          </button>
        )}
        <button type="button" onClick={onReset} disabled={unavailable} className="text-[13px] font-medium text-[var(--haven-settings-muted)] transition-colors hover:text-[var(--haven-settings-foreground)] hover:underline disabled:cursor-not-allowed disabled:opacity-50">
          恢复默认
        </button>
      </div>
    </div>
  )
}

function UnavailableSettingsForm({ form, section, title, features }: {
  form: SettingsFormController
  section: string
  title: string
  features: string
}) {
  return <>
    <SettingsIntro
      section={section}
      title={title}
      description={form.state.status === "loading" ? "正在读取已保存的设置。" : "无法确认已保存的设置值。重新读取成功后才能查看或修改。"}
    />
    <div data-settings-features={features} tabIndex={-1}>
      <SettingsFormStatusBar form={form} onReset={() => form.resetToDefaults()} />
      <SettingsFormError form={form} />
    </div>
  </>
}

function settingsFormUnavailable(form: SettingsFormController): boolean {
  return form.state.status === "loading" || form.state.status === "load-error"
}

/** 表单错误横幅：load-error / save-error / validation-error / REVISION_CONFLICT（conflict → 重新加载）。 */
function SettingsFormError({ form }: { form: SettingsFormController }) {
  const state = form.state
  if (state.status !== "load-error" && state.status !== "save-error"
    && state.status !== "validation-error" && state.status !== "conflict") {
    return null
  }
  const retryLabel = state.status === "save-error" || state.status === "load-error" ? "重试" : "重新加载"
  return (
    <div className="mx-6 mb-1 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--haven-settings-danger-15)] bg-[var(--haven-settings-danger-surface)] px-4 py-3">
      <div className="flex min-w-0 items-center gap-2 text-[13px] leading-5 text-[var(--haven-settings-danger)]">
        <TriangleAlert className="h-[16px] w-[16px] shrink-0" strokeWidth={2.2} />
        <span className="min-w-0">{state.message}</span>
      </div>
      <button type="button" onClick={() => form.retry()} className="shrink-0 rounded-full border border-[var(--haven-settings-danger-20)] bg-[var(--haven-settings-card)] px-3 py-1.5 text-[12px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-card-hover)]">
        {retryLabel}
      </button>
    </div>
  )
}

/**
 * 外观分区。
 *
 * 能力都走真实通道，且都是「先保存、再投影」：
 *   - 主题 / 密度 / 侧栏留白 / 减少动效 → settingsGateway（appearance 分区）；
 *   - 自定义调色板与强调色 → 同一个分区里的 customTheme（运行时投影成 CSS token）；
 *   - 字体与壁纸资产 → appearanceGateway（列表 / 导入 / 删除，只有不透明 assetId）；
 *   - 总览布局 → appearanceGateway 的 overviewLayoutGet/Save/Reset（**另一份**布局、
 *     另一条 revision、三列网格）。
 *
 * 没有任何一项是本地假状态：控件改的是表单草稿，草稿经 SettingsFormController 提交；
 * 资产与总览布局各自的异步结果由对应 Hook 呈现（loading / empty / ready / conflict /
 * error）。
 *
 * 总览布局与资产列表的控制器都由 `SettingsContent` 持有并传入（不是在这里 `use*`）：
 * 总览页渲染的就是同一份已保存状态，所以保存成功后切回总览立刻按新排列渲染；而外观分区
 * 只是它们的编辑器——切到别分区再切回来不会重读列表，也不会丢掉还没保存的布局草稿或
 * 上一次导入/删除的结果。
 */
const PALETTE_COLOR_ROLES: ReadonlyArray<{ role: PaletteColorRole; label: string }> = [
  { role: "background", label: "页面底色" },
  { role: "card", label: "卡片" },
  { role: "foreground", label: "文字" },
]

function ThemePalettePreview({
  palette,
  accentColor,
  mode,
}: {
  palette: ReturnType<typeof normalizeAppTheme>["light"]
  accentColor: string
  mode: "light" | "dark"
}) {
  const modeLabel = mode === "light" ? "浅色" : "深色"
  // 预览仅把当前表单草稿的颜色映射到小型界面样例；它不会写入 CSS 全局状态或持久化。
  return (
    <div className="min-w-0 rounded-[14px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-sidebar)] p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">实时预览</p>
        <span className="text-[11px] text-[var(--haven-settings-muted)]">{modeLabel}</span>
      </div>
      <div
        role="img"
        aria-label={`${modeLabel}主题配色预览`}
        className="overflow-hidden rounded-[12px] border p-3"
        style={{ backgroundColor: palette.background, borderColor: palette.border, color: palette.foreground }}
      >
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13px] font-semibold">栖阅</span>
          <span className="rounded-md px-2 py-1 text-[10px]" style={{ backgroundColor: palette.secondary, color: palette.foreground }}>首页</span>
        </div>
        <div className="mt-3 rounded-[10px] border p-3" style={{ backgroundColor: palette.card, borderColor: palette.border }}>
          <p className="text-[10px]" style={{ color: palette.mutedForeground }}>最近阅读</p>
          <p className="mt-1 text-[12px] font-medium">在喜欢的配色里，继续阅读</p>
          <span className="mt-3 inline-flex rounded-md px-2.5 py-1.5 text-[10px] font-semibold" style={{ backgroundColor: accentColor, color: palette.primaryForeground }}>继续阅读</span>
        </div>
      </div>
    </div>
  )
}

type AppearanceSettingsProps = { form: SettingsFormController; showNotice: (message: string) => void; overviewLayout: OverviewLayoutController; assets: AppearanceAssetsController }

function AppearanceSettings({ overviewLayout, ...props }: AppearanceSettingsProps) {
  const { form } = props
  return <>
    {settingsFormUnavailable(form)
      ? <UnavailableSettingsForm form={form} section="Appearance" title="外观" features="appearance.theme appearance.density appearance.sidebar appearance.reduceMotion" />
      : <LoadedAppearanceSettings {...props} />}
    {/* Layout has its own gateway, revision and error state. A failed theme
        read must not discard a usable layout or prevent saving its draft. */}
    <OverviewLayoutEditor controller={overviewLayout} />
  </>
}

function LoadedAppearanceSettings({ form, showNotice, assets }: Omit<AppearanceSettingsProps, "overviewLayout">) {
  const value = appearanceDisplayValue(form)
  const selection = appearanceAssetSelection(form)
  // 预览的减少动效结论与 AppShell 的壁纸投影同源：设置项（appearance.reduceMotion）与
  // 系统 prefers-reduced-motion **任一**为真就抑制动态预览。只读设置项会让「系统已经
  // 要求减少动效」的用户在设置页里看到一个正在循环播放的视频。
  const systemReducedMotion = useSystemPreference("(prefers-reduced-motion: reduce)")
  const previewReducedMotion = value.reduceMotion || systemReducedMotion
  const [paletteMode, setPaletteMode] = useState<"light" | "dark">("light")
  const [recentColors, setRecentColors] = useState<string[]>([])
  const [palettePreview, setPalettePreview] = useState<{
    kind: "role"
    mode: "light" | "dark"
    role: PaletteColorRole
    color: string
  } | {
    kind: "accent"
    color: string
  } | null>(null)
  const customTheme = value.customTheme == null
    ? themePresetAppTheme("ink")
    : normalizeAppTheme(value.customTheme)
  const previewTheme = palettePreview === null
    ? customTheme
    : palettePreview.kind === "accent"
      ? withAccentColor(customTheme, palettePreview.color)
      : {
        ...customTheme,
        [palettePreview.mode]: withPaletteRoleColor(
          customTheme[palettePreview.mode],
          palettePreview.role,
          palettePreview.color,
        ),
      }
  const rememberColor = (color: string) => {
    const normalized = color.toLowerCase()
    setRecentColors((current) => [normalized, ...current.filter((item) => item !== normalized)].slice(0, 6))
  }
  // 删除守卫与提交路径共用同一份判断（appearanceAssetDeleteBlockedReason）。
  const blockedReasonFor = (assetId: string) => appearanceAssetDeleteBlockedReason(assetId, selection)

  const changeTheme = (theme: ThemeWire) => {
    // 初次进入自定义时从墨黑预设起步，避免把用户直接带入刺眼的蓝色。
    if (theme === "custom" && value.customTheme == null) {
      form.change({ section: "appearance", theme, customTheme: themePresetAppTheme("ink") })
      return
    }
    form.change({ section: "appearance", theme })
  }

  const updatePaletteRole = (role: PaletteColorRole, input: string) => {
    const palette = customTheme[paletteMode]
    if (paletteColorInputValue(palette[role]) === input.toLowerCase()) return
    const nextPalette = withPaletteRoleColor(palette, role, input)
    if (nextPalette === palette) return
    const nextTheme = paletteMode === "light"
      ? { ...customTheme, light: nextPalette }
      : { ...customTheme, dark: nextPalette }
    form.change({ section: "appearance", theme: "custom", customTheme: nextTheme })
  }

  const updateAccent = (input: string) => {
    if (paletteColorInputValue(customTheme.accentColor) === input.toLowerCase()) return
    const nextTheme = withAccentColor(customTheme, input)
    if (nextTheme === customTheme) return
    form.change({
      section: "appearance",
      theme: "custom",
      customTheme: nextTheme,
    })
  }

  const applyThemePreset = (presetId: ThemePresetId) => {
    form.change({
      section: "appearance",
      theme: "custom",
      customTheme: themePresetAppTheme(presetId),
    })
  }

  return (
    <>
      <SettingsIntro section="Appearance" title="外观" description="主题、字体与首页壁纸可以自定义。" />
      <SettingsFormStatusBar form={form} onReset={() => form.resetToDefaults()} />
      <SettingsFormError form={form} />

      <SettingsGroup title="界面外观" features={["appearance.theme", "appearance.density", "appearance.sidebar", "appearance.reduceMotion"]}>
        <SettingRow title="主题" description="跟随系统，或选择浅色、深色界面。选择下方的配色方案后会使用自定义主题。">
          <SegmentedControl value={optionLabel(THEME_OPTIONS, value.theme)} options={THEME_OPTIONS.map((option) => option.label)} onChange={(label) => changeTheme(optionValue(THEME_OPTIONS, label))} ariaLabel="主题" />
        </SettingRow>
        <SettingRow title="界面密度" description="控制列表和卡片之间的留白。">
          <SegmentedControl value={optionLabel(DENSITY_OPTIONS, value.density)} options={DENSITY_OPTIONS.map((option) => option.label)} onChange={(label) => form.change({ section: "appearance", density: optionValue(DENSITY_OPTIONS, label) })} ariaLabel="界面密度" />
        </SettingRow>
        <SettingRow title="内容边距" description="调整桌面页面内容与窗口边缘之间的留白。">
          <SelectControl value={optionLabel(SIDEBAR_OPTIONS, value.sidebar)} options={SIDEBAR_OPTIONS.map((option) => option.label)} onChange={(label) => form.change({ section: "appearance", sidebar: optionValue(SIDEBAR_OPTIONS, label) })} ariaLabel="内容边距" />
        </SettingRow>
        <SettingRow title="减少动效" description="减少背景动画与页面过渡效果，让界面更安静。">
          <Toggle checked={value.reduceMotion} onChange={(checked) => form.change({ section: "appearance", reduceMotion: checked })} label="减少动效" />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="主题与配色" features={["appearance.customTheme"]} description="先选择一种预设，再用推荐色或色值微调。预览会随调整同步变化，保存后应用。">
        <div className="border-b border-[var(--haven-settings-border-subtle)] px-6 py-5">
          <p className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">预设配色</p>
          <p className="mt-1 text-[12px] text-[var(--haven-settings-muted)]">四种低饱和方案，也可以继续自选颜色。</p>
          <div role="group" aria-label="预设配色" className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {THEME_PRESETS.map((preset) => {
              const selected = value.theme === "custom"
                && customTheme.accentColor === preset.theme.accentColor
                && customTheme.light.background === preset.theme.light.background
                && customTheme.light.card === preset.theme.light.card
                && customTheme.light.foreground === preset.theme.light.foreground
                && customTheme.dark.background === preset.theme.dark.background
                && customTheme.dark.card === preset.theme.dark.card
                && customTheme.dark.foreground === preset.theme.dark.foreground
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => applyThemePreset(preset.id)}
                  className={cn(
                    "flex min-h-[58px] min-w-0 items-center gap-2.5 rounded-[10px] border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary)]",
                    selected
                      ? "border-[var(--haven-settings-primary)] bg-[var(--haven-settings-card-hover)]"
                      : "border-[var(--haven-settings-control-border)] hover:bg-[var(--haven-settings-card-hover)]",
                  )}
                >
                  <span className="flex shrink-0 gap-1" aria-hidden="true">
                    {preset.swatches.map((color, index) => (
                      <span key={index} className="h-[17px] w-[9px] rounded-sm border border-black/[0.08]" style={{ backgroundColor: color }} />
                    ))}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[12px] font-semibold text-[var(--haven-settings-foreground)]">{preset.label}</span>
                    <span className="block truncate text-[10px] text-[var(--haven-settings-muted)]">{preset.description}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>
        <div className="grid gap-4 px-6 py-5 lg:grid-cols-[minmax(0,1fr)_minmax(280px,0.9fr)]">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">自选颜色</p>
                <p className="mt-1 text-[12px] text-[var(--haven-settings-muted)]">选择浅色或深色版本进行微调。</p>
              </div>
              <SegmentedControl value={paletteMode === "light" ? "浅色" : "深色"} options={["浅色", "深色"]} onChange={(label) => setPaletteMode(label === "浅色" ? "light" : "dark")} ariaLabel="预览配色模式" />
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {PALETTE_COLOR_ROLES.map(({ role, label }) => {
                const modeLabel = paletteMode === "light" ? "浅色" : "深色"
                const contrastTargets = role === "background"
                  ? [{ label: "文字", color: customTheme[paletteMode].foreground }]
                  : role === "card"
                    ? [{ label: "卡片文字", color: customTheme[paletteMode].cardForeground }]
                    : [
                      { label: "页面底色", color: customTheme[paletteMode].background },
                      { label: "卡片", color: customTheme[paletteMode].card },
                    ]
                return (
                  <AppearanceColorPicker
                    key={paletteMode + "-" + role}
                    label={modeLabel + label}
                    value={paletteColorInputValue(customTheme[paletteMode][role])}
                    contrastTargets={contrastTargets}
                    recentColors={recentColors}
                    onDraftChange={(color) => setPalettePreview(color
                      ? { kind: "role", mode: paletteMode, role, color }
                      : null)}
                    onApply={(color) => updatePaletteRole(role, color)}
                    onRecentColor={rememberColor}
                  />
                )
              })}
              <AppearanceColorPicker
                key="accent"
                label="强调色"
                value={paletteColorInputValue(customTheme.accentColor)}
                contrastTargets={[{ label: "按钮文字", color: customTheme[paletteMode].primaryForeground }]}
                recentColors={recentColors}
                onDraftChange={(color) => setPalettePreview(color ? { kind: "accent", color } : null)}
                onApply={updateAccent}
                onRecentColor={rememberColor}
              />
            </div>
          </div>
          <ThemePalettePreview palette={previewTheme[paletteMode]} accentColor={previewTheme.accentColor} mode={paletteMode} />
        </div>
      </SettingsGroup>

      <InterfaceFontSettings form={form} value={value} showNotice={showNotice} />

      <AppearanceWallpaperGroup
        assets={assets.state.status === "ready" ? assets.state.lists : null}
        loading={assets.state.status === "loading"}
        error={assets.state.status === "error" ? assets.state.message : null}
        selection={value.wallpaper ?? { kind: "none" }}
        pending={assets.pending === "import"}
        onImport={(kind) => assets.importAsset(kind)}
        onSelect={(wallpaper) => form.change({ section: "appearance", wallpaper })}
        onDelete={assets.deleteAsset}
        blockedReasonFor={blockedReasonFor}
        reducedMotion={previewReducedMotion}
        action={assets.action}
      />
    </>
  )
}

/** 预览专用 @font-face 宿主；与 AppShell 注入的那条（haven-interface-font-face）分开。 */
const INTERFACE_FONT_PREVIEW_STYLE_ID = "haven-interface-font-preview-face"
/** 已导入字体列表的 `@font-face` 宿主：每行用自己的资产族名渲染，必须各自有一条 face。 */
const INTERFACE_FONT_ASSET_LIST_STYLE_ID = "haven-interface-font-asset-list-faces"
const INTERFACE_FONT_SELECTION_PANEL_ID = "interface-font-selection-panel"

/**
 * 界面字体（外观 → 界面字体；BE-INTERFACE-FONT-001）。
 *
 * 四张互斥卡片分别是跟随系统 / 人文衬线 / 现代黑体 / 自定义系统字体，选择直接写进
 * appearance 表单草稿（保存走真实 CAS，这里不落任何本地状态、不用 localStorage）。
 * 自定义展开两条真实来源：本机已安装字体（Rust 枚举，只回传族名）与导入字体
 * （Native 选择器 + 迁移 045 持久化，前端只拿 opaque id）。
 *
 * 预览与应用端共用 `resolveInterfaceFont`：预览看到的字体栈就是 AppShell 会写进
 * `--ds-font-interface` 的那一个，不存在「预览一套、生效另一套」。
 */
export function InterfaceFontSettings({
  form,
  value,
  showNotice,
}: {
  form: SettingsFormController
  value: AppearanceSettingsValue
  showNotice: (message: string) => void
}) {
  const custom = value.interfaceFontMode === "custom"
  const assetsState = useInterfaceFontAssets()
  const familiesState = useSystemFontFamilies(custom)
  const [query, setQuery] = useState("")
  const [importing, setImporting] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const { assets } = assetsState
  const selection = {
    interfaceFontMode: value.interfaceFontMode,
    interfaceFontFamily: value.interfaceFontFamily,
    interfaceFontAssetId: value.interfaceFontAssetId,
  }
  // 预览用**草稿**解析：选择后立即看到效果；保存后整个界面才跟随。
  const resolved = resolveInterfaceFont(selection, assets, controlledResourceUri)
  useInjectedFontFace(INTERFACE_FONT_PREVIEW_STYLE_ID, custom ? resolved.fontFaceCss : null)

  const visibleAssets = filterInterfaceFontAssets(assets, query)
  const visibleFamilies = filterFontFamilies(familiesState.families, query)
  /**
   * 已导入列表的每一行都用该资产派生的族名渲染；只给当前选中项注入 face 会让
   * 其它导入字体退回到兜底栈，看起来像"导入后没有生效"。
   *
   * 这里只对**当前可见**的资产各注入一条，仍然复用 `resolveInterfaceFont` 的
   * 受控 URI 解析（opaque id → haven-resource，不出现文件名或路径）；宿主 id 与
   * AppShell 保存值、设置页草稿预览都不同，互不覆盖。
   */
  const visibleAssetFaceCss = custom
    ? visibleAssets
      .map((asset) => resolveInterfaceFont(
        { interfaceFontMode: "custom", interfaceFontAssetId: asset.id },
        assets,
        controlledResourceUri,
      ).fontFaceCss)
      .filter((css): css is string => css !== null)
      .join("") || null
    : null
  useInjectedFontFace(INTERFACE_FONT_ASSET_LIST_STYLE_ID, visibleAssetFaceCss)

  const queryHasNoResults =
    query.trim().length > 0 &&
    assetsState.status === "ready" &&
    familiesState.status === "ready" &&
    visibleAssets.length === 0 &&
    visibleFamilies.length === 0

  const selectFamily = (family: string) => {
    // 两个选择字段互斥：选本机字体即清除导入字体引用（后端把空串当「清除」）。
    form.change({ section: "appearance", interfaceFontMode: "custom", interfaceFontFamily: family, interfaceFontAssetId: "" })
  }
  const selectAsset = (assetId: string) => {
    form.change({ section: "appearance", interfaceFontMode: "custom", interfaceFontAssetId: assetId, interfaceFontFamily: "" })
  }

  const handleImport = async () => {
    setImporting(true)
    try {
      const result = await interfaceFontGateway.assetImport()
      const alreadyKnown = assets.some((asset) => asset.id === result.asset.id)
      assetsState.replace(
        alreadyKnown
          ? assets.map((asset) => (asset.id === result.asset.id ? result.asset : asset))
          : [result.asset, ...assets],
      )
      selectAsset(result.asset.id)
      showNotice(
        result.deduplicated
          ? `「${result.asset.familyName}」此前已导入，已选中`
          : `已导入「${result.asset.familyName}」并选中`,
      )
    } catch (cause) {
      const haven = toHavenError(cause)
      // 用户取消不是错误，不提示。
      if (haven.code !== "OPERATION_CANCELLED") showNotice(`导入字体失败：${haven.message}`)
    } finally {
      setImporting(false)
    }
  }

  const handleDelete = async (asset: InterfaceFontAsset) => {
    setDeletingId(asset.id)
    try {
      await interfaceFontGateway.assetDelete(asset.id)
      assetsState.replace(assets.filter((candidate) => candidate.id !== asset.id))
      showNotice(`已删除「${asset.familyName}」`)
    } catch (cause) {
      // 正在使用的字体由后端在同一事务内拒绝（FONT_ASSET_IN_USE）；如实展示，不重试。
      showNotice(`删除字体失败：${toHavenError(cause).message}`)
    } finally {
      setDeletingId(null)
    }
  }

  const previewStyle = {
    fontFamily: resolved.fontFamily ?? "var(--ds-font-interface-fallback)",
  }

  return (
    <SettingsGroup title="界面字体" features={["appearance.interfaceFont"]} description="栖阅界面（导航、列表、设置页）使用的字体。阅读器正文与漫画页有各自的排版设置，不受这里影响。">
      <div role="group" aria-label="界面字体模式" className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-4">
        {INTERFACE_FONT_MODE_OPTIONS.map((option) => (
          <InterfaceFontModeCard
            key={option.value}
            mode={option.value}
            label={option.label}
            detail={INTERFACE_FONT_MODE_DETAILS[option.value]}
            active={value.interfaceFontMode === option.value}
            onSelect={() => form.change({ section: "appearance", interfaceFontMode: option.value })}
          />
        ))}
      </div>

      <div className="border-t border-black/[0.04] px-6 py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p data-testid="interface-font-preview-title" style={previewStyle} className="text-[19px] leading-8 text-[#1d1d1f] dark:text-white">栖阅 Haven · 界面字体预览</p>
            <p data-testid="interface-font-preview-sample" style={previewStyle} className="mt-1 text-[13px] text-[var(--haven-settings-muted-strong)] dark:text-white/55">The quick brown fox jumps over the lazy dog · 0123456789 · 字体渲染</p>
          </div>
          <span data-testid="interface-font-status" className="shrink-0 rounded-full bg-black/[0.04] px-3 py-1 text-[11px] font-semibold text-[var(--haven-settings-muted-strong)] dark:bg-white/[0.08] dark:text-white/65">
            {describeResolvedInterfaceFont(resolved, assets)}
          </span>
        </div>
      </div>

      <div id={INTERFACE_FONT_SELECTION_PANEL_ID} hidden={!custom}>
      {custom && (
        <>
          <div className="flex flex-wrap items-center gap-3 border-t border-black/[0.04] px-6 py-4 dark:border-white/[0.08]">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-[15px] w-[15px] -translate-y-1/2 text-[var(--haven-settings-muted-strong)]" strokeWidth={1.8} />
              <input
                type="search"
                value={query}
                spellCheck={false}
                autoComplete="off"
                aria-label="搜索字体"
                placeholder="搜索字体：中文、拼音或英文名"
                onChange={(event) => setQuery(event.target.value)}
                className="h-10 w-full rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] pl-9 pr-3 text-sm text-[#1d1d1f] outline-none transition-colors placeholder:text-[var(--haven-settings-muted-strong)] focus:border-[#8b806d] focus-visible:ring-2 focus-visible:ring-[#a89c87]/30 dark:border-white/[0.10] dark:bg-white/[0.04] dark:text-white dark:placeholder:text-white/40 dark:focus:border-white/40 dark:focus-visible:ring-white/15"
              />
            </div>
          </div>

          <div className="max-h-[360px] overflow-y-auto border-t border-black/[0.04]">
            <section aria-label="已导入字体">
              <div className="flex items-center justify-between gap-3 px-6 pb-2 pt-4">
                <div className="flex items-center gap-2">
                  <h4 className="text-[12px] font-semibold text-[#4c4942] dark:text-white/85">已导入字体</h4>
                  <span className="text-[11px] tabular-nums text-[var(--haven-settings-muted-strong)] dark:text-white/45">
                    {assetsState.status === "loading" ? "读取中" : assetsState.status === "error" ? "—" : assets.length}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={importing || deletingId !== null}
                  onClick={() => void handleImport()}
                  className="inline-flex min-h-9 items-center gap-2 rounded-xl bg-[#302d27] px-3.5 text-[12px] font-semibold text-white transition-colors hover:bg-[#48443c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a89c87]/45 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#e8e2d6] dark:text-[#25231f] dark:hover:bg-[#f2ede3] dark:focus-visible:ring-white/25"
                >
                  <Upload className="h-[14px] w-[14px]" strokeWidth={2} />
                  {importing ? "正在导入…" : "导入字体"}
                </button>
              </div>

              {assetsState.status === "loading" && (
                <p className="px-6 pb-4 text-[12px] text-[var(--haven-settings-muted-strong)] dark:text-white/50">正在读取已导入字体…</p>
              )}
              {assetsState.error !== null && (
                <div className="flex items-center justify-between gap-3 px-6 pb-4">
                  <p className="text-[12px] text-[#b42318] dark:text-[#ff8178]">字体列表读取失败：{assetsState.error}</p>
                  <button type="button" onClick={() => void assetsState.reload()} className="text-[12px] font-semibold text-[#62594b] underline-offset-2 hover:underline dark:text-white/80">重试</button>
                </div>
              )}
              {assetsState.status === "ready" && visibleAssets.length === 0 && query.trim().length === 0 && (
                <div className="mx-4 mb-3 rounded-xl border border-dashed border-black/[0.12] bg-black/[0.015] px-4 py-3 dark:border-white/[0.14] dark:bg-white/[0.025]">
                  <p className="text-[12px] font-medium text-[#4c4942] dark:text-white/80">尚未导入字体</p>
                  <p className="mt-1 text-[11px] text-[var(--haven-settings-muted-strong)] dark:text-white/45">支持 .ttf、.otf 和 .woff2 字体文件</p>
                </div>
              )}
              {visibleAssets.map((asset) => {
                const isReferenced = value.interfaceFontAssetId === asset.id
                const isActive = value.interfaceFontMode === "custom" && isReferenced
                return (
                  <InterfaceFontRow
                    key={asset.id}
                    label={asset.familyName}
                    detail={`${asset.fileName} · ${formatFontByteSize(asset.byteSize)}`}
                    previewFamily={importedFontCssFamily(asset.id)}
                    selected={isActive}
                    onSelect={() => selectAsset(asset.id)}
                    action={
                      <button
                        type="button"
                        disabled={isReferenced || deletingId !== null || importing}
                        title={isReferenced ? "该字体仍保留在界面字体设置中，改选其他字体后才能删除" : "删除该导入字体"}
                        aria-label={`删除 ${asset.familyName}`}
                        onClick={() => void handleDelete(asset)}
                        className="ml-2 shrink-0 rounded-lg p-2 text-[var(--haven-settings-muted-strong)] transition-colors hover:bg-black/[0.05] hover:text-[#a13d31] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[var(--haven-settings-muted-strong)] dark:hover:bg-white/[0.08] dark:hover:text-[#ff8178]"
                      >
                        <Trash2 className="h-[15px] w-[15px]" strokeWidth={1.8} />
                      </button>
                    }
                  />
                )
              })}
            </section>

            {familiesState.status === "error" && (
              <div className="flex items-center justify-between gap-3 border-t border-black/[0.04] px-6 py-3 dark:border-white/[0.08]">
                <p className="text-[12px] text-[#b42318] dark:text-[#ff8178]">本机字体枚举失败：{familiesState.error}</p>
                <button type="button" onClick={() => void familiesState.reload()} className="text-[12px] font-semibold text-[#62594b] underline-offset-2 hover:underline dark:text-white/80">重试</button>
              </div>
            )}
            {(familiesState.status === "loading" || familiesState.status === "idle") && (
              <p className="border-t border-black/[0.04] px-6 py-3 text-[12px] text-[var(--haven-settings-muted-strong)] dark:border-white/[0.08] dark:text-white/50">正在读取本机字体…</p>
            )}

            <section aria-label="本机字体" className="border-t border-black/[0.04] dark:border-white/[0.08]">
              <div className="flex items-center gap-2 px-6 pb-2 pt-4">
                <h4 className="text-[12px] font-semibold text-[#4c4942] dark:text-white/85">本机字体</h4>
                <span className="text-[11px] tabular-nums text-[var(--haven-settings-muted-strong)] dark:text-white/45">
                  {familiesState.status === "loading" || familiesState.status === "idle" ? "读取中" : familiesState.status === "error" ? "—" : familiesState.families.length}
                </span>
              </div>
              {familiesState.status === "ready" && visibleFamilies.length === 0 && query.trim().length === 0 && (
                <p className="px-6 pb-4 text-[12px] text-[var(--haven-settings-muted-strong)] dark:text-white/50">未检测到可用的本机字体</p>
              )}
              {visibleFamilies.map((entry) => (
                <InterfaceFontRow
                  key={entry.family}
                  label={entry.family}
                  detail={entry.localizedFamily}
                  previewFamily={entry.family}
                  selected={value.interfaceFontMode === "custom" && value.interfaceFontFamily === entry.family}
                  onSelect={() => selectFamily(entry.family)}
                />
              ))}
            </section>

            {queryHasNoResults && (
              <div className="px-6 py-5 text-[12px] text-[#6e6a62] dark:text-white/60">
                没有匹配「{query.trim()}」的字体。
              </div>
            )}
          </div>
        </>
      )}
      </div>
    </SettingsGroup>
  )
}

function InterfaceFontModeCard({ mode, label, detail, active, onSelect }: { mode: InterfaceFontModeWire; label: string; detail: string; active: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-expanded={mode === "custom" ? active : undefined}
      aria-controls={mode === "custom" ? INTERFACE_FONT_SELECTION_PANEL_ID : undefined}
      onClick={onSelect}
      className={cn(
        "group rounded-2xl border p-[16px] text-left transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a89c87]/40 dark:focus-visible:ring-white/25",
        active
          ? "border-[#817765]/55 bg-[#f1eee7] shadow-sm dark:border-white/40 dark:bg-white/[0.12]"
          : "border-black/[0.06] bg-black/[0.015] hover:border-black/[0.14] hover:bg-black/[0.035] dark:border-white/[0.08] dark:bg-white/[0.025] dark:hover:border-white/[0.16] dark:hover:bg-white/[0.06]",
      )}
    >
      <span className="flex items-center justify-between">
        <span className={cn("text-[15px] font-medium transition-colors", active ? "text-[#38342e] dark:text-[#f4f0e6]" : "text-[#1d1d1f] dark:text-white/90")}>{label}</span>
        <span className="flex items-center gap-1.5">
          {active && <Check aria-hidden="true" className="h-[16px] w-[16px] text-[#675d4f] dark:text-[#f4f0e6]" strokeWidth={2.6} />}
          {mode === "custom" && <ChevronDown aria-hidden="true" className={cn("h-[15px] w-[15px] text-[var(--haven-settings-muted-strong)] transition-transform", active && "rotate-180 dark:text-white/75")} strokeWidth={2} />}
        </span>
      </span>
      {/* 卡片自己用对应字体栈渲染示例，让「现代黑体 / 人文衬线」的差别可见。 */}
      <span style={interfaceFontModePreviewStyle(mode)} className="mt-2 block truncate text-[17px] leading-6 text-[#1d1d1f] dark:text-white/90">栖阅 Haven</span>
      <span className="mt-1 block text-[12px] leading-4 text-[var(--haven-settings-muted-strong)] dark:text-white/50">{detail}</span>
    </button>
  )
}

/** 卡片示例文字的字体栈：系统项使用真实默认栈，预设项明确区分字形。 */
function interfaceFontModePreviewStyle(mode: InterfaceFontModeWire): CSSProperties | undefined {
  if (mode === "sans") return { fontFamily: INTERFACE_FONT_PRESET_STACKS.sans }
  if (mode === "serif") return { fontFamily: INTERFACE_FONT_PRESET_STACKS.serif }
  if (mode === "system") return { fontFamily: "var(--ds-font-interface-fallback)" }
  return undefined
}

/**
 * 字体列表的一行。
 *
 * 行内容**用该字体自己渲染**（`fontFamilyPreviewStyle`），因此「名字写着黑体、
 * 实际长什么样」在列表里就能看到；族名不合法时该行回退默认字体，不会拼出坏 CSS。
 */
function InterfaceFontRow({ label, detail, previewFamily, selected, onSelect, action }: { label: string; detail?: string | null; previewFamily: string; selected: boolean; onSelect: () => void; action?: ReactNode }) {
  return (
    <div className="flex items-center border-b border-black/[0.04] px-4 last:border-b-0">
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn("my-1 flex min-w-0 flex-1 items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a89c87]/35 dark:focus-visible:ring-white/20", selected ? "bg-[#eeeae1] dark:bg-white/[0.10]" : "hover:bg-black/[0.03] dark:hover:bg-white/[0.05]")}
      >
        <span className="min-w-0 flex-1">
          <span style={fontFamilyPreviewStyle(previewFamily)} className="block truncate text-[15px] text-[#1d1d1f] dark:text-white/90">{label}</span>
          {detail && <span className="mt-0.5 block truncate text-[11px] text-[var(--haven-settings-muted-strong)] dark:text-white/45">{detail}</span>}
        </span>
        {selected && <Check aria-hidden="true" className="h-[16px] w-[16px] shrink-0 text-[#675d4f] dark:text-[#e8e2d6]" strokeWidth={2.4} />}
      </button>
      {action}
    </div>
  )
}

/** 导入字体字节数的展示格式。 */
function formatFontByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 资产选择卡片：展示名称和预览，不把内部标识暴露给用户。 */
const APPEARANCE_SELECTED_CARD_CLASS = "border-[var(--haven-settings-primary)] bg-[var(--haven-settings-primary-06)]"

function AppearanceSelectionMark() {
  return (
    <span
      data-selection-mark="true"
      aria-hidden="true"
      className="absolute right-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)] shadow-[0_2px_6px_rgba(0,0,0,0.18)]"
    >
      <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
    </span>
  )
}

function AppearanceAssetRow({
  asset,
  selected,
  onSelect,
  onDelete,
  deleteBlockedReason,
  preview,
  selectedStatus,
}: {
  asset: AppearanceAssetWire
  selected: boolean
  onSelect: () => void
  onDelete: () => void
  deleteBlockedReason: string | null
  preview?: ReactNode
  selectedStatus?: ReactNode
}) {
  const usable = isUsableAppearanceAsset(asset)
  const label = appearanceAssetLabel(asset)
  return (
    <article className={cn(
      "min-w-0 rounded-[14px] border bg-[var(--haven-settings-card)] p-3 transition-colors",
      selected
        ? APPEARANCE_SELECTED_CARD_CLASS
        : "border-[var(--haven-settings-border-subtle)] hover:bg-[var(--haven-settings-card-hover)]",
      !usable && "opacity-70",
    )}>
      <button
        type="button"
        disabled={!usable}
        onClick={onSelect}
        aria-pressed={selected}
        aria-label={`选择${label}`}
        className={cn(
          "block w-full min-w-0 rounded-[10px] text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]",
          !usable && "cursor-not-allowed",
        )}
      >
        <div className="relative mb-3 flex h-[88px] items-center justify-center overflow-hidden rounded-[10px] bg-[var(--haven-settings-sidebar)]">
          {selected && <AppearanceSelectionMark />}
          {preview ?? (
            <div className="flex flex-col items-center gap-2 text-[var(--haven-settings-muted-strong)]">
              <FileText className="h-6 w-6" strokeWidth={1.7} />
              <span className="text-[11px]">界面字体</span>
            </div>
          )}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className={cn("min-w-0 truncate text-[13px]", selected ? "font-semibold text-[var(--haven-settings-primary)]" : "font-medium text-[var(--haven-settings-foreground)]")}>
            {label}
          </span>
          {selected && <span className="shrink-0 text-[10px] font-semibold text-[var(--haven-settings-primary)]">使用中</span>}
        </div>
        {!usable && <span className="mt-1 block text-[11px] text-[var(--haven-settings-muted)]">暂不可用</span>}
      </button>
      <div className="mt-2 flex min-h-[36px] items-center justify-between gap-2">
        <div className="min-w-0 flex-1">{selected ? selectedStatus : null}</div>
        <button
          type="button"
          onClick={onDelete}
          disabled={deleteBlockedReason !== null}
          title={deleteBlockedReason ?? "删除该项目"}
          aria-label={`删除${label}`}
          className="min-h-[36px] shrink-0 rounded-full px-3 text-[12px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-danger-06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-danger-20)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          删除
        </button>
      </div>
    </article>
  )
}

/**
 * 资产操作结果的落点。
 *
 * 三类结果不能用同一副面孔：
 * - `cancelled`（用户自己取消了选择）**不是**故障：用失败的红字加 `role="alert"` 去播报
 *   它，等于把一次正常的放弃说成一次出错，屏幕阅读器还会把它当成需要立刻处理的告警；
 * - `blocked`（资产正在使用中所以不能删）也不是故障，但它要求用户先做点什么，因此按
 *   「提示」呈现而不是中性的静默；
 * - `failure` 才是真的失败：只有它配 `role="alert"` 与危险色。
 */
function AppearanceAssetAction({ action }: { action: AppearanceAssetActionResult | null }) {
  if (!action) return null
  const isFailure = action.kind === "failure"
  return (
    <div
      role={isFailure ? "alert" : "status"}
      className={cn(
        "px-6 py-3 text-[12px] leading-5",
        isFailure
          ? "text-[var(--haven-settings-danger)]"
          : "text-[var(--haven-settings-muted-strong)]",
      )}
    >
      {action.message}
    </div>
  )
}

const APPEARANCE_IMPORT_CARD_CLASS = "flex min-h-[156px] w-full flex-col items-center justify-center gap-3 rounded-[14px] border border-dashed border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] px-3 py-4 text-center transition-colors hover:border-[var(--haven-settings-primary-35)] hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)] disabled:cursor-not-allowed disabled:opacity-50"

/** 仅供壁纸宫格使用；界面字体不再按文件上传卡片展示。 */
function AppearanceAssetImportCard({
  title,
  description,
  pending,
  onClick,
}: {
  title: string
  description: string
  pending: boolean
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} disabled={pending} className={APPEARANCE_IMPORT_CARD_CLASS}>
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--haven-settings-sidebar)] text-[var(--haven-settings-primary)]">
        <Upload className="h-[17px] w-[17px]" strokeWidth={1.9} />
      </span>
      <span className="min-w-0 w-full max-w-full text-center">
        <span className="block text-center text-[13px] font-semibold text-[var(--haven-settings-foreground)]">{pending ? "正在导入…" : title}</span>
        <span className="mt-1 block text-center text-[11px] leading-4 text-[var(--haven-settings-muted)]">{description}</span>
      </span>
    </button>
  )
}

type AppearanceFontPreviewChoice =
  | { kind: "preset"; preset: UiFontPresetWire }
  | { kind: "system"; family: string }
  | { kind: "asset"; assetId: string }

type AppearanceFontAssetPreview =
  | { status: "idle" }
  | { status: "loading"; assetId: string }
  | { status: "ready"; assetId: string; family: string }
  | { status: "error"; assetId: string }

const SYSTEM_FONT_RESULT_LIMIT = 80
const EMPTY_SYSTEM_FONTS: SystemFontEntry[] = []

export function AppearanceFontPicker({
  title,
  description,
  assets,
  loading,
  error,
  selectedAssetId,
  preset,
  family,
  pending,
  onImport,
  onSelectPreset,
  onSelectSystemFont,
  onSelectAsset,
  onDelete,
  blockedReasonFor,
  action,
}: {
  title: string
  description: string
  assets: AppearanceAssetWire[]
  loading: boolean
  error: string | null
  selectedAssetId: string | null
  preset: UiFontPresetWire
  family: string | null
  pending: boolean
  onImport: () => void
  onSelectPreset: (preset: UiFontPresetWire) => void
  onSelectSystemFont: (family: string) => void
  onSelectAsset: (assetId: string) => void
  onDelete: (assetId: string) => void
  blockedReasonFor: (assetId: string) => string | null
  action: AppearanceAssetActionResult | null
}) {
  const [catalog, setCatalog] = useState<SystemFontCatalogResult | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [fontSearch, setFontSearch] = useState("")
  const [pickerOpen, setPickerOpen] = useState(false)
  const [activeFontIndex, setActiveFontIndex] = useState(0)
  const [previewChoice, setPreviewChoice] = useState<AppearanceFontPreviewChoice | null>(null)
  const [assetPreview, setAssetPreview] = useState<AppearanceFontAssetPreview>({ status: "idle" })
  const comboRef = useRef<HTMLDivElement>(null)
  const catalogRequestRef = useRef(0)
  const catalogLoadingRef = useRef(false)
  const inputId = useId()
  const listboxId = useId()

  const loadCatalog = (retry = false) => {
    if (catalogLoadingRef.current || (!retry && catalog !== null)) return
    catalogLoadingRef.current = true
    const requestId = ++catalogRequestRef.current
    setCatalogLoading(true)
    void querySystemFontCatalog()
      .then((result) => {
        if (requestId !== catalogRequestRef.current) return
        setCatalog(result)
        setActiveFontIndex(-1)
      })
      .catch(() => {
        if (requestId === catalogRequestRef.current) setCatalog({ status: "error" })
      })
      .finally(() => {
        if (requestId !== catalogRequestRef.current) return
        catalogLoadingRef.current = false
        setCatalogLoading(false)
      })
  }

  useEffect(() => () => {
    catalogRequestRef.current += 1
  }, [])

  const openPicker = () => {
    setPickerOpen(true)
    setFontSearch("")
    setActiveFontIndex(-1)
    if (catalog === null) loadCatalog()
  }

  useEffect(() => {
    if (!pickerOpen) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !comboRef.current?.contains(event.target)) {
        setPickerOpen(false)
        setFontSearch("")
        setPreviewChoice(null)
      }
    }
    document.addEventListener("pointerdown", closeOutside)
    return () => document.removeEventListener("pointerdown", closeOutside)
  }, [pickerOpen])

  const catalogFonts = catalog?.status === "ready" ? catalog.fonts : EMPTY_SYSTEM_FONTS
  const matchingFonts = useMemo(
    () => searchSystemFonts(catalogFonts, fontSearch),
    [catalogFonts, fontSearch],
  )
  const visibleFonts = matchingFonts.slice(0, SYSTEM_FONT_RESULT_LIMIT)
  const selectedPreview: AppearanceFontPreviewChoice = selectedAssetId
    ? { kind: "asset", assetId: selectedAssetId }
    : preset === "custom_system" && family
      ? { kind: "system", family }
      : { kind: "preset", preset }
  const specimenChoice = previewChoice ?? selectedPreview
  const previewAssetId = specimenChoice.kind === "asset" ? specimenChoice.assetId : null

  useEffect(() => {
    if (!previewAssetId) {
      return
    }
    let active = true
    let dispose: (() => void) | null = null
    setAssetPreview({ status: "loading", assetId: previewAssetId })
    void installAppearanceFontPreview(previewAssetId)
      .then((result) => {
        if (!active) {
          result?.cleanup()
          return
        }
        if (!result) {
          setAssetPreview({ status: "error", assetId: previewAssetId })
          return
        }
        dispose = result.cleanup
        setAssetPreview({ status: "ready", assetId: previewAssetId, family: result.family })
      })
      .catch(() => {
        if (active) setAssetPreview({ status: "error", assetId: previewAssetId })
      })
    return () => {
      active = false
      dispose?.()
    }
  }, [previewAssetId])

  const specimenFontFamily = specimenChoice.kind === "asset"
    ? assetPreview.status === "ready" && assetPreview.assetId === specimenChoice.assetId
      ? `"${assetPreview.family}", var(--haven-font-ui-system)`
      : uiFontCssStack(preset, family)
    : specimenChoice.kind === "system"
      ? uiFontCssStack("custom_system", specimenChoice.family)
      : uiFontCssStack(specimenChoice.preset, null)

  const chooseSystemFont = (font: SystemFontEntry) => {
    onSelectSystemFont(font.family)
    setPickerOpen(false)
    setFontSearch("")
    setPreviewChoice(null)
  }

  const handleFontKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault()
      setPickerOpen(false)
      setFontSearch("")
      setPreviewChoice(null)
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      if (!pickerOpen) {
        openPicker()
        return
      }
      if (visibleFonts.length === 0) return
      const nextIndex = activeFontIndex < 0
        ? event.key === "ArrowDown" ? 0 : visibleFonts.length - 1
        : event.key === "ArrowDown"
          ? Math.min(activeFontIndex + 1, visibleFonts.length - 1)
          : Math.max(activeFontIndex - 1, 0)
      const nextFont = visibleFonts[nextIndex]
      setActiveFontIndex(nextIndex)
      if (nextFont) setPreviewChoice({ kind: "system", family: nextFont.family })
      return
    }
    if (event.key === "Enter" && pickerOpen) {
      const activeFont = visibleFonts[activeFontIndex] ?? visibleFonts[0]
      if (activeFont) {
        event.preventDefault()
        chooseSystemFont(activeFont)
      }
    }
  }

  return (
    <SettingsGroup title={title} description={description}>
      <div className="px-6 py-5">
        <div role="group" aria-label="界面字体预设" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {UI_FONT_PRESETS.map((option) => {
            const selected = selectedAssetId === null && preset === option.id
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={selected}
                aria-expanded={option.id === "custom_system" ? pickerOpen : undefined}
                onClick={() => {
                  if (option.id === "custom_system") {
                    openPicker()
                    return
                  }
                  setPickerOpen(false)
                  setPreviewChoice(null)
                  onSelectPreset(option.id)
                }}
                onMouseEnter={() => setPreviewChoice({ kind: "preset", preset: option.id })}
                onMouseLeave={() => setPreviewChoice(null)}
                onFocus={() => setPreviewChoice({ kind: "preset", preset: option.id })}
                onBlur={() => setPreviewChoice(null)}
                className={cn(
                  "flex min-h-[46px] min-w-0 flex-col items-start justify-center rounded-[10px] border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]",
                  selected
                    ? "border-[var(--haven-settings-primary-40)] bg-[var(--haven-settings-card-hover)]"
                    : "border-[var(--haven-settings-border-subtle)] hover:bg-[var(--haven-settings-card-hover)]",
                )}
              >
                <span className="block max-w-full truncate text-[12px] font-semibold text-[var(--haven-settings-foreground)]">{option.label}</span>
                <span className="mt-0.5 block max-w-full truncate text-[10px] text-[var(--haven-settings-muted)]">{option.sample}</span>
              </button>
            )
          })}
        </div>

        {(pickerOpen || preset === "custom_system" || selectedAssetId !== null) && (
          <div className="mt-4" ref={comboRef}>
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="relative min-w-0">
                <label htmlFor={inputId} className="sr-only">搜索本机字体名称或拼音</label>
                <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--haven-settings-muted)]" />
                <input
                  id={inputId}
                  role="combobox"
                  aria-label="搜索本机字体名称或拼音"
                  aria-autocomplete="list"
                  aria-expanded={pickerOpen}
                  aria-controls={pickerOpen ? listboxId : undefined}
                  aria-activedescendant={pickerOpen && visibleFonts[activeFontIndex] ? `${listboxId}-option-${activeFontIndex}` : undefined}
                  autoComplete="off"
                  spellCheck={false}
                  value={pickerOpen ? fontSearch : selectedAssetId ? "" : family ?? ""}
                  placeholder="搜索字体名称或拼音"
                  onFocus={openPicker}
                  onChange={(event) => {
                    setFontSearch(event.target.value)
                    setActiveFontIndex(-1)
                    setPickerOpen(true)
                    setPreviewChoice(null)
                    if (catalog === null) loadCatalog()
                  }}
                  onKeyDown={handleFontKeyDown}
                  className="min-h-[44px] w-full rounded-[10px] border border-[var(--haven-settings-control-border)] bg-[var(--haven-settings-control)] pl-10 pr-3 text-[13px] text-[var(--haven-settings-foreground)] outline-none placeholder:text-[var(--haven-settings-muted)] focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary)]"
                />
              </div>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setPickerOpen(false)
                  onImport()
                }}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] border border-[var(--haven-settings-control-border)] px-3 text-[12px] font-semibold text-[var(--haven-settings-muted-strong)] transition-colors hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus aria-hidden="true" className="h-4 w-4" strokeWidth={1.9} />
                {pending ? "正在导入…" : "导入本地字体"}
              </button>
            </div>

            {pickerOpen && (
              <div className="mt-2 overflow-hidden rounded-[10px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)]">
                {catalogLoading ? (
                  <p role="status" className="px-3 py-3 text-[12px] text-[var(--haven-settings-muted)]">正在读取本机字体…</p>
                ) : catalog?.status === "unsupported" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                    <p className="text-[12px] leading-5 text-[var(--haven-settings-muted-strong)]">当前环境暂不支持搜索本机字体；你仍可使用上方预设或导入字体文件。</p>
                    <button type="button" onClick={() => loadCatalog(true)} className="min-h-[36px] shrink-0 rounded-full px-3 text-[12px] font-semibold text-[var(--haven-settings-primary)] hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]">重试</button>
                  </div>
                ) : catalog?.status === "denied" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                    <p className="text-[12px] leading-5 text-[var(--haven-settings-muted-strong)]">没有获得读取本机字体的权限；检查系统权限后可以重试。</p>
                    <button type="button" onClick={() => loadCatalog(true)} className="min-h-[36px] shrink-0 rounded-full px-3 text-[12px] font-semibold text-[var(--haven-settings-primary)] hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]">重试</button>
                  </div>
                ) : catalog?.status === "error" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                    <p role="alert" className="text-[12px] leading-5 text-[var(--haven-settings-danger)]">读取本机字体失败，请稍后重试。</p>
                    <button type="button" onClick={() => loadCatalog(true)} className="min-h-[36px] shrink-0 rounded-full px-3 text-[12px] font-semibold text-[var(--haven-settings-primary)] hover:bg-[var(--haven-settings-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]">重试</button>
                  </div>
                ) : catalog?.status === "ready" && catalog.fonts.length === 0 ? (
                  <p className="px-3 py-3 text-[12px] text-[var(--haven-settings-muted-strong)]">没有检测到可用字体。</p>
                ) : visibleFonts.length === 0 ? (
                  <p className="px-3 py-3 text-[12px] text-[var(--haven-settings-muted-strong)]">没有找到匹配的字体，试试英文名或拼音。</p>
                ) : (
                  <>
                    <p className="px-3 py-2 text-[11px] text-[var(--haven-settings-muted)]">
                      {matchingFonts.length > SYSTEM_FONT_RESULT_LIMIT
                        ? `找到 ${matchingFonts.length} 款字体，仅显示前 ${SYSTEM_FONT_RESULT_LIMIT} 款，请继续搜索缩小范围。`
                        : `找到 ${matchingFonts.length} 款字体`}
                    </p>
                    <div
                      id={listboxId}
                      role="listbox"
                      aria-label="本机字体"
                      onMouseLeave={() => {
                        setActiveFontIndex(-1)
                        setPreviewChoice(null)
                      }}
                      className="max-h-56 overflow-y-auto border-t border-[var(--haven-settings-border-subtle)] py-1"
                    >
                      {visibleFonts.map((font, index) => (
                        <div
                          key={font.family}
                          id={`${listboxId}-option-${index}`}
                          role="option"
                          aria-selected={font.family === family && selectedAssetId === null}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => {
                            setActiveFontIndex(index)
                            setPreviewChoice({ kind: "system", family: font.family })
                          }}
                          onClick={() => chooseSystemFont(font)}
                          className={cn(
                            "cursor-pointer px-3 py-2 text-[13px] outline-none",
                            index === activeFontIndex
                              ? "bg-[var(--haven-settings-card-hover)] text-[var(--haven-settings-foreground)]"
                              : "text-[var(--haven-settings-muted-strong)] hover:bg-[var(--haven-settings-card-hover)]",
                          )}
                          style={{ fontFamily: uiFontCssStack("custom_system", font.family) }}
                        >
                          <span className="block truncate">{font.family}</span>
                          {font.fullName !== font.family && <span className="mt-0.5 block truncate text-[10px] text-[var(--haven-settings-muted)]">{font.fullName}</span>}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="mt-4 rounded-[10px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-sidebar)] px-4 py-3">
          <p className="text-[10px] font-semibold tracking-[0.08em] text-[var(--haven-settings-muted)]">排版预览</p>
          <p className="mt-2 text-[15px] font-semibold leading-6 text-[var(--haven-settings-foreground)]" style={{ fontFamily: specimenFontFamily }}>栖阅 · 沉浸阅读体验 0123 Aa</p>
          <p className="mt-1 text-[14px] leading-6 text-[var(--haven-settings-muted-strong)]" style={{ fontFamily: specimenFontFamily }}>白日依山尽，黄河入海流。</p>
          {specimenChoice.kind === "asset" && assetPreview.status === "loading" && assetPreview.assetId === specimenChoice.assetId && (
            <p role="status" className="mt-1 text-[11px] text-[var(--haven-settings-muted)]">正在载入字体预览…</p>
          )}
          {specimenChoice.kind === "asset" && assetPreview.status === "error" && assetPreview.assetId === specimenChoice.assetId && (
            <p role="status" className="mt-1 text-[11px] text-[var(--haven-settings-muted)]">暂时无法预览这款字体，保存后会按可用字体显示。</p>
          )}
        </div>

        <div className="mt-4 border-t border-[var(--haven-settings-border-subtle)] pt-3">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h4 className="text-[12px] font-semibold text-[var(--haven-settings-foreground)]">已导入字体</h4>
            <span className="text-[11px] text-[var(--haven-settings-muted)]">{assets.length}</span>
          </div>
          {loading && <p role="status" className="py-2 text-[12px] text-[var(--haven-settings-muted)]">正在读取字体…</p>}
          {error && <p role="alert" className="py-2 text-[12px] text-[var(--haven-settings-danger)]">{error}</p>}
          {!loading && !error && assets.length === 0 && (
            <p className="rounded-[9px] border border-dashed border-[var(--haven-settings-border-subtle)] px-3 py-3 text-[12px] text-[var(--haven-settings-muted)]">尚未导入字体</p>
          )}
          {assets.length > 0 && (
            <ul aria-label="已导入字体列表" className="divide-y divide-[var(--haven-settings-border-subtle)] overflow-hidden rounded-[10px] border border-[var(--haven-settings-border-subtle)]">
              {assets.map((asset) => {
                const label = appearanceAssetLabel(asset)
                const selected = asset.assetId === selectedAssetId
                const usable = isUsableAppearanceAsset(asset)
                const deleteBlockedReason = blockedReasonFor(asset.assetId)
                return (
                  <li key={asset.assetId} className={cn("flex min-w-0 items-center gap-2 px-3 py-1.5", selected && "bg-[var(--haven-settings-card-hover)]")}>
                    <button
                      type="button"
                      disabled={!usable}
                      aria-pressed={selected}
                      aria-label={`选择${label}`}
                      onClick={() => onSelectAsset(asset.assetId)}
                      onMouseEnter={() => setPreviewChoice({ kind: "asset", assetId: asset.assetId })}
                      onMouseLeave={() => setPreviewChoice(null)}
                      onFocus={() => setPreviewChoice({ kind: "asset", assetId: asset.assetId })}
                      onBlur={() => setPreviewChoice(null)}
                      className="flex min-h-[42px] min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="min-w-0 truncate text-[13px] font-medium text-[var(--haven-settings-foreground)]">{label}</span>
                      <span className="shrink-0 text-[11px] text-[var(--haven-settings-muted)]">{!usable ? "暂不可用" : selected ? "使用中" : "选择"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete(asset.assetId)}
                      disabled={deleteBlockedReason !== null}
                      title={deleteBlockedReason ?? `删除${label}`}
                      aria-label={`删除${label}`}
                      className="min-h-[40px] shrink-0 rounded-full px-3 text-[12px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-danger-06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-danger-20)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      删除
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
      <AppearanceAssetAction action={action} />
    </SettingsGroup>
  )
}

function AppearanceWallpaperThumbnail({
  asset,
  reducedMotion,
  retryEpoch,
  selected,
  onPreviewError,
}: {
  asset: AppearanceAssetWire
  reducedMotion: boolean
  retryEpoch: number
  selected: boolean
  onPreviewError?: (uri: string) => void
}) {
  const uri = appearanceAssetRequestUri(asset.assetId)
  const [failedPreview, setFailedPreview] = useState<{ uri: string; epoch: number } | null>(null)
  const failed = uri !== null && failedPreview?.uri === uri && failedPreview.epoch === retryEpoch
  const dynamicSuppressed = selected && reducedMotion && asset.kind === "dynamic_wallpaper"
  const dynamicNotSelected = !selected && asset.kind === "dynamic_wallpaper"
  const usable = isUsableAppearanceAsset(asset)

  useEffect(() => {
    if (selected && failed && uri) onPreviewError?.(uri)
  }, [failed, onPreviewError, selected, uri])

  if (!uri || failed || dynamicSuppressed || dynamicNotSelected || !usable) {
    const copy = !usable
      ? "暂不可用"
      : dynamicSuppressed
        ? "减少动效已开启"
        : dynamicNotSelected
          ? "视频壁纸"
          : !uri
            ? "桌面端可预览"
            : "暂时无法预览"
    return (
      <div className="flex h-[88px] items-center justify-center rounded-[10px] bg-[var(--haven-settings-sidebar)] px-2 text-center text-[11px] text-[var(--haven-settings-muted)]">
        {dynamicNotSelected
          ? <span className="flex flex-col items-center gap-1"><PlaySquare className="h-5 w-5" strokeWidth={1.7} /><span>{copy}</span></span>
          : copy}
      </div>
    )
  }

  const handleError = () => setFailedPreview({ uri, epoch: retryEpoch })

  return asset.kind === "dynamic_wallpaper" ? (
    <video
      src={uri}
      aria-label={selected ? "当前动态壁纸预览" : `${appearanceAssetLabel(asset)}预览`}
      aria-hidden={!selected}
      autoPlay
      muted
      loop
      playsInline
      tabIndex={-1}
      onError={handleError}
      className="h-[88px] w-full object-cover"
    />
  ) : (
    <img
      src={uri}
      alt={selected ? "当前静态壁纸预览" : `${appearanceAssetLabel(asset)}预览`}
      onError={handleError}
      className="h-[88px] w-full object-cover"
    />
  )
}

/** 壁纸卡片直接承载预览和选择；预览地址只由受控资产 ID 生成。 */
export function AppearanceWallpaperGroup({
  assets,
  loading,
  error,
  selection,
  pending,
  onImport,
  onSelect,
  onDelete,
  blockedReasonFor,
  reducedMotion,
  action,
}: {
  assets: AppearanceAssetLists | null
  loading: boolean
  error: string | null
  selection: WallpaperSelection
  pending: boolean
  onImport: (kind: AppearanceAssetKindWire) => void
  onSelect: (selection: WallpaperSelection) => void
  onDelete: (assetId: string) => void
  blockedReasonFor: (assetId: string) => string | null
  reducedMotion: boolean
  action: AppearanceAssetActionResult | null
}) {
  const selectedId = selection.kind === "none" ? null : selection.assetId
  // 首页与设置页预览共享受控资源 ID；浏览器预览没有真实壁纸字节。
  const previewUri = selectedId ? appearanceAssetRequestUri(selectedId) : null
  const staticAssets = assets?.staticWallpapers ?? []
  const dynamicAssets = assets?.dynamicWallpapers ?? []
  // 失败记在当前选中的壁纸和重试代数上；其它卡片只在卡片内部回退。
  const retryEpoch = useWallpaperRetryEpoch()
  const homeWallpaperFailure = useHomeWallpaperFailure()
  const [failedPreview, setFailedPreview] = useState<{ uri: string; epoch: number } | null>(null)
  const previewUnavailable =
    previewUri !== null &&
    failedPreview !== null &&
    failedPreview.uri === previewUri &&
    failedPreview.epoch === retryEpoch
  const homeWallpaperUnavailable =
    previewUri !== null &&
    homeWallpaperFailure !== null &&
    homeWallpaperFailure.uri === previewUri &&
    homeWallpaperFailure.epoch === retryEpoch
  // 减少动效开启时不渲染动态视频。
  const dynamicPreviewSuppressed = reducedMotion && selection.kind === "dynamic"
  // 抑制态不是一次读取失败：那里没有可重试的东西，给一个重试按钮只会是假动作。
  const canRetryPreview = (previewUnavailable || homeWallpaperUnavailable) && !dynamicPreviewSuppressed
  const previewFailed = useCallback((uri: string) => {
    setFailedPreview((current) =>
      current?.uri === uri && current.epoch === retryEpoch
        ? current
        : { uri, epoch: retryEpoch },
    )
  }, [retryEpoch])
  const retryButton = canRetryPreview ? (
    <button
      type="button"
      onClick={requestWallpaperRetry}
      className="inline-flex shrink-0 items-center gap-[6px] rounded-full border border-[var(--haven-settings-control-border)] px-[11px] py-[6px] text-[12px] font-semibold text-[var(--haven-settings-primary)] transition-colors hover:bg-[var(--haven-settings-primary-06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary)]"
    >
      <RefreshCw className="h-[13px] w-[13px]" strokeWidth={2} />
      重试预览
    </button>
  ) : null
  const empty = assets !== null && !loading && error === null && staticAssets.length === 0 && dynamicAssets.length === 0
  const importPending = pending === true

  const wallpaperDescription = empty
    ? "还没有首页壁纸，导入图片或视频后可从下方选择。减少动效开启时，动态壁纸会暂停。"
    : "选择图片或视频作为首页背景。减少动效开启时，动态壁纸会暂停。"

  return (
    <SettingsGroup title="首页壁纸" features={["appearance.wallpaper"]} description={wallpaperDescription}>
      {loading && <p role="status" className="px-6 pt-4 text-[12px] text-[var(--haven-settings-muted)]">正在读取壁纸…</p>}
      {error && <p role="alert" className="px-6 pt-4 text-[12px] text-[var(--haven-settings-danger)]">{error}</p>}
      <div className="px-6 py-5">
        <div role="group" aria-label="首页壁纸选择" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => onSelect({ kind: "none" })}
            aria-label="不使用壁纸"
            aria-pressed={selection.kind === "none"}
            className={cn(
              "relative min-h-[156px] min-w-0 rounded-[14px] border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]",
              selection.kind === "none"
                ? APPEARANCE_SELECTED_CARD_CLASS
                : "border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] hover:bg-[var(--haven-settings-card-hover)]",
            )}
          >
            <span className="relative mb-3 flex h-[88px] items-center justify-center rounded-[10px] bg-[var(--haven-settings-sidebar)]">
              {selection.kind === "none" && <AppearanceSelectionMark />}
              <Home className="h-6 w-6 text-[var(--haven-settings-muted-strong)]" strokeWidth={1.7} />
            </span>
            <span className="block truncate text-[13px] font-semibold text-[var(--haven-settings-foreground)]">不使用壁纸</span>
            <span className="mt-1 block text-[11px] text-[var(--haven-settings-muted)]">{selection.kind === "none" ? "当前使用" : "保留首页原有背景"}</span>
          </button>
          <AppearanceAssetImportCard
            title="导入图片"
            description="支持 JPG、PNG、WebP 格式"
            pending={importPending}
            onClick={() => onImport("static_wallpaper")}
          />
          <AppearanceAssetImportCard
            title="导入视频"
            description="支持 MP4、WebM 格式"
            pending={importPending}
            onClick={() => onImport("dynamic_wallpaper")}
          />
          {staticAssets.map((asset) => {
            const selected = selection.kind === "static" && asset.assetId === selectedId
            const failed = selected && previewUnavailable
            const homeFailed = selected && homeWallpaperUnavailable
            const status = (failed || homeFailed) ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] leading-4 text-[var(--haven-settings-muted)]">
                  {failed ? "当前壁纸暂时不可用。" : "首页背景暂时无法显示。"}
                </span>
                {retryButton}
              </div>
            ) : null
            return (
              <AppearanceAssetRow
                key={asset.assetId}
                asset={asset}
                selected={selected}
                preview={<AppearanceWallpaperThumbnail asset={asset} reducedMotion={reducedMotion} retryEpoch={retryEpoch} selected={selected} onPreviewError={previewFailed} />}
                selectedStatus={status}
                onSelect={() => onSelect({ kind: "static", assetId: asset.assetId })}
                onDelete={() => onDelete(asset.assetId)}
                deleteBlockedReason={blockedReasonFor(asset.assetId)}
              />
            )
          })}
          {dynamicAssets.map((asset) => {
            const selected = selection.kind === "dynamic" && asset.assetId === selectedId
            const failed = selected && previewUnavailable
            const homeFailed = selected && homeWallpaperUnavailable
            const status = (failed || homeFailed) ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] leading-4 text-[var(--haven-settings-muted)]">
                  {failed ? "当前壁纸暂时不可用。" : "首页背景暂时无法显示。"}
                </span>
                {retryButton}
              </div>
            ) : null
            return (
              <AppearanceAssetRow
                key={asset.assetId}
                asset={asset}
                selected={selected}
                preview={<AppearanceWallpaperThumbnail asset={asset} reducedMotion={reducedMotion} retryEpoch={retryEpoch} selected={selected} onPreviewError={previewFailed} />}
                selectedStatus={status}
                onSelect={() => onSelect({ kind: "dynamic", assetId: asset.assetId })}
                onDelete={() => onDelete(asset.assetId)}
                deleteBlockedReason={blockedReasonFor(asset.assetId)}
              />
            )
          })}
        </div>
        <AppearanceAssetAction action={action} />
      </div>
    </SettingsGroup>
  )
}

type LayoutPreviewModule = { module: string; size: string; row: number; column: number }

function LayoutWireframePreview({
  ariaLabel,
  columns,
  placements,
  labelFor,
  spanFor,
}: {
  ariaLabel: string
  columns: number
  placements: readonly LayoutPreviewModule[]
  labelFor: (module: string) => string
  spanFor: (size: string) => number
}) {
  return (
    <div className="mx-6 my-4 rounded-[12px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-sidebar)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-[11px] font-semibold text-[var(--haven-settings-muted-strong)]">实时布局示意</span>
        <span className="text-[10px] text-[var(--haven-settings-muted)]">模块顺序与宽度会即时反映在这里</span>
      </div>
      {placements.length === 0 ? (
        <div role="img" aria-label={ariaLabel} className="mt-3 flex min-h-[72px] items-center justify-center rounded-[10px] border border-dashed border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-control)] p-3 text-center text-[11px] text-[var(--haven-settings-muted)]">
          目前没有显示的模块
        </div>
      ) : (
        <div
          role="img"
          aria-label={ariaLabel}
          className="mt-3 grid gap-2 rounded-[12px] bg-[var(--haven-settings-control)] p-3"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: "28px" }}
        >
          {placements.map((placement) => (
            <span
              key={placement.module}
              data-layout-preview-module=""
              className="flex min-w-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--haven-settings-primary-20)] bg-[var(--haven-settings-primary-06)] px-1.5 text-[9px] font-medium text-[var(--haven-settings-muted-strong)]"
              style={{
                gridColumn: `${placement.column + 1} / span ${Math.max(1, spanFor(placement.size))}`,
                gridRow: placement.row + 1,
              }}
            >
              <span className="truncate">{labelFor(placement.module)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function LayoutWidthControl<T extends string>({
  value,
  options,
  columns,
  spanFor,
  moduleLabel,
  disabled,
  onChange,
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  columns: number
  spanFor: (size: T) => number
  moduleLabel: string
  disabled: boolean
  onChange: (value: T) => void
}) {
  return (
    <div role="group" aria-label={`${moduleLabel}显示宽度`} className="flex shrink-0 items-center gap-1 rounded-[10px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-sidebar)] p-1">
      {options.map((option) => {
        const selected = value === option.value
        const gridColumns = Math.max(1, columns)
        const span = Math.min(gridColumns, Math.max(1, spanFor(option.value)))
        return (
          <button
            key={option.value}
            type="button"
            aria-label={`${moduleLabel}：${option.label}`}
            aria-pressed={selected}
            title={option.label}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "flex min-h-[42px] min-w-[53px] flex-col items-center justify-center gap-1 rounded-[7px] px-1.5 text-[9px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)] disabled:cursor-not-allowed disabled:opacity-40",
              selected
                ? "bg-[var(--haven-settings-card)] text-[var(--haven-settings-foreground)] shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                : "text-[var(--haven-settings-muted)] hover:bg-[var(--haven-settings-card-hover)] hover:text-[var(--haven-settings-foreground)]",
            )}
          >
            <span
              aria-hidden="true"
              data-layout-width-track=""
              className="relative block h-[9px] w-[32px] overflow-hidden rounded-[3px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-control)]"
            >
              <span
                data-layout-width-fill=""
                className={cn(
                  "absolute inset-y-0 left-0 rounded-[2px] transition-[width,background-color]",
                  selected ? "bg-[var(--haven-settings-primary)]" : "bg-[var(--haven-settings-muted-strong)]",
                )}
                style={{ width: String((span / gridColumns) * 100) + "%" }}
              />
            </span>
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function LayoutEditorRow<TModule extends string, TSize extends string>({
  module,
  label,
  description,
  visible,
  size,
  sizeOptions,
  columns,
  spanFor,
  visibleIndex,
  canEdit,
  isSaving,
  isDragging,
  isDropTarget,
  onResize,
  onVisibilityChange,
  onReorder,
  onDragStart,
  onDragEnd,
  onDragEnter,
  onDrop,
}: {
  module: TModule
  label: string
  description: string
  visible: boolean
  size: TSize
  sizeOptions: ReadonlyArray<{ value: TSize; label: string }>
  columns: number
  spanFor: (size: TSize) => number
  visibleIndex: number
  canEdit: boolean
  isSaving: boolean
  isDragging: boolean
  isDropTarget: boolean
  onResize: (size: TSize) => void
  onVisibilityChange: (visible: boolean) => void
  onReorder: (targetVisibleIndex: number) => void
  onDragStart: (module: TModule) => void
  onDragEnd: () => void
  onDragEnter: (module: TModule) => void
  onDrop: (event: DragEvent<HTMLDivElement>) => void
}) {
  const canReorder = canEdit && !isSaving && visible
  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!canReorder) return
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0
    if (delta === 0) return
    event.preventDefault()
    onReorder(Math.max(0, visibleIndex + delta))
  }

  return (
    <div
      data-layout-module-row={module}
      onDragOver={(event) => {
        if (!canReorder || !isDragging) return
        event.preventDefault()
        event.dataTransfer.dropEffect = "move"
      }}
      onDragEnter={() => { if (canReorder && isDragging) onDragEnter(module) }}
      onDrop={(event) => {
        if (!canReorder || !isDragging) return
        event.preventDefault()
        onDrop(event)
      }}
      className={cn(
        "flex min-h-[76px] flex-wrap items-center gap-3 border-b border-black/[0.04] px-6 py-3 last:border-b-0",
        isDropTarget && "border-t-2 border-t-[var(--haven-settings-primary)] bg-[var(--haven-settings-primary-06)]",
        isDragging && "opacity-60",
      )}
    >
      <div
        data-layout-static-controls=""
        className={cn(
          "flex min-w-0 flex-1 flex-wrap items-center gap-3 transition-opacity",
          !visible && "pointer-events-none opacity-40",
        )}
      >
      <div
        role="button"
        tabIndex={canReorder ? 0 : -1}
        draggable={canReorder}
        aria-disabled={!canReorder}
        aria-label={`拖动或用方向键调整${label}顺序`}
        aria-description="可拖动此手柄排序；聚焦后按键盘上下方向键调整顺序。"
        aria-keyshortcuts="ArrowUp ArrowDown"
        title={canReorder ? "拖动排序，也可聚焦后按上下方向键调整" : "仅显示中的模块可以排序"}
        onKeyDown={onHandleKeyDown}
        onDragStart={(event) => {
          if (!canReorder) {
            event.preventDefault()
            return
          }
          event.dataTransfer.effectAllowed = "move"
          event.dataTransfer.setData("text/plain", module)
          onDragStart(module)
        }}
        onDragEnd={onDragEnd}
        className={cn(
          "flex h-11 w-11 shrink-0 cursor-grab items-center justify-center rounded-[9px] border border-transparent text-[var(--haven-settings-muted)] transition-colors hover:border-[var(--haven-settings-border-subtle)] hover:bg-[var(--haven-settings-sidebar)] hover:text-[var(--haven-settings-foreground)] active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]",
          !canReorder && "cursor-not-allowed",
          !canReorder && visible && "opacity-35",
        )}
      >
        <GripVertical aria-hidden="true" className="h-[18px] w-[18px]" strokeWidth={2} />
      </div>
      <div className="min-w-[150px] min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold text-[var(--haven-settings-foreground)]">{label}</p>
        <p className="mt-[2px] truncate text-[11px] text-[var(--haven-settings-muted)]">{description}</p>
      </div>
      <div className="shrink-0">
        <LayoutWidthControl
          value={size}
          options={sizeOptions}
          columns={columns}
          spanFor={spanFor}
          moduleLabel={label}
          disabled={!canEdit || isSaving || !visible}
          onChange={onResize}
        />
      </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Toggle
          checked={visible}
          onChange={onVisibilityChange}
          label={`显示${label}`}
          disabled={!canEdit || isSaving}
        />
      </div>
    </div>
  )
}

function layoutDropIndex(
  modules: readonly { module: string; visible: boolean }[],
  sourceModule: string,
  targetModule: string,
  afterTarget: boolean,
): number | null {
  const visible = modules.filter((entry) => entry.visible)
  const sourceIndex = visible.findIndex((entry) => entry.module === sourceModule)
  const targetIndex = visible.findIndex((entry) => entry.module === targetModule)
  if (sourceIndex < 0 || targetIndex < 0) return null
  let targetPosition = targetIndex + (afterTarget ? 1 : 0)
  if (sourceIndex < targetPosition) targetPosition -= 1
  return Math.max(0, Math.min(targetPosition, visible.length - 1))
}

function LayoutEditorActions({
  sectionName,
  label,
  status,
  isDirty,
  isSaving,
  canEdit,
  layoutRevisionKnown,
  onSave,
  onReset,
  onReload,
}: {
  sectionName: string
  label: string
  status: string
  isDirty: boolean
  isSaving: boolean
  canEdit: boolean
  layoutRevisionKnown: boolean
  onSave: () => void
  onReset: () => void
  onReload: () => void
}) {
  const canSave = canEdit && isDirty && !isSaving
  const showReload = status === "conflict" || status === "error"
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.04] px-6 py-3">
      <p role="status" className={cn(
        "text-[12px]",
        status === "conflict" || status === "error" || status === "save-error"
          ? "text-[var(--haven-settings-danger)]"
          : "text-[var(--haven-settings-muted-strong)]",
      )}>{label}</p>
      <div className="flex items-center gap-3">
        {showReload && (
          <button type="button" onClick={onReload} className="min-h-9 rounded-lg px-2 text-[12px] font-semibold text-[var(--haven-settings-primary)] hover:bg-[var(--haven-settings-primary-06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]">重新加载</button>
        )}
        <button type="button" onClick={onReset} disabled={isSaving || !layoutRevisionKnown} className="min-h-9 rounded-lg px-2 text-[12px] font-medium text-[var(--haven-settings-muted)] transition-colors hover:bg-[var(--haven-settings-card-hover)] hover:text-[var(--haven-settings-foreground)] disabled:cursor-not-allowed disabled:opacity-40">恢复默认</button>
        <button
          type="button"
          aria-label={`保存${sectionName}布局`}
          title={canSave ? "保存当前布局" : isSaving ? "正在保存" : isDirty ? "请先重新读取布局后再保存" : "没有未保存的布局修改"}
          onClick={onSave}
          disabled={!canSave}
          className={cn(
            "min-h-9 rounded-full border px-4 text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)] disabled:cursor-not-allowed",
            canSave
              ? "border-[var(--haven-settings-primary)] bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)] shadow-[0_2px_5px_rgba(0,0,0,0.12)] hover:bg-[var(--haven-settings-primary-hover)]"
              : "border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-sidebar)] text-[var(--haven-settings-muted)] opacity-65",
          )}
        >
          {isSaving ? "正在保存…" : "保存布局"}
        </button>
      </div>
    </div>
  )
}

function layoutStatusLabel(
  sectionLabel: string,
  status: string,
  message: string | null,
  isDirty: boolean,
  revision: string | null,
): string {
  if (status === "loading") return `正在读取${sectionLabel}布局…`
  if (status === "saving") return "正在保存…"
  if (status === "conflict" || status === "save-error" || status === "error") return message ?? `${sectionLabel}布局暂不可用`
  if (message) return message
  if (isDirty) return "有未保存的布局修改"
  return revision === null ? "当前使用默认布局" : "布局已保存"
}

/** 总览布局编辑器：使用同一套拖放与可视宽度控件，但依据总览自己的三列栅格。 */
export function OverviewLayoutEditor({ controller }: { controller: OverviewLayoutController }) {
  const { state, isDirty, isSaving } = controller
  const canEdit = state.status === "ready" || state.status === "save-error"
  const layoutRevisionKnown = canEdit || state.status === "saving"
  const [draggedModule, setDraggedModule] = useState<OverviewModuleId | null>(null)
  const [dropTarget, setDropTarget] = useState<OverviewModuleId | null>(null)
  const visibleModules = state.modules.filter((entry) => entry.visible)
  const preview = overviewModuleSettingsToLayout(state.modules)
  const onDrop = (event: DragEvent<HTMLDivElement>, targetModule: OverviewModuleId) => {
    const sourceValue = event.dataTransfer.getData("text/plain") || draggedModule
    const source = state.modules.find((entry) => entry.module === sourceValue && entry.visible)
    if (!source) return
    const rect = event.currentTarget.getBoundingClientRect()
    const targetIndex = layoutDropIndex(
      state.modules,
      source.module,
      targetModule,
      event.clientY >= rect.top + rect.height / 2,
    )
    if (targetIndex !== null) controller.reorder(source.module, targetIndex)
    setDraggedModule(null)
    setDropTarget(null)
  }

  return (
    <SettingsGroup title="总览布局" features={["appearance.overviewLayout"]} description="拖动卡片调整顺序，选择紧凑、标准或通栏宽度；标题与统计范围始终显示，窄屏下会自动排成单列。">
      <LayoutEditorActions
        sectionName="总览"
        label={layoutStatusLabel("总览", state.status, state.message, isDirty, state.revision)}
        status={state.status}
        isDirty={isDirty}
        isSaving={isSaving}
        canEdit={canEdit}
        layoutRevisionKnown={layoutRevisionKnown}
        onSave={controller.save}
        onReset={controller.reset}
        onReload={controller.reload}
      />
      <LayoutWireframePreview
        ariaLabel="总览布局实时预览"
        columns={overviewModuleColumnSpan("large")}
        placements={preview.modules}
        labelFor={(module) => overviewModuleLabel(module as OverviewModuleId)}
        spanFor={(size) => overviewModuleColumnSpan(size as OverviewModuleSize)}
      />
      {state.modules.map((entry) => {
        const visibleIndex = visibleModules.findIndex((item) => item.module === entry.module)
        return (
          <LayoutEditorRow
            key={entry.module}
            module={entry.module}
            label={overviewModuleLabel(entry.module)}
            description={OVERVIEW_MODULES.find((module) => module.id === entry.module)?.description ?? ""}
            visible={entry.visible}
            size={entry.size}
            sizeOptions={OVERVIEW_MODULE_SIZES}
            columns={overviewModuleColumnSpan("large")}
            spanFor={overviewModuleColumnSpan}
            visibleIndex={visibleIndex}
            canEdit={canEdit}
            isSaving={isSaving}
            isDragging={draggedModule !== null}
            isDropTarget={dropTarget === entry.module}
            onResize={(size) => controller.setSize(entry.module, size)}
            onVisibilityChange={(visible) => controller.setVisible(entry.module, visible)}
            onReorder={(targetIndex) => controller.reorder(entry.module, targetIndex)}
            onDragStart={setDraggedModule}
            onDragEnd={() => { setDraggedModule(null); setDropTarget(null) }}
            onDragEnter={setDropTarget}
            onDrop={(event) => onDrop(event, entry.module)}
          />
        )
      })}
    </SettingsGroup>
  )
}

/**
 * 播放分区。三个可配置项的取值与消费者都已由 Registry / Wire 证明：默认倍速、
 * 自动继续、自动下一集。截图不是设置项——快捷键与目录由播放器和后端固定，
 * 这里只如实说明，不给它配一个没有消费者的开关。
 *
 * 导出以便组件测试直接挂载它并验证控件真的写进表单草稿。
 */
export function PlaybackSettings({ form }: { form: SettingsFormController }) {
  if (settingsFormUnavailable(form)) {
    return <UnavailableSettingsForm form={form} section="Playback" title="播放" features="playback.defaultPlaybackRate" />
  }
  const value = playbackDisplayValue(form)
  return (
    <>
      <SettingsIntro section="Playback" title="播放" description="设置默认倍速、自动继续和自动下一集。视频有可用字幕时，可在播放器中选择。" />
      <SettingsFormStatusBar form={form} onReset={() => form.resetToDefaults()} />
      <SettingsFormError form={form} />
      <SettingsGroup title="默认播放偏好" features={["playback.defaultPlaybackRate"]}>
        <div className="px-6 py-5">
          <p className="text-[14px] font-semibold tracking-[-0.005em] text-[var(--haven-settings-foreground)]">默认倍速</p>
          <p className="mt-1 max-w-[520px] text-[12px] leading-[1.65] text-[var(--haven-settings-muted)]">新的视频播放会话默认使用此倍速；播放中的会话仍可在播放器内临时调整。</p>
          <div role="group" aria-label="默认倍速" className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {PLAYBACK_RATE_OPTIONS.map((option) => {
              const active = value.defaultPlaybackRate === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => form.change({ section: "playback", defaultPlaybackRate: option.value })}
                  className={cn(
                    "min-h-[52px] min-w-0 rounded-[10px] border text-[13px] font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary-35)]",
                    active
                      ? "border-[var(--haven-settings-primary)] bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)]"
                      : "border-[var(--haven-settings-border-subtle)] text-[var(--haven-settings-foreground)] hover:bg-[var(--haven-settings-card-hover)]",
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>
      </SettingsGroup>
      <SettingsGroup title="连续播放" features={["playback.autoNext", "playback.autoResume"]}>
        <SettingRow title="自动下一集" description="当前一集播放结束后继续下一集；播放列表结束时保持结束状态。">
          <Toggle checked={value.autoNext} onChange={(checked) => form.change({ section: "playback", autoNext: checked })} label="自动下一集" />
        </SettingRow>
        <SettingRow title="自动继续" description="从最近一次可靠保存的位置恢复，而不是只在正常退出时保存。">
          <Toggle checked={value.autoResume} onChange={(checked) => form.change({ section: "playback", autoResume: checked })} label="自动继续" />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="截图" description="使用固定快捷键保存当前画面，不会改变阅读或播放进度。">
        <SettingRow title="截图快捷键" description="仅在播放器页面响应；输入框、文本域、可编辑区域和重复按键不会触发。（播放器固定动作，不可配置）">
          <kbd className="rounded-lg border border-black/[0.08] bg-black/[0.03] px-3 py-2 font-mono text-xs font-semibold text-[var(--haven-settings-foreground)]">Ctrl+Shift+S</kbd>
        </SettingRow>
        <SettingRow title="默认保存位置" description="保存时仍由 Windows 系统对话框确认位置；对话框的初始目录为下载 / 栖阅 / 截图。">
          <span className="text-xs font-semibold text-[var(--haven-settings-muted-strong)]">下载 / 栖阅 / 截图</span>
        </SettingRow>
      </SettingsGroup>
    </>
  )
}

/**
 * 自定义字体族名输入。当前没有可验证的本机字体清单来源，也不做字体文件导入，所以这里
 * 只保存用户填写的族名本身：通过校验的族名才写入表单草稿（提交后由 Reader 包成单个
 * CSS 族名），会逃出 font-family 声明的字符只在行内提示，不进入草稿。
 */
function CustomFontFamilyRow({ value, onCommit }: { value: string | null; onCommit: (patch: ReadingPatchWire) => void }) {
  const [text, setText] = useState(value ?? "")
  const [invalid, setInvalid] = useState(false)
  /** 最近一次由本输入框提交的值：用于区分「外部改了值」和「自己刚提交的值」。 */
  const committedRef = useRef(value ?? "")
  // 表单重置或重新加载后跟随外部值，避免输入框停留在已经作废的草稿上；自己提交的值
  // 不回灌，否则输入中的首尾空格会被即时裁掉、光标跳到末尾。
  useEffect(() => {
    const next = value ?? ""
    if (next === committedRef.current) return
    committedRef.current = next
    setText(next)
    setInvalid(false)
  }, [value])
  return (
    <SettingRow title={READING_CUSTOM_FONT_LABEL} description={READING_CUSTOM_FONT_HINT}>
      <div className="flex flex-col items-end gap-1">
        <input
          type="text"
          value={text}
          spellCheck={false}
          autoComplete="off"
          placeholder={READING_CUSTOM_FONT_PLACEHOLDER}
          aria-label={READING_CUSTOM_FONT_LABEL}
          aria-invalid={invalid}
          onChange={(event) => {
            const next = event.target.value
            setText(next)
            const commit = customFontFamilyCommit(next)
            if (commit.status === "invalid") {
              setInvalid(true)
              return
            }
            setInvalid(false)
            committedRef.current = commit.patch.customFontFamily ?? ""
            onCommit(commit.patch)
          }}
          className={cn(
            "h-10 w-[260px] rounded-xl border bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none",
            invalid ? "border-[var(--haven-settings-danger)]" : "border-black/[0.08] focus:border-[var(--haven-settings-primary-50)]",
          )}
        />
        {invalid && <p className="max-w-[260px] text-right text-[11px] leading-4 text-[var(--haven-settings-danger)]">{READING_CUSTOM_FONT_INVALID_HINT}</p>}
      </div>
    </SettingRow>
  )
}

/** 预览样例：《山居秋暝》前四句。固定四行，取值变化只改排版，不改样例长度。 */
const READING_PREVIEW_SAMPLE_LINES = [
  "空山新雨后，天气晚来秋。",
  "明月松间照，清泉石上流。",
  "竹喧归浣女，莲动下渔舟。",
  "随意春芳歇，王孙自可留。",
] as const

/**
 * 阅读排版预览（卡片左栏）。
 *
 * 预览不自己算一套排版：它吃 `resolveReadingPresentation` 的结果，也就是两个文本阅读器
 * 真正用来渲染正文的那份取值（theme / fontSizePx / lineHeight / contentWidthPx /
 * customFontFamily）。所以字号、行高、字体、正文宽度一改，样例立刻跟着变，不会出现
 * 「预览好看、阅读器不是这样」。
 *
 * 正文栏按阅读器最宽档（820 px）等比缩放，只是示意：真实像素由阅读器按窗口宽度应用。
 * 预览框高度由内容决定（四行样例 + 内边距），不锁死行数以外的高度。
 */
function ReadingTypographyPreview({ settings }: { settings: ReadingSettingsValue }) {
  // 与 BookReaderPage / ArticleReaderPage 同一判定：system 主题按系统偏好落到暖纸或夜间。
  const prefersDark = useSystemPreference("(prefers-color-scheme: dark)")
  const presentation = resolveReadingPresentation(settings, prefersDark)
  const palette = readingPreviewPalette(presentation)
  // 自定义字体族名走阅读器同一套校验与回退；未填或未通过校验时不加这个属性。
  const customFontCss = resolveCustomFontFamilyCss(presentation.fontFamily, {
    background: presentation.customBackground,
    text: presentation.customText,
    fontFamily: presentation.customFontFamily,
  })
  const sampleClass = cn("min-w-0 break-words", READING_FONT_PREVIEW_CLASS[presentation.fontFamily])

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-semibold tracking-[0.12em] uppercase text-[var(--haven-settings-muted)]">阅读预览</p>
        <p data-testid="reading-typography-preview-meta" className="min-w-0 text-[11px] tabular-nums text-[var(--haven-settings-muted-strong)]">
          {`字号 ${presentation.fontSizePx} px · 行高 ${presentation.lineHeight} · 正文宽度 ${presentation.contentWidthPx} px · ${readingPreviewFontLabel(settings)}`}
        </p>
      </div>
      <div className="mt-3 flex min-h-[212px] flex-1 items-center justify-center overflow-hidden rounded-[12px] border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-control)] px-4 py-6">
        <div
          data-testid="reading-typography-preview-measure"
          data-measure-px={presentation.contentWidthPx}
          className="min-w-0 max-w-full rounded-[10px] px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
          style={{
            // presentation.theme 已经解析过（system 会落到暖纸或夜间），这里一定拿到 hex，
            // 所以只用 backgroundColor；渐变色只出现在上面的主题卡片色块里。
            backgroundColor: palette.background,
            color: palette.color,
            fontSize: `${presentation.fontSizePx}px`,
            lineHeight: presentation.lineHeight,
            width: `${Math.round(readingPreviewMeasureRatio(presentation) * 1000) / 10}%`,
            ...(customFontCss ? { fontFamily: customFontCss } : {}),
          }}
        >
          {READING_PREVIEW_SAMPLE_LINES.map((line, index) => (
            <p
              key={line}
              data-testid={index === 0 ? "reading-typography-preview-sample" : `reading-typography-preview-line-${index}`}
              className={sampleClass}
            >
              {line}
            </p>
          ))}
        </div>
      </div>
      <p className="mt-2 text-[11px] leading-5 text-[var(--haven-settings-muted)]">
        {`示例按最宽 ${READING_PREVIEW_FULL_MEASURE_PX} px 等比示意；真实像素由阅读器按窗口宽度应用。`}
      </p>
    </div>
  )
}

/**
 * 阅读字体选择器（全局「默认字体」与「本资源字体」共用同一份选项规则）。
 *
 * 选项来自 `readingFontPickerOptions`：渲染等价的取值（`fangsong` / `mianfei`）不再
 * 作为新选项提供，但旧快照里已经存了它们时仍会显示并回选当前值，所以打开设置不会看到
 * 空选择、保存也不会静默改掉旧设置。
 */
function ReadingFontSelect({
  value,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  value: ReadingFontFamilyWire
  onChange: (value: ReadingFontFamilyWire) => void
  ariaLabel: string
  disabled?: boolean
}) {
  const options = readingFontPickerOptions(value)
  return (
    <SelectControl
      value={optionLabel(options, value)}
      options={options.map((option) => option.label)}
      onChange={(label) => onChange(optionValue(options, label))}
      ariaLabel={ariaLabel}
      disabled={disabled}
    />
  )
}

/**
 * 排版控件（卡片右栏）：标签列 + 控件列的对齐网格。
 *
 * 顺序按设计稿：默认字体 → 正文宽度 → 字号 → 行高。每一行都直接写回表单草稿，
 * 草稿一变左栏预览立刻重算，不需要先保存。
 */
function ReadingTypographyControls({
  value,
  onChange,
}: {
  value: ReadingSettingsValue
  onChange: (patch: ReadingPatchWire) => void
}) {
  return (
    <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] content-start items-center gap-x-3 gap-y-4">
      <p className="whitespace-nowrap text-[12px] font-medium text-[var(--haven-settings-muted-strong)]">默认字体</p>
      <div className="min-w-0">
        <ReadingFontSelect
          value={value.fontFamily}
          onChange={(fontFamily) => onChange({ section: "reading", fontFamily })}
          ariaLabel="默认字体"
        />
      </div>
      <p className="whitespace-nowrap text-[12px] font-medium text-[var(--haven-settings-muted-strong)]">正文宽度</p>
      <div className="min-w-0">
        <SegmentedControl
          value={optionLabel(READING_WIDTH_OPTIONS, value.contentWidth)}
          options={READING_WIDTH_OPTIONS.map((option) => option.label)}
          onChange={(label) => onChange({ section: "reading", contentWidth: optionValue(READING_WIDTH_OPTIONS, label) })}
          ariaLabel="正文宽度"
        />
      </div>
      <p className="whitespace-nowrap text-[12px] font-medium text-[var(--haven-settings-muted-strong)]">字号</p>
      <div className="min-w-0">
        <SegmentedControl
          value={optionLabel(READING_FONT_SIZE_OPTIONS, value.fontSize)}
          options={READING_FONT_SIZE_OPTIONS.map((option) => option.label)}
          onChange={(label) => onChange({ section: "reading", fontSize: optionValue(READING_FONT_SIZE_OPTIONS, label) })}
          ariaLabel="字号"
        />
      </div>
      <p className="whitespace-nowrap text-[12px] font-medium text-[var(--haven-settings-muted-strong)]">行高</p>
      <div className="min-w-0">
        <SegmentedControl
          value={optionLabel(READING_LINE_HEIGHT_OPTIONS, value.lineHeight)}
          options={READING_LINE_HEIGHT_OPTIONS.map((option) => option.label)}
          onChange={(label) => onChange({ section: "reading", lineHeight: optionValue(READING_LINE_HEIGHT_OPTIONS, label) })}
          ariaLabel="行高"
        />
      </div>
    </div>
  )
}

/**
 * 阅读分区。导出以便组件测试直接挂载它并验证控件真的写进表单草稿。
 *
 * 结构是设计稿的两张主卡片，排版、底色和方式各自不再单独成卡：
 *   1. 「排版与预览」：左栏是吃 `resolveReadingPresentation` 的实时预览，右栏是
 *      默认字体 / 正文宽度 / 字号 / 行高的对齐网格；`fontFamily=custom` 时，自定义
 *      字体族名输入就在这张卡片里，不挪去底色分组。
 *   2. 「阅读底色与方式」：系统主题 + 六个内置预设 + 自定义主题；底下的取色器在
 *      非自定义主题下禁用；阅读方式是顶层「连续滚动 / 分页」，「单页 / 双页」只在
 *      分页时出现的子选择。
 *
 * 三处「不做假控件」的边界：
 *   1. 自定义颜色只在 `theme=custom` 下被阅读器消费，所以其余主题下取色器可见但禁用，
 *      并说明怎么解锁——不是画一个改了没效果的输入框。
 *   2. 自定义字体族名只做 CSS 族名写法校验：不查本机字体列表、也不导入字体文件，
 *      所以文案只说「请填本机已安装的族名」，并说明族名对不上时会退回系统字体栈。
 *   3. 阅读模式仍然只有一个 wire 字段 `reading.pagination`：顶层「滚动 / 分页」，
 *      「单页 / 双页」只在分页时可选的子选择，直接写回 paginated / double。
 */
export function ReadingSettings({
  form,
  resourceContext,
  showNotice,
}: {
  form: SettingsFormController
  resourceContext: ResourcePreferenceContext | null
  showNotice: (message: string) => void
}) {
  if (settingsFormUnavailable(form)) {
    return <UnavailableSettingsForm form={form} section="Reading" title="阅读" features="reading.typography" />
  }
  const value = readingDisplayValue(form)
  const pagination = value.pagination ?? "scroll"
  const paginationMode = readingPaginationMode(pagination)
  const pageSubMode = readingPageSubMode(pagination)
  const customColorsEnabled = value.theme === "custom"
  const selectPaginationMode = (next: ReadingPaginationMode) => {
    // 顶层模式没变就不写草稿：避免把「点了一下已经选中的项」变成一次空变更。
    if (next === paginationMode) return
    form.change({ section: "reading", pagination: readingPaginationWire(next, pageSubMode) })
  }
  const selectPageSubMode = (next: ReadingPageSubMode) => {
    form.change({ section: "reading", pagination: readingPaginationWire("paginated", next) })
  }

  return (
    <>
      <SettingsIntro section="Reading" title="阅读" description="统一图书、文章和部分报刊资料的阅读体验。全局默认值可保存，打开具体资源时也可以单独覆盖。" />
      <SettingsFormStatusBar form={form} onReset={() => form.resetToDefaults()} />
      <SettingsFormError form={form} />
      <SettingsGroup title="排版与预览" features={["reading.typography"]} description="示例会随字体、字号与行高实时变化；保存后用于文本阅读器。">
        <div className="grid min-w-0 gap-5 px-6 py-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,320px)] lg:items-start">
          <ReadingTypographyPreview settings={value} />
          <ReadingTypographyControls value={value} onChange={(patch) => form.change(patch)} />
        </div>
        {/* 自定义字体族名属于排版，不放进底色卡片：选「自定义」后就在同一张卡片里填写。 */}
        {value.fontFamily === "custom" && (
          <div className="border-t border-[var(--haven-settings-border-subtle)]">
            <CustomFontFamilyRow value={value.customFontFamily} onCommit={(patch) => form.change(patch)} />
          </div>
        )}
      </SettingsGroup>
      <SettingsGroup title="阅读底色与方式" features={["reading.customAppearance", "reading.pagination"]} description={READING_CUSTOM_APPEARANCE_HINT}>
        <div className="border-b border-[var(--haven-settings-border-subtle)] px-6 py-5">
          <p className="text-[11px] font-semibold tracking-[0.12em] uppercase text-[var(--haven-settings-muted)]">阅读底色</p>
          <div role="group" aria-label="主题预设" className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {READING_THEME_OPTIONS.map((option) => {
              const active = value.theme === option.value
              const swatch = readingThemeSwatch(option.value, value)
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  // 「跟随系统」不是一个纯 theme 取值：契约把它拆成 theme=system +
                  // systemAuto。patch 由 readingThemePatch 统一给出，点已选中的「跟随系统」
                  // 也会把历史快照里的 systemAuto=false 修回来。
                  onClick={() => form.change(readingThemePatch(option.value))}
                  className={cn(
                    "flex min-h-[58px] min-w-0 items-center gap-2.5 rounded-[10px] border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--haven-settings-primary)]",
                    active
                      ? "border-[var(--haven-settings-primary)] bg-[var(--haven-settings-card-hover)]"
                      : "border-[var(--haven-settings-control-border)] hover:bg-[var(--haven-settings-card-hover)]",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[9px] border border-black/[0.08] text-[13px] font-semibold"
                    style={{ background: swatch.background, color: swatch.color }}
                  >
                    文
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--haven-settings-foreground)]">{option.label}</span>
                  {active && <Check aria-hidden="true" className="h-[15px] w-[15px] shrink-0 text-[var(--haven-settings-primary)]" strokeWidth={2.6} />}
                </button>
              )
            })}
          </div>
        </div>
        {!customColorsEnabled && (
          <p data-testid="reading-custom-color-disabled-hint" className="border-b border-[var(--haven-settings-border-subtle)] px-6 py-3 text-[12px] leading-5 text-[var(--haven-settings-muted)]">
            {READING_CUSTOM_COLOR_DISABLED_HINT}
          </p>
        )}
        <SettingRow title={READING_CUSTOM_BACKGROUND_LABEL}>
          <input
            type="color"
            value={customReadingColorInputValue(value.customBackground, READING_CUSTOM_BACKGROUND_FALLBACK)}
            aria-label={READING_CUSTOM_BACKGROUND_LABEL}
            disabled={!customColorsEnabled}
            onChange={(event) => {
              const patch = customReadingColorPatch("customBackground", event.target.value)
              if (patch) form.change(patch)
            }}
            className={cn(
              "h-10 w-[64px] rounded-xl border border-black/[0.08] bg-[var(--haven-settings-control)] p-1",
              customColorsEnabled ? "cursor-pointer" : "cursor-not-allowed opacity-50",
            )}
          />
        </SettingRow>
        <SettingRow title={READING_CUSTOM_TEXT_LABEL}>
          <input
            type="color"
            value={customReadingColorInputValue(value.customText, READING_CUSTOM_TEXT_FALLBACK)}
            aria-label={READING_CUSTOM_TEXT_LABEL}
            disabled={!customColorsEnabled}
            onChange={(event) => {
              const patch = customReadingColorPatch("customText", event.target.value)
              if (patch) form.change(patch)
            }}
            className={cn(
              "h-10 w-[64px] rounded-xl border border-black/[0.08] bg-[var(--haven-settings-control)] p-1",
              customColorsEnabled ? "cursor-pointer" : "cursor-not-allowed opacity-50",
            )}
          />
        </SettingRow>
        <div className="px-6 pb-1 pt-5">
          <p className="text-[11px] font-semibold tracking-[0.12em] uppercase text-[var(--haven-settings-muted)]">阅读方式</p>
        </div>
        <SettingRow title="阅读模式" description="仅对图书文本阅读器生效；文章、PDF 等格式继续使用各自阅读方式。切回连续滚动后会保存为连续滚动。">
          <SegmentedControl value={optionLabel(READING_PAGINATION_MODE_OPTIONS, paginationMode)} options={READING_PAGINATION_MODE_OPTIONS.map((option) => option.label)} onChange={(label) => selectPaginationMode(optionValue(READING_PAGINATION_MODE_OPTIONS, label))} ariaLabel="阅读模式" />
        </SettingRow>
        {paginationMode === "paginated" && (
          <SettingRow title="分页方式" description="单页一次显示一页；双页一次显示相邻的两页。">
            <SegmentedControl value={optionLabel(READING_PAGE_SUBMODE_OPTIONS, pageSubMode)} options={READING_PAGE_SUBMODE_OPTIONS.map((option) => option.label)} onChange={(label) => selectPageSubMode(optionValue(READING_PAGE_SUBMODE_OPTIONS, label))} ariaLabel="分页方式" />
          </SettingRow>
        )}
      </SettingsGroup>
      <ResourcePreferencePanel section="reading" context={resourceContext} showNotice={showNotice} />
    </>
  )
}

export function ComicSettings({
  form,
  resourceContext,
  showNotice,
}: {
  form: SettingsFormController
  resourceContext: ResourcePreferenceContext | null
  showNotice: (message: string) => void
}) {
  if (settingsFormUnavailable(form)) {
    return <UnavailableSettingsForm form={form} section="Comic" title="漫画" features="comic.reading comic.display comic.preload" />
  }
  const value = comicDisplayValue(form)
  const loading = form.isLoading
  const saving = form.isSaving
  const statusLabel = loading
    ? "正在加载…"
    : saving
      ? "正在保存…"
      : form.hasError
        ? "设置暂不可用"
        : form.isDirty
          ? "有未保存的修改"
          : "所有设置已保存"
  const statusTone = loading || saving || form.hasError
    ? "bg-[#b7aa91]"
    : form.isDirty
      ? "bg-[#c58d4d]"
      : "bg-[#79a18a]"
  const disabled = loading || saving
  const viewModes = [
    { value: "single" as const, label: "单页", preview: "single" },
    { value: "double" as const, label: "双页", preview: "double" },
    { value: "strip" as const, label: "条漫", preview: "strip" },
  ]
  const pageGaps = [
    { value: "zero" as const, label: "0 px" },
    { value: "twelve" as const, label: "12 px" },
    { value: "twenty_four" as const, label: "24 px" },
  ]
  const preloadOptions = [
    { value: "one" as const, label: "1 页" },
    { value: "three" as const, label: "3 页" },
    { value: "five" as const, label: "5 页" },
    { value: "unlimited" as const, label: "不限制" },
  ]

  return (
    <div aria-label="Comic" className="pt-[8px]" data-settings-features="comic.layout" tabIndex={-1}>
      <header>
        <p className="h-[16px] text-[10px] font-light leading-[18px] tracking-[0.3px] text-[var(--haven-settings-muted-subtle)]">READING / COMIC LAYOUT</p>
        <h2 className="mt-[7px] h-[38px] text-[31px] font-bold leading-[38px] tracking-[-0.025em] text-[var(--haven-settings-foreground)]">漫画</h2>
        <p className="mt-[8px] h-[18px] text-[11px] leading-[18px] text-[var(--haven-settings-muted-strong)]">为漫画调整页面布局、阅读方向与预加载节奏。</p>
        <div className="mt-[5px] flex h-[30px] items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-[8px] text-[10.5px] text-[var(--haven-settings-muted-strong)]" role="status" aria-live="polite">
            <span aria-hidden="true" className={cn("h-[8px] w-[8px] shrink-0 rounded-full", statusTone)} />
            <span className="truncate">{statusLabel}</span>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            {form.isDirty && (
              <button
                type="button"
                onClick={() => { void form.save() }}
                disabled={disabled}
                className="text-[10.5px] font-medium text-[var(--haven-settings-foreground)] transition-colors hover:opacity-75 disabled:cursor-not-allowed disabled:opacity-50"
              >
                保存修改
              </button>
            )}
            <button
              type="button"
              onClick={() => form.resetToDefaults()}
              disabled={disabled}
              className="text-[10.5px] font-normal text-[var(--haven-settings-muted-strong)] transition-colors hover:text-[var(--haven-settings-foreground)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              恢复默认
            </button>
          </div>
        </div>
      </header>
      <SettingsFormError form={form} />

      <div className="mt-[16px] flex flex-col gap-[20px]">
        <section aria-labelledby="comic-reading-mode-title" className="h-auto rounded-[20px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-sidebar)] px-[24px] py-[22px] min-[1232px]:min-h-[260px]">
          <h3 id="comic-reading-mode-title" className="h-[20px] text-[15px] font-bold leading-[20px] text-[var(--haven-settings-card-foreground)]">阅读方式</h3>
          <p className="mt-[10px] h-[18px] text-[11.5px] leading-[18px] text-[var(--haven-settings-muted-strong)]">为漫画选择合适的页面排列与翻页方向。</p>
          <div className="mt-[10px] flex flex-col gap-[24px] min-[1232px]:h-[140px] min-[1232px]:flex-row min-[1232px]:items-center">
            <div className="flex min-w-0 flex-col gap-[6px] min-[1232px]:w-[620px]">
              <p className="h-[16px] text-[11.5px] font-medium leading-[16px] text-[var(--haven-settings-foreground)]">阅读模式</p>
              <div className="grid w-full max-w-[572px] grid-cols-1 gap-[10px] sm:grid-cols-3" role="group" aria-label="阅读模式">
                {viewModes.map((mode) => {
                  const selected = value.viewMode === mode.value
                  return (
                    <button
                      key={mode.value}
                      type="button"
                      aria-pressed={selected}
                      aria-label={mode.label}
                      disabled={disabled}
                      onClick={() => form.change({ section: "comic", viewMode: mode.value })}
                      className="group flex w-full max-w-[184px] flex-col items-center gap-[6px] rounded-[8px] bg-transparent p-0 text-center outline-none focus-visible:ring-2 focus-visible:ring-[#8d8068] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "relative h-[56px] w-full max-w-[172px] overflow-hidden rounded-[8px] border bg-[#f1eee7] dark:bg-[var(--haven-settings-control)]",
                          selected ? "border-[#b8aa90] dark:border-[var(--haven-settings-primary)]" : "border-[#ddd8ce] dark:border-[var(--haven-settings-border-subtle)]",
                        )}
                      >
                        {mode.preview === "single" && (
                          <span className="absolute left-1/2 top-[6px] h-[42px] w-[40px] -translate-x-1/2 rounded-[3px] border border-[#d7d0c3] bg-[#fffdfb]" />
                        )}
                        {mode.preview === "double" && (
                          <span className="absolute left-1/2 top-[6px] flex -translate-x-1/2 gap-[4px]">
                            <span className="h-[42px] w-[30px] rounded-[3px] border border-[#d7d0c3] bg-[#fffdfb]" />
                            <span className="h-[42px] w-[30px] rounded-[3px] border border-[#d7d0c3] bg-[#fffdfb]" />
                          </span>
                        )}
                        {mode.preview === "strip" && (
                          <span className="absolute left-1/2 top-[4px] flex -translate-x-1/2 flex-col gap-[3px]">
                            <span className="h-[13px] w-[44px] rounded-[2px] border border-[#d7d0c3] bg-[#fffdfb]" />
                            <span className="h-[13px] w-[44px] rounded-[2px] border border-[#d7d0c3] bg-[#ebe5d9]" />
                            <span className="h-[13px] w-[44px] rounded-[2px] border border-[#d7d0c3] bg-[#fffdfb]" />
                          </span>
                        )}
                      </span>
                      <span className={cn(
                        "flex h-[38px] w-[96px] items-center justify-center rounded-[12px] border text-[11.5px] leading-[18px] transition-colors",
                        selected ? "border-[#252320] bg-[#252320] text-[#f7f4ed] dark:border-[var(--haven-settings-primary)] dark:bg-[var(--haven-settings-primary)] dark:text-[var(--haven-settings-primary-foreground)]" : "border-[#ddd8ce] bg-[#f0ede6] text-[#252320] dark:border-[var(--haven-settings-border-subtle)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-foreground)]",
                      )}>
                        {mode.label}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="flex min-w-0 flex-col justify-center gap-[8px] min-[1232px]:h-[140px] min-[1232px]:w-[348px]">
              <p className="h-[16px] text-[11.5px] font-medium leading-[16px] text-[var(--haven-settings-foreground)]">翻页方向</p>
              <p className="h-[16px] text-[10.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">页面按所选方向依次展开。</p>
              <div className="flex flex-wrap gap-[8px]" role="group" aria-label="翻页方向">
                {[
                  { value: "rtl" as const, label: "从右向左" },
                  { value: "ltr" as const, label: "从左向右" },
                ].map((direction) => {
                  const selected = value.direction === direction.value
                  return (
                    <button
                      key={direction.value}
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => form.change({ section: "comic", direction: direction.value })}
                      className={cn(
                        "h-[38px] w-[96px] rounded-[12px] border text-[11.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                        selected ? "border-[#252320] bg-[#252320] text-[#f7f4ed] dark:border-[var(--haven-settings-primary)] dark:bg-[var(--haven-settings-primary)] dark:text-[var(--haven-settings-primary-foreground)]" : "border-[#ddd8ce] bg-[#f0ede6] text-[#252320] hover:bg-[#eae6de] dark:border-[var(--haven-settings-border-subtle)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-foreground)] dark:hover:bg-[var(--haven-settings-card-hover)]",
                      )}
                    >
                      {direction.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="comic-gap-preload-title" className="h-auto rounded-[20px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-sidebar)] px-[24px] py-[22px] min-[1232px]:h-[240px]">
          <h3 id="comic-gap-preload-title" className="h-[20px] text-[15px] font-bold leading-[20px] text-[var(--haven-settings-card-foreground)]">页面间距与预加载</h3>
          <p className="mt-[10px] h-[18px] text-[11.5px] leading-[18px] text-[var(--haven-settings-muted-strong)]">调整相邻页面的留白，以及阅读时提前准备的页数。</p>
          <div className="mt-[10px] flex flex-col gap-[24px] min-[1232px]:h-[136px] min-[1232px]:flex-row min-[1232px]:items-center">
            <div className="flex min-w-0 flex-col gap-[7px] min-[1232px]:w-[420px]">
              <p className="h-[16px] text-[11.5px] font-medium leading-[16px] text-[var(--haven-settings-foreground)]">页面间距</p>
              <p className="h-[16px] text-[10.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">页面留白更多，边界更清楚。</p>
              <div className="flex flex-wrap gap-[8px]" role="group" aria-label="页面间距">
                {pageGaps.map((gap) => {
                  const selected = value.pageGap === gap.value
                  return (
                    <button
                      key={gap.value}
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => form.change({ section: "comic", pageGap: gap.value })}
                      className={cn(
                        "h-[38px] w-[96px] rounded-[12px] border text-[11.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                        selected ? "border-[#252320] bg-[#252320] text-[#f7f4ed] dark:border-[var(--haven-settings-primary)] dark:bg-[var(--haven-settings-primary)] dark:text-[var(--haven-settings-primary-foreground)]" : "border-[#ddd8ce] bg-[#f0ede6] text-[#252320] hover:bg-[#eae6de] dark:border-[var(--haven-settings-border-subtle)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-foreground)] dark:hover:bg-[var(--haven-settings-card-hover)]",
                      )}
                    >
                      {gap.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="flex min-w-0 flex-col gap-[6px] min-[1232px]:w-[548px]">
              <p className="h-[16px] text-[11.5px] font-medium leading-[16px] text-[var(--haven-settings-foreground)]">预加载页数</p>
              <p className="h-[16px] text-[10.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">提前准备后续页面，切页时更顺畅。</p>
              <div className="flex flex-wrap gap-[8px]" role="group" aria-label="预加载页数">
                {preloadOptions.map((option) => {
                  const selected = value.preloadPages === option.value
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => form.change({ section: "comic", preloadPages: option.value })}
                      className={cn(
                        "h-[38px] w-[96px] rounded-[12px] border text-[11.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                        selected ? "border-[#252320] bg-[#252320] text-[#f7f4ed] dark:border-[var(--haven-settings-primary)] dark:bg-[var(--haven-settings-primary)] dark:text-[var(--haven-settings-primary-foreground)]" : "border-[#ddd8ce] bg-[#f0ede6] text-[#252320] hover:bg-[#eae6de] dark:border-[var(--haven-settings-border-subtle)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-foreground)] dark:hover:bg-[var(--haven-settings-card-hover)]",
                      )}
                    >
                      {option.label}
                    </button>
                  )
                })}
              </div>
              <p className="h-[16px] text-[9.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">不限制时，阅读器仍会控制连续预读的页数。</p>
            </div>
          </div>
        </section>

        <ResourcePreferencePanel section="comic" context={resourceContext} showNotice={showNotice} />
      </div>
    </div>
  )
}

type ResourcePreferenceSection = "reading" | "comic"
type ResourcePreferenceValue = ReadingSettingsValue | ComicSettingsValue

function resourcePreferenceValue(result: PreferenceGetResult, section: ResourcePreferenceSection): ResourcePreferenceValue {
  return section === "reading" ? result.effectiveReading : result.effectiveComic
}

function resourcePreferenceSource(result: PreferenceGetResult, section: ResourcePreferenceSection): string {
  const mediaPatch = section === "reading" ? result.mediaItemReadingPatch : result.mediaItemComicPatch
  const editionPatch = section === "reading" ? result.editionReadingPatch : result.editionComicPatch
  // A reset keeps an empty row/revision for CAS history, but that row no
  // longer contributes to the effective value. Report the layer that actually
  // supplies a field instead of treating row existence as an override.
  if (hasPreferencePatchValues(mediaPatch)) return "本资源"
  if (hasPreferencePatchValues(editionPatch)) return "版本"
  return "全局"
}

function hasPreferencePatchValues(patch: object | null): boolean {
  return patch !== null && Object.values(patch).some((value) => value !== null && value !== undefined)
}

function preferenceTargetRevision(result: PreferenceGetResult, target: PreferenceTargetWire): string | null {
  return target === "edition" ? result.editionRevision : result.mediaItemRevision
}

function preferenceTargetReadingPatch(result: PreferenceGetResult, target: PreferenceTargetWire): PreferenceReadingPatchWire | null {
  return target === "edition" ? result.editionReadingPatch : result.mediaItemReadingPatch
}

function preferenceTargetComicPatch(result: PreferenceGetResult, target: PreferenceTargetWire): PreferenceComicPatchWire | null {
  return target === "edition" ? result.editionComicPatch : result.mediaItemComicPatch
}

function preferenceTargetLabel(target: PreferenceTargetWire): string {
  return target === "edition" ? "当前版本" : "本资源"
}

/**
 * Keep resource overrides sparse.  The form starts from the effective value,
 * so only fields the user actually changed should be materialized at the
 * selected scope; otherwise an inherited global value would be frozen into
 * the Edition/MediaItem row and stop following future global changes.
 */
function buildReadingPreferencePatch(
  base: PreferenceReadingPatchWire | null,
  effective: Extract<ReadingSettingsValue, { section: "reading" }>,
  draft: Extract<ReadingSettingsValue, { section: "reading" }>,
): PreferenceReadingPatchWire | null {
  const patch: PreferenceReadingPatchWire = { ...(base ?? {}) }
  if (draft.fontFamily !== effective.fontFamily) patch.fontFamily = draft.fontFamily
  if (draft.fontSize !== effective.fontSize) patch.fontSize = draft.fontSize
  if (draft.lineHeight !== effective.lineHeight) patch.lineHeight = draft.lineHeight
  if (draft.contentWidth !== effective.contentWidth) patch.contentWidth = draft.contentWidth
  if (draft.theme !== effective.theme) patch.theme = draft.theme
  if ((draft.pagination ?? "scroll") !== (effective.pagination ?? "scroll")) {
    patch.pagination = draft.pagination ?? "scroll"
  }
  return Object.keys(patch).length > 0 ? patch : null
}

function buildComicPreferencePatch(
  base: PreferenceComicPatchWire | null,
  effective: Extract<ComicSettingsValue, { section: "comic" }>,
  draft: Extract<ComicSettingsValue, { section: "comic" }>,
): PreferenceComicPatchWire | null {
  const patch: PreferenceComicPatchWire = { ...(base ?? {}) }
  if (draft.viewMode !== effective.viewMode) patch.viewMode = draft.viewMode
  if (draft.direction !== effective.direction) patch.direction = draft.direction
  if (draft.pageGap !== effective.pageGap) patch.pageGap = draft.pageGap
  if (draft.preloadPages !== effective.preloadPages) patch.preloadPages = draft.preloadPages
  return Object.keys(patch).length > 0 ? patch : null
}

function ResourcePreferencePanel({
  section,
  context,
  showNotice,
}: {
  section: ResourcePreferenceSection
  context: ResourcePreferenceContext | null
  showNotice: (message: string) => void
}) {
  const mediaItemId = context?.mediaItemId ?? null
  const editionId = context?.editionId ?? null
  const workId = context?.workId ?? null
  const [result, setResult] = useState<PreferenceGetResult | null>(null)
  const [draft, setDraft] = useState<ResourcePreferenceValue | null>(null)
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [target, setTarget] = useState<PreferenceTargetWire>("media_item")
  const requestIdRef = useRef(0)

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current
    if (!mediaItemId || !editionId) {
      setResult(null)
      setDraft(null)
      setStatus("idle")
      setErrorMessage(null)
      return
    }
    setStatus("loading")
    setErrorMessage(null)
    try {
      const next = await settingsGateway.preferenceGet({ mediaItemId, editionId })
      if (requestId !== requestIdRef.current) return
      setResult(next)
      setDraft(resourcePreferenceValue(next, section))
      setStatus("ready")
    } catch (error) {
      if (requestId !== requestIdRef.current) return
      setResult(null)
      setDraft(null)
      setStatus("error")
      setErrorMessage(toHavenError(error).dto.userMessage)
    }
  }, [editionId, mediaItemId, section])

  useEffect(() => {
    setTarget("media_item")
    void load()
    return () => {
      requestIdRef.current += 1
    }
  }, [load])

  const updateDraft = (patch: Partial<ReadingSettingsValue> | Partial<ComicSettingsValue>) => {
    setDraft((current) => current ? { ...current, ...patch } as ResourcePreferenceValue : current)
  }

  const selectTarget = (nextTarget: PreferenceTargetWire) => {
    setTarget(nextTarget)
    // 切换保存作用域时从后端 effective 值重新开始，避免把尚未保存的
    // 本资源草稿意外写入版本或反之。
    if (result) setDraft(resourcePreferenceValue(result, section))
    setErrorMessage(null)
  }

  const save = async () => {
    if (!result || !draft || !mediaItemId || !editionId || saving) return
    setSaving(true)
    const baseReading = preferenceTargetReadingPatch(result, target)
    const baseComic = preferenceTargetComicPatch(result, target)
    const readingPatch: PreferenceReadingPatchWire | null = section === "reading" && draft.section === "reading"
      ? buildReadingPreferencePatch(baseReading, result.effectiveReading, draft)
      : baseReading
    const comicPatch: PreferenceComicPatchWire | null = section === "comic" && draft.section === "comic"
      ? buildComicPreferencePatch(baseComic, result.effectiveComic, draft)
      : baseComic
    try {
      const next = await settingsGateway.preferenceUpdate({
        mediaItemId,
        editionId,
        target,
        readingPatch,
        comicPatch,
        expectedRevision: preferenceTargetRevision(result, target),
      })
      setResult(next.result)
      setDraft(resourcePreferenceValue(next.result, section))
      showNotice(next.changed ? `${preferenceTargetLabel(target)}设置已保存` : `${preferenceTargetLabel(target)}设置未改变`)
    } catch (error) {
      const normalized = toHavenError(error)
      setErrorMessage(normalized.dto.userMessage)
      setStatus("error")
      showNotice(normalized.dto.userMessage)
      if (normalized.code === "REVISION_CONFLICT") void load()
    } finally {
      setSaving(false)
    }
  }

  const reset = async () => {
    if (!result || !mediaItemId || !editionId || saving) return
    const revision = preferenceTargetRevision(result, target)
    if (revision === null) {
      showNotice(`${preferenceTargetLabel(target)}尚未设置覆盖，当前沿用上层配置`)
      return
    }
    setSaving(true)
    try {
      const next = await settingsGateway.preferenceUpdate({
        mediaItemId,
        editionId,
        target,
        readingPatch: section === "reading" ? null : preferenceTargetReadingPatch(result, target),
        comicPatch: section === "comic" ? null : preferenceTargetComicPatch(result, target),
        expectedRevision: revision,
      })
      setResult(next.result)
      setDraft(resourcePreferenceValue(next.result, section))
      showNotice(`已重置${preferenceTargetLabel(target)}覆盖`)
    } catch (error) {
      const normalized = toHavenError(error)
      setErrorMessage(normalized.dto.userMessage)
      setStatus("error")
      showNotice(normalized.dto.userMessage)
      if (normalized.code === "REVISION_CONFLICT") void load()
    } finally {
      setSaving(false)
    }
  }

  if (!context) {
    if (section === "comic") {
      return (
        <div data-testid="comic-resource-preferences-empty" className="flex min-h-[68px] w-full items-center gap-[12px] rounded-[14px] border border-[var(--haven-settings-border)] bg-[var(--haven-settings-background)] px-[18px] py-[10px]">
          <div className="min-w-0 flex-1">
            <p className="text-[12px] font-medium leading-[18px] text-[var(--haven-settings-foreground)]">漫画资源内设</p>
            <p className="text-[10.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">从漫画阅读器打开内容后，可为这部漫画单独调整阅读方式。</p>
          </div>
          <span className="w-[148px] shrink-0 text-right text-[10.5px] leading-[16px] text-[var(--haven-settings-muted-strong)]">请从漫画阅读器进入</span>
        </div>
      )
    }

    return (
      <SettingsGroup title="资源内设" description="从阅读器或漫画阅读器打开本资源设置后，可在不改变全局默认值的情况下覆盖单个资源。">
        <SettingRow title="当前资源" description="请从阅读器中打开本资源设置，再为这份内容单独调整偏好。">
          <span className="text-[12px] font-medium text-[var(--haven-settings-muted)]">请从阅读器进入</span>
        </SettingRow>
      </SettingsGroup>
    )
  }

  return (
    <SettingsGroup
      title="资源内设"
      description="优先级：本资源 → 版本 → 全局。资源身份由当前会话提供，保存使用版本校验。"
    >
      <div className="border-b border-black/[0.05] px-6 py-4">
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-[var(--haven-settings-muted-strong)]">
          <span className="rounded-md bg-black/[0.04] px-2 py-1">Work {workId ?? "未返回"}</span>
          <ChevronRight className="h-3.5 w-3.5" />
          <span className="rounded-md bg-black/[0.04] px-2 py-1">Edition {editionId}</span>
          <ChevronRight className="h-3.5 w-3.5" />
          <span className="rounded-md bg-[var(--haven-settings-primary-10)] px-2 py-1 text-[var(--haven-settings-primary)]">MediaItem {mediaItemId}</span>
        </div>
        {status === "ready" && result && (
          <p className="mt-2 text-[11px] text-[var(--haven-settings-muted)]">当前生效来源：{resourcePreferenceSource(result, section)}</p>
        )}
      </div>
      {status === "ready" && result && (
        <SettingRow title="保存到" description="版本默认会作用于该版本下的所有资源；本资源只覆盖当前 MediaItem。">
          <SegmentedControl
            value={preferenceTargetLabel(target)}
            options={["本资源", "当前版本"]}
            onChange={(label) => selectTarget(label === "当前版本" ? "edition" : "media_item")}
            ariaLabel="资源设置保存作用域"
            disabled={saving}
          />
        </SettingRow>
      )}
      {status === "loading" && <p className="px-6 py-5 text-sm text-[var(--haven-settings-muted)]">正在读取本资源配置…</p>}
      {status === "error" && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-5">
          <p className="text-sm font-medium text-[var(--haven-settings-danger)]">{errorMessage ?? "本资源配置暂时不可用"}</p>
          <button type="button" onClick={() => { void load() }} className="rounded-full border border-[var(--haven-settings-primary-30)] px-3 py-1.5 text-xs font-semibold text-[var(--haven-settings-primary)]">重试</button>
        </div>
      )}
      {status === "ready" && result && draft?.section === "reading" && section === "reading" && (
        <>
          <SettingRow title="本资源字体" description="只覆盖当前 MediaItem，未设置的字段继续继承版本或全局值。">
            <ReadingFontSelect value={draft.fontFamily} onChange={(fontFamily) => updateDraft({ fontFamily })} ariaLabel="本资源字体" disabled={saving} />
          </SettingRow>
          <SettingRow title="本资源主题">
            <SelectControl value={optionLabel(READING_THEME_OPTIONS, draft.theme)} options={READING_THEME_OPTIONS.map((option) => option.label)} onChange={(label) => updateDraft({ theme: optionValue(READING_THEME_OPTIONS, label) })} ariaLabel="本资源主题" disabled={saving} />
          </SettingRow>
          <SettingRow title="本资源排版" description="字号、行高和正文宽度会在下次打开内容时保持；未调整的项继续继承版本或全局值。">
            <div className="flex flex-wrap justify-end gap-2">
              <SelectControl value={optionLabel(READING_FONT_SIZE_OPTIONS, draft.fontSize)} options={READING_FONT_SIZE_OPTIONS.map((option) => option.label)} onChange={(label) => updateDraft({ fontSize: optionValue(READING_FONT_SIZE_OPTIONS, label) })} ariaLabel="本资源字号" disabled={saving} />
              <SelectControl value={optionLabel(READING_LINE_HEIGHT_OPTIONS, draft.lineHeight)} options={READING_LINE_HEIGHT_OPTIONS.map((option) => option.label)} onChange={(label) => updateDraft({ lineHeight: optionValue(READING_LINE_HEIGHT_OPTIONS, label) })} ariaLabel="本资源行高" disabled={saving} />
              <SelectControl value={optionLabel(READING_WIDTH_OPTIONS, draft.contentWidth)} options={READING_WIDTH_OPTIONS.map((option) => option.label)} onChange={(label) => updateDraft({ contentWidth: optionValue(READING_WIDTH_OPTIONS, label) })} ariaLabel="本资源正文宽度" disabled={saving} />
            </div>
          </SettingRow>
          <SettingRow title="本资源阅读模式" description="只影响文本类阅读；PDF 仍使用原生页码。">
            <SelectControl
              value={draft.pagination === "paginated" ? "单页分页" : draft.pagination === "double" ? "双页分页" : "连续滚动"}
              options={["连续滚动", "单页分页", "双页分页"]}
              onChange={(label) => updateDraft({ pagination: label === "单页分页" ? "paginated" : label === "双页分页" ? "double" : "scroll" })}
              ariaLabel="本资源阅读模式"
              disabled={saving}
            />
          </SettingRow>
        </>
      )}
      {status === "ready" && result && draft?.section === "comic" && section === "comic" && (
        <>
          <SettingRow title="本资源阅读模式" description="覆盖当前漫画资源的单页、双页或条漫模式。">
            <SelectControl value={draft.viewMode === "single" ? "单页" : draft.viewMode === "double" ? "双页" : "条漫"} options={["单页", "双页", "条漫"]} onChange={(label) => updateDraft({ viewMode: label === "单页" ? "single" : label === "双页" ? "double" : "strip" })} ariaLabel="本资源阅读模式" disabled={saving} />
          </SettingRow>
          <SettingRow title="本资源阅读方向">
            <SegmentedControl value={draft.direction === "rtl" ? "从右向左" : "从左向右"} options={["从左向右", "从右向左"]} onChange={(label) => updateDraft({ direction: label === "从右向左" ? "rtl" : "ltr" })} ariaLabel="本资源阅读方向" disabled={saving} />
          </SettingRow>
          <SettingRow title="本资源页面间距与预加载">
            <div className="flex flex-wrap justify-end gap-2">
              <SelectControl value={draft.pageGap === "zero" ? "0 px" : draft.pageGap === "twelve" ? "12 px" : "24 px"} options={["0 px", "12 px", "24 px"]} onChange={(label) => updateDraft({ pageGap: label === "0 px" ? "zero" : label === "12 px" ? "twelve" : "twenty_four" })} ariaLabel="本资源页面间距" disabled={saving} />
              <SelectControl value={draft.preloadPages === "one" ? "1 页" : draft.preloadPages === "three" ? "3 页" : draft.preloadPages === "five" ? "5 页" : "不限制（安全上限）"} options={["1 页", "3 页", "5 页", "不限制（安全上限）"]} onChange={(label) => updateDraft({ preloadPages: label.startsWith("1") ? "one" : label.startsWith("3") ? "three" : label.startsWith("5") ? "five" : "unlimited" })} ariaLabel="本资源预加载页数" disabled={saving} />
            </div>
          </SettingRow>
        </>
      )}
      {status === "ready" && result && (
        <div className="flex flex-wrap items-center justify-end gap-4 border-t border-black/[0.05] px-6 py-4">
          <button type="button" onClick={() => { void reset() }} disabled={saving} className="text-[13px] font-medium text-[var(--haven-settings-muted)] transition-colors hover:text-[var(--haven-settings-foreground)] disabled:cursor-not-allowed disabled:opacity-50">重置本资源</button>
          <button type="button" onClick={() => { void save() }} disabled={saving} className="rounded-full bg-[var(--haven-settings-primary)] px-4 py-2 text-[13px] font-semibold text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50">{saving ? "保存中…" : "保存本资源设置"}</button>
        </div>
      )}
    </SettingsGroup>
  )
}



function agentBrokerStatusPresentation(status: AgentBrokerStatusDto | null, loading: boolean): { label: string; dot: string } {
  switch (status) {
    case "listening":
      return { label: "监听中", dot: "bg-[#34c759]" }
    case "busy":
      return { label: "端点被占用", dot: "bg-[#ff9500]" }
    case "unavailable":
      return { label: "不可用", dot: "bg-[#d70015]" }
    case "disabled":
      return { label: "已关闭", dot: "bg-[#c7ccd1]" }
    default:
      return { label: loading ? "读取中…" : "状态未知", dot: "bg-[#c7ccd1]" }
  }
}

/**
 * 外部 MCP 客户端「一键配置」的真实接线（MCP_EXTERNAL_AGENT_TRANSPORT.md §9.1.1）。
 *
 * 数据全部来自 `useMcpClientConfig`（→ gateway → Typed HavenClient → Tauri command →
 * Application service → 用户配置文件），组件不直接 invoke。
 *
 * 四条必须留在界面上的事实：
 * - **授权范围写在界面上**：只会写 `~/.codex/config.toml` 的 `[mcp_servers.haven]` 与
 *   `~/.claude.json` 的 `mcpServers.haven`；两个客户端之外没有按钮，也没有"自定义路径"。
 * - **只会新增/更新 Haven 这一条**：其它配置项原样保留，写入前还会留一份可恢复备份。
 * - **状态是后端读出来的**：`configured` 只表示"这一条与当前运行时一致"，不表示"客户端
 *   已经连上"；`blocked` / `malformed` 是"没有写入"，必须与"未配置"分开显示。
 * - **不显示任何文件内容**：这里只显示后端给出的状态、路径与原因。
 */
function McpClientAutoConfigRows({
  showNotice,
  brokerStatus,
  brokerEndpoint,
}: {
  showNotice: (message: string) => void
  brokerStatus: AgentBrokerStatusDto | null
  brokerEndpoint: string | null
}) {
  const clients = useMcpClientConfig()

  // Broker 的稳定标量（状态、端点）变化后重读自动配置状态：启用/停用只改 Broker，
  // 一键配置的 blocked/writable 由端点决定，否则会永久停在「被阻止」。
  // 只依赖两个原始值，不依赖 hook 返回的整个对象，避免 reload 循环。
  const reloadClients = clients.reload
  const firstBrokerObservation = useRef(true)
  useEffect(() => {
    if (firstBrokerObservation.current) {
      firstBrokerObservation.current = false
      return
    }
    void reloadClients()
  }, [brokerStatus, brokerEndpoint, reloadClients])

  const configure = async (entry: McpClientTargetStatusWire) => {
    const ok = await clients.configure(entry.target)
    // 只有权威写入成功才提示成功；失败由下面的错误行如实显示。
    if (ok) showNotice(`已写入 ${entry.label} 的 Haven 配置；其它配置项未改动`)
  }

  if (clients.status === null) {
    return (
      <>
        <SettingRow
          title="一键配置外部 MCP 客户端"
          description="只写 Codex 的 ~/.codex/config.toml 与 Claude Code 的 ~/.claude.json 里的 Haven 这一条，其它配置保持原样。"
        >
          {/*
            首次读取就失败时没有可用的 status，也就走不到下面的状态行：
            重读入口必须留在这里，否则一次 IPC 失败会变成一行既没有按钮、
            也看不到原因的「读取中」。
          */}
          <div className="flex items-center gap-3">
            <span className="text-[13px] text-[var(--haven-settings-muted-strong)]">{clients.loading ? "读取中…" : "未能读取客户端配置状态"}</span>
            <button type="button" onClick={() => void clients.reload()} disabled={clients.busy} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:text-[var(--haven-settings-muted-strong)]">重新读取状态</button>
          </div>
        </SettingRow>
        {clients.error !== null && (
          <SettingRow title="客户端配置读取失败" description={clients.error.message}>
            <button type="button" onClick={clients.dismissError} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
          </SettingRow>
        )}
      </>
    )
  }

  return (
    <>
      <SettingRow
        title="一键配置外部 MCP 客户端"
        description="为 Codex 或 Claude Code 配置栖阅接入。"
      >
        <div className="flex items-center gap-3">
          <span className="text-[13px] text-[var(--haven-settings-muted-strong)]">
            {clients.status.runtimeReady ? "随包分发的运行时已就绪" : "运行时未就绪"}
          </span>
          {/* 常驻刷新入口：Broker 已在外部就绪但仍显示 blocked 时，用户不必离开分区。 */}
          <button type="button" onClick={() => void clients.reload()} disabled={clients.busy} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:text-[var(--haven-settings-muted-strong)]">重新读取状态</button>
        </div>
      </SettingRow>
      <details className="ai-settings-help">
        <summary>配置与备份说明</summary>
        <p>授权范围只有两个固定位置：Codex 的 ~/.codex/config.toml（[mcp_servers.haven]）与 Claude Code 的 ~/.claude.json（mcpServers.haven）。写入是结构化合并，其它配置项原样保留，并在写入前留一份可恢复备份。</p>
      </details>
      {!clients.status.runtimeReady && clients.status.runtimeDetail.length > 0 && (
        <details className="ai-settings-help">
          <summary>运行时不可用</summary>
          <p>{clients.status.runtimeDetail}</p>
        </details>
      )}
      {clients.status.targets.map((entry) => (
        <SettingRow
          key={entry.target}
          title={`${entry.label} 的 Haven 配置`}
          description={entry.configPath === null ? entry.detail : `${entry.configPath} · ${entry.detail}`}
        >
          <div className="flex max-w-[420px] flex-col items-end gap-2">
            <div className="flex items-center gap-3">
              <span className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">{mcpClientStateLabel(entry.state)}</span>
              {entry.writable && (
                <button
                  type="button"
                  onClick={() => void configure(entry)}
                  disabled={clients.busy}
                  className="inline-flex h-[36px] items-center justify-center rounded-full bg-[var(--haven-settings-primary)] px-[16px] text-[12px] font-semibold leading-none text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {clients.pendingTarget === entry.target ? "写入中…" : mcpClientActionLabel(entry.state)}
                </button>
              )}
            </div>
            <p className="text-right text-[11px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[#8e8e93]">{mcpClientStatusNote(entry)}</p>
          </div>
        </SettingRow>
      ))}
      {clients.error !== null && (
        <SettingRow title="客户端配置操作失败" description={clients.error.message}>
          <div className="flex items-center gap-3">
            <button type="button" onClick={() => void clients.reload()} disabled={clients.busy} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:text-[var(--haven-settings-muted-strong)]">重新读取状态</button>
            <button type="button" onClick={clients.dismissError} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
          </div>
        </SettingRow>
      )}
    </>
  )
}

/**
 * 设置页「外部 Agent 接入」分组（A5 接线切片）。
 *
 * 数据全部来自 `useAgentBrokerSettings`（→ gateway → Typed HavenClient → Tauri
 * command → Rust Broker），组件不直接 invoke，也不自己拼端点：
 * - 默认事实来自客户端：读到 disabled 之前显示「读取中」，绝不预置成已开启；
 * - 端点只有真实监听（Named Pipe / Unix socket）才可复制，浏览器 Mock 的演示标识
 *   只标记「没有真实本地监听」，也不提供任何模板；
 * - 这里没有 approve / apply / reject 按钮：Broker 的请求集只有 context /
 *   create_proposal，提案的批准与写入只能回到栖阅界面。
 */
function ExternalAgentAccessSettings({ showNotice, registerReloader }: { showNotice: (message: string) => void; registerReloader: RegisterSettingsSectionReloader }) {
  const broker = useAgentBrokerSettings()
  const reloadBroker = broker.reload
  const [templateId, setTemplateId] = useState<AgentBrokerClientTemplateId>("codex")
  const [copyError, setCopyError] = useState<string | null>(null)

  const presentation = agentBrokerStatusPresentation(broker.status, broker.loading)
  // 模板只在真实端点下生成：拿 mock:// 拼出来的配置会被粘进客户端然后连不上。
  const template = broker.endpointKind === "live" && broker.endpoint !== null
    ? buildAgentBrokerMcpTemplate(broker.endpoint)
    : null
  const selectedTemplate = AGENT_BROKER_CLIENT_TEMPLATES.find((item) => item.id === templateId)
    ?? AGENT_BROKER_CLIENT_TEMPLATES[0]
  const isListening = broker.status === "listening"

  useEffect(() => registerReloader("ai", () => { void reloadBroker() }), [registerReloader, reloadBroker])

  const copyText = async (text: string, done: string) => {
    setCopyError(null)
    try {
      const clipboard = navigator.clipboard
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("clipboard unavailable")
      }
      await clipboard.writeText(text)
      showNotice(done)
    } catch {
      setCopyError("复制失败：当前环境不允许写入剪贴板，请手动选中上面的文本复制。")
    }
  }

  return (
    <SettingsGroup
      title="外部 Agent 接入"
      features={["ai.agentBroker", "ai.clientAutoConfig"]}
      description="让本机 Agent 通过 MCP 接入栖阅；默认关闭。"
    >
      <SettingRow
        title="接入状态"
        description="允许外部 Agent 提交建议，由你在栖阅中确认。"
      >
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--haven-settings-foreground)]">
            <span className={cn("h-[8px] w-[8px] rounded-full", presentation.dot)} />
            {presentation.label}
          </span>
          {isListening ? (
            <button type="button" onClick={() => void broker.disable()} disabled={broker.busy} className="inline-flex h-[36px] items-center justify-center rounded-full bg-black/[0.05] px-[16px] text-[12px] font-semibold leading-none text-[#1d1d1f] transition-colors hover:bg-black/[0.08] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#f5f5f5] dark:hover:bg-white/[0.12]">停用</button>
          ) : (
            <button type="button" onClick={() => void broker.enable()} disabled={broker.busy} className="inline-flex h-[36px] items-center justify-center rounded-full bg-[var(--haven-settings-primary)] px-[16px] text-[12px] font-semibold leading-none text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50">{broker.status === "busy" || broker.status === "unavailable" ? "重试启用" : "启用外部接入"}</button>
          )}
        </div>
      </SettingRow>
      {broker.reason !== null && (
        <SettingRow title="无法监听的原因" description={broker.reason}>
          <span className="text-[13px] text-[var(--haven-settings-muted-strong)]">由本机如实上报</span>
        </SettingRow>
      )}
      <details className="ai-settings-help">
        <summary className="cursor-pointer font-medium">权限与安全边界</summary>
        <p className="mt-2 leading-5">外部 Agent 没有 SQL、文件系统、Secret 或任意命令权限；只能读取脱敏上下文并创建待审批建议。批准、拒绝与应用改动均需你在栖阅中操作。</p>
      </details>
      {broker.endpointKind === "live" && (
        <SettingRow title="本地端点" description="由栖阅按当前用户解析的本地地址。它不是密钥，可以复制给本机 Agent 客户端。">
          <div className="flex max-w-[420px] items-center gap-2">
            <code className="truncate rounded-lg bg-[#f5f5f7] px-2 py-1 font-mono text-[11px] text-[#1d1d1f] dark:bg-[#2c2c2e] dark:text-[#f5f5f5]">{broker.endpoint}</code>
            <button type="button" onClick={() => void copyText(broker.endpoint ?? "", "已复制本地端点")} className="shrink-0 rounded-full px-[8px] py-[8px] text-xs font-semibold text-[var(--haven-settings-primary)]">复制</button>
          </div>
        </SettingRow>
      )}
      {broker.endpointKind === "preview" && (
        <SettingRow title="本地端点" description="这里没有可复制的地址，下面也不会给出连接模板。">
          <span className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">浏览器预览：没有真实本地监听</span>
        </SettingRow>
      )}
      {broker.endpointKind === "unknown" && (
        <SettingRow title="本地端点" description="端点形态不在本机允许的闭合集合内，因此不提供复制。">
          <span className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">未识别</span>
        </SettingRow>
      )}
      {template !== null && (
        <SettingRow
          title="MCP 连接配置"
          description="把这段 JSON 放进你所用客户端（Codex / Claude Code / DSH / Pi）的 MCP 服务器配置；四者内容完全相同，差别只在放进哪个配置文件。"
        >
          <div className="flex max-w-[440px] flex-col items-end gap-2">
            <div className="flex items-center gap-3">
              <span className="text-[12px] text-[var(--haven-settings-muted-strong)]">客户端</span>
              <SelectControl
                value={selectedTemplate.label}
                options={AGENT_BROKER_CLIENT_TEMPLATES.map((item) => item.label)}
                onChange={(value) => {
                  const next = AGENT_BROKER_CLIENT_TEMPLATES.find((item) => item.label === value)
                  if (next) setTemplateId(next.id)
                }}
                ariaLabel="配置模板"
              />
            </div>
            <p className="text-right text-[11px] leading-5 text-[var(--haven-settings-muted-strong)]">{selectedTemplate.hint}{AGENT_BROKER_TEMPLATE_NOTE}</p>
            <pre className="max-h-[220px] w-full overflow-auto rounded-xl bg-[#f5f5f7] p-3 text-left font-mono text-[11px] leading-5 text-[#1d1d1f] dark:bg-[#2c2c2e] dark:text-[#f5f5f5]">{template}</pre>
            <button type="button" onClick={() => void copyText(template, "已复制 MCP 连接配置")} className="rounded-full px-[8px] py-[8px] text-xs font-semibold text-[var(--haven-settings-primary)]">复制配置</button>
          </div>
        </SettingRow>
      )}
      {broker.error !== null && (
        <SettingRow title="接入操作失败" description={broker.error.message}>
          <div className="flex items-center gap-3">
            <button type="button" onClick={() => void broker.reload()} disabled={broker.busy} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:text-[var(--haven-settings-muted-strong)]">重新读取状态</button>
            <button type="button" onClick={broker.dismissError} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
          </div>
        </SettingRow>
      )}
      <McpClientAutoConfigRows
        showNotice={showNotice}
        brokerStatus={broker.status}
        brokerEndpoint={broker.endpoint}
      />
      {copyError !== null && (
        <SettingRow title="复制失败" description={copyError}>
          <button type="button" onClick={() => setCopyError(null)} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
        </SettingRow>
      )}
    </SettingsGroup>
  )
}

/**
 * 设置页「内置技能」分组的真实接线（原生 Skill 运行时）。
 *
 * 数据全部来自 `useAgentSkills`（→ gateway → Typed HavenClient → Tauri command →
 * Application service → SQLite 权威状态），组件不直接 invoke，也不持有第二份状态。
 *
 * 三条必须留在界面上的事实：
 * - **技能正文不进前端**：这里只显示 id、frontmatter 描述与注入字数。正文由 Rust 编译期
 *   嵌入，只在模型请求内部拼装，因此界面没有"编辑技能 / 导入技能 / 按路径加载"入口。
 * - **三态分离**：`stale`（启用过，但随应用分发的内容已经变了）必须与「未启用」分开显示。
 *   把 stale 折叠成「已启用」会让用户以为旧内容还在起作用。
 * - **启用不等于授权**：技能只是模型请求里的说明性上下文，不新增工具、不改变能力清单，
 *   也不能写入设置——任何设置改动仍然停在 pending 提案上，批准只能由用户在栖阅界面完成。
 */
function SkillsSettings({ showNotice, registerReloader }: { showNotice: (message: string) => void; registerReloader: RegisterSettingsSectionReloader }) {
  const skills = useAgentSkills()
  const reloadSkills = skills.reload

  useEffect(() => registerReloader("ai", () => { void reloadSkills() }), [registerReloader, reloadSkills])

  const toggle = async (skillId: string, enabled: boolean) => {
    const ok = await skills.setEnabled(skillId, enabled)
    // 只有权威写入成功才提示；失败由下面的错误行如实显示，不在这里说"已启用"。
    if (ok) showNotice(enabled ? "已启用内置技能；栖伴后续请求会携带相应说明" : "已停用内置技能")
  }

  return (
    <>
      <SettingsGroup
        title="本机内置技能"
        features={["skills.builtinRuntime"]}
        description="随栖阅提供的内置技能，可启用或停用；当前不支持导入或编辑自定义技能。"
        action={skills.error === null && (
          <button
            type="button"
            aria-label="重新读取内置技能"
            onClick={() => void skills.reload()}
            disabled={skills.busy || skills.loading}
            className="shrink-0 text-[11px] font-semibold text-[var(--haven-settings-primary)] transition-colors hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            重新读取
          </button>
        )}
      >
        <details className="ai-settings-help">
          <summary>技能不是权限</summary>
          <p>技能为栖伴提供任务说明，不会增加权限；设置改动会形成待批准提案，只有你在栖阅中批准后才会应用。</p>
        </details>
        {skills.loading && (
          <SettingRow title="内置技能目录" description="正在读取本机权威状态…">
            <span className="text-[13px] text-[var(--haven-settings-muted-strong)]">读取中</span>
          </SettingRow>
        )}
        {skills.error !== null && (
          <div role="alert">
            <SettingRow title="读取或写入失败" description={skills.error.message}>
              <div className="flex items-center gap-3">
                <button type="button" onClick={() => void skills.reload()} disabled={skills.busy} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:text-[var(--haven-settings-muted-strong)]">重新读取</button>
                <button type="button" onClick={skills.dismissError} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
              </div>
            </SettingRow>
          </div>
        )}
        {!skills.loading && skills.error === null && skills.skills !== null && skills.skills.length === 0 && (
          <SettingRow title="内置技能目录为空" description={NO_BUILTIN_SKILLS}>
            <span className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">目录为空</span>
          </SettingRow>
        )}
        {(skills.skills ?? []).map((skill) => (
          <SettingRow
            key={skill.skillId}
            icon={<FileText className="h-[19px] w-[19px]" strokeWidth={1.8} />}
            title={skill.skillId}
            description={skill.description}
          >
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--haven-settings-foreground)]">
                <span className={cn("h-[8px] w-[8px] rounded-full", agentSkillIsEffective(skill.state) ? "bg-[#34c759]" : skill.state === "stale" ? "bg-[#ff9500]" : "bg-[#c7ccd1]")} />
                {agentSkillStateLabel(skill.state)}
              </span>
              <span className="text-[11px] text-[var(--haven-settings-muted-strong)]">{agentSkillCharsLabel(skill.instructionsChars)}</span>
              <button
                type="button"
                onClick={() => void toggle(skill.skillId, agentSkillToggleTarget(skill.state))}
                disabled={skills.pendingSkillId !== null || skills.error !== null}
                className="inline-flex h-[36px] items-center justify-center rounded-full bg-[var(--haven-settings-primary)] px-[16px] text-[12px] font-semibold leading-none text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {agentSkillActionLabel(skill.state)}
              </button>
            </div>
          </SettingRow>
        ))}
      </SettingsGroup>
    </>
  )
}

/**
 * 设置页 AI 分组的真实接线（A2 AI Provider 基础切片）。
 *
 * 数据全部来自 `useAiProviderSettings`（→ gateway → Typed HavenClient → Tauri
 * command → Application）。组件不直接 invoke，也不接触任何密钥原文：
 * - API Key 只单向提交，界面只显示「已配置 / 未配置」；
 * - 模型只能来自 Provider 的模型目录；没有可用模型时显示「无可用模型」，
 *   绝不写入或推断示例模型名；
 * - 目录状态与网络错误分开呈现，可重试错误带重试入口。
 *
 * 控制器**由调用方（`SettingsContent`）持有并传入**，因此「重读」必须转调同一个
 * `reload`：本组件会随分区切换被卸载重建，若自己再建一个控制器，栖伴拿到的就未必是
 * 用户在这里选中的那一份。
 */
type AiProviderProfileDraftState = {
  mode: "create" | "edit"
  profileId: string
  displayName: string
  endpoint: string
}

/**
 * 「已选模型不在当前目录里」在下拉**触发器**上的呈现。
 *
 * 它只属于触发器文案，绝不能混进 `options`：混进去就会变成一项 `role="option"`、点了却
 * 什么都不写的假模型。`SelectControl` 本来就允许 value 不在 options 里（`NO_MODEL_SELECTED`
 * 正是这种用法），因此触发器可以如实说出"本机仍记着哪个模型、需要重新选择"，而选项列表
 * 里只有目录里的真实模型。
 */
function savedModelUnavailableLabel(modelId: string): string {
  return `已选模型不可用：${modelId}（请重新选择）`
}

/**
 * 关闭「AI 设置」前的未保存草稿确认。
 *
 * 不复用通知中心的 `confirm()`：面板是原生模态 `<dialog>`（top layer），而通知中心渲染在
 * `document.body` 的普通层里，在那个位置既点不到也看不见。文案只陈述这次操作丢什么：
 * 草稿与尚未提交的密钥输入，profile 保存与 API Key 保存仍是两条独立写入，不会被一起保存。
 */
function AiSettingsDraftCloseConfirm({ busy, onKeepEditing, onDiscard }: {
  busy: boolean
  onKeepEditing: () => void
  onDiscard: () => void
}) {
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  // 初始焦点落在"继续编辑"这一侧：默认停在"放弃修改"上，一次回车就丢草稿。
  useEffect(() => { keepEditingRef.current?.focus() }, [])
  return (
    <div
      role="group"
      aria-label="未保存的 AI 配置"
      className="mb-6 rounded-2xl border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] px-4 py-3"
    >
      <p className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">有未保存的 AI 配置</p>
      <p className="mt-[6px] text-[12px] leading-5 text-[var(--haven-settings-muted-strong)]">
        关闭前是否放弃当前未保存的配置与 API Key 输入？
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          ref={keepEditingRef}
          type="button"
          onClick={onKeepEditing}
          className="inline-flex h-[32px] items-center justify-center rounded-full border border-[var(--haven-settings-control-border)] px-[14px] text-[12px] font-medium text-[var(--haven-settings-foreground)] transition-colors hover:bg-[var(--haven-settings-card-hover)]"
        >
          继续编辑
        </button>
        <button
          type="button"
          onClick={onDiscard}
          disabled={busy}
          className="inline-flex h-[32px] items-center justify-center rounded-full border border-[var(--haven-settings-danger-20)] px-[14px] text-[12px] font-semibold text-[var(--haven-settings-danger)] transition-colors hover:bg-[var(--haven-settings-danger-06)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          放弃修改
        </button>
      </div>
    </div>
  )
}

function AiSettings({ aiSelection, showNotice, registerReloader, onDirtyChange, onBusyChange }: {
  aiSelection: AiProviderSelection
  showNotice: (message: string) => void
  registerReloader: RegisterSettingsSectionReloader
  /** 只上报事实给 `SettingsContent` 的关闭守卫：有没有会丢的输入、有没有写入在途。 */
  onDirtyChange?: (dirty: boolean) => void
  onBusyChange?: (busy: boolean) => void
}) {
  // 选择由分区之上持有：本组件会随分区切换被卸载重建，选中的 Provider 不能因此丢回列表第一项。
  const ai = aiSelection.controller
  const reloadAi = ai.reload
  const [draft, setDraft] = useState<AiProviderProfileDraftState | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState("")
  const [isKeyEditorOpen, setIsKeyEditorOpen] = useState(false)
  const [guidedProfileId, setGuidedProfileId] = useState<string | null>(null)
  const [modelCapabilityQuery, setModelCapabilityQuery] = useState("")
  /**
   * 删除确认在途的闸门。
   *
   * 确认框是异步的：弹窗还开着时用户完全可以切到另一个配置再点确认，于是"确认的是 A、
   * 删掉的是 B"（连同 B 的 API Key）。目标因此在点开确认时锁定为 `{profileId, revision}`。
   * `deleteConfirmPendingRef` 是同步副本，`deleteConfirmPending` 只驱动 UI。
   */
  const [deleteConfirmPending, setDeleteConfirmPending] = useState(false)
  const deleteConfirmPendingRef = useRef(false)
  const [deleteTarget, setDeleteTarget] = useState<{ profileId: string; revision: string; displayName: string } | null>(null)
  const [deleteInFlight, setDeleteInFlight] = useState(false)
  const deleteInFlightRef = useRef(false)
  const deleteCancelButtonRef = useRef<HTMLButtonElement>(null)
  /** 同一个事实也交给 Hook（确认框由页面持有，Hook 看不到它），否则确认期间的写入会和待确认的删除交错留下孤儿 secret。 */
  const { setDeleteConfirmPending: markDeleteConfirmPending } = ai
  const deletePanelMounted = useRef(true)
  useEffect(() => {
    deletePanelMounted.current = true
    return () => {
      deletePanelMounted.current = false
      if (deleteConfirmPendingRef.current) {
        deleteConfirmPendingRef.current = false
        markDeleteConfirmPending(false)
      }
    }
  }, [markDeleteConfirmPending])
  /**
   * 本组件被销毁时，作废这份草稿留下的失败重放。
   *
   * 草稿只活在 `AiSettings` 里，控制器却挂在分区之上：关闭面板、切走 AI 分区、路由离开
   * 都会销毁本组件而控制器存活。若不作废，失败保存的重放请求就跟着活下来——重新打开面板
   * 点「重试」，写回的正是刚刚随组件一起消失的那份草稿。
   *
   * 走 `disposeDraftOwner` 而不是 `discardDraftIntent`：浏览器历史后退不经过关闭按钮的
   * 守卫，写入在途时面板照样会消失（`discardDraftIntent` 此时会拒绝，而它的返回值在这里
   * 没人能处理）。写入继续跑完，只是迟到的失败不再带着可重放的输入回来。
   * 这条只在**真的被销毁**时触发：点「继续编辑」取消关闭不会卸载本组件，失败提示与重试
   * 都原样保留。回调放 ref，卸载清理才不会因为父组件换了个函数身份而提前触发。
   */
  const disposeDraftRef = useRef(ai.disposeDraftOwner)
  useEffect(() => { disposeDraftRef.current = ai.disposeDraftOwner })
  useEffect(() => () => { disposeDraftRef.current() }, [])
  /** Mock 的凭据与模型目录都是内存 + 契约 fixture：预览路径必须逐条改口径，不能复用"已写入系统凭据管理器"这类生产文案。 */
  const mockMode = getHavenClientMode() === "mock"

  // 「重新加载配置」按当前分区转调：这里登记的是**调用方持有的那个**控制器的 reload。
  useEffect(
    () => registerReloader("ai", () => { void reloadAi() }),
    [registerReloader, reloadAi],
  )

  // 回调放 ref：信号 effect 只跟事实跑；清理函数在卸载时复位父组件标记，免得留下过期事实。
  const dirtyListenerRef = useRef(onDirtyChange)
  const busyListenerRef = useRef(onBusyChange)
  useEffect(() => {
    dirtyListenerRef.current = onDirtyChange
    busyListenerRef.current = onBusyChange
  })

  // Provider 列表读取失败时，保留的快照只供恢复后收敛，不能继续驱动任何动作。
  const selected = ai.state.loadError === null ? ai.selectedProfile : null
  const modelOptionStrings = ai.modelOptions.filter((option) => ai.state.catalog?.models.some((model) => model.modelId === option.modelId && model.chat !== "unsupported")).map((option) => (
    option.label === option.modelId ? option.modelId : `${option.label} (${option.modelId})`
  ))
  // 三个状态必须分开显示：无可用模型（目录为空）/ 未选择（有模型但还没选）/ 已选模型。
  // 把"还没选"显示成"无可用模型"会在目录非空时谎报没有模型。
  //
  // 第四个状态必须单独存在：**已选模型不在当前目录里**。保存时保留的 `selectedModelId`
  // 仍在生效（建议生成按它校验并报告模型不可用），把这种情况显示成"未选择"就是说
  // 本机没有选择——而用户明明选过，只是这次目录里没有它。
  const savedModelId = selected?.selectedModelId ?? null
  const savedModelOption = savedModelId === null
    ? null
    : modelOptionStrings.find((option) => option === savedModelId
      || option.endsWith(`(${savedModelId})`)) ?? null
  const savedCatalogModel = ai.state.catalog?.models.find((model) => model.modelId === savedModelId)
  const savedModelUnsupported = savedCatalogModel?.chat === "unsupported"
  const savedModelMissing = ai.hasAvailableModel && savedModelId !== null && !savedCatalogModel
  const savedModelUnavailable = savedModelMissing || savedModelUnsupported
  // 选项列表**只**放目录里的真实模型：已失效的已选项不是候选，做成 option 只会得到一项
  // 点了没有任何写入的假模型。已失效的事实留在触发器文案里（value 允许不在 options 里）。
  const catalogModelOptions = modelOptionStrings
  const hasChatModels = modelOptionStrings.length > 0
  const selectedModelValue = !hasChatModels
    ? ai.hasAvailableModel ? "没有可用于对话的模型" : ai.unavailableModelLabel
    : savedModelUnavailable && savedModelId !== null
      ? savedModelUnsupported ? `已选模型不支持对话：${savedModelId}（请重新选择）` : savedModelUnavailableLabel(savedModelId)
      : savedModelOption ?? NO_MODEL_SELECTED
  const capabilityMatches = ai.modelOptions.filter((option) => `${option.modelId} ${option.label}`.toLocaleLowerCase().includes(modelCapabilityQuery.toLocaleLowerCase()))

  const draftProfileId = draft?.profileId ?? selected?.profileId ?? ""
  const draftDisplayName = draft?.displayName ?? selected?.displayName ?? ""
  const draftEndpoint = draft?.endpoint ?? selected?.endpoint ?? ""
  const isDirty = draft !== null
  const isCreating = draft?.mode === "create"
  /**
   * 放弃草稿：**作废这份草稿留下的失败快照，再收起草稿**。
   *
   * 只写 `setDraft(null)` 时，错误横幅仍然开着，它的「重试」仍持有刚被放弃的那份草稿：
   * 用户看到界面恢复成已保存值，片刻之后配置却变成了他刚刚放弃的内容。新建与编辑是
   * 同一个意图边界，走同一条退出路径。
   *
   * 写入在途时不受理：那一次写入还没有结论，放弃不能假装把它取消掉。
   */
  const discardDraft = () => {
    if (profileDraftLocked) return
    if (!ai.discardDraftIntent()) return
    setDraft(null)
  }
  // 未提交的 API Key 输入也只活在组件状态里（不落盘、不回填），面板一关同样取不回来。
  const hasUnsavedInput = isDirty || apiKeyDraft.length > 0
  // 只取 `saving`：删除确认是另一条生命周期，并进来会拖住关闭；而写入结果只挂在即将消失的界面上。
  const writeInFlight = ai.state.saving
  /**
   * 用**已保存**的那一份去动作的入口，草稿未保存时一律停用。
   *
   * 读模型目录 / 切启用 / 选默认模型，以及写、清 API Key，执行的都是本机已保存的配置与
   * 它的凭据；屏幕上却是另一份还没保存的地址——请求打到旧地址，界面没有任何线索。
   * `saving` 与 `deleteConfirmPending` 一并带上，与其它写入入口的闸门一致。
   */
  const savedConfigActionsBlocked = isDirty || ai.state.saving || deleteConfirmPending
  const guidedReady = Boolean(selected?.enabled && !isDirty && savedModelOption !== null && hasChatModels)
  // 写入在途时冻结草稿输入：保存成功后会把草稿收起，期间的输入会被静默吃掉。
  const profileDraftLocked = ai.state.saving || deleteConfirmPending

  useEffect(() => {
    dirtyListenerRef.current?.(hasUnsavedInput)
    return () => { dirtyListenerRef.current?.(false) }
  }, [hasUnsavedInput])
  useEffect(() => {
    busyListenerRef.current?.(writeInFlight)
    return () => { busyListenerRef.current?.(false) }
  }, [writeInFlight])
  /**
   * 明文端点与 `localhost` 别名是两类不同的拒绝原因，提示也必须分开：
   * 前者要换协议（HTTPS），后者只要把主机名写成显式回环字面量。
   *
   * `localhost` 行不算"明文远程地址"（`selectedEndpointInsecure` 对 `https://localhost`
   * 为 false），但它同样用不了——模型发现与设置建议都会以固定错误失败。这里让它和明文行
   * 共用同一条可见提示，避免用户只看到"拉不到模型"而没有任何可执行的结论。
   */
  const endpointIsLocalhostAlias = selected !== null && isLocalhostAliasEndpoint(selected.endpoint)
  const showEndpointWarning = ai.selectedEndpointInsecure || endpointIsLocalhostAlias
  const profileOptions = ai.state.profiles.map((profile) => `${profile.displayName} (${profile.profileId})`)
  const selectedProfileOption = selected
    ? `${selected.displayName} (${selected.profileId})`
    : ""

  const beginCreateProfile = () => {
    // 新建会把手头的草稿换成另一份（没有草稿时同样要作废）：之前那次 profile 写入的
    // 失败重放不能再留着。`draft === null` 也要作废——重放依据属于上一次焦点，而不是
    // "此刻有没有草稿"：否则用户在新草稿上点「重试」，写回的是上一份被放弃的输入。
    if (!ai.discardDraftIntent()) return
    const occupied = new Set(ai.state.profiles.map((profile) => profile.profileId))
    let index = 1
    while (occupied.has(`provider-${index}`)) index += 1
    setDraft({
      mode: "create",
      profileId: `provider-${index}`,
      displayName: "自建网关",
      endpoint: "https://",
    })
  }

  const updateDraft = (patch: Partial<Pick<AiProviderProfileDraftState, "profileId" | "displayName" | "endpoint">>) => {
    setDraft((current) => ({
      mode: current?.mode ?? "edit",
      profileId: current?.profileId ?? selected?.profileId ?? "",
      displayName: current?.displayName ?? selected?.displayName ?? "",
      endpoint: current?.endpoint ?? selected?.endpoint ?? "",
      ...patch,
    }))
  }

  const submitProfile = async () => {
    const ok = await ai.saveProfile({
      profileId: draftProfileId,
      displayName: draftDisplayName,
      endpoint: draftEndpoint,
      enabled: isCreating ? true : selected?.enabled ?? true,
      selectedModelId: isCreating ? null : selected?.selectedModelId ?? null,
      createOnly: isCreating,
    })
    if (ok) {
      setDraft(null)
      if (isCreating) setGuidedProfileId(draftProfileId)
      showNotice(mockMode
        ? "已保存到浏览器预览（Mock/预览）：没有写入本机数据库。"
        : "AI 服务配置已保存")
    }
  }

  const submitApiKey = async () => {
    // 与按钮的停用同一条判断：草稿未保存时凭据写入绑定的是**已保存**那份配置的地址。
    if (savedConfigActionsBlocked) return
    const secret = apiKeyDraft
    // 先清空本地草稿，再提交：无论成功与否，密钥原文都不留在组件状态里。
    setApiKeyDraft("")
    setIsKeyEditorOpen(false)
    const ok = await ai.submitApiKey(secret)
    // Mock 只把它记在内存里：这里若照抄生产文案，用户会以为系统凭据管理器里真的有这份密钥。
    showNotice(ok
      ? mockMode
        ? "已保存到浏览器预览的内存状态（Mock/预览）：没有写入系统凭据管理器。"
        : "API Key 已写入系统凭据管理器"
      : "API Key 写入失败，请重试")
  }

  /** 在 AI 设置模态框内显示确认，通知浮层会被原生模态框的 top layer 遮住。 */
  const requestDeleteProfile = () => {
    if (deleteConfirmPendingRef.current || ai.state.saving) return
    // 目标在确认之前定下：确认文案与实际删除都绑定它，而不是"确认那一刻选中的东西"。
    const target = selected
      ? { profileId: selected.profileId, revision: selected.revision, displayName: selected.displayName }
      : null
    if (!target) return
    deleteConfirmPendingRef.current = true
    markDeleteConfirmPending(true)
    setDeleteConfirmPending(true)
    setDeleteTarget(target)
  }

  const clearDeleteConfirmation = () => {
    if (deleteInFlightRef.current) return
    deleteConfirmPendingRef.current = false
    markDeleteConfirmPending(false)
    setDeleteConfirmPending(false)
    setDeleteTarget(null)
  }

  const confirmDeleteProfile = async () => {
    const target = deleteTarget
    if (!target || !deleteConfirmPendingRef.current || deleteInFlightRef.current || ai.state.saving) return
    deleteInFlightRef.current = true
    setDeleteInFlight(true)
    try {
      if (!deletePanelMounted.current) return
      const ok = await ai.deleteProfile({ profileId: target.profileId, revision: target.revision })
      if (ok) {
        setDraft(null)
        setApiKeyDraft("")
        setIsKeyEditorOpen(false)
      }
      showNotice(ok
        ? mockMode
          ? "已从浏览器预览移除该配置（Mock/预览）：没有删除本机数据库记录，也没有触碰系统凭据管理器。"
          : "已删除配置并清除其 API Key"
        // 不写死「请重试」：CAS 冲突时旧 revision 不能安全重放，权威列表已回读，
        // 用户需要看过最新内容后重新确认删除。具体原因见下方错误提示。
        : "删除失败，请查看错误提示；若配置已被其它操作修改，请检查最新内容后重新确认。")
    } finally {
      deleteInFlightRef.current = false
      setDeleteInFlight(false)
      if (deleteConfirmPendingRef.current) clearDeleteConfirmation()
    }
  }

  useEffect(() => {
    if (deleteTarget) deleteCancelButtonRef.current?.focus({ preventScroll: true })
  }, [deleteTarget])

  return (
    <>
      <SettingsGroup title="模型服务" features={["ai.providerProfile", "ai.providerCredential", "ai.providerModel"]} description="连接你的模型服务，供 AI 工作台使用。">
        {ai.state.loadError && (
          <div role="alert" className="mx-5 mb-3 flex items-center justify-between gap-3 rounded-2xl border border-[#d70015]/15 bg-[#fff1f0] px-4 py-3 text-xs text-[#d70015]">
            <span>{ai.state.loadError.message}</span>
            {ai.state.loadError.retryable && <button type="button" onClick={() => void ai.reload()} className="shrink-0 font-semibold text-[var(--haven-settings-primary)]">重试</button>}
          </div>
        )}
        {/* 停用而不说明原因等于死路；不用 role="alert"：这是持续状态，不是一次新的失败。 */}
        {isDirty && !isCreating && !ai.state.loadError && (
          <p data-testid="ai-profile-draft-notice" className="mx-5 mb-3 rounded-2xl border border-[#ff9500]/25 bg-[#fff8e5] px-4 py-3 text-xs leading-5 text-[#7a5a1a] dark:border-[#ff9500]/30 dark:bg-[#3a2f12] dark:text-[#f0b429]">
            请先保存配置。保存或放弃修改后，即可获取模型、切换启用状态、选择默认模型和管理 API Key。
          </p>
        )}
        {!ai.state.loading && !ai.state.loadError && ai.state.profiles.length > 0 && (
          <SettingRow title="当前服务" description={`本机已配置 ${ai.state.profiles.length} 个 AI 服务，可分别保存凭据与默认模型。`}>
            <div className="flex items-center gap-3">
              <SelectControl
                value={selectedProfileOption}
                options={profileOptions}
                onChange={(value) => {
                  const profile = ai.state.profiles.find(
                    (item) => `${item.displayName} (${item.profileId})` === value,
                  )
                  if (!profile) return
                  // 切换配置同样是放弃这份草稿：失败快照里的重放入口一并作废。
                  if (!ai.discardDraftIntent()) return
                  setDraft(null)
                  setApiKeyDraft("")
                  setIsKeyEditorOpen(false)
                  ai.selectProfile(profile.profileId)
                }}
                ariaLabel="当前 AI 服务"
                disabled={savedConfigActionsBlocked}
              />
              <button
                type="button"
                onClick={beginCreateProfile}
                disabled={savedConfigActionsBlocked}
                className="shrink-0 rounded-full px-[8px] py-[8px] text-xs font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                新建配置
              </button>
            </div>
          </SettingRow>
        )}
        {ai.state.loading ? (
          <SettingRow title="AI 服务配置" description="正在读取本机配置…"><span className="text-[13px] text-[var(--haven-settings-muted-strong)]">读取中</span></SettingRow>
        ) : ai.state.loadError ? (
          <SettingRow title="AI 服务配置暂不可用" description="读取失败时不会显示为空配置，也不会允许覆盖本机服务设置。">
            {ai.state.loadError.retryable && <button type="button" onClick={() => void ai.reload()} className="text-[13px] font-semibold text-[var(--haven-settings-primary)]">重试读取</button>}
          </SettingRow>
        ) : isCreating ? (
          <>
            <div className="mx-[20px] mb-[20px] rounded-[10px] border border-[var(--haven-settings-border)] p-[16px] text-[13px]">
              <p className="font-semibold">第 1 步 · 添加模型服务</p>
              <p className="mt-[8px] text-[var(--haven-settings-muted-strong)]">先保存名称和服务地址，再按需配置凭据，最后选择默认模型。每一步都会单独显示保存结果。</p>
            </div>
            <details className="mx-[20px] mb-[16px] text-sm"><summary className="cursor-pointer text-[var(--haven-settings-muted-strong)]">高级：内部标识（已自动生成）</summary>
            <SettingRow title="配置 ID" description="通常无需修改，用于区分本机服务。">
              <input value={draftProfileId} onChange={(event) => updateDraft({ profileId: event.target.value })} disabled={profileDraftLocked} className="h-10 w-[260px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50" aria-label="配置 ID" />
            </SettingRow>
            </details>
            <SettingRow title="配置名称">
              <input value={draftDisplayName} onChange={(event) => updateDraft({ displayName: event.target.value })} disabled={profileDraftLocked} className="h-10 w-[260px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50" aria-label="配置名称" />
            </SettingRow>
            <SettingRow title="API 地址" description="填写服务提供的 OpenAI Compatible 地址；已带 /v1 的地址可以直接使用。本机服务的填写方式见下方 API 连接。">
              <input value={draftEndpoint} onChange={(event) => updateDraft({ endpoint: event.target.value })} disabled={profileDraftLocked} className="h-10 w-[260px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50" aria-label="API 地址" />
            </SettingRow>
            <SettingRow title="保存配置" description="第 1 步：保存地址后，继续配置凭据和默认模型。">
              <div className="flex items-center gap-3">
                <button type="button" onClick={discardDraft} disabled={profileDraftLocked} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)] disabled:cursor-not-allowed disabled:opacity-50">放弃</button>
                <button type="button" aria-label="保存" onClick={() => void submitProfile()} disabled={ai.state.saving || deleteConfirmPending} className="inline-flex h-[36px] items-center justify-center rounded-full bg-[var(--haven-settings-primary)] px-[16px] text-[12px] font-semibold leading-none text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50">保存并继续</button>
              </div>
            </SettingRow>
          </>
        ) : selected ? (
          <>
            <SettingRow title="配置名称" description="本机标识，只用于区分多个 Provider。">
              <input
                value={draftDisplayName}
                onChange={(event) => updateDraft({ displayName: event.target.value })}
                disabled={profileDraftLocked}
                className="h-10 w-[260px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="配置名称"
              />
            </SettingRow>
            <SettingRow title="启用智能功能" description={endpointIsLocalhostAlias ? "该配置的地址写的是 localhost 或其子域名，栖阅只接受显式写出的本机回环地址，因此不能启用。请把主机名改成 127.0.0.1 或 [::1]（保留端口和路径）后保存。" : ai.selectedEndpointInsecure ? "该配置使用远程 HTTP 明文地址，不能启用。请先把地址改成 HTTPS 并保存。" : "停用后不会向该 Provider 发起任何请求。"}>
              <Toggle
                checked={selected.enabled}
                onChange={(value) => void ai.saveProfile({
                  profileId: selected.profileId,
                  displayName: selected.displayName,
                  endpoint: selected.endpoint,
                  enabled: value,
                  selectedModelId: selected.selectedModelId,
                })}
                disabled={ai.selectedEndpointInsecure || endpointIsLocalhostAlias || savedConfigActionsBlocked}
                label="启用智能功能"
              />
            </SettingRow>
            <SettingRow title="API 协议" description="决定请求与响应的编排协议，而不是具体服务商。">
              <span className="text-[13px] font-semibold text-[var(--haven-settings-foreground)]">OpenAI Compatible</span>
            </SettingRow>
            <SettingRow title="API 地址" description="填写服务提供的 OpenAI Compatible 地址；已带 /v1 的地址可以直接使用。本机服务的填写方式见下方 API 连接。">
              <input
                value={draftEndpoint}
                onChange={(event) => updateDraft({ endpoint: event.target.value })}
                disabled={profileDraftLocked}
                className="h-10 w-[260px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="API 地址"
              />
            </SettingRow>
            {showEndpointWarning && (
              <div role="alert" className="mx-5 mb-3 rounded-2xl border border-[#ff9500]/25 bg-[#fff8e5] px-4 py-3 text-xs leading-5 text-[#7a5a1a] dark:border-[#ff9500]/30 dark:bg-[#3a2f12] dark:text-[#f0b429]">
                {endpointIsLocalhostAlias
                  ? `该配置保存的是 localhost 或其子域名地址，栖阅不接受这种本机写法（${LOCALHOST_ALIAS_ENDPOINT_CODE}）。本机服务请将 localhost 或其子域名改为 127.0.0.1 或 [::1]，并保留端口和路径。`
                  : `该配置保存的是远程 HTTP 明文地址，栖阅不会向它发起请求（${INSECURE_ENDPOINT_CODE}）。改成 HTTPS 并保存后即可恢复；本机 127.0.0.1 / [::1] 网关可使用 HTTP。`}
              </div>
            )}
            {isDirty && (
              <SettingRow title="保存配置" description="只有本机配置；不包含 API Key。">
                <div className="flex items-center gap-3">
                  <button type="button" onClick={discardDraft} disabled={profileDraftLocked} className="text-[13px] font-medium text-[var(--haven-settings-muted-strong)] disabled:cursor-not-allowed disabled:opacity-50">放弃</button>
                  <button type="button" onClick={() => void submitProfile()} disabled={ai.state.saving || deleteConfirmPending} className="inline-flex h-[36px] items-center justify-center rounded-full bg-[var(--haven-settings-primary)] px-[16px] text-[12px] font-semibold leading-none text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50">保存</button>
                </div>
              </SettingRow>
            )}
            <SettingRow title="API Key" description={mockMode ? "Mock/预览：密钥只记在浏览器内存里，刷新即失效，也不会写入任何系统凭据存储。" : "密钥只单向写入系统凭据管理器，设置界面不显示原文，也不会回填。"}>
              <div className="flex items-center gap-[8px]">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">{ai.credentialConfigured ? "已配置" : "未配置"}{ai.credentialConfigured && <CircleCheck className="h-[15px] w-[15px] text-[#34c759]" strokeWidth={2.2} />}</span>
                {isKeyEditorOpen ? (
                  <>
                    <input
                      type="password"
                      value={apiKeyDraft}
                      onChange={(event) => setApiKeyDraft(event.target.value)}
                      placeholder="粘贴 API Key"
                      aria-label="API Key"
                      autoComplete="off"
                      disabled={deleteConfirmPending}
                      className="h-10 w-[200px] rounded-xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-control)] px-3 text-sm text-[var(--haven-settings-foreground)] outline-none focus:border-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                    />
                    <button type="button" onClick={() => void submitApiKey()} disabled={apiKeyDraft.length === 0 || savedConfigActionsBlocked} className="rounded-full px-[8px] py-[8px] text-xs font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50">保存</button>
                    <button type="button" onClick={() => { setApiKeyDraft(""); setIsKeyEditorOpen(false) }} className="rounded-full px-[8px] py-[8px] text-xs font-medium text-[var(--haven-settings-muted-strong)]">取消</button>
                  </>
                ) : (
                  <>
                    {/* 写入与清除互相覆盖：任一条在途时两条都禁用，草稿未保存时同样停用（Hook 里另有同步闸门兜底）。 */}
                    <button type="button" onClick={() => setIsKeyEditorOpen(true)} disabled={savedConfigActionsBlocked} className="rounded-full px-[8px] py-[8px] text-xs font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50">配置</button>
                    {ai.credentialConfigured && <button type="button" onClick={() => { void ai.clearApiKey().then((ok) => showNotice(ok ? mockMode ? "已在浏览器预览的内存状态中清除（Mock/预览）：没有改动系统凭据管理器。" : "已清除 API Key" : "清除失败，请重试")) }} disabled={savedConfigActionsBlocked} className="rounded-full px-[8px] py-[8px] text-xs font-medium text-[var(--haven-settings-muted-strong)] disabled:cursor-not-allowed disabled:opacity-50">清除</button>}
                  </>
                )}
              </div>
            </SettingRow>
          </>
        ) : (
          <AiSetupGuide onCreate={beginCreateProfile} />
        )}
        {!isCreating && selected && guidedProfileId === selected.profileId && <section aria-label="AI 配置进度" className="mx-[20px] my-[16px] rounded-[12px] border border-[var(--haven-settings-border)] p-[16px]">
          <ol className="flex flex-wrap gap-[16px] text-[12px]"><li>1 · {isDirty ? "服务地址尚未保存" : "服务地址已保存"}</li><li>2 · {ai.credentialConfigured ? "凭据已保存" : "凭据按需配置"}</li><li>3 · {guidedReady ? "默认模型已选择" : "选择可用的默认模型"}</li></ol>
          <p className="mt-[12px] text-[13px]">{guidedReady ? "配置步骤已完成。实际对话是否可用，请回工作台发起一次提案确认。" : hasChatModels ? "请在下方选择当前目录中的默认模型，并确认服务已启用。" : ai.hasAvailableModel ? "当前服务没有可用于对话的模型，请检查服务或重新获取目录。" : "服务需要 API Key 时请先保存；免密本机服务可以直接获取模型。"}</p>
          <div className="mt-[12px] flex flex-wrap gap-[12px]">
            {!ai.credentialConfigured && !isKeyEditorOpen && <button type="button" disabled={savedConfigActionsBlocked} onClick={() => setIsKeyEditorOpen(true)} className="ai-settings-secondary-button">配置凭据</button>}
            {!guidedReady && <button type="button" disabled={savedConfigActionsBlocked || ai.state.catalogLoading || apiKeyDraft.length > 0} onClick={() => { setIsKeyEditorOpen(false); void ai.refreshModels() }} className="ai-settings-secondary-button">{ai.state.catalogLoading ? "正在获取模型…" : "下一步：获取模型"}</button>}
            {guidedReady && <button type="button" onClick={() => setGuidedProfileId(null)} className="ai-settings-secondary-button">完成配置</button>}
          </div>
        </section>}
        {!isCreating && !ai.state.loadError && <SettingRow title="默认模型" description={!selected ? undefined : hasChatModels
          ? (savedModelUnsupported
            ? `已保存的模型 ${savedModelId} 明确不支持对话，请选择一个支持对话或能力未声明的模型。`
            : savedModelUnavailable
            // 只陈述事实与下一步：本机仍然记着那个 id，目录里没有它；不自动替换、不删除。
            ? `已保存的默认模型 ${savedModelId} 不在当前模型目录里（可能改过 API 地址，或 Provider 提供的模型变了）。本机仍保留这一选择，但调用会因模型不可用失败；请在下拉里选择一个当前可用的模型来替换它。${mockMode ? "Mock/预览：目录来自契约 fixture。" : ""}`
            : mockMode
              ? "Mock/预览：这份模型列表来自契约 fixture，不是真实 Provider 的 /models 响应。"
              : "模型来自 Provider。对话能力未声明时，选定后可尝试生成建议；明确不支持的模型不可调用。")
          : ai.hasAvailableModel ? "当前目录中的模型明确不支持对话，请更换模型服务或重新获取目录。" : `${ai.unavailableModelLabel}：${ai.unavailableModelHint}`}>
          <div className="flex items-center gap-4">
            <SelectControl
              // 触发器只陈述事实（含"已选模型不可用：…（请重新选择）"）；选项只来自目录。
              value={selectedModelValue}
              options={hasChatModels ? catalogModelOptions : [selectedModelValue]}
              onChange={(value) => {
                if (!selected) return
                const modelId = ai.modelOptions.find((option) => (
                  option.modelId === value || `${option.label} (${option.modelId})` === value
                ))?.modelId ?? null
                // 选项里只有目录模型；拿不到 id 就不写（触发器文案本身从不作为选项出现）。
                if (modelId === null) return
                void ai.saveProfile({
                  profileId: selected.profileId,
                  displayName: selected.displayName,
                  endpoint: selected.endpoint,
                  enabled: selected.enabled,
                  selectedModelId: modelId,
                })
              }}
              ariaLabel="默认模型"
              disabled={!hasChatModels || savedConfigActionsBlocked}
            />
            <button type="button" onClick={() => void ai.refreshModels()} disabled={!selected || ai.state.catalogLoading || savedConfigActionsBlocked} title={isDirty ? "请先保存配置：这里的模型目录来自本机已保存的地址" : undefined} className="ai-settings-secondary-button">{ai.state.catalogLoading ? "读取中…" : "拉取模型"}</button>
          </div>
        </SettingRow>}
        {!isCreating && selected && !ai.hasAvailableModel && ai.state.catalogError && (
          <SettingRow title="模型列表" description={ai.state.catalogError.message}>
            {ai.state.catalogError.retryable
              ? <button type="button" onClick={() => void ai.refreshModels()} disabled={savedConfigActionsBlocked} title={isDirty ? "请先保存配置：这里的模型目录来自本机已保存的地址" : undefined} className="text-[13px] font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50">重试</button>
              : <span className="text-[13px] text-[var(--haven-settings-muted-strong)]">请检查 API 地址与 API Key</span>}
          </SettingRow>
        )}
        {!isCreating && !ai.state.loadError && selected && <SettingRow title="模型能力" description="显示服务声明的能力；未提供的信息标为「未声明」。">
          <div className="flex w-full max-w-[420px] flex-col items-end gap-[8px]">
            {ai.hasAvailableModel ? <>
              {ai.modelOptions.filter((option) => option.modelId === selected.selectedModelId).map((option) => <span key={option.modelId} className="text-[12px] text-[var(--haven-settings-muted-strong)]">{`${option.modelId} · 对话：${option.chatLabel} · 识图：${option.visionLabel} · 向量：${option.embeddingLabel}`}</span>)}
              {!selected.selectedModelId && <span className="text-[12px] text-[var(--haven-settings-muted-strong)]">选择默认模型后显示它的能力。</span>}
              <details className="w-full text-[12px]"><summary className="cursor-pointer text-right">浏览模型能力（{ai.modelOptions.length}）</summary>
                <input aria-label="搜索模型能力" value={modelCapabilityQuery} onChange={(event) => setModelCapabilityQuery(event.target.value)} placeholder="按模型名称或 ID 筛选" className="my-[12px] h-[36px] w-full rounded-[6px] border border-[var(--haven-settings-control-border)] bg-transparent px-[12px]" />
                <div className="max-h-[220px] overflow-y-auto">
                  {capabilityMatches.slice(0, 100).map((option) => <p key={option.modelId} className="border-b border-[var(--haven-settings-border)] py-[10px]">{`${option.modelId} · 对话：${option.chatLabel} · 识图：${option.visionLabel} · 向量：${option.embeddingLabel}`}</p>)}
                  {capabilityMatches.length === 0 && <p className="py-[12px]">没有匹配的模型，请换个名称或 ID。</p>}
                </div>
                {capabilityMatches.length > 100 && <p className="mt-[8px]">最多展示 100 项，可输入关键词缩小范围。</p>}
              </details>
            </> : <span className="text-[13px] font-semibold text-[var(--haven-settings-muted-strong)]">{ai.unavailableModelLabel}</span>}
          </div>
        </SettingRow>}
        {!isCreating && !ai.state.loadError && !selected && <p className="ai-settings-model-hint">模型能力：<span>{ai.unavailableModelLabel}</span>，读取模型后显示。</p>}
        <details className="ai-settings-help">
          <summary>API 连接</summary>
          <p>支持 OpenAI Compatible 协议。填写服务地址并保存后，单独配置 API Key，再拉取模型列表。API Key 只写入系统凭据管理器，不会回填到页面；浏览器预览只使用内存状态。</p>
          <p>远程服务需使用 HTTPS。本机网关请填写 http://127.0.0.1 或 http://[::1] 并保留端口与路径；当前不接受 localhost、局域网地址或服务发现。</p>
        </details>
      {ai.state.saveError && (
        <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-[#d70015]/15 bg-[#fff1f0] px-4 py-3 text-xs text-[#d70015]">
          <span>{ai.state.saveError.message}</span>
          <div className="flex shrink-0 items-center gap-3">
            {/*
              重试只在"重试真的会重做那件事"时出现。这里曾经把它接到「拉取模型」上：
              用户点"重试"，看到的是一次网络请求和一份新目录，而真正失败的写入仍然没有
              发生。凭据写入不可重试（密钥原文按设计不留存），因此那种失败只给"关闭"。
            */}
            {ai.canRetrySaveError && <button type="button" onClick={() => void ai.retrySaveError()} disabled={ai.state.saving || deleteConfirmPending} className="font-semibold text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50">重试</button>}
            <button type="button" onClick={ai.dismissSaveError} className="font-medium text-[var(--haven-settings-muted-strong)]">关闭</button>
          </div>
        </div>
      )}
      {selected && !isCreating && <div className="ai-settings-actions">
        {selected && !isCreating && <button type="button" onClick={() => { void requestDeleteProfile() }} disabled={ai.state.saving || isDirty || ai.state.loadError !== null || deleteConfirmPending} className="text-[13px] font-medium text-[#d70015] disabled:cursor-not-allowed disabled:opacity-50">删除配置</button>}
      </div>}
      {deleteTarget && (
        <div role="alertdialog" aria-labelledby="ai-profile-delete-title" aria-describedby="ai-profile-delete-description" className="mx-5 mb-5 rounded-2xl border border-[#d70015]/25 bg-[#fff1f0] p-4 text-[#5a1015]">
          <h3 id="ai-profile-delete-title" className="text-sm font-semibold">{mockMode ? "移除预览中的 AI 服务配置" : "删除 AI 服务配置"}</h3>
          <p id="ai-profile-delete-description" className="mt-2 text-[13px] leading-5">
            {mockMode
              ? "浏览器预览（Mock/预览）只影响当前预览的内存状态：不会删除本机数据库里的配置记录，也不会触碰系统凭据管理器。确定继续吗？"
              : `删除后会清除「${deleteTarget.displayName}」的配置及其 API Key（保存在系统凭据管理器里），需要重新填写地址并重新配置 API Key 才能再次使用。确定删除吗？`}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button ref={deleteCancelButtonRef} type="button" onClick={clearDeleteConfirmation} disabled={deleteInFlight} className="rounded-full px-3 py-1.5 text-xs font-semibold disabled:opacity-50">取消</button>
            <button type="button" onClick={() => void confirmDeleteProfile()} disabled={deleteInFlight} className="rounded-full bg-[#d70015] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">{deleteInFlight ? "删除中…" : mockMode ? "移除" : "删除"}</button>
          </div>
        </div>
      )}
      </SettingsGroup>
      <ExternalAgentAccessSettings showNotice={showNotice} registerReloader={registerReloader} />
    </>
  )
}

export function PrivacySettings({ form, showNotice }: { form: SettingsFormController; showNotice: (message: string) => void }) {
  const value = privacyDisplayValue(form)
  const settingsUnavailable = form.isLoading || form.state.status === "load-error"
  const [action, setAction] = useState<"search-history" | "artwork-cache" | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const runClearSearchHistory = async () => {
    setAction("search-history")
    setActionError(null)
    try {
      await clearSearchHistory()
      showNotice("搜索历史已清除")
    } catch (error) {
      const haven = toHavenError(error)
      setActionError(haven.message || "清除搜索历史失败，请稍后重试")
    } finally {
      setAction(null)
    }
  }

  const runClearArtworkCache = async () => {
    setAction("artwork-cache")
    setActionError(null)
    try {
      const result = await clearArtworkCache()
      showNotice(result.removedEntries > 0n ? `已清除 ${result.removedEntries} 项 Artwork 缓存` : "Artwork 缓存已清除")
    } catch (error) {
      const haven = toHavenError(error)
      setActionError(haven.message || "清除 Artwork 缓存失败，请稍后重试")
    } finally {
      setAction(null)
    }
  }

  return (
    <>
      <SettingsIntro section="Privacy" title="隐私" description="明确哪些数据保存在本地、哪些行为会访问网络，以及如何清理本机数据。" />
      <div className="mb-7 flex gap-3 rounded-3xl border border-[#34a853]/20 bg-[#edf8f0] p-5"><Shield className="mt-0.5 h-5 w-5 shrink-0 text-[#248a3d]" /><div><p className="text-sm font-semibold text-[#216e32]">本地优先已启用</p><p className="mt-1 text-xs leading-5 text-[#4f7659]">栖阅不要求中心化账号。媒体历史、进度、收藏、标记和设置默认只写入本机。</p></div></div>
      <SettingsFormStatusBar form={form} onReset={() => form.resetToDefaults()} />
      <SettingsFormError form={form} />
      <SettingsGroup title="本地行为" features={["privacy.searchHistory", "privacy.playbackHistory"]}>
        {settingsUnavailable ? (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-[13px] text-[var(--haven-settings-muted-strong)]">
            <span>{form.state.status === "loading" ? "正在读取隐私设置；当前状态未知。" : "隐私设置读取失败；当前状态未知。"}</span>
            {form.state.status === "load-error" && <button type="button" onClick={form.retry} className="font-semibold text-[var(--haven-settings-primary)]">重新读取</button>}
          </div>
        ) : <>
          <SettingRow title="搜索历史" description="关闭后不再记录新的搜索词；已有记录不会自动删除。"><Toggle checked={value.searchHistory} onChange={(checked) => form.change({ section: "privacy", searchHistory: checked })} label="搜索历史" /></SettingRow>
          <SettingRow title="播放与阅读历史" description="关闭后不再记录新的播放或阅读打开记录；已有历史不会自动删除，清除操作仍单独生效。"><Toggle checked={value.playbackHistory} onChange={(checked) => form.change({ section: "privacy", playbackHistory: checked })} label="播放与阅读历史" /></SettingRow>
        </>}
      </SettingsGroup>
      <SettingsGroup title="数据操作" description="只清理明确的技术缓存或搜索词，不会删除离线资源、原始媒体、进度、标记或收藏。">
        <SettingRow title="清除搜索历史" danger><button type="button" disabled={action !== null} onClick={() => void runClearSearchHistory()} className="rounded-full px-3 py-[8px] text-xs font-semibold text-[var(--haven-settings-danger)] hover:bg-[var(--haven-settings-danger-06)] disabled:cursor-not-allowed disabled:opacity-50">{action === "search-history" ? "清除中…" : "清除"}</button></SettingRow>
        <SettingRow title="清除 Artwork 缓存" description="只删除已登记的海报/Artwork 技术缓存；下次联网请求会自动重建。" danger><button type="button" disabled={action !== null} onClick={() => void runClearArtworkCache()} className="rounded-full px-3 py-[8px] text-xs font-semibold text-[var(--haven-settings-danger)] hover:bg-[var(--haven-settings-danger-06)] disabled:cursor-not-allowed disabled:opacity-50">{action === "artwork-cache" ? "清除中…" : "清除"}</button></SettingRow>
      </SettingsGroup>
      {actionError && <div role="alert" className="mx-2 rounded-2xl border border-[var(--haven-settings-danger-15)] bg-[var(--haven-settings-danger-surface)] px-4 py-3 text-[13px] text-[var(--haven-settings-danger)]">{actionError}</div>}
    </>
  )
}

export function ErrorReportSettings() {
  const report = useErrorReport()
  const { push } = useNotice()
  const mode = getHavenClientMode()
  const [confirming, setConfirming] = useState(false)
  const busy = report.loading || report.action !== null || confirming

  const generate = async () => {
    const success = await report.generate()
    if (!success && report.error) {
      push({ kind: "error", title: "诊断报告生成失败", message: report.error.dto.userMessage, code: report.error.code, retryable: report.error.retryable, dedupeKey: "error-report-generate" })
    }
  }

  const confirm = async () => {
    setConfirming(true)
    try {
      const success = await report.confirm()
      if (success) push({ kind: "success", title: "已确认诊断报告", message: "现在可以导出报告或打开 GitHub Issue 预填页面。", dedupeKey: "error-report-confirmed" })
    } finally {
      setConfirming(false)
    }
  }

  const copySummary = async () => {
    if (!report.preview) return
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable")
      await navigator.clipboard.writeText(report.preview.errorSummary)
      push({ kind: "success", title: "已复制错误摘要", message: "摘要只包含稳定错误码，不包含 URL、路径或用户内容。", dedupeKey: "error-report-copy" })
    } catch {
      push({ kind: "error", title: "复制失败", message: "当前环境不允许访问剪贴板，请手动选择摘要复制。", retryable: true, dedupeKey: "error-report-copy-failed" })
    }
  }

  const runExport = async () => {
    const success = await report.exportReport()
    if (success) push({ kind: "success", title: "诊断报告已导出", message: "报告已保存到应用数据目录的 Reports 文件夹。", dedupeKey: "error-report-exported" })
  }

  const runIssue = async () => {
    const success = await report.openIssue()
    if (success) push({ kind: "success", title: "已打开 GitHub Issue 页面", message: "页面只预填脱敏摘要；请在 GitHub 中检查后手动提交。", dedupeKey: "error-report-issue-opened" })
  }

  const retry = () => {
    if (!report.error) return
    if (report.action === "export" || report.error.code.includes("EXPORT")) void runExport()
    else if (report.action === "issue" || report.error.code.includes("ISSUE")) void runIssue()
    else void generate()
  }

  return (
    <SystemSettingsSection feature="about.diagnostics" title="诊断与反馈" description="先预览脱敏报告，确认后再导出或前往 GitHub 反馈。">
      <SystemSettingsRow title="报告等级" description="基础包含版本与错误码；标准增加协议状态；详细增加脱敏后的诊断信息。">
        <select value={report.level} disabled={busy} onChange={(event) => report.setLevel(event.target.value as typeof report.level)} className="system-settings__select" aria-label="报告等级">
          {(Object.keys(ERROR_REPORT_LEVEL_LABELS) as Array<typeof report.level>).map((value) => <option key={value} value={value}>{ERROR_REPORT_LEVEL_LABELS[value]}</option>)}
        </select>
      </SystemSettingsRow>
      <SystemSettingsRow title="生成脱敏报告" description={mode === "mock" ? "浏览器中可预览报告流程；文件导出与问题反馈请在桌面应用中进行。" : "报告保存在本机，生成后不会自动上传。"}>
        <button type="button" onClick={() => void generate()} disabled={busy} className="system-settings__button system-settings__button--primary"><FileText size={15} aria-hidden="true" />{report.loading ? "生成中…" : "生成预览"}</button>
      </SystemSettingsRow>

      {report.preview && (
        <div className="system-settings__report" aria-busy={busy}>
          <div className="system-settings__report-heading">
            <div>
              <h4>脱敏检查：{report.preview.redaction.status === "passed" ? "通过" : "未通过"}</h4>
              <p className="system-settings__description system-settings__mono">报告 ID：{report.preview.reportId}</p>
            </div>
            <span>{report.confirmed ? "已确认报告" : "等待你检查并确认"}</span>
          </div>
          <dl className="system-settings__report-meta">
            <div><dt>Haven 版本</dt><dd>{report.preview.appVersion}</dd></div>
            <div><dt>系统</dt><dd>{report.preview.operatingSystem}</dd></div>
            <div><dt>运行模式</dt><dd>{report.preview.runtimeMode}</dd></div>
          </dl>
          <p className="system-settings__report-summary">{report.preview.errorSummary}</p>
          {report.preview.details?.diagnosticLines.length ? <ul className="system-settings__report-lines system-settings__mono">{report.preview.details.diagnosticLines.map((line) => <li key={line}>{line}</li>)}</ul> : null}
          <div className="system-settings__button-group">
            <button type="button" disabled={busy} onClick={() => void copySummary()} className="system-settings__button system-settings__button--secondary"><Clipboard size={14} aria-hidden="true" />复制错误摘要</button>
            {!report.confirmed ? <button type="button" onClick={() => void confirm()} disabled={busy || report.preview.redaction.status !== "passed"} className="system-settings__button system-settings__button--primary"><Check size={14} aria-hidden="true" />{confirming ? "确认中…" : "我已检查，允许使用"}</button> : <span className="system-settings__description">已确认，可以导出或反馈</span>}
          </div>
          {report.confirmed && <div className="system-settings__report-followup system-settings__button-group"><button type="button" onClick={() => void runExport()} disabled={busy} className="system-settings__button system-settings__button--primary">{report.action === "export" ? "导出中…" : "导出诊断报告"}</button><button type="button" onClick={() => void runIssue()} disabled={busy} className="system-settings__button system-settings__button--secondary">{report.action === "issue" ? "打开中…" : "打开 GitHub Issue"}</button></div>}
          {report.actionResult && <p role="status" className="system-settings__report-result">{report.actionResult.status === "exported" ? "报告导出成功，可在 Reports 文件夹中找到。" : "Issue 预填页面已打开，请在 GitHub 页面最终提交。"}</p>}
        </div>
      )}
      {report.error && <div role="alert" className="system-settings__error"><TriangleAlert size={17} aria-hidden="true" /><span>{report.error.dto.userMessage}</span>{report.error.retryable && <button type="button" onClick={retry} disabled={busy} className="system-settings__button system-settings__button--secondary">重试</button>}</div>}
    </SystemSettingsSection>
  )
}
