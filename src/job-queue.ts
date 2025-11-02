import { Agent } from '@atproto/api'
import type { NodeOAuthClient } from '@atproto/oauth-client-node'
import { IdResolver, MemoryCache } from '@atproto/identity'
import { sql } from 'kysely'
import * as Follow from '#/lexicon/types/app/bsky/graph/follow'
import * as Status from '#/lexicon/types/xyz/statusphere/status'
import type { Database } from '#/db'
import { queueBatch } from '#/lib/jobs'
import pino from 'pino'
import { env } from './env'

const HOUR = 60e3 * 60
const DAY = HOUR * 24

const POLL_INTERVAL_MS = 5000 // Poll every 5 seconds
const MAX_CONCURRENT_JOBS = 5 // Maximum number of jobs to process in parallel

type JobQueue = {
  start: () => void
  destroy: () => Promise<void>
}

// Helper to get an agent for reading public records from a specific DID
// Resolves the DID to its PDS host and creates an Agent pointing to it
async function getAgentForPublicRead(
  db: Database,
  oauthClient: NodeOAuthClient,
  targetDid?: string,
  logger?: pino.Logger,
): Promise<Agent> {
  // Try to get any authenticated session from the database
  const sessions = await db
    .selectFrom('auth_session')
    .selectAll()
    .limit(1)
    .execute()

  if (sessions.length > 0) {
    try {
      // Parse the session to get the DID
      const sessionData = JSON.parse(sessions[0].session)
      const did = sessionData.did
      if (did) {
        const oauthSession = await oauthClient.restore(did)
        if (oauthSession) {
          // Agent with OAuth session already has identity resolver configured
          return new Agent(oauthSession)
        }
      }
    } catch {
      // Fall through to default
    }
  }

  // If we have a target DID, resolve it to get the PDS URL from the DID document
  if (targetDid) {
    try {
      const idResolver = new IdResolver({
        plcUrl: env.PLC_URL,
        didCache: new MemoryCache(HOUR, DAY),
      })
      // Resolve the DID document to find the PDS service endpoint
      const doc = await idResolver.did.resolve(targetDid)
      if (doc) {
        // Find the AtprotoPersonalDataServer service endpoint
        const pdsService = doc.service?.find(
          (s) =>
            s.type === 'AtprotoPersonalDataServer' && s.id === '#atproto_pds',
        )
        if (pdsService && typeof pdsService.serviceEndpoint === 'string') {
          const pdsUrl = pdsService.serviceEndpoint
          logger?.debug({ targetDid, pds: pdsUrl }, 'resolved DID to PDS host')
          return new Agent({ service: pdsUrl })
        }
      }
    } catch (err) {
      logger?.warn(
        { err, targetDid },
        'failed to resolve DID to PDS, using default',
      )
      // Fall through to default service
    }
  }

  // Fallback: create an agent with default service
  // Note: This might not work for all DIDs if they're on different PDS hosts
  const service = env.PDS_URL || 'https://bsky.social'
  return new Agent({ service })
}

export function createJobQueue(
  db: Database,
  oauthClient: NodeOAuthClient,
): JobQueue {
  const logger = pino({ name: 'job-queue', level: env.LOG_LEVEL })
  let intervalId: NodeJS.Timeout | null = null
  const runningJobs = new Set<string>() // Track running job IDs
  let isPolling = false // Prevent concurrent polling

  const processJob = async (job: {
    id: string
    type: string
    data: string
  }) => {
    // Mark job as running
    runningJobs.add(job.id)

    try {
      logger.debug({ jobId: job.id, type: job.type }, 'processing job')

      if (job.type === 'backfill-follows') {
        const jobData = JSON.parse(job.data)
        const did = jobData.did

        if (!did) {
          throw new Error('backfill-follows job missing did in data')
        }

        logger.info({ jobId: job.id, did }, 'processing backfill-follows job')

        // Get OAuth session for the user
        const oauthSession = await oauthClient.restore(did)
        if (!oauthSession) {
          throw new Error(`Could not restore OAuth session for ${did}`)
        }

        const agent = new Agent(oauthSession)
        let cursor: string | undefined
        const jobsToQueue: Array<{
          id: string
          type: string
          data: Record<string, unknown>
        }> = []
        let pageCount = 0
        const MAX_BACKFILL_JOBS = 5000

        // Fetch all follows with pagination
        do {
          const followsResponse = await agent.com.atproto.repo.listRecords({
            collection: 'app.bsky.graph.follow',
            repo: did,
            limit: 100,
            cursor,
          })

          const follows = followsResponse?.data.records
            .filter((r) => Follow.isRecord(r.value))
            .map((r) => r.value as Follow.Record)

          pageCount++
          logger.debug(
            {
              jobId: job.id,
              did,
              page: pageCount,
              followsFound: follows.length,
              totalQueued: jobsToQueue.length,
            },
            'fetched follows page',
          )

          // Collect backfill-statuses jobs for each follow (up to max limit)
          for (const follow of follows) {
            if (jobsToQueue.length >= MAX_BACKFILL_JOBS) {
              logger.info(
                {
                  jobId: job.id,
                  did,
                  maxJobs: MAX_BACKFILL_JOBS,
                },
                'reached max backfill-statuses jobs limit',
              )
              break
            }
            const followDid = follow.subject
            jobsToQueue.push({
              id: `backfill-statuses-${followDid}`,
              type: 'backfill-statuses',
              data: { did: followDid },
            })
          }

          cursor = followsResponse?.data.cursor

          // Stop fetching more pages if we've reached the limit
          if (jobsToQueue.length >= MAX_BACKFILL_JOBS) {
            break
          }
        } while (cursor)

        // Batch insert all jobs
        await queueBatch(db, jobsToQueue)
        logger.info(
          {
            jobId: job.id,
            did,
            totalFollows: jobsToQueue.length,
            pagesProcessed: pageCount,
          },
          'queued backfill-statuses jobs for follows',
        )

        // Mark job as completed
        await db
          .updateTable('jobs')
          .set({
            status: 'completed',
            completedAt: new Date().toISOString(),
          })
          .where('id', '=', job.id)
          .execute()

        logger.info(
          {
            jobId: job.id,
            did,
            totalFollows: jobsToQueue.length,
            pagesProcessed: pageCount,
          },
          'completed backfill-follows job',
        )
      } else if (job.type === 'backfill-statuses') {
        const jobData = JSON.parse(job.data)
        const did = jobData.did

        if (!did) {
          throw new Error('backfill-statuses job missing did in data')
        }

        logger.info({ jobId: job.id, did }, 'processing backfill-statuses job')

        // Get an agent for reading public records
        // Pass the target DID so we can resolve it to its PDS host
        const agent = await getAgentForPublicRead(db, oauthClient, did, logger)
        let cursor: string | undefined
        const now = new Date()
        let pageCount = 0
        let totalStatuses = 0

        // Fetch all statuses with pagination
        do {
          const statusesResponse = await agent.com.atproto.repo.listRecords({
            collection: 'xyz.statusphere.status',
            repo: did,
            limit: 100,
            cursor,
          })

          const statuses = statusesResponse?.data.records
            .filter((r) => Status.isRecord(r.value))
            .filter((r) => Status.validateRecord(r.value).success)
            .map((r) => ({
              uri: r.uri,
              value: r.value as Status.Record,
            }))

          pageCount++
          logger.debug(
            {
              jobId: job.id,
              did,
              page: pageCount,
              statusesFound: statuses.length,
              totalProcessed: totalStatuses,
            },
            'fetched statuses page',
          )

          // Store statuses in the database with batch insert and conflict handling
          if (statuses.length > 0) {
            await db
              .insertInto('status')
              .values(
                statuses.map((s) => ({
                  uri: s.uri,
                  authorDid: did,
                  status: s.value.status,
                  createdAt: s.value.createdAt,
                  indexedAt: now.toISOString(),
                })),
              )
              .onConflict((oc) =>
                oc.column('uri').doUpdateSet({
                  status: sql`excluded.status`,
                  indexedAt: now.toISOString(),
                }),
              )
              .execute()

            totalStatuses += statuses.length
            logger.debug(
              {
                jobId: job.id,
                did,
                page: pageCount,
                statusesStored: statuses.length,
                totalProcessed: totalStatuses,
              },
              'stored statuses batch',
            )
          }

          cursor = statusesResponse?.data.cursor
        } while (cursor)

        // Mark job as completed
        await db
          .updateTable('jobs')
          .set({
            status: 'completed',
            completedAt: new Date().toISOString(),
          })
          .where('id', '=', job.id)
          .execute()

        logger.info(
          {
            jobId: job.id,
            did,
            totalStatuses,
            pagesProcessed: pageCount,
          },
          'completed backfill-statuses job',
        )
      } else {
        logger.warn({ jobId: job.id, type: job.type }, 'unknown job type')
        // Mark as failed
        await db
          .updateTable('jobs')
          .set({
            status: 'failed',
            completedAt: new Date().toISOString(),
          })
          .where('id', '=', job.id)
          .execute()
      }
    } catch (err) {
      logger.error({ err, jobId: job.id }, 'error processing job')
      // Mark as failed
      try {
        await db
          .updateTable('jobs')
          .set({
            status: 'failed',
            completedAt: new Date().toISOString(),
          })
          .where('id', '=', job.id)
          .execute()
      } catch (updateErr) {
        logger.error(
          { err: updateErr, jobId: job.id },
          'error updating job status',
        )
      }
    } finally {
      // Remove job from running set when done
      runningJobs.delete(job.id)
    }
  }

  const poll = async () => {
    if (isPolling) return
    isPolling = true

    try {
      // Calculate how many jobs we can start
      const availableSlots = MAX_CONCURRENT_JOBS - runningJobs.size

      if (availableSlots <= 0) {
        logger.debug(
          { running: runningJobs.size, max: MAX_CONCURRENT_JOBS },
          'all job slots occupied',
        )
        return
      }

      // Find incomplete jobs that aren't already running
      let query = db
        .selectFrom('jobs')
        .selectAll()
        .where('completedAt', 'is', null)
        .where('status', '!=', 'failed')
        .orderBy('createdAt', 'asc')
        .limit(availableSlots)

      // Exclude already running jobs if any
      if (runningJobs.size > 0) {
        query = query.where('id', 'not in', Array.from(runningJobs))
      }

      const incompleteJobs = await query.execute()

      if (incompleteJobs.length > 0) {
        logger.debug(
          {
            fetched: incompleteJobs.length,
            running: runningJobs.size,
            max: MAX_CONCURRENT_JOBS,
          },
          'starting jobs',
        )

        // Start all jobs in parallel (don't await)
        for (const job of incompleteJobs) {
          // Start job asynchronously - don't await
          processJob(job).catch((err) => {
            logger.error({ err, jobId: job.id }, 'unhandled error in job')
          })
        }
      }
    } catch (err) {
      logger.error({ err }, 'error polling jobs')
    } finally {
      isPolling = false
    }
  }

  const start = () => {
    logger.info('starting job queue')
    // Poll immediately, then set up interval
    poll()
    intervalId = setInterval(poll, POLL_INTERVAL_MS)
  }

  const destroy = async () => {
    logger.info('stopping job queue')
    if (intervalId) {
      clearInterval(intervalId)
      intervalId = null
    }
    // Wait for all running jobs to finish
    while (runningJobs.size > 0) {
      logger.debug(
        { running: runningJobs.size },
        'waiting for jobs to complete',
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    logger.info('all jobs completed')
  }

  return {
    start,
    destroy,
  }
}
