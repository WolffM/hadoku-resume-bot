/**
 * Erase everything one user has stored here: their blocks, block feedback,
 * contact profile, variants and derived caches. The owner's set is never
 * erasable this way (the caller refuses the owner scope before calling).
 *
 * A user's slug pointers are not deleted but overwritten with ERASED_POINTER:
 * a deleted pointer would turn the user's shared link into an unclaimed slug,
 * which serves the owner's resume. The tombstone keeps the link answering
 * "gone" and drops the userId it held.
 *
 * Idempotent: a second run finds nothing and erases nothing, so a caller can
 * retry after a failure part way.
 */
import type { KVNamespace } from '@cloudflare/workers-types'
import { ERASED_POINTER, VARIANT_OWNER_PREFIX, scopeKeys, type DerivedCacheKind } from './scope.js'

const CACHE_KINDS: readonly DerivedCacheKind[] = [
  'tailored',
  'coverletter',
  'extras',
  'form-answers'
]

/**
 * Every key under the prefix is listed before any is deleted: deleting while
 * paging can skip keys, and a re-list right after a delete can still return
 * them (KV listings are eventually consistent).
 */
async function deletePrefix(kv: KVNamespace, prefix: string): Promise<number> {
  const names: string[] = []
  let cursor: string | undefined
  do {
    const page = await kv.list({ prefix, cursor })
    names.push(...page.keys.map(k => k.name))
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  await Promise.all(names.map(n => kv.delete(n)))
  return names.length
}

async function tombstonePointers(kv: KVNamespace, userId: string): Promise<number> {
  let erased = 0
  let cursor: string | undefined
  do {
    const page = await kv.list<{ userId?: string }>({ prefix: VARIANT_OWNER_PREFIX, cursor })
    const mine = await Promise.all(
      page.keys.map(async k =>
        // Every pointer carries its userId as metadata (variants.ts); one
        // without it is read, so nothing written some other way is missed.
        (k.metadata?.userId ?? (await kv.get(k.name))) === userId ? k.name : null
      )
    )
    const names = mine.filter((n): n is string => n !== null)
    await Promise.all(names.map(n => kv.put(n, ERASED_POINTER)))
    erased += names.length
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return erased
}

export interface EraseResult {
  /** KV keys deleted: blocks, feedback, contact, variants and caches. */
  deleted: number
  /** Slug pointers overwritten so the user's old links read as gone. */
  links_retired: number
}

export async function eraseUserData(kv: KVNamespace, userId: string): Promise<EraseResult> {
  const keys = scopeKeys({ kind: 'user', userId })
  const prefixes = [
    // index, every block and the feedback map all sit under this prefix
    `resume:blocks:${userId}:`,
    keys.variantListPrefix,
    ...CACHE_KINDS.map(kind => `${keys.cache(kind)}:`)
  ]
  let deleted = 0
  for (const prefix of prefixes) deleted += await deletePrefix(kv, prefix)
  if (await kv.get(keys.contact)) {
    await kv.delete(keys.contact)
    deleted += 1
  }
  // Last: until the variants are gone, a pointer still names a live packet.
  const links_retired = await tombstonePointers(kv, userId)
  return { deleted, links_retired }
}
