// Manually entered document numbers do not have to contain a calendar month.
export const isImportCode = (code: string): boolean => /^I\d{2}-\d{4,}$/.test(code)

export class FileSequenceInactiveError extends Error {}
export class ImportCodeExistsError extends Error {}
export class FileSequenceExhaustedError extends Error {}

// NEXT_VALUE is stored as an unsigned INT and must have room for the following number.
export const MAX_IMPORT_NUMBER = 4_294_967_294

export const formatImportCode = (prefix: string, number: number): string =>
  `${prefix}${String(number).padStart(2, '0')}`

export const parseManualImportCode = (input: string) => {
  const code = input.trim().toUpperCase()
  if (!/^I\d{2}-\d{4,12}$/.test(code)) return null
  const number = Number(code.slice(6))
  if (number > MAX_IMPORT_NUMBER) return null
  const prefix = code.slice(0, 6)
  return { prefix, number, code: formatImportCode(prefix, number) }
}

export const getImportPrefix = (date = new Date()): string => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok',
    year: '2-digit',
    month: '2-digit',
  }).formatToParts(date)
  return `I${parts.find((part) => part.type === 'year')!.value}-${parts.find((part) => part.type === 'month')!.value}`
}

export const prefixForMonth = (month?: string): string => month ? `I${month.slice(2, 4)}-${month.slice(5, 7)}` : getImportPrefix()
