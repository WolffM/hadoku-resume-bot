/**
 * The account-erase hook's work (hadoku_site IDENTITY_MODEL R12, "Erase
 * hooks"): everything one person has stored here, by their userId. Their
 * blocks, block feedback, contact profile, variants and derived caches.
 *
 * Only keys that carry the userId are touched, so the owner's set (the
 * original global keys, which name nobody) is never erased by this, even for
 * the owner's own id: it is the site's public résumé, not account data.
 *
 * A person's slug pointers are not deleted but overwritten with ERASED_POINTER:
 * a deleted pointer would turn their shared link into an unclaimed slug, which
 * serves the owner's resume. The tombstone keeps the link answering "gone" and
 * drops the userId it held.
 *
 * Idempotent: a second run finds nothing to erase, so the edge's second call
 * and a retry after a failure part way are both safe.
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

/** What one erase removed, by kind: the hook's `erased` counts. */
export interface EraseCounts {
  /** Block keys: the index, every block and the feedback map. */
  blocks: number
  contact_profile: number
  variants: number
  /** Cached tailored resumes, cover letters, extras and form answers. */
  cached_outputs: number
  /** Slug pointers overwritten so the person's old links read as gone. */
  links_retired: number
}

export async function eraseUserData(kv: KVNamespace, userId: string): Promise<EraseCounts> {
  const keys = scopeKeys({ kind: 'user', userId })
  const blocks = await deletePrefix(kv, `resume:blocks:${userId}:`)
  let contact_profile = 0
  if (await kv.get(keys.contact)) {
    await kv.delete(keys.contact)
    contact_profile = 1
  }
  const variants = await deletePrefix(kv, keys.variantListPrefix)
  let cached_outputs = 0
  for (const kind of CACHE_KINDS) cached_outputs += await deletePrefix(kv, `${keys.cache(kind)}:`)
  // Last: until the variants are gone, a pointer still names a live packet.
  const links_retired = await tombstonePointers(kv, userId)
  return { blocks, contact_profile, variants, cached_outputs, links_retired }
}
