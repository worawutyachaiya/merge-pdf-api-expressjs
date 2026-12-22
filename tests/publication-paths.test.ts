import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { hasPmMount, isSavedAt, publicationDirectory, publicationSharePath, checkOutputDirectory, publishPdf } from '../src/_workspace/services/merge-pdf/PublicationStorage'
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
  // UAT ข้อ 4: Export แยก folder ตามเมนูใต้ folder Export เดิม
  for (const [workflow, name, year, sub, folder] of [
    ['COMBINATION', 'I25-0010.pdf', '2025', settings.MERGE_PDF_IMPORT_SUBDIR, ''],
    ['EXPORT', 'E26-0023.pdf', '2026', settings.MERGE_PDF_EXPORT_SUBDIR, 'EXPORT(OVERSEA)'],
    ['EXPORT_DOCUMENT', 'ED27-0012.pdf', '2027', settings.MERGE_PDF_EXPORT_SUBDIR, 'EXPORT(DOCUMENT)'],
    ['EXPORT_DOMESTIC', 'D26-0001.pdf', '2026', settings.MERGE_PDF_EXPORT_SUBDIR, 'DOMESTICS'],
  ] as const) {
    await withDocumentWorkflow(workflow, async () => {
      const dir = path.join(root, sub, folder, year + suffix)
      const link = path.win32.join(unc, sub, folder, year + suffix, name)
      const otherFolder = mode === 'uat' ? year : year + '-test'
      for (const other of [path.join(root, sub, folder, otherFolder, name), path.win32.join(unc, sub, folder, otherFolder, name)]) {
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

test('UAT: Export keeps finding PDFs published before the folder split; the next PDF goes to the menu folder', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'imex-paths-'))
  const settings = {
    NODE_ENV: 'uat',
    MERGE_PDF_PM_OUTPUT_DIR: root,
    MERGE_PDF_PM_LINUX_MOUNT_DIR: root,
    MERGE_PDF_PM_WINDOWS_SHARE_DIR: unc,
    MERGE_PDF_IMPORT_SUBDIR: 'Import',
    MERGE_PDF_EXPORT_SUBDIR: 'Export/Status04',
  }
  const original = { ...process.env }
  t.after(async () => {
    for (const key of Object.keys(settings)) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true })
  })
  Object.assign(process.env, settings)
  if (process.platform === 'linux') {
    const read = fs.readFile
    t.mock.method(fs, 'readFile', async (file: string, ...args: []) => (file === '/proc/self/mounts' ? '//fileserver/pm ' + root + ' cifs rw 0 0' : read(file, ...args)))
  }
  const flat = path.join(root, 'Export/Status04', '2026-test')
  await fs.mkdir(flat, { recursive: true })
  await withDocumentWorkflow('EXPORT', async () => {
    // ไฟล์เก่า: folder เดิม ชื่อเดิม (มี HAWB และ Invoice)
    const oldName = 'E26-0993_8601 0205 1530_SP1-OKA2612001.pdf'
    const bytes = Buffer.from('old pdf')
    const oldFile = await publishPdf(flat, oldName, bytes, false)
    assert.equal(await publicationDirectory(oldFile, oldName, 'delete'), flat)
    assert.equal(await publicationDirectory(oldFile, oldName, 'restore'), flat)
    assert.equal(publicationSharePath(oldFile), path.win32.join(unc, 'Export/Status04', '2026-test', oldName))
    // ครั้งถัดไป: ชื่อใหม่ใน folder ของเมนู สร้าง folder ให้เอง ไม่ย้ายหรือลบไฟล์เดิม
    const next = await publicationDirectory(oldFile, 'E26-0993.pdf')
    assert.equal(next, path.join(root, 'Export/Status04', 'EXPORT(OVERSEA)', '2026-test'))
    assert.equal(isSavedAt(oldFile, next, 'E26-0993.pdf'), false, 'never overwrite as if it were the old file')
    assert.deepEqual(await fs.readFile(oldFile), bytes)
    // ลบไฟล์เก่าได้ตามปกติ
    const restore = await removePublishedPdfs([{ NETWORK_PATH: oldFile, OUTPUT_FILE_NAME: oldName, OUTPUT_SHA256: createHash('sha256').update(bytes).digest() }])
    await assert.rejects(fs.stat(oldFile), /ENOENT/)
    await restore()
    // path ที่ไม่รู้จักยังถูกปฏิเสธ
    await assert.rejects(publicationDirectory(path.join(root, 'Elsewhere', 'E26-0993.pdf'), 'E26-0993.pdf'), /outside/)
    await assert.rejects(publicationDirectory(path.join(root, 'Import', '2026-test', 'E26-0993.pdf'), 'E26-0993.pdf', 'delete'), /outside/)
  })
  // Domestics ชื่อไฟล์ไม่เปลี่ยน แต่ไฟล์เดิมอยู่ folder เดิม: ครั้งถัดไปต้องไป folder ใหม่ ไม่ทับที่เดิม
  await withDocumentWorkflow('EXPORT_DOMESTIC', async () => {
    const oldFile = await publishPdf(flat, 'D26-0001.pdf', Buffer.from('d'), false)
    const next = await publicationDirectory(oldFile, 'D26-0001.pdf')
    assert.equal(next, path.join(root, 'Export/Status04', 'DOMESTICS', '2026-test'))
    assert.equal(isSavedAt(oldFile, next, 'D26-0001.pdf'), false)
    const saved = await publishPdf(next, 'D26-0001.pdf', Buffer.from('d2'), false)
    assert.equal(isSavedAt(saved, next, 'D26-0001.pdf'), true)
    assert.equal(await publicationDirectory(saved, 'D26-0001.pdf'), next)
  })
})
