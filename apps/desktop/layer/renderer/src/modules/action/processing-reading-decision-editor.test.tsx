// @vitest-environment jsdom
import { semanticTagIds } from "@follow/information-core"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"

import { ProcessingActionEditor } from "./processing-action-editor"

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("./processing-preset-picker", () => ({ ProcessingPresetPicker: () => null }))

describe("reading decision editor", () => {
  it("新增内容分类隐藏旧选择，旧动作仍可编辑标签", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    const onChange = vi.fn()
    const render = async (actions: Parameters<typeof ProcessingActionEditor>[0]["actions"]) =>
      act(async () =>
        root.render(
          <ProcessingActionEditor
            actions={actions}
            onChange={onChange}
            sources={[]}
            tags={[]}
            listMemberships={[]}
          />,
        ),
      )
    await render([])
    const add = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "processing.add_classify",
    )!
    await act(async () => add.click())
    const actions = onChange.mock.lastCall![0]
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ type: "ai_classify", engine: "content" })
    expect(actions[0].tagIds).toEqual([...semanticTagIds])
    await render(actions)
    expect(container.textContent).toContain("processing.content_classify_hint")
    expect(container.querySelector('[aria-label="processing.semantic_picker.remove"]')).toBeNull()
    // 未迁移的分类保持旧编辑方式，不在编辑过程中自动启用内容引擎。
    const legacy = [{ type: "ai_classify" as const, tagIds: [...semanticTagIds] }]
    await render(legacy)
    const remove = container.querySelector<HTMLButtonElement>(
      '[aria-label="processing.semantic_picker.remove"]',
    )!
    await act(async () => remove.click())
    expect(onChange.mock.lastCall![0][0]).toEqual({
      type: "ai_classify",
      tagIds: semanticTagIds.slice(1),
    })
    await act(async () => root.unmount())
    container.remove()
  })
  it("分别编辑可见性和参与综述，清除显式值保留继承语义", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    const onChange = vi.fn()
    await act(async () =>
      root.render(
        <ProcessingActionEditor
          actions={[
            { type: "reading_decision", visibility: "hide", aggregationEligibility: "deny" },
          ]}
          onChange={onChange}
          sources={[]}
          tags={[]}
          listMemberships={[]}
        />,
      ),
    )
    const [visibility, aggregation] = container.querySelectorAll("select")
    expect(visibility!.value).toBe("hide")
    expect(aggregation!.value).toBe("deny")
    await act(async () => {
      visibility!.value = ""
      visibility!.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(onChange).toHaveBeenLastCalledWith([
      { type: "reading_decision", aggregationEligibility: "deny" },
    ])
    await act(async () => {
      aggregation!.value = "allow"
      aggregation!.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(onChange).toHaveBeenLastCalledWith([
      { type: "reading_decision", visibility: "hide", aggregationEligibility: "allow" },
    ])
    await act(async () => root.unmount())
    container.remove()
  })
})
