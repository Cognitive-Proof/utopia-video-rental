import { MongoClient } from 'mongodb'

import { createStore } from './src/app.ts'
import { HOST, readConfig } from './src/config.ts'

const config = readConfig()
const mongo = await new MongoClient(config.mongoUri).connect()
const store = await createStore({ config, db: mongo.db() })

const sweep = () => store.sweep().catch((error) => console.error(`could not sweep: ${(error as Error)?.name}`))
await sweep()
const timer = setInterval(sweep, 30_000)

const server = store.app.listen(config.port, () => console.log(`Utopia Video Rental on ${config.publicUrl}, as ${HOST}`))

const shutdown = async () => {
  clearInterval(timer)
  server.close()
  await store.close().catch(() => undefined)
  await mongo.close().catch(() => undefined)
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
