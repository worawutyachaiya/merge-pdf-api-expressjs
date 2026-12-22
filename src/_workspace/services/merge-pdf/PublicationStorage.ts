import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { annualCodeLetter, getDocumentWorkflow, isExportDocument, isExportFamily, isGeneralDocument, type DocumentWorkflow } from './DocumentWorkflow'

const pmSettings = () => {
  const output = process.env.MERGE_PDF_PM_OUTPUT_DIR?.trim()
  const mount = process.env.MERGE_PDF_PM_LINUX_MOUNT_DIR?.trim()
  const share = process.env.MERGE_PDF_PM_WINDOWS_SHARE_DIR?.trim()
  const imp = process.env.MERGE_PDF_IMPORT_SUBDIR?.trim()
  const exp = process.env.MERGE_PDF_EXPORT_SUBDIR?.trim()
  if (![output, mount, share, imp, exp].some(Boolean)) return null
  if (!output || !mount || !share || !imp || !exp || !/^\\\\[^\\/]+\\[^\\/]+$/.test(share) || !path.isAbsolute(mount) || ![mount, share].includes(output))
    throw new Error('Incomplete or invalid Merge PDF PM share configuration')
  const folders = [imp, exp].map((folder) => folder.split(/[\\/]/))
  if (imp.replace(/\\/g, '/').toLowerCase() === exp.replace(/\\/g, '/').toLowerCase() || folders.flat().some((part) => !part || /:|[. ]$/.test(part)))
    throw new Error('Configure distinct relative Import and Export directories without traversal')
  return { output: process.platform === 'linux' ? mount : output, mount, share, parts: folders[isExportFamily() ? 1 : 0] }
}

const validName = (name: string) => !/[\\/:<>"|?*\x00-\x1f]/.test(name) && /^.+\.pdf$/i.test(name)
const matches = (saved: string, root: string | undefined, name: string): boolean => {
  if (!root) return false
  if (root.startsWith('/')) return saved === path.posix.join(root, name)
  return saved.toLowerCase() === path.win32.join(root, name).toLowerCase()
}

// UAT 2026-12 ข้อ 4: แยก folder ตามเมนู Export ใต้ folder Export เดิม ไฟล์ที่ publish ไปแล้วอยู่ที่เดิม (ไม่ย้าย)
const EXPORT_WORKFLOW_FOLDERS: Partial<Record<DocumentWorkflow, string>> = {
  EXPORT: 'EXPORT(OVERSEA)',
  EXPORT_DOCUMENT: 'EXPORT(DOCUMENT)',
  EXPORT_DOMESTIC: 'DOMESTICS',
}
export const exportWorkflowFolder = (): string | undefined => EXPORT_WORKFLOW_FOLDERS[getDocumentWorkflow()]

type PmSettings = NonNullable<ReturnType<typeof pmSettings>>

const pmLocation = (pm: PmSettings, name: string, layout: 'current' | 'flat') => {
  const prefix = isExportDocument() ? 'E' : annualCodeLetter()
  const code = /^(I|ED|E|D)(\d{2})-\d+(?:_.*)?\.pdf$/i.exec(name)
  if (!code || code[1].toUpperCase() !== prefix) throw new Error('Invalid PDF document year or workflow')
  const yearFolder = `20${code[2]}${process.env.NODE_ENV === 'uat' ? '-test' : ''}`
  const workflowFolder = layout === 'current' ? exportWorkflowFolder() : undefined
  const parts = [...pm.parts, ...(workflowFolder ? [workflowFolder] : [])]
  const linuxDirectory = (pm.mount.startsWith('/') ? path.posix : path.win32).join(pm.mount, ...parts, yearFolder)
  const uncDirectory = path.win32.join(pm.share, ...parts, yearFolder)
  const directory = pm.output === pm.mount ? linuxDirectory : uncDirectory
  return { directory, linuxDirectory, uncDirectory, unc: path.win32.join(uncDirectory, name), pm, extraParts: workflowFolder ? [workflowFolder] : [] }
}

const legacySettings = () => {
  const old = process.env.MERGE_PDF_OUTPUT_DIR?.trim()
  const linux = process.env.MERGE_PDF_LINUX_MOUNT_DIR?.trim()
  const windows = process.env.MERGE_PDF_WINDOWS_SHARE_DIR?.trim()
  return { old, linux, windows, roots: [old, linux, windows] }
}

const legacyLocation = (saved: string | null | undefined, name: string, legacy: boolean) => {
  const { old, linux, windows } = legacySettings()
  const directory = process.platform === 'linux' && old === windows && linux ? linux : old
  if (!directory || !path.isAbsolute(directory) || (saved && !legacy)) throw new Error('Missing or unrecognized legacy PDF output directory')
  return { directory, unc: windows ? path.win32.join(windows, name) : saved?.startsWith('\\\\') ? saved : null, pm: null, extraParts: [] as string[] }
}

const inPmLayout = (pm: PmSettings, saved: string, name: string, layout: 'current' | 'flat') => {
  const target = pmLocation(pm, name, layout)
  return matches(saved, target.linuxDirectory, name) || matches(saved, target.uncDirectory, name) ? target : undefined
}

// Resolve saved files only against the old flat directory or this workflow's exact year.
// Existing test publications never grant permission to overwrite a production file.
// purpose 'saved': ที่อยู่ของไฟล์ที่บันทึกไว้ (ลบ/กู้คืน/แสดง path) ส่วน 'next': ที่จะ publish ครั้งถัดไป
// แยกกันเพราะชื่อไฟล์และ folder ของ Export เปลี่ยนตาม UAT ไฟล์เก่าต้องหาเจอที่เดิม แต่ไฟล์ใหม่ต้องไปที่ใหม่
const location = (saved: string | null | undefined, name: string, purpose: 'saved' | 'next' = 'saved') => {
  if (isGeneralDocument() || !validName(name)) throw new Error('Invalid publication filename or workflow')
  const pm = pmSettings()
  const { roots } = legacySettings()
  if (purpose === 'next' && saved) {
    const savedName = path.win32.basename(saved.replace(/\//g, '\\'))
    const legacySaved = validName(savedName) && roots.some((root) => matches(saved, root, savedName))
    // ไฟล์เดิมชื่อเดียวกันที่อยู่ใน folder legacy ให้เขียนทับที่เดิมเหมือนพฤติกรรมเดิม
    if (legacySaved && savedName.toLowerCase() === name.toLowerCase()) return legacyLocation(saved, name, true)
    // ไม่มี PM: ใช้ folder legacy เหมือนเดิม และใช้ข้อความ error เดิมเมื่อ path ไม่รู้จัก
    if (!pm) return legacyLocation(saved, name, legacySaved)
    let recognized = legacySaved
    if (!recognized && validName(savedName)) {
      try {
        recognized = !!(inPmLayout(pm, saved, savedName, 'current') ?? (exportWorkflowFolder() ? inPmLayout(pm, saved, savedName, 'flat') : undefined))
      } catch {
        recognized = false
      }
    }
    if (!recognized) throw new Error('The saved PDF path is outside its configured environment, workflow and year')
    return pmLocation(pm, name, 'current')
  }
  const legacy = !!saved && roots.some((root) => matches(saved, root, name))
  if (!pm || legacy) return legacyLocation(saved, name, legacy)
  if (!saved) return pmLocation(pm, name, 'current')
  const found = inPmLayout(pm, saved, name, 'current') ?? (exportWorkflowFolder() ? inPmLayout(pm, saved, name, 'flat') : undefined)
  if (!found) throw new Error('The saved PDF path is outside its configured environment, workflow and year')
  return found
}

/** true เมื่อไฟล์ที่บันทึกไว้อยู่ที่เดียวกับที่จะ publish จึงเขียนทับได้ ถ้าอยู่คนละที่ห้ามทับไฟล์อื่นที่บังเอิญชื่อซ้ำ */
export const isSavedAt = (saved: string | null | undefined, directory: string, name: string): boolean => !!saved && matches(saved, directory, name)

export const publicationSharePath = (saved: string | null): string | null => {
  if (!saved) return null
  try {
    return location(saved, path.win32.basename(saved)).unc
  } catch {
    return null
  }
}

export const hasPmMount = (mounts: string, mount: string, share: string): boolean =>
  mounts.split('\n').some((line) => {
    const [source, target, type, options] = line.split(' ')
    return target === mount && type === 'cifs' && source.toLowerCase() === share.replace(/\\/g, '/').toLowerCase() && options?.split(',').includes('rw')
  })

const requireDirectory = async (folder: string) => {
  const info = await lstat(folder)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected a real PDF directory at ' + folder)
}

// publish = ที่จะเขียนไฟล์ครั้งถัดไป, restore = เขียนไฟล์เดิมคืนที่เดิม, delete = หาไฟล์เดิมเพื่อลบ
export const publicationDirectory = async (saved: string | null | undefined, name: string, action: 'publish' | 'delete' | 'restore' = 'publish'): Promise<string> => {
  const { directory, pm, extraParts } = location(saved, name, action === 'publish' ? 'next' : 'saved')
  if (!pm) {
    if (process.platform === 'win32' && directory.startsWith('/')) throw new Error('Use the Linux API for this output folder')
    return directory
  }
  if (process.platform === 'linux' && !hasPmMount(await readFile('/proc/self/mounts', 'utf8'), pm.mount, pm.share))
    throw new Error('The configured PM share is not mounted read/write. Check the CIFS mount.')
  if (process.platform === 'win32' && pm.output.startsWith('/')) throw new Error('Use the Linux API for this PM mount')
  let parent = pm.output
  await requireDirectory(parent)
  for (const part of pm.parts) {
    parent = path.join(parent, part)
    await requireDirectory(parent)
  }
  // Create only the workflow folder and the year. A missing PM parent must never become a local output tree.
  for (const part of extraParts) {
    parent = path.join(parent, part)
    if (action !== 'delete')
      await mkdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    await requireDirectory(parent)
  }
  if (action !== 'delete') {
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  await requireDirectory(directory)
  return directory
}

export class PublicationStorageError extends Error {
  readonly code: string

  constructor(
    readonly directory: string,
    operation: string,
    cause: unknown
  ) {
    const code = (cause as NodeJS.ErrnoException)?.code || 'UNKNOWN'
    const network = directory.startsWith('\\\\')
    const help =
      code === 'ENOENT'
        ? 'The output folder does not exist. Check the share mount and output settings.'
        : code === 'EACCES' || code === 'EPERM'
          ? 'The API account needs permission to create, rename and delete files in this folder.'
          : network
            ? 'Open the share in Windows File Explorer and sign in with an account that has write permission.'
            : 'Check the output folder and permissions of the account running the API.'
    super(`Could not ${operation} in PDF output folder (${code}): ${directory}. ${help}`, { cause })
    this.code = code
  }
}

const probeReadRetryDelaysMs = [250, 500, 1000]

const readRenamedProbe = async (filePath: string): Promise<string> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readFile(filePath, 'utf8')
    } catch (error) {
      const fsError = error as NodeJS.ErrnoException | null | undefined
      const retryDelay = probeReadRetryDelaysMs[attempt]
      if (fsError?.code !== 'EPERM' || fsError.syscall !== 'open' || retryDelay === undefined) throw error
      await delay(retryDelay)
    }
  }
}

// Use a unique probe to test the same operations that publication requires.
// Never create a missing network folder or change an existing document.
export const checkOutputDirectory = async (directory: string): Promise<void> => {
  const token = randomUUID()
  const temporary = path.join(directory, `.merge-pdf-check-${token}.tmp`)
  const renamed = path.join(directory, `.merge-pdf-check-${token}.verified`)
  let ownedPath: string | undefined
  let step = 'validate-path'
  try {
    if (!path.isAbsolute(directory)) throw Object.assign(new Error('Use an absolute output path'), { code: 'INVALID_PATH' })
    step = 'stat-directory'
    if (!(await stat(directory)).isDirectory()) throw Object.assign(new Error('Output must be a directory'), { code: 'ENOTDIR' })
    step = 'write-probe'
    await writeFile(temporary, token, { flag: 'wx' })
    ownedPath = temporary
    step = 'rename-probe'
    await rename(temporary, renamed)
    ownedPath = renamed
    step = 'read-probe'
    const contents = await readRenamedProbe(renamed)
    step = 'verify-probe'
    if (contents !== token) throw Object.assign(new Error('Output verification failed'), { code: 'EIO' })
    step = 'unlink-probe'
    await unlink(renamed)
    ownedPath = undefined
  } catch (error) {
    const storageError = new PublicationStorageError(directory, 'verify file access', error)
    const fsError = error as (NodeJS.ErrnoException & { dest?: string }) | null | undefined
    console.error('Merge PDF output check failed:', {
      directory,
      step,
      code: storageError.code,
      syscall: fsError?.syscall,
      path: fsError?.path,
      dest: fsError?.dest,
    })
    throw storageError
  } finally {
    if (ownedPath) await unlink(ownedPath).catch(() => undefined)
  }
}

const hash = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest()

export const publishPdf = async (directory: string, fileName: string, bytes: Buffer, overwrite = true): Promise<string> => {
  const finalPath = path.join(directory, fileName)
  const temporary = `${finalPath}.${randomUUID()}.tmp`
  let created = false
  let step = 'check-destination'
  try {
    if (!overwrite) {
      const existing = await readFile(finalPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (existing) {
        if (hash(existing).equals(hash(bytes))) return finalPath
        throw Object.assign(new Error('An unrelated file already exists at this path'), { code: 'EEXIST' })
      }
    }
    step = 'write-pdf-temp'
    await writeFile(temporary, bytes, { flag: 'wx' })
    created = true
    step = 'rename-pdf-temp'
    await rename(temporary, finalPath)
    created = false
    return finalPath
  } catch (error) {
    const existing = await readFile(finalPath).catch(() => null)
    if (existing && hash(existing).equals(hash(bytes))) return finalPath
    const storageError = new PublicationStorageError(directory, 'save merged PDF', error)
    const fsError = error as (NodeJS.ErrnoException & { dest?: string }) | null | undefined
    console.error('Merge PDF publish file failed:', {
      fileName,
      directory,
      step,
      code: storageError.code,
      syscall: fsError?.syscall,
      path: fsError?.path,
      dest: fsError?.dest,
      temporaryPath: temporary,
      finalPath,
    })
    throw storageError
  } finally {
    if (created) await unlink(temporary).catch(() => undefined)
  }
}
