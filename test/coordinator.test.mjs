import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, teacherAt, revisionAt } from '../src/model.mjs'
import { authorizeRequest, planPrint } from '../src/policy.mjs'
import { addJob, addReceipt, summarizeJob, jobCompletion } from '../src/jobs.mjs'
import {
  claimJob,
  planReprint,
  issueReprint,
  recoverPages,
  cancelPages,
  sourceAuthorizedFields,
} from '../src/reprint.mjs'
import { explainLateReceipt, safetyBoard, teacherBoard } from '../src/views.mjs'
import { PolicyError } from '../src/errors.mjs'
import { readFeed } from '../tools/read-feed.mjs'

const fixture = overrides => readFeed().then(input => createContext(overrides ? baseInput(overrides) : input))

function baseInput(overrides = {}) {
  return {
    rosters: {
      river: {
        v1: [[1, 'S-11', 'contact-a'], [2, 'S-12', 'contact-b']],
        v2: [[1, 'S-11', 'contact-a'], [2, 'S-13', 'contact-c']],
      },
    },
    fields: { normal: ['page', 'alias'], emergency: ['page', 'alias', 'contact'] },
    stations: {
      desk: { privateRelease: true, wasteReceipt: true },
      hall: { privateRelease: false, wasteReceipt: false },
    },
    handoffs: [[1, 'river', 'teacher-a']],
    jobs: [],
    receipts: [],
    requests: [],
    restrictedFields: ['contact'],
    rosterColumns: ['page', 'alias', 'contact'],
    ordinaryPickup: 'attended-counter',
    emergencyApprovals: [],
    rosterRevisions: [[1, 'river', 'v1']],
    recovered: [],
    ...overrides,
  }
}

const expectPolicy = (fn, code) => assert.throws(fn, error => {
  assert.ok(error instanceof PolicyError, `应为 PolicyError，实际 ${error}`)
  assert.equal(error.code, code)
  return true
})

test('普通版只能印普通字段，应急版才含联络字段', async () => {
  const ctx = await fixture()
  const normal = authorizeRequest(ctx, {
    teacher: 'teacher-b', session: 'river', revision: 'v2', purpose: 'normal', station: 'hall',
  }, 20)
  assert.deepEqual(normal.fields, ['page', 'alias'])
  assert.ok(!normal.fields.includes('contact'))

  const plan = planPrint(ctx, {
    teacher: 'teacher-b', session: 'river', revision: 'v2', purpose: 'normal', station: 'hall',
  }, { at: 20 })
  assert.deepEqual(plan.records, [
    { page: 1, alias: 'S-11' },
    { page: 2, alias: 'S-13' },
  ])
  assert.ok(plan.records.every(row => !('contact' in row)))
})

test('应急版需要本人、本站、本版次的有效批准', async () => {
  const ctx = await fixture({
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 20]],
  })
  // 过期即失效。
  expectPolicy(() => authorizeRequest(ctx, {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk',
  }, 21), 'EMERGENCY_APPROVAL_REQUIRED')
  // 批准上的领件站也绑定：换站要新批准。
  expectPolicy(() => authorizeRequest(ctx, {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'hall',
  }, 5), 'STATION_NOT_PRIVATE')

  const handedOff = await fixture({
    handoffs: [[1, 'river', 'teacher-a'], [10, 'river', 'teacher-b']],
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 40]],
  })
  // 批准只对原收件人有效；换人后不能沿用。
  expectPolicy(() => authorizeRequest(handedOff, {
    teacher: 'teacher-b', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk',
  }, 12), 'EMERGENCY_APPROVAL_REQUIRED')
})

test('应急批准只开放点名字段，不能恢复名册全部字段', async () => {
  const ctx = await fixture({
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['alias'], 'desk', 30]],
  })
  const decision = authorizeRequest(ctx, {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk',
  }, 3)
  assert.deepEqual(decision.fields, ['page', 'alias'])
  assert.ok(!decision.fields.includes('contact'))
})

test('应急请求只给当班批准的最小信息版本', async () => {
  const ctx = await fixture({
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 30]],
  })
  const plan = planPrint(ctx, {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk',
  }, { at: 3 })
  assert.deepEqual(plan.decision.fields, ['page', 'contact'])
  assert.deepEqual(plan.records, [
    { page: 1, contact: 'contact-a' },
    { page: 2, contact: 'contact-b' },
  ], '未获批准的 alias 不出现在应急版')
})

test('不能保密领件的站不能交付应急联络版', async () => {
  const ctx = await fixture({
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'hall', 30]],
  })
  expectPolicy(() => authorizeRequest(ctx, {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'hall',
  }, 3), 'STATION_NOT_PRIVATE')
})

test('received 与 unknown 都不算完成，只有出纸和领件证据才算', async () => {
  const ctx = await fixture()
  const job = addJob(ctx, {
    station: 'desk', jobId: 'a1', session: 'river', revision: 'v1',
    purpose: 'normal', teacher: 'teacher-a', pages: [1, 2],
  })
  addReceipt(ctx, { at: 2, station: 'desk', jobId: 'a1', pages: [1, 2], status: 'received' })
  addReceipt(ctx, { at: 3, station: 'desk', jobId: 'a1', pages: [1], status: 'unknown' })
  let summary = summarizeJob(ctx, job)
  assert.deepEqual(jobCompletion(summary).completedPages, [])
  assert.equal(jobCompletion(summary).complete, false)
  assert.deepEqual(jobCompletion(summary).missingPages, [1, 2])
  assert.deepEqual(summary.unconfirmed, [1, 2])

  addReceipt(ctx, { at: 4, station: 'desk', jobId: 'a1', pages: [1], status: 'printed' })
  summary = summarizeJob(ctx, job)
  assert.deepEqual(jobCompletion(summary).completedPages, [])
  assert.deepEqual(jobCompletion(summary).printedPages, [1])
  assert.deepEqual(jobCompletion(summary).missingPages, [2])
  assert.equal(jobCompletion(summary).complete, false)

  addReceipt(ctx, { at: 5, station: 'desk', jobId: 'a1', pages: [2], status: 'printed' })
  assert.equal(jobCompletion(summarizeJob(ctx, job)).printedComplete, true)
  assert.equal(jobCompletion(summarizeJob(ctx, job)).complete, false,
    '出纸不等于交到人手里')

  addReceipt(ctx, { at: 6, station: 'desk', jobId: 'a1', pages: [1, 2], status: 'taken' })
  summary = summarizeJob(ctx, job)
  assert.equal(jobCompletion(summary).complete, true)
  assert.deepEqual(jobCompletion(summary).completedPages, [1, 2])
})

test('换人后原带队人不能领件，即便设备已出纸', async () => {
  const ctx = await fixture({
    handoffs: [[1, 'river', 'teacher-a'], [10, 'river', 'teacher-b']],
  })
  addJob(ctx, {
    station: 'desk', jobId: 'a1', session: 'river', revision: 'v1',
    purpose: 'normal', teacher: 'teacher-a', pages: [1],
  })
  addReceipt(ctx, { at: 5, station: 'desk', jobId: 'a1', pages: [1], status: 'printed' })

  expectPolicy(() => claimJob(ctx, {
    station: 'desk', jobId: 'a1', teacher: 'teacher-a', at: 12,
  }), 'NOT_CURRENT_TEACHER')

  const board = teacherBoard(ctx, { teacher: 'teacher-a', at: 12 })
  assert.equal(board.summary.availableCopies, 0)
  assert.equal(board.blocked[0].reason, 'HANDOFF_CHANGED')
  assert.deepEqual(board.blocked[0].heldPages, [1])
})

test('旧版作业不能再按新名单领取', async () => {
  const ctx = await fixture({
    rosterRevisions: [[1, 'river', 'v1'], [15, 'river', 'v2']],
    jobs: [['desk', 'old', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [[5, 'desk', 'old', [1, 2], 'printed']],
  })
  const board = teacherBoard(ctx, { teacher: 'teacher-a', at: 20 })
  assert.equal(board.summary.availableCopies, 0)
  assert.equal(board.blocked[0].reason, 'STALE_REVISION')
  expectPolicy(() => claimJob(ctx, {
    station: 'desk', jobId: 'old', teacher: 'teacher-a', at: 20,
  }), 'STALE_REVISION')
})

test('补打不能跨版次，也不能扩到原作业未印的页', async () => {
  const ctx = await fixture({
    rosterRevisions: [[1, 'river', 'v1'], [15, 'river', 'v2']],
    emergencyApprovals: [
      [2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 40],
      [16, 'teacher-a', 'river', 'v2', ['contact'], 'desk', 40],
    ],
    jobs: [['desk', 'j1', 'river', 'v1', 'emergency', 'teacher-a']],
    receipts: [[5, 'desk', 'j1', [1], 'printed']],
  })
  expectPolicy(() => planReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'j1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v2', purpose: 'emergency', station: 'desk' },
    at: 20,
  }), 'REPRINT_VERSION_MISMATCH')

  expectPolicy(() => planReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'j1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk' },
    pages: [1, 2],
    at: 20,
  }), 'STALE_REVISION')
})

test('补打字段只取新批准与旧授权的交集', async () => {
  const ctx = await fixture({
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 40]],
    jobs: [['desk', 'j1', 'river', 'v1', 'emergency', 'teacher-a']],
    receipts: [[5, 'desk', 'j1', [1], 'cancelled']],
  })
  // 旧作业没有显式字段表：按当时的批准反推为页号 + contact，而不是名册全部字段。
  const source = ctx.jobs[0]
  assert.deepEqual(sourceAuthorizedFields(ctx, source), ['page', 'contact'])
  const plan = planReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'j1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk' },
    at: 20,
  })
  assert.ok(plan.ok)
  assert.deepEqual(plan.fields, ['page', 'contact'], 'alias 未获批准，补打也不能带出')
})

test('旧设备可能留纸且无法确认清空时，敏感补打被阻止', async () => {
  const ctx = await fixture({
    jobs: [['hall', 'h1', 'river', 'v1', 'emergency', 'teacher-a']],
    receipts: [[5, 'hall', 'h1', [1, 2], 'received']],
    emergencyApprovals: [
      // 原作业在不能保密领件的 hall 上曾有批准：本身已是错误交付，补打必须显式收口。
      [2, 'teacher-a', 'river', 'v1', ['contact'], 'hall', 40],
      [2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 40],
    ],
  })
  // hall 不能保密领件，原作业本不该存在；补打目标 desk 合法，但旧站留纸不能静默再印。
  expectPolicy(() => issueReprint(ctx, {
    sourceStation: 'hall', sourceJobId: 'h1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk' },
    at: 20,
    jobId: 'd9',
  }), 'REPRINT_BLOCKED')
  assert.ok(!ctx.jobsByKey.has('desk\u0000d9'), '被阻止时不得登记新作业')
  const plan = planReprint(ctx, {
    sourceStation: 'hall', sourceJobId: 'h1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk' },
    at: 20,
  })
  assert.equal(plan.ok, false)
  assert.deepEqual(plan.sensitiveDuplicatePages, [1, 2])
  assert.ok(plan.blockers.some(item => item.code === 'SENSITIVE_DUPLICATE_UNCONFIRMED'))
})

test('换到备用设备时给出需清点的重复页范围', async () => {
  const ctx = await fixture({
    jobs: [['hall', 'h1', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [[5, 'hall', 'h1', [1], 'received']],
  })
  const plan = planReprint(ctx, {
    sourceStation: 'hall', sourceJobId: 'h1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'normal', station: 'desk' },
    at: 20,
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.duplicateRiskPages, [1])
  assert.equal(plan.reconciliation.attendedCheckRequired, true)
  assert.equal(plan.reconciliation.canCancelOld, false)

  const issued = issueReprint(ctx, {
    sourceStation: 'hall', sourceJobId: 'h1',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'normal', station: 'desk' },
    at: 20,
    jobId: 'd1',
  })
  assert.deepEqual(issued.job.pages, [1])
  assert.equal(issued.job.sourceJob, 'hall/h1')
})

test('旧站能撤销时，敏感补打要先清空旧页再重新计划', async () => {
  const ctx = await fixture({
    jobs: [['desk', 'e9', 'river', 'v1', 'emergency', 'teacher-a']],
    receipts: [[5, 'desk', 'e9', [1, 2], 'received']],
    emergencyApprovals: [[2, 'teacher-a', 'river', 'v1', ['contact'], 'desk', 40]],
  })
  const request = {
    teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'emergency', station: 'desk',
  }
  const blockedPlan = planReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'e9', request, at: 20,
  })
  assert.equal(blockedPlan.ok, false)
  assert.deepEqual(blockedPlan.pendingClearancePages, [1, 2])
  assert.ok(blockedPlan.blockers.every(item => item.code === 'SENSITIVE_PENDING_CLEARANCE'))
  expectPolicy(() => issueReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'e9', request, at: 20, jobId: 'e10',
  }), 'REPRINT_BLOCKED')
  assert.ok(!ctx.jobsByKey.has('desk\u0000e10'))

  // 旧站撤销并点收后，补打才可放行。
  cancelPages(ctx, { station: 'desk', jobId: 'e9', pages: [1, 2], at: 21 })
  recoverPages(ctx, { station: 'desk', jobId: 'e9', pages: [1, 2], at: 22, by: 'staff' })
  const allowed = planReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'e9', request, at: 23,
  })
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowed.duplicateRiskPages, [])
  const issued = issueReprint(ctx, {
    sourceStation: 'desk', sourceJobId: 'e9', request, at: 23, jobId: 'e10',
  })
  assert.deepEqual(issued.job.pages, [1, 2])
})

test('未点名页的补打不会把已领走的页再印一份', async () => {
  const ctx = await fixture({
    handoffs: [[1, 'river', 'teacher-a'], [18, 'river', 'teacher-b']],
    jobs: [['desk', 'j5', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [
      [5, 'desk', 'j5', [1, 2], 'printed'],
      [8, 'desk', 'j5', [1], 'taken'],
    ],
  })
  // 目标收件人换成 teacher-b，作业也归属 teacher-b，页 1 已被 teacher-a 领走。
  const plan = planReprint(ctx, {
    sourceStation: 'desk',
    sourceJobId: 'j5',
    request: { teacher: 'teacher-b', session: 'river', revision: 'v1', purpose: 'normal', station: 'desk' },
    at: 20,
  })
  assert.deepEqual(plan.pages, [2], '默认只补未交付的页')
  assert.equal(plan.ok, true)
})

test('点收是清空证据，之后的重复范围不再包含该页', async () => {
  const ctx = await fixture({
    jobs: [['hall', 'h2', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [[5, 'hall', 'h2', [1], 'printed']],
  })
  // hall 不能出具废页回执，点收应被拒绝，重复风险保留。
  expectPolicy(() => recoverPages(ctx, {
    station: 'hall', jobId: 'h2', pages: [1], at: 6,
  }), 'STATION_CANNOT_RECOVER')
  const hallPlan = planReprint(ctx, {
    sourceStation: 'hall', sourceJobId: 'h2',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'normal', station: 'desk' },
    at: 7,
  })
  assert.deepEqual(hallPlan.duplicateRiskPages, [1])
  assert.equal(hallPlan.reconciliation.attendedCheckRequired, true)

  const deskCtx = await fixture({
    jobs: [['desk', 'd2', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [[5, 'desk', 'd2', [1], 'printed']],
  })
  recoverPages(deskCtx, { station: 'desk', jobId: 'd2', pages: [1], at: 6 })
  const deskPlan = planReprint(deskCtx, {
    sourceStation: 'desk', sourceJobId: 'd2',
    request: { teacher: 'teacher-a', session: 'river', revision: 'v1', purpose: 'normal', station: 'desk' },
    at: 7,
  })
  assert.deepEqual(deskPlan.duplicateRiskPages, [])
  assert.equal(deskPlan.ok, true)
})

test('回执出现页表外的页要作为真实纸件报告，而不是被忽略', async () => {
  const ctx = await fixture({
    jobs: [['desk', 'x1', 'river', 'v1', 'normal', 'teacher-a']],
    receipts: [[5, 'desk', 'x1', [1, 3], 'printed']],
  })
  const job = ctx.jobsByKey.get('desk\u0000x1')
  // 旧式观测没有显式页表：所有回执页都算候选，不会被静默丢弃。
  const summary = summarizeJob(ctx, job)
  assert.deepEqual(summary.pages, [1, 3])
  assert.deepEqual(summary.unexpectedPages, [])

  const local = addJob(ctx, {
    station: 'desk', jobId: 'x2', session: 'river', revision: 'v1',
    purpose: 'normal', teacher: 'teacher-a', pages: [1],
  })
  addReceipt(ctx, { at: 6, station: 'desk', jobId: 'x2', pages: [1, 3], status: 'printed' })
  const localSummary = summarizeJob(ctx, local)
  assert.deepEqual(localSummary.declaredPages, [1])
  assert.deepEqual(localSummary.unexpectedPages, [3], '设备多印的页必须上报')
  assert.equal(jobCompletion(localSummary).complete, false, '页 3 未领，作业不能算完成')
})

test('迟到回执能找到真实纸件和收回范围', async () => {
  const ctx = await fixture({
    handoffs: [[1, 'river', 'teacher-a'], [18, 'river', 'teacher-b']],
    jobs: [['desk', 'j5', 'river', 'v1', 'emergency', 'teacher-a']],
    receipts: [[22, 'desk', 'j5', [2], 'printed']],
  })
  const late = explainLateReceipt(ctx, ctx.receipts[0])
  assert.equal(late.recipientChanged, true)
  assert.deepEqual(late.producedPages, [2])
  assert.equal(late.recovery.from, 'teacher-a')
  assert.equal(late.recovery.toBeHeldBy, 'teacher-b')
  assert.deepEqual(late.recovery.unclaimedPages, [2])
})

test('安全视图报告未交到正确人手里的纸件与作业记录', async () => {
  const ctx = await fixture()
  addJob(ctx, {
    station: 'desk', jobId: 's1', session: 'river', revision: 'v1',
    purpose: 'normal', teacher: 'teacher-a', pages: [1, 2],
  })
  addReceipt(ctx, { at: 2, station: 'desk', jobId: 's1', pages: [1, 2], status: 'received' })
  addReceipt(ctx, { at: 3, station: 'desk', jobId: 's1', pages: [1], status: 'printed' })
  const board = safetyBoard(ctx, { at: 5 })
  const report = board.sessions[0]
  const forJob = item => item.jobId === 's1'
  const printedNotTaken = report.exposure.find(item => forJob(item) && item.kind === 'PRINTED_NOT_TAKEN')
  assert.deepEqual(printedNotTaken.pages, [1])
  const queued = report.exposure.find(item => forJob(item) && item.kind === 'QUEUED_UNCONFIRMED')
  assert.deepEqual(queued.pages, [2], '只有设备仍可能吐出的页才算未确认原件')
  const record = report.jobRecords.find(item => forJob(item))
  assert.equal(record.completion.complete, false)
  assert.deepEqual(record.completion.deliveredPages, [])
  assert.ok(record.receipts.every(row => 'evidence' in row))
})

test('同一页在两台设备都出纸时，安全视图列出重复份数', async () => {
  const ctx = await fixture({
    jobs: [
      ['hall', 'h1', 'river', 'v1', 'normal', 'teacher-a'],
      ['desk', 'd1', 'river', 'v1', 'normal', 'teacher-a'],
    ],
    receipts: [
      [5, 'hall', 'h1', [1], 'printed'],
      [6, 'desk', 'd1', [1], 'printed'],
    ],
  })
  const report = safetyBoard(ctx, { at: 7 }).sessions[0]
  assert.equal(report.duplicates.length, 1)
  assert.equal(report.duplicates[0].page, 1)
  assert.deepEqual(report.duplicates[0].copies.map(copy => copy.station), ['hall', 'desk'])
  assert.ok(report.duplicates[0].copies.every(copy => copy.state === 'printed'))
})

test('普通名单可用时无需等待应急作业结案', async () => {
  const ctx = await fixture({
    handoffs: [[1, 'river', 'teacher-a'], [10, 'river', 'teacher-b']],
    jobs: [
      ['desk', 'e1', 'river', 'v1', 'emergency', 'teacher-a'],
      ['hall', 'n1', 'river', 'v1', 'normal', 'teacher-b'],
    ],
    receipts: [
      [5, 'desk', 'e1', [1], 'received'],
      [12, 'hall', 'n1', [1, 2], 'printed'],
    ],
  })
  const board = teacherBoard(ctx, { teacher: 'teacher-b', at: 15 })
  assert.equal(board.summary.availableJobs, 1)
  assert.deepEqual(board.available[0].pages, [1, 2])
  assert.equal(board.available[0].revision, 'v1')
  assert.equal(board.available[0].delivery, 'attended-counter')
})

test('真实样本：迟到的 printed 回执发生在换人之后', async () => {
  const ctx = await fixture()
  const job = ctx.jobsByKey.get('desk\u0000j5')
  const summary = summarizeJob(ctx, job)
  assert.deepEqual(summary.taken, [1])
  assert.equal(summary.final.get(2), 'recovered', '第 2 页迟到出纸后已被当班点收')
  assert.deepEqual(summary.printed, [], '已点收的页不再算待领')
  assert.deepEqual(summary.history.printed, [2])
  assert.equal(teacherAt(ctx, 'river', 22), 'teacher-b')
  assert.equal(revisionAt(ctx, 'river', 22), 'v2')
  const late = explainLateReceipt(ctx, ctx.receipts.find(row => row.at === 22))
  assert.deepEqual(late.recovery.pages, [2])
  assert.deepEqual(late.stillOutstanding, [], '第 25 秒当班已点收第 2 页')
  const board = safetyBoard(ctx)
  const report = board.sessions[0]
  assert.ok(report.exposure.some(item => item.kind === 'TAKEN_BY_FORMER_RECIPIENT'
    && item.pages.includes(1)))
  assert.ok(report.exposure.some(item => item.kind === 'RECOVERED' && item.pages.includes(2)))
  assert.equal(report.pendingOriginals.length, 0, '点收后不再有待确认原件')
})
