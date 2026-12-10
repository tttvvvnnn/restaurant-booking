import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from './components/ui/button'
import { Sheet, SheetTitle } from './components/ui/sheet'

type FormState = { dirty: boolean; pending: boolean }
const Protection = createContext<{
  leave: (action: () => void) => void; register: (state: FormState) => void
} | null>(null)
const clean = { dirty: false, pending: false }

export function FormProtection({ children }: { children: ReactNode }) {
  const state = useRef<FormState>(clean)
  const [disregard, setDisregard] = useState<(() => void)>()
  const register = useRef((next: FormState) => { state.current = next }).current
  function leave(action: () => void) {
    if (state.current.pending) return
    if (state.current.dirty) setDisregard(() => action)
    else action()
  }
  return <Protection.Provider value={{ leave, register }}>
    {children}
    {disregard && <Sheet className="conflict-sheet stack" onClose={() => setDisregard(undefined)}>
      <SheetTitle>Несохранённые изменения</SheetTitle>
      <p>Вы изменили данные, но не сохранили их. Если выйти сейчас, изменения будут потеряны.</p>
      <Button variant="primary" onClick={() => setDisregard(undefined)}>Продолжить редактирование</Button>
      <Button variant="outline" className="danger" onClick={() => {
        setDisregard(undefined)
        disregard()
      }}>Выйти без сохранения</Button>
    </Sheet>}
  </Protection.Provider>
}

export function useLeaveForm() {
  return useContext(Protection)!.leave
}

export function useProtectForm(dirty: boolean, pending: boolean) {
  const register = useContext(Protection)!.register
  useLayoutEffect(() => {
    register({ dirty, pending })
    return () => register(clean)
  }, [register, dirty, pending])

  useLayoutEffect(() => {
    if (!dirty && !pending) return
    const telegram = window.Telegram?.WebApp
    if (telegram?.enableClosingConfirmation && telegram.disableClosingConfirmation &&
      (telegram.isVersionAtLeast?.('6.2') ?? true)) {
      telegram.enableClosingConfirmation()
      return () => telegram.disableClosingConfirmation?.()
    }
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty, pending])
}
