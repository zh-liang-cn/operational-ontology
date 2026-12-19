import Database from 'better-sqlite3'
import { createRuntime, type Runtime } from '../../src/core.js'
import { createFixtures, type LegacyDbs } from './fixtures.js'
import { integrate } from './integrate.js'
import { createOrdersOntology, type Orders } from './ontology.js'
import { createErpAdapter } from './erp-adapter.js'

export interface OrdersApp {
  rt: Runtime<Orders>
  legacy: LegacyDbs
  close: () => void
}

/**
 * Wire the orders ontology onto an in-memory store. The read getter is passed
 * in before `rt` exists: rules and functions resolve it only when an action
 * runs, by which time the runtime has been constructed and indexed.
 */
export function createOrders(dbs?: LegacyDbs): OrdersApp {
  // Tests inject fixtures rooted in a unique temp directory; production
  // callers get the deterministic on-disk seed data by default.
  const legacy = dbs ?? createFixtures()
  const store = new Database(':memory:')
  let rt: Runtime<Orders>
  const ontology = createOrdersOntology(() => rt)
  rt = createRuntime(ontology, store, { writeback: createErpAdapter(legacy) })
  rt.load(integrate(legacy))
  return {
    rt,
    legacy,
    close() {
      store.close()
      legacy.north.close()
      legacy.south.close()
    },
  }
}
