// 本地读取逐条列出，不能把同一路径的发布、试运行或外部同步操作当成只读查询。
const localGetPaths = [
  /^(?:automation\/(?:editor|status|debug)|configuration(?:\/effective)?)$/u,
  /^(?:rules(?:\/[^/]+)?|global-instructions|subscription-tags|source-tags)$/u,
  /^(?:schedule|runs|inputs|rule-set-releases(?:\/\d+)?)$/u,
  /^(?:reading-snapshot|research-pack\/[^/]+|research-packs(?:\/[^/]+)?)$/u,
  /^stories(?:\/[^/]+(?:\/revisions\/\d+|\/split-preview)?)?$/u,
  // 新标签GET只读取状态；会排队调用模型的POST不属于只读授权。
  /^processing\/(?:model-catalog|model-settings|decisions-settings|decisions-audit|roles|entry-results|article-records|semantic-tags|content-tags|entries)$/u,
  /^processing\/entries\/\d+(?:\/(?:explanation|semantics|events|duplicates))?$/u,
  // 新去重只有角色和重复组可用只读票据，恢复路径始终要求正常登录。
  /^processing\/content-dedupe\/(?:roles|entries\/\d+\/duplicates)$/u,
  // 发布列表只读取缓存；原文恢复路径不进入只读许可。
  /^processing\/content-stories(?:\/(?:cts_[a-f0-9]+|publications))?$/u,
  // 汇总详情仅用当前本地主题索引，单独读态与收藏仍走原有写入接口。
  /^processing\/content-roundups\/ctr_[a-f0-9]+$/u,
  /^processing\/events(?:\/[^/]+(?:\/members)?)?$/u,
  /^processing\/stories\/[^/]+\/(?:digest|reader-state)$/u,
  /^processing\/(?:generated-feeds|generated-feed\/(?:stats|items|entries\/[^/]+))$/u,
  /^(?:feedback|diagnostics|integrations\/settings|exports(?:\/[^/]+)?|x\/(?:settings|queries))$/u,
]

const localPostPaths = [
  /^(?:rules\/preview|rule-set-releases\/preview|reading-snapshot(?:\/refresh)?)$/u,
  /^processing\/(?:semantics\/query|events(?:\/[^/]+\/members)?)$/u,
  /^processing\/entries\/\d+\/duplicates$/u,
  /^processing\/content-dedupe\/entries\/\d+\/duplicates$/u,
  /^processing\/stories\/[^/]+\/digest$/u,
  /^processing\/generated-feed\/(?:items|locate)$/u,
]

export function isLocalInformationRead(method: string, path: string, body?: unknown): boolean {
  const verb = method.toUpperCase()
  // 权限按路径判定，读取的筛选和修订参数不应误触发官方登录请求。
  const pathname = path.split(/[?#]/u, 1)[0]!
  if (/^\/information\/api\/(?:snapshot|settings)$/u.test(pathname))
    return (verb === "GET" || verb === "POST") && body === undefined
  const route = pathname.replace(/^\/information\/v1\//u, "").replace(/^\//u, "")
  if (
    route === "processing/generated-feed/items" &&
    body !== null &&
    typeof body === "object" &&
    "mode" in body &&
    body.mode === "collections" &&
    "refresh" in body &&
    body.refresh === true
  )
    // 官方收藏的显式刷新实际会联网，不能混入离线读取路径。
    return false
  return (verb === "GET" ? localGetPaths : verb === "POST" ? localPostPaths : []).some((pattern) =>
    pattern.test(route),
  )
}
