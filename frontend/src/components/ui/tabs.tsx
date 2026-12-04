import { Tabs as TabsPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'

export const Tabs = TabsPrimitive.Root
export const TabsContent = TabsPrimitive.Content

export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return <TabsPrimitive.List data-slot="tabs-list"
    className={cn('flex gap-2 rounded-xl border border-soft-line bg-surface p-1', className)} {...props} />
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return <TabsPrimitive.Trigger data-slot="tabs-trigger"
    className={cn(
      'min-h-11 min-w-0 flex-1 appearance-none rounded-lg border-0 bg-[var(--background)] px-3 py-2 text-sm font-semibold text-accent',
      'data-[state=active]:bg-accent data-[state=active]:text-white',
      className,
    )}
    {...props} />
}
