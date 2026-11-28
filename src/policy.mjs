import { assertPolicy } from './errors.mjs'
import {
  approvalActive,
  approvalMatches,
  projectPages,
  revisionAt,
  revisionKnown,
  stationCapabilities,
  teacherAt,
} from './model.mjs'

export const PURPOSES = new Set(['normal', 'emergency'])

// 应急版也必须有页号来对应名册行；除此之外只给当班批准点名的字段，
// 即“最小信息版本”，不会借应急自动带上未批准的联络字段。
export const EMERGENCY_IDENTIFIERS = ['page']

// 普通版允许的字段严格取资料里的 normal 列表；应急版只给页号 + 批准点名的字段。
// 关键不变量：批准只扩大到点名字段，绝不把“旧授权”恢复成名册全部字段。
export function allowedFields(ctx, purpose, approval) {
  assertPolicy(PURPOSES.has(purpose), 'UNKNOWN_PURPOSE', `用途 ${purpose} 未知`)
  if (purpose === 'normal') {
    return { fields: [...ctx.fields.normal], approval: null }
  }
  assertPolicy(approval, 'EMERGENCY_APPROVAL_REQUIRED', '应急作业必须引用一条有效批准')
  const granted = ctx.fields.emergency.filter(field => approval.fields.includes(field))
  assertPolicy(granted.length > 0, 'EMERGENCY_APPROVAL_EMPTY',
    '批准没有开放任何应急字段')
  const fields = ctx.fields.emergency.filter(field => EMERGENCY_IDENTIFIERS.includes(field)
    || granted.includes(field))
  return { fields, approval }
}

export function findApproval(ctx, { recipient, session, revision, station }, at) {
  return ctx.approvals.find(approval => approvalMatches(approval, { recipient, session, revision, station })
    && approvalActive(approval, at)) || null
}

// 一个打印请求的准入判断。请求必须自带领取人、场次、版次、用途和领取点。
export function authorizeRequest(ctx, request, at) {
  const { teacher, session, revision, purpose, station } = request
  assertPolicy(typeof teacher === 'string' && teacher, 'BAD_REQUEST', '请求缺少领取人')
  assertPolicy(typeof session === 'string' && session, 'BAD_REQUEST', '请求缺少场次')
  assertPolicy(typeof revision === 'string' && revision, 'BAD_REQUEST', '请求缺少版次')
  assertPolicy(typeof station === 'string' && station, 'BAD_REQUEST', '请求缺少领取点')
  assertPolicy(PURPOSES.has(purpose), 'UNKNOWN_PURPOSE', `用途 ${purpose} 未知`)

  const capabilities = stationCapabilities(ctx, station)
  const currentTeacher = teacherAt(ctx, session, at)
  assertPolicy(currentTeacher === teacher, 'NOT_CURRENT_TEACHER',
    `场次 ${session} 当前带队人是 ${currentTeacher ?? '未知'}，不是 ${teacher}`)

  const currentRevision = revisionAt(ctx, session, at)
  assertPolicy(currentRevision === revision, 'STALE_REVISION',
    `场次 ${session} 在 ${at} 的生效版次是 ${currentRevision}，不是 ${revision}`)
  assertPolicy(revisionKnown(ctx, session, revision), 'UNKNOWN_REVISION',
    `场次 ${session} 没有版次 ${revision}`)

  if (purpose === 'normal') {
    assertPolicy(!ctx.fields.normal.some(field => ctx.restrictedFields.has(field)),
      'NORMAL_LEAKS_RESTRICTED', '普通用途字段包含受限字段，资料配置有误')
    return {
      purpose,
      teacher,
      session,
      revision,
      station,
      fields: [...ctx.fields.normal],
      approval: null,
      privateRelease: capabilities.privateRelease,
      // 普通版走开放式柜台，无论站在哪，都必须由现场老师核对后交付。
      delivery: ctx.input.ordinaryPickup,
      requiresAttendedCheck: true,
    }
  }

  // 应急版：必须由升级批准点名，且领取点必须能保密领取。
  assertPolicy(capabilities.privateRelease, 'STATION_NOT_PRIVATE',
    `站 ${station} 不具备保密领件能力，不能交付应急联络版`)
  const approval = findApproval(ctx, { recipient: teacher, session, revision, station }, at)
  assertPolicy(approval, 'EMERGENCY_APPROVAL_REQUIRED',
    `没有 ${teacher} 在 ${station} 领取场次 ${session} 版次 ${revision} 的有效批准`)
  const { fields } = allowedFields(ctx, purpose, approval)
  return {
    purpose,
    teacher,
    session,
    revision,
    station,
    fields,
    approval,
    privateRelease: true,
    delivery: 'private-release',
    requiresAttendedCheck: false,
  }
}

// 打印计划只给页号与允许字段，绝不回传整行。
export function planPrint(ctx, request, { pages, at }) {
  const decision = authorizeRequest(ctx, request, at)
  const available = requestPages(ctx, request)
  const selected = pages == null ? available : [...new Set(pages)].sort((a, b) => a - b)
  for (const page of selected) {
    assertPolicy(available.includes(page), 'PAGE_NOT_IN_ROSTER',
      `场次 ${request.session} 版次 ${request.revision} 没有页 ${page}`)
  }
  const records = projectPages(ctx, request.session, request.revision, selected, decision.fields)
  return { decision, pages: selected, records }
}

export function requestPages(ctx, request) {
  return [...ctx.input.rosters[request.session][request.revision]]
    .map(row => row[0])
    .sort((a, b) => a - b)
}
