import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { withDocumentWorkflow, type DocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { SettingsService } from '../src/_workspace/services/settings/SettingsService'
import { SettingsSQL } from '../src/_workspace/sql/settings/SettingsSQL'
import { otherDescriptionFields } from '../src/_workspace/routes/settings/SettingsValidation'

const seed = [
  { DESCRIPTION_ID: 1, DESCRIPTION_NAME: 'Shipping Invoice', SORT_ORDER: 1 },
  { DESCRIPTION_ID: 2, DESCRIPTION_NAME: 'Delivery Order/Transaction Record', SORT_ORDER: 2 },
  { DESCRIPTION_ID: 3, DESCRIPTION_NAME: '2nd Packing', SORT_ORDER: 3 },
]

const fakeDb = (t: TestContext, rows = seed) => {
  let current = rows.map((row) => ({ ...row }))
  const writes: { sql: string; params: unknown[] }[] = []
  const conn = {
    query: async (sql: string, params: unknown[] = []) => {
      if (/^SELECT/.test(sql.trim())) return [current.map((row) => ({ ...row }))]
      writes.push({ sql, params })
      if (/^UPDATE/.test(sql.trim())) current = []
      if (/^INSERT/.test(sql.trim()))
        for (let i = 0; i < params.length; i += 4) current.push({ DESCRIPTION_ID: 100 + i, DESCRIPTION_NAME: params[i] as string, SORT_ORDER: params[i + 1] as number })
      return [{}]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (c: PoolConnection) => unknown) => work(conn))
  t.mock.method(MySQLExecute, 'queryParams', async () => current)
  return { writes }
}

const run = <T>(workflow: DocumentWorkflow, work: () => Promise<T>) => withDocumentWorkflow(workflow, () => withAuditActor('S000', work))

test('all three Export menus read the shared Other descriptions', async (t) => {
  fakeDb(t)
  for (const workflow of ['EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'] as const)
    assert.deepEqual(
      (await run(workflow, () => SettingsService.otherDescriptions())).map((row) => row.DESCRIPTION_NAME),
      seed.map((row) => row.DESCRIPTION_NAME)
    )
  // ทุกเมนูใช้ชุด EXPORT เดียวกัน
  for (const workflow of ['EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'] as const)
    assert.match(
      withDocumentWorkflow(workflow, () => SettingsSQL.otherDescriptions()),
      /WORKFLOW = 'EXPORT'/
    )
})

test('Import has no Other descriptions', async (t) => {
  fakeDb(t)
  await assert.rejects(
    run('COMBINATION', () => SettingsService.otherDescriptions()),
    /only in Export/
  )
  await assert.rejects(
    run('COMBINATION', () => SettingsService.saveOtherDescriptions({ currentIds: [], names: ['A'] })),
    /only in Export/
  )
})

test('saving keeps history: old rows are retired and the new list is inserted in order', async (t) => {
  const { writes } = fakeDb(t)
  const saved = await run('EXPORT', () => SettingsService.saveOtherDescriptions({ currentIds: [3, 1, 2], names: ['2nd Packing', '  Shipping   Invoice ', 'MSDS'] }))
  assert.deepEqual(
    saved.map((row) => row.DESCRIPTION_NAME),
    ['2nd Packing', 'Shipping Invoice', 'MSDS']
  )
  assert.match(writes[0].sql, /UPDATE MERGE_PDF_OTHER_DESCRIPTION[\s\S]*WHERE[\s\S]*INUSE = 1/)
  assert.deepEqual(writes[0].params, ['S000'])
  assert.deepEqual(writes[1].params, ['2nd Packing', 1, 'S000', 'S000', 'Shipping Invoice', 2, 'S000', 'S000', 'MSDS', 3, 'S000', 'S000'])
})

test('an unchanged list writes nothing; an empty list retires everything', async (t) => {
  const { writes } = fakeDb(t)
  await run('EXPORT', () => SettingsService.saveOtherDescriptions({ currentIds: [1, 2, 3], names: seed.map((row) => row.DESCRIPTION_NAME) }))
  assert.equal(writes.length, 0)
  assert.deepEqual(await run('EXPORT', () => SettingsService.saveOtherDescriptions({ currentIds: [1, 2, 3], names: [] })), [])
  assert.equal(writes.length, 1)
})

test('a stale list or duplicate names are rejected without writing', async (t) => {
  const { writes } = fakeDb(t)
  await assert.rejects(
    run('EXPORT', () => SettingsService.saveOtherDescriptions({ currentIds: [1, 2], names: ['A'] })),
    /changed/
  )
  await assert.rejects(
    run('EXPORT', () => SettingsService.saveOtherDescriptions({ currentIds: [1, 2, 3], names: ['A', ' a '] })),
    /different names/
  )
  assert.equal(writes.length, 0)
})

test('request validation limits names and their length', () => {
  assert.ok(otherDescriptionFields.safeParse({ currentIds: [], names: ['x'.repeat(200)] }).success)
  assert.equal(otherDescriptionFields.safeParse({ currentIds: [], names: ['x'.repeat(201)] }).success, false)
  assert.equal(otherDescriptionFields.safeParse({ currentIds: [], names: ['   '] }).success, false)
  assert.equal(otherDescriptionFields.safeParse({ currentIds: [], names: Array(51).fill('a') }).success, false)
  assert.equal(otherDescriptionFields.safeParse({ currentIds: [-1], names: [] }).success, false)
})
