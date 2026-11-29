import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MissingPathDialog } from './MissingPathDialog'

describe('MissingPathDialog', () => {
  it('opens focused on itself, not wearing a focus ring on ok', () => {
    render(
      <MissingPathDialog
        missing={{
          field: 'exe_path',
          subject: 'proc-1',
          value: 'C:\\TouchDesigner\\bin\\TouchDesigner.exe',
          path: 'C:\\TouchDesigner\\bin\\TouchDesigner.exe',
          problem: 'missing',
          folder: 'C:\\',
          rest: '',
        }}
        processName="TouchDesigner"
        onClose={vi.fn()}
        onBrowse={vi.fn()}
      />,
    )

    expect(document.activeElement).toBe(screen.getByTestId('missing-path'))
  })
})
