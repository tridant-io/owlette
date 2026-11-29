import * as React from "react"

import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

interface SwitchRowProps {
  /** the switch's id, which the label points at */
  id: string
  label: React.ReactNode
  description?: React.ReactNode
  className?: string
  /** the switch itself, so each row keeps its own handler and name */
  children: React.ReactNode
}

/**
 * an on/off setting: the switch first, its label right beside it and a line
 * under the label. every setting's switch is one of these, so a switch never
 * sits across a panel from what it names (owner, 2026-11-28).
 */
function SwitchRow({ id, label, description, className, children }: SwitchRowProps) {
  return (
    <div className={cn("flex items-start gap-2 sm:gap-4", className)}>
      {children}
      {/* top-aligned, so a long line under the label never drags the switch off the
          label's line; pt-0.5 centres the label on the taller switch. space-y-1.5 keeps
          the line under the label clear of it, as the desktop app's row does */}
      <div className="min-w-0 space-y-1.5 pt-0.5">
        <Label htmlFor={id} className="text-foreground wrap-anywhere">
          {label}
        </Label>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
    </div>
  )
}

export { SwitchRow }
