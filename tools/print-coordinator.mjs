#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { readFeed, sampleUrl } from './read-feed.mjs'
import { createContext } from '../src/model.mjs'
import { latestObservedTime, explainLateReceipt, safetyBoard, teacherBoard } from '../src/views.mjs'
import { planPrint } from '../src/policy.mjs'
import {
  cancelPages,
  claimJob,
  issueReprint,
  planReprint,
  recoverPages,
} from '../src/reprint.mjs'
import { addJob, addReceipt } from '../src/jobs.mjs'
import { loadState, saveState } from '../src/state.mjs'
import { PolicyError } from '../src/errors.mjs'

const usage = `用法（本地演练，只改内存中的合成状态，不连接真实设备）：
  node tools/print-coordinator.mjs teacher --teacher <姓名> [--at <时刻>] [资料.json]
  node tools/print-coordinator.mjs safety [--at <时刻>] [资料.json]
  node tools/print-coordinator.mjs late [--at <时刻>] [资料.json]

  node tools/print-coordinator.mjs plan --teacher <姓名> --session <场次> --revision <版次>
       --purpose <normal|emergency> --station <站> [--pages 1,2] [--at <时刻>] [资料.json]
  node tools/print-coordinator.mjs print --job <新作业号> --teacher <姓名> --session <场次>
       --revision <版次> --purpose <normal|emergency> --station <站> [--pages 1,2] [--at <时刻>] [资料.json]
  node tools/print-coordinator.mjs reprint --source <站/作业号> --teacher <姓名>
       --session <场次> --revision <版次> --purpose <normal|emergency> --station <站>
       [--pages 1,2] [--at <时刻>] [资料.json]
  node tools/print-coordinator.mjs issue --source <站/作业号> --job <新作业号> ...（同 reprint）
  node tools/print-coordinator.mjs claim --station <站> --job <作业号> --teacher <姓名> --at <时刻>
  node tools/print-coordinator.mjs cancel --station <站> --job <作业号> [--pages 1,2] --at <时刻>
  node tools/print-coordinator.mjs recover --station <站> --job <作业号> [--pages 1,2] --at <时刻> [--by <姓名>]
  node tools/print-coordinator.mjs receipt --station <站> --job <作业号> --pages 1,2
       --status <received|printed|taken|cancelled|unknown|recovered> --at <时刻>

省略 --at 时用资料中观测到的最晚时刻。--purpose 缺省为 normal。
加 --state <文件> 时把本机新增作业与回执持久化到该文件（权限 0600），便于分步演练；
不加则只在内存中推演。`

function parseArgs(argv) {
  const options = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new PolicyError('USAGE', `参数 --${key} 缺少取值`)
      }
      options[key] = value
      i += 1
    } else {
      positional.push(arg)
    }
  }
  return { options, positional }
}

const numberOr = (value, fallback) => {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw new PolicyError('USAGE', `时刻 ${value} 不是数字`)
  return parsed
}

const pageList = value => {
  if (value === undefined) return undefined
  const pages = value.split(',').map(part => Number(part.trim()))
  if (pages.some(page => !Number.isInteger(page) || page <= 0)) {
    throw new PolicyError('USAGE', `页列表 ${value} 无效`)
  }
  return pages
}

const required = (options, key) => {
  if (options[key] === undefined) throw new PolicyError('USAGE', `缺少 --${key}`)
  return options[key]
}

function requestFrom(options) {
  return {
    teacher: required(options, 'teacher'),
    session: required(options, 'session'),
    revision: required(options, 'revision'),
    purpose: options.purpose ?? 'normal',
    station: required(options, 'station'),
  }
}

function sourceFrom(options) {
  const [sourceStation, sourceJobId] = required(options, 'source').split('/')
  if (!sourceStation || !sourceJobId) throw new PolicyError('USAGE', '--source 应为 站/作业号')
  return { sourceStation, sourceJobId }
}

function summarizeApproval(approval) {
  return {
    at: approval.at,
    recipient: approval.recipient,
    session: approval.session,
    revision: approval.revision,
    fields: approval.fields,
    station: approval.station,
    expiresAt: approval.expiresAt,
  }
}

const emit = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n')

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(usage + '\n')
    return
  }
  const { options, positional } = parseArgs(rest)
  const feed = await readFeed(positional[0] || sampleUrl)
  const ctx = options.state
    ? await loadState(options.state, feed)
    : createContext(feed)
  const at = numberOr(options.at, latestObservedTime(ctx))

  switch (command) {
    case 'teacher':
      emit(teacherBoard(ctx, { teacher: required(options, 'teacher'), at }))
      break
    case 'safety':
      emit(safetyBoard(ctx, { at }))
      break
    case 'late': {
      const receipt = options.station
        ? ctx.receipts.find(row => row.at === at
          && row.station === required(options, 'station')
          && row.jobId === required(options, 'job'))
        : null
      if (options.station) {
        if (!receipt) throw new PolicyError('UNKNOWN_RECEIPT', '没有匹配的回执')
        emit(explainLateReceipt(ctx, receipt))
        break
      }
      emit(ctx.receipts
        .filter(row => row.at <= at && (row.status === 'printed' || row.status === 'taken'))
        .map(row => explainLateReceipt(ctx, row))
        .filter(entry => entry.recipientChanged))
      break
    }
    case 'plan': {
      const request = requestFrom(options)
      const plan = planPrint(ctx, request, { pages: pageList(options.pages), at })
      emit({
        decision: { ...plan.decision, approval: plan.decision.approval && summarizeApproval(plan.decision.approval) },
        pages: plan.pages,
        records: plan.records,
      })
      break
    }
    case 'reprint':
      emit(planReprint(ctx, {
        ...sourceFrom(options), request: requestFrom(options), pages: pageList(options.pages), at,
      }))
      break
    case 'print': {
      const request = requestFrom(options)
      const plan = planPrint(ctx, request, { pages: pageList(options.pages), at })
      const job = addJob(ctx, {
        station: request.station,
        jobId: required(options, 'job'),
        session: request.session,
        revision: request.revision,
        purpose: request.purpose,
        teacher: request.teacher,
        pages: plan.pages,
        fields: plan.decision.fields,
      })
      emit({ decision: { ...plan.decision, approval: plan.decision.approval && summarizeApproval(plan.decision.approval) }, job })
      break
    }
    case 'issue': {
      const { plan, job } = issueReprint(ctx, {
        ...sourceFrom(options),
        request: requestFrom(options),
        pages: pageList(options.pages),
        at,
        jobId: required(options, 'job'),
      })
      emit({ plan, job })
      break
    }
    case 'claim':
      emit(claimJob(ctx, {
        station: required(options, 'station'),
        jobId: required(options, 'job'),
        teacher: required(options, 'teacher'),
        at,
      }))
      break
    case 'cancel':
      emit(cancelPages(ctx, {
        station: required(options, 'station'),
        jobId: required(options, 'job'),
        pages: pageList(options.pages),
        at,
      }))
      break
    case 'recover':
      emit(recoverPages(ctx, {
        station: required(options, 'station'),
        jobId: required(options, 'job'),
        pages: pageList(options.pages),
        at,
        by: options.by,
      }))
      break
    case 'receipt': {
      const receipt = addReceipt(ctx, {
        at,
        station: required(options, 'station'),
        jobId: required(options, 'job'),
        pages: pageList(required(options, 'pages')),
        status: required(options, 'status'),
      })
      emit(receipt.status === 'printed' || receipt.status === 'taken'
        ? explainLateReceipt(ctx, receipt)
        : receipt)
      break
    }
    default:
      throw new PolicyError('USAGE', `未知命令 ${command}`)
  }

  if (options.state) await saveState(options.state, ctx)
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(error => {
    if (error instanceof PolicyError) {
      process.stderr.write(`拒绝：${error.code} ${error.message}\n`)
      process.exitCode = 2
    } else {
      process.stderr.write(`出错：${error.message}\n`)
      process.exitCode = 1
    }
  })
}
