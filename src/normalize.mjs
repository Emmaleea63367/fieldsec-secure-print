import { assertPolicy } from './errors.mjs'

// 资料项都是数组元组：位置即字段。这里只做形状与取值校验，不臆造缺失的时间。
export function normalizeObservation(input) {
  assertPolicy(input && typeof input === 'object' && !Array.isArray(input),
    'INPUT_SHAPE', '观测资料必须是 JSON 对象')

  const rosters = input.rosters
  assertPolicy(rosters && typeof rosters === 'object' && !Array.isArray(rosters),
    'INPUT_SHAPE', 'rosters 必须是场次对象')

  const fields = input.fields
  assertPolicy(fields && Array.isArray(fields.normal) && Array.isArray(fields.emergency),
    'INPUT_SHAPE', 'fields 必须给出 normal 与 emergency 字段列表')

  const stations = input.stations
  assertPolicy(stations && typeof stations === 'object' && !Array.isArray(stations),
    'INPUT_SHAPE', 'stations 必须是站对象')
  for (const [id, station] of Object.entries(stations)) {
    assertPolicy(typeof station?.privateRelease === 'boolean' && typeof station?.wasteReceipt === 'boolean',
      'INPUT_SHAPE', `站 ${id} 缺少 privateRelease/wasteReceipt 能力`)
  }

  assertPolicy(Array.isArray(input.handoffs), 'INPUT_SHAPE', 'handoffs 必须是数组')
  for (const handoff of input.handoffs) {
    assertPolicy(Array.isArray(handoff) && handoff.length === 3 && typeof handoff[2] === 'string',
      'INPUT_SHAPE', 'handoffs 条目应为 [at, session, teacher]')
  }

  assertPolicy(Array.isArray(input.jobs), 'INPUT_SHAPE', 'jobs 必须是数组')
  for (const job of input.jobs) {
    assertPolicy(Array.isArray(job) && job.length === 6,
      'INPUT_SHAPE', 'jobs 条目应为 [station, jobId, session, revision, purpose, teacher]')
    assertPolicy(fields[job[4]], 'UNKNOWN_PURPOSE', `作业 ${job[1]} 的用途 ${job[4]} 没有字段定义`)
    assertPolicy(stations[job[0]], 'UNKNOWN_STATION', `作业 ${job[1]} 的站 ${job[0]} 不存在`)
  }

  assertPolicy(Array.isArray(input.receipts), 'INPUT_SHAPE', 'receipts 必须是数组')
  for (const receipt of input.receipts) {
    assertPolicy(Array.isArray(receipt) && receipt.length === 5 && Array.isArray(receipt[3]),
      'INPUT_SHAPE', 'receipts 条目应为 [at, station, jobId, pages, status]')
    assertPolicy(RECEIPT_STATUSES.has(receipt[4]), 'UNKNOWN_RECEIPT_STATUS',
      `回执状态 ${receipt[4]} 未知`)
  }

  assertPolicy(Array.isArray(input.requests || []), 'INPUT_SHAPE', 'requests 必须是数组')
  assertPolicy(Array.isArray(input.emergencyApprovals || []), 'INPUT_SHAPE', 'emergencyApprovals 必须是数组')
  assertPolicy(Array.isArray(input.rosterRevisions), 'INPUT_SHAPE', 'rosterRevisions 必须是数组')
  assertPolicy(Array.isArray(input.restrictedFields || []), 'INPUT_SHAPE', 'restrictedFields 必须是数组')
  assertPolicy(Array.isArray(input.rosterColumns || []), 'INPUT_SHAPE', 'rosterColumns 必须是数组')
  assertPolicy(Array.isArray(input.recovered || []), 'INPUT_SHAPE', 'recovered 必须是数组')

  for (const revision of input.rosterRevisions) {
    assertPolicy(Array.isArray(revision) && revision.length === 3,
      'INPUT_SHAPE', 'rosterRevisions 条目应为 [at, session, revision]')
  }
  for (const approval of input.emergencyApprovals || []) {
    assertPolicy(Array.isArray(approval) && approval.length === 7 && Array.isArray(approval[4]),
      'INPUT_SHAPE', 'emergencyApprovals 条目应为 [at, recipient, session, revision, fields, station, expiresAt]')
  }
  for (const request of input.requests || []) {
    assertPolicy(Array.isArray(request) && request.length === 6,
      'INPUT_SHAPE', 'requests 条目应为 [at, teacher, session, revision, purpose, station]')
  }
  for (const row of input.recovered || []) {
    assertPolicy(Array.isArray(row) && row.length >= 4 && Array.isArray(row[3]),
      'INPUT_SHAPE', 'recovered 条目应为 [at, station, jobId, pages]')
  }

  return input
}

export const RECEIPT_STATUSES = new Set([
  'received', 'printed', 'taken', 'cancelled', 'unknown', 'recovered',
])

// 只有明确出纸或明确领件才构成完成证据；received 只是进入设备，unknown 什么也不证明。
export const PRINT_EVIDENCE = new Set(['printed', 'taken'])
