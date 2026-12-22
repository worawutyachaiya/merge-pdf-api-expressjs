import { UserTeamService } from '@src/_workspace/services/user-teams/UserTeamService'
import type { UserTeam } from '@src/_workspace/types/user-teams/UserTeam'

export const UserTeamModel = {
  members: async () => UserTeamService.members(),
  save: async (dataItem: { teams: { employeeCode: string; team: UserTeam | null }[] }) => UserTeamService.save(dataItem.teams),
  teamOf: async (dataItem: { employeeCode: string }) => UserTeamService.teamOf(dataItem.employeeCode),
}
