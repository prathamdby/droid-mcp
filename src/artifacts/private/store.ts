import * as Context from "effect/Context"

/**
 * Retention store for encoded artifact bytes.
 *
 * Insertion order is eviction order within one caller. Global pressure
 * refuses insertion rather than evicting another caller's continuations.
 * A value that cannot fit under both byte bounds is refused before eviction.
 */

export interface StoredEntry<A> {
  readonly ref: string
  readonly owner: string
  readonly value: A
  readonly bytes: number
  expiresAt: number
}

export interface ArtifactStoreApi<A> {
  readonly retentionByteLimit: number
  readonly lookup: (ref: string) => StoredEntry<A> | undefined
  readonly insert: (owner: string, ref: string, value: A, bytes: number, ttlMs: number) => boolean
  readonly sweep: () => void
  readonly touch: (entry: StoredEntry<A>, ttlMs: number) => void
}

/** Internal service tag; constructed only inside the owning module's layer. */
export class ArtifactStore extends Context.Service<ArtifactStore, ArtifactStoreApi<never>>()(
  "droid-mcp-v2/artifacts/ArtifactStore",
) {}

export interface ArtifactStoreConfig {
  readonly aggregateByteLimit: number
  readonly callerByteLimit: number
  readonly singleValueByteLimit: number
  readonly now: () => number
}

export const openArtifactStore = <A>(config: ArtifactStoreConfig): ArtifactStoreApi<A> => {
  const retentionByteLimit = Math.min(
    config.singleValueByteLimit,
    config.callerByteLimit,
    config.aggregateByteLimit,
  )

  const entries = new Map<string, StoredEntry<A>>()
  const slices = new Map<string, { bytes: number; readonly entries: Map<string, StoredEntry<A>> }>()
  let held = 0

  const drop = (entry: StoredEntry<A>): void => {
    entries.delete(entry.ref)
    held -= entry.bytes
    const slice = slices.get(entry.owner)

    if (slice === undefined) return

    slice.entries.delete(entry.ref)
    slice.bytes -= entry.bytes

    if (slice.entries.size === 0) slices.delete(entry.owner)
  }

  const sweep = (): void => {
    const at = config.now()

    for (const entry of entries.values()) {
      if (entry.expiresAt <= at) drop(entry)
    }
  }

  return {
    retentionByteLimit,
    lookup: (ref) => entries.get(ref),

    insert: (owner, ref, value, bytes, ttlMs) => {
      if (bytes > retentionByteLimit) return false

      sweep()

      const slice = slices.get(owner) ?? { bytes: 0, entries: new Map() }

      if (held - slice.bytes + bytes > config.aggregateByteLimit) return false

      for (const entry of slice.entries.values()) {
        if (
          held + bytes <= config.aggregateByteLimit &&
          slice.bytes + bytes <= config.callerByteLimit
        )
          break

        drop(entry)
      }

      const entry: StoredEntry<A> = { ref, owner, value, bytes, expiresAt: config.now() + ttlMs }

      entries.set(ref, entry)
      slices.set(owner, slice)
      slice.entries.set(ref, entry)
      slice.bytes += bytes
      held += bytes

      return true
    },

    sweep,

    touch: (entry, ttlMs) => {
      entry.expiresAt = config.now() + ttlMs
    },
  }
}
