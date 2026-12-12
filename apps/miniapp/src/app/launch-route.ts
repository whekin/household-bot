import { getTelegramWebApp } from '@/telegram/webapp'

export function parseHomeLaunch(value: string | undefined | null) {
  if (value === 'chores') return 'chores'
  const match = /^pay_(rent|utilities)_(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(value ?? '')
  return match ? `${match[2]}:${match[1]}` : null
}

export function homeLaunch() {
  return parseHomeLaunch(
    getTelegramWebApp()?.initDataUnsafe?.start_param ??
      new URLSearchParams(window.location.search).get('tgWebAppStartParam')
  )
}
