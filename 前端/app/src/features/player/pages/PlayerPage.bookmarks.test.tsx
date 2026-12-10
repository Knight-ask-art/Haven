// @vitest-environment jsdom
import { MemoryRouter, Routes, Route } from "react-router"
import { act, render, fireEvent, screen, waitFor, cleanup } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { PlayerPage } from "./PlayerPage"

const m = vi.hoisted(() => ({
  list:vi.fn(), create:vi.fn(), remove:vi.fn(), resources:vi.fn(),
  session: { sessionId:"s", workId:"w", editionId:"ed", mediaItemId:"ep", engine:"playback", progress:null,
    contentUri:"haven-resource://session/s", resourceId:"r", streamKind:null, subtitleTracks:[] },
  barrier:vi.fn(), retry:vi.fn(),
}))
vi.mock("@/features/session/useMediaSession", () => ({useMediaSession: () => ({
  state:{status:"ready",session:m.session}, retry:m.retry, registerReleaseBarrier:m.barrier,
})}))
vi.mock("@/lib/ipc/runtime", async(original) => ({...await original<typeof import("@/lib/ipc/runtime")>(), getHavenClientMode:()=>"tauri"}))
vi.mock("@/features/markers/ipc/marker-gateway", async(original) => ({
  ...await original<typeof import("@/features/markers/ipc/marker-gateway")>(), listMarkers:m.list, createMarker:m.create, deleteMarker:m.remove,
}))
vi.mock("@/features/media/ipc/edition-gateway", async(original) => ({
  ...await original<typeof import("@/features/media/ipc/edition-gateway")>(), getEdition:async()=>({title:"影片", items:[]}), loadAllEditionsByWork:async()=>({items:[]}),
}))
vi.mock("@/features/media/ipc/work-gateway", () => ({getWorkDetail:async()=>({posterUri:null})}))
vi.mock("../lib/usePlaybackSettings", () => ({usePlaybackSettings:()=>({status:"ready",autoResume:false,autoNext:false,defaultPlaybackRate:1})}))
vi.mock("../hooks/usePlayerEpisodeActions", () => ({usePlayerEpisodeActions:()=>({favorite:{canWrite:false}, downloads:{}})}))
const marker={markerId:"m",mediaItemId:"ep",markerType:"bookmark",locator:{version:1,kind:"video",data:{positionMs:0}}}
const renderPage=()=>render(<MemoryRouter initialEntries={["/player/ep"]}><Routes><Route path="/player/:mediaItemId" element={<PlayerPage/>}/></Routes></MemoryRouter>)
async function readyAtZero(container: HTMLElement) {
  const video=container.querySelector("video")!
  Object.defineProperty(video,"duration",{value:100,configurable:true})
  await act(async()=>fireEvent.loadedMetadata(video))
  return video
}
beforeEach(()=>{
  m.list.mockReset().mockResolvedValue([]); m.create.mockReset(); m.remove.mockReset()
  vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(()=>{})
  vi.spyOn(HTMLMediaElement.prototype,"load").mockImplementation(()=>{})
})
afterEach(()=>{cleanup();vi.restoreAllMocks()})
it("does not light a bookmark until saved and retries the captured position rather than current playback time",async()=>{
  let reject!: (reason:Error)=>void
  m.create.mockImplementationOnce(()=>new Promise((_,r)=>{reject=r})).mockResolvedValue(marker)
  const {container} = renderPage()
  const video=await readyAtZero(container)
  const add = await screen.findByRole("button",{name:"在当前时间添加书签"})
  await waitFor(()=>expect((add as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(add)
  expect(screen.queryByRole("button",{name:"删除当前时间书签"})).toBeNull()
  await act(async()=>reject(new Error("fixture write rejected")))
  expect(screen.getByRole("alert").textContent).toContain("书签没有保存")
  video.currentTime=40;fireEvent.timeUpdate(video)
  fireEvent.click(screen.getByRole("button",{name:"重试"}))
  await waitFor(()=>expect(m.create).toHaveBeenCalledTimes(2))
  expect(m.create.mock.calls[1][0].locator.data.positionMs).toBe(0)
  await act(async()=>{video.currentTime=0;fireEvent.timeUpdate(video)})
  expect(screen.getByRole("button",{name:"删除当前时间书签"})).toBeTruthy()
})
it("leaves a failed deletion intact and retries the original bookmark",async()=>{
  m.list.mockResolvedValue([marker]);m.remove.mockRejectedValueOnce(new Error("fixture delete rejected")).mockResolvedValue(undefined)
  const {container}=renderPage()
  await readyAtZero(container)
  fireEvent.click(await screen.findByRole("button",{name:"删除当前时间书签"}))
  await screen.findByText("书签没有删除。")
  expect(screen.getByRole("button",{name:"删除当前时间书签"})).toBeTruthy()
  fireEvent.click(screen.getByRole("button",{name:"重试"}))
  await screen.findByRole("button",{name:"在当前时间添加书签"})
  expect(m.remove.mock.calls).toEqual([["m"],["m"]])
})
it("does not treat a failed bookmark list as an empty list",async()=>{
  m.list.mockRejectedValueOnce(new Error("fixture load rejected")).mockResolvedValue([marker])
  const {container}=renderPage()
  await readyAtZero(container)
  await screen.findByText("书签读取失败。")
  expect((screen.getByRole("button",{name:"在当前时间添加书签"}) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole("button",{name:"重试"}))
  await screen.findByRole("button",{name:"删除当前时间书签"})
  expect(m.create).not.toHaveBeenCalled()
})
