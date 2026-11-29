import type { ReactNode } from 'react'
import { Label } from '@/components/ui/label'

/**
 * One row of a settings page: a label and its control on the right. A switch
 * goes in a SwitchRow instead, right before its label.
 */
export function SettingsRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <Label className="leading-snug">{label}</Label>
      {children}
    </div>
  )
}
