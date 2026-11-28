import {
  approvalActive,
  approvalMatches,
  receiptsFor,
  revisionAt,
  teacherAt,
} from './model.mjs'
import {
  jobCompletion,
  summarizeJob,
} from './jobs.mjs'
import { authorizeRequest } from './policy.mjs'
import { sourceAuthorizedFields } from './reprint.mjs'

export function latestObservedTime(ctx) {
  // 只取真实发生过的事件；批准的过期时刻是期限，不是“现在”。
  const times = [
    ...ctx.receipts.map(row => row.at),
    ...ctx.handoffs.map(row => row.at),
    ...ctx.revisions.map(row => row.at),
    ...ctx.approvals.map(row => row.at),
    ...(ctx.input.requests || []).map(row => row[0]),
    ...ctx.recoveredEvidence.map(row => row.at),
  ].filter(value => Number.isFinite(value))
  return times.length ? Math.max(...times) : 0
}

const uniq = values => [...new Set(values)].sort((a, b) => a - b)

function jobPaper(ctx, job, at) {
  const summary = summarizeJob(ctx, job, receiptsFor(ctx, job.key, at), at)
  const completion = jobCompletion(summary)
  return { summary, completion }
}

function jobFields(ctx, job) {
  return job.fields ?? sourceAuthorizedFields(ctx, job)
}

function approvalForJob(ctx, job) {
  if (job.purpose !== 'emergency') return null
  return ctx.approvals.find(approval => approvalMatches(approval, {
    recipient: job.teacher,
    session: job.session,
    revision: job.revision,
    station: job.station,
  })) || null
}

function deliveryOf(ctx, job) {
  return job.purpose === 'emergency' ? 'private-release' : ctx.input.ordinaryPickup
}

function requestMatchesJob(request, job) {
  return request[1] === job.teacher
    && request[2] === job.session
    && request[3] === job.revision
    && request[4] === job.purpose
    && request[5] === job.station
}

/**
 * 老师视图：只看与本人相关、当前仍能领取或已被阻止领取的份数、版本和地点。
 * 不返回任何受限字段值，只返回页数、页码和字段名单。
 */
export function teacherBoard(ctx, { teacher, at = latestObservedTime(ctx) }) {
  const sessions = new Set([
    ...ctx.handoffs.filter(row => row.teacher === teacher).map(row => row.session),
    ...ctx.jobs.filter(job => job.teacher === teacher).map(job => job.session),
    ...(ctx.input.requests || []).filter(row => row[1] === teacher).map(row => row[2]),
  ])

  const available = []
  const blocked = []
  const preparing = []
  const requested = []

  // 同一场次内先确定当前带队人；即使老师已不是带队人，也要能让 TA 看到被阻止的事项。
  for (const session of sessions) {
    const currentTeacher = teacherAt(ctx, session, at)
    const currentRevision = revisionAt(ctx, session, at)
    for (const job of ctx.jobs.filter(candidate => candidate.session === session)) {
      if (job.teacher !== teacher) continue
      const { summary, completion } = jobPaper(ctx, job, at)
      const claimable = summary.printed
      const base = {
        station: job.station,
        jobId: job.jobId,
        session: job.session,
        revision: job.revision,
        purpose: job.purpose,
        pageCount: summary.pages.length,
        copies: claimable.length,
        pages: claimable,
        fields: jobFields(ctx, job),
        delivery: deliveryOf(ctx, job),
        currentRevision,
        revisionIsCurrent: job.revision === currentRevision,
      }

      if (currentTeacher !== teacher) {
        // 换人后原领取人必须先被挡住；即使设备已经出纸也不能交给 TA。
        blocked.push({
          ...base,
          reason: 'HANDOFF_CHANGED',
          message: `场次 ${session} 的带队人已换成 ${currentTeacher ?? '未知'}，${teacher} 不能领取`,
          copies: 0,
          heldPages: uniq([...claimable, ...summary.unconfirmed]),
          completion,
        })
        continue
      }

      if (!base.revisionIsCurrent) {
        // 旧版即使还在设备/柜台上，也不能当作新名单领。
        blocked.push({
          ...base,
          reason: 'STALE_REVISION',
          message: `作业是旧版 ${job.revision}，当前生效 ${currentRevision}；旧版不能当新名单领取`,
          copies: 0,
          heldPages: uniq([...claimable, ...summary.unconfirmed]),
          completion,
        })
        continue
      }

      if (claimable.length > 0) {
        available.push({
          ...base,
          message: `可领 ${claimable.length} 页（${base.revision} 版），地点：${job.station}，交付方式：${base.delivery}`,
          completion,
        })
      } else if (!completion.complete && summary.unconfirmed.length > 0) {
        preparing.push({
          ...base,
          copies: 0,
          reason: 'AWAITING_PRINT_EVIDENCE',
          message: '设备尚未给出明确出纸回执，暂不可领取；不要按“已打印”处理',
          heldPages: summary.unconfirmed,
          completion,
        })
      }
    }

    // 已登记但尚未看到对应作业/回执的打印请求：告诉老师是否可以打、在哪打。
    for (const request of ctx.input.requests || []) {
      if (request[2] !== session || request[1] !== teacher) continue
      if (request[0] > at) continue // 视点之后才提出的请求不提前展示
      if (ctx.jobs.some(job => requestMatchesJob(request, job))) continue
      let decision = null
      let reason = null
      try {
        decision = authorizeRequest(ctx, {
          teacher,
          session,
          revision: request[3],
          purpose: request[4],
          station: request[5],
        }, at)
      } catch (error) {
        reason = { code: error.code, message: error.message }
      }
      requested.push({
        requestedAt: request[0],
        session,
        revision: request[3],
        purpose: request[4],
        station: request[5],
        allowed: Boolean(decision),
        fields: decision ? decision.fields : [],
        delivery: decision ? decision.delivery : null,
        reason,
      })
    }
  }

  const pendingApprovals = ctx.approvals
    .filter(approval => approval.recipient === teacher && approvalActive(approval, at))
    .map(approval => ({
      session: approval.session,
      revision: approval.revision,
      station: approval.station,
      fields: approval.fields,
      expiresAt: approval.expiresAt,
      revisionIsCurrent: approval.revision === revisionAt(ctx, approval.session, at),
      recipientIsCurrent: teacherAt(ctx, approval.session, at) === teacher,
    }))

  return {
    teacher,
    at,
    available,
    blocked,
    preparing,
    requested,
    pendingApprovals,
    summary: {
      availableCopies: available.reduce((total, item) => total + item.copies, 0),
      availableJobs: available.length,
      blockedJobs: blocked.length,
      preparingJobs: preparing.length,
    },
  }
}

// 同一场次同一版次、同一页可能存在的物理份数（用于重复范围）。
// recovered 的页已被当班点收，不再计入可能流出的重复。
function copyIndex(ctx, session, revision, at) {
  const index = new Map()
  for (const job of ctx.jobs) {
    if (job.session !== session || job.revision !== revision) continue
    const summary = summarizeJob(ctx, job, receiptsFor(ctx, job.key, at), at)
    for (const page of summary.pages) {
      const printed = summary.printed.includes(page) || summary.taken.includes(page)
      if (!printed) continue
      if (summary.recovered.includes(page)) continue
      if (!index.has(page)) index.set(page, [])
      index.get(page).push({
        station: job.station,
        jobId: job.jobId,
        purpose: job.purpose,
        revision: job.revision,
        teacher: job.teacher,
        state: summary.taken.includes(page) ? 'taken'
          : summary.cancelled.includes(page) ? 'cancelled' : 'printed',
      })
    }
  }
  return index
}

/**
 * 安全专员视图：按场次列出没有交到正确人手中的可能纸件、重复份数和可核对的作业记录。
 */
export function safetyBoard(ctx, { at = latestObservedTime(ctx) } = {}) {
  const sessions = [...new Set(ctx.jobs.map(job => job.session))]
  const reports = []

  for (const session of sessions) {
    const currentTeacher = teacherAt(ctx, session, at)
    const currentRevision = revisionAt(ctx, session, at)
    const exposure = []
    const jobRecords = []
    const pendingOriginals = []

    for (const job of ctx.jobs.filter(candidate => candidate.session === session)) {
      const { summary, completion } = jobPaper(ctx, job, at)
      const approval = approvalForJob(ctx, job)
      const fields = jobFields(ctx, job)
      const sensitive = fields.some(field => ctx.restrictedFields.has(field))
      const receiptRows = receiptsFor(ctx, job.key, at).map(row => ({
        at: row.at,
        station: row.station,
        jobId: row.jobId,
        pages: row.pages,
        status: row.status,
        evidence: row.status === 'printed' || row.status === 'taken',
      }))

      jobRecords.push({
        station: job.station,
        jobId: job.jobId,
        revision: job.revision,
        purpose: job.purpose,
        intendedTeacher: job.teacher,
        fields,
        sensitive,
        approval: approval
          ? { at: approval.at, station: approval.station, expiresAt: approval.expiresAt }
          : null,
        pages: summary.pages,
        taken: summary.taken,
        printed: summary.printed,
        cancelled: summary.cancelled,
        recovered: summary.recovered,
        unknown: summary.unknown,
        unconfirmed: summary.unconfirmed,
        outstanding: summary.outstanding,
        completion,
        receipts: receiptRows,
      })

      // 1) 已明确领件，但领取人已不是当前带队人：纸在错误的人手里。
      const wrongHands = job.teacher !== currentTeacher ? summary.taken : []
      if (wrongHands.length > 0) {
        exposure.push({
          kind: 'TAKEN_BY_FORMER_RECIPIENT',
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          currentTeacher,
          pages: wrongHands,
          sensitive,
          action: `向 ${job.teacher} 收回并登记 recovered；不要补打成第二份`,
          completion,
          receipts: receiptRows,
        })
      }

      // 2) 明确出纸但无人领件：纸在柜台或出纸槽，可能被任何人拿走。
      const printedNotTaken = summary.printed.filter(page => !summary.taken.includes(page)
        && !summary.recovered.includes(page))
      if (printedNotTaken.length > 0) {
        exposure.push({
          kind: 'PRINTED_NOT_TAKEN',
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          currentTeacher,
          pages: printedNotTaken,
          sensitive,
          action: `当班清点 ${job.station} 柜台/出纸槽；只交给 ${job.teacher}，或按废页撤销`,
          completion,
          receipts: receiptRows,
        })
      }

      // 3) 设备收了作业但从未确认出纸/撤销：旧机器仍可能迟到吐纸。
      const queued = summary.unconfirmed
      if (queued.length > 0) {
        const capabilities = ctx.stations[job.station]
        pendingOriginals.push({
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          pages: queued,
          sensitive,
          oldStationCanConfirmWaste: capabilities.wasteReceipt,
          reason: '设备只确认接收或状态未知，仍可能后续出纸',
        })
        exposure.push({
          kind: 'QUEUED_UNCONFIRMED',
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          currentTeacher,
          pages: queued,
          sensitive,
          action: capabilities.wasteReceipt
            ? '核对设备队列；确认不出纸后登记撤销/点收'
            : '旧站不能确认清空；不得静默补打敏感页，需人工清点范围',
          completion,
          receipts: receiptRows,
        })
      }

      // 4) 旧版作业的纸件不能当新名单交付。
      if (job.revision !== currentRevision) {
        exposure.push({
          kind: 'STALE_REVISION',
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          currentRevision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          currentTeacher,
          pages: uniq([
            ...summary.printed,
            ...summary.taken,
            ...summary.unconfirmed,
          ]),
          sensitive,
          action: '旧版纸件不得按新名单交付；清点后按废页处理',
          completion,
          receipts: receiptRows,
        })
      }

      // 5) 已经点收的废页，供核对闭环。
      if (summary.recovered.length > 0) {
        exposure.push({
          kind: 'RECOVERED',
          station: job.station,
          jobId: job.jobId,
          revision: job.revision,
          purpose: job.purpose,
          intendedTeacher: job.teacher,
          currentTeacher,
          pages: summary.recovered,
          sensitive,
          action: '当班已点收；核对点收记录与实际废页数',
          completion,
          receipts: receiptRows,
        })
      }
    }

    const copies = copyIndex(ctx, session, currentRevision, at)
    const duplicates = []
    for (const [page, copiesForPage] of copies) {
      if (copiesForPage.length > 1) duplicates.push({ page, copies: copiesForPage })
    }

    const risky = exposure.filter(item => item.kind !== 'RECOVERED')
    if (jobRecords.length > 0) {
      reports.push({
        session,
        currentTeacher,
        currentRevision,
        openExposure: risky.length,
        exposure,
        duplicates,
        pendingOriginals,
        jobRecords,
      })
    }
  }

  return { at, sessions: reports }
}

/**
 * 迟到的设备回执：登记事实，并返回这次回执实际让哪些纸件存在、要收回的范围。
 * 回执之后的点收/领件也会反映在 stillOutstanding 里。
 */
export function explainLateReceipt(ctx, receipt) {
  const job = ctx.jobsByKey.get(receipt.key)
  if (!job) {
    return {
      receipt,
      job: null,
      producedPages: [],
      recovery: null,
      duplicates: [],
      stillOutstanding: [],
    }
  }
  const latest = latestObservedTime(ctx)
  const after = summarizeJob(ctx, job, receiptsFor(ctx, job.key, latest), latest)
  const currentTeacher = teacherAt(ctx, job.session, receipt.at)
  // 回执点名的页就是这次真实产生的纸件，包括设备多印、页表里没有的页。
  const producedPages = (receipt.status === 'printed' || receipt.status === 'taken')
    ? receipt.pages
    : []
  const stillOutstanding = producedPages.filter(page => !after.recovered.includes(page)
    && !(after.taken.includes(page) && job.teacher === teacherAt(ctx, job.session, latest)))
  const copies = copyIndex(ctx, job.session, job.revision, latest)
  const duplicates = producedPages
    .map(page => ({ page, copies: copies.get(page) || [] }))
    .filter(entry => entry.copies.length > 1)

  return {
    receipt,
    job: {
      station: job.station,
      jobId: job.jobId,
      session: job.session,
      revision: job.revision,
      purpose: job.purpose,
      intendedTeacher: job.teacher,
      fields: jobFields(ctx, job),
    },
    currentTeacher,
    recipientChanged: currentTeacher !== job.teacher,
    producedPages,
    alreadyRecovered: producedPages.filter(page => after.recovered.includes(page)),
    recovery: producedPages.length
      ? {
          station: job.station,
          jobId: job.jobId,
          pages: producedPages,
          from: job.teacher,
          toBeHeldBy: teacherAt(ctx, job.session, latest),
          delivery: deliveryOf(ctx, job),
          unclaimedPages: producedPages.filter(page => !after.taken.includes(page)
            && !after.recovered.includes(page)),
          stillOutstanding,
          completion: jobCompletion(after),
        }
      : null,
    duplicates,
    stillOutstanding,
  }
}
