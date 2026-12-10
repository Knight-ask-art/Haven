import type { WorkCardDto } from "@/lib/ipc/generated/wire"
import { ConverterFactory } from "opencc-js/core"
import { to } from "opencc-js/preset/t2cn"

const simplifyChinese = ConverterFactory(to.cn)

export function canImportCandidate(work: WorkCardDto): boolean {
  return work.sourceImportable === true
}

export interface SearchCandidate {
  index: number
  work: WorkCardDto
  sourceId: string | null
}

function normalizeTitle(value: string): string {
  return simplifyChinese(value.normalize("NFKC")).toLocaleLowerCase().replace(/[\p{P}\p{S}\p{Z}\s]/gu, "")
}

export function titleRelevance(work: WorkCardDto, query: string): number {
  const term = normalizeTitle(query)
  if (!term) return 0
  const titles = [work.title, work.originalTitle, ...(work.alternateTitles ?? [])].filter((title): title is string => Boolean(title)).map(normalizeTitle)
  // Match an explicit year against the actual year field, never the synopsis.
  if (typeof work.releaseYear === "number") titles.push(...titles.map((title) => `${title}${work.releaseYear}`))
  if (titles.some((title) => title === term)) return 3
  if (titles.some((title) => title.includes(term))) {
    // CJK keyword stuffing is common in short-drama titles. Exact works and
    // explicit season/volume continuations stay prominent; incidental matches
    // remain available under the existing “other matches” disclosure.
    if (!/[\p{Script=Han}]/u.test(term)) return 2
    const continuation = /^(?:第?[一二三四五六七八九十百零〇两\d]+[季部卷册集篇]|[上下中][部卷册篇]|season\d+|s\d+|\d{4})$/u
    if (titles.some(title => title.startsWith(term) && continuation.test(title.slice(term.length)))) return 2
    return 0
  }
  const terms = query.split(/\s+/u).map(normalizeTitle).filter(Boolean)
  return terms.length > 1 && titles.some((title) => terms.every((part) => title.includes(part))) ? 1 : 0
}

export interface CandidateGroup {
  key: string
  candidates: SearchCandidate[]
  relevance: number
}

export function groupSourceResults(candidates: SearchCandidate[], query: string): CandidateGroup[] {
  const groups = new Map<string, CandidateGroup>()
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const { work, sourceId } = candidate
    const identity = JSON.stringify([sourceId, work.workId])
    if (seen.has(identity)) continue
    seen.add(identity)
    // Missing identity evidence leaves editions separate. Authors come only
    // from provider fields; synopsis matches never establish work identity.
    const authors = (work.authors ?? []).map(normalizeTitle).filter(Boolean).sort()
    const media = [...work.availableMediaTypes].sort()
    const categories = [...work.categories].sort()
    const external = (work.externalIds ?? []).filter(id => id.externalId.trim()).map(id => [id.provider, id.externalId])
    let key = work.categories.includes("video") && work.releaseYear !== null && work.availableMediaTypes.length > 0
      ? JSON.stringify([normalizeTitle(work.title), work.releaseYear, [...work.availableMediaTypes].sort(), canImportCandidate(work)])
      : authors.length > 0 && media.length > 0
      ? JSON.stringify([normalizeTitle(work.title), authors, work.releaseYear, categories, media, canImportCandidate(work)])
      : identity
    if (external.length > 0 && media.length > 0) {
      const shared = [...groups.values()].find(group => group.candidates.every(other =>
        other.work.releaseYear === work.releaseYear && canImportCandidate(other.work) === canImportCandidate(work) &&
        JSON.stringify([...other.work.availableMediaTypes].sort()) === JSON.stringify(media) &&
        JSON.stringify([...other.work.categories].sort()) === JSON.stringify(categories) &&
        JSON.stringify((other.work.authors ?? []).map(normalizeTitle).filter(Boolean).sort()) === JSON.stringify(authors)
      ) && group.candidates.some(other => (other.work.externalIds ?? []).some(id => external.some(([provider, value]) => id.provider === provider && id.externalId === value))))
      if (shared) key = shared.key
    }
    if (groups.get(key)?.candidates.some((other) => other.sourceId === sourceId)) key = identity
    const existing = groups.get(key)
    if (existing) {
      existing.candidates.push(candidate)
      existing.relevance = Math.max(existing.relevance, titleRelevance(work, query))
    }
    else groups.set(key, { key, candidates: [candidate], relevance: titleRelevance(work, query) })
  }
  return [...groups.values()].sort((a, b) => b.relevance - a.relevance)
}
