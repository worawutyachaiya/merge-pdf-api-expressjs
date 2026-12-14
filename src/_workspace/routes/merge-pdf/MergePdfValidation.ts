import { z } from 'zod'

export const id = z.coerce.number().int().positive().safe()

export const version = z.number().int().positive()
export const categoryIdField = z.coerce.number().int().min(1).max(255)

export const previewRotation = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional()

// Import codes run per year. `month` is accepted from earlier clients; only its year is used.
const documentYear = z.string().regex(/^20\d{2}$/)
const documentMonth = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
export const documentYearFields = z.object({ year: documentYear.optional(), month: documentMonth.optional() })
export const documentYearOf = (fields: { year?: string; month?: string }): string | undefined => fields.year ?? fields.month?.slice(0, 4)

export const jobFields = documentYearFields.extend({
  title: z.string().trim().max(255).default(''),
  reference: z.string().trim().max(100).nullable(),
})

export const editFields = jobFields.extend({ rowVersion: version })
export const createFields = jobFields.extend({ jobCode: z.string().trim().max(16).optional() })

export const versionFields = z.object({ rowVersion: version })
export const hawbFields = versionFields.extend({ hawb: z.string().max(1000).nullable() })
// Free text; blank or null returns to the number read from the PDF.
export const declarationNoFields = versionFields.extend({
  declarationNo: z.string().max(255)
    .refine(value => !Array.from(value).some(character => character.charCodeAt(0) < 32), 'Invalid text')
    .nullable(),
})
const exportMetadataText = z.string().trim().min(1).max(255)
  .refine(value => !Array.from(value).some(character => character.charCodeAt(0) < 32), 'Invalid text')
export const exportRecordEditFields = versionFields.extend({
  hawb: exportMetadataText.nullable().optional(),
  invoices: z.array(exportMetadataText.refine(value => !value.includes(','), 'Invalid invoice number')).min(1).max(1000).nullable().optional(),
  resetInvoices: z.boolean().default(false),
}).refine(fields => fields.hawb !== undefined || fields.invoices !== undefined, 'Select a field to update')

export const completeFields = versionFields.extend({ fields: jobFields.optional() })

export const reorderFields = versionFields.extend({ pageIds: z.array(id).max(500) })

export const batchFields = versionFields.extend({
  pageIds: z
    .array(id)
    .min(1)
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate page IDs'),
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('category'), categoryId: categoryIdField }),
    z.object({ kind: z.literal('rotate'), delta: z.union([z.literal(90), z.literal(270)]) }),
    z.object({ kind: z.literal('remove') }),
  ]),
})

export const uploadFields = z.object({
  rowVersion: z.coerce.number().int().positive(),
  categoryId: categoryIdField,
  description: z.string().trim().max(1000).nullable().optional(),
  entryStatusCode: z
    .string()
    .regex(/^\d{2}$/)
    .optional(),
})

export const combinedUploadFields = z.object({ rowVersion: z.coerce.number().int().positive(), description: z.string().trim().max(1000).nullable().optional() })

export const pageCategoryFields = versionFields.extend({ categoryId: categoryIdField })

export const pageRotationFields = versionFields.extend({ delta: z.union([z.literal(90), z.literal(270)]) })

export const entryStatusFields = versionFields.extend({
  statusCode: z
    .string()
    .regex(/^\d{2}$/)
    .nullable(),
})
