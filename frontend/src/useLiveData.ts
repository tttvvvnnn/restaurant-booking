import { useEffect, useRef, useState } from 'react'

type Result<T> = { key: string; data?: T; updatedAt?: number; error?: string }

export function useLiveData<T>(key: string | undefined, load: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<Result<T>>()
  const refresh = useRef<(invalidate?: boolean) => void>(() => {})

  useEffect(() => {
    if (key === undefined) return
    const requestKey = key
    const controller = new AbortController()
    let active = true
    let running = false
    let revision = 0
    let queued = false

    async function run(invalidate = false) {
      if (!active) return
      if (invalidate) revision++
      if (running) {
        queued ||= invalidate
        return
      }
      running = true
      const requestRevision = revision
      try {
        const data = await load(controller.signal)
        if (active && requestRevision === revision) setResult({ key: requestKey, data, updatedAt: Date.now() })
      } catch (reason) {
        if (active && requestRevision === revision) setResult(current => ({
          ...(current?.key === key ? current : undefined),
          key: requestKey, error: reason instanceof Error ? reason.message : 'Не удалось выполнить действие. Попробуйте снова.',
        }))
      } finally {
        running = false
        if (active && queued) { queued = false; void run() }
      }
    }

    const visibleRefresh = () => { if (!document.hidden) void run() }
    refresh.current = invalidate => { void run(invalidate) }
    const timer = window.setInterval(visibleRefresh, 30_000)
    window.addEventListener('focus', visibleRefresh)
    document.addEventListener('visibilitychange', visibleRefresh)
    visibleRefresh()
    return () => {
      active = false
      controller.abort()
      refresh.current = () => {}
      window.clearInterval(timer)
      window.removeEventListener('focus', visibleRefresh)
      document.removeEventListener('visibilitychange', visibleRefresh)
    }
  }, [key, load])

  return {
    result: key !== undefined && result?.key === key ? result : undefined,
    refresh: (invalidate?: boolean) => refresh.current(invalidate),
    update: (apply: (data: T) => T) => setResult(current =>
      current && current.key === key && current.data !== undefined
        ? { ...current, data: apply(current.data) } : current),
  }
}
