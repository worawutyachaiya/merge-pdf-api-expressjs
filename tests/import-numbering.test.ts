import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { ImportCodeExistsError, MAX_IMPORT_NUMBER, parseManualImportCode } from '../src/_workspace/services/merge-pdf/ImportFileName'
import type { JobSummary } from '../src/_workspace/types/merge-pdf/MergePdf'
import express from 'express'
import { once } from 'node:events'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'
import { getAuditEmployeeCode } from '../src/_workspace/services/merge-pdf/AuditActor'

const importWork = <T>(work: () => T) => withDocumentWorkflow('COMBINATION', () => withAuditActor('TEST', work))

test('temporary Import numbering accepts legacy numeric prefixes and rejects invalid or overflowing codes', () => {
  assert.deepEqual(parseManualImportCode(' i26-9901 '), { prefix: 'I26-99', number: 1, code: 'I26-9901' })
  assert.equal(parseManualImportCode(`I26-12${MAX_IMPORT_NUMBER}`)?.number, MAX_IMPORT_NUMBER)
  for (const code of ['E26-1201', 'I26-121', 'I26-12ABC', `I26-12${MAX_IMPORT_NUMBER + 1}`]) {
    assert.equal(parseManualImportCode(code), null)
  }
})

test('next Import number can follow the latest document month and never falls behind existing jobs', async (t) => {
  t.mock.method(repo, 'getLatestImportPrefix', async () => 'I26-11')
  const read = t.mock.method(repo, 'getNextImportNumber', async () => ({ NEXT_VALUE: 2, INUSE: 1 }))
  const latest = t.mock.method(repo, 'getLastImportNumber', async () => 49)
  assert.equal(await importWork(() => MergePdfService.nextCode({ month: undefined, preferLatest: true })), 'I26-1150')
  assert.equal(read.mock.calls[0].arguments[0], 'I26-11')

  assert.equal(await importWork(() => MergePdfService.nextCode({ month: '2026-12', preferLatest: true })), 'I26-1250')
  assert.equal(read.mock.calls[1].arguments[0], 'I26-12')

  latest.mock.mockImplementation(async () => MAX_IMPORT_NUMBER)
  await assert.rejects(
    importWork(() => MergePdfService.nextCode({ month: '2026-12' })),
    /sequence I26-12 is full/
  )
})

test('manual Import creation uses the requested code and keeps duplicate errors visible', async (t) => {
  const job: JobSummary = {
    JOB_ID: 1,
    WORKFLOW: 'COMBINATION',
    INUSE: 1,
    JOB_CODE: 'I26-9907',
    JOB_TITLE: 'I26-9907',
    JOB_REFERENCE: null,
    HAWB_OVERRIDE: null,
    STATUS: 'DRAFT',
    ROW_VERSION: 1,
    REVISION_NO: 0,
    UPDATE_DATE: '',
    UPDATE_BY: 'TEST',
    DOCUMENT_COUNT: 0,
    PAGE_COUNT: 0,
  }
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'insertJob', async () => 1)
  t.mock.method(repo, 'getJob', async () => job)
  t.mock.method(repo, 'getDocuments', async () => [])
  t.mock.method(repo, 'getPages', async () => [])
  t.mock.method(repo, 'getPublications', async () => [])
  const assign = t.mock.method(repo, 'assignImportCode', async () => job.JOB_CODE)

  const created = await importWork(() => MergePdfService.create({ title: '', reference: null, month: '2026-12', jobCode: 'i26-9907' }))
  assert.equal(created.job.JOB_CODE, 'I26-9907')
  assert.deepEqual(assign.mock.calls[0].arguments.slice(1), [1, 'I26-99', 7])
  await assert.rejects(
    importWork(() => MergePdfService.create({ title: '', reference: null, month: '2026-12', jobCode: 'invalid' })),
    /valid document number/
  )
  assert.equal(assign.mock.callCount(), 1)

  assign.mock.mockImplementation(async () => {
    throw new ImportCodeExistsError('Document number I26-9907 has already been used.')
  })
  await assert.rejects(
    importWork(() => MergePdfService.create({ title: '', reference: null, month: '2026-12', jobCode: 'I26-9907' })),
    (error: unknown) => error instanceof Error && 'statusCode' in error && error.statusCode === 409 && /already been used/.test(error.message)
  )
})

test('temporary numbering HTTP requests retain manual code and latest preference through the company Model', async (t) => {
  const next = t.mock.method(MergePdfService, 'nextCode', async (dataItem) => {
    assert.equal(dataItem.preferLatest, true)
    assert.equal(dataItem.month, undefined)
    return 'I26-1150'
  })
  const create = t.mock.method(MergePdfService, 'create', async (dataItem) => {
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.equal(dataItem.jobCode, 'I26-9907')
    assert.equal(dataItem.month, '2026-12')
    return { job: { JOB_ID: 1, JOB_CODE: dataItem.jobCode } } as Awaited<ReturnType<typeof MergePdfService.create>>
  })
  const app = express()
  app.use(express.json())
  app.use(createMergePdfRouter('COMBINATION'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const post = (url: string, data: unknown) =>
    fetch(`http://127.0.0.1:${address.port}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
  const preview = await post('/jobs/next-code', { preferLatest: true })
  assert.equal(preview.status, 200)
  assert.equal((await preview.json()).ResultOnDb[0].code, 'I26-1150')
  assert.equal((await post('/jobs/create', { reference: null })).status, 401)
  assert.equal((await post('/jobs/create', { UPDATE_BY: 'TEST', reference: null, jobCode: 'I26-' + '1'.repeat(20) })).status, 400)
  const result = await post('/jobs/create', { UPDATE_BY: 'TEST', reference: null, month: '2026-12', jobCode: 'I26-9907' })
  assert.equal(result.status, 201)
  assert.equal((await result.json()).ResultOnDb[0].job.JOB_CODE, 'I26-9907')
  assert.equal(next.mock.callCount(), 1)
  assert.equal(create.mock.callCount(), 1)
})
