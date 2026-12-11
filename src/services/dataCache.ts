interface CacheEntry<T> {
  data: T
  documentCount: number
  expiresAt: number
  retryAfter: number
}

export interface DataDiagnosticsSnapshot {
  queries: number
  duplicates: number
  cacheHits: number
  documentsReturned: number
  activeListeners: number
  quotaExceeded: boolean
  staleData: boolean
  queryFailed: boolean
  lastLoadMs: number
}

type DiagnosticsListener = (snapshot: DataDiagnosticsSnapshot) => void

const DEFAULT_TTL_MS = 5 * 60 * 1000
const QUOTA_RETRY_MS = 60 * 1000
const entries = new Map<string, CacheEntry<unknown>>()
const inflight = new Map<string, Promise<unknown>>()
const listeners = new Set<DiagnosticsListener>()
let cacheGeneration = 0

const diagnostics: DataDiagnosticsSnapshot = {
  queries: 0,
  duplicates: 0,
  cacheHits: 0,
  documentsReturned: 0,
  activeListeners: 0,
  quotaExceeded: false,
  staleData: false,
  queryFailed: false,
  lastLoadMs: 0,
}

function emitDiagnostics() {
  const snapshot = { ...diagnostics }
  listeners.forEach(listener => listener(snapshot))
}

function isQuotaError(error: unknown) {
  const candidate = error as { code?: string; message?: string }
  return candidate.code === 'resource-exhausted'
    || candidate.code === 'firestore/resource-exhausted'
    || /resource[_ -]?exhausted/i.test(candidate.message || '')
}

export function getDataDiagnosticsSnapshot(): DataDiagnosticsSnapshot {
  return { ...diagnostics }
}

export function subscribeDataDiagnostics(listener: DiagnosticsListener) {
  listeners.add(listener)
  listener(getDataDiagnosticsSnapshot())
  return () => {
    listeners.delete(listener)
  }
}

export function setActiveListeners(count: number) {
  diagnostics.activeListeners = Math.max(0, count)
  emitDiagnostics()
}

export async function getCachedData<T>(
  key: string,
  loader: () => Promise<{ data: T; documentCount: number }>
): Promise<T> {
  const cached = entries.get(key) as CacheEntry<T> | undefined
  const now = Date.now()
  const requestGeneration = cacheGeneration

  if (cached && cached.expiresAt > now) {
    diagnostics.cacheHits += 1
    diagnostics.queryFailed = false
    emitDiagnostics()
    return cached.data
  }

  if (cached && cached.retryAfter > now) {
    diagnostics.cacheHits += 1
    diagnostics.staleData = true
    emitDiagnostics()
    return cached.data
  }

  const existing = inflight.get(key) as Promise<T> | undefined
  if (existing) {
    diagnostics.duplicates += 1
    emitDiagnostics()
    return existing
  }

  const startedAt = performance.now()
  const request = loader()
    .then(result => {
      if (requestGeneration === cacheGeneration) {
        entries.set(key, {
          data: result.data,
          documentCount: result.documentCount,
          expiresAt: Date.now() + DEFAULT_TTL_MS,
          retryAfter: 0,
        })
      }
      diagnostics.queries += 1
      diagnostics.documentsReturned += result.documentCount
      diagnostics.lastLoadMs = Math.round(performance.now() - startedAt)
      diagnostics.staleData = false
      diagnostics.queryFailed = false
      emitDiagnostics()
      return result.data
    })
    .catch(error => {
      diagnostics.queries += 1
      diagnostics.lastLoadMs = Math.round(performance.now() - startedAt)
      diagnostics.queryFailed = true
      if (isQuotaError(error)) {
        diagnostics.quotaExceeded = true
        diagnostics.staleData = true
      }
      if (cached) {
        cached.retryAfter = Date.now() + QUOTA_RETRY_MS
        diagnostics.staleData = true
        emitDiagnostics()
        return cached.data
      }
      emitDiagnostics()
      throw error
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })

  inflight.set(key, request)
  return request
}

export function invalidateCollection(collectionName: string) {
  cacheGeneration += 1
  const suffix = `:${collectionName}:`
  for (const key of entries.keys()) {
    if (key.includes(suffix)) entries.delete(key)
  }
  for (const key of inflight.keys()) {
    if (key.includes(suffix)) inflight.delete(key)
  }
}

export function clearDataCache() {
  cacheGeneration += 1
  entries.clear()
  inflight.clear()
  diagnostics.quotaExceeded = false
  diagnostics.staleData = false
  diagnostics.queryFailed = false
  emitDiagnostics()
}

export function resetDataDiagnostics() {
  diagnostics.queries = 0
  diagnostics.duplicates = 0
  diagnostics.cacheHits = 0
  diagnostics.documentsReturned = 0
  diagnostics.activeListeners = 0
  diagnostics.quotaExceeded = false
  diagnostics.staleData = false
  diagnostics.queryFailed = false
  diagnostics.lastLoadMs = 0
  emitDiagnostics()
}
