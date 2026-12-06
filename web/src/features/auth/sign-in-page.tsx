import * as React from "react"
import { Clock } from "lucide-react"
import { useMutation } from "@tanstack/react-query"
import {
  ApiError,
  api,
  clearSessionExpired,
  peekReturnRoute,
  sessionExpired,
} from "@/lib/api"
import { queryClient, queryKeys } from "@/lib/query"
import { Button, Field } from "@/components"
import { AuthLayout, FormError } from "./auth-layout"

const ROUTE_LABELS: ReadonlyArray<[string, string]> = [
  ["/overview", "Overview"],
  ["/agents", "Agents"],
  ["/devices", "Devices"],
  ["/requests", "Requests"],
  ["/activity", "Activity"],
  ["/settings", "Settings"],
]

/** Plain-language name for the screen sign-in will return to. */
function returnRouteLabel(route: string): string {
  const path = route.split("?")[0] ?? route
  const match = ROUTE_LABELS.find(
    ([prefix]) => path === prefix || path.startsWith(`${prefix}/`)
  )
  return match?.[1] ?? "the dashboard"
}

function signInError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      // The gateway says how long to wait ("Wait a minute."); repeat it as a fix.
      return /minute/i.test(error.message)
        ? "Too many attempts. Try again in a minute."
        : error.message
    }
    if (error.status === 401) {
      return "That username or password didn't work. Check both and try again."
    }
    return error.message
  }
  return "Couldn't sign in. Check the connection and try again."
}

/** Returning user sign-in; restores the route the boot gate remembered. */
export function SignInPage() {
  const [expired] = React.useState(() => sessionExpired())
  const [returnTo] = React.useState(() => peekReturnRoute())
  const [username, setUsername] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [showPassword, setShowPassword] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const mutation = useMutation({
    mutationFn: (body: { username: string; password: string }) =>
      api.post<{ ok: true }>("/api/login", body),
    onSuccess: async () => {
      clearSessionExpired()
      // The boot gate consumes the remembered route and navigates there.
      await queryClient.invalidateQueries({ queryKey: queryKeys.setup })
    },
    onError: (failure: unknown) => {
      setError(signInError(failure))
    },
  })

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    if (!username || !password) return
    mutation.mutate({ username, password })
  }

  return (
    <AuthLayout title="Welcome back">
      <form onSubmit={onSubmit} noValidate>
        {expired ? (
          <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn-bg px-3.5 py-3 text-small text-warn-ink">
            <Clock className="mt-0.5 size-4 flex-none" aria-hidden />
            <p>
              You were signed out after 7 days. Sign in to continue where you
              left off.
            </p>
          </div>
        ) : null}

        <div className="mt-5 space-y-4">
          <Field
            label="Username"
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              setError(null)
            }}
            autoFocus
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
          <Field
            label="Password"
            type={showPassword ? "text" : "password"}
            value={password}
            onChange={(event) => {
              setPassword(event.target.value)
              setError(null)
            }}
            autoComplete="current-password"
            trailing={
              <Button
                size="sm"
                variant="ghost"
                className="px-2 text-ink-2"
                aria-pressed={showPassword}
                onClick={() => setShowPassword((shown) => !shown)}
              >
                {showPassword ? "Hide" : "Show"}
              </Button>
            }
          />
        </div>

        {error ? <FormError>{error}</FormError> : null}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="mt-6 w-full"
          disabled={!username || !password}
          loading={mutation.isPending}
        >
          Sign In with Password
        </Button>

        <p className="mt-4 text-center text-caption text-ink-2">
          You'll return to{" "}
          <span className="font-semibold text-ink">
            {returnRouteLabel(returnTo)}
          </span>
          .
        </p>
      </form>
    </AuthLayout>
  )
}
