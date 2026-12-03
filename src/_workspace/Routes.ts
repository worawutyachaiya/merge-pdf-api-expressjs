import { Router } from 'express'

import mergePdfRoutes, { createMergePdfRouter } from './routes/merge-pdf/MergePdfRoutes'
import emailSettingsRoutes from './routes/email-settings/EmailSettingsRoutes'
import settingsRoutes from './routes/settings/SettingsRoutes'
import { withDocumentWorkflow } from './services/merge-pdf/DocumentWorkflow'

const Routers = Router()

Routers.use('/settings', settingsRoutes)

Routers.use('/email-settings', emailSettingsRoutes)
Routers.use('/merge-pdf', mergePdfRoutes)
Routers.use('/general-documents', createMergePdfRouter('GENERAL'))
Routers.use('/export-control/settings', (_req, _res, next) => withDocumentWorkflow('EXPORT', next), settingsRoutes)
Routers.use('/export-control/combination', createMergePdfRouter('EXPORT'))

export default Routers
