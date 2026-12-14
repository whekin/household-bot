import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'

import { cn } from '@/lib/cn'
import { haptics } from '@/telegram/webapp'

type ToastTone = 'success' | 'error' | 'info'

type Toast = {
  id: number
  message: string
  tone: ToastTone
}

type ToastContextValue = {
  showToast: (message: string, tone?: ToastTone) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextId = useRef(0)

  const showToast = useCallback((message: string, tone: ToastTone = 'info') => {
    if (tone === 'success') haptics.success()
    if (tone === 'error') haptics.error()

    const id = nextId.current++
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id))
    }, 3200)
  }, [])

  const value = useMemo(() => ({ showToast }), [showToast])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        role="status"
        // On the full-screen cards the buttons are at the bottom, so it speaks from the top.
        className="pointer-events-none fixed inset-x-0 bottom-[calc(96px+env(safe-area-inset-bottom))] z-[60] flex flex-col items-center gap-2 px-4 in-data-stage:bottom-auto in-data-stage:top-[calc(22px+max(env(safe-area-inset-top),var(--tg-content-safe-area-inset-top,0px)))]"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={cn(
              'max-w-sm animate-rise rounded-2xl px-4 py-3 text-sm font-medium shadow-float',
              toast.tone === 'error'
                ? 'bg-danger text-white'
                : 'bg-foreground text-background in-data-stage:bg-stage-foreground in-data-stage:text-stage'
            )}
          >
            {toast.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext)
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider')
  }
  return context
}
