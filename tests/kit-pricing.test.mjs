import assert from 'node:assert/strict';
import test from 'node:test';
import { KIT_CONTENTS, originalUnitPrice, planKits, swapSinglesForKits } from '../lib/shopify/kit-pricing.ts';

const prices = { 'sos-alarm': 1699, pepperspray: 499, whistle: 299, windowbreaker: 599 };
const kit = (handle, price) => ({ handle, price, contents: KIT_CONTENTS[handle] });
const kits = [
  kit('everyday-duo', 2099),
  kit('everyday-safety-kit-sos-alarm-pepper-spray-whistle', 2349),
  kit('everyday-duo-budget-pepper-spray-safety-whistle', 749),
  kit('complete-safety-set-whaleora-4-product-bundle', 2899),
  kit('car-safety-kit-window-breaker-safety-whistle', 849),
  kit('car-safety-kit-pro-window-breaker-whistle-pepper-spray', 1348),
];
const plan = (counts) => Object.fromEntries(planKits(counts, prices, kits));

test('an alarm and a pepper spray become the Everyday Duo', () => {
  assert.deepEqual(plan({ 'sos-alarm': 1, pepperspray: 1 }), { 'everyday-duo': 1 });
});

test('a single on its own stays a single', () => {
  assert.deepEqual(plan({ 'sos-alarm': 1 }), {});
  assert.deepEqual(plan({ 'sos-alarm': 3 }), {});
});

test('extra singles beyond the kit stay as singles', () => {
  assert.deepEqual(plan({ 'sos-alarm': 2, pepperspray: 1 }), { 'everyday-duo': 1 });
});

test('two of each make two kits', () => {
  assert.deepEqual(plan({ 'sos-alarm': 2, pepperspray: 2 }), { 'everyday-duo': 2 });
});

test('all four singles become the Complete Safety Set, not smaller kits', () => {
  assert.deepEqual(plan({ 'sos-alarm': 1, pepperspray: 1, whistle: 1, windowbreaker: 1 }), { 'complete-safety-set-whaleora-4-product-bundle': 1 });
});

test('alarm, spray and whistle become the Everyday Safety Kit', () => {
  assert.deepEqual(plan({ 'sos-alarm': 1, pepperspray: 1, whistle: 1 }), { 'everyday-safety-kit-sos-alarm-pepper-spray-whistle': 1 });
});

test('the plan picks the biggest total saving, not the biggest single kit', () => {
  // The 4-set saves 197 once; Duo (99) + Car Kit (49) saves less, so the 4-set wins
  // for one of each — but with a second alarm and spray, a Duo joins it.
  assert.deepEqual(plan({ 'sos-alarm': 2, pepperspray: 2, whistle: 1, windowbreaker: 1 }), {
    'complete-safety-set-whaleora-4-product-bundle': 1,
    'everyday-duo': 1,
  });
});

test('a kit that costs no less than its singles is never chosen', () => {
  const pricey = [kit('everyday-duo', 2198)];
  assert.deepEqual(Object.fromEntries(planKits({ 'sos-alarm': 1, pepperspray: 1 }, prices, pricey)), {});
});

test('a single with no known price cannot be counted toward a kit', () => {
  assert.deepEqual(Object.fromEntries(planKits({ 'sos-alarm': 1, pepperspray: 1 }, { 'sos-alarm': 1699 }, kits)), {});
});

test('a kit in the bag is struck through at its singles bought apart', () => {
  assert.equal(originalUnitPrice('everyday-duo', 2099, null, prices), 2198);
  assert.equal(originalUnitPrice('complete-safety-set-whaleora-4-product-bundle', 2899, null, prices), 3096);
});

test("Shopify's compare-at price wins, so the bag matches the product page", () => {
  assert.equal(originalUnitPrice('everyday-duo', 2099, 2499, prices), 2499);
  assert.equal(originalUnitPrice('sos-alarm', 1699, 1999, prices), 1999);
});

test('nothing is struck through without a real discount', () => {
  assert.equal(originalUnitPrice('sos-alarm', 1699, null, prices), null);
  assert.equal(originalUnitPrice('sos-alarm', 1699, 1699, prices), null);
  assert.equal(originalUnitPrice('everyday-duo', 2198, null, prices), null);
  assert.equal(originalUnitPrice('everyday-duo', 2099, null, { 'sos-alarm': 1699 }), null);
});

// --- the swap, against a fake in-memory Shopify cart ---

const PRICE = { ...prices, ...Object.fromEntries(kits.map((item) => [item.handle, item.price])) };
const SAFETY_KIT = 'everyday-safety-kit-sos-alarm-pepper-spray-whistle';
const COMPLETE = 'complete-safety-set-whaleora-4-product-bundle';
const money = (amount) => ({ amount: String(amount), currencyCode: 'INR' });

/** Applies adds and updates as Shopify does. `stock` caps a product's quantity. */
function fakeStore(start, { stock = {}, soldOut = [], fail = false } = {}) {
  let next = 0;
  let updates = 0;
  let lines = Object.entries(start).map(([handle, quantity]) => ({ id: `line-${++next}`, handle, quantity }));
  const cap = (handle, quantity) => Math.min(quantity, stock[handle] ?? Infinity);
  const view = () => ({ id: 'cart', lines: { nodes: lines.map(({ id, handle, quantity }) => ({ id, quantity, cost: { amountPerQuantity: money(PRICE[handle]) }, merchandise: { id: `v:${handle}`, product: { handle } } })) } });
  const deps = {
    parts: async () => Object.entries(PRICE).map(([handle, price]) => ({ handle, price, variantId: `v:${handle}`, availableForSale: !soldOut.includes(handle) })),
    addLines: async (_id, added) => {
      for (const { merchandiseId, quantity } of added) {
        const handle = merchandiseId.slice(2);
        const held = lines.find((line) => line.handle === handle);
        if (held) held.quantity = cap(handle, held.quantity + quantity);
        else lines.push({ id: `line-${++next}`, handle, quantity: cap(handle, quantity) });
      }
      return view();
    },
    updateLines: async (_id, changes) => {
      updates += 1;
      if (fail) throw new Error('network');
      for (const { id, quantity, merchandiseId } of changes) {
        const held = lines.find((line) => line.id === id);
        if (merchandiseId) held.handle = merchandiseId.slice(2);
        held.quantity = cap(held.handle, quantity);
      }
      lines = lines.filter((line) => line.quantity > 0);
      return view();
    },
  };
  const held = () => Object.fromEntries(lines.map((line) => [line.handle, line.quantity]));
  return { deps, view, held, updates: () => updates, swap: async () => { await swapSinglesForKits(view(), deps); return held(); } };
}

const quietly = async (run) => {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
};

test('an alarm and a spray added separately leave the cart as one Everyday Duo', async () => {
  assert.deepEqual(await fakeStore({ 'sos-alarm': 1, pepperspray: 1 }).swap(), { 'everyday-duo': 1 });
});

test('a spare alarm stays in the cart beside the kit', async () => {
  assert.deepEqual(await fakeStore({ 'sos-alarm': 2, pepperspray: 1 }).swap(), { 'sos-alarm': 1, 'everyday-duo': 1 });
});

test('singles added one at a time move up to the bigger kit', async () => {
  const store = fakeStore({ 'sos-alarm': 1 });
  const steps = [];
  for (const handle of ['pepperspray', 'whistle', 'windowbreaker']) {
    await store.deps.addLines('cart', [{ merchandiseId: `v:${handle}`, quantity: 1 }]);
    steps.push(await store.swap());
  }
  assert.deepEqual(steps, [{ 'everyday-duo': 1 }, { [SAFETY_KIT]: 1 }, { [COMPLETE]: 1 }]);
});

test('a cart with nothing to gain is not touched', async () => {
  for (const start of [{ 'sos-alarm': 1, whistle: 1 }, { 'sos-alarm': 2, 'everyday-duo': 1 }, { 'everyday-duo': 2 }]) {
    const store = fakeStore(start);
    assert.deepEqual(await store.swap(), start);
    assert.equal(store.updates(), 0);
  }
});

test('a sold-out kit is never swapped in', async () => {
  assert.deepEqual(await fakeStore({ 'sos-alarm': 1, pepperspray: 1 }, { soldOut: ['everyday-duo'] }).swap(), { 'sos-alarm': 1, pepperspray: 1 });
});

test('too little kit stock puts the singles back', async () => {
  assert.deepEqual(await fakeStore({ 'sos-alarm': 2, pepperspray: 2 }, { stock: { 'everyday-duo': 1 } }).swap(), { 'sos-alarm': 2, pepperspray: 2 });
});

test('a failed update leaves the cart as it was', async () => {
  const start = { 'sos-alarm': 1, pepperspray: 1 };
  assert.deepEqual(await quietly(() => fakeStore(start, { fail: true }).swap()), start);
});

test('every small bag keeps exactly its items and ends at the cheapest price', async () => {
  const unpack = (held) => {
    const out = {};
    for (const [handle, count] of Object.entries(held)) for (const single of KIT_CONTENTS[handle] ?? [handle]) out[single] = (out[single] ?? 0) + count;
    return out;
  };
  const total = (held) => Object.entries(held).reduce((sum, [handle, count]) => sum + PRICE[handle] * count, 0);
  const cheapest = (items) => {
    const picks = planKits(items, prices, kits);
    return [...picks].reduce((sum, [handle, count]) => sum - count * (KIT_CONTENTS[handle].reduce((all, single) => all + prices[single], 0) - PRICE[handle]), total(items));
  };
  for (let n = 1; n < 3 ** 5; n += 1) {
    const [a, b, c, d, e] = [0, 1, 2, 3, 4].map((place) => Math.floor(n / 3 ** place) % 3);
    const start = Object.fromEntries(Object.entries({ 'sos-alarm': a, pepperspray: b, whistle: c, windowbreaker: d, 'everyday-duo': e }).filter(([, count]) => count));
    const end = await fakeStore(start).swap();
    assert.deepEqual(unpack(end), { ...unpack(end), ...unpack(start) }, JSON.stringify(start));
    assert.deepEqual(Object.keys(unpack(end)).sort(), Object.keys(unpack(start)).sort());
    assert.equal(total(end), cheapest(unpack(start)), `${JSON.stringify(start)} ended as ${JSON.stringify(end)}`);
  }
});
