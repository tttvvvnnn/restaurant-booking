import type { ComponentProps } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'
import { cn } from '../../lib/utils'

const buttonVariants = cva(
  'inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-xl text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-65',
  {
    variants: {
      variant: {
        default: 'border border-line bg-surface px-3 text-ink hover:bg-tint',
        primary: 'min-h-12 border border-accent bg-accent px-4 text-white hover:bg-accent-hover',
        outline: 'border border-accent bg-surface px-3 text-accent hover:bg-tint',
        ghost: 'border border-transparent bg-transparent px-2 text-accent hover:bg-tint',
        destructive: 'border border-danger bg-surface px-3 text-danger',
      },
    },
    defaultVariants: { variant: 'default' },
  },
)

export function Button({ className, variant, asChild, type, ...props }:
  ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot.Root : 'button'
  const attributes = asChild ? props : { ...props, type: type ?? 'button' }
  return <Component data-slot="button" className={cn(buttonVariants({ variant }), className)}
    {...attributes} />
}
