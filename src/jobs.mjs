import { assertPolicy } from './errors.mjs'
import {
  PRINT_EVIDENCE,
  RECEIPT_STATUSES,
} from './normalize.mjs'
import {
  jobKey,
  stationCapabilities,
} from './model.mjs'

const sorted = set => [...set].sort((a, b) => a - b)

// 每页取“最后一次被回执提到”的状态，而不是把历史上出现过的状态简单并集。
// 因此先出纸后撤销的页算已清空，先领件后点收的页算已收回。
function pageTimeline(ctx, job, receipts, at) {
  const events = receipts.map(row => ({
    at: row.at,
    order: row.index ?? 0,
    status: row.status,
    pages: row.pages,
  }))
  for (const row of ctx.recoveredEvidence) {
    if (row.station !== job.station || row.jobId !== job.jobId) continue
    if (at !== undefined && row.at > at) continue
    events.push({ at: row.at, order: -1, status: 'recovered', pages: row.pages })
  }
  return events.sort((a, b) => a.at - b.at || a.order - b.order)
}

// 汇总一条作业的设备事实：
// - final：每页最后状态（taken/printed/cancelled/recovered/unknown/received/unmentioned）
// - taken：最终仍在领取人手里的页（最强交付证据）
// - printed：最终已出纸但未领件的页（纸在柜台/出纸槽）
// - cancelled / recovered：最终已清空的页
// - unconfirmed：设备曾被要求印、最终仍无出纸/撤销/点收证据的页
// - outstanding：可能仍在设备或柜台上的纸件
// received 只证明设备接收了作业，unknown 什么也不证明。
export function summarizeJob(ctx, job, receipts, at = Infinity) {
  const rows = receipts ?? ctx.receipts.filter(row => row.key === job.key)
  const declared = Array.isArray(job.pages) ? job.pages : null
  const pages = new Set(declared || [])
  for (const row of rows) for (const page of row.pages) pages.add(page)

  const final = new Map()
  const history = {
    printed: new Set(),
    taken: new Set(),
    cancelled: new Set(),
    recovered: new Set(),
    unknown: new Set(),
    received: new Set(),
  }
  for (const event of pageTimeline(ctx, job, rows, at)) {
    for (const page of event.pages) {
      pages.add(page)
      final.set(page, event.status)
      if (history[event.status]) history[event.status].add(page)
    }
  }

  const byState = state => sorted([...pages].filter(page => final.get(page) === state))
  const unconfirmed = sorted([...pages].filter(page => {
    const state = final.get(page)
    return state === undefined || state === 'received' || state === 'unknown'
  }))
  const outstanding = sorted([...pages].filter(page => {
    const state = final.get(page)
    return state === 'printed' || state === undefined || state === 'received' || state === 'unknown'
  }))
  // 回执提到但作业页表没有的页：仍是真实纸件，必须报告，不能悄悄忽略。
  const unexpectedPages = declared
    ? sorted([...pages].filter(page => !declared.includes(page)))
    : []

  return {
    job,
    rows,
    pages: sorted(pages),
    declaredPages: declared ? sorted(new Set(declared)) : null,
    unexpectedPages,
    final,
    taken: byState('taken'),
    printed: byState('printed'),
    cancelled: byState('cancelled'),
    recovered: byState('recovered'),
    unknown: byState('unknown'),
    received: byState('received'),
    unconfirmed,
    outstanding,
    cancelledFully: pages.size > 0
      && [...pages].every(page => final.get(page) === 'cancelled' || final.get(page) === 'recovered'),
    history: Object.fromEntries(Object.entries(history).map(([key, value]) => [key, sorted(value)])),
  }
}

// 完成分阶段：出纸证据（最终 printed 或 taken）与领件证据（最终 taken）。
// 作业“完成”要求作业页表的每一页都有明确领件；先印后撤销的页不算完成。
// 部分完成按页报告，不能用整条作业的状态覆盖。
export function jobCompletion(summary) {
  const scope = summary.declaredPages ?? summary.pages
  const printedPages = scope.filter(page => {
    const state = summary.final.get(page)
    return state === 'printed' || state === 'taken'
  })
  const deliveredPages = scope.filter(page => summary.final.get(page) === 'taken')
  return {
    completedPages: deliveredPages,
    printedPages,
    deliveredPages,
    missingPages: scope.filter(page => !printedPages.includes(page)),
    awaitingPickupPages: scope.filter(page => summary.final.get(page) === 'printed'),
    printedComplete: scope.length > 0 && printedPages.length === scope.length,
    complete: scope.length > 0 && deliveredPages.length === scope.length,
    delivered: scope.length > 0 && deliveredPages.length === scope.length,
  }
}

export function assertReceiptStatus(status) {
  assertPolicy(RECEIPT_STATUSES.has(status), 'UNKNOWN_RECEIPT_STATUS', `回执状态 ${status} 未知`)
  return status
}

export function receiptIsEvidence(status) {
  return PRINT_EVIDENCE.has(status)
}

export function addReceipt(ctx, { at, station, jobId, pages, status }, { local = true } = {}) {
  assertReceiptStatus(status)
  assertPolicy(typeof at === 'number' && Number.isFinite(at), 'BAD_RECEIPT', '回执缺少时间')
  const key = jobKey(station, jobId)
  const job = ctx.jobsByKey.get(key)
  assertPolicy(job, 'UNKNOWN_JOB', `站 ${station} 没有作业 ${jobId}`, { station, jobId })
  assertPolicy(Array.isArray(pages) && pages.every(page => Number.isInteger(page) && page > 0),
    'BAD_RECEIPT', '回执页号必须是正整数')
  const receipt = {
    index: ctx.receipts.length,
    at,
    station,
    jobId,
    pages: [...new Set(pages)].sort((a, b) => a - b),
    status,
    key,
    source: local ? 'local' : 'observation',
  }
  ctx.receipts.push(receipt)
  ctx.receipts.sort((a, b) => a.at - b.at || a.index - b.index)
  return receipt
}

// 新作业登记：页表在创建时就固定，补打只能取原作业的子集。
export function addJob(ctx, job) {
  const key = jobKey(job.station, job.jobId)
  assertPolicy(!ctx.jobsByKey.has(key), 'DUPLICATE_JOB',
    `站 ${job.station} 的作业号 ${job.jobId} 已存在`)
  stationCapabilities(ctx, job.station)
  const record = { ...job, key, source: 'local' }
  record.pages = [...new Set(job.pages || [])].sort((a, b) => a - b)
  ctx.jobs.push(record)
  ctx.jobsByKey.set(key, record)
  return record
}
