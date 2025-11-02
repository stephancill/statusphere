import { NodeOAuthClient } from '@atproto/oauth-client-node'
import { Firehose } from '@atproto/sync'
import { pino } from 'pino'

import { createOAuthClient } from '#/auth/client'
import { createDb, Database, migrateToLatest } from '#/db'
import { createIngester } from '#/ingester'
import { createJobQueue } from '#/job-queue'
import { env } from '#/env'
import {
  BidirectionalResolver,
  createBidirectionalResolver,
} from '#/id-resolver'

/**
 * Application state passed to the router and elsewhere
 */
export type AppContext = {
  db: Database
  ingester: Firehose
  jobQueue: { start: () => void; destroy: () => Promise<void> }
  logger: ReturnType<typeof pino>
  oauthClient: NodeOAuthClient
  resolver: BidirectionalResolver
  destroy: () => Promise<void>
}

export async function createAppContext(): Promise<AppContext> {
  const db = createDb(env.DATABASE_URL)
  await migrateToLatest(db)
  const oauthClient = await createOAuthClient(db)
  const ingester = createIngester(db)
  const jobQueue = createJobQueue(db, oauthClient)
  const logger: ReturnType<typeof pino> = pino({
    name: 'server',
    level: env.LOG_LEVEL,
  })
  const resolver = createBidirectionalResolver(oauthClient)

  return {
    db,
    ingester,
    jobQueue,
    logger,
    oauthClient,
    resolver,

    async destroy() {
      await jobQueue.destroy()
      await ingester.destroy()
      await db.destroy()
    },
  }
}
