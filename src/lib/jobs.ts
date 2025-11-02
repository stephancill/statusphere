import type { Database } from '#/db'

export type JobOptions = {
  id: string
  type: string
  data: Record<string, unknown>
  status?: 'pending' | 'completed' | 'failed'
}

/**
 * Queue a job with duplicate prevention based on job ID
 */
export async function queueJob(
  db: Database,
  options: JobOptions,
): Promise<void> {
  const { id, type, data, status = 'pending' } = options

  await db
    .insertInto('jobs')
    .values({
      id,
      type,
      data: JSON.stringify(data),
      status,
      createdAt: new Date().toISOString(),
      completedAt: null,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()
}

/**
 * Queue multiple jobs in a single batch insert
 */
export async function queueBatch(
  db: Database,
  jobs: JobOptions[],
): Promise<void> {
  if (jobs.length === 0) return

  const now = new Date().toISOString()

  await db
    .insertInto('jobs')
    .values(
      jobs.map(({ id, type, data, status = 'pending' }) => ({
        id,
        type,
        data: JSON.stringify(data),
        status,
        createdAt: now,
        completedAt: null,
      })),
    )
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()
}
