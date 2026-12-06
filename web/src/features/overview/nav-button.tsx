import type { ReactNode } from "react"
import { useNavigate } from "react-router"
import { Button, type ButtonProps } from "@/components"

/**
 * A Button that navigates. The shared Button cannot render `asChild` yet
 * (it always renders a loading icon beside its children), so feature code uses
 * this small wrapper instead of slotting a Link into the button.
 */
export function NavButton({
  to,
  children,
  ...props
}: Omit<ButtonProps, "onClick"> & { to: string; children: ReactNode }) {
  const navigate = useNavigate()
  return (
    <Button {...props} onClick={() => navigate(to)}>
      {children}
    </Button>
  )
}
