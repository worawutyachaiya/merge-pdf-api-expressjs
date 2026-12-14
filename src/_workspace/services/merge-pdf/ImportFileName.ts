import { annualCodeLetter } from './DocumentWorkflow'

// Annual running codes, one counter per prefix and year:
// Import I26-0001, Export Document ED26-0001, Export Domestics D26-0001.
// Earlier monthly Import codes (I26-1201 = December, number 01) keep the same shape and stay valid.
// The letter comes from the request's workflow unless given.
export const isImportCode = (code: string, letter = annualCodeLetter()): boolean => new RegExp(`^${letter}\\d{2}-\\d{4,}$`).test(code)

export class FileSequenceInactiveError extends Error {}

export const getImportPrefix = (date = new Date()): string => {
  const year = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: '2-digit' }).format(date)
  return `${annualCodeLetter()}${year}-`
}

export const prefixForYear = (year?: string): string => (year ? `${annualCodeLetter()}${year.slice(2, 4)}-` : getImportPrefix())

export const formatImportCode = (prefix: string, value: number): string => `${prefix}${String(value).padStart(4, '0')}`

// Temporary manual Import numbering (temp/manual-import-document-number only).
export class ImportCodeExistsError extends Error {}

// NEXT_VALUE is stored as an unsigned INT and must have room for the following number.
export const MAX_IMPORT_NUMBER = 4_294_967_294

// Accepts IYY-NNNN, or only the number for the chosen year's prefix (5 → I26-0005).
export const parseManualImportCode = (input: string, yearPrefix: string) => {
  const text = input.trim().toUpperCase()
  const match = /^(I\d{2}-)(\d{1,10})$/.exec(/^\d+$/.test(text) ? `${yearPrefix}${text}` : text)
  if (!match) return null
  const number = Number(match[2])
  if (number < 1 || number > MAX_IMPORT_NUMBER) return null
  return { prefix: match[1], number, code: formatImportCode(match[1], number) }
}
