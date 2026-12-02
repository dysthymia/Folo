import {
  useLocalActionHydration,
  useLocalActionSilenceProcessor,
} from "@follow/store/action/local-hooks"
import { useWhoami } from "@follow/store/user/hooks"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"

export const LocalActionProvider = () => {
  const user = useWhoami()

  useLocalActionHydration(user?.id)
  // 仅本机自定义规则界面启用屏蔽后的跨端已读同步。
  useLocalActionSilenceProcessor(isLocalFoloHost() ? user?.id : undefined)

  return null
}
