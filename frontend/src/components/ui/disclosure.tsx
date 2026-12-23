import type { ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Collapsible } from 'radix-ui'
import { Button } from './button'

export function Disclosure({ title, children, className, defaultOpen }: {
  title: ReactNode; children: ReactNode; className?: string; defaultOpen?: boolean
}) {
  return <Collapsible.Root className={className} defaultOpen={defaultOpen}>
    <Collapsible.Trigger asChild>
      <Button variant="ghost" className="disclosure-trigger group w-full justify-between px-0 text-left text-ink">
        <span>{title}</span>
        <ChevronDown size={18} aria-hidden="true" className="shrink-0 motion-safe:transition-transform group-data-[state=open]:rotate-180" />
      </Button>
    </Collapsible.Trigger>
    <Collapsible.Content className="min-w-0">{children}</Collapsible.Content>
  </Collapsible.Root>
}
