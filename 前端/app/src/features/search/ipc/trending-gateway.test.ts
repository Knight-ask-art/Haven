import { describe, expect, it } from "vitest"

import { normalizeTrendingBoards } from "./trending-gateway"

describe("trending gateway", () => {
  it("rejects a category that could route a board to an invented media type", () => {
    expect(() => normalizeTrendingBoards({ schemaVersion: 1, boards: [{ boardId: "book_hot_monthly", category: "novel", title: "月榜", subtitle: "", items: [] }] })).toThrow()
  })
  it("fails closed for external poster URLs", () => {
    const result = normalizeTrendingBoards({
      schemaVersion: 1,
      staleCache: true, lastRefreshedAt: 1234, refreshWarning: "来源暂不可用",
      boards: [
        {
          boardId: "anime",
          category: "video",
          title: "动漫热门",
          subtitle: "TOP 10",
          items: [
            {
              title: "作品",
              subtitle: "2026",
              description: "简介",
              posterUri: "https://img.example.invalid/poster.jpg",
              statusBadge: null,
            },
          ],
        },
      ],
    })
    expect(result.boards[0]?.items[0]?.posterUri).toBeNull()
    expect(result.staleCache).toBe(true)
    expect(result.refreshWarning).toBe("来源暂不可用")
  })

  it("keeps controlled artwork identities and partial boards", () => {
    const result = normalizeTrendingBoards({
      schemaVersion: 1,
      staleCache: false, lastRefreshedAt: null, refreshWarning: null,
      boards: [
        {
          boardId: "cn_drama",
          category: "video",
          title: "国产剧热门",
          subtitle: "TOP 10",
          items: [
            {
              title: "作品",
              subtitle: "2026",
              description: "简介",
              posterUri: "haven://artwork/poster-1",
              statusBadge: null,
            },
          ],
        },
      ],
    })
    expect(result.boards).toHaveLength(1)
    expect(result.boards[0]?.items[0]?.posterUri).toBe("haven://artwork/poster-1")
  })
})
