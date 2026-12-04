import type { ComponentProps } from 'react'
import { Slot } from 'radix-ui'
import { cn } from '../../lib/utils'

export function Badge({ className, asChild, ...props }: ComponentProps<'span'> & { asChild?: boolean }) {
  const Component = asChild ? Slot.Root : 'span'
  return <Component data-slot="badge"
    className={cn('inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-sm font-semibold', className)}
    {...props} />
}
