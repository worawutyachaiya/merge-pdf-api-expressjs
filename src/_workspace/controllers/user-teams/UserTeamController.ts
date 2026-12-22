import type { Request, Response } from 'express'
import { z } from 'zod'
import type { ResponseI } from '@src/types/ResponseI'
import { AuditActorError, withAuditActor } from '@src/_workspace/services/merge-pdf/AuditActor'
import { UserTeamModel } from '@src/_workspace/models/user-teams/UserTeamModel'
import { UserTeamConfigurationError, UserTeamInputError } from '@src/_workspace/services/user-teams/UserTeamService'
import { userTeamOfFields, userTeamSaveFields } from '@src/_workspace/routes/user-teams/UserTeamValidation'

type Handler = (req: Request) => Promise<unknown>
const handle =
  (method: string, handler: Handler, mutation = false) =>
  async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const result = mutation ? await withAuditActor(req.body?.UPDATE_BY, () => handler(req)) : await handler(req)
      const rows = Array.isArray(result) ? result : [result]
      res.json({ Status: true, Message: 'Success', ResultOnDb: rows, MethodOnDb: method, TotalCountOnDb: rows.length } satisfies ResponseI)
    } catch (error) {
      const inputError = error instanceof z.ZodError || error instanceof UserTeamInputError
      const status = error instanceof AuditActorError ? error.statusCode : inputError ? 400 : 503
      const message = inputError || error instanceof AuditActorError || error instanceof UserTeamConfigurationError ? error.message : 'Unable to load or save user teams.'
      if (!inputError && !(error instanceof AuditActorError)) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CONFIGURATION_ERROR'
        console.error('User team operation failed:', method, code)
      }
      res.status(status).json({ Status: false, Message: message, ResultOnDb: [], MethodOnDb: method, TotalCountOnDb: 0 })
    }
  }

export const UserTeamController = {
  members: handle('Get user teams', () => UserTeamModel.members()),
  save: handle('Save user teams', async (req) => UserTeamModel.save(userTeamSaveFields.parse(req.body)), true),
  // ใช้ตอนเข้าหน้าแรกหลัง login เท่านั้น อ่านอย่างเดียว
  teamOf: handle('Get my team', async (req) => UserTeamModel.teamOf(userTeamOfFields.parse(req.body ?? {}))),
}
