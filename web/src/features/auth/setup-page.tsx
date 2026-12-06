import * as React from "react"
import { useNavigate } from "react-router"
import { ShieldCheck } from "lucide-react"
import { useMutation } from "@tanstack/react-query"
import { ApiError, api } from "@/lib/api"
import { queryClient, queryKeys } from "@/lib/query"
import { useSetupInfo } from "@/lib/queries"
import { Button, CopyField, Field, IconTile } from "@/components"
import { AuthLayout, FormError } from "./auth-layout"

const SETUP_COMMAND = "ofi-ofo setup-token"
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{2,40}$/
const USERNAME_HELP =
  "2–40 letters, numbers, dots, dashes or underscores."
const USERNAME_ERROR =
  "Use 2 to 40 letters, numbers, dots, dashes or underscores."
const PASSWORD_HELP = "10 or more characters"
const PASSWORD_ERROR = "Use at least 10 characters."
const CODE_ERROR =
  "Enter the setup code. Run ofi-ofo setup-token on the gateway if you don't have it."
const CODE_REJECTED =
  "That code didn't work. Run ofi-ofo setup-token on the gateway for a new one."

type FieldName = "code" | "username" | "password"

interface FieldError {
  field: FieldName | "general"
  message: string
}

function classifyError(error: unknown): FieldError {
  if (error instanceof ApiError) {
    const message = error.message
    const lower = message.toLowerCase()
    if (error.status === 409) {
      return {
        field: "general",
        message:
          "Setup has already been completed. Sign in with the account you already created.",
      }
    }
    if (lower.includes("token")) return { field: "code", message: CODE_REJECTED }
    if (lower.includes("username")) {
      return { field: "username", message: USERNAME_ERROR }
    }
    if (lower.includes("password")) {
      return { field: "password", message: PASSWORD_ERROR }
    }
    return { field: "general", message }
  }
  return {
    field: "general",
    message: "Couldn't create the account. Check the connection and try again.",
  }
}

/**
 * First run: create the owner account. On the gateway itself the server hands
 * us the setup token, so the code field is replaced by a verified notice.
 */
export function SetupPage() {
  const setup = useSetupInfo()
  const navigate = useNavigate()

  const serverToken = setup.data?.setupToken
  const [code, setCode] = React.useState("")
  const [username, setUsername] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [showPassword, setShowPassword] = React.useState(false)
  const [showCodeHelp, setShowCodeHelp] = React.useState(false)
  const [codeTouched, setCodeTouched] = React.useState(false)
  const [usernameTouched, setUsernameTouched] = React.useState(false)
  const [passwordTouched, setPasswordTouched] = React.useState(false)
  const [pasteNotice, setPasteNotice] = React.useState<string | null>(null)
  const [formError, setFormError] = React.useState<FieldError | null>(null)
  const codeRef = React.useRef<HTMLInputElement>(null)

  const needsCode = !serverToken
  const usernameValid = USERNAME_PATTERN.test(username)
  const passwordValid = password.length >= 10 && password.length <= 200
  const codeValid = !needsCode || code.trim().length > 0
  const canSubmit = usernameValid && passwordValid && codeValid

  const mutation = useMutation({
    mutationFn: (body: { token: string; username: string; password: string }) =>
      api.post<{ ok: true }>("/api/setup", body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.setup })
      navigate("/overview", { replace: true })
    },
    onError: async (error: unknown) => {
      const classified = classifyError(error)
      setFormError(classified)
      if (error instanceof ApiError && error.status === 409) {
        // The gateway was claimed in another tab: let the boot gate move on.
        await queryClient.invalidateQueries({ queryKey: queryKeys.setup })
      }
    },
  })

  // A server field error makes that field visibly wrong, even if untouched.
  const errorFor = (field: FieldName): string | undefined =>
    formError?.field === field ? formError.message : undefined

  const usernameError =
    errorFor("username") ??
    (usernameTouched && username.length > 0 && !usernameValid
      ? USERNAME_ERROR
      : undefined)
  const usernameSuccess =
    !usernameError && usernameTouched && usernameValid ? "Looks good" : undefined

  const passwordError =
    errorFor("password") ??
    (passwordTouched && password.length > 0 && !passwordValid
      ? PASSWORD_ERROR
      : undefined)
  const passwordSuccess =
    !passwordError && passwordTouched && password.length > 0 && passwordValid
      ? PASSWORD_HELP
      : undefined

  const codeError =
    errorFor("code") ??
    (codeTouched && needsCode && code.trim().length === 0
      ? CODE_ERROR
      : undefined)

  function clearFormError(field: FieldName) {
    setFormError((current) =>
      current && current.field === field ? null : current
    )
  }

  async function pasteCode() {
    setPasteNotice(null)
    try {
      const text = await navigator.clipboard.readText()
      if (text.trim()) {
        setCode(text.trim())
        setCodeTouched(true)
        clearFormError("code")
        return
      }
      setPasteNotice("The clipboard is empty. Copy the code first.")
    } catch {
      setPasteNotice(
        "Couldn't read the clipboard. Press Ctrl+V (⌘V on a Mac) in the field."
      )
    }
    codeRef.current?.focus()
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setCodeTouched(true)
    setUsernameTouched(true)
    setPasswordTouched(true)
    setFormError(null)
    if (!canSubmit) return
    const token = serverToken ?? code.trim()
    mutation.mutate({ token, username, password })
  }

  const generalError =
    formError && formError.field === "general" ? formError.message : null

  return (
    <AuthLayout
      title="Set up your gateway"
      description="Create the owner account. It's the only account that can open this dashboard."
    >
      <form onSubmit={onSubmit} noValidate>
        {serverToken ? (
          <div className="mt-5 flex items-start gap-3 rounded-xl border border-ok/30 bg-ok-bg px-3.5 py-3">
            <IconTile icon={ShieldCheck} tone="ok" size="md" />
            <div className="min-w-0">
              <p className="text-small font-semibold text-ink">
                This computer is verified
              </p>
              <p className="mt-0.5 text-caption text-ink-2">
                You're on the gateway itself, so no setup code is needed.
              </p>
            </div>
          </div>
        ) : (
          <div className="mt-5">
            <Field
              ref={codeRef}
              label="Setup code"
              value={code}
              onChange={(event) => {
                setCode(event.target.value)
                setCodeTouched(true)
                clearFormError("code")
              }}
              placeholder="Paste the code from the gateway"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="mono pr-20"
              error={codeError}
              hint={pasteNotice ?? undefined}
              trailing={
                <Button
                  size="sm"
                  variant="ghost"
                  className="px-2 text-ink-2"
                  onClick={() => void pasteCode()}
                >
                  Paste
                </Button>
              }
            />
            <p className="mt-3 text-caption text-ink-2">
              Shown in the gateway's log at first start. To see it again, run
              this on the gateway:
            </p>
            <CopyField
              value={SETUP_COMMAND}
              label={`Copy the ${SETUP_COMMAND} command`}
              className="mt-2"
            />
          </div>
        )}

        <div className="mt-5 space-y-4">
          <Field
            label="Username"
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              setUsernameTouched(true)
              clearFormError("username")
            }}
            onBlur={() => setUsernameTouched(true)}
            placeholder={USERNAME_HELP}
            autoFocus={Boolean(serverToken)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            error={usernameError}
            success={usernameSuccess}
            hint={USERNAME_HELP}
          />
          <Field
            label="Password"
            type={showPassword ? "text" : "password"}
            value={password}
            onChange={(event) => {
              setPassword(event.target.value)
              setPasswordTouched(true)
              clearFormError("password")
            }}
            onBlur={() => setPasswordTouched(true)}
            placeholder={PASSWORD_HELP}
            autoComplete="new-password"
            error={passwordError}
            success={passwordSuccess}
            hint={PASSWORD_HELP}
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

        {generalError ? <FormError>{generalError}</FormError> : null}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="mt-6 w-full"
          disabled={!canSubmit}
          loading={mutation.isPending}
        >
          Create Account
        </Button>

        <div className="mt-4 text-center text-caption text-ink-2">
          {serverToken ? (
            <>
              Opening this from another device?{" "}
              <button
                type="button"
                className="font-semibold text-brand-2 underline-offset-2 hover:underline"
                aria-expanded={showCodeHelp}
                onClick={() => setShowCodeHelp((shown) => !shown)}
              >
                See how
              </button>
            </>
          ) : (
            "Create Account turns on when every field is filled in correctly."
          )}
        </div>

        {serverToken && showCodeHelp ? (
          <div className="mt-3 rounded-xl border border-line bg-surface-inset p-3.5">
            <p className="text-caption text-ink-2">
              Open this gateway's address from the other device, then run this
              on the gateway to get the setup code:
            </p>
            <CopyField
              value={SETUP_COMMAND}
              label={`Copy the ${SETUP_COMMAND} command`}
              className="mt-2"
            />
          </div>
        ) : null}
      </form>
    </AuthLayout>
  )
}
