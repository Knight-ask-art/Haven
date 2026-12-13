// Footprints Gateway（足迹页唯一数据通道，禁止散落 invoke）。
// 环境分流（对齐 library gateway 裁决）：
// - 浏览器 dev = 演示环境 → 既有 localStorage / mock 演示投影。
// - Tauri WebView = 生产环境 → 真实 progress_recent / history_list / marker_list / favorite。
//
// 收藏：library_list 过滤 WorkCardDto.favorite（收藏本体在 SQLite）。
// 继续/最近：progress_recent（首页 Continue 数据源）+ history_list（最近活动）。
//   这俩 DTO 只含 mediaItemId/workId/editionId，不含标题/封面；展示需联查 WorkCard 投影。
//   为避免 N+1 且零新 IPC，gateway 内部一次性拉取完整 library_list（loadAllLibraryPages 复用）
//   构建 mediaItemId → WorkCard 索引，继续/最近活动据此补全展示信息。
// 书签：marker_list（按 MediaItem 列出未软删除标记）。

import { getHavenClient, getHavenClientMode } from "@/lib/ipc/runtime"
import { artworkRequestUri } from "@/lib/artwork-url"
import { pickCardImage } from "@/lib/artwork-policy"
import { defaultCoverCategoryForMediaType } from "@/lib/default-cover"
import { contentCategoryLabel } from "@/features/media/lib/periodical-presentation"
import { HavenError } from "@/lib/ipc/errors"

import type {

  HistoryEntryDto,
  HistoryListRequest,
  HistoryPageCursorDto,
  LocatorDto,
  MarkerDto,
  PageDto,
  ProgressSummaryDto,
  WorkCardDto,
} from "@/lib/ipc/generated/wire"
import type { MediaCardProps } from "@/components/ui/haven/MediaCard"
import type { PrimaryActionDto } from "@/lib/ipc/generated/wire"

import { getCatalogItems, getStoredFavoriteIds } from "@/lib/havenState"


/** 首屏拉取上限：与 library gateway 一致，分页/游标随 IPC-FE-002 落地。 */
const LIST_LIMIT = 200

type WorkCardRead =
  | { items: WorkCardDto[]; kind: "complete" | "repeated_cursor" }
  | { items: WorkCardDto[]; kind: "failed"; error: unknown }

async function readWorkCards(): Promise<WorkCardRead> {
  const items: WorkCardDto[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  try {
    const client = getHavenClient()
    for (;;) {
      const page: PageDto<WorkCardDto> = await client.libraryList({
        category: "all",
        mediaTypes: null,
        query: null,
        sort: "recently_added",
        cursor,
        limit: LIST_LIMIT,
      })
      items.push(...page.items)
      if (page.nextCursor === null) return { items, kind: "complete" }
      if (seen.has(page.nextCursor)) return { items, kind: "repeated_cursor" }
      seen.add(page.nextCursor)
      cursor = page.nextCursor
    }
  } catch (error) {
    return { items, kind: "failed", error }
  }
}

/** Favorites and Continue keep their existing all-or-error read contract. */
async function loadAllWorkCards(): Promise<WorkCardDto[]> {
  const read = await readWorkCards()
  if (read.kind === "failed") throw read.error
  return read.items
}

const UNREAD_WORK_TITLE = "作品标题暂未读取"

const CATEGORY_LABELS: Record<string, string> = {
  video: "影视",
  book: "图书",
  comic: "漫画",
  article: "文章",
}

function categoryLabel(card: WorkCardDto): string {
  return CATEGORY_LABELS[card.categories[0]] ?? contentCategoryLabel(card.categories[0])
}

export type FootprintActionCard = MediaCardProps & {
  workId: string
  mediaItemId: string | null
  primaryAction: PrimaryActionDto | null
  favorite: boolean
  completion?: ProgressSummaryDto["completion"]
}

function toMediaCard(card: WorkCardDto): FootprintActionCard {
  return {
    id: card.workId,
    workId: card.workId,
    mediaItemId: card.primaryAction?.mediaItemId ?? null,
    primaryAction: card.primaryAction,
    favorite: card.favorite,
    completion: card.progress?.completion,
    title: card.title,
    subtitle: `已收藏 · ${categoryLabel(card)}`,
    typeBadge: categoryLabel(card),
    imageUrl: artworkRequestUri(card.posterUri),
    artworkCategory: defaultCoverCategoryForMediaType(card.categories[0]),
  }
}

/** 拉取「我的喜爱 · 收藏」投影：真实收藏（浏览器为 localStorage 演示收藏）。 */
export async function getFavoriteFootprintItems(): Promise<FootprintActionCard[]> {
  const mode = getHavenClientMode()
  if (mode === "mock") {
    return getCatalogItems(getStoredFavoriteIds()).map((item) => ({
      id: item.id,
      workId: item.id,
      mediaItemId: null,
      primaryAction: null,
      favorite: true,
      title: item.title,
      subtitle: `已收藏 · ${item.badge || "已收藏"}`,
      typeBadge: item.badge,
      imageUrl: item.imageUrl,
      artworkCategory: defaultCoverCategoryForMediaType(item.type),
    }))
  }
  if (mode !== "tauri") return []
  // 收藏可能落在任意分页，必须复用完整 cursor 链；只取首屏会漏掉第 200 项之后的作品。
  const cards = await loadAllWorkCards()
  return cards.filter((card) => card.favorite).map(toMediaCard)
}

const PROGRESS_LABEL: Record<string, string> = {
  video: "继续观看",
  book: "继续阅读",
  periodical: "继续翻阅",
  document: "继续查阅",
  comic: "继续阅读",
  article: "继续阅读",
}

/** mediaItemId / workId → WorkCard 索引：progress.mediaItemId 与 workId 双键，便于继续/历史联查（零新 IPC）。 */
function buildMediaItemIndex(cards: WorkCardDto[]): Map<string, WorkCardDto> {
  const index = new Map<string, WorkCardDto>()
  for (const card of cards) {
    if (card.progress) index.set(card.progress.mediaItemId, card)
    index.set(card.workId, card)
  }
  return index
}

function deriveMediaType(card: WorkCardDto): string {
  if (card.categories.includes("periodical")) return "periodical"
  const media = card.availableMediaTypes
  if (media.includes("movie") || media.includes("series") || media.includes("episode")) return "video"
  if (media.includes("document")) return "document"
  if (media.includes("book")) return "book"
  if (media.includes("comic")) return "comic"
  if (media.includes("article")) return "article"
  return card.categories[0] ?? "video"
}

function progressToCard(p: ProgressSummaryDto, card: WorkCardDto | undefined): FootprintActionCard | null {
  if (!card) return null
  const mediaType = deriveMediaType(card)
  return {
    id: card.workId,
    workId: card.workId,
    mediaItemId: p.mediaItemId,
    primaryAction: card.primaryAction,
    favorite: card.favorite,
    completion: p.completion,
    title: card.title,
    subtitle: PROGRESS_LABEL[mediaType] ?? "继续",
    typeBadge: categoryLabel(card),
    layout: "landscape",
    progress:
      p.progressRatio != null
        ? Math.round(p.progressRatio * 100)
        : p.completion === "in_progress"
          ? 1
          : undefined,
    imageUrl: p.keyframeUri ?? pickCardImage(card),
    artworkCategory: defaultCoverCategoryForMediaType(mediaType),
    description: card.description ?? "",
    releaseYear: card.releaseYear ?? undefined,
  }
}

export type HistoryCardProps = MediaCardProps & {
  lastActiveAt: string
  workId: string
  mediaItemId: string | null
  primaryAction: PrimaryActionDto | null
}

function historyToCard(
  entry: HistoryEntryDto,
  card: WorkCardDto | undefined,
  incompleteMetadata: boolean,
): HistoryCardProps {
  // 浏览记录一律海报，不取关键帧（产品要求）
  const p = entry.progress
  return {
    id: entry.historyEntryId,
    workId: entry.workId,
    mediaItemId: entry.mediaItemId,
    primaryAction: entry.primaryAction,
    title: card?.title.trim() || (!card && incompleteMetadata ? UNREAD_WORK_TITLE : "未知标题的条目"),
    subtitle: card ? `最近活动 · ${categoryLabel(card)}` : incompleteMetadata ? "最近活动 · 作品信息未读全" : "最近活动 · 元数据不可用",
    typeBadge: card ? categoryLabel(card) : "媒体",
    layout: "landscape",
    progress:
      p?.progressRatio != null
        ? Math.round(p.progressRatio * 100)
        : p?.completion === "in_progress"
          ? 1
          : undefined,
    imageUrl: card ? pickCardImage(card) : "",
    artworkCategory: defaultCoverCategoryForMediaType(card?.categories[0]),
    lastActiveAt: entry.lastActiveAt,
  }
}

/** 拉取「继续」分组：分页扫描最近进度，先按作品去重，再限制展示数量。 */
export async function getContinueFootprintItems(): Promise<FootprintActionCard[]> {
  if (getHavenClientMode() !== "tauri") return []
  const client = getHavenClient()
  const cards = await loadAllWorkCards()
  const index = buildMediaItemIndex(cards)
  const seenWork = new Set<string>()
  const seenMediaItemIds = new Set<string>()
  const result: FootprintActionCard[] = []
  let offset = 0
  while (result.length < LIST_LIMIT) {
    const page = await client.progressRecent({ limit: LIST_LIMIT, offset })
    let hasNewProgress = false
    for (const progress of page) {
      if (seenMediaItemIds.has(progress.mediaItemId)) continue
      seenMediaItemIds.add(progress.mediaItemId)
      hasNewProgress = true
      const card = index.get(progress.mediaItemId)
      if (!card || seenWork.has(card.workId)) continue
      const mapped = progressToCard(progress, card)
      if (!mapped) continue
      seenWork.add(card.workId)
      result.push(mapped)
      if (result.length >= LIST_LIMIT) break
    }
    if (page.length === 0) break
    if (!hasNewProgress) {
      throw new HavenError({
        code: "PROGRESS_RECENT_PAGINATION_STALLED",
        userMessage: "继续列表分页没有前进，已停止加载；请重试以免遗漏内容。",
        retryable: true,
      })
    }
    offset += LIST_LIMIT
  }
  return result
}

/** 拉取「最近活动」分组：history_list 联查 WorkCard 投影（浏览器演示环境返回空，由页面兜底 mock）。
 *  浏览记录一律海报，不取关键帧。 */
export const HISTORY_PAGE_SIZE = LIST_LIMIT

export type HistoryPageCursor = HistoryPageCursorDto

export interface RecentHistoryPage {
  items: HistoryCardProps[]
  hasMore: boolean
  nextCursor: HistoryPageCursor | null
}

/** Stable keyset history page. The extra row is a sentinel only and is never returned as a card. */
export async function getRecentActivityHistoryPage(
  cursor: HistoryPageCursor | null,
  seenHistoryEntryIds: readonly string[] = [],
): Promise<RecentHistoryPage> {
  if (getHavenClientMode() !== "tauri") return { items: [], hasMore: false, nextCursor: null }
  const client = getHavenClient()
  const seen = new Set(seenHistoryEntryIds)
  const uniqueRows: HistoryEntryDto[] = []
  let scanCursor = cursor
  let lastScannedCursor: HistoryPageCursor | null = null
  let exhausted = false
  for (let attempt = 0; attempt < 8 && uniqueRows.length <= HISTORY_PAGE_SIZE; attempt += 1) {
    const request: HistoryListRequest = scanCursor
      ? { limit: HISTORY_PAGE_SIZE + 1, cursor: scanCursor, direction: "after" }
    : { limit: HISTORY_PAGE_SIZE + 1, direction: "after" }
    const rows = await client.historyList(request)
    for (const row of rows) {
      const timestamp = row.lastActiveAtMs
      if (!Number.isSafeInteger(timestamp)) {
        throw new HavenError({ code: "INVALID_HISTORY_CURSOR", userMessage: "浏览记录时间无效，无法安全继续翻页。", retryable: false })
      }
      lastScannedCursor = { lastActiveAt: timestamp, historyEntryId: row.historyEntryId }
      if (seen.has(row.historyEntryId)) continue
      seen.add(row.historyEntryId)
      uniqueRows.push(row)
      if (uniqueRows.length > HISTORY_PAGE_SIZE) break
    }
    if (uniqueRows.length > HISTORY_PAGE_SIZE) break
    if (rows.length < HISTORY_PAGE_SIZE + 1) {
      exhausted = true
      break
    }
    if (!lastScannedCursor || (scanCursor && lastScannedCursor.historyEntryId === scanCursor.historyEntryId
      && lastScannedCursor.lastActiveAt === scanCursor.lastActiveAt)) {
      throw new HavenError({ code: "HISTORY_PAGINATION_STALLED", userMessage: "浏览记录分页没有前进，请重试。", retryable: true })
    }
    scanCursor = lastScannedCursor
  }
  if (uniqueRows.length === 0 && !exhausted && lastScannedCursor) {
    throw new HavenError({ code: "HISTORY_PAGINATION_STALLED", userMessage: "浏览记录分页没有前进，请重试。", retryable: true })
  }
  const hasMore = uniqueRows.length > HISTORY_PAGE_SIZE || !exhausted
  const pageRows = uniqueRows.slice(0, HISTORY_PAGE_SIZE)
  const metadata = await readWorkCards()
  const index = buildMediaItemIndex(metadata.items)
  const items = pageRows.map((entry) => historyToCard(entry, index.get(entry.workId), metadata.kind !== "complete"))
  const last = pageRows.at(-1)
  const lastDisplayedCursor = last ? {
    lastActiveAt: last.lastActiveAtMs,
    historyEntryId: last.historyEntryId,
  } : null
  return {
    items,
    hasMore,
    nextCursor: hasMore ? (uniqueRows.length > HISTORY_PAGE_SIZE ? lastDisplayedCursor : lastScannedCursor) : null,
  }
}

export async function getRecentActivityFootprintItems(offset = 0): Promise<HistoryCardProps[]> {
  if (getHavenClientMode() !== "tauri") return []
  const [historyItems, metadata] = await Promise.all([
    getHavenClient().historyList({ limit: HISTORY_PAGE_SIZE, ...(offset ? { offset } : {}) }),
    readWorkCards(),
  ])
  const index = buildMediaItemIndex(metadata.items)
  return historyItems
    // WorkCard is display metadata only. HistoryEntry owns its exact MediaItem
    // action/progress, so a current card projection for another episode cannot
    // reroute a historical click or overwrite its percentage.
    .map((entry) => historyToCard(entry, index.get(entry.workId), metadata.kind !== "complete"))
}

/** 清空历史（契约 §23.2：只清历史，不动 Progress/Favorite/Marker）。 */
export async function deleteFootprintHistoryEntry(historyEntryId: string): Promise<void> {
  if (getHavenClientMode() === "tauri") await getHavenClient().historyDelete(historyEntryId)
}

export async function clearFootprintHistory(): Promise<void> {
  if (getHavenClientMode() !== "tauri") return
  await getHavenClient().historyClear()
}

/** 重置某 MediaItem 的进度（契约 §23.2：业务操作，不删实体）。 */
export async function resetFootprintProgress(mediaItemId: string): Promise<void> {
  if (getHavenClientMode() !== "tauri") return
  await getHavenClient().progressReset({ mediaItemId })
}

/** 拉取「书签」分组：marker_list_all（浏览器演示环境返回空，由页面兜底 mock）。
 *  返回原始 MarkerDto，页面自行映射为 MarkerItem（mode 由 locator kind 派生）。 */
export async function getMarkerFootprintItems(): Promise<MarkerDto[]> {
  if (getHavenClientMode() !== "tauri") return []
  return getHavenClient().markerListAll({ limit: LIST_LIMIT })
}

/** 删除标记（契约 §23.2：软删除墓碑语义）。 */
export async function deleteFootprintMarker(markerId: string): Promise<boolean> {
  if (getHavenClientMode() !== "tauri") return false
  return getHavenClient().markerDelete({ markerId })
}

/** 由 MarkerDto.locator.kind 派生足迹页书签 mode（阅读/播放/漫画/文章）。 */
export function markerModeFromLocator(marker: MarkerDto): "book" | "comic" | "article" | "video" {
  // locator 是联合类型；kind 字段在 wire 中是字面量。运行时取 (marker.locator as {kind:string}).kind。
  const kind = (marker.locator as { kind?: string }).kind
  switch (kind) {
    case "video":
      return "video"
    case "comic":
      return "comic"
    case "article":
      return "article"
    default:
      return "book"
  }
}

/** 足迹页书签卡片形状（与页面 MarkerItem 对齐，避免在页面里拼 IPC 参数）。 */
export interface FootprintMarkerCard {
  id: string
  editionId: string
  mode: string
  mediaItemId: string
  locator: LocatorDto
  title: string
  subtitle: string
  type: string
  imageUrl: string
  artworkCategory: "video" | "book" | "comic" | "article"
}

const MARKER_MODE_LABEL: Record<string, string> = {
  video: "播放",
  book: "阅读",
  comic: "漫画",
  article: "文章",
}

/** 拉取「书签」分组并联查 WorkCard 投影补全标题/封面（浏览器演示环境返回空，由页面兜底 mock）。 */
export const MARKER_PAGE_SIZE = LIST_LIMIT

export async function getMarkerFootprintCards(offset = 0): Promise<FootprintMarkerCard[]> {
  if (getHavenClientMode() !== "tauri") return []
  const [markers, metadata] = await Promise.all([
    getHavenClient().markerListAll({ limit: MARKER_PAGE_SIZE, markerType: "bookmark", ...(offset ? { offset } : {}) }),
    readWorkCards(),
  ])
  // marker.workId 直接匹配 WorkCard.workId（无需经 progress.mediaItemId 反查）。
  const workById = new Map<string, WorkCardDto>()
  for (const card of metadata.items) workById.set(card.workId, card)
  return markers.filter(marker => marker.markerType === "bookmark").map((marker) => {
    const mode = markerModeFromLocator(marker)
    const card = workById.get(marker.workId)
    const imageUrl = card ? pickCardImage(card) : ""
    return {
      id: marker.markerId,
      editionId: marker.editionId,
      mode,
      mediaItemId: marker.mediaItemId,
      locator: marker.locator,
      title: card?.title ?? (metadata.kind === "complete" ? "媒体条目" : UNREAD_WORK_TITLE),
      subtitle: marker.title ?? "在阅读 / 播放时标记的位置",
      type: MARKER_MODE_LABEL[mode] ?? "阅读",
      imageUrl,
      artworkCategory: defaultCoverCategoryForMediaType(mode),
    }
  })
}
