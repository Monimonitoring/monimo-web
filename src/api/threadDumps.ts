// 스레드 덤프 (api-spec 1번 요청 · 34번 목록 · 46번 본문). 요청은 ADMIN, 보기는 VIEWER+
// 요청 한 번에 여러 장(묶음)을 뜬다. 요청은 동기다 — API server 가 Collector 전체에 물어(팬아웃, 49번) 그 파드를 든 Collector 가
// 묶음을 떠 올 때까지 기다린다 (기본 3장 · 3초 간격, 약 7~13초)
import { api, type Page } from './client'

/** 목록 한 줄 = 묶음 하나. dump_uuid · thread_count 는 첫 장 값 */
export type ThreadDumpMeta = {
  batch_uuid: string
  dump_uuid: string
  agent_key: string
  service_name: string
  /** 요청한 사람 메일. 자동 덤프는 detector */
  requested_by: string
  requested_at: string
  /** 요청한 장 수. dump_count 가 이보다 작으면 중간 장에서 실패한 묶음이다 */
  requested_count: number
  /** 장 사이 간격. 묶음 이전 덤프는 0 */
  interval_ms: number
  dump_count: number
  thread_count: number
  /** 자동 덤프를 부른 경보 사건. 경보 내용은 getAlertEvent 로 읽는다. 사람이 뜬 덤프는 null */
  alert_event_uuid: string | null
  /** 그 경보의 지표 (CPU · HEAP · GC_TIME). 사람이 뜬 덤프는 null */
  alert_kind: string | null
}

/** 묶음의 한 장. taken_at 은 Extension 이 실제로 뜬 시각 */
export type ThreadDumpItem = {
  dump_uuid: string
  seq: number
  taken_at: string
  thread_count: number
  /** jstack 형식 본문 전체 */
  dump: string
}

/** 묶음 하나 — 메타 + 장 전부(seq 순). 맨 위 dump 는 첫 장 본문 */
export type ThreadDump = ThreadDumpMeta & { agent_uuid: string | null; dump: string; dumps: ThreadDumpItem[] }

export type ThreadDumpsQuery = { serviceName?: string | null; agentKey?: string | null; from?: string; to?: string; cursor?: string | null; limit?: number }

export function listThreadDumps(q: ThreadDumpsQuery = {}, signal?: AbortSignal): Promise<Page<ThreadDumpMeta>> {
  return api.getPage<ThreadDumpMeta>('/thread-dumps', {
    query: { service_name: q.serviceName, agent_key: q.agentKey, from: q.from, to: q.to, cursor: q.cursor, limit: q.limit },
    signal,
  })
}

/** uuid 는 batch_uuid. 한 장의 dump_uuid 를 줘도 그 장의 묶음을 준다 */
export function getThreadDump(uuid: string, signal?: AbortSignal): Promise<ThreadDump> {
  return api.get<ThreadDump>(`/thread-dumps/${encodeURIComponent(uuid)}`, { signal })
}

/**
 * 지금 이 파드의 덤프 묶음을 뜬다. 장 수 · 간격은 서버 기본값(3장 · 3초)을 쓴다.
 * 그 파드를 든 Collector 가 없으면 503 AGENT_NOT_REACHABLE, 시간 안에 안 오면 503 THREAD_DUMP_TIMEOUT,
 * 같은 파드의 묶음이 도는 중이면 409 THREAD_DUMP_IN_PROGRESS,
 * 같은 파드에 60초 안의 덤프(사람 · 자동)가 있으면 429 TOO_MANY_REQUESTS — 몇 초 뒤에 다시인지는 message 에
 */
export function requestThreadDump(agentUuid: string, signal?: AbortSignal): Promise<ThreadDump> {
  return api.post(`/agents/${encodeURIComponent(agentUuid)}/thread-dumps`, {}, { signal })
}
