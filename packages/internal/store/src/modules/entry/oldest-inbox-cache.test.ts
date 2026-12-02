import type { InboxListEntryResponse } from "@follow-app/client-sdk"
import { describe, expect, it, vi } from "vitest"

import { OldestInboxCache } from "./oldest-inbox-cache"

const response = (id: string): InboxListEntryResponse =>
  ({
    data: [{ entries: { id, publishedAt: "2026-01-01T00:00:00.000Z" } }],
  }) as InboxListEntryResponse

describe("最早未读邮件缓存边界", () => {
  it("复用同一目录的并发加载，账户切换后拒绝原账户迟到结果", async () => {
    const cache = new OldestInboxCache()
    const client = {}
    let finish!: (value: InboxListEntryResponse) => void
    const load = vi.fn(() => new Promise<InboxListEntryResponse>((resolve) => (finish = resolve)))
    const first = cache.get({ client, owner: "one", inboxId: "mail", refresh: true, load })
    const same = cache.get({ client, owner: "one", inboxId: "mail", refresh: true, load })
    expect(load).toHaveBeenCalledTimes(1)
    const next = await cache.get({
      client,
      owner: "two",
      inboxId: "mail",
      refresh: false,
      load: async () => response("two"),
    })
    expect(next.data[0]?.entries.id).toBe("two")
    const rejected = Promise.allSettled([first, same])
    finish(response("one"))
    expect((await rejected).every((result) => result.status === "rejected")).toBe(true)
  })

  it("未读目录超过大小预算时停止，不把截断目录当作完整结果缓存", async () => {
    const cache = new OldestInboxCache()
    const load = vi.fn(
      async () =>
        ({
          data: [
            {
              entries: {
                id: "large",
                title: "x".repeat(8 * 1024 * 1024),
                publishedAt: "2026-01-01T00:00:00.000Z",
              },
            },
          ],
        }) as InboxListEntryResponse,
    )
    const options = { client: {}, inboxId: "mail", refresh: false, load }
    await expect(cache.get(options)).rejects.toThrow("加载上限")
    expect(load).toHaveBeenCalledTimes(1)
    load.mockResolvedValueOnce(response("small"))
    expect((await cache.get(options)).data[0]?.entries.id).toBe("small")
  })
})
