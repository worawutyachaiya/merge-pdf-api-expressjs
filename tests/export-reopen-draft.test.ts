import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { withDocumentWorkflow, type DocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { ExportRecordDataService } from '../src/_workspace/services/merge-pdf/ExportRecordDataService'

// ข้อมูลสมมติ: ไม่ใช้เอกสารจริงของลูกค้า
const job = (status: string, lastCompleted: Date | null) =>
  ({ JOB_ID: 7, ROW_VERSION: 3, STATUS: status, LAST_COMPLETED_AT: lastCompleted, JOB_CODE: 'D26-0001', JOB_TITLE: 'D26-0001' }) as never

const emptyChanges = { pages: [], documents: [], uploads: [] } as never

const setup = (t: TestContext, current: ReturnType<typeof job>, published: unknown = { PUBLICATION_ID: 1 }) => {
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'lockJob', async () => current)
  t.mock.method(repo, 'getJob', async () => current)
  t.mock.method(repo, 'getDocuments', async () => [])
  t.mock.method(repo, 'getPages', async () => [])
  t.mock.method(repo, 'getPublications', async () => [])
  t.mock.method(repo, 'getEnabledCategoryIds', async () => new Set([10]))
  t.mock.method(repo, 'reorderPages', async () => undefined)
  t.mock.method(repo, 'getLatestPublished', async () => published)
  t.mock.method(ExportRecordDataService, 'byJob', async () => undefined)
  return {
    reopen: t.mock.method(repo, 'reopenAsDraft', async () => undefined),
    bump: t.mock.method(repo, 'bumpJob', async () => undefined),
    softDelete: t.mock.method(repo, 'softDeleteDraft', async () => undefined),
  }
}

const saveDraft = (workflow: DocumentWorkflow) => withDocumentWorkflow(workflow, () => MergePdfService.saveEditorDraft({ jobId: 7, rowVersion: 3, changes: emptyChanges }))

for (const workflow of ['EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'] as const) {
  test(`${workflow}: Save Draft on a Completed document changes it back to Draft`, async (t) => {
    const calls = setup(t, job('COMPLETED', new Date('2026-12-20T10:00:00Z')))
    await saveDraft(workflow)
    assert.equal(calls.reopen.mock.callCount(), 1)
    assert.equal(calls.bump.mock.callCount(), 0)
  })
}

test('an ordinary Draft is only bumped, never reopened', async (t) => {
  const calls = setup(t, job('DRAFT', null))
  await saveDraft('EXPORT_DOMESTIC')
  assert.equal(calls.bump.mock.callCount(), 1)
  assert.equal(calls.reopen.mock.callCount(), 0)
})

test('Import keeps the old rule: a Completed document cannot be saved as Draft', async (t) => {
  const calls = setup(t, job('COMPLETED', new Date('2026-12-20T10:00:00Z')))
  await assert.rejects(saveDraft('COMBINATION'), /Use Save Changes for completed documents/)
  assert.equal(calls.reopen.mock.callCount(), 0)
})

test('a document still completing cannot be saved as Draft', async (t) => {
  const calls = setup(t, job('COMPLETING', null))
  await assert.rejects(saveDraft('EXPORT'), /being completed/)
  assert.equal(calls.reopen.mock.callCount(), 0)
})

test('a stale row version is rejected before anything changes', async (t) => {
  const calls = setup(t, job('COMPLETED', new Date('2026-12-20T10:00:00Z')))
  await assert.rejects(
    withDocumentWorkflow('EXPORT', () => MergePdfService.saveEditorDraft({ jobId: 7, rowVersion: 2, changes: emptyChanges })),
    /Job changed/
  )
  assert.equal(calls.reopen.mock.callCount(), 0)
})

test('Delete Draft refuses a reopened Draft that still has a published PDF', async (t) => {
  const calls = setup(t, job('DRAFT', null), { PUBLICATION_ID: 9 })
  await assert.rejects(
    withDocumentWorkflow('EXPORT', () => MergePdfService.deleteDraft({ jobId: 7, rowVersion: 3 })),
    /still has a published PDF/
  )
  assert.equal(calls.softDelete.mock.callCount(), 0)
})

test('Delete Draft still works for a Draft that was never published', async (t) => {
  // null แทน undefined เพราะ undefined จะไปใช้ค่า default (มีไฟล์ publish)
  const calls = setup(t, job('DRAFT', null), null)
  await withDocumentWorkflow('EXPORT', () => MergePdfService.deleteDraft({ jobId: 7, rowVersion: 3 }))
  assert.equal(calls.softDelete.mock.callCount(), 1)
})
