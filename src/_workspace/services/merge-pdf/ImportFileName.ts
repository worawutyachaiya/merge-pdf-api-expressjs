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
