import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { hasPmMount, publicationDirectory, publicationSharePath, checkOutputDirectory, publishPdf } from '../src/_workspace/services/merge-pdf/PublicationStorage'
import { removePublishedPdfs } from '../src/_workspace/services/merge-pdf/PublicationDeletion'
import { sendDigestEmail } from '../src/_workspace/services/email-settings/EmailDigestTemplate'

const unc = '\\\\fileserver\\pm'
test('PM requires a live writable CIFS mount of the correct share', () => {
  const line = '//fileserver/pm /mnt/pm cifs rw,vers=3.1.1 0 0'
  assert.equal(hasPmMount(line, '/mnt/pm', unc), true)
  for (const wrong of ['', line.replace('rw,', 'ro,'), line.replace('/mnt/pm', '/mnt/pm2'), line.replace('fileserver', 'test')])
    assert.equal(hasPmMount(wrong, '/mnt/pm', unc), false)
})

const checkAnnualPublication = async (t: TestContext, mode: 'uat' | 'production') => {
  const suffix = mode === 'uat' ? '-test' : ''
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'imex-paths-'))
  const old = path.join(root, 'Test')
  const settings = {
    NODE_ENV: mode,
    MERGE_PDF_OUTPUT_DIR: old,
    MERGE_PDF_LINUX_MOUNT_DIR: '/mnt/test',
    MERGE_PDF_WINDOWS_SHARE_DIR: '\\\\fileserver\\old',
    MERGE_PDF_PM_OUTPUT_DIR: root,
    MERGE_PDF_PM_LINUX_MOUNT_DIR: root,
    MERGE_PDF_PM_WINDOWS_SHARE_DIR: unc,
    MERGE_PDF_IMPORT_SUBDIR: 'Import/Entry PDFs',
    MERGE_PDF_EXPORT_SUBDIR: 'Export/Status04',
    MERGE_PDF_MAIL_API_URL: 'https://example.invalid',
  }
  const original = { ...process.env }
  t.after(async () => {
    for (const key of Object.keys(settings)) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('imex-paths-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  Object.assign(process.env, settings)
  if (process.platform === 'linux') {
    const read = fs.readFile
    t.mock.method(fs, 'readFile', async (file: string, ...args: []) => (file === '/proc/self/mounts' ? '//fileserver/pm ' + root + ' cifs rw 0 0' : read(file, ...args)))
  }
  await fs.mkdir(old)
  await assert.rejects(publicationDirectory(null, 'I25-0001.pdf'), /ENOENT/)
  assert.deepEqual(await fs.readdir(root), ['Test'])
  for (const sub of [settings.MERGE_PDF_IMPORT_SUBDIR, settings.MERGE_PDF_EXPORT_SUBDIR]) await fs.mkdir(path.join(root, sub), { recursive: true })
  for (const [workflow, name, year, sub] of [
    ['COMBINATION', 'I25-0010.pdf', '2025', settings.MERGE_PDF_IMPORT_SUBDIR],
    ['EXPORT', 'E26-0023_HAWB_INV.pdf', '2026', settings.MERGE_PDF_EXPORT_SUBDIR],
    ['EXPORT_DOCUMENT', 'ED27-0012.pdf', '2027', settings.MERGE_PDF_EXPORT_SUBDIR],
    ['EXPORT_DOMESTIC', 'D26-0001.pdf', '2026', settings.MERGE_PDF_EXPORT_SUBDIR],
  ] as const) {
    await withDocumentWorkflow(workflow, async () => {
      const dir = path.join(root, sub, year + suffix)
      const link = path.win32.join(unc, sub, year + suffix, name)
      const otherFolder = mode === 'uat' ? year : year + '-test'
      for (const other of [path.join(root, sub, otherFolder, name), path.win32.join(unc, sub, otherFolder, name)]) {
        await assert.rejects(publicationDirectory(other, name), /outside/)
        await assert.rejects(publicationDirectory(other, name, 'delete'), /outside/)
        assert.equal(publicationSharePath(other), null)
      }
      assert.equal(await publicationDirectory(null, name), dir)
      await checkOutputDirectory(dir)
      const bytes = Buffer.from('test')
      const file = await publishPdf(dir, name, bytes, false)
      assert.equal(publicationSharePath(file), link)
      assert.equal(await publicationDirectory(file, name), dir)
      assert.equal(await publicationDirectory(link, name), dir)
      await assert.rejects(publicationDirectory(path.join(root, sub, '2099', name), name))
      await assert.rejects(publicationDirectory(file, '../' + name))
      const restore = await removePublishedPdfs([{ NETWORK_PATH: file, OUTPUT_FILE_NAME: name, OUTPUT_SHA256: createHash('sha256').update(bytes).digest() }])
      await assert.rejects(fs.stat(file), /ENOENT/)
      await restore()
      assert.deepEqual(await fs.readFile(file), bytes)
    })
  }
  const legacy = '/mnt/test/I25-0010.pdf'
  assert.equal(await publicationDirectory(legacy, 'I25-0010.pdf'), old)
  assert.equal(publicationSharePath(legacy), '\\\\fileserver\\old\\I25-0010.pdf')
  await assert.rejects(publicationDirectory(null, 'E26-0001_HAWB_INV.pdf'))
  await assert.rejects(publicationDirectory(path.join(root, settings.MERGE_PDF_EXPORT_SUBDIR, '2025' + suffix, 'I25-0010.pdf'), 'I25-0010.pdf'))
  await assert.rejects(withDocumentWorkflow('GENERAL', () => publicationDirectory(null, 'I25-0010.pdf')))
  let html = ''
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    html = String((init.body as FormData).get('BodyHtml'))
    return new Response('OK')
  })
  await sendDigestEmail(
    { RECIPIENT_EMAIL: 'test@example.invalid' } as Parameters<typeof sendDigestEmail>[0],
    [
      {
        JOB_CODE: 'I25-0010',
        OUTPUT_FILE_NAME: 'I25-0010.pdf',
        NETWORK_PATH: path.join(root, settings.MERGE_PDF_IMPORT_SUBDIR, '2025' + suffix, 'I25-0010.pdf'),
        PUBLISH_DATE: new Date(),
      } as Parameters<typeof sendDigestEmail>[1][number],
    ],
    '2026-01-01'
  )
  assert.ok(html.includes(`file://fileserver/pm/Import/Entry%20PDFs/2025${suffix}/I25-0010.pdf`))
  delete process.env.MERGE_PDF_EXPORT_SUBDIR
  await assert.rejects(publicationDirectory(null, 'I25-0010.pdf'), /configuration/)
  for (const key of Object.keys(settings)) if (/^MERGE_PDF_(PM_|IMPORT_|EXPORT_)/.test(key)) process.env[key] = ''
  assert.equal(await publicationDirectory(null, 'I25-0010.pdf'), old)
  const pmPath = path.join(root, settings.MERGE_PDF_IMPORT_SUBDIR, '2025' + suffix, 'I25-0010.pdf')
  await assert.rejects(publicationDirectory(pmPath, 'I25-0010.pdf'), /unrecognized/)
  await assert.rejects(publicationDirectory(pmPath, 'I25-0010.pdf', 'delete'), /unrecognized/)
  assert.equal(publicationSharePath(pmPath), null)
}

test('Production uses YYYY for PM files and links and rejects UAT paths', (t) => checkAnnualPublication(t, 'production'))
test('UAT uses YYYY-test for PM files and links and rejects Production paths', (t) => checkAnnualPublication(t, 'uat'))
