import type { ShopifyCart } from './types';

/**
 * Kits are cheaper than their singles bought apart: the Everyday Duo is ₹2,099
 * against ₹2,198 for an SOS Alarm and a Pepper Spray. Shopify only knows them
 * as unrelated products, so a shopper who adds the singles one by one would pay
 * full price. The bag swaps such singles for the kit instead.
 *
 * What each kit holds, by Shopify product handle. Shopify doesn't record this
 * anywhere the Storefront API can read, so a new or renamed kit has to be
 * added here before singles will turn into it.
 */
export const KIT_CONTENTS: Record<string, string[]> = {
  'everyday-duo': ['sos-alarm', 'pepperspray'],
  'everyday-safety-kit-sos-alarm-pepper-spray-whistle': ['sos-alarm', 'pepperspray', 'whistle'],
  'everyday-duo-budget-pepper-spray-safety-whistle': ['pepperspray', 'whistle'],
  'complete-safety-set-whaleora-4-product-bundle': ['sos-alarm', 'pepperspray', 'whistle', 'windowbreaker'],
  'car-safety-kit-window-breaker-safety-whistle': ['windowbreaker', 'whistle'],
  'car-safety-kit-pro-window-breaker-whistle-pepper-spray': ['windowbreaker', 'whistle', 'pepperspray'],
};

export type KitOffer = { handle: string; price: number; contents: string[] };

type Counts = Record<string, number>;

/**
 * How many of each kit to swap in for the singles in the bag (handle → count),
 * choosing the mix that saves the most in total. A kit only counts if it is
 * actually cheaper than its singles at today's prices. The search is
 * exhaustive, which is fine at this size: a handful of kits, a few of each
 * single.
 */
export function planKits(singles: Counts, singlePrices: Counts, kits: KitOffer[]): Map<string, number> {
  const usable = kits
    .map((kit) => {
      const known = kit.contents.length > 0 && kit.contents.every((handle) => Number.isFinite(singlePrices[handle]));
      const saving = known ? kit.contents.reduce((sum, handle) => sum + singlePrices[handle], 0) - kit.price : 0;
      return { ...kit, saving };
    })
    .filter((kit) => kit.saving > 0);

  const handles = Object.keys(singles).sort();
  const memo = new Map<string, { saving: number; picks: string[] }>();

  const best = (counts: Counts, from: number): { saving: number; picks: string[] } => {
    if (from >= usable.length) return { saving: 0, picks: [] };
    const key = `${from}:${handles.map((handle) => counts[handle] ?? 0).join(',')}`;
    const seen = memo.get(key);
    if (seen) return seen;

    // Either take no more of this kit, or take one and consider it again.
    let result = best(counts, from + 1);
    const kit = usable[from];
    const rest = { ...counts };
    for (const handle of kit.contents) rest[handle] = (rest[handle] ?? 0) - 1;
    if (kit.contents.every((handle) => rest[handle] >= 0)) {
      const taken = best(rest, from);
      if (taken.saving + kit.saving > result.saving) result = { saving: taken.saving + kit.saving, picks: [kit.handle, ...taken.picks] };
    }
    memo.set(key, result);
    return result;
  };

  const plan = new Map<string, number>();
  for (const handle of best(singles, 0).picks) plan.set(handle, (plan.get(handle) ?? 0) + 1);
  return plan;
}

/**
 * The price to strike through beside a bag line, or null when there is none.
 * Shopify's compare-at price comes first, so the bag agrees with the product
 * page; a kit without one is set against its singles bought apart, which is
 * the saving the swap above gave the shopper.
 */
export function originalUnitPrice(handle: string, unitPrice: number, compareAtPrice: number | null, singlePrices: Record<string, number>): number | null {
  if (compareAtPrice !== null && compareAtPrice > unitPrice) return compareAtPrice;
  const contents = KIT_CONTENTS[handle];
  if (!contents?.every((single) => Number.isFinite(singlePrices[single]))) return null;
  const apart = contents.reduce((sum, single) => sum + singlePrices[single], 0);
  return apart > unitPrice ? apart : null;
}

/** What can go in the bag: a product's only variant, its price, and whether it can be bought now. */
export type KitPart = { handle: string; variantId: string; price: number; availableForSale: boolean };

type LineUpdate = { id: string; quantity: number; merchandiseId?: string };

/** The store calls the swap needs, passed in so it can be tested without a store. */
export type KitSwapDeps = {
  parts: () => Promise<KitPart[]>;
  addLines: (cartId: string, lines: { merchandiseId: string; quantity: number }[]) => Promise<ShopifyCart | null>;
  updateLines: (cartId: string, lines: LineUpdate[]) => Promise<ShopifyCart>;
};

/** Every handle that is a kit or goes into one. */
export const KIT_PARTS = new Set([...Object.keys(KIT_CONTENTS), ...Object.values(KIT_CONTENTS).flat()]);

/** Variant id → quantity. */
const quantities = (cart: ShopifyCart) => {
  const counts = new Map<string, number>();
  for (const { merchandise, quantity } of cart.lines.nodes) counts.set(merchandise.id, (counts.get(merchandise.id) ?? 0) + quantity);
  return counts;
};

/**
 * Re-packs the bag into the cheapest mix of kits and singles holding the same
 * items. Kits already in the bag are counted as their contents, so adding an
 * alarm, a spray and then a whistle ends at the three-piece kit, not at a Duo
 * with a full-price whistle beside it.
 *
 * Existing lines are changed in a single update with absolute quantities, so
 * there is no moment when the shopper holds both the kit and its singles, and
 * two tabs doing this at once can't add the kit twice.
 */
export async function swapSinglesForKits(cart: ShopifyCart, deps: KitSwapDeps): Promise<ShopifyCart> {
  if (cart.lines.nodes.filter((line) => KIT_PARTS.has(line.merchandise.product.handle)).length < 2) return cart;

  try {
    const parts = new Map((await deps.parts()).map((part) => [part.handle, part]));
    const lines = cart.lines.nodes.filter((line) => {
      const handle = line.merchandise.product.handle;
      return parts.get(handle)?.variantId === line.merchandise.id && (KIT_CONTENTS[handle] ?? []).every((single) => parts.has(single));
    });

    const pool: Counts = {};
    let current = 0;
    for (const line of lines) {
      const { handle } = line.merchandise.product;
      for (const single of KIT_CONTENTS[handle] ?? [handle]) pool[single] = (pool[single] ?? 0) + line.quantity;
      current += parts.get(handle)!.price * line.quantity;
    }

    const prices = Object.fromEntries([...parts.values()].map((part) => [part.handle, part.price]));
    const offers = Object.entries(KIT_CONTENTS).flatMap(([handle, contents]) => {
      const part = parts.get(handle);
      return part?.availableForSale ? [{ handle, contents, price: part.price }] : [];
    });
    const target = planKits(pool, prices, offers);
    for (const [handle, count] of [...target]) for (const single of KIT_CONTENTS[handle]) pool[single] -= count;
    for (const [handle, count] of Object.entries(pool)) if (count > 0) target.set(handle, count);

    const cost = [...target].reduce((sum, [handle, count]) => sum + prices[handle] * count, 0);
    if (cost >= current) return cart;

    // A product already in the bag keeps its line; a new one takes over a line
    // that is no longer needed, and whatever is left over goes to zero.
    const kept = new Set<string>();
    const free: string[] = [];
    const updates: LineUpdate[] = [];
    for (const line of lines) {
      const { handle } = line.merchandise.product;
      if (!target.has(handle) || kept.has(handle)) { free.push(line.id); continue; }
      kept.add(handle);
      if (target.get(handle) !== line.quantity) updates.push({ id: line.id, quantity: target.get(handle)! });
    }
    const incoming = [...target].filter(([handle]) => !kept.has(handle));
    if (incoming.length > free.length || incoming.some(([handle]) => !parts.get(handle)!.availableForSale)) return cart;
    free.forEach((id, index) => {
      const next = incoming[index];
      updates.push(next ? { id, merchandiseId: parts.get(next[0])!.variantId, quantity: next[1] } : { id, quantity: 0 });
    });

    const swapped = await deps.updateLines(cart.id, updates);
    const got = quantities(swapped);
    if ([...target].every(([handle, count]) => got.get(parts.get(handle)!.variantId) === count)) return swapped;
    // Shopify gives fewer than asked when stock runs low: put the bag back.
    return await restore(cart, swapped, deps);
  } catch (error) {
    console.error('[shopify] kit swap failed', error);
    return cart;
  }
}

/** Returns a cart to the products and quantities it held before. */
async function restore(original: ShopifyCart, changed: ShopifyCart, deps: KitSwapDeps): Promise<ShopifyCart> {
  const wanted = quantities(original);
  const held = quantities(changed);
  const missing = [...wanted].filter(([id]) => !held.has(id)).map(([merchandiseId, quantity]) => ({ merchandiseId, quantity }));
  const refilled = missing.length ? await deps.addLines(original.id, missing) ?? changed : changed;
  const updates = refilled.lines.nodes
    .filter((line) => line.quantity !== (wanted.get(line.merchandise.id) ?? 0))
    .map((line) => ({ id: line.id, quantity: wanted.get(line.merchandise.id) ?? 0 }));
  return updates.length ? deps.updateLines(original.id, updates) : refilled;
}
