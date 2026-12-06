import type { ContentOwner } from "@knight-os/data/schema"

type Pullable = { pullNow: () => Promise<void> }

const ownerKey = (owner: ContentOwner) => `${owner.kind}:${owner.id}`

// Two editors can show the same body (a page and a preview), so each owner keeps a set.
const active = new Map<string, Set<Pullable>>()

const registerActiveProvider = (owner: ContentOwner, provider: Pullable) => {
  const key = ownerKey(owner)
  const providers = active.get(key) ?? new Set<Pullable>()
  providers.add(provider)
  active.set(key, providers)
  return () => {
    providers.delete(provider)
    if (providers.size === 0) active.delete(key)
  }
}

// A rename writes the new title into the body on the server; open editors fetch it now
// rather than on their next poll.
const pullActiveContent = (owner: ContentOwner) =>
  Promise.all(
    [...(active.get(ownerKey(owner)) ?? [])].map((provider) =>
      provider.pullNow()
    )
  )

export { pullActiveContent, registerActiveProvider }
