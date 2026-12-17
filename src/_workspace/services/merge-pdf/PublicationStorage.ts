import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { annualCodeLetter, isExportDocument, isExportFamily, isGeneralDocument } from './DocumentWorkflow'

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

// Resolve saved files only against the old flat directory or this workflow's exact year.
// Existing test publications never grant permission to overwrite a production file.
const location = (saved: string | null | undefined, name: string) => {
  if (isGeneralDocument() || !validName(name)) throw new Error('Invalid publication filename or workflow')
  const pm = pmSettings()
  const old = process.env.MERGE_PDF_OUTPUT_DIR?.trim()
  const linux = process.env.MERGE_PDF_LINUX_MOUNT_DIR?.trim()
  const windows = process.env.MERGE_PDF_WINDOWS_SHARE_DIR?.trim()
  const legacy = saved && [old, linux, windows].some((root) => matches(saved, root, name))
  if (!pm || legacy) {
    const directory = process.platform === 'linux' && old === windows && linux ? linux : old
    if (!directory || !path.isAbsolute(directory) || (saved && !legacy)) throw new Error('Missing or unrecognized legacy PDF output directory')
    return { directory, unc: windows ? path.win32.join(windows, name) : saved?.startsWith('\\\\') ? saved : null, pm: null }
  }
  const prefix = isExportDocument() ? 'E' : annualCodeLetter()
  const code = /^(I|ED|E|D)(\d{2})-\d+(?:_.*)?\.pdf$/i.exec(name)
  if (!code || code[1].toUpperCase() !== prefix) throw new Error('Invalid PDF document year or workflow')
  const yearFolder = `20${code[2]}${process.env.NODE_ENV === 'uat' ? '-test' : ''}`
  const linuxDirectory = (pm.mount.startsWith('/') ? path.posix : path.win32).join(pm.mount, ...pm.parts, yearFolder)
  const uncDirectory = path.win32.join(pm.share, ...pm.parts, yearFolder)
  const directory = pm.output === pm.mount ? linuxDirectory : uncDirectory
  if (saved && !matches(saved, linuxDirectory, name) && !matches(saved, uncDirectory, name))
    throw new Error('The saved PDF path is outside its configured environment, workflow and year')
  return { directory, unc: path.win32.join(uncDirectory, name), pm }
}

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

export const publicationDirectory = async (saved: string | null | undefined, name: string, action: 'publish' | 'delete' = 'publish'): Promise<string> => {
  const { directory, pm } = location(saved, name)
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
  // Create only the year. A missing PM parent must never become a local output tree.
  if (action === 'publish') {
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
