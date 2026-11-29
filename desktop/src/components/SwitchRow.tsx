import type { ReactNode } from 'react'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

/**
 * An on/off setting: the switch first, its label right beside it and an optional
 * hint under the label, laid out as the web app's SwitchRow is (owner, 2026-11-28).
 * The label keeps SettingsRow's type, since the hoot mcp label runs long enough to wrap.
 */
export function SwitchRow({
  id,
  label,
  hint,
  className,
  children,
}: {
  /** the switch's id, which the label points at */
  id: string
  label: ReactNode
  hint?: ReactNode
  className?: string
  /** the switch itself, so each row keeps its own handler */
  children: ReactNode
}) {
  return (
    <div className={cn('flex items-start gap-2 sm:gap-4', className)}>
      {children}
      {/* 6px down to the hint, as web's SwitchRow sets it */}
      <div className="flex min-w-0 flex-col gap-1.5">
        <Label htmlFor={id} className="leading-snug">
          {label}
        </Label>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
    </div>
  )
}
