/**
 * End-to-end, deterministic demo. Run with: pnpm demo
 *
 *   physical data (2 legacy systems) → integrate → index into the ontology
 *   → read through the model → write through actions → watch a business rule
 *   refuse a write → watch an allowed write reach the system of record.
 */
import Database from 'better-sqlite3'
import { createRuntime } from '../../src/core.js'
import { createFixtures } from './fixtures.js'
import { integrate } from './integrate.js'
import { orders } from './ontology.js'
import { createErpAdapter } from './erp-adapter.js'
import { heading as h, log, pause, trace } from '../demo-output.js'

// ── 1. The physical layer exists first ──────────────────────────────────
h('1. Physical data (before any ontology)')
const legacy = createFixtures()
log('north.tbl_order:      ', legacy.north.prepare('SELECT * FROM tbl_order').all())
log('south.SALES_ORDER:    ', legacy.south.prepare('SELECT * FROM SALES_ORDER').all())

// ── 2. Integrate + index (the data-layer hand-off) ──────────────────────
h('2. Integrate and index into the ontology store')
const snapshot = integrate(legacy)
const rt = createRuntime(orders, new Database(':memory:'), { writeback: createErpAdapter(legacy) })
rt.load(snapshot)
log(
  `indexed: ${snapshot.objects.Customer.length} customers, ` +
    `${snapshot.objects.Order.length} orders, ${snapshot.objects.Product.length} products, ` +
    `${snapshot.objects.OrderLine.length} order lines, ` +
    `${snapshot.links.customerOrders.length + snapshot.links.orderLines.length + snapshot.links.productLines.length} link rows`,
)
log('declared semantics:', rt.declarations)

// ── 3. Read side: query the model, not the tables — always as someone ───
h('3. Read: traverse links, aggregate at query time')
const hq = { actor: 'user:hq' }
const yamada = rt.get('Customer', 'N-C01', hq)!
const yamadaOrders = rt.traverse(yamada, 'customerOrders', hq)
trace('Traverse customerOrders (forward): Customer → Order', { customer: yamada }, yamadaOrders)
log(`orders of ${yamada.properties.name}:`)
for (const o of yamadaOrders.objects) {
  log(`  ${o.pk}  ${(o.properties.status as string).padEnd(9)} ¥${o.properties.total}`)
}
const keyboard = rt.get('Product', 'ITM-101', hq)!
const keyboardLines = rt.traverse(keyboard, 'productLines', hq)
trace('Traverse productLines (forward): Keyboard → the order lines that demand it, each with its own qty', { product: keyboard }, keyboardLines)
const keyboardOrders = rt.pivot(keyboardLines, 'orderLines', { ...hq, direction: 'reverse' })
trace('Pivot orderLines (reverse): those lines → the orders containing the keyboard', { lines: keyboardLines }, keyboardOrders)
log(`orders containing ${keyboard.properties.name}, with per-line quantities:`)
for (const line of keyboardLines.objects) {
  const order = rt.traverse(line, 'orderLines', { ...hq, direction: 'reverse' }).objects[0]
  log(`  ${order.pk}  qty ${line.properties.qty}`)
}
const byRegion = new Map<string, { count: number; sum: number }>()
const customers = rt.search('Customer', hq)
trace('Search Customer: collect pending order value by customer region', {}, customers)
for (const customer of customers.objects) {
  const orders = rt.traverse(customer, 'customerOrders', hq)
  trace('Traverse customerOrders (forward): collect this customer\'s orders', { customer }, orders)
  const pending = rt.filter(orders, (object) => object.properties.status === 'pending')
  trace('Filter status = pending: select the orders to count and sum', { orders }, pending)
  if (!pending.objects.length) continue
  const region = customer.properties.region
  const row = byRegion.get(region) ?? { count: 0, sum: 0 }
  row.count += pending.objects.length
  row.sum += pending.objects.reduce((sum, order) => sum + (order.properties.total as number), 0)
  byRegion.set(region, row)
  log(`    Accumulate region ${region}:`, row)
}
log('pending order value by region:', Object.fromEntries(byRegion))
log('same search, different actors (visibility lives in the model):')
trace('Search Order as user:north-sales', {}, rt.search('Order', { actor: 'user:north-sales' }))
trace('Search Order as user:hq', {}, rt.search('Order', hq))

// ── 4. Write side: every change is an action ────────────────────────────
h('4. Write: an allowed action')
log('assignOrder(N-A-1002 → alice):', rt.execute('assignOrder', { orderId: 'N-A-1002', assignee: 'alice' }, { actor: 'user:hq' }))

h('5. Write: a business rule refuses')
const refused = rt.execute('cancelOrder', { orderId: 'N-A-1001', reason: 'customer changed their mind' }, { actor: 'user:hq' })
log('cancelOrder(N-A-1001) →', refused)
log('(N-A-1001 already shipped — the rule lives in the model, so every caller meets the same refusal)')

h('6. Write: an allowed cancel reaches the system of record')
const before = legacy.south.prepare("SELECT ORDER_ID, ORDER_STATUS FROM SALES_ORDER WHERE ORDER_ID = 'SO-77'").get()
log('south.SALES_ORDER before:', before)
log('cancelOrder(S-SO-77):', rt.execute('cancelOrder', { orderId: 'S-SO-77', reason: 'duplicate order' }, { actor: 'user:hq' }).ok ? 'applied' : 'rejected')
const after = legacy.south.prepare("SELECT ORDER_ID, ORDER_STATUS FROM SALES_ORDER WHERE ORDER_ID = 'SO-77'").get()
log('south.SALES_ORDER after: ', after, ' ← write-back reached the legacy system')

// ── 7. Failure semantics: write-back-first, observable ──────────────────
h('7. Write: the source refuses a stale write (write-back-first)')
legacy.south.prepare("UPDATE SALES_ORDER SET ORDER_STATUS = 'SHIPPED' WHERE ORDER_ID = 'SO-79'").run()
const stale = rt.execute('cancelOrder', { orderId: 'S-SO-79', reason: 'no longer needed' }, { actor: 'user:hq' })
log("the ERP shipped SO-79 behind the ontology's back; cancelOrder(S-SO-79) →", stale)
log(`status here is still "${rt.get('Order', 'S-SO-79', hq)!.properties.status}" — write-back ran first, the source refused, nothing changed locally`)

// ── 8. Re-indexing: the sources move on, the ontology's own state survives ──
h('8. Re-index: ontology-owned state survives, source truth refreshes')
rt.execute('addOrderNote', { orderId: 'N-A-1002', noteId: 'NOTE-1', text: 'audit all N- orders before the north system sunsets', author: 'hq-ops' }, { actor: 'user:hq' })
rt.load(integrate(legacy)) // the pipeline runs again over the live legacy systems
const reindexed = rt.get('Order', 'N-A-1002', hq)!
log(`assignee of N-A-1002:  ${reindexed.properties.assignee}  ← ontology-owned, survived the re-index`)
const notes = rt.traverse(reindexed, 'orderNotes', hq)
trace('Traverse orderNotes (forward): Order → Note', { order: reindexed }, notes)
log('notes on N-A-1002:    ', notes.objects.map((n) => n.properties.text))
log(`status of S-SO-77:     ${rt.get('Order', 'S-SO-77', hq)!.properties.status}  ← source-backed, refreshed from the ERP (where the cancellation held)`)
log(`status of S-SO-79:     ${rt.get('Order', 'S-SO-79', hq)!.properties.status}  ← the truth the source defended in step 7, arriving with the re-index`)

// ── 9. Everything is on the record ──────────────────────────────────────
h('9. Audit log (applied AND rejected attempts)')
for (const e of rt.auditLog()) {
  log(`  #${e.seq} ${e.status.padEnd(8)} ${e.action}(${e.target}) by ${e.actor}${e.error ? ` — ${e.error.code}` : ''}`)
}

pause()
log('\nThe business rule lives in the ontology, not in the prompt.')
