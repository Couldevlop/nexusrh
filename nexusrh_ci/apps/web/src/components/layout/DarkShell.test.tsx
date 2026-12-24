import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'

vi.mock('./PasswordExpiryBanner', () => ({ default: () => null }))
import DarkShell from './DarkShell'

afterEach(() => cleanup())

describe('DarkShell', () => {
  it('ouvre le menu sur petit écran, le ferme au clic à côté et au changement de page', () => {
    render(
      <MemoryRouter initialEntries={['/a']}>
        <Routes>
          <Route element={<DarkShell title="Portail" menuLabel="Menu"><Link to="/b">Vers B</Link></DarkShell>}>
            <Route path="/a" element={<p>Page A</p>} /><Route path="/b" element={<p>Page B</p>} />
          </Route>
        </Routes>
      </MemoryRouter>)
    const button = screen.getByLabelText('Menu')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(button)
    fireEvent.click(screen.getByTestId('shell-overlay'))
    expect(screen.queryByTestId('shell-overlay')).toBeNull()
    fireEvent.click(button)
    fireEvent.click(screen.getByText('Vers B'))
    expect(screen.getByText('Page B')).toBeTruthy()
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })
})
