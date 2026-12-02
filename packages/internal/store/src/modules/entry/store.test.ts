import { FeedViewType } from "@follow/constants"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext } from "../../context"
import type { FollowAPI } from "../../types"
import { useCollectionStore } from "../collection/store"
import { useFeedStore } from "../feed/store"
import { useInboxStore } from "../inbox/store"
import { entryActions, entrySyncServices, useEntryStore } from "./store"
import type { EntryModel } from "./types"

const {
  collectionDeleteManyMock,
  collectionUpsertManyMock,
  entryGetManyMock,
  entryUpsertManyMock,
  feedUpsertManyMock,
} = vi.hoisted(() => ({
  collectionDeleteManyMock: vi.fn(),
  collectionUpsertManyMock: vi.fn(),
  entryGetManyMock: vi.fn(),
  entryUpsertManyMock: vi.fn(),
  feedUpsertManyMock: vi.fn(),
}))

vi.mock("@follow/database/services/collection", () => ({
  CollectionService: {
    deleteMany: collectionDeleteManyMock,
    getCollectionAll: vi.fn(),
    reset: vi.fn(),
    upsertMany: collectionUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/entry", () => ({
  EntryService: {
    getEntryMany: entryGetManyMock,
    getEntriesToHydrate: vi.fn(),
    upsertMany: entryUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/feed", () => ({
  FEED_EXTRA_DATA_KEYS: [],
  FeedService: {
    getFeedAll: vi.fn(),
    reset: vi.fn(),
    upsertMany: feedUpsertManyMock,
  },
}))

const createCollectionResponseItem = (index: number) => ({
  read: true,
  feeds: {
    id: "feed-1",
    title: "Feed",
    url: "https://example.com/feed.xml",
    image: null,
    description: null,
    ownerUserId: null,
    errorAt: null,
    errorMessage: null,
    siteUrl: "https://example.com",
  },
  entries: {
    id: `entry-${index}`,
    title: `Entry ${index}`,
    url: `https://example.com/${index}`,
    description: null,
    guid: `entry-${index}`,
    author: null,
    authorUrl: null,
    authorAvatar: null,
    insertedAt: "2026-03-01T00:00:00.000Z",
    publishedAt: "2026-02-01T00:00:00.000Z",
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
  },
  collections: {
    createdAt: `2026-03-${String(index).padStart(2, "0")}T00:00:00.000Z`,
  },
})

describe("entrySyncServices.fetchEntries", () => {
  const listEntriesMock = vi.fn()
  const listInboxEntriesMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    entryGetManyMock.mockResolvedValue([])
    entryUpsertManyMock.mockImplementation(async () => {})
    collectionUpsertManyMock.mockImplementation(async () => {})
    collectionDeleteManyMock.mockImplementation(async () => {})
    feedUpsertManyMock.mockImplementation(async () => {})

    useEntryStore.setState({
      data: {},
      entryIdByView: {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      },
      entryIdByCategory: {},
      entryIdByFeed: {},
      entryIdByInbox: {},
      entryIdByList: {},
      entryIdSet: new Set(),
    })
    useCollectionStore.setState({ collections: {} })
    useFeedStore.setState({ feeds: {} })
    useInboxStore.setState({ inboxes: {} })
    apiContext.provide({
      entries: {
        list: listEntriesMock,
        inbox: {
          list: listInboxEntriesMock,
        },
      },
    } as unknown as FollowAPI)
  })

  it("indexes inbox entries in the inbox, articles, and all timelines", () => {
    const entry = createEntryModel({
      id: "inbox-entry-1",
      inboxHandle: "mailbox",
      publishedAt: new Date("2026-03-03T00:00:00.000Z"),
    })

    entryActions.upsertManyInSession([entry])

    const state = useEntryStore.getState()
    expect(state.entryIdByInbox.mailbox).toContain("inbox-entry-1")
    expect(state.entryIdByView[FeedViewType.Articles]).toContain("inbox-entry-1")
    expect(state.entryIdByView[FeedViewType.All]).toContain("inbox-entry-1")

    entryActions.deleteInboxEntryById("inbox-entry-1")

    const nextState = useEntryStore.getState()
    expect(nextState.entryIdByInbox.mailbox).not.toContain("inbox-entry-1")
    expect(nextState.entryIdByView[FeedViewType.Articles]).not.toContain("inbox-entry-1")
    expect(nextState.entryIdByView[FeedViewType.All]).not.toContain("inbox-entry-1")
  })

  it("merges inbox entries into whole all timeline fetches", async () => {
    useInboxStore.setState({
      inboxes: {
        mailbox: {
          id: "mailbox",
          title: "Mailbox",
          secret: "secret",
          type: "inbox",
        },
      },
    })
    listEntriesMock.mockResolvedValue({
      data: [createEntryResponseItem("feed-entry", "2026-03-01T00:00:00.000Z")],
    })
    listInboxEntriesMock.mockResolvedValue({
      data: [createInboxEntryResponseItem("inbox-entry", "2026-03-02T00:00:00.000Z")],
    })

    const response = await entrySyncServices.fetchEntries({
      view: FeedViewType.All,
      limit: 40,
    })

    expect(listInboxEntriesMock).toHaveBeenCalledWith({
      inboxId: "mailbox",
      limit: 40,
      publishedAfter: undefined,
      read: undefined,
    })
    expect(response.data.map((item) => item.entries.id)).toEqual(["inbox-entry", "feed-entry"])
    expect(useEntryStore.getState().entryIdByView[FeedViewType.All]).toContain("inbox-entry")
  })

  it("keeps known collection entries when the first collection page can have more pages", async () => {
    useCollectionStore.setState({
      collections: Object.fromEntries(
        Array.from({ length: 25 }, (_, index) => {
          const entryId = `entry-${index + 1}`
          return [
            entryId,
            {
              entryId,
              feedId: "feed-1",
              view: FeedViewType.Articles,
              createdAt: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
            },
          ]
        }),
      ),
    })
    listEntriesMock.mockResolvedValue({
      data: Array.from({ length: 20 }, (_, index) => createCollectionResponseItem(index + 6)),
    })

    await entrySyncServices.fetchEntries({
      feedId: "collections",
      view: FeedViewType.Articles,
      limit: 20,
    })

    expect(Object.keys(useCollectionStore.getState().collections)).toHaveLength(25)
    expect(useCollectionStore.getState().collections["entry-1"]).toBeDefined()
  })

  it("uses the forward cursor when entries are sorted oldest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedBefore: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedAfter")
  })

  it("uses the forward cursor for oldest-first unread list timelines", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      listId: "list-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      listId: "list-1",
      publishedBefore: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedAfter")
  })

  it("forces all-content timelines to newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })

  it("uses the backward cursor when entries are sorted newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })

  it("loads the complete unread inbox before paging oldest first", async () => {
    listInboxEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      inboxId: "inbox-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listInboxEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      inboxId: "inbox-1",
      publishedAfter: undefined,
      read: false,
      limit: 40,
    })
    expect(listInboxEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
    expect(listInboxEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("sortOrder")
  })

  it("finds the earliest unread inbox beyond the first descending page, reuses it and refreshes explicitly", async () => {
    const time = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString()
    listInboxEntriesMock
      .mockResolvedValueOnce({
        data: Array.from({ length: 40 }, (_, i) =>
          createInboxEntryResponseItem(`mail-${50 - i}`, time(50 - i)),
        ),
      })
      .mockResolvedValueOnce({
        data: [
          createInboxEntryResponseItem("mail-1", time(1)),
          createInboxEntryResponseItem("mail-2", time(2)),
        ],
      })
    const request = { inboxId: "mailbox", read: false, sortOrder: "asc" as const, limit: 1 }
    const first = await entrySyncServices.fetchEntries(request)
    expect(first.data.map((item) => item.entries.id)).toEqual(["mail-1"])
    expect(listInboxEntriesMock.mock.calls[1]?.[0].publishedAfter).toBe(
      new Date(Date.parse(time(11)) + 1).toISOString(),
    )
    const next = await entrySyncServices.fetchEntries({ ...request, pageParam: time(1) })
    expect(next.data.map((item) => item.entries.id)).toEqual(["mail-2"])
    expect(listInboxEntriesMock).toHaveBeenCalledTimes(2)
    entryActions.upsertManyInSession([{ ...useEntryStore.getState().data["mail-2"]!, read: true }])
    const afterRead = await entrySyncServices.fetchEntries({ ...request, pageParam: time(1) })
    expect(afterRead.data.map((item) => item.entries.id)).toEqual(["mail-11"])
    expect(useEntryStore.getState().data["mail-2"]?.read).toBe(true)
    listInboxEntriesMock.mockResolvedValueOnce({
      data: [createInboxEntryResponseItem("mail-new", time(55))],
    })
    expect((await entrySyncServices.fetchEntries(request)).data[0]?.entries.id).toBe("mail-new")
    expect(listInboxEntriesMock).toHaveBeenCalledTimes(3)
  })

  it("merges oldest unread feeds and inbox across pages without reversing a recent page", async () => {
    useInboxStore.setState({
      inboxes: { mailbox: { id: "mailbox", title: "Mailbox", secret: "secret", type: "inbox" } },
    })
    listInboxEntriesMock.mockResolvedValue({
      data: [
        createInboxEntryResponseItem("mail-2", "2026-03-02T00:00:00.000Z"),
        createInboxEntryResponseItem("mail-4", "2026-03-04T00:00:00.000Z"),
      ],
    })
    listEntriesMock.mockResolvedValueOnce({
      data: [
        createEntryResponseItem("feed-1", "2026-03-01T00:00:00.000Z"),
        createEntryResponseItem("feed-3", "2026-03-03T00:00:00.000Z"),
      ],
    })
    const request = { view: FeedViewType.All, read: false, sortOrder: "asc" as const, limit: 2 }
    expect(
      (await entrySyncServices.fetchEntries(request)).data.map((item) => item.entries.id),
    ).toEqual(["feed-1", "mail-2"])
    listEntriesMock.mockResolvedValueOnce({
      data: [createEntryResponseItem("feed-3", "2026-03-03T00:00:00.000Z")],
    })
    expect(
      (
        await entrySyncServices.fetchEntries({ ...request, pageParam: "2026-03-02T00:00:00.000Z" })
      ).data.map((item) => item.entries.id),
    ).toEqual(["feed-3", "mail-4"])
    expect(listInboxEntriesMock).toHaveBeenCalledTimes(1)
    expect(listEntriesMock.mock.calls[1]?.[0]).toMatchObject({
      sortOrder: "asc",
      publishedBefore: "2026-03-02T00:00:00.000Z",
    })
  })

  it("keeps all inbox and feed entries at a page timestamp boundary", async () => {
    useInboxStore.setState({
      inboxes: { mailbox: { id: "mailbox", title: "Mailbox", secret: "secret", type: "inbox" } },
    })
    const time = "2026-03-01T00:00:00.000Z"
    listInboxEntriesMock.mockResolvedValue({
      data: [
        createInboxEntryResponseItem("mail-a", time),
        createInboxEntryResponseItem("mail-b", time),
      ],
    })
    listEntriesMock.mockResolvedValue({ data: [createEntryResponseItem("feed", time)] })
    const response = await entrySyncServices.fetchEntries({
      view: FeedViewType.All,
      read: false,
      sortOrder: "asc",
      limit: 1,
    })
    expect(response.data.map((item) => item.entries.id)).toEqual(["feed", "mail-a", "mail-b"])
  })

  it("does not resurrect an unseen inbox entry after marking the mailbox as read", async () => {
    listInboxEntriesMock.mockResolvedValue({
      data: [
        createInboxEntryResponseItem("early", "2026-03-01T00:00:00.000Z"),
        createInboxEntryResponseItem("later", "2026-03-02T00:00:00.000Z"),
      ],
    })
    const request = { inboxId: "mailbox", read: false, sortOrder: "asc" as const, limit: 1 }
    await entrySyncServices.fetchEntries(request)
    expect(useEntryStore.getState().data.later).toBeUndefined()
    entryActions.markEntryReadStatusInSession({ ids: ["mailbox"], read: true })
    expect(
      (await entrySyncServices.fetchEntries({ ...request, pageParam: "2026-03-01T00:00:00.000Z" }))
        .data,
    ).toEqual([])
    expect(listInboxEntriesMock).toHaveBeenCalledTimes(1)
  })

  it("stops an inbox cursor that does not advance instead of hiding an unknown older range", async () => {
    listInboxEntriesMock.mockResolvedValue({
      data: Array.from({ length: 40 }, (_, i) =>
        createInboxEntryResponseItem(`mail-${i}`, "2026-03-01T00:00:00.000Z"),
      ),
    })
    await expect(
      entrySyncServices.fetchEntries({ inboxId: "mailbox", read: false, sortOrder: "asc" }),
    ).rejects.toThrow("邮件分页没有推进")
    expect(listInboxEntriesMock).toHaveBeenCalledTimes(2)
  })

  it("uses the backward cursor when inbox entries are sorted newest first", async () => {
    listInboxEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      inboxId: "inbox-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })

    expect(listInboxEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      inboxId: "inbox-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
    })
    expect(listInboxEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
    expect(listInboxEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("sortOrder")
  })

  it("forces collection queries to newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      isCollection: true,
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      isCollection: true,
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })
})

const createEntryModel = ({
  id,
  inboxHandle,
  publishedAt,
}: {
  id: string
  inboxHandle: string | null
  publishedAt: Date
}): EntryModel => ({
  id,
  title: id,
  url: `https://example.com/${id}`,
  content: null,
  readabilityContent: null,
  readabilityUpdatedAt: null,
  description: null,
  guid: id,
  author: null,
  authorUrl: null,
  authorAvatar: null,
  insertedAt: publishedAt,
  publishedAt,
  media: null,
  categories: null,
  attachments: null,
  extra: null,
  language: null,
  feedId: inboxHandle,
  inboxHandle,
  read: false,
  sources: null,
  settings: null,
})

const createEntryResponseItem = (id: string, publishedAt: string) => ({
  read: false,
  from: [],
  view: FeedViewType.Articles,
  feeds: {
    type: "feed",
    id: "feed-1",
    title: "Feed",
    url: "https://example.com/feed.xml",
    image: null,
    description: null,
    ownerUserId: null,
    errorAt: null,
    errorMessage: null,
    siteUrl: "https://example.com",
  },
  entries: {
    id,
    title: id,
    url: `https://example.com/${id}`,
    description: null,
    guid: id,
    author: null,
    authorUrl: null,
    authorAvatar: null,
    insertedAt: publishedAt,
    publishedAt,
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
  },
})

const createInboxEntryResponseItem = (id: string, publishedAt: string) => ({
  read: false,
  feeds: {
    type: "inbox",
    id: "mailbox",
    title: "Mailbox",
    secret: "secret",
  },
  entries: {
    id,
    title: id,
    url: `https://example.com/${id}`,
    description: null,
    guid: id,
    author: null,
    authorUrl: null,
    authorAvatar: null,
    insertedAt: publishedAt,
    publishedAt,
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
  },
})
