import { Popover, PopoverContent, PopoverTrigger } from "@follow/components/ui/popover/index.js"
import type { SemanticEntity, SemanticTagId } from "@follow/information-core"
import { buildSemanticTagGroups, semanticEntityId } from "@follow/information-core"
import { stopPropagation } from "@follow/utils/dom"
import { cn } from "@follow/utils/utils"
import type { PropsWithChildren, SyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { useInView } from "react-intersection-observer"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"
import type { ContentTag } from "~/modules/information/content-tag-schema"
import { useContentTags } from "~/modules/information/content-tags-client"
import { useProcessingEntryResult } from "~/modules/information/processing-entry-result-client"
import { ProcessingSignals } from "~/modules/information/ProcessingSignals"

import { ContentStoryBadge } from "./ContentStoryBadge"

const tagClass =
  "min-w-0 max-w-full whitespace-normal break-words rounded bg-fill-secondary px-1.5 py-0.5 text-[10px] font-normal leading-3 text-text-secondary"

const cancelArticleNavigation = (event: SyntheticEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

// Radix 先处理按钮激活，外层再取消文章链接的默认动作，键盘开关和焦点回收仍由 Radix 管理。
function EntryTagOverflow({
  hiddenCount,
  narrowHiddenCount,
  children,
}: PropsWithChildren<{ hiddenCount: number; narrowHiddenCount?: number }>) {
  const { t } = useTranslation("app")
  const label = (count: number) => t("semantic.tags.more_count", { count })
  return (
    <Popover>
      <span
        className="contents"
        onClick={cancelArticleNavigation}
        onDoubleClick={cancelArticleNavigation}
        onAuxClick={cancelArticleNavigation}
        onPointerDown={stopPropagation}
        onMouseDown={stopPropagation}
        onKeyDown={stopPropagation}
        onKeyUp={stopPropagation}
        // 触屏文章行在 touchend 导航，浮层通过 portal 冒泡的事件也要留在这里。
        onTouchStart={stopPropagation}
        onTouchEnd={stopPropagation}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            title={t("semantic.tags.view_all")}
            className={cn(
              tagClass,
              "transition-colors hover:bg-fill-tertiary",
              narrowHiddenCount !== undefined && hiddenCount === 0 && "@[500px]:hidden",
            )}
          >
            {narrowHiddenCount === undefined ? (
              label(hiddenCount)
            ) : (
              <>
                <span className="@[500px]:hidden">{label(narrowHiddenCount)}</span>
                <span className="hidden @[500px]:inline">{label(hiddenCount)}</span>
              </>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          aria-label={t("semantic.tags.label")}
          className="flex max-w-72 flex-wrap gap-1 p-2"
        >
          {children}
        </PopoverContent>
      </span>
    </Popover>
  )
}

// 产品名缺少所属项目时补全；已经包含父名称的完整名称不重复拼接。
const entityLabel = (entity: SemanticEntity) =>
  entity.kind === "product" &&
  entity.parentName &&
  !entity.name.toLocaleLowerCase().startsWith(entity.parentName.toLocaleLowerCase())
    ? `${entity.parentName} ${entity.name}`
    : entity.name

// 标签与实体只读当前正文的批量投影；不触发单篇请求，也不按目录推断主题。
export function EntrySemanticTags(props: {
  entryId: string
  className?: string
  compact?: boolean
  showAll?: boolean
}) {
  // 本机切换到独立标签链路，不再挂载旧评价信号和旧投影请求。
  return isLocalFoloHost() ? (
    <LocalEntryContentTags entryId={props.entryId} className={props.className} />
  ) : (
    <LegacyEntrySemanticTags {...props} />
  )
}

function LocalEntryContentTags({ entryId, className }: { entryId: string; className?: string }) {
  const { t } = useTranslation("app")
  const { ref, inView } = useInView({ fallbackInView: true })
  const result = useContentTags(entryId, inView)
  return (
    <span
      ref={ref}
      className={cn(
        "inline-flex min-h-3 min-w-px max-w-full flex-wrap items-center gap-1",
        className,
      )}
    >
      {/* 只有后台确认的生成状态才显示；空区域保留批量查询的观察点与综述徽标。 */}
      {result?.status === "ready" ? (
        <LocalContentTagList labels={result.labels} />
      ) : result?.status === "failed" ? (
        <span className="text-[10px] text-text-tertiary">{t("content_tags.failed")}</span>
      ) : result?.status === "pending" || result?.status === "running" ? (
        <span className="text-[10px] text-text-tertiary">
          {t(result.status === "running" ? "content_tags.running" : "content_tags.waiting")}
        </span>
      ) : null}
      <ContentStoryBadge entryId={entryId} visible={inView} />
    </span>
  )
}

// 原文详情复用本机标签缓存，国际版仍由原有入口处理。
export function EntryContentDetailTags({ entryId }: { entryId: string }) {
  return isLocalFoloHost() ? <LocalEntryDetailTags entryId={entryId} /> : null
}

function LocalEntryDetailTags({ entryId }: { entryId: string }) {
  const { t } = useTranslation("app")
  const result = useContentTags(entryId)
  if (result?.status !== "ready" || !result.labels.length) return null
  return (
    <div
      aria-label={t("semantic.tags.label")}
      className="mx-5 mb-3 flex flex-wrap items-center gap-1"
      role="group"
    >
      <LocalContentTagList labels={result.labels} showAll />
    </div>
  )
}

function LocalContentTagList({
  labels,
  showAll = false,
}: {
  labels: ContentTag[]
  showAll?: boolean
}) {
  // 紧凑行只占两个标签的位置，溢出的标签复用既有浮层。
  const visible = showAll ? labels : labels.slice(0, 2)
  const remaining = labels.length - visible.length
  const renderLabel = (label: ContentTag) => (
    <span
      key={label.id}
      className={cn(tagClass, "[overflow-wrap:anywhere]", label.kind && "bg-fill-quaternary")}
    >
      {label.name}
    </span>
  )
  return (
    <>
      {visible.map(renderLabel)}
      {remaining > 0 && (
        <EntryTagOverflow hiddenCount={remaining}>{labels.map(renderLabel)}</EntryTagOverflow>
      )}
    </>
  )
}

function LegacyEntrySemanticTags({
  entryId,
  className,
  compact = false,
  showAll = false,
}: {
  entryId: string
  className?: string
  compact?: boolean
  showAll?: boolean
}) {
  const result = useProcessingEntryResult(entryId)
  return (
    <span className={cn("inline-flex min-w-0 max-w-full flex-wrap items-center gap-1", className)}>
      {result && <ProcessingSignals signals={result} compact />}
      <EntrySemanticTagList
        tags={result?.semanticTags}
        entities={result?.semanticEntities}
        className={className}
        compact={compact}
        showAll={showAll}
      />
    </span>
  )
}

export function EntrySemanticTagList({
  tags = [],
  entities = [],
  className,
  compact = false,
  showAll = false,
}: {
  tags?: readonly SemanticTagId[]
  entities?: readonly SemanticEntity[]
  className?: string
  compact?: boolean
  showAll?: boolean
}) {
  // 标签编号含冒号，翻译时保留完整键名；组合只改变展示，不改写判断。
  const { t } = useTranslation("app")
  const groups = buildSemanticTagGroups(tags)
  const labels = [
    ...groups.map((group) => ({
      id: group.join("/"),
      label: group.map((tag) => t(`semantic.tag.${tag}`, { nsSeparator: false })).join("-"),
      title: group
        .map((tag) => t(`semantic.definition.${tag}`, { nsSeparator: false }))
        .join(" · "),
      entity: false,
    })),
    ...[...new Map(entities.map((entity) => [semanticEntityId(entity), entity])).values()].map(
      (entity) => ({
        id: `entity/${semanticEntityId(entity)}`,
        label: entityLabel(entity),
        title: entityLabel(entity),
        entity: true,
      }),
    ),
  ]
  if (!labels.length) return null
  // 标签与主实体各保留两个，窄栏各显示一个；展开后所有名称可换行，不截断长名称。
  const visible = showAll
    ? labels
    : [
        ...labels.filter((label) => !label.entity).slice(0, 2),
        ...labels.filter((label) => label.entity).slice(0, 2),
      ]
  const narrowCount = Math.min(groups.length, 1) + Math.min(labels.length - groups.length, 1)
  const hiddenCount = labels.length - visible.length
  const showMore = !showAll && labels.length > (compact ? narrowCount : visible.length)
  const renderLabel = (label: (typeof labels)[number], index: number, collapsed: boolean) => (
    <span
      key={label.id}
      className={cn(
        tagClass,
        label.entity && "bg-fill-quaternary",
        compact && collapsed && index === 1 && "hidden @[500px]:inline",
      )}
      title={label.title}
    >
      {label.label}
    </span>
  )
  return (
    <span className={cn("inline-flex min-w-0 max-w-full flex-wrap items-center gap-1", className)}>
      {visible.map((label, index) =>
        renderLabel(label, label.entity ? index - Math.min(groups.length, 2) : index, !showAll),
      )}
      {showMore && (
        <EntryTagOverflow
          hiddenCount={hiddenCount}
          narrowHiddenCount={compact ? labels.length - narrowCount : undefined}
        >
          {labels.map((label, index) => renderLabel(label, index, false))}
        </EntryTagOverflow>
      )}
    </span>
  )
}
