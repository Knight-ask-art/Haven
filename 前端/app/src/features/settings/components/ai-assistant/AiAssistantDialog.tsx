import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from "react"
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react"
import { createPortal } from "react-dom"
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  CircleAlert,
  CircleX,
  FileClock,
  ListTree,
  Loader2,
  MessageSquare,
  Plus,
  Receipt,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { HavenError, isErrorDto } from "@/lib/ipc/errors"
import { getHavenClient } from "@/lib/ipc/runtime"
import { MockHavenClient } from "@/lib/ipc/mock-client"
import type {
  AiSettingsRecommendationGenerateRequest,
  PreferenceReadingPatchDto,
  AgentSettingsProposalApproveResultDto,
  AgentSettingsProposalGetResultDto,
  AgentTraceEventDto,
} from "@/lib/ipc/generated/wire"
import type { SettingsSectionWire } from "@/lib/ipc/settings-wire"
import { guardAiSettingsRecommendation } from "@/lib/ipc/ai-recommendation-wire"
import { useAiProposalHistory } from "../../lib/useAiProposalHistory"
import { useAiConversations } from "../../lib/useAiConversations"
import {
  conversationPayload,
  conversationTitle,
  payloadFromConversation,
  restoredMessages,
} from "../../lib/ai-conversation-snapshot"
import "./ai-assistant.css"
import { RecordedTrace } from "./RecordedTrace"

/**
 * 栖伴（Haven 智能体，前端第一阶段）。
 *
 * 用户可见名称统一为「栖伴」；组件名、文件名与目录沿用 ai-assistant / AiAssistantDialog，
 * 不改动既有导入路径与内部标识。
 *
 * 两条输入路径，界面必须让用户分得清是哪一条：
 * - **真实 Provider**：客户端提供 `aiSettingsRecommendationGenerate`、当前不是 Mock、
 *   且设置页给了选中的 Provider 配置 id 时，栖伴把你**原话**（`userIntent`）连同
 *   设置上下文锚点交给后端；模型与凭据都由后端按该配置解析，前端既不选模型也不碰密钥。
 *   模型返回的结构化建议由 Rust 转成一条**待批准**提案。
 * - **确定性模板 / 本地预览**：显式 Mock、测试替身或纯预览时使用。它不是模型输出，
 *   因此整条记录必须带 Mock/预览 标识；Tauri 生产里不会走到这条路径。
 *
 * 两条路径都不改变写入边界：提案一律停在 `pending`，批准只能由用户在栖阅界面完成。
 *
 * 写入路径只有一条：`agent_settings_*` Typed IPC。提案的 canonical digest 一律来自
 * Rust（Mock 场景来自 MockHavenClient 的确定性摘要），UI 只负责展示并把它原样回传；
 * 组件内部**不使用**本地 FNV 摘要作为领域事实（那只服务于纯预览回执的展示）。
 *
 * 三种运行状态必须区分：
 * - `client` 可用（真实 Tauri 或显式 Mock）→ Typed 闭环：Context → Proposal → 批准 → Receipt；
 * - `client` 不可用 → 本地预览：批准只生成带「本地预览」标注的回执，零写入；
 * - Mock → 全流程都带「Mock/预览」标识，不冒充真实 AI 结果。
 */

/**
 * 提案作用域：与资源内设的优先级（本资源 → 版本 → 全局）以及后端 SettingProposal
 * 的 Target 闭合集合保持一致。UI 不自行推断作用域，只展示 Provider / 应用层给出的值。
 */
export type AiAssistantProposalTarget = "global" | "edition" | "media_item"

export interface AiAssistantProposalChange {
  /** 设置项稳定 id（例如 reading.fontSize）；不含 SQL、绝对路径或凭据。 */
  key: string
  label: string
  from: string
  to: string
}

export interface AiAssistantProposalDraft {
  id: string
  title: string
  summary: string
  target: AiAssistantProposalTarget
  targetLabel: string
  /** 提案基线版本；本地预览没有真实版本，显式使用 null 而不是编造一个。 */
  expectedRevision: string | null
  /**
   * 提案摘要。接入应用层后必须是 SettingProposal 的 canonical JSON SHA-256
   * （64 位小写十六进制）；本地预览值是仅用于本机核对的短摘要，不得当作领域 digest 使用。
   */
  digest: string
  /**
   * 生成这份提案时实际调用的模型 id（来自 Provider 目录）。
   *
   * 只有真实 Provider 路径才有值；确定性模板与本地预览恒为 null——界面据此
   * 区分"模型给出的建议"与"页面自己拼的模板"，而不是靠文案措辞。
   */
  modelId: string | null
  changes: AiAssistantProposalChange[]
}

/**
 * 组件需要的 Typed IPC 子集（`HavenClient` 的 Agent 部分）。
 *
 * 只声明用到的命令，避免组件依赖整个客户端；真实实现是 `TauriHavenClient`，
 * 显式 Mock/开发契约场景是 `MockHavenClient`。
 *
 * `aiSettingsRecommendationGenerate` 是**真实 Provider 路径**的唯一入口，因此是可选的：
 * 只有提供了它、且当前客户端不是 Mock 时，栖伴才会把你的原话交给已配置的 Provider。
 * 缺少它（显式 Mock、测试替身、纯预览）时退回到确定性模板，并且调用方必须显示
 * Mock/预览 标识——模板永远不会被当成模型输出。
 */
export type AiAssistantAgentClient = {
  agentSettingsContextGet: HavenClientShape["agentSettingsContextGet"]
  agentSettingsProposalCreate: HavenClientShape["agentSettingsProposalCreate"]
  agentSettingsProposalApprove: HavenClientShape["agentSettingsProposalApprove"]
  agentSettingsProposalReject: HavenClientShape["agentSettingsProposalReject"]
  agentSettingsProposalList?: HavenClientShape["agentSettingsProposalList"]
  aiSettingsRecommendationGenerate?: HavenClientShape["aiSettingsRecommendationGenerate"]
  /**
   * 会话执行轨迹（可选）。读取的是**当前选中会话**的轨迹：会话 id 就是 Agent
   * session id，因此"轨迹属于哪个会话"是结构事实，而不是页面的约定。
   */
  agentTraceGet?: HavenClientShape["agentTraceGet"]
  /**
   * 会话历史通道（UX-03）。五条命令由 `supportsConversationHistory` 一起判定：
   * 缺任何一条都退回"仅本次打开期间保留"，绝不半持久化。
   */
  aiConversationList?: HavenClientShape["aiConversationList"]
  aiConversationGet?: HavenClientShape["aiConversationGet"]
  aiConversationSave?: HavenClientShape["aiConversationSave"]
  aiConversationDelete?: HavenClientShape["aiConversationDelete"]
  aiConversationClear?: HavenClientShape["aiConversationClear"]
}
type HavenClientShape = import("@/lib/ipc/client").HavenClient

const MAX_USER_INTENT_CHARS = 2_000

export interface AiAssistantDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 以工作台主视图内嵌显示；默认仍是可复用的对话框形态。 */
  embedded?: boolean
  /** 打开工作台设置视图，不在助手中另建设置事实源。 */
  onOpenSettings?: () => void
  /**
   * Typed IPC 客户端。缺省时按运行时自动选择（Tauri → 真实客户端；浏览器 dev →
   * Mock）。显式传入 Mock 实例时，整条链路都会显示「Mock/预览」标识。
   */
  client?: AiAssistantAgentClient
  /**
   * 用户在「智能功能」里选中的 Provider 配置 id。
   *
   * 由设置页在打开栖伴时传入：**模型不在前端推断**，而是后端按该配置的
   * `selectedModelId` 解析。为 null 且客户端支持真实路径时，栖伴会如实失败
   * （"尚未选择 AI 服务配置"），而不是退回模板冒充模型输出。
   */
  profileId?: string | null
  /** Profile initialization is owned by the settings controller. */
  providerLoading?: boolean
  /** 只读状态摘要（例如「自建网关 · gpt-4o-mini」），由设置控制器透传，不构成第二事实源。 */
  providerSummary?: string | null
  /** 当前所选配置是否已启用并选定了模型，仅用于状态指示点。 */
  providerReady?: boolean
  /**
   * 一次**成功写入**后通知外层失效：只回传受影响的分区名（来自提案 / 回执契约），
   * 不回传回执里的 before/after 值。外层必须据此回源读取 authoritative 快照。
   */
  onSettingsApplied?: (sections: readonly SettingsSectionWire[]) => void
  /**
   * 纯预览模式：不获取任何客户端，批准只产生「本地预览」回执。
   * 保留它是为了让"尚未接线"这条路径可被测试钉住。
   */
  previewOnly?: boolean
  /** 轨迹节点推进间隔（毫秒）。默认值用于展示过程；测试可传 0。 */
  traceStepMs?: number
}

type AiAssistantView = "conversation" | "trace" | "proposals"

/** 失败发生在哪一步：提案生成失败 / 应用失败。两者在轨迹与文案上必须区分。 */
type AiAssistantFailureStage = "proposal" | "apply"

/**
 * 批准/拒绝被拦下的原因（闭合集合）。它同时是**提案卡片状态**与**本轮结果状态**：
 *
 * - `conflict` 版本冲突、`expired` 提案已过期、`closed` 提案不可再处理、
 *   `invalid` 提案校验失败，这四类都是**确定零写入**；
 * - 只有 `failed` 才是「应用失败，未确认写入结果」。
 *
 * 把四类零写入结果压成一句「应用失败」会把"没写"谎报成"不知道写没写"，
 * 所以它们各自占用独立状态与文案。
 */
type AiAssistantBlockedKind = "conflict" | "failed" | "expired" | "closed" | "invalid"

type AiAssistantTurnStatus =
  | "idle"
  | "drafting"
  | "proposal"
  | "rejected"
  | "applied"
  /**
   * 从本机快照恢复时发现这一轮只有用户消息、没有助手回复（进程在生成中途退出）。
   *
   * 它不是 `drafting`：界面必须如实说"已中断"，并给出显式的重试入口，而不是
   * 永远转圈，也不会在读取快照时自动重发请求。
   */
  | "interrupted"
  | AiAssistantBlockedKind
type AiAssistantProposalStatus = "pending" | "rejected" | "applied" | AiAssistantBlockedKind
/**
 * 轨迹节点状态。零写入的四类阻断（conflict / expired / closed / invalid）各自占一个节点状态：
 * 把它们压成「需要处理」会让过期与校验失败在轨迹里失去区别。
 */
type AiAssistantTraceNodeStatus =
  | "complete"
  | "active"
  | "pending"
  | AiAssistantBlockedKind
  | "skipped"

interface AiAssistantReceipt {
  revision: string
  appliedAt: string
  changedCount: number
  /** true 表示这是一条**没有写入任何设置**的预览回执（本地预览或 Mock 预览）。 */
  preview: boolean
  /** 回执记录 id（来自应用层）；本地预览没有真实回执，使用 null。 */
  receiptId: string | null
  /** Rust 生成的 canonical digest；本地预览为 null（不伪造领域摘要）。 */
  digest: string | null
}

interface AiAssistantProposalRecord extends AiAssistantProposalDraft {
  status: AiAssistantProposalStatus
  receipt: AiAssistantReceipt | null
  /** digest 是否来自本地预览草稿；走 Typed IPC 后为 false。 */
  digestPreview: boolean
  /**
   * 提案是否来自 Mock/开发契约客户端。true 时整条记录必须显示 Mock/预览标识，
   * 不得让用户误以为它来自真实模型。
   */
  mock: boolean
  /** 此提案由页面/测试替身的固定模板生成，而不是由模型输出。 */
  template: boolean
  /**
   * 只作用于**这一张卡片**的拦截说明（当前只有"拒绝失败"）。
   *
   * 它与 `status` 正交：拒绝失败时提案仍然是 pending（服务端也是 pending），
   * 因此卡片必须保持可重试，而不是被改写成终态。
   */
  notice: AiAssistantIssue | null
}

interface AiAssistantMessage {
  id: string
  role: "user" | "assistant"
  text: string
  redacted?: boolean
  /**
   * 这一条消息所属轮次的请求 id。
   *
   * 欢迎语没有它——欢迎语不是会话事实，因此不会被写入本机会话历史。持久化时轮次
   * 按这个 id 分组，所以同一轮的用户消息与所有助手消息必须共用同一个值。
   */
  requestId?: string
  /** 提案作为对话消息附件，而不是独立事实源。 */
  proposalId?: string
  tone?: "default" | "warning"
}

interface AiAssistantState {
  conversationId: string
  /** 当前轮次的请求 id；`null` 表示还没有发出任何一轮。 */
  requestId: string | null
  turn: number
  status: AiAssistantTurnStatus
  /** 已完成（或正在执行）的轨迹节点数量；最后一个节点由用户批准驱动，不在这里推进。 */
  traceRevealed: number
  messages: AiAssistantMessage[]
  proposals: AiAssistantProposalRecord[]
  /**
   * 最近一次生成的提案，**只用于执行轨迹的展示**（改动项数/作用域）。
   * 批准与拒绝一律按被点击卡片的 proposalId 定位，绝不读取这个字段。
   */
  latestProposalId: string | null
  /** 应用层业务消息；阻断时必须展示在 Dialog 内，不允许静默丢弃。 */
  errorMessage: string | null
  /** 仅 failed 有值：区分提案生成失败与应用失败。 */
  failedStage: AiAssistantFailureStage | null
}

interface AiAssistantTraceStep {
  id: string
  title: string
  description: string
  meta: Array<{ label: string; value: string }>
}

type AiAssistantAction =
  | { type: "reset" }
  | { type: "restore-conversation"; snapshot: AiAssistantState }
  | { type: "history-loaded"; items: AgentSettingsProposalGetResultDto[]; mock: boolean; append: boolean }
  | { type: "submit"; prompt: string; requestId: string }
  | { type: "answer"; prompt: string; text: string; requestId: string }
  | { type: "proposal-ready"; draft: AiAssistantProposalDraft; digestPreview: boolean; mock: boolean; template: boolean }
  | { type: "proposal-failed"; message: string }
  // 提案动作一律带上被点击卡片的 proposalId：连续生成多份 pending 提案时，
  // 批准/拒绝只作用于用户点中的那一条。
  | { type: "reject"; proposalId: string }
  | { type: "reject-failed"; proposalId: string; message: string }
  | { type: "apply-applied"; proposalId: string; receipt: AiAssistantReceipt }
  | { type: "apply-blocked"; proposalId: string; kind: AiAssistantBlockedKind; message: string }
  /**
   * 从本机快照恢复会话。
   *
   * 只还原**展示状态**：消息文本、轮次归属与提案 id。它不还原任何批准能力——
   * 提案卡片状态仍由 `history-loaded` 从权威 setting_proposals 回读。
   * `pendingRequestId` 非空时把状态落到 `interrupted`，由用户显式选择重试。
   */
  | {
      type: "restore-snapshot"
      conversationId: string
      messages: AiAssistantMessage[]
      pendingRequestId: string | null
    }
  /** 从快照恢复后确认重试那一轮：把消息重新交给既有的 drafting 流程。 */
  | { type: "retry-interrupted"; prompt: string; requestId: string }

/**
 * 本阶段唯一接线的确定性意图：阅读排版优化。
 *
 * 它是 UI 侧的**意图模板**（固定目标档位），不是模型输出：真正生效的 proposal、
 * canonical digest、Diff 与回执都由 Rust Application/Domain 生成并校验。
 */
export const READING_OPTIMIZE_PATCH: PreferenceReadingPatchDto = {
  fontSize: "large",
  lineHeight: "airy",
  contentWidth: "narrow",
}

/** 设置项 key → 中文标签；未知 key 回落到 key 原文（不隐藏上游改动）。 */
const SETTING_KEY_LABELS: Record<string, string> = {
  "appearance.interfaceFontMode": "界面字体",
  "appearance.interfaceFontFamily": "界面字体（本机）",
  "appearance.interfaceFontAssetId": "界面字体（导入）",
  "reading.fontFamily": "字体",
  "reading.customFontFamily": "自定义字体",
  "reading.fontSize": "正文字号",
  "reading.lineHeight": "行高",
  "reading.contentWidth": "正文宽度",
  "reading.theme": "阅读主题",
  "reading.customBackground": "自定义背景",
  "reading.customText": "自定义文字色",
  "reading.fontWeight": "字重",
  "reading.letterSpacing": "字间距",
  "reading.systemAuto": "跟随系统外观",
  "reading.pagination": "翻页方式",
}

function settingKeyLabel(key: string): string {
  return SETTING_KEY_LABELS[key] ?? key
}

/**
 * 从 IPC 错误里取出稳定 code。
 *
 * 同时接受 `HavenError` 与**裸 ErrorDto**（`{ code, userMessage, retryable }`）：
 * 后者会从网关/事件边界直接冒出来，只认 instanceof 会把版本冲突误判成未知失败。
 */
function ipcErrorCode(error: unknown): string | null {
  if (error instanceof HavenError) return error.code
  if (isErrorDto(error)) return error.code
  return null
}

/** 从 IPC 错误里取出可展示的业务事实（HavenError 的 message 就是 ErrorDto.userMessage）。 */
function describeIpcError(error: unknown, fallback: string): string {
  if (error instanceof HavenError) return error.message
  if (isErrorDto(error)) return error.userMessage
  return fallback
}

/**
 * 把批准/拒绝的失败归类成阻断原因。
 *
 * 关键区分：`REVISION_CONFLICT` 与三类提案自身不可用（过期/不可再处理/校验失败）
 * 都是**零写入**的确定结论，只有归不到任何已知 code 时才落到 `failed`
 * （"应用失败，未确认写入结果"）。
 */
function classifyProposalFailure(error: unknown): AiAssistantBlockedKind {
  switch (ipcErrorCode(error)) {
    case "REVISION_CONFLICT":
      return "conflict"
    case "SETTING_PROPOSAL_EXPIRED":
      return "expired"
    case "SETTING_PROPOSAL_NOT_PENDING":
    case "SETTING_PROPOSAL_REJECTED":
      return "closed"
    case "SETTING_PROPOSAL_DIGEST_MISMATCH":
    case "SETTING_PROPOSAL_NOT_FOUND":
      return "invalid"
    default:
      return "failed"
  }
}

const SETTINGS_SECTION_VALUES: readonly SettingsSectionWire[] = [
  "general",
  "appearance",
  "playback",
  "reading",
  "comic",
  "downloads",
  "privacy",
]

function isSettingsSectionWire(value: string): value is SettingsSectionWire {
  return (SETTINGS_SECTION_VALUES as readonly string[]).includes(value)
}

/**
 * 成功应用后需要回源的分区。
 *
 * 只从提案的 `subject.section` 与回执 `changes[].key` 的分区前缀推导；回执里的
 * `before` / `after` 是审计展示用的历史值，绝不能当成"当前已保存值"写回表单。
 */
function appliedSettingsSections(result: AgentSettingsProposalApproveResultDto): SettingsSectionWire[] {
  const sections = new Set<SettingsSectionWire>()
  const subjectSection = result.proposal.subject.section
  if (isSettingsSectionWire(subjectSection)) {
    sections.add(subjectSection)
  }
  for (const change of result.receipt.changes) {
    const separator = change.key.indexOf(".")
    const prefix = separator === -1 ? change.key : change.key.slice(0, separator)
    if (isSettingsSectionWire(prefix)) sections.add(prefix)
  }
  return [...sections]
}

/** 设置项档位值 → 中文文案（未知值原样展示，不隐藏上游改动）。 */
const SETTING_VALUE_LABELS: Record<string, string> = {
  sans: "无衬线", serif: "衬线", kai: "楷体", heiti: "黑体", fangsong: "仿宋", mianfei: "免费字体", custom: "自定义",
  small: "小", medium: "中", large: "大",
  compact: "紧凑", comfortable: "舒适", airy: "宽松",
  narrow: "较窄", wide: "较宽",
  light: "细", regular: "常规", semibold: "半粗", bold: "粗体",
  tight: "较紧", normal: "正常", relaxed: "较松", loose: "很松",
  system: "跟随系统", paper: "纸张", warm: "暖色", slate: "石板", dark: "深色", sepia: "护眼棕",
  eyeCare: "护眼", scroll: "连续滚动", paginated: "分页", double: "双栏",
  true: "是", false: "否",
}

function settingValueLabel(value: string): string {
  if (value.length === 0) return "未设置"
  return SETTING_VALUE_LABELS[value] ?? value
}

/**
 * 走 Typed IPC 生成提案：读取上下文 → 生成提案（携带 context id/hash + base revision）。
 *
 * 两条输入路径的选择规则是**闭合**的，且只有一条会调用真实 Provider：
 *
 * | 条件 | 路径 |
 * | --- | --- |
 * | 显式 Mock 客户端 | 确定性模板（界面必须带 Mock/预览 标识） |
 * | 无 `aiSettingsRecommendationGenerate`（测试替身 / 纯预览） | 确定性模板 |
 * | 有该方法但设置页没给 Provider 配置 | **如实失败**，不生成任何提案 |
 * | 有该方法且有 Provider 配置 | 真实 Provider 请求，携带用户原话 |
 *
 * 第三行是刻意的：退回模板会让"没有可用模型"看起来像"模型给了建议"，而那正是
 * 本切片要消灭的失败模式。模板也**不会**被送进任何请求——它只是页面侧的固定改动。
 */
async function buildAgentProposal(
  client: AiAssistantAgentClient,
  input: { profileId: string | null; userIntent: string; mock: boolean; sessionId: string; requestId: string },
): Promise<AiAssistantProposalDraft> {
  const context = await client.agentSettingsContextGet()
  if (!context.capabilities.capabilities.settingsRead) {
    throw new HavenError({
      code: "AGENT_CAPABILITY_NOT_GRANTED",
      userMessage: "当前没有可用的模型服务，栖伴无法读取设置并生成提案。",
      retryable: false,
    })
  }

  // Mock 客户端也实现了 `aiSettingsRecommendationGenerate`（它刻意抛错，拒绝伪造
  // Provider），因此判据里必须显式排除 Mock——否则浏览器开发环境会整片变成错误页。
  // 调用一律**通过客户端对象**（`client.…?.(…)`），不把方法取出来单独调用：这些是
  // 类方法，提取后调用会让将来任何用到 `this` 的实现静默失效。
  const usesProvider = !input.mock
    && typeof client.aiSettingsRecommendationGenerate === "function"
  if (usesProvider) {
    if (!input.profileId) {
      throw new HavenError({
        code: "AI_PROVIDER_PROFILE_NOT_FOUND",
        userMessage: "尚未选择 AI 服务配置。请先在「智能功能 → API 连接」里配置并选中一个 Provider，再让栖伴生成提案。",
        retryable: false,
      })
    }
    // 只提交你的原话与上下文锚点：模型、凭据、endpoint 都由后端按 profileId 解析。
    const request: AiSettingsRecommendationGenerateRequest = {
      profileId: input.profileId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      userIntent: input.userIntent,
      contextId: context.contextId,
      contextHash: context.contextHash,
      baseRevision: context.revision,
    }
    const recommendation = await client.aiSettingsRecommendationGenerate?.(request)
    if (!recommendation) {
      // 上面的判据已经确认它存在；这里只是给类型收窄，顺带给出诚实的失败文案。
      throw new HavenError({
        code: "AI_PROVIDER_RECOMMENDATION_UNAVAILABLE",
        userMessage: "栖伴无法调用已配置的 AI 服务，未生成提案。",
        retryable: false,
      })
    }
    // **消费点也要守一次**：这条响应跨越模型 Provider 边界，TypeScript 的返回类型只是
    // 断言。TauriClient 已经在 IPC 层守过一次，但对话框接受的是**结构化**客户端类型，
    // 注入的实现、测试替身或将来另一个 HavenClient 都可能绕过那一层。这里复用同一份
    // `guardAiSettingsRecommendation`（不另写一套规则，避免两道守卫漂移），畸形载荷
    // 一律 fail closed——绝不把"字段缺失的载荷"渲染成"模型给了建议"。
    if (!guardAiSettingsRecommendation(recommendation, input.profileId)) {
      throw new HavenError({
        code: "AI_PROVIDER_RECOMMENDATION_INVALID",
        userMessage: "AI 服务返回的建议不符合约定格式，栖伴没有生成任何提案。请重试，或检查该 Provider 的兼容性。",
        retryable: true,
      })
    }
    const proposal = recommendation.proposal
    return {
      id: proposal.proposalId,
      title: "阅读排版优化",
      summary: recommendation.explanation
        ?? `已由 ${recommendation.modelId} 基于本机设置快照整理 ${proposal.changes.length} 项阅读排版改动。请在下方提案中逐项审查后决定是否批准。`,
      target: "global",
      targetLabel: proposal.targetLabel,
      expectedRevision: proposal.baseRevision,
      digest: proposal.digest,
      modelId: recommendation.modelId,
      changes: proposal.changes.map((change) => ({
        key: change.key,
        label: settingKeyLabel(change.key),
        from: settingValueLabel(change.before),
        to: settingValueLabel(change.after),
      })),
    }
  }

  // 确定性意图模板：**不是模型输出**。真正生效的 proposal、canonical digest、Diff
  // 与回执仍由 Rust Application/Domain 生成并校验；这里只是页面侧的固定改动。
  const proposal = await client.agentSettingsProposalCreate({
    sessionId: input.sessionId,
    requestId: input.requestId,
    contextId: context.contextId,
    contextHash: context.contextHash,
    baseRevision: context.revision,
    patch: READING_OPTIMIZE_PATCH,
  })
  return {
    id: proposal.proposalId,
    title: "阅读排版优化",
    summary: `已基于本机设置快照整理 ${proposal.changes.length} 项阅读排版改动。请在下方提案中逐项审查后决定是否批准。`,
    target: "global",
    targetLabel: proposal.targetLabel,
    expectedRevision: proposal.baseRevision,
    digest: proposal.digest,
    modelId: null,
    changes: proposal.changes.map((change) => ({
      key: change.key,
      label: settingKeyLabel(change.key),
      from: settingValueLabel(change.before),
      to: settingValueLabel(change.after),
    })),
  }
}

/** 会话/请求身份：只用于绑定本次交互，不承载任何权限。 */
function cryptoRandomUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    // UUID v4: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
    // version (4)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    // variant (10xx)
    bytes[8] = (bytes[8] & 0x3f) | 0x80

    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  }
  throw new Error("Secure random UUID generation is unavailable: Web Crypto API is required.")
}

const VIEW_TABS: Array<{ id: AiAssistantView; label: string; icon: ReactNode }> = [
  { id: "conversation", label: "对话", icon: <MessageSquare className="h-[15px] w-[15px]" strokeWidth={1.9} /> },
  { id: "trace", label: "执行轨迹", icon: <ListTree className="h-[15px] w-[15px]" strokeWidth={1.9} /> },
  { id: "proposals", label: "提案记录", icon: <FileClock className="h-[15px] w-[15px]" strokeWidth={1.9} /> },
]

const TRACE_STEPS: AiAssistantTraceStep[] = [
  {
    id: "proposal",
    title: "生成设置提案",
    description: "只整理可回滚的排版改动，不写入任何设置。",
    meta: [],
  },
  {
    id: "approval",
    title: "等待用户批准",
    description: "批准前不会写入任何设置。",
    meta: [{ label: "审批", value: "需要用户确认" }],
  },
]

/** 最后一个节点由批准动作驱动，轨迹最多推进到这里。 */
const TRACE_READY_REVEALED = TRACE_STEPS.length - 1

/** 提案生成节点；生成失败时失败标记落在这里，而不是批准节点。 */
const TRACE_PROPOSAL_INDEX = TRACE_STEPS.length - 2

const PROPOSAL_STATUS_LABEL: Record<AiAssistantProposalStatus, string> = {
  pending: "待批准",
  rejected: "已拒绝",
  applied: "已应用",
  conflict: "版本冲突",
  failed: "应用失败",
  expired: "已过期",
  closed: "不可再处理",
  invalid: "提案校验失败",
}

/**
 * 被拦下状态在提案卡片内的结论句。
 *
 * 只有 `failed` 是「未确认写入」；其余四类都已在服务端确定没有写入，
 * 必须逐字写成零写入，不能让用户以为设置可能已经被改动。
 */
const PROPOSAL_STATUS_NOTE: Partial<Record<AiAssistantProposalStatus, string>> = {
  conflict: "设置版本已变化，本次没有写入任何设置。请重新生成提案后再批准。",
  failed: "应用失败，未确认写入结果。请重新读取设置确认当前状态。",
  expired: "提案已过期，本次没有写入任何设置。请重新生成提案。",
  closed: "提案已不可再处理，本次没有写入任何设置。请重新生成提案。",
  invalid: "提案校验失败，本次没有写入任何设置。请重新生成提案后再批准。",
}

/** 被拦下时助手在对话里补的结论句；零写入的四类不得写成「未确认写入」。 */
const BLOCKED_TURN_NOTE: Record<AiAssistantBlockedKind, string> = {
  conflict: "设置版本在批准前发生变化，本次没有写入任何设置。",
  failed: "应用失败，请重新读取设置确认当前状态。",
  expired: "提案已过期，本次没有写入任何设置。",
  closed: "提案已不可再处理，本次没有写入任何设置。",
  invalid: "提案校验失败，本次没有写入任何设置。",
}

/** 失败与冲突必须使用不同标签：两者都不是「等待处理」；过期/关闭/校验失败同样各自区分。 */
const TRACE_NODE_STATUS_LABEL: Record<AiAssistantTraceNodeStatus, string> = {
  complete: "已完成",
  active: "进行中",
  pending: "待处理",
  conflict: "需要处理",
  expired: "已过期",
  closed: "不可再处理",
  invalid: "校验失败",
  failed: "失败",
  skipped: "已跳过",
}

const QUICK_ACTIONS: Array<{ id: string; label: string; prompt: string }> = [
  { id: "optimize-reading", label: "优化阅读", prompt: "优化阅读" },
  { id: "capability", label: "当前能改什么", prompt: "当前能改什么设置" },
]

const WELCOME_STARTERS: Array<{
  id: string
  ariaLabel: string
  title: string
  description: string
  prompt: string
}> = [
  {
    id: "optimize-reading",
    ariaLabel: "优化阅读",
    title: "优化阅读",
    description: "放大正文字号与行高，收窄版心",
    prompt: "优化阅读",
  },
  {
    id: "night-reading",
    ariaLabel: "夜间阅读更柔和",
    title: "夜间阅读更柔和",
    description: "调整阅读排版与护眼方案，减轻暗光疲劳",
    prompt: "帮我调整适合夜间阅读的排版，减轻暗光疲劳",
  },
  {
    id: "capability",
    ariaLabel: "当前能改什么",
    title: "查看当前能力边界",
    description: "了解栖伴目前支持哪些设置提案",
    prompt: "当前能改什么设置",
  },
]

/** 仅用于固定模板预览；真实 Provider 接收用户原话，由后端的阅读 patch 契约限制能力。 */
const READING_INTENT_KEYWORDS = ["阅读", "排版", "字体", "字号", "行高", "正文宽度", "优化"]

export function wantsReadingProposal(prompt: string): boolean {
  const normalized = prompt.trim().toLocaleLowerCase()
  return READING_INTENT_KEYWORDS.some((keyword) => normalized.includes(keyword))
}

/**
 * 本地预览用的短摘要（FNV-1a，8 位十六进制），只让用户核对两次预览是否同一份。
 * 它不是领域 digest：SettingProposal 的 digest 是 canonical JSON 的 SHA-256
 * （恰好 64 位小写十六进制），只能由应用层计算并回传。
 */
export function proposalDigest(input: { target: string; changes: AiAssistantProposalChange[] }): string {
  const serialized = `${input.target}|${input.changes.map((change) => `${change.key}:${change.from}->${change.to}`).join("|")}`
  let hash = 0x811c9dc5
  for (let index = 0; index < serialized.length; index += 1) {
    hash ^= serialized.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/** 本地预览草稿：内容固定，不依赖 Provider，也不读取真实设置。 */
export function createPreviewProposal(turn: number): AiAssistantProposalDraft {
  const changes: AiAssistantProposalChange[] = [
    { key: "reading.fontSize", label: "正文字号", from: "中", to: "大" },
    { key: "reading.lineHeight", label: "行高", from: "舒适", to: "宽松" },
    { key: "reading.contentWidth", label: "正文宽度", from: "适中", to: "较窄" },
  ]
  return {
    id: `preview-proposal-${turn}`,
    title: "阅读排版优化",
    summary: `已基于本机设置快照整理 ${changes.length} 项阅读排版改动。请在下方提案中逐项审查后决定是否批准。`,
    target: "global",
    targetLabel: "全局默认",
    expectedRevision: null,
    digest: proposalDigest({ target: "global", changes }),
    // 本地预览没有模型参与，因此不显示任何模型名。
    modelId: null,
    changes,
  }
}

function createInitialState(): AiAssistantState {
  return {
    conversationId: cryptoRandomUuid(),
    requestId: null,
    turn: 0,
    status: "idle",
    traceRevealed: 0,
    latestProposalId: null,
    errorMessage: null,
    failedStage: null,
    proposals: [],
    messages: [
      {
        id: "seed-greeting",
        role: "assistant",
        text: "我是栖伴，栖阅的 Haven 智能体。目前已接入阅读排版设置提案。描述你想调整的阅读体验后，我会读取本机设置并生成待审查提案；未经你批准不会写入。",
      },
    ],
  }
}

function patchProposal(
  proposals: AiAssistantProposalRecord[],
  proposalId: string,
  patch: Partial<AiAssistantProposalRecord>,
): AiAssistantProposalRecord[] {
  return proposals.map((proposal) => (proposal.id === proposalId ? { ...proposal, ...patch } : proposal))
}

/** 批准只接受基线仍可用的 pending 卡片。 */
function pendingProposalOf(state: AiAssistantState, proposalId: string): AiAssistantProposalRecord | null {
  const record = state.proposals.find((proposal) => proposal.id === proposalId) ?? null
  return record && record.status === "pending" ? record : null
}

/** 基线冲突只阻止应用；服务端仍允许通过原 digest 拒绝待处理提案。 */
function canRejectProposal(record: AiAssistantProposalRecord): boolean {
  return record.status === "pending" || record.status === "conflict"
}

/**
 * 当前状态里"已中断"的那一轮（只有用户消息、没有助手回复）。
 *
 * 与 `ai-conversation-snapshot.interruptedTurn` 同一判定，只是输入是界面状态而不是
 * 持久化 DTO；重试按钮用它拿到原文，读取快照本身永远不会自动重发请求。
 */
function interruptedTurnOf(
  state: Pick<AiAssistantState, "requestId" | "messages">,
): { requestId: string; text: string; redacted: boolean } | null {
  if (state.requestId === null) return null
  const turn = state.messages.filter((message) => message.requestId === state.requestId)
  const last = turn.at(-1)
  if (!last || last.role !== "user") return null
  return { requestId: state.requestId, text: last.text, redacted: last.redacted === true }
}

function rejectableProposalOf(state: AiAssistantState, proposalId: string): AiAssistantProposalRecord | null {
  const record = state.proposals.find((proposal) => proposal.id === proposalId) ?? null
  return record && canRejectProposal(record) ? record : null
}

function reducer(state: AiAssistantState, action: AiAssistantAction): AiAssistantState {
  switch (action.type) {
    case "restore-conversation": {
      const snapshot = action.snapshot
      const latest = state.proposals.find((proposal) => proposal.id === snapshot.latestProposalId)
      return {
        ...snapshot,
        turn: Math.max(state.turn, snapshot.turn),
        proposals: state.proposals,
        status: latest ? latest.status === "pending" ? "proposal" : latest.status : snapshot.status,
      }
    }
    case "history-loaded": {
      const recovered = action.items.map(({ proposal, receipt }): AiAssistantProposalRecord => {
        const existing = state.proposals.find((item) => item.id === proposal.proposalId)
        return {
          id: proposal.proposalId,
          title: existing?.title ?? "阅读设置提案",
          summary: proposal.baselineStale
            ? "阅读设置已变化，原提案基线已失效；旧记录未保留改前快照，请重新生成提案。"
            : existing?.summary ?? "已从本机记录恢复，请核对改动后决定是否批准。",
          target: "global",
          targetLabel: proposal.targetLabel,
          expectedRevision: proposal.baseRevision,
          digest: proposal.digest,
          modelId: existing?.modelId ?? null,
          changes: proposal.changes.map((change) => ({ key: change.key, label: settingKeyLabel(change.key), from: settingValueLabel(change.before), to: settingValueLabel(change.after) })),
          status: proposal.status === "pending"
            ? Date.parse(proposal.expiresAt) <= Date.now() ? "expired" : proposal.baselineStale ? "conflict" : "pending"
            : proposal.status,
          receipt: receipt ? {
            revision: receipt.appliedRevision ?? "unchanged", appliedAt: receipt.appliedAt,
            changedCount: receipt.changes.length, preview: action.mock, receiptId: receipt.receiptId, digest: receipt.proposalDigest,
          } : null,
          digestPreview: false,
          mock: action.mock,
          template: existing?.template ?? false,
          notice: null,
        }
      })
      const recoveredIds = new Set(recovered.map((item) => item.id))
      const retained = state.proposals.filter((item) => !recoveredIds.has(item.id))
      const latest = recovered.find((item) => item.id === state.latestProposalId)
      const settled = latest && (latest.status === "applied" || latest.status === "rejected" || latest.status === "expired") ? latest.status : null
      return {
        ...state,
        status: settled ?? state.status,
        errorMessage: settled ? null : state.errorMessage,
        failedStage: settled ? null : state.failedStage,
        proposals: action.append ? [...retained, ...recovered] : [...recovered, ...retained],
      }
    }
    case "reset":
      // 新会话不继承上一会话的执行状态；提案历史独立保留。
      // turn 保持单调递增，避免新会话复用上一轮请求的归属编号。
      {
        return {
          ...createInitialState(),
          turn: state.turn,
          proposals: state.proposals,
        }
      }
    case "restore-snapshot": {
      // 只还原展示状态：消息、轮次归属与提案关联 id。提案卡片状态不从这里来
      // （它由 history-loaded 回读权威提案），因此恢复快照永远不会"批准"任何东西。
      // 在途轮次落到 `interrupted`，由用户显式点击重试；读取本身不重放请求。
      return {
        ...state,
        conversationId: action.conversationId,
        requestId: action.pendingRequestId,
        turn: Math.max(state.turn, action.messages.filter((message) => message.role === "user").length),
        status: action.pendingRequestId === null ? "idle" : "interrupted",
        traceRevealed: 0,
        latestProposalId: null,
        errorMessage: null,
        failedStage: null,
        messages: action.messages,
      }
    }
    case "retry-interrupted": {
      // 重试是**用户显式动作**产生的新一次提交：复用同一轮的消息与身份，但重新进入
      // drafting，由既有的「每轮至多发一次请求」逻辑接管（turn 递增以区分新旧轮次）。
      const turn = state.turn + 1
      return {
        ...state,
        requestId: action.requestId,
        turn,
        status: "drafting",
        traceRevealed: 0,
        latestProposalId: null,
        errorMessage: null,
        failedStage: null,
      }
    }
    case "submit": {
      const turn = state.turn + 1
      return {
        ...state,
        requestId: action.requestId,
        turn,
        status: "drafting",
        traceRevealed: 0,
        latestProposalId: null,
        errorMessage: null,
        failedStage: null,
        messages: [
          ...state.messages,
          { id: `m-${turn}-user`, role: "user", text: action.prompt, requestId: action.requestId },
        ],
      }
    }
    case "answer": {
      const turn = state.turn + 1
      return {
        ...state,
        requestId: action.requestId,
        turn,
        messages: [
          ...state.messages,
          { id: `m-${turn}-user`, role: "user", text: action.prompt, requestId: action.requestId },
          { id: `m-${turn}-answer`, role: "assistant", text: action.text, requestId: action.requestId },
        ],
      }
    }
    case "proposal-ready": {
      const record: AiAssistantProposalRecord = {
        ...action.draft,
        status: "pending",
        receipt: null,
        digestPreview: action.digestPreview,
        mock: action.mock,
        template: action.template,
        notice: null,
      }
      return {
        ...state,
        status: "proposal",
        traceRevealed: TRACE_READY_REVEALED,
        latestProposalId: record.id,
        errorMessage: null,
        failedStage: null,
        proposals: [record, ...state.proposals],
        messages: [
          ...state.messages,
          {
            id: `m-${state.turn}-proposal`,
            role: "assistant",
            text: record.summary,
            proposalId: record.id,
            ...(state.requestId === null ? {} : { requestId: state.requestId }),
          },
        ],
      }
    }
    case "proposal-failed": {
      return {
        ...state,
        status: "failed",
        failedStage: "proposal",
        traceRevealed: TRACE_PROPOSAL_INDEX,
        errorMessage: action.message,
        messages: [
          ...state.messages,
          {
            id: `m-${state.turn}-failed`,
            role: "assistant",
            text: `${action.message}本次没有写入任何设置。`,
            tone: "warning",
            ...(state.requestId === null ? {} : { requestId: state.requestId }),
          },
        ],
      }
    }
    case "reject": {
      if (!rejectableProposalOf(state, action.proposalId)) return state
      // 只有作用于**最新**提案时才推进本轮状态与轨迹；处理旧卡片不得串改最新轨迹。
      const isLatest = state.latestProposalId === action.proposalId
      return {
        ...state,
        status: isLatest ? "rejected" : state.status,
        proposals: patchProposal(state.proposals, action.proposalId, { status: "rejected", notice: null }),
        messages: [
          ...state.messages,
          {
            id: `m-${state.turn}-reject-${action.proposalId}`,
            role: "assistant",
            text: "已拒绝该提案，本次没有写入任何设置。",
            ...(state.requestId === null ? {} : { requestId: state.requestId }),
          },
        ],
      }
    }
    case "reject-failed": {
      // 拒绝失败**不改变提案状态**：服务端提案仍然是 pending，本轮也没有进入终态，
      // 因此保留拒绝重试；基线冲突卡片仍不允许批准，文案只承诺零写入。
      if (!rejectableProposalOf(state, action.proposalId)) return state
      return {
        ...state,
        proposals: patchProposal(state.proposals, action.proposalId, {
          notice: {
            tone: "warning",
            title: "拒绝失败",
            message: action.message,
            detail: "本次没有写入任何设置，提案仍待处理，可以重试拒绝。",
          },
        }),
      }
    }
    case "apply-applied": {
      if (!pendingProposalOf(state, action.proposalId)) return state
      const isLatest = state.latestProposalId === action.proposalId
      const note = action.receipt.preview
        ? "已生成设置变更回执（本地预览）。本次没有写入任何设置。"
        : "设置变更已应用，回执如下。"
      return {
        ...state,
        status: isLatest ? "applied" : state.status,
        proposals: patchProposal(state.proposals, action.proposalId, {
          status: "applied",
          receipt: action.receipt,
          notice: null,
        }),
        messages: [
          ...state.messages,
          {
            id: `m-${state.turn}-applied-${action.proposalId}`,
            role: "assistant",
            text: note,
            ...(state.requestId === null ? {} : { requestId: state.requestId }),
          },
        ],
      }
    }
    case "apply-blocked": {
      if (!rejectableProposalOf(state, action.proposalId)) return state
      const isLatest = state.latestProposalId === action.proposalId
      return {
        ...state,
        status: isLatest ? action.kind : state.status,
        // 只有真正的应用失败才是「未确认写入」；其余四类都是确定零写入。
        failedStage: isLatest && action.kind === "failed" ? "apply" : state.failedStage,
        errorMessage: isLatest ? action.message : state.errorMessage,
        proposals: patchProposal(state.proposals, action.proposalId, { status: action.kind, notice: null }),
        messages: [
          ...state.messages,
          {
            id: `m-${state.turn}-blocked-${action.proposalId}`,
            role: "assistant",
            text: BLOCKED_TURN_NOTE[action.kind],
            tone: "warning",
            ...(state.requestId === null ? {} : { requestId: state.requestId }),
          },
        ],
      }
    }
    default:
      return state
  }
}

/** 节点状态：绿色完成 / 蓝色当前 / 灰色待处理 / 琥珀色冲突 / 红色失败。 */
export function traceNodeStatuses(state: {
  status: AiAssistantTurnStatus
  traceRevealed: number
  failedStage?: AiAssistantFailureStage | null
}): AiAssistantTraceNodeStatus[] {
  const statuses: AiAssistantTraceNodeStatus[] = TRACE_STEPS.map(() => "pending")
  if (state.status === "idle") return statuses

  for (let index = 0; index < state.traceRevealed && index < statuses.length; index += 1) {
    statuses[index] = "complete"
  }

  if (state.status === "drafting") {
    statuses[Math.min(state.traceRevealed, TRACE_STEPS.length - 1)] = "active"
    return statuses
  }
  if (state.status === "proposal") {
    statuses[TRACE_STEPS.length - 1] = "active"
    return statuses
  }
  if (state.status === "applied") {
    statuses[TRACE_STEPS.length - 1] = "complete"
    return statuses
  }
  if (state.status === "rejected") {
    statuses[TRACE_STEPS.length - 1] = "skipped"
    return statuses
  }
  if (state.status === "interrupted") {
    // 恢复快照时发现"只有用户消息"：这不是进行中，而是**已中断**。
    // 轨迹停在提案节点，并给出可重试的提示（见 buildIssue）。
    statuses[TRACE_PROPOSAL_INDEX] = "expired"
    return statuses
  }
  if (state.status === "failed") {
    // 提案生成失败落在提案节点；应用失败落在批准节点。失败不是冲突，必须分开展示。
    statuses[state.failedStage === "proposal" ? TRACE_PROPOSAL_INDEX : TRACE_STEPS.length - 1] = "failed"
    return statuses
  }
  // 剩下的都是确定零写入的阻断，各自沿用独立节点状态。
  statuses[Math.min(state.traceRevealed, TRACE_STEPS.length - 1)] = state.status
  return statuses
}

function approvalNodeCopy(
  state: Pick<AiAssistantState, "status" | "failedStage">,
): Pick<AiAssistantTraceStep, "title" | "description" | "meta"> {
  switch (state.status) {
    case "applied":
      return {
        title: "用户批准并应用",
        description: "设置变更已应用，回执已生成。",
        meta: [{ label: "写入", value: "已应用" }],
      }
    case "rejected":
      return {
        title: "用户已拒绝",
        description: "本次没有写入任何设置。",
        meta: [{ label: "写入", value: "零写入" }],
      }
    case "conflict":
      return {
        title: "版本冲突",
        description: "设置版本已变化，本次没有写入任何设置。",
        meta: [{ label: "写入", value: "零写入" }],
      }
    case "expired":
      return {
        title: "提案已过期",
        description: "提案在批准前已过期，本次没有写入任何设置。",
        meta: [{ label: "写入", value: "零写入" }],
      }
    case "closed":
      return {
        title: "提案不可再处理",
        description: "提案已进入终态，本次没有写入任何设置。",
        meta: [{ label: "写入", value: "零写入" }],
      }
    case "invalid":
      return {
        title: "提案校验失败",
        description: "提案身份或摘要校验未通过，本次没有写入任何设置。",
        meta: [{ label: "写入", value: "零写入" }],
      }
    case "failed":
      // failed 必须有独立文案，不能退回「等待用户批准」。
      return state.failedStage === "apply"
        ? {
          title: "应用失败",
          description: "应用层回调失败，未确认写入结果。",
          meta: [{ label: "写入", value: "未确认" }],
        }
        : {
          title: "未进入批准",
          description: "提案未生成，本次没有写入任何设置。",
          meta: [{ label: "写入", value: "零写入" }],
        }
    default:
      return {
        title: "等待用户批准",
        description: "批准前不会写入任何设置。",
        meta: [{ label: "审批", value: "需要用户确认" }],
      }
  }
}

function proposalNodeCopy(state: AiAssistantState): Pick<AiAssistantTraceStep, "title" | "description" | "meta"> {
  if (state.status === "failed" && state.failedStage === "proposal") {
    return {
      title: TRACE_STEPS[TRACE_PROPOSAL_INDEX].title,
      description: "读取本机设置失败，未生成提案。",
      meta: [{ label: "改动", value: "未生成" }, { label: "写入", value: "零写入" }],
    }
  }
  // latestProposalId 只服务轨迹展示：它永远指向最近生成的那份提案，
  // 无论用户随后批准/拒绝的是哪一张卡片。
  const latest = state.proposals.find((proposal) => proposal.id === state.latestProposalId) ?? null
  return {
    title: TRACE_STEPS[TRACE_PROPOSAL_INDEX].title,
    description: TRACE_STEPS[TRACE_PROPOSAL_INDEX].description,
    meta: [
      { label: "改动", value: latest ? `${latest.changes.length} 项` : "尚未生成" },
      { label: "作用域", value: latest ? latest.targetLabel : "未确定" },
    ],
  }
}

function buildTraceSteps(state: AiAssistantState): AiAssistantTraceStep[] {
  return [
    { ...TRACE_STEPS[TRACE_PROPOSAL_INDEX], ...proposalNodeCopy(state) },
    { ...TRACE_STEPS[TRACE_STEPS.length - 1], ...approvalNodeCopy(state) },
  ]
}

function formatNow(): string {
  // 只用于回执展示；本地预览不会把它写入任何存储。
  return new Date().toLocaleString("zh-CN", { hour12: false })
}

/** digest 必须在同一行标注来源，避免本地预览/Mock 摘要被误读为真实领域 digest。 */
function digestDisplay(record: { digest: string; digestPreview: boolean; mock?: boolean }): string {
  if (record.digestPreview) return `${record.digest}（本地预览）`
  if (record.mock) return `${record.digest}（Mock/预览）`
  return record.digest
}

interface AiAssistantIssue {
  tone: "warning" | "danger"
  title: string
  /** 应用层业务消息原文，不做改写。 */
  message: string
  /** 写入结论：冲突永远是零写入，应用失败必须是「未确认」。 */
  detail: string
}

/**
 * 冲突与失败/零写入拦阻的提示条内容。errorMessage 是应用层给的业务消息，必须原样出现在
 * Dialog 内；结论句由 UI 补全，避免上游漏写「是否写入」。
 *
 * 只有未知应用异常（failed）才是「未确认写入」；REVISION_CONFLICT 与提案自身的
 * 过期/不可再处理/校验失败都是服务端已确定的零写入结论。
 */
function buildIssue(state: AiAssistantState): AiAssistantIssue | null {
  if (state.status === "failed") {
    if (state.failedStage === "proposal") {
      return {
        tone: "danger",
        title: "提案生成失败",
        message: state.errorMessage ?? "读取本机设置失败，未生成提案。",
        detail: "本次没有写入任何设置。",
      }
    }
    return {
      tone: "danger",
      title: "应用失败",
      message: state.errorMessage ?? "应用层回调不可用。",
      detail: "未确认写入结果，请重新读取设置确认当前状态。",
    }
  }
  const blocked = blockedIssueCopy(state.status)
  if (!blocked) return null
  return {
    tone: "warning",
    title: blocked.title,
    message: state.errorMessage ?? blocked.fallback,
    detail: "本次没有写入任何设置。",
  }
}

/**
 * 会话历史自身的状态提示（读取/保存失败、CAS 冲突、恢复后已中断）。
 *
 * 这些提示与提案阻断**正交**：提案可能是 pending 而历史保存失败，两者不能互相覆盖。
 * 保存失败必须可见——静默吞掉会让用户以为"这次对话已经保存"。
 */
interface AiAssistantHistoryNotice {
  tone: "warning" | "danger" | "info"
  title: string
  message: string
}

function buildHistoryNotice(input: {
  historyError: string | null
  saveError: string | null
  saveConflict: boolean
}): AiAssistantHistoryNotice | null {
  if (input.saveConflict) {
    return {
      tone: "warning",
      title: "会话未保存",
      message: `${input.saveError ?? "会话已在别处更新。"}（本次保存没有写入任何内容，请重新读取会话后再试）`,
    }
  }
  if (input.saveError) {
    return { tone: "danger", title: "会话保存失败", message: input.saveError }
  }
  if (input.historyError) {
    return { tone: "warning", title: "会话历史读取失败", message: input.historyError }
  }
  return null
}

/** 确定零写入的四类阻断在 Dialog 顶部的标题与兜底业务消息（业务消息缺失时才有用）。 */
function blockedIssueCopy(
  status: AiAssistantTurnStatus,
): { title: string; fallback: string } | null {
  switch (status) {
    case "conflict":
      return { title: "版本冲突", fallback: "设置版本在批准前发生了变化。" }
    case "expired":
      return { title: "提案已过期", fallback: "提案在批准前已过期。" }
    case "closed":
      return { title: "提案不可再处理", fallback: "提案已进入终态，不能再处理。" }
    case "invalid":
      return { title: "提案校验失败", fallback: "提案身份或摘要校验未通过。" }
    default:
      return null
  }
}

/** 节点配色：琥珀=需要用户处理，灰色=终态（已拒绝/不可再处理）。 */
const WARN_NODE_TONE = {
  node: "border-[#f0b429]/50 bg-[#fff8e5] text-[#b7791f] dark:border-[#f0b429]/40 dark:bg-[#3a2f12] dark:text-[#f0b429]",
  connector: "bg-[#f0b429]/40",
  title: "text-[#b7791f] dark:text-[#f0b429]",
}

const MUTED_NODE_TONE = {
  node: "border-[var(--haven-settings-border)] bg-black/[0.03] text-[var(--haven-settings-muted-strong)] dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-muted-strong)]",
  connector: "bg-black/[0.08] dark:bg-[var(--haven-settings-control)]",
  title: "text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]",
}

const NODE_TONE: Record<AiAssistantTraceNodeStatus, { node: string; connector: string; title: string }> = {
  complete: {
    node: "border-[#34c759]/40 bg-[#34c759]/[0.14] text-[#248a3d] dark:text-[#30d158]",
    connector: "bg-[#34c759]/30",
    title: "text-[var(--haven-settings-foreground)] dark:text-[var(--haven-settings-foreground)]",
  },
  active: {
    node: "border-[var(--haven-settings-primary)]/45 bg-[var(--haven-settings-primary)]/[0.14] text-[var(--haven-settings-primary)]",
    connector: "bg-[var(--haven-settings-primary)]/25",
    title: "text-[var(--haven-settings-primary)]",
  },
  pending: {
    node: "border-[var(--haven-settings-border)] bg-black/[0.03] text-[#c7c7cc] dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-control)] dark:text-[#636366]",
    connector: "bg-black/[0.08] dark:bg-[var(--haven-settings-control)]",
    title: "text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]",
  },
  // 需要用户处理的零写入阻断（版本冲突 / 过期 / 校验失败）共用琥珀色。
  conflict: WARN_NODE_TONE,
  expired: WARN_NODE_TONE,
  invalid: WARN_NODE_TONE,
  // 已关闭与已拒绝一样是灰色终态，不是需要用户处理的问题。
  closed: MUTED_NODE_TONE,
  failed: {
    node: "border-[#ff3b30]/45 bg-[#ff3b30]/[0.12] text-[#d70015] dark:border-[#ff453a]/45 dark:bg-[#3a1a18] dark:text-[#ff453a]",
    connector: "bg-[#ff3b30]/35",
    title: "text-[#d70015] dark:text-[#ff453a]",
  },
  skipped: MUTED_NODE_TONE,
}

export function AiAssistantDialog({
  open,
  onOpenChange,
  embedded = false,
  onOpenSettings,
  client,
  profileId = null,
  providerLoading = false,
  providerSummary = null,
  providerReady,
  onSettingsApplied,
  previewOnly = false,
}: AiAssistantDialogProps) {
  const [state, dispatch] = useReducer(reducer, undefined, createInitialState)
  // 没有持久化通道时的**降级**快照（纯预览 / 缺命令的客户端）：只活在这个工作台实例里。
  // 有持久化通道时这里保持为空，列表改由 SQLite 提供，文案也随之为"本机保存"。
  const [conversationHistory, setConversationHistory] = useState<AiAssistantState[]>([])
  const [view, setView] = useState<AiAssistantView>("conversation")
  const [historyPopoverOpen, setHistoryPopoverOpen] = useState(false)
  const historyPopoverRef = useRef<HTMLDivElement>(null)
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const [input, setInput] = useState("")
  const inputLength = Array.from(input).length
  const inputTooLong = inputLength > MAX_USER_INTENT_CHARS
  const [actionBusy, setBusy] = useState(false)
  const [historyBusy, setHistoryBusy] = useState(false)
  const busy = actionBusy || historyBusy
  const titleId = useId()
  const inputId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const submittedRequestRef = useRef<{
    client: AiAssistantAgentClient | null
    profileId: string | null
    userIntent: string
    mock: boolean
    sessionId: string
    requestId: string
  }>({ client: null, profileId: null, userIntent: "", mock: false, sessionId: state.conversationId, requestId: "" })
  const tabButtonRefs = useRef<Partial<Record<AiAssistantView, HTMLButtonElement | null>>>({})

  // 客户端只解析一次：Tauri → 真实 IPC；浏览器 dev / 显式注入 → Mock。
  // 解析失败（unavailable）等同"没有可用模型服务"：退回本地预览，而不是伪造结果。
  const resolvedClient = useMemo<AiAssistantAgentClient | null>(() => {
    if (previewOnly) return null
    if (client) return client
    try {
      return getHavenClient()
    } catch {
      return null
    }
  }, [client, previewOnly])

  const mockMode = resolvedClient instanceof MockHavenClient
  const historyChannelRef = useRef(0)
  useEffect(() => {
    historyChannelRef.current += 1
    setHistoryBusy(false)
  }, [open, resolvedClient])
  const restoreHistory = useCallback((items: AgentSettingsProposalGetResultDto[], append: boolean) => {
    dispatch({ type: "history-loaded", items, mock: mockMode, append })
  }, [mockMode])
  const history = useAiProposalHistory(resolvedClient, open && view === "proposals" && !busy, restoreHistory)
  const conversations = useAiConversations(resolvedClient, open)
  const persisted = conversations.active
  const historyWriteBlocked = persisted && (conversations.save.status === "saving" || conversations.save.status === "error")
  const [confirmClear, setConfirmClear] = useState(false)
  useEffect(() => { setConfirmClear(false) }, [view, state.conversationId])
  useEffect(() => { setHistoryPopoverOpen(false) }, [view, state.conversationId])
  useEffect(() => {
    if (!historyPopoverOpen) return
    const closeOnOutside = (event: PointerEvent) => {
      if (historyPopoverRef.current?.contains(event.target as Node)) return
      setHistoryPopoverOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      setHistoryPopoverOpen(false)
    }
    document.addEventListener("pointerdown", closeOnOutside)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [historyPopoverOpen])

  /**
   * 会话历史的读取/保存编排（UX-03）。
   *
   * 三条必须成立的事实：
   * - **迟到读取不能覆盖更新的编辑**：读取返回后先确认仍是同一会话、且用户还没有开始
   *   输入；否则丢弃（用户已经往前走了一步）。
   * - **同一份内容不重复写**：以载荷签名去重，`savedSignatureRef` 只在成功后更新，
   *   失败时保留可重试的机会。
   * - **失败不静默**：错误留在 `conversations.save` / `conversations.loadError` 里，
   *   由界面显示；这里只负责不吞掉异常。
   */
  const stateRef = useRef(state)
  const inputRef = useRef(input)
  inputRef.current = input
  useEffect(() => {
    stateRef.current = state
  }, [state])
  const loadStartedRef = useRef<string | null>(null)
  const savedSignatureRef = useRef<string | null>(null)
  const savingSignatureRef = useRef<string | null>(null)
  const [saveRetry, setSaveRetry] = useState(0)
  const messagesRef = useRef<HTMLDivElement>(null)
  const followLatestRef = useRef(true)
  const visibleConversationRef = useRef(state.conversationId)
  useEffect(() => {
    if (!open || view !== "conversation") return
    const changed = visibleConversationRef.current !== state.conversationId
    visibleConversationRef.current = state.conversationId
    if (changed) followLatestRef.current = true
    const element = messagesRef.current
    if (element && followLatestRef.current) element.scrollTop = element.scrollHeight
  }, [open, view, state.conversationId, state.messages.length, state.proposals])

  const { load: loadConversation, isCurrent: isCurrentLoad, persist: persistConversation } = conversations

  // 打开工作台 / 新建会话时读取一次本机快照。读取本身**不会**重放任何请求。
  useEffect(() => {
    if (!open || !persisted) return
    const conversationId = state.conversationId
    if (loadStartedRef.current === conversationId) return
    loadStartedRef.current = conversationId
    void loadConversation(conversationId)
      .then(({ token, conversation }) => {
        if (conversation === null || !isCurrentLoad(token)) return
        const current = stateRef.current
        // 用户已经开始输入（或已经切到别的会话）时，迟到的读取必须被丢弃。
        if (
          current.conversationId !== conversationId ||
          inputRef.current.length > 0 ||
          current.messages.some((message) => message.role === "user")
        ) {
          return
        }
        savedSignatureRef.current = JSON.stringify(payloadFromConversation(conversation))
        dispatch({
          type: "restore-snapshot",
          conversationId: conversation.conversationId,
          messages: restoredMessages(conversation) as AiAssistantMessage[],
          pendingRequestId: conversation.pendingRequestId,
        })
      })
      .catch(() => {
        // loadError 已由 hook 记录，界面会显示；这里不再重复上报。
      })
  }, [open, persisted, state.conversationId, loadConversation, isCurrentLoad])

  // 每次状态推进后保存一次。生成中的轮次带 `pendingRequestId`（这样中途退出会被
  // 识别为已中断），定稿后清空它。CAS 的 expectedRevision 由 hook 在写入那一刻取。
  useEffect(() => {
    if (!open || !persisted || state.status === "drafting") return
    const payload = conversationPayload(
      state,
      state.status === "interrupted" ? state.requestId : null,
    )
    if (!payload) return
    const signature = JSON.stringify(payload)
    if (savedSignatureRef.current === signature || savingSignatureRef.current === signature) return
    savingSignatureRef.current = signature
    void persistConversation(payload)
      .then(() => {
        savedSignatureRef.current = signature
      })
      .catch(() => {
        // 失败已记录在 conversations.save；允许下一次状态推进重试同一份内容。
      })
      .finally(() => {
        if (savingSignatureRef.current === signature) savingSignatureRef.current = null
      })
  }, [open, persisted, state, persistConversation, saveRetry])

  const interrupted = state.status === "interrupted" ? interruptedTurnOf(state) : null
  const historyNotice = buildHistoryNotice({
    historyError: conversations.loadError?.message ?? null,
    saveError: conversations.save.error,
    saveConflict: conversations.save.conflict,
  })

  useEffect(() => {
    if (open) setView("conversation")
  }, [open])

  useEffect(() => {
    if (embedded) return
    panelRef.current?.focus()
  }, [open, embedded])

  useEffect(() => {
    if (!open || embedded) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.stopPropagation()
      onOpenChange(false)
    }
    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [open, onOpenChange, embedded])

  /**
   * 本轮异步结果的归属（按 `state.turn`）。
   *
   * 用**轮次**而不是 `cancelled` 标志，是因为 `cancelled` 会在 effect 重跑时被置真，而
   * effect 重跑的原因可能只是 `profileId` 或客户端身份变了。那样一来，**已经发给 Tauri
   * 的那条命令**的结果会被丢掉：后端可能已经落了一条 pending 提案，界面却停在「正在生成」
   * 且永远不会再推进。反过来，为了修这个而在重跑时再发一次请求，又会为同一次用户输入
   * 生成两份提案。
   *
   * 因此这里钉两条：
   * - 每一轮至多**发一次**请求（`issuedTurnRef`）；
   * - 这一轮的结果**永远**归这一轮，只有"被更新的一轮取代"或"组件卸载"才会丢弃它。
   *
   * 关闭对话框不会走到这里：对话框只是不再渲染，在途命令的结果照常被记录——界面因此
   * 从不会声称一条已经发出的命令"被取消了"。
   */
  const issuedTurnRef = useRef<number | null>(null)
  const settledTurnRef = useRef<number | null>(null)
  const unmountedRef = useRef(false)

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
    }
  }, [])

  // 只记录实际发出的提案请求，完成后等待用户批准。有客户端时走 Typed IPC，
  // 否则退回本地预览草稿（digest 会标注「本地预览」，不会进入任何写入路径）。
  useEffect(() => {
    if (state.status !== "drafting") return

    const turn = state.turn
    // 同一轮只发一次：依赖项变化（选中配置 / 客户端身份）不得再发第二份同样的请求。
    if (issuedTurnRef.current === turn || settledTurnRef.current === turn) return
    issuedTurnRef.current = turn
    const settle = (action: AiAssistantAction) => {
      if (unmountedRef.current || issuedTurnRef.current !== turn) return
      settledTurnRef.current = turn
      dispatch(action)
    }

    const submitted = submittedRequestRef.current
    if (!submitted.client) {
      settle({
        type: "proposal-ready",
        draft: createPreviewProposal(turn),
        digestPreview: true,
        mock: false,
        template: true,
      })
      return
    }

    // 原话、Provider 和客户端共同属于提交时的这一轮；请求期间
    // 切换配置不能改变已提交请求的接收方或 Mock/真实语义。
    // Establish durable ownership before any trace-producing backend request.
    // History failure is visible and prevents an unrecorded model turn.
    const prepare = async () => {
      if (persisted) {
        const payload = conversationPayload(state, state.requestId)
        if (payload) {
          await persistConversation(payload)
          savedSignatureRef.current = JSON.stringify(payload)
        }
      }
      return buildAgentProposal(submitted.client!, submitted)
    }
    void prepare().then(
      (draft) => {
        settle({
          type: "proposal-ready",
          draft,
          digestPreview: false,
          mock: submitted.mock,
          // 只有后端明确返回非空模型 id 才能声称结果来自模型；undefined 等畸形值必须 fail closed。
          template: !draft.modelId,
        })
      },
      (error: unknown) => {
        // 没有可用模型 / Provider 请求失败：明确说明，不生成伪造 AI 结果，也不退回预览草稿。
        const message = describeIpcError(error, "读取本机设置失败，未生成提案。")
        settle({ type: "proposal-failed", message })
      },
    )
  }, [state.status, state.turn])

  const isDrafting = state.status === "drafting"
  const issue = buildIssue(state)
  // 没有可用客户端时进入本地预览：批准只推进 UI 状态，不伪造持久化。
  const previewMode = resolvedClient === null

  const submitPrompt = useCallback((raw: string) => {
    const prompt = raw.trim()
    if (!prompt || historyBusy || providerLoading || Array.from(prompt).length > MAX_USER_INTENT_CHARS || state.status === "drafting") return
    followLatestRef.current = true
    setInput("")
    // 每一轮都有稳定身份：它既是持久化的轮次键，也是"迟到读取不得覆盖新编辑"的判据。
    const requestId = cryptoRandomUuid()
    const usesProvider = !mockMode && typeof resolvedClient?.aiSettingsRecommendationGenerate === "function"
    if (prompt === "当前能改什么设置" || (!usesProvider && !wantsReadingProposal(prompt))) {
      dispatch({
        type: "answer",
        prompt,
        requestId,
        text: previewMode
          ? "当前阶段我只接入了阅读排版提案（本地预览）。可以试试输入「优化阅读」，或使用上方的快捷操作。"
          : "当前阶段我只接入了阅读排版提案。可以试试输入「优化阅读」，或使用上方的快捷操作。",
      })
      return
    }
    submittedRequestRef.current = {
      client: resolvedClient,
      profileId,
      userIntent: prompt,
      mock: mockMode,
      sessionId: state.conversationId,
      requestId,
    }
    dispatch({ type: "submit", prompt, requestId })
  }, [state.status, state.conversationId, previewMode, historyBusy, providerLoading, mockMode, resolvedClient, profileId])

  /**
   * 重试被中断的那一轮。
   *
   * 这是**用户显式动作**：重新进入 drafting 并复用原轮次身份，因此不会为同一句原话
   * 造出第二个轮次；读取快照本身从不触发它。
   */
  const retryInterrupted = useCallback(() => {
    if (!interrupted || interrupted.redacted || historyBusy || providerLoading || state.status === "drafting") return
    submittedRequestRef.current = {
      client: resolvedClient,
      profileId,
      userIntent: interrupted.text,
      mock: mockMode,
      sessionId: state.conversationId,
      requestId: interrupted.requestId,
    }
    // 新一轮请求需要新的 turn 号，否则「每轮至多发一次」会把重试当成旧轮次。
    dispatch({ type: "retry-interrupted", prompt: interrupted.text, requestId: interrupted.requestId })
  }, [interrupted, historyBusy, providerLoading, state.status, state.conversationId, resolvedClient, profileId, mockMode])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isDrafting || historyBusy || providerLoading || inputTooLong || !input.trim()) return
    submitPrompt(input)
    setInput("")
  }

  /**
   * 拒绝被点击的那张卡片。
   *
   * `proposalId` 一律来自被点击的卡片：连续生成多份 pending 提案时，
   * 旧卡片的拒绝绝不能落到最新提案上（那会拒错提案，也会串改最新轨迹）。
   */
  const handleReject = async (proposalId: string) => {
    if (busy) return
    const record = rejectableProposalOf(state, proposalId)
    if (!record) return
    history.invalidate()
    // 预览草稿没有服务端提案可拒绝，也不该走写入路径：直接推进本地状态。
    if (record.digestPreview || !resolvedClient) {
      dispatch({ type: "reject", proposalId })
      return
    }
    setBusy(true)
    try {
      // 拒绝同样携带 UI 显示的那份 digest：服务端据此核对，且不写任何设置。
      await resolvedClient.agentSettingsProposalReject({
        proposalId: record.id,
        expectedDigest: record.digest,
      })
      dispatch({ type: "reject", proposalId })
    } catch (error) {
      // 拒绝失败不是"应用失败"：服务端提案仍是 pending，本轮没有写入任何设置，
      // 因此卡片保持待批准并可重试（见 reject-failed 的 reducer 分支）。
      const message = describeIpcError(error, "拒绝失败，请重试。")
      const kind = classifyProposalFailure(error)
      if (kind === "failed") {
        dispatch({ type: "reject-failed", proposalId, message })
      } else {
        dispatch({ type: "apply-blocked", proposalId, kind, message })
      }
    } finally {
      setBusy(false)
    }
  }

  /** 批准被点击的那张卡片；同样只认卡片自己的 proposalId 与 digest。 */
  const handleApprove = async (proposalId: string) => {
    if (busy) return
    const record = pendingProposalOf(state, proposalId)
    if (!record) return
    history.invalidate()
    setBusy(true)
    try {
      // 双重防护：即使客户端在提案生成后不可用，也以记录来源标记为准。
      // 本地预览草稿永远只产生预览回执，绝不进入任何写入路径。
      const fromPreview = record.digestPreview
      if (fromPreview || !resolvedClient) {
        if (fromPreview) {
          dispatch({
            type: "apply-applied",
            proposalId,
            receipt: {
              revision: "local-preview",
              appliedAt: formatNow(),
              changedCount: record.changes.length,
              preview: true,
              receiptId: null,
              digest: null,
            },
          })
        } else {
          // 应用层提案已经生成，但客户端已不可用：既不能写入，也不能伪造成预览回执。
          dispatch({
            type: "apply-blocked",
            proposalId,
            kind: "failed",
            message: "应用层不可用，未确认写入结果。",
          })
        }
        return
      }

      // 唯一写入口：只提交提案 ID 与 UI 显示的那份 canonical digest。
      // 一次性审批令牌由 Rust 内部生成并消费，前端既不持有也不传递它。
      const result = await resolvedClient.agentSettingsProposalApprove({
        proposalId: record.id,
        expectedDigest: record.digest,
      })
      dispatch({
        type: "apply-applied",
        proposalId,
        receipt: {
          revision: result.receipt.appliedRevision ?? "unchanged",
          appliedAt: result.receipt.appliedAt,
          changedCount: result.receipt.changes.length,
          // Mock 客户端不写真实设置：回执必须带「Mock/预览」标注。
          preview: mockMode,
          receiptId: result.receipt.receiptId,
          digest: result.receipt.proposalDigest,
        },
      })
      // 只有真实写入才要求外层回源；Mock/本地预览没有写任何设置，回执的
      // before/after 也不能作为持久化事实。回源参数只有分区名。
      if (!mockMode && result.receipt.changed) {
        onSettingsApplied?.(appliedSettingsSections(result))
      }
    } catch (error) {
      // 已知 code 一律是服务端已确定的零写入结论；只有归不到任何 code 才是未确认写入。
      const message = describeIpcError(error, "应用失败，未确认写入结果。")
      dispatch({
        type: "apply-blocked",
        proposalId,
        kind: classifyProposalFailure(error),
        message,
      })
    } finally {
      setBusy(false)
    }
  }

  // rail 是竖向分区导航：上下为主方向，左右保留为兼容方向。
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const forward = event.key === "ArrowDown" || event.key === "ArrowRight"
    const backward = event.key === "ArrowUp" || event.key === "ArrowLeft"
    if (!forward && !backward) return
    event.preventDefault()
    const currentIndex = VIEW_TABS.findIndex((tab) => tab.id === view)
    const offset = forward ? 1 : -1
    const next = VIEW_TABS[(currentIndex + offset + VIEW_TABS.length) % VIEW_TABS.length]
    setView(next.id)
    tabButtonRefs.current[next.id]?.focus()
  }

  // 执行轨迹属于**当前选中的会话**：会话 id 就是 Agent session id，因此换会话即换轨迹。
  // 读取失败不伪造节点：轨迹面板仍展示本轮的推导结果，并额外说明读取失败。
  const [traceEvents, setTraceEvents] = useState<AgentTraceEventDto[] | null>(null)
  const [traceError, setTraceError] = useState<string | null>(null)
  const traceSessionRef = useRef<string | null>(null)
  const traceReader = resolvedClient?.agentTraceGet
  useEffect(() => {
    if (!open || view !== "trace" || typeof traceReader !== "function" || !resolvedClient) return
    const sessionId = state.conversationId
    traceSessionRef.current = sessionId
    let cancelled = false
    setTraceEvents(null)
    setTraceError(null)
    void resolvedClient
      .agentTraceGet?.({ sessionId, scope: "workbench" })
      .then((result) => {
        if (cancelled || traceSessionRef.current !== sessionId) return
        setTraceEvents(result.events.filter((event) => event.sessionId === sessionId))
        setTraceError(null)
      })
      .catch((error: unknown) => {
        if (cancelled || traceSessionRef.current !== sessionId) return
        setTraceEvents(null)
        setTraceError(describeIpcError(error, "执行轨迹读取失败。"))
      })
    return () => {
      cancelled = true
    }
  }, [open, view, state.conversationId, state.turn, state.status, state.proposals, busy, traceReader, resolvedClient])

  if (!open) return null

  const renderProposalAttachment = (proposalId: string) => {
    const record = state.proposals.find((proposal) => proposal.id === proposalId)
    if (!record) return null
    return (
      <ProposalAttachment
        record={record}
        busy={busy}
        onViewTrace={() => setView("trace")}
        onReject={handleReject}
        onApprove={handleApprove}
      />
    )
  }

  const isFreshEmbedded = embedded
    && state.messages.length === 1
    && state.messages[0]?.id === "seed-greeting"
    && state.status === "idle"

  const providerPillLabel = mockMode
    ? "交互预览"
    : previewMode
      ? "本地预览"
      : providerLoading
        ? "正在读取 AI 服务…"
        : providerSummary
          ? providerSummary
          : profileId
            ? "已选择 AI 服务"
            : "未选择 AI 服务"

  const providerPillTone: "ready" | "warning" | "neutral" = mockMode || previewMode
    ? "neutral"
    : providerLoading || !profileId || providerReady === false
      ? "warning"
      : "ready"

  const messagesPane = (
    <div ref={messagesRef} onScroll={(event) => { const element = event.currentTarget; followLatestRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80 }} className={cn("settings-scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6", embedded ? "haven-ai-workbench__messages space-y-6" : "space-y-3")}>
      {state.messages.map((message) => {
        if (embedded) {
          if (message.role === "user") {
            return (
              <div key={message.id} className="flex justify-end">
                <p className="haven-ai-workbench__user-msg">{message.text}</p>
              </div>
            )
          }
          return (
            <div key={message.id} className="haven-ai-workbench__assistant-block space-y-3">
              <div className="haven-ai-workbench__assistant-byline">
                <Sparkles className="h-[13px] w-[13px]" strokeWidth={1.9} aria-hidden="true" />
                <span>栖伴</span>
              </div>
              <p className={message.tone === "warning" ? "haven-ai-workbench__assistant-warning" : "haven-ai-workbench__assistant-copy"}>
                {message.text}
              </p>
              {message.proposalId ? renderProposalAttachment(message.proposalId) : null}
            </div>
          )
        }
        return (
          <div key={message.id} className={cn("flex", message.role === "user" ? "justify-end" : "justify-start")}>
            <div className={cn("max-w-[86%] space-y-[8px]", message.role === "user" && "flex flex-col items-end")}>
              <p
                className={cn(
                  "rounded-2xl px-[16px] py-2.5 text-[13px] leading-6 whitespace-pre-wrap",
                  message.role === "user"
                    ? "bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)]"
                    : message.tone === "warning"
                      ? "border border-[#f0b429]/35 bg-[#fff8e5] text-[#7a5a1a] dark:bg-[#3a2f12] dark:text-[#f0b429]"
                      : "border border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] text-[var(--haven-settings-foreground)] dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-card)] dark:text-[var(--haven-settings-foreground)]",
                )}
              >
                {message.text}
              </p>
              {message.proposalId ? renderProposalAttachment(message.proposalId) : null}
            </div>
          </div>
        )
      })}
      {isDrafting && (
        <p className="flex items-center gap-[8px] text-[12px] text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]" role="status">
          <Loader2 className="h-[14px] w-[14px] animate-spin" strokeWidth={2.2} />
          正在读取本机设置并生成提案…
        </p>
      )}
      {interrupted && (
        <div role="status" className="rounded-2xl border border-[#f0b429]/35 bg-[#fff8e5] px-[16px] py-3 text-[12px] leading-5 text-[#7a5a1a] dark:bg-[#3a2f12] dark:text-[#f0b429]">
          <p>上一轮生成没有完成：只保存了你的消息，助手回复没有写回。</p>
          {interrupted.redacted ? <p className="mt-1.5">这条消息中的敏感内容已隐藏，请在下方重新描述后发送。</p> : <button
            type="button"
            onClick={retryInterrupted}
            disabled={isDrafting || historyBusy || providerLoading}
            className="mt-1.5 font-semibold underline underline-offset-2 disabled:opacity-50"
          >
            重试这一轮
          </button>}
        </div>
      )}
    </div>
  )

  const renderEmbeddedComposer = (hero: boolean) => {
    const providerStatusPill = onOpenSettings ? (
      <button
        type="button"
        onClick={onOpenSettings}
        className="haven-ai-workbench__provider-pill"
        title="打开 AI 设置"
      >
        <span className="haven-ai-workbench__provider-dot" data-tone={providerPillTone} aria-hidden="true" />
        <span>{providerPillLabel}</span>
      </button>
    ) : (
      <span className="haven-ai-workbench__provider-pill">
        <span className="haven-ai-workbench__provider-dot" data-tone={providerPillTone} aria-hidden="true" />
        <span>{providerPillLabel}</span>
      </span>
    )

    const saveStatusText = persisted
      ? conversations.save.status === "saving"
        ? mockMode ? "正在更新预览会话…" : "正在保存到本机…"
        : conversations.save.status === "saved"
          ? mockMode ? "已保留在当前预览中，刷新后清空" : "已保存在本机"
          : conversations.save.status === "error"
            ? "本次对话没有保存到本机"
            : ""
      : ""

    const modeFootText = mockMode
      ? "交互预览 · 使用演示数据，不调用真实模型，也不写入本机设置。"
      : previewMode
        ? "本地预览 · 提交只在本机推进界面状态，不发起网络请求，也不写入设置。"
        : persisted
          ? "Enter 发送 · Shift+Enter 换行 · 设置改动需经你逐项批准"
          : "Enter 发送 · Shift+Enter 换行 · 写入前仍需要你逐项确认"

    return (
      <form
        onSubmit={handleSubmit}
        className={cn("shrink-0 haven-ai-workbench__composer", hero && "haven-ai-workbench__composer--hero")}
      >
        <div className="haven-ai-workbench__composer-box">
          <label htmlFor={inputId} className="sr-only">
            描述你想要的设置改动
          </label>
          <textarea
            id={inputId}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={providerLoading
              ? "正在读取 AI 服务配置…"
              : hero
                ? "描述你想调整的排版，例如：长篇小说字号大一点、行距更舒展…"
                : "继续描述你想微调的阅读体验…"}
            disabled={isDrafting || historyBusy || providerLoading}
            rows={hero ? 3 : 2}
            maxLength={MAX_USER_INTENT_CHARS * 2}
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <div className="haven-ai-workbench__composer-bar">
            <div className="haven-ai-workbench__composer-meta">
              {providerStatusPill}
              {saveStatusText && (
                <span aria-live="polite" className="text-[11px] text-[var(--haven-settings-muted)]">
                  {saveStatusText}
                </span>
              )}
            </div>
            <button
              type="submit"
              aria-label="发送"
              disabled={isDrafting || historyBusy || providerLoading || input.trim().length === 0 || inputTooLong}
              className="haven-ai-workbench__composer-send"
            >
              {hero ? (
                <>
                  生成提案
                  <ArrowUpRight className="h-[14px] w-[14px]" strokeWidth={2.2} aria-hidden="true" />
                </>
              ) : (
                <>
                  <ArrowUp className="h-[14px] w-[14px]" strokeWidth={2.3} aria-hidden="true" />
                  生成提案
                </>
              )}
            </button>
          </div>
        </div>
        <div className="haven-ai-workbench__composer-foot">
          <span>{modeFootText}</span>
          <span
            aria-live="polite"
            className={cn(
              "haven-ai-workbench__composer-foot-right",
              inputTooLong && "font-semibold text-[var(--haven-settings-danger)]",
            )}
          >
            {inputTooLong ? `最多 ${MAX_USER_INTENT_CHARS} 个字符` : `${inputLength} / ${MAX_USER_INTENT_CHARS}`}
          </span>
        </div>
      </form>
    )
  }

  const composer = (
    <form
      onSubmit={handleSubmit}
      className="shrink-0 border-t border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] px-5 py-[16px] sm:px-6"
    >
      <div className="flex flex-wrap gap-[8px] pb-3">
        {QUICK_ACTIONS.map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={isDrafting || historyBusy || providerLoading}
            onClick={() => submitPrompt(action.prompt)}
            className="rounded-full border border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] px-3 py-1.5 text-[12px] font-medium text-[var(--haven-settings-foreground)] transition-colors hover:border-[var(--haven-settings-primary)]/40 hover:text-[var(--haven-settings-primary)] disabled:cursor-not-allowed disabled:opacity-50 dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-card)] dark:text-[var(--haven-settings-foreground)]"
          >
            {action.label}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-[8px] rounded-2xl border border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)] px-3 py-[8px] focus-within:border-[var(--haven-settings-primary)]/45 focus-within:ring-4 focus-within:ring-[var(--haven-settings-primary)]/10 dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-card)]">
        <label htmlFor={inputId} className="sr-only">
          描述你想要的设置改动
        </label>
        <textarea
          id={inputId}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder={providerLoading ? "正在读取 AI 服务配置…" : "描述你想要的设置改动，例如：优化阅读"}
          disabled={isDrafting || historyBusy || providerLoading}
          rows={1}
          maxLength={MAX_USER_INTENT_CHARS * 2}
          autoComplete="off"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
          className="min-w-0 flex-1 resize-none bg-transparent text-[13px] leading-6 text-[var(--haven-settings-foreground)] outline-none placeholder:text-[var(--haven-settings-muted-strong)] disabled:cursor-not-allowed"
        />
        <button
          type="submit"
          aria-label="发送"
          disabled={isDrafting || historyBusy || providerLoading || input.trim().length === 0 || inputTooLong}
          className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)] transition-colors hover:bg-[var(--haven-settings-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Send className="h-[15px] w-[15px]" strokeWidth={2} />
        </button>
      </div>
      <p aria-live="polite" className={cn("mt-1 text-right text-[11px]", inputTooLong ? "text-[var(--haven-settings-danger)]" : "text-[var(--haven-settings-muted-strong)]")}>
        {inputTooLong ? `最多 ${MAX_USER_INTENT_CHARS} 个字符` : `${inputLength} / ${MAX_USER_INTENT_CHARS}`}
      </p>
      <p className="mt-[8px] text-[11px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
        {mockMode
          ? "交互预览 · 使用演示数据，不调用真实模型，也不写入本机设置。"
          : previewMode
          ? "本地预览 · 提交只在本机推进界面状态，不发起网络请求，也不写入设置。"
          : persisted
          ? "对话与提案都会保存在本机；设置改动仍需要你逐项批准。"
          : "批准后会通过设置应用层写入，写入前仍需要你逐项确认。"}
      </p>
      {/* 保存状态必须可见：用户要能分辨"这条对话已经落在本机"与"还在写"。 */}
      {persisted && (
        <p aria-live="polite" className="mt-1 text-[11px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
          {conversations.save.status === "saving"
            ? mockMode ? "正在更新预览会话…" : "正在保存到本机…"
            : conversations.save.status === "saved"
            ? mockMode ? "已保留在当前预览中，刷新后清空" : "已保存在本机"
            : conversations.save.status === "error"
            ? "本次对话没有保存到本机"
            : ""}
        </p>
      )}
    </form>
  )

  // 执行轨迹属于**当前选中的会话**：会话 id 就是 Agent session id，因此换会话即换轨迹。
  // 读取失败不伪造节点：轨迹面板仍展示本轮的推导结果，并额外说明读取失败。
  const traceInspector = (
    <TraceInspector
      steps={buildTraceSteps(state)}
      statuses={traceNodeStatuses(state)}
      running={isDrafting}
      conversationId={state.conversationId}
      recordedEvents={traceSessionRef.current === state.conversationId ? traceEvents : null}
      backendTraceAvailable={typeof traceReader === "function"}
      readError={traceError}
    />
  )

  const activeConversationTitle = conversationTitle(state.messages)
  const selectedProposal = selectedProposalId === null
    ? null
    : state.proposals.find((proposal) => proposal.id === selectedProposalId) ?? null

  /**
   * 打开一条本机会话。
   *
   * 先确认它属于**最新一次**读取（`isCurrent`），再切换；读取失败时保留当前会话并
   * 显示错误，而不是把界面清空成"新会话"。
   */
  const openConversation = async (conversationId: string) => {
    if (isDrafting || busy) return
    if (historyWriteBlocked && conversationId !== state.conversationId) return
    const originId = stateRef.current.conversationId
    const originInput = inputRef.current
    const originMessages = stateRef.current.messages
    try {
      const { token, conversation } = await loadConversation(conversationId)
      if (!isCurrentLoad(token) || stateRef.current.conversationId !== originId || inputRef.current !== originInput || stateRef.current.messages !== originMessages) return
      if (conversation === null) {
        // 已被删除；当前展示态不再有可重试保存的归属。
        conversations.dismissSaveError()
        dispatch({ type: "reset" })
        loadStartedRef.current = null
        return
      }
      loadStartedRef.current = conversationId
      savedSignatureRef.current = JSON.stringify(payloadFromConversation(conversation))
      conversations.dismissSaveError()
      dispatch({
        type: "restore-snapshot",
        conversationId: conversation.conversationId,
        messages: restoredMessages(conversation) as AiAssistantMessage[],
        pendingRequestId: conversation.pendingRequestId,
      })
      setInput("")
      setSelectedProposalId(null)
      setView("conversation")
    } catch {
      // loadError 已由 hook 记录并显示；当前会话保持不变。
    }
  }

  const startNewConversation = (discardUnsaved = false) => {
    if (isDrafting || busy || (historyWriteBlocked && !discardUnsaved)) return
    if (!persisted && state.messages.some((message) => message.role === "user")) {
      // 没有持久化通道时，快照只在这个工作台实例里保留（文案也如实这么说）。
      setConversationHistory((items) => [
        state,
        ...items.filter((item) => item.conversationId !== state.conversationId),
      ])
    }
    dispatch({ type: "reset" })
    loadStartedRef.current = null
    conversations.dismissSaveError()
    setInput("")
    setSelectedProposalId(null)
    setView("conversation")
  }

  const deleteConversation = async (conversationId: string) => {
    if (busy || isDrafting) return
    const generation = historyChannelRef.current
    setHistoryBusy(true)
    try {
      const applied = await conversations.remove(conversationId)
      if (!applied || generation !== historyChannelRef.current) return
      if (conversationId === state.conversationId) {
        conversations.dismissSaveError()
        dispatch({ type: "reset" })
        loadStartedRef.current = null
        setSelectedProposalId(null)
      }
    } catch {
      // 删除失败已由 hook 写入列表错误条；当前会话保持不变（它还在本机）。
    } finally {
      if (generation === historyChannelRef.current) setHistoryBusy(false)
    }
  }

  const clearConversations = async () => {
    if (busy || isDrafting) return
    const generation = historyChannelRef.current
    setHistoryBusy(true)
    try {
      const applied = await conversations.clearAll()
      if (!applied || generation !== historyChannelRef.current) return
      conversations.dismissSaveError()
      setConfirmClear(false)
      dispatch({ type: "reset" })
      loadStartedRef.current = null
      setSelectedProposalId(null)
    } catch {
      // 同上：错误由 hook 记录并展示，不清空界面以免谎报"已清除"。
    } finally {
      if (generation === historyChannelRef.current) setHistoryBusy(false)
    }
  }

  const historyPane = (
    <>
      {persisted ? (
        <section aria-label="本机会话历史" className="mb-4 space-y-2">
          {mockMode && <p className="text-xs leading-5 text-[var(--haven-settings-muted-strong)]">预览会话仅保留在当前页面内存中，刷新后清空。桌面版通过本机数据库保存。</p>}
          <p className="text-xs leading-5 text-[var(--haven-settings-muted-strong)]">最多保存 50 个会话，每个会话最多 200 条消息。达到上限后，可删除旧会话或开启新会话继续。</p>
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="text-[var(--haven-settings-muted-strong)]">{mockMode ? "当前预览的会话" : "本机保存的会话"}</span>
            <div className="flex items-center gap-3">
              <button type="button" disabled={busy || conversations.list.status === "loading"} onClick={() => void conversations.reloadList()} className="font-semibold text-[var(--haven-settings-primary)] disabled:opacity-50">重新读取会话</button>
              {conversations.list.summaries.length > 0 && (
                <button type="button" disabled={busy || isDrafting} onClick={() => setConfirmClear(true)} className="font-semibold text-[var(--haven-settings-danger)] disabled:opacity-50">清除全部会话</button>
              )}
            </div>
          </div>
          {confirmClear && <div role="alert" className="rounded-xl border border-[var(--haven-settings-border)] p-3 text-xs leading-5">
            <p>将删除当前全部已保存会话及消息，无法恢复。独立的提案与执行审计记录会保留。</p>
            <div className="mt-2 flex flex-wrap gap-4"><button type="button" disabled={busy || isDrafting} onClick={() => void clearConversations()} className="min-h-9 font-semibold text-[var(--haven-settings-danger)]">确认清除全部会话</button><button type="button" disabled={busy} onClick={() => setConfirmClear(false)} className="min-h-9">取消</button></div>
          </div>}
          {conversations.list.status === "loading" && <p role="status" className="text-xs">正在读取本机会话…</p>}
          {conversations.list.error && <p role="alert" className="text-xs text-[var(--haven-settings-danger)]">{conversations.list.error}</p>}
          {conversations.list.status === "ready" && conversations.list.summaries.length === 0 && (
            <p className="text-xs text-[var(--haven-settings-muted-strong)]">还没有保存过会话。发送第一条消息后会自动保存在本机。</p>
          )}
          {conversations.list.summaries.map((summary) => (
            <div key={summary.conversationId} className="flex items-center gap-2 rounded-xl border border-[var(--haven-settings-border)] px-3 py-2">
              <button
                type="button"
                disabled={isDrafting || busy || historyWriteBlocked}
                aria-current={summary.conversationId === state.conversationId ? "true" : undefined}
                onClick={() => void openConversation(summary.conversationId)}
                className="min-w-0 flex-1 text-left text-xs disabled:opacity-50"
              >
                <span className="block truncate font-medium text-[var(--haven-settings-foreground)]">{summary.title}</span>
                <span className="mt-0.5 block truncate text-[11px] text-[var(--haven-settings-muted-strong)]">
                  {`${summary.messageCount} 条消息${summary.lastMessagePreview ? ` · ${summary.lastMessagePreview}` : ""}`}
                </span>
              </button>
              <button
                type="button"
                aria-label={`删除会话：${summary.title}`}
                disabled={busy || isDrafting}
                onClick={() => void deleteConversation(summary.conversationId)}
                className="shrink-0 text-[11px] font-semibold text-[var(--haven-settings-danger)] disabled:opacity-50"
              >
                删除
              </button>
            </div>
          ))}
        </section>
      ) : conversationHistory.length > 0 && <section aria-label="当前工作台会话历史" className="mb-4 space-y-2">
        <p className="text-xs text-[var(--haven-settings-muted-strong)]">当前工作台会话（仅本次打开期间保留）</p>
        {conversationHistory.filter((snapshot) => snapshot.conversationId !== state.conversationId).map((snapshot) => <button
          key={snapshot.conversationId}
          type="button"
          disabled={isDrafting || busy}
          className="block text-left text-xs text-[var(--haven-settings-primary)] disabled:opacity-50"
          onClick={() => {
            dispatch({ type: "restore-conversation", snapshot })
            setInput("")
            setView("conversation")
          }}
        >{snapshot.messages.find((message) => message.role === "user")?.text.slice(0, 42) ?? "新会话"}</button>)}
      </section>}
      {history.available && <div className="mb-3 flex items-center justify-between gap-3 text-xs">
        <span>本机保存的全局阅读提案</span>
        <button type="button" disabled={history.loading || busy} onClick={() => void history.reload()} className="font-semibold text-[var(--haven-settings-primary)] disabled:opacity-50">重新读取提案</button>
      </div>}
      {history.loading && <p role="status" className="mb-3 text-xs">正在读取提案历史…</p>}
      {history.error && <p role="alert" className="mb-3 text-xs text-[var(--haven-settings-danger)]">{history.error}</p>}
      {(state.proposals.length > 0 || (!history.loading && !history.error)) && <ProposalHistory
        proposals={state.proposals}
        selectedProposalId={selectedProposalId}
        onSelect={setSelectedProposalId}
      />}
      {history.nextCursor && !history.error && <button type="button" disabled={history.loading || busy} onClick={() => void history.loadMore()} className="mt-3 text-xs font-semibold text-[var(--haven-settings-primary)] disabled:opacity-50">加载更多提案</button>}
      {selectedProposal && <div className="mt-[16px]" aria-label="提案详情">{renderProposalAttachment(selectedProposal.id)}</div>}
    </>
  )

  if (embedded) {
    const popoverSessions = persisted ? conversations.list.summaries : []
    const fallbackSessions = !persisted
      ? conversationHistory.filter((snapshot) => snapshot.conversationId !== state.conversationId)
      : []

    return (
      <section
        aria-labelledby={titleId}
        className="haven-ai-workbench"
      >
        <h2 id={titleId} className="sr-only">AI 工作台</h2>
        <header className="haven-ai-workbench__toolbar">
          <div className="haven-ai-workbench__toolbar-left">
            {view !== "conversation" ? (
              <button
                type="button"
                onClick={() => setView("conversation")}
                className="haven-ai-workbench__back-btn"
              >
                <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                返回对话
              </button>
            ) : (
              <>
                <div className="haven-ai-workbench__session-picker-wrap" ref={historyPopoverRef}>
                  <button
                    type="button"
                    aria-expanded={historyPopoverOpen}
                    aria-haspopup="dialog"
                    onClick={() => setHistoryPopoverOpen((current) => !current)}
                    className="haven-ai-workbench__session-trigger"
                  >
                    <span>{isFreshEmbedded ? "历史会话" : activeConversationTitle}</span>
                    <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
                  </button>
                  {historyPopoverOpen && (
                    <div
                      role="region"
                      aria-label="近期会话列表"
                      className="haven-ai-workbench__popover"
                    >
                      <div className="haven-ai-workbench__popover-header">
                        <span>{mockMode ? "当前预览会话" : persisted ? "本机会话" : "当前工作台会话"}</span>
                        <small>{persisted ? `${popoverSessions.length} 条` : `${fallbackSessions.length} 条`}</small>
                      </div>
                      <div className="haven-ai-workbench__popover-list">
                        {persisted ? (
                          popoverSessions.length > 0 ? popoverSessions.map((summary) => (
                            <div
                              key={summary.conversationId}
                              data-active={summary.conversationId === state.conversationId}
                              className="haven-ai-workbench__popover-row"
                            >
                              <button
                                type="button"
                                disabled={isDrafting || busy || historyWriteBlocked}
                                onClick={() => {
                                  setHistoryPopoverOpen(false)
                                  void openConversation(summary.conversationId)
                                }}
                                className="haven-ai-workbench__popover-select disabled:opacity-50"
                              >
                                <strong>{summary.title}</strong>
                                <span>{`${summary.messageCount} 条消息${summary.lastMessagePreview ? ` · ${summary.lastMessagePreview}` : ""}`}</span>
                              </button>
                              <button
                                type="button"
                                aria-label={`移除会话：${summary.title}`}
                                disabled={busy || isDrafting}
                                onClick={() => void deleteConversation(summary.conversationId)}
                                className="haven-ai-workbench__popover-delete disabled:opacity-40"
                              >
                                删除
                              </button>
                            </div>
                          )) : (
                            <p className="haven-ai-workbench__popover-empty">
                              还没有保存过会话。发送第一条消息后会自动保存在本机。
                            </p>
                          )
                        ) : fallbackSessions.length > 0 ? (
                          fallbackSessions.map((snapshot) => (
                            <div key={snapshot.conversationId} className="haven-ai-workbench__popover-row">
                              <button
                                type="button"
                                disabled={isDrafting || busy}
                                onClick={() => {
                                  setHistoryPopoverOpen(false)
                                  dispatch({ type: "restore-conversation", snapshot })
                                  setInput("")
                                  setView("conversation")
                                }}
                                className="haven-ai-workbench__popover-select disabled:opacity-50"
                              >
                                <strong>{snapshot.messages.find((message) => message.role === "user")?.text.slice(0, 36) ?? "新会话"}</strong>
                                <span>仅本次打开期间保留</span>
                              </button>
                            </div>
                          ))
                        ) : (
                          <p className="haven-ai-workbench__popover-empty">
                            暂无历史会话。发送消息后可在这里随时切换。
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="新会话"
                  title={isDrafting || busy ? "当前操作完成后才能新建会话" : "新会话"}
                  disabled={isDrafting || busy || historyWriteBlocked}
                  onClick={() => startNewConversation()}
                  className="haven-ai-workbench__new-btn"
                >
                  <Plus size={15} strokeWidth={2} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
          <div className="haven-ai-workbench__actions">
            {view !== "conversation" && (
              <button
                type="button"
                aria-label="新会话"
                title={isDrafting || busy ? "当前操作完成后才能新建会话" : "新会话"}
                disabled={isDrafting || busy || historyWriteBlocked}
                onClick={() => startNewConversation()}
              >
                <Plus size={15} strokeWidth={1.9} aria-hidden="true" /><span>新会话</span>
              </button>
            )}
            <button
              type="button"
              aria-label="提案历史"
              aria-pressed={view === "proposals"}
              onClick={() => setView((current) => current === "proposals" ? "conversation" : "proposals")}
            >
              <Clock3 size={15} strokeWidth={1.9} aria-hidden="true" /><span>提案</span>
            </button>
            <button
              type="button"
              aria-label="执行记录"
              aria-pressed={view === "trace"}
              onClick={() => setView((current) => current === "trace" ? "conversation" : "trace")}
            >
              <Activity size={15} strokeWidth={1.9} aria-hidden="true" /><span>轨迹</span>
            </button>
            <button
              type="button"
              aria-label="AI 设置"
              disabled={!onOpenSettings}
              onClick={() => onOpenSettings?.()}
            >
              <Settings2 size={15} strokeWidth={1.9} aria-hidden="true" /><span>AI 设置</span>
            </button>
          </div>
        </header>

        {issue && (
          <div role="alert" aria-label={issue.title} className={cn(
            "mx-auto mb-3 flex w-full max-w-[720px] shrink-0 items-start gap-2.5 rounded-2xl border px-4 py-3 text-[12px] leading-5",
            issue.tone === "danger" ? "border-[#ff3b30]/25 bg-[#fdecea] text-[#a3231a] dark:border-[#ff453a]/30 dark:bg-[#3a1a18] dark:text-[#ff8a80]" : "border-[#f0b429]/30 bg-[#fff8e5] text-[#7a5a1a] dark:border-[#f0b429]/30 dark:bg-[#3a2f12] dark:text-[#f0b429]",
          )}>
            {issue.tone === "danger"
              ? <CircleX className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />
              : <TriangleAlert className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />}
            <p className="min-w-0">
              <span className="font-semibold">{issue.title}</span>
              <span className="mt-0.5 block">{issue.message}</span>
              <span className="mt-0.5 block">{issue.detail}</span>
            </p>
          </div>
        )}

        {historyNotice && (
          <div role="alert" aria-label={historyNotice.title} className={cn(
            "mx-auto mb-3 flex w-full max-w-[720px] shrink-0 items-start gap-2.5 rounded-2xl border px-4 py-3 text-[12px] leading-5",
            historyNotice.tone === "danger" ? "border-[#ff3b30]/25 bg-[#fdecea] text-[#a3231a] dark:border-[#ff453a]/30 dark:bg-[#3a1a18] dark:text-[#ff8a80]" : "border-[#f0b429]/30 bg-[#fff8e5] text-[#7a5a1a] dark:border-[#f0b429]/30 dark:bg-[#3a2f12] dark:text-[#f0b429]",
          )}>
            {historyNotice.tone === "danger"
              ? <CircleX className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />
              : <TriangleAlert className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />}
            <p className="min-w-0">
              <span className="font-semibold">{historyNotice.title}</span>
              <span className="mt-0.5 block">{historyNotice.message}</span>
              {conversations.save.status === "error" && <span className="mt-1 block">请先处理未保存内容，再新建或切换会话。</span>}
              {conversations.save.conflict && <button type="button" className="mt-2 font-semibold underline" onClick={() => void openConversation(state.conversationId)}>重新读取已保存版本（放弃当前未保存内容）</button>}
              {conversations.save.status === "error" && !conversations.save.conflict && <button type="button" className="mt-2 font-semibold underline" onClick={() => { savingSignatureRef.current = null; setSaveRetry((value) => value + 1) }}>重试保存当前会话</button>}
              {conversations.save.status === "error" && <button type="button" className="mt-2 ml-4 font-semibold underline" onClick={() => startNewConversation(true)}>放弃未保存内容并新建会话</button>}
            </p>
          </div>
        )}

        {view === "conversation" && (
          <div className={cn(
            "flex min-h-0 flex-1 flex-col",
            isFreshEmbedded && "haven-ai-workbench__welcome-stage settings-scrollbar-hidden",
          )}>
            {isFreshEmbedded ? (
              <div className="haven-ai-workbench__welcome-hero">
                <p className="haven-ai-workbench__welcome-kicker">HAVEN COPILOT · 栖伴</p>
                <h3>想怎么调整今天的阅读体验？</h3>
                <p>读取本机阅读设置并整理可审查提案，每次改动均由你确认后应用。</p>
              </div>
            ) : (
              messagesPane
            )}

            {renderEmbeddedComposer(isFreshEmbedded)}

            {isFreshEmbedded && (
              <div className="haven-ai-workbench__starters" aria-label="对话快捷操作">
                {WELCOME_STARTERS.map((starter) => (
                  <button
                    key={starter.id}
                    type="button"
                    aria-label={starter.ariaLabel}
                    disabled={isDrafting || historyBusy || providerLoading}
                    onClick={() => submitPrompt(starter.prompt)}
                    className="haven-ai-workbench__starter-card"
                  >
                    <strong>{starter.title}</strong>
                    <span>{starter.description}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {view === "trace" && (
          <div role="tabpanel" aria-label="执行记录" className="settings-scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-2 py-4 sm:px-4">
            <div className="mx-auto w-full max-w-[740px]">{traceInspector}</div>
          </div>
        )}

        {view === "proposals" && (
          <div role="tabpanel" aria-label="提案历史" className="settings-scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-2 py-4 sm:px-4">
            <div className="mx-auto w-full max-w-[740px]">
              {historyPane}
            </div>
          </div>
        )}
      </section>
    )
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[130] flex items-stretch justify-center bg-black/35 backdrop-blur-[2px] sm:items-center sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onOpenChange(false)
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="flex h-full w-full max-w-[1040px] flex-col overflow-hidden border border-[var(--haven-settings-border)] bg-[#f5f5f7] text-[var(--haven-settings-foreground)] shadow-[0_30px_80px_rgba(0,0,0,0.28)] outline-none dark:border-[var(--haven-settings-border)] dark:bg-[#1c1c1e] dark:text-[var(--haven-settings-foreground)] sm:h-[min(780px,calc(100dvh-48px))] sm:rounded-[24px]"
      >
        <header className="flex shrink-0 items-start gap-3 border-b border-[var(--haven-settings-border)] px-5 py-[16px] dark:border-[var(--haven-settings-border)] sm:px-6">
          <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-xl bg-[var(--haven-settings-primary-12)] text-[var(--haven-settings-primary)]">
            <Sparkles className="h-[18px] w-[18px]" strokeWidth={1.9} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[16px] font-semibold tracking-[-0.02em]">
              栖伴
            </h2>
            <p className="mt-0.5 text-[12px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
              {previewMode
                ? "Haven 智能体 · 本地预览：尚未接入完整应用层，批准只会生成预览回执，不会写入任何设置。"
                : "Haven 智能体 · 读取本机设置快照后给出提案，写入前需要你逐项批准。"}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭栖伴"
            onClick={() => onOpenChange(false)}
            className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full text-[var(--haven-settings-muted-strong)] transition-colors hover:bg-black/[0.05] hover:text-[var(--haven-settings-foreground)] dark:text-[var(--haven-settings-muted-strong)] dark:hover:bg-[var(--haven-settings-card)]/[0.08] dark:hover:text-[var(--haven-settings-foreground)]"
          >
            <X className="h-[17px] w-[17px]" strokeWidth={2} />
          </button>
        </header>

        {issue && (
          <div
            role="alert"
            aria-label={issue.title}
            className={cn(
              "flex shrink-0 items-start gap-2.5 border-b px-5 py-3 text-[12px] leading-5 sm:px-6",
              issue.tone === "danger"
                ? "border-[#ff3b30]/25 bg-[#fdecea] text-[#a3231a] dark:border-[#ff453a]/30 dark:bg-[#3a1a18] dark:text-[#ff8a80]"
                : "border-[#f0b429]/30 bg-[#fff8e5] text-[#7a5a1a] dark:border-[#f0b429]/30 dark:bg-[#3a2f12] dark:text-[#f0b429]",
            )}
          >
            {issue.tone === "danger"
              ? <CircleX className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />
              : <TriangleAlert className="mt-0.5 h-[15px] w-[15px] shrink-0" strokeWidth={2.2} />}
            <p className="min-w-0">
              <span className="font-semibold">{issue.title}</span>
              <span className="mt-0.5 block">{issue.message}</span>
              <span className="mt-0.5 block">{issue.detail}</span>
            </p>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* 竖向分区 rail：桌面固定约 172px 并与右侧内容区分隔，窄屏降级为可横向滚动的分区条。 */}
          <div
            role="tablist"
            aria-label="栖伴分区"
            aria-orientation="vertical"
            onKeyDown={handleTabKeyDown}
            className="settings-scrollbar-hidden flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--haven-settings-border)] px-[16px] py-[8px] dark:border-[var(--haven-settings-border)] sm:w-[172px] sm:flex-col sm:items-stretch sm:overflow-visible sm:border-b-0 sm:border-r sm:px-3 sm:py-[16px]"
          >
            {VIEW_TABS.map((tab) => {
              const isActive = tab.id === view
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    tabButtonRefs.current[tab.id] = node
                  }}
                  type="button"
                  role="tab"
                  id={`${titleId}-tab-${tab.id}`}
                  aria-selected={isActive}
                  aria-controls={`${titleId}-panel-${tab.id}`}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => setView(tab.id)}
                  className={cn(
                    "flex h-[34px] shrink-0 items-center gap-2.5 rounded-xl px-3 text-[13px] font-medium transition-colors sm:w-full",
                    isActive
                      ? "bg-[var(--haven-settings-primary-12)] text-[var(--haven-settings-primary)]"
                      : "text-[var(--haven-settings-muted-strong)] hover:bg-black/[0.04] hover:text-[var(--haven-settings-foreground)] dark:text-[var(--haven-settings-muted-strong)] dark:hover:bg-[var(--haven-settings-card)]/[0.06] dark:hover:text-[var(--haven-settings-foreground)]",
                  )}
                >
                  {tab.icon}
                  {tab.label}
                </button>
              )
            })}
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {view === "conversation" && (
              <div
                role="tabpanel"
                id={`${titleId}-panel-conversation`}
                aria-labelledby={`${titleId}-tab-conversation`}
                className="flex min-h-0 flex-1 flex-col"
              >
                {messagesPane}
                {composer}
              </div>
            )}

            {view === "trace" && (
              <div
                role="tabpanel"
                id={`${titleId}-panel-trace`}
                aria-labelledby={`${titleId}-tab-trace`}
                className="flex min-h-0 flex-1 flex-col lg:flex-row"
              >
                <div className="flex min-h-0 flex-1 flex-col">
                  {messagesPane}
                  {composer}
                </div>
                <aside className="settings-scrollbar-hidden max-h-[46%] shrink-0 overflow-y-auto border-t border-[var(--haven-settings-border)] px-5 py-[16px] dark:border-[var(--haven-settings-border)] lg:max-h-none lg:w-[330px] lg:border-l lg:border-t-0 lg:px-5 lg:py-5">
                  {traceInspector}
                </aside>
              </div>
            )}

            {view === "proposals" && (
              <div
                role="tabpanel"
                id={`${titleId}-panel-proposals`}
                aria-labelledby={`${titleId}-tab-proposals`}
                className="settings-scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6"
              >
                {historyPane}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function ProposalAttachment({
  record,
  busy,
  onViewTrace,
  onReject,
  onApprove,
}: {
  record: AiAssistantProposalRecord
  busy: boolean
  onViewTrace: () => void
  /** 参数是被点击卡片的 proposalId：旧卡片只能操作它自己。 */
  onReject: (proposalId: string) => Promise<void>
  onApprove: (proposalId: string) => Promise<void>
}) {
  const isPending = record.status === "pending"
  const isRejectable = canRejectProposal(record)
  // 卡片结论：pending / rejected 之外的每一类都在服务端确定了"本次没有写入"，
  // 只有 failed 是未确认写入——文案逐字来自 PROPOSAL_STATUS_NOTE。
  const statusNote = PROPOSAL_STATUS_NOTE[record.status]
  return (
    <section
      aria-label="设置提案"
      className="haven-proposal-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="haven-proposal-card__kicker">{`SETTING PROPOSAL · ${record.targetLabel}`}</p>
          <p className="mt-1 text-[16px] font-semibold tracking-[-0.015em] text-[var(--haven-settings-foreground)]">{record.title}</p>
          {(record.mock || record.template || record.digestPreview) && (
            <p
              role="note"
              className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-[#f0b429]/[0.16] px-2.5 py-0.5 text-[11px] font-semibold text-[#925207] dark:text-[#f0b429]"
            >
              {record.digestPreview
                ? "本地预览 · 非真实模型输出"
                : record.mock
                  ? "Mock/预览 · 非真实模型输出"
                  : "固定建议 · 非模型生成"}
            </p>
          )}
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold",
            record.status === "pending"
              ? "bg-[var(--haven-settings-primary-12)] text-[var(--haven-settings-primary)]"
              : record.status === "applied"
                ? "bg-[#34c759]/[0.16] text-[#248a3d] dark:text-[#30d158]"
                : record.status === "rejected"
                  ? "bg-black/[0.05] text-[var(--haven-settings-muted-strong)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-muted-strong)]"
                  : "bg-[#f0b429]/[0.18] text-[#925207] dark:text-[#f0b429]",
          )}
        >
          {PROPOSAL_STATUS_LABEL[record.status]}
        </span>
      </div>

      {record.changes.length === 0 && (
        <p className="mt-3 text-[12px] leading-5 text-[var(--haven-settings-muted-strong)]">{record.summary}</p>
      )}
      <ul className="haven-proposal-card__diff-list">
        {record.changes.map((change) => (
          <li
            key={change.key}
            className="haven-proposal-card__diff-row"
          >
            <span className="text-[13.5px] font-medium text-[var(--haven-settings-foreground)]">{change.label}</span>
            <span className="flex items-center gap-2 text-[12.5px]">
              <span className="text-[var(--haven-settings-muted)]">
                {change.from}
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-[var(--haven-settings-muted-faint)]" strokeWidth={2} aria-hidden="true" />
              <span className="rounded-md bg-[var(--haven-settings-primary-12)] px-2.5 py-0.5 font-semibold text-[var(--haven-settings-primary)]">{change.to}</span>
            </span>
          </li>
        ))}
      </ul>

      <div className="haven-proposal-card__meta-bar">
        <p className="haven-proposal-card__digest">
          {`作用域 ${record.targetLabel} · digest ${digestDisplay(record)}`}
        </p>
        <p>
          基线版本 {record.expectedRevision ?? "未提供（本地预览）"}
        </p>
        {record.modelId && (
          <p>{`模型 ${record.modelId}`}</p>
        )}
      </div>

      {record.status === "rejected" && (
        <p className="mt-3 flex items-center gap-[8px] rounded-xl bg-black/[0.03] px-3 py-[8px] text-[12px] text-[var(--haven-settings-muted-strong)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-muted-strong)]">
          <ShieldCheck className="h-[14px] w-[14px] shrink-0" strokeWidth={2} />
          本次没有写入任何设置。
        </p>
      )}

      {statusNote && (
        <p
          role="alert"
          className="mt-3 flex items-start gap-[8px] rounded-xl border border-[#f0b429]/40 bg-[#fff8e5] px-3 py-[8px] text-[12px] leading-5 text-[#7a5a1a] dark:bg-[#3a2f12] dark:text-[#f0b429]"
        >
          <TriangleAlert className="mt-0.5 h-[14px] w-[14px] shrink-0" strokeWidth={2} />
          <span>{statusNote}</span>
        </p>
      )}

      {/*
        卡片级 notice 与 status 正交：拒绝失败时提案仍然是 pending（服务端也是 pending），
        所以按钮保留、可重试，只是额外说明"这次没有写入"。
      */}
      {record.notice && (
        <div
          role="alert"
          className={cn(
            "mt-3 flex items-start gap-[8px] rounded-xl border px-3 py-[8px] text-[12px] leading-5",
            record.notice.tone === "danger"
              ? "border-[#ff3b30]/30 bg-[#fdecea] text-[#a3231a] dark:border-[#ff453a]/30 dark:bg-[#3a1a18] dark:text-[#ff8a80]"
              : "border-[#f0b429]/40 bg-[#fff8e5] text-[#7a5a1a] dark:bg-[#3a2f12] dark:text-[#f0b429]",
          )}
        >
          {record.notice.tone === "danger"
            ? <CircleX className="mt-0.5 h-[14px] w-[14px] shrink-0" strokeWidth={2} />
            : <TriangleAlert className="mt-0.5 h-[14px] w-[14px] shrink-0" strokeWidth={2} />}
          <span>
            <span className="font-semibold">{record.notice.title}</span>
            <span className="mt-0.5 block">{record.notice.message}</span>
            <span className="mt-0.5 block">{record.notice.detail}</span>
          </span>
        </div>
      )}

      {record.receipt && <ProposalReceipt receipt={record.receipt} record={record} />}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 pt-1">
        <button
          type="button"
          onClick={onViewTrace}
          className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--haven-settings-muted-strong)] transition-colors hover:text-[var(--haven-settings-foreground)]"
        >
          查看执行轨迹
          <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
        </button>
        <div className="flex flex-wrap items-center gap-2">
          {isRejectable && (
            <button
              type="button"
              disabled={busy}
              onClick={() => { void onReject(record.id) }}
              className="rounded-full border border-[var(--haven-settings-border)] px-4 py-1.5 text-[12px] font-medium text-[var(--haven-settings-foreground)] transition-colors hover:bg-[var(--haven-settings-card-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              拒绝
            </button>
          )}
          {isPending && (
            <button
              type="button"
              disabled={busy}
              onClick={() => { void onApprove(record.id) }}
              className="rounded-full bg-[var(--haven-settings-strong-surface)] px-5 py-1.5 text-[12px] font-semibold text-[var(--haven-settings-strong-foreground)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              批准并应用
            </button>
          )}
        </div>
      </div>
    </section>
  )
}

function ProposalReceipt({ receipt, record }: { receipt: AiAssistantReceipt; record: AiAssistantProposalRecord }) {
  return (
    <div className="mt-3 rounded-xl border border-[#34c759]/25 bg-[#edf8f0] px-3 py-3 dark:border-[#34c759]/25 dark:bg-[#16281c]">
      <p className="flex items-center gap-[8px] text-[12px] font-semibold text-[#216e32] dark:text-[#30d158]">
        <Receipt className="h-[14px] w-[14px]" strokeWidth={2} />
        Setting Change Receipt
      </p>
      <dl className="mt-[8px] grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
        <div className="flex items-center gap-1">
          <dt className="text-[#4f7659] dark:text-[#7ec79a]">状态</dt>
          <dd className="font-semibold text-[#216e32] dark:text-[#30d158]">
            {receipt.preview ? "预览完成（未写入）" : "已应用"}
          </dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[#4f7659] dark:text-[#7ec79a]">改动</dt>
          <dd className="font-semibold text-[#216e32] dark:text-[#30d158]">{receipt.changedCount} 项</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[#4f7659] dark:text-[#7ec79a]">作用域</dt>
          <dd className="font-semibold text-[#216e32] dark:text-[#30d158]">{record.targetLabel}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[#4f7659] dark:text-[#7ec79a]">版本</dt>
          <dd className="font-semibold text-[#216e32] dark:text-[#30d158]">{receipt.revision}</dd>
        </div>
      </dl>
      {receipt.receiptId && (
        <p className="mt-[8px] break-all text-[11px] leading-5 text-[#4f7659] dark:text-[#7ec79a]">
          {`回执 ${receipt.receiptId}`}
          {receipt.digest ? ` · digest ${receipt.digest}` : ""}
        </p>
      )}
      <p className="mt-[8px] text-[11px] leading-5 text-[#4f7659] dark:text-[#7ec79a]">
        {receipt.preview
          ? `Mock/预览回执 · 本阶段没有可用的模型供应商，${receipt.appliedAt} 的这次批准没有写入本机设置。`
          : `写入时间 ${receipt.appliedAt}`}
      </p>
    </div>
  )
}

function ProposalHistory({
  proposals,
  selectedProposalId,
  onSelect,
}: {
  proposals: AiAssistantProposalRecord[]
  selectedProposalId: string | null
  onSelect: (proposalId: string) => void
}) {
  if (proposals.length === 0) {
    return (
      <p className="rounded-2xl border border-dashed border-[var(--haven-settings-border)] px-[16px] py-6 text-center text-[13px] text-[var(--haven-settings-muted-strong)] dark:border-[var(--haven-settings-border)] dark:text-[var(--haven-settings-muted-strong)]">
        还没有设置提案。回到对话，让栖伴先生成一份提案。
      </p>
    )
  }
  return (
    <ul aria-label="提案记录" className="space-y-[8px]">
      {proposals.map((proposal) => (
        <li key={proposal.id}>
          <button
            type="button"
            aria-pressed={selectedProposalId === proposal.id}
            onClick={() => onSelect(proposal.id)}
            className={cn(
              "flex w-full items-center gap-3 rounded-xl border px-[16px] py-3 text-left transition-colors hover:border-[var(--haven-settings-primary)]/35 dark:border-[var(--haven-settings-border)] dark:bg-[var(--haven-settings-card)]",
              selectedProposalId === proposal.id ? "border-[var(--haven-settings-primary-40)] bg-[var(--haven-settings-primary-12)] dark:bg-[var(--haven-settings-primary-12)]" : "border-[var(--haven-settings-border)] bg-[var(--haven-settings-card)]",
            )}
          >
            <span
              className={cn(
                "shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold",
                proposal.status === "pending"
                  ? "bg-[var(--haven-settings-primary-12)] text-[var(--haven-settings-primary)]"
                  : proposal.status === "applied"
                    ? "bg-[#34c759]/[0.16] text-[#248a3d] dark:text-[#30d158]"
                    : proposal.status === "rejected"
                      ? "bg-black/[0.05] text-[var(--haven-settings-muted-strong)] dark:bg-[var(--haven-settings-control)] dark:text-[var(--haven-settings-muted-strong)]"
                      : "bg-[#f0b429]/[0.18] text-[#b7791f] dark:text-[#f0b429]",
              )}
            >
              {PROPOSAL_STATUS_LABEL[proposal.status]}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{proposal.title}</span>
              <span className="mt-0.5 block truncate text-[11px] text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
                {`${proposal.targetLabel} · ${proposal.changes.length} 项改动 · digest ${digestDisplay(proposal)}`}
              </span>
            </span>
            <ChevronRight className="h-[15px] w-[15px] shrink-0 text-[#c7c7cc] dark:text-[#636366]" strokeWidth={2} />
          </button>
        </li>
      ))}
    </ul>
  )
}

function TraceInspector({
  steps,
  statuses,
  running,
  conversationId,
  recordedEvents,
  readError,
  backendTraceAvailable,
}: {
  steps: AiAssistantTraceStep[]
  statuses: AiAssistantTraceNodeStatus[]
  running: boolean
  /** 轨迹所属的会话：会话 id 即 Agent session id，换会话即换轨迹。 */
  conversationId: string
  /** 后端为该会话记录的实际事件；null 表示未读取或读取失败。 */
  recordedEvents: AgentTraceEventDto[] | null
  backendTraceAvailable: boolean
  readError: string | null
}) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">执行轨迹</p>
      <p className="mt-1 text-[11px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
        只读步骤记录，不含查询语句、本机路径或凭据。
      </p>
      <p className="mt-1 text-[11px] text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
        {`当前会话 ${conversationId.slice(0, 8)}`}
        {recordedEvents === null ? "" : ` · 本机记录 ${recordedEvents.length} 个事件`}
      </p>
      {readError && <p role="alert" className="mt-1 text-[11px] text-[var(--haven-settings-danger)]">{readError}</p>}
      {backendTraceAvailable && (recordedEvents === null
        ? <p className="mt-3 text-[11px]">{readError ? "未能确认后端执行记录。" : "正在读取后端执行记录…"}</p>
        : <RecordedTrace events={recordedEvents} />)}
      {!backendTraceAvailable && <>
      <p className="mt-3 text-[11px]">当前交互预览，以下节点由页面状态推导。</p>
      <ol aria-label="执行轨迹节点" className="mt-[16px]">
        {steps.map((step, index) => statuses[index] !== "pending" && (
          <TraceNode
            key={step.id}
            step={step}
            status={statuses[index] ?? "pending"}
            isLast={index === steps.length - 1}
            spinning={running && statuses[index] === "active"}
          />
        ))}
      </ol>
      {statuses.every((status) => status === "pending") && (
        <p className="mt-3 flex items-center gap-[8px] text-[11px] text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">
          <CircleAlert className="h-[13px] w-[13px] shrink-0" strokeWidth={2} />
          还没有执行记录。在对话中提交需求后，这里会逐步显示读取与提案节点。
        </p>
      )}
      </>}
    </div>
  )
}

function TraceNode({
  step,
  status,
  isLast,
  spinning,
}: {
  step: AiAssistantTraceStep
  status: AiAssistantTraceNodeStatus
  isLast: boolean
  spinning: boolean
}) {
  const tone = NODE_TONE[status]
  return (
    <li aria-label={`${step.title}：${TRACE_NODE_STATUS_LABEL[status]}`} className="relative flex gap-3 pb-[16px] last:pb-0">
      {!isLast && (
        <span aria-hidden="true" className={cn("absolute left-[13px] top-[28px] h-[calc(100%-28px)] w-[2px] rounded-full", tone.connector)} />
      )}
      <span className={cn("relative z-[1] flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full border", tone.node)}>
        {status === "complete" && <Check className="h-[14px] w-[14px]" strokeWidth={2.6} />}
        {status === "active" && (spinning
          ? <Loader2 className="h-[14px] w-[14px] animate-spin" strokeWidth={2.2} />
          : <Sparkles className="h-[14px] w-[14px]" strokeWidth={2.2} />)}
        {status === "pending" && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />}
        {status === "conflict" && <TriangleAlert className="h-[14px] w-[14px]" strokeWidth={2.4} />}
        {status === "expired" && <TriangleAlert className="h-[14px] w-[14px]" strokeWidth={2.4} />}
        {status === "invalid" && <TriangleAlert className="h-[14px] w-[14px]" strokeWidth={2.4} />}
        {status === "closed" && <X className="h-[13px] w-[13px]" strokeWidth={2.6} />}
        {status === "failed" && <CircleX className="h-[14px] w-[14px]" strokeWidth={2.4} />}
        {status === "skipped" && <X className="h-[13px] w-[13px]" strokeWidth={2.6} />}
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <p className={cn("text-[13px] font-semibold", tone.title)}>
          {step.title}
          <span className="sr-only">（{TRACE_NODE_STATUS_LABEL[status]}）</span>
        </p>
        <p className="mt-0.5 text-[11px] leading-5 text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">{step.description}</p>
        {step.meta.length > 0 && (
          <dl className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {step.meta.map((entry) => (
              <div key={entry.label} className="flex items-center gap-1 text-[10px]">
                <dt className="text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">{entry.label}</dt>
                <dd className="font-medium text-[var(--haven-settings-muted-strong)] dark:text-[var(--haven-settings-muted-strong)]">{entry.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </li>
  )
}
