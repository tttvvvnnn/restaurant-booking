import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'
import { cmsApi, type CmsPreview, type CmsSection, type CmsValues } from './cmsApi'
import { useProtectForm } from './FormProtection'

type Value = CmsValues[string]
type Draft = { base: CmsSection; values: CmsValues }
type Drafts = Record<string, Draft>
type Attempt = { key: string; baseRevision: number; changes: CmsValues; id: string }
type Conflict = { current: CmsSection; fields: string[] }
type Failure = { message: string; retry: boolean; blocked: boolean }

const same = (left: Value, right: Value) => JSON.stringify(left) === JSON.stringify(right)
function changes(base: CmsValues, values: CmsValues): CmsValues {
  return Object.fromEntries(Object.entries(values).filter(([field, value]) => !same(value, base[field])))
}

const describe = (error: unknown) => error instanceof Error ? error.message : 'Операцию не удалось завершить.'

function conflictFrom(error: BookingApiError): Conflict | undefined {
  const detail = error.details as Partial<Conflict> & { code?: string } | undefined
  return detail?.code === 'cms_conflict' && detail.current && Array.isArray(detail.fields)
    ? { current: detail.current, fields: detail.fields } : undefined
}

function errorMessage(error: unknown) {
  if (error instanceof BookingApiError) {
    const details = error.details as { message?: string } | undefined
    if (details?.message) return details.message
  }
  return describe(error)
}

export function useCmsDraft(site: string, request: BookingCall, editing = false) {
  const client = useMemo(() => cmsApi(request, site), [request, site])
  const scope = useRef<AbortController | null>(null)
  const flight = useRef(false)
  const waiting = useRef<Attempt | undefined>(undefined)
  const editSessionId = useRef<string | null>(null)
  const latest = useRef<Drafts>({})
  const [drafts, setDrafts] = useState<Drafts>({})
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [failure, setFailure] = useState<Failure>()
  const [previewError, setPreviewError] = useState('')
  const [conflict, setConflict] = useState<Conflict>()
  const [preview, setPreview] = useState<CmsPreview>()
  const [online, setOnline] = useState(navigator.onLine)

  const putDrafts = useCallback((next: Drafts) => {
    latest.current = next
    setDrafts(next)
  }, [])

  const load = useCallback(async (signal: AbortSignal) => {
    setLoadError('')
    try {
      const sections = await client.sections(signal)
      if (signal.aborted) return
      putDrafts(Object.fromEntries(sections.map(base => [base.key, { base, values: base.data }])))
      setReady(true)
    } catch (error) {
      if (!signal.aborted) setLoadError(errorMessage(error))
    }
  }, [client, putDrafts])

  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    editSessionId.current = crypto.randomUUID()
    void load(controller.signal)
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      controller.abort()
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [load])

  const dirty = Object.values(drafts).some(draft => Object.keys(changes(draft.base.data, draft.values)).length > 0)
  useProtectForm(editing || dirty || Boolean(waiting.current), busy)

  function setField(section: string, key: string, value: Value) {
    const active = latest.current[section]
    putDrafts({ ...latest.current, [section]: { ...active, values: { ...active.values, [key]: value } } })
    setPreviewError('')
    if (failure && !failure.retry && !failure.blocked) setFailure(undefined)
  }

  const flush = useCallback(async (openPreview = false, drain = true, resolvedConflict = false) => {
    const signal = scope.current?.signal
    if (!signal || signal.aborted || !editSessionId.current || flight.current || editing ||
        conflict && !resolvedConflict || failure?.blocked || !navigator.onLine) return
    flight.current = true
    setBusy(true)
    setFailure(undefined)
    setPreviewError('')
    try {
      while (!signal.aborted) {
        const next = Object.entries(latest.current).find(([, draft]) =>
          Object.keys(changes(draft.base.data, draft.values)).length > 0)
        if (!waiting.current && !next) break
        if (!waiting.current && next) {
          const [key, draft] = next
          waiting.current = {
            key, baseRevision: draft.base.revision, changes: changes(draft.base.data, draft.values), id: crypto.randomUUID(),
          }
        }
        const attempt = waiting.current!
        const before = latest.current[attempt.key]
        const sent = { ...before.base.data, ...attempt.changes }
        try {
          const saved = await client.save(attempt.key, {
            baseRevision: attempt.baseRevision, changes: attempt.changes, editSessionId: editSessionId.current,
          }, attempt.id, signal)
          if (signal.aborted) return
          waiting.current = undefined
          const local = changes(sent, latest.current[attempt.key].values)
          putDrafts({ ...latest.current, [attempt.key]: { base: saved, values: { ...saved.data, ...local } } })
          if (!drain) break
        } catch (error) {
          if (signal.aborted) return
          const retry = !(error instanceof BookingApiError) || error.status === 0 || error.status >= 500
          if (!retry) waiting.current = undefined
          const needsChoice = error instanceof BookingApiError ? conflictFrom(error) : undefined
          if (needsChoice) setConflict(needsChoice)
          else setFailure({
            message: errorMessage(error), retry,
            blocked: error instanceof BookingApiError && (error.status === 403 || error.status === 401),
          })
          return
        }
      }
      if (!signal.aborted && !waiting.current &&
          !Object.values(latest.current).some(draft => Object.keys(changes(draft.base.data, draft.values)).length)) {
        const revisions = Object.fromEntries(Object.values(latest.current).map(({ base }) => [base.key, base.revision]))
        if (!openPreview) return revisions
      }
      if (openPreview && !signal.aborted) {
        const revisions = Object.fromEntries(Object.values(latest.current).map(({ base }) => [base.key, base.revision]))
        const result = await client.preview(revisions, signal)
        if (!signal.aborted) setPreview(result)
      }
    } catch (error) {
      if (!signal.aborted) setPreviewError(errorMessage(error))
    } finally {
      flight.current = false
      if (!signal.aborted) setBusy(false)
    }
  }, [client, conflict, editing, failure?.blocked, putDrafts])

  useEffect(() => {
    if (!dirty || busy || conflict || !online || failure) return
    const timeout = window.setTimeout(() => { void flush(false, false) }, 3000)
    return () => clearTimeout(timeout)
  }, [drafts, dirty, busy, conflict, online, failure, flush])

  useEffect(() => {
    const retry = () => { if (waiting.current) void flush(false, false) }
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [flush])

  useEffect(() => {
    if (!failure?.retry || busy || !online) return
    const timeout = window.setTimeout(() => { void flush(false, false) }, 10_000)
    return () => clearTimeout(timeout)
  }, [failure, busy, online, flush])

  function resolveConflict(choices: Record<string, 'local' | 'server'>) {
    if (!conflict) return
    const { current, fields } = conflict
    if (!fields.every(field => choices[field])) return
    const local = latest.current[current.key]
    const patch = changes(local.base.data, local.values)
    for (const field of fields) if (choices[field] === 'server') delete patch[field]
    putDrafts({ ...latest.current, [current.key]: { base: current, values: { ...current.data, ...patch } } })
    setConflict(undefined)
    void flush(false, true, true)
  }

  function discardLocalChanges() {
    // A disconnected save can already be committed. Replay it before discarding.
    if (flight.current || waiting.current) return
    const reset = Object.fromEntries(Object.entries(latest.current).map(([key, draft]) => {
      const base = conflict?.current.key === key ? conflict.current : draft.base
      return [key, { base, values: base.data }]
    }))
    putDrafts(reset)
    setConflict(undefined)
    setFailure(undefined)
    setPreviewError('')
  }

  return {
    ready, drafts, dirty, busy, online, failure, conflict, preview, previewError, loadError,
    canDiscard: dirty && !busy && !waiting.current, discardLocalChanges,
    resetPreview: () => setPreview(undefined), previewPage: client.previewPage,
    retryLoad: () => { if (scope.current) void load(scope.current.signal) },
    acceptImported: (saved: CmsSection) => {
      const current = latest.current[saved.key]
      if (!current || saved.revision < current.base.revision) return
      const local = changes(current.base.data, current.values)
      const overlapping = Object.keys(local).filter(field =>
        !same(current.base.data[field], saved.data[field]) && !same(local[field], saved.data[field]))
      if (overlapping.length) {
        setConflict({ current: saved, fields: overlapping })
        return
      }
      putDrafts({ ...latest.current, [saved.key]: { base: saved, values: { ...saved.data, ...local } } })
    },
    acceptRestore: (sections: CmsSection[]) => {
      putDrafts(Object.fromEntries(sections.map(base => [base.key, { base, values: base.data }])))
      setFailure(undefined)
      setConflict(undefined)
    },
    showPreview: setPreview, resolveConflict, setField, flush,
  }
}
