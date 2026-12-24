import { useEffect, useState, type ReactNode } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { Menu } from 'lucide-react'
import { cn } from '@/lib/utils'
import PasswordExpiryBanner from './PasswordExpiryBanner'

/** Cadre des espaces plateforme et cabinet : menu fixe en grand écran, tiroir sur téléphone et tablette. */
export default function DarkShell({ title, menuLabel, children }: { title: string; menuLabel: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const { pathname } = useLocation()
  useEffect(() => { setOpen(false) }, [pathname])
  return (
    <div className="flex h-screen flex-col overflow-hidden lg:flex-row">
      <header className="flex shrink-0 items-center gap-3 bg-slate-900 px-4 py-3 text-white lg:hidden">
        <button type="button" aria-label={menuLabel} aria-expanded={open} onClick={() => setOpen(true)} className="rounded-md p-1.5 hover:bg-slate-800">
          <Menu className="h-5 w-5" />
        </button>
        <span className="truncate text-sm font-semibold">{title}</span>
      </header>
      {open && <div data-testid="shell-overlay" className="fixed inset-0 z-40 bg-black/50 lg:hidden" onClick={() => setOpen(false)} />}
      <aside className={cn(
        'fixed inset-y-0 left-0 z-50 flex h-full w-64 shrink-0 flex-col overflow-y-auto border-r border-border bg-slate-900 text-white transition-transform',
        'lg:visible lg:static lg:translate-x-0', open ? 'translate-x-0' : 'invisible -translate-x-full',
      )}>
        {children}
      </aside>
      <main className="min-w-0 flex-1 overflow-auto bg-background">
        <PasswordExpiryBanner />
        <Outlet />
      </main>
    </div>
  )
}
