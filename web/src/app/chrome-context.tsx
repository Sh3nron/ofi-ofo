import * as React from "react"

/**
 * Slots for chrome that a feature owns. Phase B's Devices agent can replace
 * the default Requests bell with its live popover without editing the shell:
 *
 *   const chrome = useAppChrome()
 *   useEffect(() => chrome.setBell(<RequestsBell />), [])
 *
 * The badge defaults to the pending-requests query; a feature may override it.
 */
export interface AppChromeValue {
  bell: React.ReactNode | null
  setBell: (node: React.ReactNode | null) => void
  badge: number | null
  setBadge: (count: number | null) => void
}

const AppChromeContext = React.createContext<AppChromeValue | null>(null)

export function AppChromeProvider({ children }: { children: React.ReactNode }) {
  const [bell, setBell] = React.useState<React.ReactNode | null>(null)
  const [badge, setBadge] = React.useState<number | null>(null)
  const value = React.useMemo(
    () => ({ bell, setBell, badge, setBadge }),
    [bell, badge]
  )
  return (
    <AppChromeContext.Provider value={value}>
      {children}
    </AppChromeContext.Provider>
  )
}

export function useAppChrome(): AppChromeValue {
  const value = React.useContext(AppChromeContext)
  if (!value) {
    throw new Error("useAppChrome must be used inside AppChromeProvider")
  }
  return value
}
