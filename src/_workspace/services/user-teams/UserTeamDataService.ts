import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { UserTeamSQL } from '@src/_workspace/sql/user-teams/UserTeamSQL'
import type { SectionPersonRow, UserTeam, UserTeamRow } from '@src/_workspace/types/user-teams/UserTeam'

export const UserTeamDataService = {
  sectionPeople: (section: string) => MySQLExecute.queryParams<SectionPersonRow[]>(UserTeamSQL.sectionPeople(), [section], 'PERSON'),
  teams: async (conn?: PoolConnection) => {
    const sql = UserTeamSQL.teams()
    return conn ? (await conn.query<UserTeamRow[]>(sql))[0] : MySQLExecute.queryParams<UserTeamRow[]>(sql)
  },
  teamOf: async (employeeCode: string) => (await MySQLExecute.queryParams<UserTeamRow[]>(UserTeamSQL.teamOf(), [employeeCode]))[0],
  replaceTeams: (teams: readonly { employeeCode: string; team: UserTeam }[], actor: string) =>
    MySQLExecute.withTransaction(async (conn) => {
      await conn.execute(UserTeamSQL.retireTeams(), [actor])
      for (const { employeeCode, team } of teams) await conn.execute(UserTeamSQL.insertTeam(), [employeeCode, team, actor, actor, employeeCode])
    }),
}
