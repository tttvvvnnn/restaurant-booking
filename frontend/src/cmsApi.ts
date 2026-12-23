import type { components } from './api-schema'
import type { BookingCall } from './bookingApi'

type Models = components['schemas']
export type CmsSite = Models['Site']
export type CmsSection = Models['Section']
export type CmsValues = CmsSection['data']
export type CmsPage = 'home' | 'menu' | 'drinks'
export type CmsPreview = Models['Preview']

export function cmsApi(request: BookingCall, site: string) {
  const base = '/cms/sites/' + encodeURIComponent(site)
  return {
    sections: async (signal: AbortSignal) => {
      const current = await request<CmsSection[]>(base + '/sections', 'GET', undefined, signal)
      return current.length ? current : request<CmsSection[]>(base + '/sections', 'POST', undefined, signal)
    },
    save: (key: string, patch: Models['WriteSection'], requestId: string, signal: AbortSignal) =>
      request<CmsSection>(base + '/sections/' + encodeURIComponent(key), 'PATCH', patch, signal, {
        'Idempotency-Key': requestId,
      }),
    preview: (revisions: Record<string, number>, signal: AbortSignal) =>
      request<CmsPreview>(base + '/previews', 'POST', { revisions }, signal),
    previewPage: (preview: CmsPreview, page: CmsPage) =>
      '/api/v1' + base + '/previews/' + preview.id + '/page/' + page,
  }
}

export function cmsSites(request: BookingCall, signal: AbortSignal) {
  return request<CmsSite[]>('/cms/sites', 'GET', undefined, signal)
}
