/**
 * The ontology: the business, modeled once, on top of data that already
 * exists. Objects are nouns, links are relationships, actions are the verbs —
 * with the business rules attached to the verbs.
 */
import { z } from 'zod'
import {
  create, defineAction, defineLink, defineObject, defineOntology, link, modify, reject,
  type Runtime,
} from '../../src/core.js'

/**
 * The read-only surface business rules may use. Mirroring the factory example:
 * rules need current related objects, so they receive the runtime's read
 * methods — never its write path. The getter is resolved after the runtime is
 * constructed (see runtime.ts).
 */
type OrdersRead = Pick<Runtime, 'get' | 'traverse' | 'pivot' | 'filter' | 'intersect'>

const objects = {
  Customer: defineObject({
    description: 'A customer of the merged company',
    primaryKey: 'id',
    properties: {
      id: z.string(),
      name: z.string(),
      region: z.string(),
    },
    source: 'north.tbl_cust ∪ south.CUSTOMER_MASTER',
  }),

  Order: defineObject({
    description: 'A sales order, unified across both legacy systems',
    primaryKey: 'id',
    // Row-level visibility, attached to the model: a sales rep sees only
    // the orders of their own legacy system; hq, agents, and infrastructure
    // see everything. Types without a visibility slot are visible to all
    // (fail-open — declared in the README).
    visibility: ({ object, actor }) =>
      actor === `user:${object.properties.sourceSystem}-sales` ||
      actor === 'user:hq' ||
      actor.startsWith('agent:') ||
      actor.startsWith('system:'),
    properties: {
      id: z.string(),
      // Source-backed: both legacy systems master this value.
      status: z.enum(['pending', 'shipped', 'cancelled']),
      total: z.number().int(), // minor units — money is not a float
      assignee: z.string().nullable(),
      // Which system of record this order lives in — write-back routes on this.
      sourceSystem: z.enum(['north', 'south']),
      sourceId: z.string(),
    },
    // Authority, declared property by property: neither legacy system has
    // an assignee column, so the ontology owns it — it starts null, no
    // snapshot may supply it, and it survives re-indexing. Every other
    // property is source-backed: the snapshot speaks, write-back governs.
    owned: { assignee: null },
    source: 'north.tbl_order ∪ south.SALES_ORDER',
  }),

  Product: defineObject({
    description: 'An item from the ERP item master',
    primaryKey: 'id',
    properties: {
      id: z.string(),
      name: z.string(),
      stock: z.number(),
    },
    source: 'south.ITEM_MASTER',
  }),

  OrderLine: defineObject({
    description:
      'One line of a sales order: a quantity of one product. Both legacy systems keep line '
      + 'items in their own tables, so a line is a business entity with its own identity, not a '
      + 'bare Order → Product connection — its qty cannot live on a link (link properties are '
      + 'unsupported; see docs/IMPLEMENTATION.md).',
    primaryKey: 'id',
    // Same row-level boundary as Order: a line belongs to exactly one legacy
    // system, and link traversal re-applies the endpoint's own visibility,
    // so without this slot a sales rep could read the other system's lines.
    visibility: ({ object, actor }) =>
      actor === `user:${object.properties.sourceSystem}-sales` ||
      actor === 'user:hq' ||
      actor.startsWith('agent:') ||
      actor.startsWith('system:'),
    properties: {
      id: z.string(),
      // The quantity is the line's own state: it describes neither the whole
      // order nor the product, but this order's demand for this product.
      qty: z.number().int().positive(),
      // How many of this line have actually been fulfilled. Neither legacy
      // system tracks partial fulfilment, so the ontology owns this value:
      // no snapshot may supply it, it starts at 0, and it survives re-index
      // through the overlay.
      fulfilledQty: z.number().int().nonnegative(),
      sourceSystem: z.enum(['north', 'south']),
    },
    owned: { fulfilledQty: 0 },
    source: 'north.tbl_order_line ∪ south.ORDER_LINE',
  }),

  Note: defineObject({
    description: 'A triage note — state no source system has a table for',
    primaryKey: 'id',
    // The whole type is ontology-owned, existence included: no source
    // supplies notes, actions create them, and they survive re-indexing.
    owned: true,
    properties: {
      id: z.string(),
      text: z.string(),
      author: z.string(),
    },
  }),
}

export function createOrdersOntology(read: () => OrdersRead) {
  return defineOntology({
  name: 'orders',

  objects,

  links: {
    customerOrders: defineLink({
      from: 'Customer',
      to: 'Order',
      kind: 'one-to-many',
      // The foreign key lives in the legacy schemas; here the relationship
      // is represented once, as a link — not duplicated as a property.
      via: 'foreign key (north.tbl_order.cust_cd ∪ south.SALES_ORDER.CUST_ID)',
    }),
    // The reified line sits between Order and Product. The old many-to-many
    // link could only say "this order contains that product"; the two
    // one-to-many links preserve how many.
    orderLines: defineLink({
      from: 'Order',
      to: 'OrderLine',
      kind: 'one-to-many',
      via: 'line tables (north.tbl_order_line.order_no ∪ south.ORDER_LINE.ORDER_ID)',
    }),
    // A product appears on many lines; each line references exactly one
    // product. One-to-many with Product on the "one" side, mirroring
    // orderLines — the line is the "many" end of both relationships.
    productLines: defineLink({
      from: 'Product',
      to: 'OrderLine',
      kind: 'one-to-many',
      via: 'line tables (north.tbl_order_line.item_cd ∪ south.ORDER_LINE.ITEM_ID)',
    }),
    orderNotes: defineLink({
      from: 'Order',
      to: 'Note',
      kind: 'one-to-many',
      // Ontology-owned, like the notes themselves: no source supplies these
      // links, and they survive re-indexing.
      owned: true,
    }),
  },

  actions: {
    /**
     * The verb this whole repository exists to demonstrate. The rule
     * "a shipped order cannot be cancelled" is a domain invariant — no
     * permission system can express it, and every caller of the API meets
     * the same gate. Cancellation is written back to the originating legacy
     * system.
     */
    cancelOrder: defineAction(objects, {
      description: 'Cancel an order. Shipped orders cannot be cancelled.',
      object: 'Order',
      targetParam: 'orderId',
      params: {
        orderId: z.string(),
        reason: z.string().min(1),
      },
      preconditions: [
        ({ object }) =>
          object.properties.status === 'shipped'
            ? reject('SHIPPED_ORDER_CANNOT_BE_CANCELLED', `order ${object.pk} has already shipped`)
            : undefined,
        ({ object }) =>
          object.properties.status === 'cancelled'
            ? reject('ORDER_ALREADY_CANCELLED', `order ${object.pk} is already cancelled`)
            : undefined,
      ],
      effects: ({ object }) => [modify(object, { status: 'cancelled' })],
      writeback: true,
    }),

    /**
     * The other half of the order lifecycle: move a pending order to shipped.
     * Shipping is source-backed exactly like cancellation — the legacy ERP is
     * the system of record, so the edit plan crosses the same write-back gate.
     * The state machine is expressed as preconditions: only a pending order
     * can ship, so double-shipping and shipping a cancelled order are refused
     * at the model instead of being hoped against at every caller.
     */
    shipOrder: defineAction(objects, {
      description: 'Ship a pending order. Already shipped or cancelled orders cannot ship.',
      object: 'Order',
      targetParam: 'orderId',
      params: {
        orderId: z.string(),
      },
      preconditions: [
        ({ object }) =>
          object.properties.status === 'shipped'
            ? reject('ORDER_ALREADY_SHIPPED', `order ${object.pk} has already shipped`)
            : undefined,
        ({ object }) =>
          object.properties.status === 'cancelled'
            ? reject('CANCELLED_ORDER_CANNOT_SHIP', `order ${object.pk} is cancelled and cannot ship`)
            : undefined,
        // A cross-object rule: the order can ship only if every line's
        // product has enough stock. The read getter reaches related objects
        // under this caller's actor — the rule sees no more than the caller
        // may see, and still cannot write anything.
        ({ object, actor }) => {
          const r = read()
          const lines = r.traverse(object, 'orderLines', { actor })
          for (const line of lines.objects) {
            const products = r.traverse(line, 'productLines', { actor, direction: 'reverse' })
            const product = products.objects[0]
            if (!product) {
              return reject('BROKEN_ORDER_LINE', `line ${line.pk} references no product`)
            }
            const { qty } = line.properties as { qty: number }
            const { stock, name } = product.properties as { stock: number; name: string }
            if (stock < qty) {
              return reject(
                'INSUFFICIENT_STOCK',
                `order ${object.pk} cannot ship: ${name} stock ${stock} < required ${qty} (line ${line.pk})`,
              )
            }
          }
        },
        // Fulfilment completeness: shipping is the source-backed confirmation
        // that every line has been fulfilled. Line fulfilment is ontology-owned,
        // so it cannot live in this action's plan (MIXED_AUTHORITY) — instead
        // the rule reads the lines' state and requires them all complete. The
        // workflow is therefore two actions on opposite sides of the authority
        // line: fulfillOrderLine (ontology) until complete, then shipOrder.
        ({ object, actor }) => {
          const lines = read().traverse(object, 'orderLines', { actor })
          if (lines.objects.length === 0) {
            return reject('ORDER_HAS_NO_LINES', `order ${object.pk} has no order lines to fulfil`)
          }
          const unfinished = lines.objects.filter((line) => {
            const props = line.properties as { fulfilledQty: number; qty: number }
            return props.fulfilledQty < props.qty
          })
          if (unfinished.length > 0) {
            return reject(
              'ORDER_NOT_FULLY_FULFILLED',
              `order ${object.pk} has ${unfinished.length} unfulfilled line(s); `
                + `fulfil them before shipping (e.g. ${unfinished[0].pk})`,
            )
          }
        },
      ],
      effects: ({ object }) => [modify(object, { status: 'shipped' })],
      writeback: true,
    }),

    /**
     * Partial fulfilment at line granularity. The legacy systems only model a
     * whole-order status, so the running fulfilledQty is ontology-owned state
     * with no write-back. A numeric invariant — never fulfil more than the
     * line demanded — replaces the state-machine preconditions of shipOrder.
     */
    fulfillOrderLine: defineAction(objects, {
      description: 'Fulfil part of an order line. Cumulative quantity cannot exceed its qty.',
      object: 'OrderLine',
      targetParam: 'lineId',
      params: {
        lineId: z.string(),
        shipQty: z.number().int().positive(),
      },
      preconditions: [
        ({ object, params }) => {
          const next = object.properties.fulfilledQty + params.shipQty
          if (next > object.properties.qty) {
            return reject(
              'OVERFULFILLMENT',
              `line ${object.pk}: would fulfil ${next}, exceeding qty ${object.properties.qty}`,
            )
          }
        },
        // A line of a cancelled order must not move — reaching the parent
        // order reuses the injected read interface from the stock rule.
        ({ object, actor }) => {
          const orders = read().traverse(object, 'orderLines', { actor, direction: 'reverse' })
          const order = orders.objects[0]
          if (order && order.properties.status === 'cancelled') {
            return reject('CANCELLED_ORDER_LINE', `line ${object.pk} belongs to cancelled order ${order.pk}`)
          }
        },
      ],
      effects: ({ object, params }) => [
        modify(object, { fulfilledQty: object.properties.fulfilledQty + params.shipQty }),
      ],
    }),

    /**
     * A purely ontology-owned decision: neither legacy system has an assignee
     * column, so the ontology's own store is the system of record for it.
     * Note what this action does NOT touch — `status` is source-backed, and
     * assignment has no business changing it. Reassignment overwrites the
     * previous assignee; every attempt, either way, is on the audit log.
     */
    assignOrder: defineAction(objects, {
      description: 'Assign a pending order to a person for fulfilment.',
      object: 'Order',
      targetParam: 'orderId',
      params: {
        orderId: z.string(),
        assignee: z.string().min(1),
      },
      preconditions: [
        ({ object }) =>
          object.properties.status !== 'pending'
            ? reject('ORDER_NOT_ASSIGNABLE', `order ${object.pk} is ${object.properties.status}, only pending orders can be assigned`)
            : undefined,
      ],
      effects: ({ object, params }) => [modify(object, { assignee: params.assignee })],
    }),

    /**
     * Creates ontology-owned state and rewires the ontology-owned part of
     * the graph in one atomic plan: the note is created and linked to the
     * order under the same gate — the order must exist and be visible to the
     * actor, and the one-to-many cardinality of orderNotes is enforced.
     * Notes are ontology-owned, so no write-back; the caller supplies the id
     * (see "Retries" in docs/IMPLEMENTATION.md — an invocation-supplied
     * id is also the minimal idempotency hook).
     */
    addOrderNote: defineAction(objects, {
      description: 'File a triage note against an order.',
      object: 'Order',
      targetParam: 'orderId',
      params: {
        orderId: z.string(),
        noteId: z.string().min(1),
        text: z.string().min(1),
        author: z.string().min(1),
      },
      preconditions: [],
      effects: ({ object, params }) => [
        create('Note', params.noteId, {
          id: params.noteId,
          text: params.text,
          author: params.author,
        }),
        link('orderNotes', object.pk, params.noteId),
      ],
    }),
  },
  })
}

export type Orders = ReturnType<typeof createOrdersOntology>
