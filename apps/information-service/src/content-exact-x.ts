import { originalUrlIdentity, xPostId } from "./content-identity"

const hosts = ["x.com", "twitter.com"].flatMap((host) =>
  ["", "www.", "mobile."].map((prefix) => `${prefix}${host}`),
)

export function verifiedXPostId(value: string | null | undefined) {
  return xPostId({ url: originalUrlIdentity(value) })
}

// SQLite 先按可信站点和状态号索引召回；真正入组仍逐条核对官方原帖路径。
export function xPostIdentityFilter(column = "identity_key") {
  return `(${hosts
    .flatMap((host) =>
      ["https", "http"].map((scheme) => `${column} GLOB '${scheme}://${host}/*/status/*'`),
    )
    .join(" OR ")})`
}

export function xPostIdentityKey(column = "identity_key") {
  const hostAndPath = `substr(${column},instr(${column},'://')+3)`
  const path = `substr(${hostAndPath},instr(${hostAndPath},'/')+1)`
  const tail = `substr(${path},instr(${path},'/status/')+8)`
  return `substr(${tail},1,instr(replace(${tail},'?','/')||'/','/')-1)`
}
