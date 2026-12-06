import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router"
import { Globe, KeyRound, LogOut, Monitor, Sparkles } from "lucide-react"
import {
  Button,
  Field,
  IconTile,
  ListGroup,
  ListRow,
  StatusPill,
  SkeletonList,
  toastError,
  toastSuccess,
} from "@/components"
import { api, ApiError, clearSessionExpired } from "@/lib/api"
import { useSessionInfo } from "@/lib/queries"
import { formatDateTime, relativeTime } from "@/lib/format"
import { useOnboarding, useSessions } from "./data"
import { Note, PaneHeading, SectionCard } from "./shared"

export function AccountPane() {
  const session = useSessionInfo()
  const sessions = useSessions()
  const onboarding = useOnboarding()
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  const [current, setCurrent] = React.useState("")
  const [next, setNext] = React.useState("")
  const [currentError, setCurrentError] = React.useState<string | null>(null)
  const [nextError, setNextError] = React.useState<string | null>(null)

  const nextValid = next.length >= 10 && next.length <= 200
  const canSubmit = Boolean(current) && nextValid

  const changePassword = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>("/api/password", { current, next }),
    onSuccess: () => {
      setCurrent("")
      setNext("")
      setCurrentError(null)
      setNextError(null)
      void queryClient.invalidateQueries({ queryKey: ["settings", "sessions"] })
      toastSuccess("Password changed.", "Every other session was signed out. This browser stays signed in.")
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Couldn't change the password."
      if (error instanceof ApiError && error.status === 401) setCurrentError(message)
      else setNextError(message)
    },
  })

  const signOutOthers = useMutation({
    mutationFn: () => api.delete<{ ok: boolean; signedOut: number }>("/api/sessions/others"),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ["settings", "sessions"] })
      toastSuccess(
        data.signedOut === 1 ? "Signed out 1 other session." : `Signed out ${data.signedOut} other sessions.`
      )
    },
    onError: (error) => {
      toastError("Couldn't sign out other sessions.", error instanceof Error ? error.message : undefined)
    },
  })

  const showSetup = useMutation({
    mutationFn: () => api.put<{ dismissed: boolean }>("/api/onboarding", { dismissed: false }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings", "onboarding"] })
      void queryClient.invalidateQueries({ queryKey: ["onboarding"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      toastSuccess("The Get set up card is back on Overview.")
    },
    onError: (error) => {
      toastError("Couldn't show the setup guide.", error instanceof Error ? error.message : undefined)
    },
  })

  const signOut = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>("/api/logout"),
    onSuccess: () => {
      clearSessionExpired()
      queryClient.clear()
      navigate("/signin", { replace: true })
    },
    onError: (error) => {
      toastError("Couldn't sign out.", error instanceof Error ? error.message : "Try again in a moment.")
    },
  })

  const entries = sessions.data ?? []
  const others = entries.filter((entry) => !entry.current).length

  return (
    <div className="space-y-5">
      <PaneHeading
        title="Account"
        description={
          session.data?.username
            ? `Signed in as ${session.data.username}. This is the owner account for this gateway.`
            : "The owner account for this gateway."
        }
      />

      <SectionCard
        title="Change password"
        description="Use at least 10 characters. A password manager is ideal."
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!canSubmit || changePassword.isPending) return
            changePassword.mutate()
          }}
        >
          <Field
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => {
              setCurrent(event.target.value)
              setCurrentError(null)
            }}
            error={currentError ?? undefined}
          />
          <Field
            label="New password"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(event) => {
              setNext(event.target.value)
              setNextError(null)
            }}
            error={nextError ?? undefined}
            success={next.length > 0 && nextValid ? "10 or more characters" : undefined}
            hint={
              next.length > 0 && !nextValid
                ? "Use 10 to 200 characters."
                : "Other sessions will be signed out. This browser stays signed in."
            }
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-caption text-ink-3">
              <KeyRound className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />
              You won't be signed out of this browser.
            </p>
            <Button type="submit" variant="primary" disabled={!canSubmit} loading={changePassword.isPending}>
              Change Password
            </Button>
          </div>
        </form>
      </SectionCard>

      <SectionCard
        title="Sessions"
        description="Browsers signed in as the owner. Sign out anything you don't recognize."
      >
        {sessions.isPending ? (
          <SkeletonList rows={2} />
        ) : entries.length === 0 ? (
          <p className="text-small text-ink-2">No signed-in sessions were found.</p>
        ) : (
          <ListGroup label="Signed-in sessions">
            {entries.map((entry) => (
              <ListRow
                key={entry.id}
                leading={
                  <IconTile
                    icon={entry.current ? Monitor : Globe}
                    tone={entry.current ? "violet" : "neutral"}
                    size="sm"
                  />
                }
                title={entry.current ? "This browser" : "Another browser"}
                subtitle={
                  <>
                    Started {relativeTime(entry.createdAt)}
                    {entry.lastSeenAt ? ` · Last active ${relativeTime(entry.lastSeenAt)}` : ""}
                  </>
                }
                trailing={
                  entry.current ? (
                    <StatusPill tone="ok">This browser</StatusPill>
                  ) : (
                    <span className="mono text-caption text-ink-3">{entry.id.slice(-6)}</span>
                  )
                }
              />
            ))}
          </ListGroup>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-caption text-ink-3">
            {sessions.data?.[0]
              ? `Newest session started ${formatDateTime(sessions.data[0].createdAt)}.`
              : "Sessions expire after 7 days without use."}
          </p>
          <Button
            variant="outline"
            disabled={others === 0 || signOutOthers.isPending}
            loading={signOutOthers.isPending}
            onClick={() => signOutOthers.mutate()}
          >
            Sign Out Other Sessions
          </Button>
        </div>
        {others > 0 ? (
          <Note tone="info">
            {others === 1
              ? "One other browser is signed in. Signing it out asks it for the password again."
              : `${others} other browsers are signed in. Signing them out asks each for the password again.`}
          </Note>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Setup guide"
        description="The Get set up card on Overview walks through adding a device, creating an agent and connecting it."
        actions={
          <Button
            variant="outline"
            onClick={() => showSetup.mutate()}
            loading={showSetup.isPending}
            disabled={onboarding.data?.dismissed === false}
          >
            <Sparkles className="size-4" aria-hidden />
            {onboarding.data?.dismissed === false ? "Showing on Overview" : "Show Setup Guide"}
          </Button>
        }
      >
        <p className="text-small text-ink-2">
          {onboarding.data?.dismissed === false
            ? "The setup checklist is visible on Overview now."
            : "If you skipped setup earlier, bring the checklist back here. Steps tick themselves as you do the real tasks."}
        </p>
      </SectionCard>

      <SectionCard title="Sign out" description="End this browser session. Other sessions stay signed in.">
        <div className="flex justify-end">
          <Button variant="danger" onClick={() => signOut.mutate()} loading={signOut.isPending}>
            <LogOut className="size-4" aria-hidden />
            Sign Out
          </Button>
        </div>
      </SectionCard>
    </div>
  )
}
