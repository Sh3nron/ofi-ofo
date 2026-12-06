import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { api } from "./api"
import { queryKeys } from "./query"

/** The part of a tool we need to show its plain-language name. */
export interface NamedTool {
  name: string
  title: string
}

/**
 * Plain-language tool names come from the tool registry (`/api/tools`), not
 * from the raw name. Every surface that lists Activity uses this mapping, so
 * "adb_screenshot" reads as "Take a screenshot" everywhere.
 */
export function toolTitleMap(
  tools: readonly NamedTool[] | undefined
): Map<string, string> {
  const titles = new Map<string, string>()
  for (const tool of tools ?? []) {
    if (!titles.has(tool.name)) titles.set(tool.name, tool.title)
  }
  return titles
}

/** Last-resort readable text when the registry has no title for a name. */
export function humanizeToolName(name: string): string {
  const text = name.replace(/[_:]+/g, " ").replace(/\s+/g, " ").trim()
  if (!text) return name
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function toolLabel(
  name: string,
  titles: ReadonlyMap<string, string>
): string {
  return titles.get(name) ?? humanizeToolName(name)
}

/** Where the call came in from, in plain words (no "cloud"/"local"). */
export function connectionLabel(via: "local" | "cloud" | undefined): string {
  return via === "cloud" ? "Remote" : "This network"
}

/** Shared tool-name lookup. The `/api/tools` cache is shared with Settings. */
export function useToolTitles() {
  const query = useQuery({
    queryKey: queryKeys.tools,
    queryFn: ({ signal }) =>
      api.get<{ tools: NamedTool[] }>("/api/tools", signal),
    staleTime: 5 * 60_000,
  })
  const titles = React.useMemo(
    () => toolTitleMap(query.data?.tools),
    [query.data]
  )
  return {
    titles,
    label: React.useCallback(
      (name: string) => toolLabel(name, titles),
      [titles]
    ),
    loading: query.isPending,
  }
}
