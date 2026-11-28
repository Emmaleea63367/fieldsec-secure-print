import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("旧作业已经取走一页，另一页回执发生在换人后", async () => {
  const input = await readFeed()
  const job = input.jobs[0]
  const returns = input.receipts.filter(row => row[2] === job[1])
  assert.deepEqual(returns.find(row => row.at(-1) === 'taken')[3], [1])
  assert.ok(returns.at(-1)[0] > input.handoffs.at(-1)[0])
  assert.ok(input.fields.emergency.includes('contact') && !input.fields.normal.includes('contact'))
  const approval = input.emergencyApprovals[1]
  assert.equal(approval[3], input.rosterRevisions[1][2])
  assert.equal(approval[1], input.handoffs[1][2])
  assert.ok(input.receipts.find(row => row.at(-1) === 'recovered')[0] > approval[0])
})
