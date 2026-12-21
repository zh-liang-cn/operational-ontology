/**
 * Shipment readiness: the cross-object facts shipOrder requires, expressed once.
 *
 * Both the Action precondition and the read-only `shipmentReadiness` Function
 * call this module, so "can this order ship?" cannot drift between what an
 * agent can query and what the gate actually enforces. It only reads through
 * the runtime's read surface, under the caller's actor, and returns data —
 * never edits and never audits.
 */
import type { ObjectInstance, Runtime, Violation } from '../../src/core.js'
import { reject } from '../../src/core.js'

/** The same restricted read surface injected into business rules. */
export type OrdersRead = Pick<Runtime, 'get' | 'traverse' | 'pivot' | 'filter' | 'intersect'>

export interface LineReadiness {
  lineId: string
  productId: string | null
  productName: string | null
  qty: number
  fulfilledQty: number
  stock: number | null
  fulfilled: boolean
  inStock: boolean
}

export interface ShipmentReadiness {
  orderId: string
  ready: boolean
  /** Machine-readable blockers, in check order; empty when ready. */
  reasons: Violation[]
  lines: LineReadiness[]
}

/**
 * Evaluate stock coverage and per-line fulfilment for one order.
 * Order status (shipped/cancelled) is deliberately NOT checked here: those
 * are state-machine transitions owned by shipOrder's first two preconditions,
 * while this function answers the fulfilment/stock question for any order.
 */
export function assessShipment(
  r: OrdersRead,
  order: ObjectInstance,
  actor: string,
): ShipmentReadiness {
  const reasons: Violation[] = []
  const lines: LineReadiness[] = []

  const orderLines = r.traverse(order, 'orderLines', { actor })

  // Pass 1 — line/product facts and stock blockers, in line order. The gate
  // historically checked every line's stock before fulfilment; preserve that
  // priority so firstBlocker returns the same code as the old preconditions.
  for (const line of orderLines.objects) {
    const { qty, fulfilledQty } = line.properties as { qty: number; fulfilledQty: number }
    const product = r.traverse(line, 'productLines', { actor, direction: 'reverse' }).objects[0]
    const productProps = product?.properties as { name: string; stock: number } | undefined

    if (!product) {
      reasons.push(reject('BROKEN_ORDER_LINE', `line ${line.pk} references no product`))
    }

    const fulfilled = fulfilledQty >= qty
    const inStock = productProps !== undefined && productProps.stock >= qty
    lines.push({
      lineId: line.pk,
      productId: product?.pk ?? null,
      productName: productProps?.name ?? null,
      qty,
      fulfilledQty,
      stock: productProps?.stock ?? null,
      fulfilled,
      inStock,
    })

    if (productProps && !inStock) {
      reasons.push(reject(
        'INSUFFICIENT_STOCK',
        `order ${order.pk} cannot ship: ${productProps.name} stock ${productProps.stock} `
          + `< required ${qty} (line ${line.pk})`,
      ))
    }
  }

  // Pass 2 — fulfilment completeness, one aggregate blocker like the original
  // precondition. Per-line detail is still available in `lines` for display.
  if (lines.length === 0) {
    reasons.push(reject('ORDER_HAS_NO_LINES', `order ${order.pk} has no order lines to fulfil`))
  } else {
    const unfinished = lines.filter((line) => !line.fulfilled)
    if (unfinished.length > 0) {
      reasons.push(reject(
        'ORDER_NOT_FULLY_FULFILLED',
        `order ${order.pk} has ${unfinished.length} unfulfilled line(s); `
          + `fulfil them before shipping (e.g. ${unfinished[0].lineId})`,
      ))
    }
  }

  return { orderId: order.pk, ready: reasons.length === 0, reasons, lines }
}

/** First blocker in the same order the gate checks them, for Action use. */
export function firstBlocker(report: ShipmentReadiness): Violation | undefined {
  return report.reasons[0]
}
