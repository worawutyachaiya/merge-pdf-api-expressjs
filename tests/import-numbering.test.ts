import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { withDocumentWorkflow, type DocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { withAuditActor, getAuditEmployeeCode } from '../src/_workspace/services/merge-pdf/AuditActor'
import { ImportCodeExistsError, MAX_IMPORT_NUMBER, parseManualImportCode } from '../src/_workspace/services/merge-pdf/ImportFileName'
import type { JobSummary } from '../src/_workspace/types/merge-pdf/MergePdf'
import express from 'express'
import { once } from 'node:events'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'

const work = <T>(workflow: DocumentWorkflow, run: () => T) => withDocumentWorkflow(workflow, () => withAuditActor('TEST', run))

test('temporary Import numbering reads IYY-NNNN or only the number for the chosen year', () => {
  assert.deepEqual(parseManualImportCode(' i26-0901 ', 'I26-'), { prefix: 'I26-', number: 901, code: 'I26-0901' })
  assert.deepEqual(parseManualImportCode('5', 'I26-'), { prefix: 'I26-', number: 5, code: 'I26-0005' })
  assert.deepEqual(parseManualImportCode('I27-12345', 'I26-'), { prefix: 'I27-', number: 12345, code: 'I27-12345' })
  assert.equal(parseManualImportCode(`I26-${MAX_IMPORT_NUMBER}`, 'I26-')?.number, MAX_IMPORT_NUMBER)
  for (const code of ['', 'E26-0001', 'ED26-0001', 'D26-0001', 'I26-ABC', 'I26-0', '0', `I26-${MAX_IMPORT_NUMBER + 1}`]) {
    assert.equal(parseManualImportCode(code, 'I26-'), null, code)
  }
})

test('manual Import creation uses the requested code and keeps duplicate errors visible', async (t) => {
  const job: JobSummary = {
    JOB_ID: 1,
    WORKFLOW: 'COMBINATION',
    INUSE: 1,
    JOB_CODE: 'I26-0907',
    JOB_TITLE: 'I26-0907',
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
  t.mock.method(MySQLExecute, 'withTransaction', async (run: (conn: PoolConnection) => unknown) => run({} as PoolConnection))
  t.mock.method(repo, 'insertJob', async () => 1)
  t.mock.method(repo, 'getJob', async () => job)
  t.mock.method(repo, 'getDocuments', async () => [])
  t.mock.method(repo, 'getPages', async () => [])
  t.mock.method(repo, 'getPublications', async () => [])
  const assign = t.mock.method(repo, 'assignImportCode', async () => job.JOB_CODE)

  await work('COMBINATION', () => MergePdfService.create({ title: '', reference: null, year: '2026', jobCode: '907' }))
  assert.deepEqual(assign.mock.calls[0].arguments.slice(1), [1, 'I26-', 907])
  await work('COMBINATION', () => MergePdfService.create({ title: '', reference: null, year: '2026' }))
  assert.deepEqual(assign.mock.calls[1].arguments.slice(1), [1, 'I26-', undefined])

  // Document and Domestics keep their own running numbers.
  await work('EXPORT_DOCUMENT', () => MergePdfService.create({ title: '', reference: null, year: '2026', jobCode: 'I26-0907' }))
  assert.deepEqual(assign.mock.calls[2].arguments.slice(1), [1, 'ED26-', undefined])

  await assert.rejects(
    work('COMBINATION', () => MergePdfService.create({ title: '', reference: null, year: '2026', jobCode: 'invalid' })),
    /valid document number/
  )
  assert.equal(assign.mock.callCount(), 3)

  assign.mock.mockImplementation(async () => {
    throw new ImportCodeExistsError('Document number I26-0907 has already been used.')
  })
  await assert.rejects(
    work('COMBINATION', () => MergePdfService.create({ title: '', reference: null, year: '2026', jobCode: 'I26-0907' })),
    (error: unknown) => error instanceof Error && 'statusCode' in error && error.statusCode === 409 && /already been used/.test(error.message)
  )
})

test('temporary numbering HTTP requests pass the manual code through the company Model', async (t) => {
  const create = t.mock.method(MergePdfService, 'create', async (dataItem) => {
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.equal(dataItem.jobCode, 'I26-0907')
    assert.equal(dataItem.year, '2026')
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
  assert.equal((await post('/jobs/create', { reference: null })).status, 401)
  assert.equal((await post('/jobs/create', { UPDATE_BY: 'TEST', reference: null, jobCode: 'I26-' + '1'.repeat(20) })).status, 400)
  const result = await post('/jobs/create', { UPDATE_BY: 'TEST', reference: null, year: '2026', jobCode: 'I26-0907' })
  assert.equal(result.status, 201)
  assert.equal((await result.json()).ResultOnDb[0].job.JOB_CODE, 'I26-0907')
  assert.equal(create.mock.callCount(), 1)
})
