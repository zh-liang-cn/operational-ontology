/**
 * The agent-facing surface: tools are generated from the model, writes stay
 * gated, and there is no raw SQL tool to generate in the first place.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createRuntime, defineAction, defineLink, defineObject, defineOntology } from '../src/core.js'
import { buildMcpServer } from '../src/mcp.js'
import { createFixtures } from './helpers/tmp-fixtures.js'
import { createOrders } from '../examples/orders/runtime.js'
import { integrate } from '../examples/orders/integrate.js'
import pkg from '../package.json' with { type: 'json' }

test('MCP clients filter locally and pass IDs to tools that reload visible members', async (t) => {
  const model = defineOntology({ name: 'visibility-sets', objects: {
    Item: defineObject({ primaryKey: 'id', properties: { id: z.string(), owner: z.string(), category: z.string(), amount: z.number() },
      visibility: ({ object, actor }) => actor === 'admin' || object.properties.owner === actor }),
  }, links: {}, actions: {} })
  const db = new Database(':memory:')
  const rt = createRuntime(model, db)
  rt.load({ objects: { Item: [
    { id: 'I1', owner: 'agent:alice', category: 'A', amount: 10 },
    { id: 'I2', owner: 'agent:bob', category: 'A', amount: 90 },
    { id: 'I3', owner: 'agent:alice', category: 'B', amount: 30 },
  ] } })
  const server = buildMcpServer(rt, { agent: 'alice' })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'sets-test', version: '0.0.0' })
  await Promise.all([server.connect(st), client.connect(ct)])
  t.after(async () => { await client.close(); await server.close(); db.close() })
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    return JSON.parse((result.content as Array<{ type: 'text'; text: string }>)[0].text)
  }
  const ids = (result: { objects: { pk: string }[] }) => result.objects.map((o) => o.pk)
  assert.deepEqual(ids(await call('union_item', { left: ['I1', 'I2'], right: ['I3', 'I1'] })), ['I1', 'I3'])
  assert.deepEqual(ids(await call('intersect_item', { left: ['I1', 'I2', 'I3'], right: ['I1', 'I2'] })), ['I1'])
  assert.deepEqual(ids(await call('subtract_item', { left: ['I1', 'I2', 'I3'], right: ['I1'] })), ['I3'])
  const found = await call('search_item', {})
  const selected = found.objects.filter((object: { properties: { amount: number } }) => object.properties.amount > 20)
  assert.deepEqual(selected.map((object: { pk: string }) => object.pk), ['I3'])
  const grouped = await call('aggregate_item', { pks: ['I1', 'I2', 'I3'], group_by: 'category', sum: 'amount' })
  assert.deepEqual(grouped.values, [{ key: 'A', pks: ['I1'], metrics: { count: 1, sum: 10 } }, { key: 'B', pks: ['I3'], metrics: { count: 1, sum: 30 } }])
  // Whole-set totals still reload visible IDs and count each object only once.
  const total = await call('aggregate_item', { pks: ['I1', 'I2', 'I3', 'I1', 'missing'], sum: 'amount' })
  assert.deepEqual(ids(total.set), ['I1', 'I3'])
  assert.deepEqual(total.values, [{ key: null, pks: ['I1', 'I3'], metrics: { count: 2, sum: 40 } }])
  assert.deepEqual((await call('aggregate_item', { pks: ['I1', 'I2', 'I3'] })).values,
    [{ key: null, pks: ['I1', 'I3'], metrics: { count: 2 } }])
  const selectedIds = grouped.values.filter((row: { metrics: Record<string, number> }) => row.metrics.sum >= 20).flatMap((row: { pks: string[] }) => row.pks)
  assert.deepEqual(selectedIds, ['I3'])
  // The next tool rechecks current visibility, even for IDs from an earlier read.
  rt.load({ objects: { Item: [{ id: 'I3', owner: 'agent:bob', category: 'B', amount: 30 }] } })
  assert.deepEqual((await call('aggregate_item', { pks: selectedIds, group_by: 'category', sum: 'amount' })).set.objects, [])
  assert.deepEqual(await call('aggregate_item', { pks: selectedIds, sum: 'amount' }), {
    set: { type: 'Item', objects: [] }, values: [{ key: null, pks: [], metrics: { count: 0, sum: 0 } }],
  })
  assert.deepEqual((await call('aggregate_item', { pks: [] })).values, [{ key: null, pks: [], metrics: { count: 0 } }])
  assert.equal((await client.listTools()).tools.some((tool) => tool.name.startsWith('filter_')), false)
  for (const args of [{ amount: 10 }, { where: [] }, { predicate: 'object => true' }, { code: 'return []' }]) {
    assert.equal((await client.callTool({ name: 'search_item', arguments: args })).isError, true)
  }
  assert.equal((await client.callTool({ name: 'aggregate_item', arguments: { pks: [], group_by: 'category', where: [] } })).isError, true)
  assert.deepEqual(rt.auditLog(), [])
})

async function connectedClient() {
  const legacy = createFixtures()
  const { rt } = createOrders(legacy)

  const server = buildMcpServer(rt)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client, rt, legacy }
}

test('the server announces the package version — the one place it is written', async () => {
  const { client } = await connectedClient()
  assert.equal(client.getServerVersion()?.version, pkg.version)
  assert.equal(client.getServerVersion()?.name, 'operational-ontology:orders')
})

test('the tool surface is generated from the model — and contains no raw data access', async () => {
  const { client } = await connectedClient()
  const tools = (await client.listTools()).tools.map((t) => t.name).sort()
  assert.deepEqual(tools, [
    'add_order_note',
    'aggregate_customer',
    'aggregate_note',
    'aggregate_order',
    'aggregate_order_line',
    'aggregate_product',
    'assign_order',
    'cancel_order',
    'fulfill_order_line',
    'get_customer',
    'get_note',
    'get_order',
    'get_order_line',
    'get_product',
    'read_audit_log',
    'search_customer',
    'search_note',
    'search_order',
    'search_order_line',
    'search_product',
    'ship_order',
    'shipment_readiness',
    'traverse_customer_orders',
    'traverse_order_lines',
    'traverse_order_notes',
    'traverse_product_lines',
    'pivot_customer_orders', 'pivot_order_lines', 'pivot_order_notes', 'pivot_product_lines',
    'union_customer', 'union_note', 'union_order', 'union_order_line', 'union_product',
    'intersect_customer', 'intersect_note', 'intersect_order', 'intersect_order_line', 'intersect_product',
    'subtract_customer', 'subtract_note', 'subtract_order', 'subtract_order_line', 'subtract_product',
  ].sort())
  for (const name of tools) {
    assert.ok(!/sql|query_raw|update_|insert_|delete_/.test(name), `unexpected raw access tool: ${name}`)
  }
})

test('an agent can read the model through search and traversal', async () => {
  const { client } = await connectedClient()
  const search = await client.callTool({ name: 'search_order', arguments: {} })
  const shipped = JSON.parse((search.content as any)[0].text).objects.filter((order: any) => order.properties.status === 'shipped')
  assert.deepEqual(shipped.map((o: any) => o.pk).sort(), ['N-A-1001', 'S-SO-78'])
  assert.equal(shipped[0].type, 'Order')
  assert.equal(shipped[0].properties.status, 'shipped')
  const customers = await client.callTool({ name: 'pivot_customer_orders', arguments: {
    source: { type: 'Order', pks: shipped.map((order: any) => order.pk) },
  } })
  assert.deepEqual(JSON.parse((customers.content as any)[0].text).objects.map((customer: any) => customer.pk).sort(), ['N-C01', 'S-9001'])

  const get = await client.callTool({ name: 'get_customer', arguments: { id: 'N-C01' } })
  const customer = JSON.parse((get.content as any)[0].text)
  assert.equal(customer.type, 'Customer')

  const traverse = await client.callTool({
    name: 'traverse_customer_orders',
    arguments: { source: customer },
  })
  const ordersOfYamada = JSON.parse((traverse.content as any)[0].text).objects
  assert.deepEqual(ordersOfYamada.map((o: any) => o.pk).sort(), ['N-A-1001', 'N-A-1002'])
  const reverse = await client.callTool({
    name: 'traverse_customer_orders', arguments: { source: ordersOfYamada[0] },
  })
  assert.deepEqual(JSON.parse((reverse.content as any)[0].text), { type: 'Customer', objects: [customer] })
  for (const args of [
    { source: customer, direction: 'reverse' },
    { source: { type: 'Customer', pk: customer.pk } },
    { pk: customer.pk, direction: 'forward' },
  ]) {
    const invalid = await client.callTool({ name: 'traverse_customer_orders', arguments: args })
    assert.equal(invalid.isError, true)
  }
})

test('line quantities are reachable through MCP alone — qty lives on the reified OrderLine', async () => {
  const { client, rt } = await connectedClient()
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    return JSON.parse((result.content as Array<{ type: 'text'; text: string }>)[0].text)
  }

  // The line is a first-class object with its own qty — no fixture or SQL
  // access is needed to answer "how many does this order demand?".
  const allLines = await call('search_order_line', {})
  const byId = new Map<string, { qty: number }>(
    allLines.objects.map((line: any) => [line.pk, line.properties] as const),
  )
  assert.equal(byId.get('L-N-A-1002-ITM-101')?.qty, 3)
  assert.equal(byId.get('L-S-SO-77-ITM-100')?.qty, 1)
  assert.equal(byId.get('L-S-SO-77-ITM-102')?.qty, 2)

  // First hop: Order → its lines, each carrying the demanded quantity.
  const lines = await call('pivot_order_lines', { source: { type: 'Order', pks: ['S-SO-77'] } })
  assert.deepEqual(lines.objects.map((line: any) => line.pk).sort(), ['L-S-SO-77-ITM-100', 'L-S-SO-77-ITM-102'])
  assert.equal(lines.objects.reduce((sum: number, line: any) => sum + line.properties.qty, 0), 3)

  // Second hop: the line references exactly one product (reverse on productLines).
  const monitorLine = lines.objects.find((line: any) => line.pk === 'L-S-SO-77-ITM-100')
  const product = await call('traverse_product_lines', { source: monitorLine, direction: 'reverse' })
  assert.equal(product.objects[0].pk, 'ITM-100')

  // Forward from the product: every line demanding this monitor, across both systems.
  const monitorLines = await call('pivot_product_lines', { source: { type: 'Product', pks: ['ITM-100'] } })
  assert.deepEqual(monitorLines.objects.map((line: any) => line.pk).sort(), [
    'L-N-A-1001-ITM-100', 'L-S-SO-77-ITM-100', 'L-S-SO-79-ITM-100',
  ])

  // Line visibility mirrors Order visibility: a north rep cannot reach south lines,
  // so the reified object does not open a hole around the order-level boundary.
  const northRep = { actor: 'user:north-sales' }
  const visible = rt.search('OrderLine', northRep)
  assert.ok(visible.objects.length > 0)
  assert.ok(visible.objects.every((line) => line.properties.sourceSystem === 'north'))
  assert.equal(rt.get('OrderLine', 'L-S-SO-77-ITM-100', northRep), undefined)
})

test('MCP same-type links expose a required direction and validate it', async () => {
  const model = defineOntology({
    name: 'employees',
    objects: { Employee: defineObject({ primaryKey: 'id', properties: { id: z.string() } }) },
    links: { manages: defineLink({ from: 'Employee', to: 'Employee', kind: 'one-to-many' }) },
    actions: {},
  })
  const rt = createRuntime(model, new Database(':memory:'))
  rt.load({ objects: { Employee: [{ id: 'E1' }, { id: 'E2' }] }, links: { manages: [['E1', 'E2']] } })
  const server = buildMcpServer(rt)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'employee-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  const tool = (await client.listTools()).tools.find((t) => t.name === 'traverse_manages')!
  assert.ok(tool.inputSchema.required?.includes('direction'))
  const source = rt.get('Employee', 'E1', { actor: 'agent:test' })!
  const missing = await client.callTool({ name: tool.name, arguments: { source } })
  assert.equal(missing.isError, true)
  const forward = await client.callTool({ name: tool.name, arguments: { source, direction: 'forward' } })
  assert.deepEqual(JSON.parse((forward.content as any)[0].text).objects.map((o: any) => o.pk), ['E2'])
  const reverse = await client.callTool({ name: tool.name, arguments: { source, direction: 'reverse' } })
  assert.deepEqual(JSON.parse((reverse.content as any)[0].text), { type: 'Employee', objects: [] })
})

test('an agent can aggregate through the model', async () => {
  const { client, rt } = await connectedClient()
  const result = await client.callTool({
    name: 'aggregate_order',
    arguments: { pks: rt.search('Order', { actor: 'agent:test' }).objects.map((o) => o.pk), group_by: 'status', sum: 'total' },
  })
  const groups = JSON.parse((result.content as any)[0].text)
  assert.equal(groups.set.type, 'Order')
  assert.equal(groups.values.find((row: any) => row.key === 'pending').metrics.count, 4)
  assert.equal(groups.values.find((row: any) => row.key === 'pending').metrics.sum, 32000)
  assert.equal(groups.values.find((row: any) => row.key === 'shipped').metrics.count, 2)
})

test('the same business rule that gates humans gates the agent', async () => {
  const { client, rt } = await connectedClient()
  const result = await client.callTool({
    name: 'cancel_order',
    arguments: { orderId: 'N-A-1001', reason: 'agent cleanup' },
  })
  assert.equal(result.isError, true)
  const payload = JSON.parse((result.content as any)[0].text)
  assert.equal(payload.error.code, 'SHIPPED_ORDER_CANNOT_BE_CANCELLED')
  assert.equal(rt.get('Order', 'N-A-1001', { actor: 'user:hq' })!.properties.status, 'shipped')
})

test('the system of record refuses a stale cancellation (guarded write-back)', async () => {
  const { client, rt, legacy } = await connectedClient()
  // The ERP ships the order behind the ontology's back.
  legacy.south.prepare("UPDATE SALES_ORDER SET ORDER_STATUS = 'SHIPPED' WHERE ORDER_ID = 'SO-77'").run()
  const result = await client.callTool({
    name: 'cancel_order',
    arguments: { orderId: 'S-SO-77', reason: 'stale view' },
  })
  assert.equal(result.isError, true)
  const payload = JSON.parse((result.content as any)[0].text)
  assert.equal(payload.error.code, 'WRITEBACK_FAILED')
  assert.equal(rt.get('Order', 'S-SO-77', { actor: 'user:hq' })!.properties.status, 'pending')
})

// Fulfil every line of an order to its full qty through the MCP surface —
// the required workflow before ship_order under the fulfilment-completeness rule.
async function fulfilAllLines(client: Awaited<ReturnType<typeof connectedClient>>['client'], orderId: string) {
  const pivot = await client.callTool({ name: 'pivot_order_lines', arguments: { source: { type: 'Order', pks: [orderId] } } })
  const lines = JSON.parse((pivot.content as any)[0].text).objects as Array<{ pk: string; properties: { qty: number } }>
  for (const line of lines) {
    const r = await client.callTool({ name: 'fulfill_order_line', arguments: { lineId: line.pk, shipQty: line.properties.qty } })
    assert.notEqual(r.isError, true, JSON.stringify(r))
  }
}

test('fulfill_order_line records partial fulfilment as ontology-owned state', async () => {
  const { client, rt, legacy } = await connectedClient()
  const lineId = 'L-N-A-1002-ITM-101' // Keyboard x3 on N-A-1002

  const partial = await client.callTool({ name: 'fulfill_order_line', arguments: { lineId, shipQty: 1 } })
  assert.equal(partial.isError, undefined)
  assert.equal(rt.get('OrderLine', lineId, { actor: 'user:hq' })!.properties.fulfilledQty, 1)

  // Numeric invariant: cumulative fulfilment cannot exceed qty.
  const over = await client.callTool({ name: 'fulfill_order_line', arguments: { lineId, shipQty: 3 } })
  assert.equal(over.isError, true)
  assert.equal(JSON.parse((over.content as any)[0].text).error.code, 'OVERFULFILLMENT')
  assert.equal(rt.get('OrderLine', lineId, { actor: 'user:hq' })!.properties.fulfilledQty, 1) // unchanged

  // Ontology-owned state survives a full re-index of the source snapshot.
  rt.load(integrate(legacy))
  assert.equal(rt.get('OrderLine', lineId, { actor: 'user:hq' })!.properties.fulfilledQty, 1)

  // Lines of a cancelled order are frozen.
  await client.callTool({ name: 'cancel_order', arguments: { orderId: 'N-A-1002', reason: 'learning fulfilment' } })
  const frozen = await client.callTool({ name: 'fulfill_order_line', arguments: { lineId, shipQty: 1 } })
  assert.equal(frozen.isError, true)
  assert.equal(JSON.parse((frozen.content as any)[0].text).error.code, 'CANCELLED_ORDER_LINE')
})

test('ship_order requires every line fully fulfilled before the source-backed status change', async () => {
  const { client, rt } = await connectedClient()

  const early = await client.callTool({ name: 'ship_order', arguments: { orderId: 'S-SO-77' } })
  assert.equal(early.isError, true)
  assert.equal(JSON.parse((early.content as any)[0].text).error.code, 'ORDER_NOT_FULLY_FULFILLED')
  assert.equal(rt.get('Order', 'S-SO-77', { actor: 'user:hq' })!.properties.status, 'pending')

  await fulfilAllLines(client, 'S-SO-77')
  const allowed = await client.callTool({ name: 'ship_order', arguments: { orderId: 'S-SO-77' } })
  assert.equal(allowed.isError, undefined)
  assert.equal(rt.get('Order', 'S-SO-77', { actor: 'user:hq' })!.properties.status, 'shipped')
})

test('ship_order moves a pending order to shipped and writes both systems of record back', async () => {
  const { client, rt, legacy } = await connectedClient()

  // North order: integer status code 1 means shipped in the legacy schema.
  await fulfilAllLines(client, 'N-A-1002')
  const north = await client.callTool({ name: 'ship_order', arguments: { orderId: 'N-A-1002' } })
  assert.equal(north.isError, undefined)
  assert.equal(rt.get('Order', 'N-A-1002', { actor: 'user:hq' })!.properties.status, 'shipped')
  assert.deepEqual(
    legacy.north.prepare('SELECT stat FROM tbl_order WHERE order_no = ?').get('A-1002'),
    { stat: 1 },
  )

  // South order: text status, upper-cased by the adapter.
  await fulfilAllLines(client, 'S-SO-77')
  const south = await client.callTool({ name: 'ship_order', arguments: { orderId: 'S-SO-77' } })
  assert.equal(south.isError, undefined)
  assert.equal(rt.get('Order', 'S-SO-77', { actor: 'user:hq' })!.properties.status, 'shipped')
  assert.deepEqual(
    legacy.south.prepare('SELECT ORDER_STATUS FROM SALES_ORDER WHERE ORDER_ID = ?').get('SO-77'),
    { ORDER_STATUS: 'SHIPPED' },
  )
})

test('ship_order refuses orders that are not pending, with machine-readable codes', async () => {
  const { client, rt } = await connectedClient()

  // Already shipped — the two shipped fixtures.
  const doubleShip = await client.callTool({ name: 'ship_order', arguments: { orderId: 'N-A-1001' } })
  assert.equal(doubleShip.isError, true)
  assert.equal(JSON.parse((doubleShip.content as any)[0].text).error.code, 'ORDER_ALREADY_SHIPPED')

  // Cancelled first, then an attempt to ship it — the state machine has no
  // cancelled → shipped transition.
  const cancel = await client.callTool({ name: 'cancel_order', arguments: { orderId: 'N-A-1002', reason: 'learning actions' } })
  assert.equal(cancel.isError, undefined)
  const shipCancelled = await client.callTool({ name: 'ship_order', arguments: { orderId: 'N-A-1002' } })
  assert.equal(shipCancelled.isError, true)
  assert.equal(JSON.parse((shipCancelled.content as any)[0].text).error.code, 'CANCELLED_ORDER_CANNOT_SHIP')
  // A refused action changes nothing.
  assert.equal(rt.get('Order', 'N-A-1002', { actor: 'user:hq' })!.properties.status, 'cancelled')
})

test('ship_order enforces stock through a cross-object precondition', async () => {
  const { client, rt, legacy } = await connectedClient()

  // N-A-1002 demands Keyboard x3. Drop the ERP stock below that, then re-index
  // so the ontology's Product snapshot reflects the system of record.
  legacy.south.prepare("UPDATE ITEM_MASTER SET STOCK_QTY = 2 WHERE ITEM_ID = 'ITM-101'").run()
  rt.load(integrate(legacy))

  const refused = await client.callTool({ name: 'ship_order', arguments: { orderId: 'N-A-1002' } })
  assert.equal(refused.isError, true)
  const payload = JSON.parse((refused.content as any)[0].text)
  assert.equal(payload.error.code, 'INSUFFICIENT_STOCK')
  assert.match(payload.error.message, /ITM-101|Keyboard/)
  // The rule fires before any edit or write-back: nothing moved.
  assert.equal(rt.get('Order', 'N-A-1002', { actor: 'user:hq' })!.properties.status, 'pending')
  assert.deepEqual(
    legacy.north.prepare('SELECT stat FROM tbl_order WHERE order_no = ?').get('A-1002'),
    { stat: 0 },
  )

  // An order whose products remain stocked is unaffected by the rule:
  // N-A-1003 only needs Mouse x1, whose stock is untouched.
  await fulfilAllLines(client, 'N-A-1003')
  const allowed = await client.callTool({ name: 'ship_order', arguments: { orderId: 'N-A-1003' } })
  assert.equal(allowed.isError, undefined)
  assert.equal(rt.get('Order', 'N-A-1003', { actor: 'user:hq' })!.properties.status, 'shipped')
})

test('shipment_readiness is a read-only function that reports every blocker', async () => {
  const { client, rt, legacy } = await connectedClient()
  const call = async (orderId: string) => {
    const result = await client.callTool({ name: 'shipment_readiness', arguments: { orderId } })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    return JSON.parse((result.content as any)[0].text)
  }

  // Fresh pending order: stocked but nothing fulfilled yet. The Function
  // returns the blocker and per-line progress without attempting a write.
  const pending = await call('S-SO-77')
  assert.equal(pending.ready, false)
  assert.deepEqual(pending.reasons.map((r: any) => r.code), ['ORDER_NOT_FULLY_FULFILLED'])
  assert.equal(pending.lines.length, 2)
  assert.ok(pending.lines.every((line: any) => line.fulfilledQty === 0 && line.inStock))

  // The same blocker the Action gate returns — query and enforcement agree.
  const ship = await client.callTool({ name: 'ship_order', arguments: { orderId: 'S-SO-77' } })
  assert.equal(JSON.parse((ship.content as any)[0].text).error.code, pending.reasons[0].code)

  // Fulfil one of two lines: readiness still blocked, now with progress detail.
  const firstLine = pending.lines[0]
  await client.callTool({ name: 'fulfill_order_line', arguments: { lineId: firstLine.lineId, shipQty: firstLine.qty } })
  const partial = await call('S-SO-77')
  assert.equal(partial.ready, false)
  assert.equal(partial.lines.filter((line: any) => line.fulfilled).length, 1)

  // Complete the rest: ready, no reasons. No audit entry was written by any
  // of these read calls — only the fulfil/ship attempts are audited.
  for (const line of partial.lines.filter((l: any) => !l.fulfilled)) {
    await client.callTool({ name: 'fulfill_order_line', arguments: { lineId: line.lineId, shipQty: line.qty } })
  }
  const ready = await call('S-SO-77')
  assert.equal(ready.ready, true)
  assert.deepEqual(ready.reasons, [])
  assert.ok(rt.auditLog().every((entry) => entry.action !== 'shipmentReadiness'))

  // Invalid params are refused before the function runs; unknown/hidden
  // targets surface as a normal error, not a leak of existence.
  const badParams = await client.callTool({ name: 'shipment_readiness', arguments: {} })
  assert.equal(badParams.isError, true)
  const missing = await client.callTool({ name: 'shipment_readiness', arguments: { orderId: 'NOPE' } })
  assert.equal(missing.isError, true)
})

test('aggregate rejects property names the model does not define', async () => {
  const { client } = await connectedClient()
  const result = await client.callTool({ name: 'aggregate_order', arguments: { pks: [], group_by: 'nonexistent' } })
  assert.equal(result.isError, true)
  for (const sum of ['nonexistent', 'status']) {
    assert.equal((await client.callTool({ name: 'aggregate_order', arguments: { pks: [], sum } })).isError, true)
  }
})

test('wrapped numeric properties (nullable/optional/defaulted/stacked) are still summable', async () => {
  const mini = defineOntology({
    name: 'mini',
    objects: {
      Thing: defineObject({
        primaryKey: 'id',
        properties: {
          id: z.string(),
          label: z.string(),
          score: z.number().nullable(),
          bonus: z.number().default(0),
          depth: z.number().nullable().optional(),
        },
      }),
    },
    links: {},
    actions: {},
  })
  const rt = createRuntime(mini, new Database(':memory:'))
  rt.load({ objects: { Thing: [
    { id: 'T1', label: 'a', score: 5, bonus: 2, depth: 3 },
    { id: 'T2', label: 'a', score: null, bonus: 1 },
  ] } })
  const server = buildMcpServer(rt)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'mini-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

  for (const [property, expected] of [['score', 5], ['bonus', 3], ['depth', 3]] as const) {
    const result = await client.callTool({
      name: 'aggregate_thing',
      arguments: { pks: property === 'bonus' ? ['T1', 'T2'] : ['T1'], group_by: 'label', sum: property },
    })
    assert.notEqual(result.isError, true, `${property} should be summable`)
    const groups = JSON.parse((result.content as any)[0].text)
    assert.equal(groups.values[0].metrics.count, property === 'bonus' ? 2 : 1)
    assert.equal(groups.values[0].metrics.sum, expected)
  }
  const unsupported = await client.callTool({ name: 'aggregate_thing', arguments: { pks: ['T1', 'T2'], group_by: 'label', sum: 'score' } })
  assert.equal(unsupported.isError, true, 'null is not silently coerced to zero')
})

test('an agent write creates ontology-owned state that survives re-indexing', async () => {
  const { client, rt, legacy } = await connectedClient()
  const filed = await client.callTool({
    name: 'add_order_note',
    arguments: { orderId: 'N-A-1002', noteId: 'NOTE-1', text: 'audit the north orders', author: 'agent-ops' },
  })
  assert.notEqual(filed.isError, true)
  // The pipeline runs again over the live legacy systems.
  rt.load(integrate(legacy))
  const traverse = await client.callTool({
    name: 'traverse_order_notes',
    arguments: { source: rt.get('Order', 'N-A-1002', { actor: 'agent:test' }) },
  })
  const notes = JSON.parse((traverse.content as any)[0].text).objects
  assert.deepEqual(notes.map((n: any) => n.pk), ['NOTE-1'])
})

test('derived tool names that collide fail at build time, both origins named', () => {
  const clashObjects = {
    Order: defineObject({ primaryKey: 'id', properties: { id: z.string() } }),
  }

  const clash = defineOntology({
    name: 'clash',
    objects: clashObjects,
    links: {},
    actions: {
      searchOrder: defineAction(clashObjects, {
        object: 'Order',
        targetParam: 'id',
        params: { id: z.string() },
        preconditions: [],
        effects: () => [],
      }),
    },
  })
  const rt = createRuntime(clash, new Database(':memory:'))
  // Both origins are named, so the fix is findable from the error alone.
  assert.throws(() => buildMcpServer(rt), /collision.*search_order.*object type Order.*action searchOrder/)
})

test('an allowed agent write lands, is audited, and reaches the system of record', async () => {
  const { client, rt, legacy } = await connectedClient()
  const result = await client.callTool({
    name: 'cancel_order',
    arguments: { orderId: 'S-SO-77', reason: 'duplicate' },
  })
  assert.notEqual(result.isError, true)
  assert.equal(rt.get('Order', 'S-SO-77', { actor: 'user:hq' })!.properties.status, 'cancelled')

  const row = legacy.south
    .prepare("SELECT ORDER_STATUS FROM SALES_ORDER WHERE ORDER_ID = 'SO-77'")
    .get() as { ORDER_STATUS: string }
  assert.equal(row.ORDER_STATUS, 'CANCELLED')

  const audit = await client.callTool({ name: 'read_audit_log', arguments: { status: 'applied' } })
  const entries = JSON.parse((audit.content as any)[0].text)
  assert.equal(entries.length, 1)
  assert.match(entries[0].actor, /^agent:/)
})
