import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { GeneratedStoryState, StoryStateChange } from "./generated-feed-client"
import { setGeneratedStoryState } from "./story-state-writes"

type UserState = { whoami: { id: string } | null }
const mocks = vi.hoisted(() => ({
  owner: "a",
  listeners: new Set<(next: UserState, previous: UserState) => void>(),
  write: vi.fn(),
}))
vi.mock("@follow/store/user/getters", () => ({ whoami: () => ({ id: mocks.owner }) }))
vi.mock("@follow/store/user/store", () => ({
  useUserStore: {
    subscribe(fn: (next: UserState, previous: UserState) => void) {
      mocks.listeners.add(fn)
      return () => mocks.listeners.delete(fn)
    },
  },
}))
vi.mock("./generated-feed-client", () => ({ writeGeneratedStoryStates: mocks.write }))

const state = ({ storyId, revision, read, collected }: StoryStateChange): GeneratedStoryState => ({
  storyId,
  revision,
  read: read ?? false,
  collected: collected ?? false,
  hasImportantUpdate: false,
  link: null,
})
const results = (changes: StoryStateChange[]) => ({
  results: changes.map((change) => ({ storyId: change.storyId, state: state(change) })),
})
beforeEach(() => {
  mocks.owner = "a"
  mocks.write
    .mockReset()
    .mockImplementation(async (_owner: string, changes: StoryStateChange[]) => results(changes))
  vi.useFakeTimers()
})
afterEach(() => {
  expect(mocks.listeners.size).toBe(0)
  vi.useRealTimers()
})

it("sends forty distinct visible acknowledgements in two authenticated requests and preserves toggle order", async () => {
  const notify = vi.fn()
  window.addEventListener("processing-story-state-changed", notify)
  try {
    const pending = Array.from({ length: 40 }, (_, i) =>
      setGeneratedStoryState("a", { storyId: String(i), revision: 1, read: true }),
    )
    const duplicate = setGeneratedStoryState("a", { storyId: "0", revision: 1, read: true })
    expect(duplicate).toBe(pending[0])
    await vi.advanceTimersByTimeAsync(32)
    expect(await Promise.all(pending)).toHaveLength(40)
    expect(mocks.write.mock.calls.map(([, changes]) => changes.length)).toEqual([20, 20])
    expect(notify).toHaveBeenCalledTimes(2)
    const changes = [{ read: true }, { read: false }, { collected: true }, { read: true }].map(
      (change) => ({ storyId: "0", revision: 2, ...change }),
    )
    const toggles = changes.map((change) => setGeneratedStoryState("a", change))
    await vi.advanceTimersByTimeAsync(32)
    expect(mocks.write.mock.calls.at(-1)?.[1]).toEqual(changes)
    expect(await Promise.all(toggles)).toEqual(changes.map(state))
  } finally {
    window.removeEventListener("processing-story-state-changed", notify)
  }
})

it("shares an in-flight identical intent, then sends later opposite intents in order", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof results>>()
  mocks.write.mockReturnValueOnce(gate.promise)
  const change = { storyId: "one", revision: 2, read: true }
  const first = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(32)
  expect(setGeneratedStoryState("a", change)).toBe(first)
  const next = setGeneratedStoryState("a", { ...change, read: false })
  expect(mocks.write).toHaveBeenCalledTimes(1)
  gate.resolve(results([change]))
  expect(await first).toMatchObject({ read: true })
  expect(await next).toMatchObject({ read: false })
  expect(mocks.write).toHaveBeenCalledTimes(2)
})

it("retains successful siblings and allows an explicit retry after failure", async () => {
  const change = { storyId: "one", revision: 1, read: true }
  const other = { ...change, storyId: "two" }
  mocks.write.mockResolvedValueOnce({
    results: [
      { storyId: "one", error: "write_failed" },
      { storyId: "two", state: state(other) },
    ],
  })
  const pending = Promise.allSettled([change, other].map((c) => setGeneratedStoryState("a", c)))
  await vi.advanceTimersByTimeAsync(32)
  expect(await pending).toMatchObject([
    { status: "rejected" },
    { status: "fulfilled", value: { storyId: "two", read: true } },
  ])
  const retry = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(32)
  expect(await retry).toMatchObject({ read: true })
})

it("revokes queued and in-flight receipts across logout and same-account re-login", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof results>>()
  mocks.write.mockReturnValueOnce(gate.promise)
  const change = { storyId: "one", revision: 1, read: true }
  const stale = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(32)
  const pending = Promise.allSettled([
    stale,
    setGeneratedStoryState("a", { ...change, storyId: "two" }),
  ])
  const signal = mocks.write.mock.calls[0]?.[2] as AbortSignal
  for (const fn of mocks.listeners) fn({ whoami: null }, { whoami: { id: "a" } })
  expect(signal.aborted).toBe(true)
  const fresh = setGeneratedStoryState("a", change)
  gate.resolve(results([change]))
  await vi.advanceTimersByTimeAsync(32)
  expect(await pending).toMatchObject([{ status: "rejected" }, { status: "rejected" }])
  expect(await fresh).toMatchObject({ read: true })
  expect(mocks.write).toHaveBeenCalledTimes(2)
  mocks.owner = "b"
  await expect(setGeneratedStoryState("a", change)).rejects.toThrow("reader_owner_changed")
})
