import { Session } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { buildSessionHeader, checkSessionLog, type SessionId } from '@deepseek-ai/dsh-session'
import { Context } from '@deepseek-ai/cordis'
import {
  requestHeaderStateDefinition,
  requestContextStateDefinition,
} from '@deepseek-ai/dsh-session-store/src/request-header.ts'
import { toolHistoryStateDefinition } from '@deepseek-ai/dsh-session-store/src/tool-history.ts'
class Detached extends SessionDataService {
  async createData(): Promise<never> {
    throw Error('Detached replay')
  }
  async open(): Promise<never> {
    throw Error('Detached replay')
  }
}
export function detached(
  id: SessionId,
  header?: Parameters<typeof checkSessionLog>[1],
  events?: Parameters<typeof checkSessionLog>[2],
  cut?: Parameters<typeof checkSessionLog>[3],
) {
  const log = checkSessionLog(id, header ?? buildSessionHeader(id), events, cut, 'detached')
  const data = new Detached(new Context())
  data.register(requestHeaderStateDefinition)
  data.register(requestContextStateDefinition)
  data.register(toolHistoryStateDefinition)
  return Session.fromData(new ArraySessionData(log, data), { mode: header ? 'restore' : 'create' })
}
