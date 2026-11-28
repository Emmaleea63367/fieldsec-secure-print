import { assertPolicy, fail } from './errors.mjs'
import {
  approvalMatches,
  revisionAt,
  rosterPages,
  teacherAt,
} from './model.mjs'
import { authorizeRequest, EMERGENCY_IDENTIFIERS } from './policy.mjs'
import { addJob, addReceipt, summarizeJob } from './jobs.mjs'

// 原作业真正获批的字段。观测里的旧作业没有显式字段表，就用当时的应急批准反推：
// 应急版只保留页号 + 批准点名的字段（最小信息版本），绝不等同于名册全部字段，
// 补打只能在这个集合内取子集。
export function sourceAuthorizedFields(ctx, job) {
  if (Array.isArray(job.fields)) return [...job.fields]
  if (job.purpose === 'normal') return [...ctx.fields.normal]
  const candidates = ctx.approvals.filter(approval => approvalMatches(approval, {
    recipient: job.teacher,
    session: job.session,
    revision: job.revision,
    station: job.station,
  }))
  if (candidates.length === 0) return []
  const granted = new Set()
  for (const approval of candidates) {
    for (const field of approval.fields) granted.add(field)
  }
  return ctx.fields.emergency.filter(field => EMERGENCY_IDENTIFIERS.includes(field)
    || granted.has(field))
}

export function pageState(summary, page) {
  return summary.final.get(page) ?? 'unmentioned'
}

/**
 * 补打/换机计划。不产生回执，只做准入与风险分析。
 * - 内容必须来自原作业同一版次，页必须是原作业页的子集
 * - 字段是“新请求允许字段 ∩ 原作业获批字段”，不能扩大旧授权
 * - 旧设备未清空且涉及受限字段时，直接阻止静默补打
 */
export function planReprint(ctx, {
  sourceStation,
  sourceJobId,
  request,
  pages,
  at,
}) {
  const source = ctx.jobsByKey.get(`${sourceStation}\u0000${sourceJobId}`)
  assertPolicy(source, 'UNKNOWN_JOB', `站 ${sourceStation} 没有作业 ${sourceJobId}`)
  assertPolicy(source.purpose === request.purpose, 'REPRINT_PURPOSE_MISMATCH',
    `原作业用途是 ${source.purpose}，补打请求是 ${request.purpose}`)
  assertPolicy(source.revision === request.revision, 'REPRINT_VERSION_MISMATCH',
    `原作业是版次 ${source.revision}，补打请求是 ${request.revision}；旧版不能当作新名单重领`)

  const decision = authorizeRequest(ctx, request, at)
  const sourceFields = sourceAuthorizedFields(ctx, source)
  assertPolicy(sourceFields.length > 0, 'SOURCE_AUTHORIZATION_UNKNOWN',
    '无法确认原作业获批字段，不能补打')
  const fields = decision.fields.filter(field => sourceFields.includes(field))
  assertPolicy(fields.length > 0, 'REPRINT_FIELDS_EMPTY',
    '新批准与旧授权的字段没有交集')

  // 计划只能看到 at 之前发生的事实，不能借未来的点收/撤销替现在放行。
  const summary = summarizeJob(ctx, source, ctx.receipts.filter(row => row.at <= at), at)
  const sourcePages = new Set(summary.pages)
  const rosterPageSet = new Set(rosterPages(ctx, source.session, source.revision))
  const explicit = pages != null
  // 未点名页时，默认只补“还没交到人手里”的页；已领走的页不能默认再印。
  const requested = explicit
    ? [...new Set(pages)].sort((a, b) => a - b)
    : summary.pages.filter(page => pageState(summary, page) !== 'taken')
  assertPolicy(requested.length > 0, 'NOTHING_TO_REPRINT',
    '原作业没有可补打的页；已领走的页应走收回，而不是再印一份')
  for (const page of requested) {
    assertPolicy(sourcePages.has(page), 'PAGE_NOT_IN_SOURCE_JOB',
      `页 ${page} 不在原作业 ${sourceStation}/${sourceJobId} 的页表内`)
    // 设备多印的页是真实纸件，但它不在名册中，不能借补打进入新作业。
    assertPolicy(rosterPageSet.has(page), 'PAGE_NOT_IN_ROSTER',
      `页 ${page} 不在场次 ${source.session} 版次 ${source.revision} 的名册内`)
  }

  const sensitive = fields.some(field => ctx.restrictedFields.has(field))
  const capabilities = ctx.stations[sourceStation]
  // 旧站“能撤销”不仅看能力，还要看是否有可核对的废页能力；没有就只能人工清点。
  const canCancelOld = Boolean(capabilities.wasteReceipt)
  const perPage = []
  const blockers = []
  const warnings = []
  const duplicateRiskPages = []
  const sensitiveDuplicatePages = []
  const pendingClearancePages = []

  for (const page of requested) {
    const state = pageState(summary, page)
    // 只有“设备明确撤销/当班点收”且旧站具备废页能力时，才算已清空。
    const cleared = (state === 'cancelled' || state === 'recovered') && canCancelOld
    const delivered = state === 'taken'
    const duplicateRisk = !cleared && !delivered
    perPage.push({ page, sourceState: state, cleared, delivered, duplicateRisk, sensitive })

    if (delivered) {
      // 已明确交付。补打会制造第二份；换人后应走收回，而不是补打。
      blockers.push({
        page,
        code: 'PAGE_ALREADY_DELIVERED',
        message: `页 ${page} 已被原领取人领走，补打会多出一份；应先收回`,
        remediation: `从 ${source.teacher} 收回页 ${page} 并登记 recovered`,
      })
      continue
    }
    if (cleared) continue
    duplicateRiskPages.push(page)
    if (!sensitive) {
      warnings.push({
        page,
        code: 'POSSIBLE_DUPLICATE',
        message: `页 ${page} 可能仍在旧站 ${sourceStation}，需当班清点重复范围`,
      })
      continue
    }

    sensitiveDuplicatePages.push(page)
    if (canCancelOld) {
      // 旧站能给出废页证据：先撤销，再重新计划；不能跳过。
      pendingClearancePages.push(page)
      blockers.push({
        page,
        code: 'SENSITIVE_PENDING_CLEARANCE',
        message: `页 ${page} 在旧站 ${sourceStation} 仍可能出纸；请先撤销并取得废页回执，再重新计划`,
        remediation: `在 ${sourceStation} 撤销页 ${page}`,
      })
    } else {
      // 旧站无法确认清空：没有安全路径，不得静默产生第二份敏感页。
      blockers.push({
        page,
        code: 'SENSITIVE_DUPLICATE_UNCONFIRMED',
        message: `页 ${page} 在旧站 ${sourceStation} 仍可能出纸且旧站无法确认清空，禁止静默再印敏感字段`,
        remediation: `当班人工清点 ${sourceStation} 的页 ${page}，确认后另行处理`,
      })
    }
  }

  // 换机时旧站能否撤销决定重复范围能否收敛。
  const changingStation = request.station !== sourceStation
  if (changingStation && duplicateRiskPages.length > 0 && !canCancelOld) {
    warnings.push({
      code: 'OLD_STATION_CANNOT_CANCEL',
      message: `旧站 ${sourceStation} 无法确认撤销，换机后可能重复的页：${duplicateRiskPages.join(', ')}`,
    })
  }
  // 旧站能撤销时，先把旧页收口再换机，重复范围就可收敛。
  if (duplicateRiskPages.length > 0 && canCancelOld && changingStation) {
    warnings.push({
      code: 'CANCEL_OLD_BEFORE_SWITCH',
      message: `请先在 ${sourceStation} 撤销页 ${duplicateRiskPages.join(', ')} 并取得废页回执，再换到 ${request.station}`,
    })
  }

  const reconciliation = duplicateRiskPages.length > 0
    ? {
        station: sourceStation,
        jobId: sourceJobId,
        pages: duplicateRiskPages,
        count: duplicateRiskPages.length,
        canCancelOld,
        attendedCheckRequired: true,
        coveredByNewJob: !sensitive,
        boundedIfCancelled: canCancelOld && pendingClearancePages.length === 0,
        pendingClearancePages,
      }
    : null

  const targetCapabilities = ctx.stations[request.station]
  const printability = {
    station: request.station,
    privateRelease: targetCapabilities.privateRelease,
    canConfirmWaste: targetCapabilities.wasteReceipt,
    delivery: decision.delivery,
    requiresAttendedCheck: decision.requiresAttendedCheck,
  }

  return {
    ok: blockers.length === 0,
    source: {
      station: source.station,
      jobId: source.jobId,
      session: source.session,
      revision: source.revision,
      purpose: source.purpose,
      intendedTeacher: source.teacher,
    },
    target: {
      station: request.station,
      teacher: request.teacher,
      session: request.session,
      revision: request.revision,
      purpose: request.purpose,
      privateRelease: decision.privateRelease,
      delivery: decision.delivery,
    },
    fields,
    pages: requested,
    perPage,
    duplicateRiskPages,
    sensitiveDuplicatePages,
    pendingClearancePages,
    reconciliation,
    canCancelOld,
    printability,
    blockers,
    warnings,
  }
}

/**
 * 执行补打：只有计划完全放行才登记新作业，不静默越权。
 */
export function issueReprint(ctx, {
  sourceStation,
  sourceJobId,
  request,
  pages,
  at,
  jobId,
}) {
  const plan = planReprint(ctx, { sourceStation, sourceJobId, request, pages, at })
  if (!plan.ok) {
    fail('REPRINT_BLOCKED', '补打被安全规则阻止', { blockers: plan.blockers, plan })
  }
  const source = ctx.jobsByKey.get(`${sourceStation}\u0000${sourceJobId}`)
  assertPolicy(typeof jobId === 'string' && jobId, 'BAD_REQUEST', '补打需要作业号')
  const job = addJob(ctx, {
    station: request.station,
    jobId,
    session: request.session,
    revision: request.revision,
    purpose: request.purpose,
    teacher: request.teacher,
    pages: plan.pages,
    fields: plan.fields,
    sourceJob: `${sourceStation}/${sourceJobId}`,
    // 补打先吸附在旧作业的页表上，真正可印的字段由 plan 的交集决定。
    sourceRevision: source.revision,
  })
  return { plan, job }
}

/**
 * 领件。会先核对领取人仍是当前带队人，再核对作业收件人、版次与交付方式。
 * 只把明确出纸的页登记为领走，received/unknown 的页不当作可领。
 */
export function claimJob(ctx, { station, jobId, teacher, at }) {
  const job = ctx.jobsByKey.get(`${station}\u0000${jobId}`)
  assertPolicy(job, 'UNKNOWN_JOB', `站 ${station} 没有作业 ${jobId}`)
  const current = teacherAt(ctx, job.session, at)
  assertPolicy(current === teacher, 'NOT_CURRENT_TEACHER',
    `场次 ${job.session} 当前带队人是 ${current ?? '未知'}，${teacher} 不能领取`)
  assertPolicy(job.teacher === teacher, 'NOT_JOB_RECIPIENT',
    `作业 ${jobId} 的领取人是 ${job.teacher}，不是 ${teacher}`)
  // 名册更正后，旧版作业只能清点/收回，不能当新名单领走。
  const currentRevision = revisionAt(ctx, job.session, at)
  assertPolicy(job.revision === currentRevision, 'STALE_REVISION',
    `作业 ${jobId} 是旧版 ${job.revision}，场次 ${job.session} 当前生效 ${currentRevision}，不能领取`)
  // 应急联络纸件只能在具保密领件能力的站交付；旧作业若落在不保密站，不能就地放行。
  if (job.purpose === 'emergency') {
    assertPolicy(ctx.stations[station].privateRelease, 'STATION_NOT_PRIVATE',
      `站 ${station} 不具备保密领件能力，不能交付应急联络版`)
  }

  const summary = summarizeJob(ctx, job, ctx.receipts.filter(row => row.at <= at), at)
  const claimable = summary.printed
  assertPolicy(claimable.length > 0, 'NOTHING_TO_CLAIM',
    `作业 ${jobId} 没有待领的出纸页`)

  const receipt = addReceipt(ctx, {
    at,
    station,
    jobId,
    pages: claimable,
    status: 'taken',
  })
  return {
    station,
    jobId,
    session: job.session,
    revision: job.revision,
    purpose: job.purpose,
    pages: claimable,
    delivery: job.purpose === 'emergency' ? 'private-release' : ctx.input.ordinaryPickup,
    receipt,
  }
}

/**
 * 撤销/清空旧作业的指定页。只有具备废页确认能力的站才能给出可信撤销。
 */
export function cancelPages(ctx, { station, jobId, pages, at }) {
  const job = ctx.jobsByKey.get(`${station}\u0000${jobId}`)
  assertPolicy(job, 'UNKNOWN_JOB', `站 ${station} 没有作业 ${jobId}`)
  const capabilities = ctx.stations[station]
  assertPolicy(capabilities.wasteReceipt, 'STATION_CANNOT_CANCEL',
    `站 ${station} 不具备废页确认能力，不能登记撤销`)
  const summary = summarizeJob(ctx, job)
  const target = pages == null ? summary.pages : [...new Set(pages)].sort((a, b) => a - b)
  for (const page of target) {
    assertPolicy(summary.pages.includes(page), 'PAGE_NOT_IN_JOB', `页 ${page} 不在作业页表内`)
  }
  return addReceipt(ctx, { at, station, jobId, pages: target, status: 'cancelled' })
}

export function eligiblePagesForNewPrint(ctx, session, revision) {
  const at = revisionAt(ctx, session, Infinity)
  assertPolicy(at === revision, 'STALE_REVISION',
    `场次 ${session} 的当前版次是 ${at}，不是 ${revision}`)
  return rosterPages(ctx, session, revision)
}

/**
 * 当班点收废页。只有能核对实物的站才允许登记。
 * 点收是一种清空证据，之后的补打不再把它算作重复风险。
 */
export function recoverPages(ctx, { station, jobId, pages, at, by }) {
  const job = ctx.jobsByKey.get(`${station}\u0000${jobId}`)
  assertPolicy(job, 'UNKNOWN_JOB', `站 ${station} 没有作业 ${jobId}`)
  const capabilities = ctx.stations[station]
  assertPolicy(capabilities.wasteReceipt, 'STATION_CANNOT_RECOVER',
    `站 ${station} 不具备废页确认能力，不能登记点收`)
  const summary = summarizeJob(ctx, job)
  const target = pages == null ? summary.outstanding : [...new Set(pages)].sort((a, b) => a - b)
  for (const page of target) {
    assertPolicy(summary.pages.includes(page), 'PAGE_NOT_IN_JOB', `页 ${page} 不在作业页表内`)
  }
  const receipt = addReceipt(ctx, { at, station, jobId, pages: target, status: 'recovered' })
  void by
  return { ...receipt, recoveredAt: at }
}
