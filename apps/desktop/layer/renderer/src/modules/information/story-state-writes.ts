import { whoami } from "@follow/store/user/getters"
import { useUserStore } from "@follow/store/user/store"

import type { GeneratedStoryState, StoryStateChange } from "./generated-feed-client"
import { writeGeneratedStoryStates } from "./generated-feed-client"

type Write = {
  change: StoryStateChange
  promise: Promise<GeneratedStoryState>
  resolve: (state: GeneratedStoryState) => void
  reject: (error: unknown) => void
}

function createWriter(owner: string) {
  const pending: Write[] = []
  const latest = new Map<string, Write>()
  const request = new AbortController()
  const unsubscribe = useUserStore.subscribe((next, previous) => {
    if (next.whoami?.id !== previous.whoami?.id) request.abort()
  })
  let scheduled = false

  async function flush() {
    try {
      while (pending.length) {
        const batch = pending.splice(0, 20)
        try {
          request.signal.throwIfAborted()
          const { results } = await writeGeneratedStoryStates(
            owner,
            batch.map((w) => w.change),
            request.signal,
          )
          request.signal.throwIfAborted()
          if (results.length !== batch.length) throw new Error("incomplete_reader_receipts")
          let changed = false
          for (const [index, write] of batch.entries()) {
            const result = results[index]!
            if (
              "state" in result &&
              result.storyId === write.change.storyId &&
              result.state.storyId === result.storyId
            ) {
              write.resolve(result.state)
              changed = true
            } else write.reject(new Error("reader_state_write_failed"))
          }
          if (changed) window.dispatchEvent(new Event("processing-story-state-changed"))
        } catch (error) {
          for (const write of batch) write.reject(error)
        } finally {
          for (const write of batch)
            if (latest.get(write.change.storyId) === write) latest.delete(write.change.storyId)
        }
      }
    } finally {
      unsubscribe()
      if (writers.get(owner) === writer) writers.delete(owner)
    }
  }

  const writer = {
    get active() {
      return !request.signal.aborted
    },
    add(change: StoryStateChange) {
      const last = latest.get(change.storyId)
      if (
        last &&
        last.change.revision === change.revision &&
        last.change.read === change.read &&
        last.change.collected === change.collected
      )
        return last.promise
      const { promise, resolve, reject } = Promise.withResolvers<GeneratedStoryState>()
      const write = { promise, resolve, reject, change }
      pending.push(write)
      latest.set(change.storyId, write)
      if (!scheduled) {
        scheduled = true
        // Give scroll-range callbacks a short window to combine adjacent frames.
        setTimeout(() => void flush(), 32)
      }
      return promise
    },
  }
  return writer
}

const writers = new Map<string, ReturnType<typeof createWriter>>()

// Accepted writes survive component navigation and are revoked on an account transition.
export function setGeneratedStoryState(owner: string, change: StoryStateChange) {
  if (whoami()?.id !== owner) return Promise.reject(new Error("reader_owner_changed"))
  let writer = writers.get(owner)
  if (!writer?.active) {
    writer = createWriter(owner)
    writers.set(owner, writer)
  }
  return writer.add(change)
}
