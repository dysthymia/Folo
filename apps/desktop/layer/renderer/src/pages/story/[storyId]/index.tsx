import { IN_ELECTRON } from "@follow/shared/constants"
import { cn } from "@follow/utils/utils"
import { useParams } from "react-router"

import { NativeReaderProvider } from "~/modules/information/native-reader-provider"
import { NativeReaderContent } from "~/modules/information/NativeReaderContent"
import { NativeStoryHeader } from "~/modules/information/NativeStoryHeader"

const scope = { mode: "stories" } as const

// 独立页面沿用账号、正文和版本读态流程；不挂载订阅列表或触发生成。
export function Component() {
  const { storyId } = useParams<{ storyId: string }>()
  return (
    <NativeReaderProvider enabled={!!storyId} scope={scope} standaloneStoryId={storyId}>
      <main
        // 独立页没有订阅栏为系统窗口按钮留位，桌面端单独保留标题栏高度。
        className={cn(
          "flex size-full min-h-0 flex-col bg-background text-text",
          IN_ELECTRON && "pt-12",
        )}
      >
        <NativeStoryHeader />
        <NativeReaderContent entryId="" className="min-h-0 flex-1" />
      </main>
    </NativeReaderProvider>
  )
}
