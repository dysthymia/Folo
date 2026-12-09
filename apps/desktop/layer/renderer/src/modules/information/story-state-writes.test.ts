import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { GeneratedStoryState, StoryStateChange } from "./generated-feed-client"
import { setGeneratedStoryState } from "./story-state-writes"

type UserState = { whoami: { id: string } | null }
const mocks = vi.hoisted(() => ({
  owner: "a",
  listeners: new Set<(next: UserState, previous: UserState) => void>(),
  authorize: vi.fn(),
  post: vi.fn(),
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
vi.mock("./generated-feed-client", () => ({
  writeGeneratedStoryStates: async (
    owner: string,
    getChanges: () => StoryStateChange[],
    signal: AbortSignal,
  ) => {
    await mocks.authorize()
    signal.throwIfAborted()
    return mocks.post(owner, getChanges(), signal)
  },
}))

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
  mocks.authorize.mockReset().mockResolvedValue(undefined)
  mocks.post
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
    await vi.advanceTimersByTimeAsync(0)
    expect(await Promise.all(pending)).toHaveLength(40)
    expect(mocks.post.mock.calls.map(([, changes]) => changes.length)).toEqual([20, 20])
    expect(notify).toHaveBeenCalledTimes(2)
    const changes = [{ read: true }, { read: false }, { collected: true }, { read: true }].map(
      (change) => ({ storyId: "0", revision: 2, ...change }),
    )
    const toggles = changes.map((change) => setGeneratedStoryState("a", change))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.post.mock.calls.at(-1)?.[1]).toEqual(changes)
    expect(await Promise.all(toggles)).toEqual(changes.map(state))
  } finally {
    window.removeEventListener("processing-story-state-changed", notify)
  }
})

it("shares an in-flight identical intent, then sends later opposite intents in order", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof results>>()
  mocks.post.mockReturnValueOnce(gate.promise)
  const change = { storyId: "one", revision: 2, read: true }
  const first = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(0)
  expect(setGeneratedStoryState("a", change)).toBe(first)
  const next = setGeneratedStoryState("a", { ...change, read: false })
  expect(mocks.post).toHaveBeenCalledTimes(1)
  gate.resolve(results([change]))
  expect(await first).toMatchObject({ read: true })
  expect(await next).toMatchObject({ read: false })
  expect(mocks.post).toHaveBeenCalledTimes(2)
})

it("retains successful siblings and allows an explicit retry after failure", async () => {
  const change = { storyId: "one", revision: 1, read: true }
  const other = { ...change, storyId: "two" }
  mocks.post.mockResolvedValueOnce({
    results: [
      { storyId: "one", error: "write_failed" },
      { storyId: "two", state: state(other) },
    ],
  })
  const pending = Promise.allSettled([change, other].map((c) => setGeneratedStoryState("a", c)))
  await vi.advanceTimersByTimeAsync(0)
  expect(await pending).toMatchObject([
    { status: "rejected" },
    { status: "fulfilled", value: { storyId: "two", read: true } },
  ])
  const retry = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(0)
  expect(await retry).toMatchObject({ read: true })
})

it("revokes queued and in-flight receipts across logout and same-account re-login", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof results>>()
  mocks.post.mockReturnValueOnce(gate.promise)
  const change = { storyId: "one", revision: 1, read: true }
  const stale = setGeneratedStoryState("a", change)
  await vi.advanceTimersByTimeAsync(0)
  const pending = Promise.allSettled([
    stale,
    setGeneratedStoryState("a", { ...change, storyId: "two" }),
  ])
  const signal = mocks.post.mock.calls[0]?.[2] as AbortSignal
  for (const fn of mocks.listeners) fn({ whoami: null }, { whoami: { id: "a" } })
  expect(signal.aborted).toBe(true)
  const fresh = setGeneratedStoryState("a", change)
  gate.resolve(results([change]))
  await vi.advanceTimersByTimeAsync(0)
  expect(await pending).toMatchObject([{ status: "rejected" }, { status: "rejected" }])
  expect(await fresh).toMatchObject({ read: true })
  expect(mocks.post).toHaveBeenCalledTimes(2)
  mocks.owner = "b"
  await expect(setGeneratedStoryState("a", change)).rejects.toThrow("reader_owner_changed")
})

it("starts the first authorization immediately and gathers writes until dispatch", async () => {
  const token = Promise.withResolvers<void>()
  mocks.authorize.mockReturnValueOnce(token.promise)
  const first = setGeneratedStoryState("a", { storyId: "one", revision: 1, read: true })
  expect(mocks.authorize).toHaveBeenCalledTimes(1)
  expect(mocks.post).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(17)
  const second = setGeneratedStoryState("a", { storyId: "two", revision: 1, collected: true })
  expect(mocks.authorize).toHaveBeenCalledTimes(1)
  token.resolve()
  await Promise.all([first, second])
  expect(mocks.post).toHaveBeenCalledTimes(1)
  expect(mocks.post.mock.calls[0]?.[1]).toHaveLength(2)
})

it("allows at most two independent writes in flight while a later toggle waits for its own story", async () => {
  const gates = Array.from({ length: 2 }, () => Promise.withResolvers<ReturnType<typeof results>>())
  for (const gate of gates) mocks.post.mockReturnValueOnce(gate.promise)
  const changes = ["one", "two", "three"].map((storyId) => ({ storyId, revision: 1, read: true }))
  const first = setGeneratedStoryState("a", changes[0]!)
  await vi.advanceTimersByTimeAsync(0)
  const toggle = setGeneratedStoryState("a", { ...changes[0]!, read: false })
  const second = setGeneratedStoryState("a", changes[1]!)
  await vi.advanceTimersByTimeAsync(0)
  const third = setGeneratedStoryState("a", changes[2]!)
  expect(mocks.authorize).toHaveBeenCalledTimes(2)
  expect(
    mocks.post.mock.calls.map(([, batch]) =>
      batch.map((change: StoryStateChange) => change.storyId),
    ),
  ).toEqual([["one"], ["two"]])
  gates[1]!.resolve(results([changes[1]!]))
  await Promise.all([second, third])
  expect(mocks.post.mock.calls[2]?.[1]).toEqual([changes[2]])
  gates[0]!.resolve(results([changes[0]!]))
  await Promise.all([first, toggle])
  expect(mocks.post.mock.calls[3]?.[1]).toEqual([{ ...changes[0], read: false }])
})

it("leaves state untouched when authorization fails and allows a fresh explicit retry", async () => {
  mocks.authorize.mockRejectedValueOnce(new Error("authorization"))
  const change = { storyId: "one", revision: 1, collected: true }
  const result = await Promise.allSettled([
    setGeneratedStoryState("a", change),
    setGeneratedStoryState("a", { ...change, storyId: "two" }),
  ])
  expect(result.map((r) => r.status)).toEqual(["rejected", "rejected"])
  expect(mocks.post).not.toHaveBeenCalled()
  expect(await setGeneratedStoryState("a", change)).toMatchObject({ collected: true })
  expect(mocks.authorize).toHaveBeenCalledTimes(2)
})
