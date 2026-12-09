import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import settingsRouter from '../src/_workspace/routes/settings/SettingsRoutes'
import emailRouter from '../src/_workspace/routes/email-settings/EmailSettingsRoutes'
import { SettingsService } from '../src/_workspace/services/settings/SettingsService'
import { EmailSettingsService } from '../src/_workspace/services/email-settings/EmailSettingsService'
import { getAuditEmployeeCode } from '../src/_workspace/services/merge-pdf/AuditActor'
import { getDocumentWorkflow, withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import type { DocumentOrderRow } from '../src/_workspace/types/settings/Settings'

const server = async (t: TestContext) => {
  const app = express()
  app.use(express.json())
  app.use('/export-settings', (_req, _res, next) => withDocumentWorkflow('EXPORT', next), settingsRouter)
  app.use('/email', emailRouter)
  const instance = app.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => instance.close(error => error ? reject(error) : resolve())))
  const address = instance.address()
  assert.ok(address && typeof address !== 'string')
  return (url: string, data: unknown = {}) => fetch(`http://127.0.0.1:${address.port}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
}

test('document Settings HTTP requests pass through Model as dataItem while preserving workflow, actor and response', async t => {
  const row = { CATEGORY_ID: 10, CATEGORY_NAME: 'Other', REVISION_NO: 1, SORT_ORDER: 1, IS_ENABLED: 1 } as DocumentOrderRow
  t.mock.method(SettingsService, 'documentOrder', async () => [row])
  const save = t.mock.method(SettingsService, 'saveDocumentOrder', async dataItem => {
    assert.equal(getDocumentWorkflow(), 'EXPORT')
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.deepEqual(dataItem.order, [{ categoryId: 10, revisionNo: 1, name: 'Other updated', enabled: true }])
    return [{ ...row, CATEGORY_NAME: 'Other updated', REVISION_NO: 2 }]
  })
  const call = await server(t)
  const read = await call('/export-settings/document-order/get')
  assert.equal(read.status, 200)
  const content = await read.json()
  assert.equal(content.TotalCountOnDb, 1)
  assert.equal(content.ResultOnDb[0].CATEGORY_NAME, 'Other')
  assert.equal((await call('/export-settings/document-order/update', {})).status, 401)
  const updated = await call('/export-settings/document-order/update', {
    UPDATE_BY: 'TEST', order: [{ categoryId: 10, revisionNo: 1, name: 'Other updated', enabled: true }],
  })
  assert.equal(updated.status, 200)
  assert.equal((await updated.json()).ResultOnDb[0].REVISION_NO, 2)
  assert.equal(save.mock.callCount(), 1)
})

test('email Settings Model passes validated dataItem and returns the saved service response without another controller read', async t => {
  const settings = { revisionNo: 1, scheduleTime: '17:00', recipients: [] }
  const get = t.mock.method(EmailSettingsService, 'getSettings', async () => settings)
  t.mock.method(EmailSettingsService, 'searchAccountingPeople', async dataItem => {
    assert.deepEqual(dataItem, { search: 'Alice' })
    return [{ employeeCode: 'S001', name: 'Alice', email: 'alice@example.com' }]
  })
  t.mock.method(EmailSettingsService, 'saveSettings', async dataItem => {
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.deepEqual(dataItem, { scheduleTime: '18:15', employeeCodes: ['S001'] })
    return { ...settings, revisionNo: 2, scheduleTime: dataItem.scheduleTime }
  })
  const call = await server(t)
  assert.equal((await call('/email/get')).status, 200)
  const people = await call('/email/accounting-people', { search: ' Alice ' })
  assert.equal((await people.json()).ResultOnDb[0].employeeCode, 'S001')
  assert.equal((await call('/email/update', { UPDATE_BY: 'TEST', scheduleTime: 'bad', employeeCodes: [] })).status, 400)
  const updated = await call('/email/update', { UPDATE_BY: 'TEST', scheduleTime: '18:15', employeeCodes: [' S001 '] })
  assert.equal(updated.status, 200)
  const body = await updated.json()
  assert.equal(body.Status, true)
  assert.equal(body.TotalCountOnDb, 1)
  assert.equal(body.ResultOnDb[0].scheduleTime, '18:15')
  assert.equal(body.ResultOnDb[0].revisionNo, 2)
  assert.equal(get.mock.callCount(), 1)
})
