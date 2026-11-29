import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SwitchRow } from './SwitchRow'
import { Switch } from '@/components/ui/switch'

describe('SwitchRow', () => {
  it('sets its hint 6px under the label, as the dashboard does', () => {
    render(
      <SwitchRow id="row" label="start on login" hint="the tray menu has the same switch.">
        <Switch id="row" />
      </SwitchRow>,
    )

    const text = screen.getByText('start on login').parentElement!
    expect(text.contains(screen.getByText('the tray menu has the same switch.'))).toBe(true)
    expect(text.className).toMatch(/(^|\s)gap-1\.5(\s|$)/)
  })
})
