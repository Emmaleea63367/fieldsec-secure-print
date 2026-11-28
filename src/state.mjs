import { chmod, readFile, writeFile } from 'node:fs/promises'
import { createContext } from './model.mjs'
import { addJob, addReceipt } from './jobs.mjs'

// 演练状态：合成观测 + 本机新增的作业与回执。只写演练样本，不含真实名册内容。
// 文件权限设为 0600，避免同机其他账户读到合成联络字段。
const STATE_VERSION = 1

export async function loadState(path, fallbackInput) {
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const ctx = createContext(structuredClone(fallbackInput))
    await saveState(path, ctx)
    return ctx
  }
  if (raw.version !== STATE_VERSION) throw new TypeError('状态文件版本不符')
  const ctx = createContext(raw.input)
  for (const job of raw.local.jobs) addJob(ctx, job)
  for (const receipt of raw.local.receipts) addReceipt(ctx, receipt, { local: true })
  return ctx
}

export async function saveState(path, ctx) {
  const payload = {
    version: STATE_VERSION,
    input: ctx.input,
    local: {
      jobs: ctx.jobs.filter(job => job.source === 'local').map(job => ({
        station: job.station,
        jobId: job.jobId,
        session: job.session,
        revision: job.revision,
        purpose: job.purpose,
        teacher: job.teacher,
        pages: job.pages,
        ...(job.fields ? { fields: job.fields } : {}),
        ...(job.sourceJob ? { sourceJob: job.sourceJob } : {}),
        ...(job.sourceRevision ? { sourceRevision: job.sourceRevision } : {}),
      })),
      receipts: ctx.receipts
        .filter(row => row.source === 'local')
        .map(row => ({
          at: row.at,
          station: row.station,
          jobId: row.jobId,
          pages: row.pages,
          status: row.status,
        })),
    },
  }
  await writeFile(path, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  await chmod(path, 0o600)
}
