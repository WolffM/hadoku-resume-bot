/**
 * Whose résumé content a request reads and writes.
 *
 * The owner's content is the original global set: `resume:blocks:<id>`,
 * `resume:variant:<slug>`, `resume:profile:contact` and the unprefixed derived
 * caches. Those keys are unchanged, so nothing about the owner moves.
 *
 * Every other user gets their own key space, with their registry userId in
 * every key (`resume:blocks:<userId>:<id>`, `resume:variant:<userId>:<slug>`,
 * ...). Nothing reads across that boundary: a user's tailoring loads only the
 * user's blocks, and a user with no blocks gets an error, never the owner's.
 */
import { tierAtLeast, type HadokuAuthContext } from '@wolffm/worker-utils'

export type ContentScope = { kind: 'owner' } | { kind: 'user'; userId: string }

export const OWNER_SCOPE: ContentScope = { kind: 'owner' }

/** The env vars scope resolution reads. Both are plain `[vars]`, not secrets. */
export interface ScopeEnv {
  /**
   * The owner's registry userId. A request whose effective user is this id
   * reads the owner's (global) content. Unset: only an admin caller does.
   */
  RESUME_OWNER_USER_ID?: string
  /**
   * Comma-separated registry userIds of service callers allowed to name the
   * user they are acting for (`on_behalf_of_user_id`). Today that is
   * jobplatform-api, which reaches this worker as its own service identity.
   */
  ON_BEHALF_CALLER_USER_IDS?: string
}

/** Thrown when a user-scoped generator finds no blocks for that user. */
export class NoResumeBlocksError extends Error {
  readonly code = 'NO_RESUME_BLOCKS'
  constructor(scope: ContentScope) {
    super(
      scope.kind === 'owner'
        ? 'No resume blocks found in KV storage'
        : 'No resume blocks for this user. Import a resume first (POST /blocks/import).'
    )
    this.name = 'NoResumeBlocksError'
  }
}

export type ScopeResult = { scope: ContentScope } | { status: 400 | 403 | 503; error: string }

/** A userId goes into KV keys, so it must be a plain token: no ':' and no spaces. */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

/** True for an id that can go into this worker's KV keys. */
export function isUserId(id: string): boolean {
  return USER_ID_PATTERN.test(id)
}

function listed(csv: string | undefined, id: string): boolean {
  return (csv ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .includes(id)
}

/**
 * Decide the scope from the edge-verified identity.
 *
 * - `onBehalfOf` (a service caller naming the user it acts for) is honoured
 *   only for an admin, or a service caller whose OWN edge-verified userId is
 *   listed in ON_BEHALF_CALLER_USER_IDS. Anyone else naming a user gets 403:
 *   a friend cannot read another user's content by naming them. With
 *   RESUME_OWNER_USER_ID unset it is 503, since the owner could not be told
 *   apart from any other user.
 * - Otherwise an admin caller is the owner.
 * - Otherwise a service caller is refused (403): it must name a user.
 * - Otherwise the caller's own userId decides: the owner's id maps to the
 *   owner scope, any other id to that user's own scope.
 * - No userId at all (a request that did not come through the edge) is 403.
 *   It never falls back to the owner.
 */
export function resolveScope(
  auth: HadokuAuthContext | undefined,
  env: ScopeEnv,
  onBehalfOf?: unknown
): ScopeResult {
  // A field that is present but not a string is a caller bug: refuse it rather
  // than silently act as the caller itself.
  if (onBehalfOf !== undefined && onBehalfOf !== null && typeof onBehalfOf !== 'string') {
    return { status: 400, error: 'on_behalf_of_user_id must be a string' }
  }
  const named = typeof onBehalfOf === 'string' ? onBehalfOf.trim() : ''
  let userId: string | null
  if (named) {
    const callerId = auth?.userId ?? null
    const allowed =
      tierAtLeast(auth, 'admin') ||
      (tierAtLeast(auth, 'service') &&
        !!callerId &&
        listed(env.ON_BEHALF_CALLER_USER_IDS, callerId))
    if (!allowed) {
      return {
        status: 403,
        error:
          'Only admin, or a service caller listed in ON_BEHALF_CALLER_USER_IDS, may act on behalf of a user.'
      }
    }
    // Without the owner's id, a request made on the owner's behalf would land
    // in a fresh user scope and be seeded from scratch, silently replacing the
    // owner's curated resume. Refuse loudly instead.
    if (!env.RESUME_OWNER_USER_ID?.trim()) {
      return {
        status: 503,
        error: 'RESUME_OWNER_USER_ID is not configured, so on_behalf_of_user_id cannot be honoured.'
      }
    }
    userId = named
  } else if (tierAtLeast(auth, 'admin')) {
    return { scope: OWNER_SCOPE }
    // tier-fleet-disable-next-line non-top-equality: a service caller is a kind of identity, not a rank; wife and admin are people with their own scope
  } else if (auth?.userType === 'service') {
    // An equality, not a rank check, on purpose: the tier is the only
    // identity-kind signal HadokuAuthContext carries, and a service
    // identity's registry record is tier `service`. A rank check would also
    // refuse wife, a person who gets their own scope like a friend (tested).
    // A service has no resume content of its own. Giving it a scope keyed by
    // its own id would pool every user it acts for into one key space, so a
    // single call that forgot the field would read and write that pool.
    return {
      status: 403,
      error: 'A service caller must name the user it acts for (on_behalf_of_user_id).'
    }
  } else {
    userId = auth?.userId ?? null
  }

  if (!userId) {
    return { status: 403, error: 'No caller identity: reach this API through hadoku.me.' }
  }
  if (!isUserId(userId)) {
    return { status: 400, error: 'Malformed user id' }
  }
  const ownerId = env.RESUME_OWNER_USER_ID?.trim()
  if (ownerId && userId === ownerId) return { scope: OWNER_SCOPE }
  return { scope: { kind: 'user', userId } }
}

/**
 * The KV keys one scope owns. The owner's are exactly the keys the worker has
 * always used; a user's carry the userId right after the namespace.
 */
export interface ScopeKeys {
  blockIndex: string
  block(id: string): string
  feedback: string
  contact: string
  /** Where a variant minted in this scope is stored. */
  variant(slug: string): string
  /** The prefix `listVariants` walks for this scope. */
  variantListPrefix: string
  /** Prefix handed to `cacheKey` for one kind of derived output. */
  cache(kind: DerivedCacheKind): string
}

export type DerivedCacheKind = 'tailored' | 'coverletter' | 'extras' | 'form-answers'

export function scopeKeys(scope: ContentScope): ScopeKeys {
  if (scope.kind === 'owner') {
    return {
      blockIndex: 'resume:blocks:index',
      block: id => `resume:blocks:${id}`,
      feedback: 'resume:blocks:feedback',
      contact: 'resume:profile:contact',
      variant: slug => `resume:variant:${slug}`,
      variantListPrefix: 'resume:variant:',
      cache: kind => `resume:${kind}`
    }
  }
  const u = scope.userId
  return {
    blockIndex: `resume:blocks:${u}:index`,
    block: id => `resume:blocks:${u}:${id}`,
    feedback: `resume:blocks:${u}:feedback`,
    contact: `resume:profile:contact:${u}`,
    variant: slug => `resume:variant:${u}:${slug}`,
    variantListPrefix: `resume:variant:${u}:`,
    cache: kind => `resume:${kind}:${u}`
  }
}

/** Where every slug pointer lives; erase.ts walks it. */
export const VARIANT_OWNER_PREFIX = 'resume:variant-owner:'

/**
 * Points a user variant's slug at its owner, so the public `/resume?v=<slug>`
 * link (which carries only the slug) can find it. Deliberately NOT under
 * `resume:variant:`, so the owner's variant listing never walks it.
 */
export function variantOwnerKey(slug: string): string {
  return `${VARIANT_OWNER_PREFIX}${slug}`
}

/**
 * What an erased user's slug pointers are overwritten with. It fails
 * USER_ID_PATTERN, so it can never be a real user: the link reads as gone, and
 * nobody can claim the slug (which would point a recruiter's link elsewhere).
 */
export const ERASED_POINTER = '!erased'

/** The cache prefixes a block edit in this scope must bust. */
export function derivedCachePrefixes(scope: ContentScope): string[] {
  const keys = scopeKeys(scope)
  return (['tailored', 'coverletter', 'extras'] as const).map(kind => `${keys.cache(kind)}:`)
}

/**
 * True when a key under one of the owner's cache prefixes actually belongs to
 * a user (`resume:tailored:<userId>:<hash>`). The owner's own cache keys are
 * `<prefix>:<64 hex>` with no further ':'.
 */
export function isUserScopedRemainder(remainder: string): boolean {
  return remainder.includes(':')
}
