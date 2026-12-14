// Import codes run per year, like Export indexes: I26-0001, I26-0002, ...
// Earlier monthly codes (I26-1201 = December, number 01) keep the same shape and stay valid.
export const isImportCode = (code: string): boolean => /^I\d{2}-\d{4,}$/.test(code)

export class FileSequenceInactiveError extends Error {}

export const getImportPrefix = (date = new Date()): string => {
  const year = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: '2-digit' }).format(date)
  return `I${year}-`
}

export const prefixForYear = (year?: string): string => (year ? `I${year.slice(2, 4)}-` : getImportPrefix())

export const formatImportCode = (prefix: string, value: number): string => `${prefix}${String(value).padStart(4, '0')}`
