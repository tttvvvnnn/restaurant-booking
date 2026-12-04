import { useRef, type ReactNode } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { Dialog } from 'radix-ui'
import { cn } from '../../lib/utils'

export const SheetTitle = Dialog.Title

export function Sheet({ onClose, className, children }: {
  onClose: () => void; className?: string; children: ReactNode
}) {
  const reduced = useReducedMotion()
  const trigger = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay asChild>
        <motion.div className="fixed inset-0 z-20 bg-ink/35"
          initial={{ opacity: reduced ? 1 : 0 }} animate={{ opacity: 1 }}
          transition={{ duration: reduced ? 0 : .16 }} />
      </Dialog.Overlay>
      <Dialog.Content asChild aria-describedby={undefined} onCloseAutoFocus={(event) => {
        event.preventDefault()
        if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
      }}>
        <motion.div data-slot="sheet-content" className={cn('sheet z-30 shadow-xl', className)}
          initial={reduced ? false : { opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduced ? 0 : .2, ease: 'easeOut' }}>
          {children}
        </motion.div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
