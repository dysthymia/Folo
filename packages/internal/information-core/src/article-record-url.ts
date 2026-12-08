// 排除可能用于登录或签名的链接，避免凭据进入查询地址与记录索引。
export function hasSensitiveArticleUrl(url: URL): boolean {
  if (url.username || url.password) return true
  for (const name of url.searchParams.keys()) {
    if (
      /token|passw|secret|credential|signature|^sig$|api[-_]?key|^key$|^auth|^x-amz-|^x-goog-/iu.test(
        name,
      )
    )
      return true
  }
  return false
}
