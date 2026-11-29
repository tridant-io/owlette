import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConfirmDialog } from './ConfirmDialog'

describe('ConfirmDialog', () => {
  it('opens focused on itself, not wearing a focus ring on cancel', () => {
    render(
      <ConfirmDialog
        request={{
          title: 'kill TouchDesigner?',
          description: 'it stops at once.',
          confirmLabel: 'kill',
          destructive: true,
          onConfirm: vi.fn(),
        }}
        onClose={vi.fn()}
      />,
    )

    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'kill TouchDesigner?' }))
  })
})
