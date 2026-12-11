/**
 * Cloud Run entrypoint for the Switchboard web broker.
 * Uses Firestore in production (`GOOGLE_CLOUD_PROJECT` / `FIRESTORE_PROJECT_ID`)
 * and falls back to `MemoryBrokerStore` only when `BROKER_STORE=memory` is set
 * explicitly for local development.
 */
import { loadBrokerConfigFromEnv } from './config.ts'
import { createBrokerServer } from './app.ts'
import { FirestoreBrokerStore, MemoryBrokerStore, type BrokerStore } from './store.ts'

const config = loadBrokerConfigFromEnv(process.env)
const port = Number(process.env.PORT ?? 8080) || 8080

function createStore(): BrokerStore {
  if (process.env.BROKER_STORE === 'memory') {
    return new MemoryBrokerStore()
  }
  const projectId = process.env.FIRESTORE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? 'teejayproject'
  const databaseId = process.env.FIRESTORE_DATABASE_ID ?? '(default)'
  return new FirestoreBrokerStore(projectId, databaseId)
}

const server = createBrokerServer({ config, store: createStore() })
server.listen(port, '0.0.0.0', () => {
  console.log(`[switchboard-broker] listening on 0.0.0.0:${port} (origin=${config.publicOrigin})`)
})
