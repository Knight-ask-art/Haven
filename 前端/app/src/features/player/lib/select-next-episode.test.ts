import { describe, expect, it } from "vitest"
import { compareVideoEpisodeOrder, selectNextEpisodeId } from "./select-next-episode"

const episodes = [
  { id: "e1", number: "第01集", title: "一" },
  { id: "e2", number: "第02集", title: "二" },
  { id: "e3", number: "第03集", title: "三" },
] as const

describe("selectNextEpisodeId", () => {
  it("selects the next canonical item and stops at the end", () => {
    expect(selectNextEpisodeId(episodes, "e1")).toBe("e2")
    expect(selectNextEpisodeId(episodes, "e2")).toBe("e3")
    expect(selectNextEpisodeId(episodes, "e3")).toBeNull()
  })

  it("uses the canonical list supplied by the player, not a missing display projection", () => {
    expect(selectNextEpisodeId(episodes, "e2")).toBe("e3")
    expect(selectNextEpisodeId(undefined, "e1")).toBeNull()
    expect(selectNextEpisodeId(episodes, "missing")).toBeNull()
  })
})

describe("compareVideoEpisodeOrder", () => {
  const item = (id: string, seasonNumber: number | null, episodeNumber: number | null) => ({ id, seasonNumber, episodeNumber })

  it("sorts on numeric season then numeric episode even across season 10 and episode 10", () => {
    const input = [item("s10e2", 10, 2), item("s2e10", 2, 10), item("s2e2", 2, 2), item("s1e8", 1, 8)]
    expect(input.sort(compareVideoEpisodeOrder).map(({ id }) => id)).toEqual(["s1e8", "s2e2", "s2e10", "s10e2"])
  })

  it("does not infer a season or re-order tied entries and unnumbered extras", () => {
    const input = [
      item("extra-z", null, null), item("s1e1-z", 1, 1), item("e3", null, 3),
      item("extra-a", null, null), item("s1e1-a", 1, 1), item("e1", null, 1),
    ]
    expect(input.sort(compareVideoEpisodeOrder).map(({ id }) => id)).toEqual(["e1", "e3", "s1e1-z", "s1e1-a", "extra-z", "extra-a"])
  })

  it("keeps a movie and an all-unnumbered provider order unchanged", () => {
    expect([item("movie", null, null)].sort(compareVideoEpisodeOrder).map(({ id }) => id)).toEqual(["movie"])
    expect([item("part-b", null, null), item("part-a", null, null)].sort(compareVideoEpisodeOrder).map(({ id }) => id)).toEqual(["part-b", "part-a"])
  })
})
