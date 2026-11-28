import { assertPolicy } from './errors.mjs'
import { normalizeObservation } from './normalize.mjs'

const stableSort = (rows, compare) => rows
  .map((value, index) => ({ value, index }))
  .sort((a, b) => compare(a.value, b.value) || a.index - b.index)
  .map(({ value }) => value)

export const jobKey = (station, jobId) => `${station}\u0000${jobId}`

export function createContext(rawInput) {
  const input = normalizeObservation(rawInput)

  const revisions = stableSort(
    input.rosterRevisions.map(row => ({ at: row[0], session: row[1], revision: row[2] })),
    (a, b) => a.at - b.at,
  )
  const handoffs = stableSort(
    input.handoffs.map(row => ({ at: row[0], session: row[1], teacher: row[2] })),
    (a, b) => a.at - b.at,
  )
  const approvals = stableSort(
    (input.emergencyApprovals || []).map((row, index) => ({
      index,
      at: row[0],
      recipient: row[1],
      session: row[2],
      revision: row[3],
      fields: [...row[4]],
      station: row[5],
      expiresAt: row[6],
    })),
    (a, b) => a.at - b.at,
  )

  const jobs = input.jobs.map(([station, jobId, session, revision, purpose, teacher]) => ({
    station,
    jobId,
    session,
    revision,
    purpose,
    teacher,
    key: jobKey(station, jobId),
    source: 'observation',
  }))
  const seen = new Set()
  for (const job of jobs) {
    assertPolicy(!seen.has(job.key), 'DUPLICATE_JOB', `站 ${job.station} 的作业号 ${job.jobId} 重复`)
    seen.add(job.key)
  }

  const receipts = stableSort(
    input.receipts.map((row, index) => ({
      index,
      at: row[0],
      station: row[1],
      jobId: row[2],
      pages: [...row[3]].sort((a, b) => a - b),
      status: row[4],
      key: jobKey(row[1], row[2]),
    })),
    (a, b) => a.at - b.at,
  )

  return {
    input,
    revisions,
    handoffs,
    approvals,
    jobs,
    jobsByKey: new Map(jobs.map(job => [job.key, job])),
    receipts,
    fields: {
      normal: [...input.fields.normal],
      emergency: [...input.fields.emergency],
    },
    restrictedFields: new Set(input.restrictedFields || []),
    rosterColumns: [...(input.rosterColumns || [])],
    stations: input.stations,
    recoveredEvidence: (input.recovered || []).map(row => ({
      at: row[0], station: row[1], jobId: row[2], pages: [...(row[3] || [])],
    })),
  }
}

export function revisionAt(ctx, session, at = Infinity) {
  let found = null
  for (const row of ctx.revisions) {
    if (row.session === session && row.at <= at) found = row.revision
  }
  return found
}

export function revisionKnown(ctx, session, revision) {
  const roster = ctx.input.rosters[session]
  return Boolean(roster && Object.hasOwn(roster, revision))
}

export function teacherAt(ctx, session, at = Infinity) {
  let found = null
  for (const row of ctx.handoffs) {
    if (row.session === session && row.at <= at) found = row.teacher
  }
  return found
}

export function rosterRows(ctx, session, revision) {
  const roster = ctx.input.rosters[session]
  assertPolicy(roster, 'UNKNOWN_SESSION', `没有场次 ${session} 的名册`)
  const rows = roster[revision]
  assertPolicy(Array.isArray(rows), 'UNKNOWN_REVISION', `场次 ${session} 没有版次 ${revision}`)
  return rows
}

export function rosterPages(ctx, session, revision) {
  return rosterRows(ctx, session, revision).map(row => row[0])
}

const columnIndex = (ctx, column) => ctx.rosterColumns.indexOf(column)

export function projectRow(ctx, session, revision, page, allowedFields) {
  const rows = rosterRows(ctx, session, revision)
  const row = rows.find(candidate => candidate[0] === page)
  assertPolicy(row, 'UNKNOWN_PAGE', `场次 ${session} 版次 ${revision} 没有页 ${page}`)
  const record = {}
  for (const field of allowedFields) {
    const index = columnIndex(ctx, field)
    assertPolicy(index >= 0, 'UNKNOWN_FIELD', `名册没有字段 ${field}`)
    record[field] = row[index]
  }
  return record
}

export function projectPages(ctx, session, revision, pages, allowedFields) {
  return pages.map(page => projectRow(ctx, session, revision, page, allowedFields))
}

export function receiptsFor(ctx, key, until = Infinity) {
  return ctx.receipts.filter(row => row.key === key && row.at <= until)
}

export function approvalMatches(approval, { recipient, session, revision, station }) {
  return approval.recipient === recipient
    && approval.session === session
    && approval.revision === revision
    && approval.station === station
}

export function approvalActive(approval, at) {
  // 批准在有效期内可用；到“过期时刻”即失效。
  return approval.at <= at && at < approval.expiresAt
}

export function stationCapabilities(ctx, stationId) {
  const station = ctx.stations[stationId]
  assertPolicy(station, 'UNKNOWN_STATION', `站 ${stationId} 不存在`)
  return station
}
