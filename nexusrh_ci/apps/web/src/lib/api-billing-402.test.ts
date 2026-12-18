/**
 * Intercepteur 402 : un tenant verrouillé pour impayé reçoit
 * `402 { billingLocked: true, error }` sur ses écritures. On l'annonce
 * (événement + message) sans JAMAIS déconnecter : l'admin doit pouvoir régler.
 */
import { describe, it, expect, vi } from 'vitest'
import type { AxiosAdapter, AxiosError, InternalAxiosRequestConfig } from 'axios'
import { api } from './api'
import { useAuthStore } from '@/stores/authStore'

function rejectWith(status: number, data: unknown): AxiosAdapter {
  return (config: InternalAxiosRequestConfig) => Promise.reject({
    isAxiosError: true, config, response: { status, data, headers: {}, config, statusText: '' },
  } as unknown as AxiosError)
}

describe('api — réponse 402 billingLocked', () => {
  it('émet nexusrh:billing-locked avec le message et ne déconnecte pas', async () => {
    const logout = vi.fn()
    useAuthStore.setState({ token: 'jeton', logout } as never)
    const seen: string[] = []
    const onEvt = (e: Event) => seen.push((e as CustomEvent<{ message: string }>).detail.message)
    window.addEventListener('nexusrh:billing-locked', onEvt)
    api.defaults.adapter = rejectWith(402, { billingLocked: true, error: 'Compte en lecture seule' })
    await expect(api.post('/employees', {})).rejects.toBeTruthy()
    window.removeEventListener('nexusrh:billing-locked', onEvt)
    expect(seen).toEqual(['Compte en lecture seule'])
    expect(logout).not.toHaveBeenCalled()
  })

  it('un 402 sans billingLocked n’émet rien', async () => {
    const spy = vi.fn()
    window.addEventListener('nexusrh:billing-locked', spy)
    api.defaults.adapter = rejectWith(402, { error: 'autre' })
    await expect(api.post('/employees', {})).rejects.toBeTruthy()
    window.removeEventListener('nexusrh:billing-locked', spy)
    expect(spy).not.toHaveBeenCalled()
  })
})
