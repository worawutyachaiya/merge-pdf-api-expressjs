import { z } from 'zod'
import { USER_TEAMS } from '@src/_workspace/types/user-teams/UserTeam'

const employeeCode = z.string().trim().min(1).max(30)

export const userTeamSaveFields = z.object({
  teams: z.array(z.object({ employeeCode, team: z.enum(USER_TEAMS).nullable() })).max(500),
})

export const userTeamOfFields = z.object({ employeeCode })
