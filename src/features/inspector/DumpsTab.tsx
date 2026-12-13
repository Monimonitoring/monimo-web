import { useEffect, useMemo, useRef, useState } from 'react'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ApiError, getAlertEvent, getThreadDump, listAgents, listThreadDumps, type ThreadDumpMeta } from '@/api'
import { Link } from 'react-router'
import { useAuth } from '@/auth'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  formatTime,
  IconCopy,
  Input,
  Segmented,
  Select,
  shortId,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  type Tone,
} from '@/design-system'
import { useServiceName } from '@/stores'
import {
  batchFacts,
  blockedSummary,
  groupByStack,
  lockOwners,
  parseDeadlocks,
  parseDump,
  sortThreads,
  stateCounts,
  THREAD_STATES,
  type DumpSort,
  type DumpSortCol,
  type DumpThread,
  type StackGroup,
  type BatchFact,
  type ThreadState,
} from './dumpParse'
import type { DumpPeriod } from './useInspectorParams'

// 93d 는 보관 기간(TTL) 그대로라 기간 필터 없이 전체를 받는다 — backend 범위 상한이 7일(422 TIME_RANGE_TOO_WIDE)
const PERIOD_MS: Record<DumpPeriod, number | null> = { '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000, '93d': null }
const LIMIT = 30

const threadTone = (s: string): Tone => (s === 'RUNNABLE' ? 'ok' : s === 'BLOCKED' ? 'crit' : s === 'TIMED_WAITING' ? 'warn' : 'muted')
const stamp = (iso: string) => `${new Date(iso).toLocaleDateString('sv-SE')} ${formatTime(iso).slice(0, 8)}`

/** 자동 덤프를 부른 경보 지표 → 목록 · 머리에 쓰는 이름. 모르는 값은 그대로 */
const ALERT_KIND: Record<string, string> = { CPU: 'CPU 경보', HEAP: '힙 경보', GC_TIME: 'GC 경보' }
/** 경보 관측값 · 기준의 단위와 비교 기호. 자동 덤프를 부르는 지표 셋만 */
const ALERT_UNIT: Record<string, string> = { CPU: '%', HEAP: '%', GC_TIME: 'ms' }
const OPERATOR: Record<string, string> = { GT: '>', GTE: '≥', LT: '<', LTE: '≤' }
const num = (v: number | null) => (v == null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: 1 }))

/** 목록에서 「누가 떴나」 자리 — 자동 덤프는 부른 경보 지표, 사람이 뜬 덤프는 메일 */
const requester = (d: Pick<ThreadDumpMeta, 'requested_by' | 'alert_kind'>) => (d.alert_kind ? (ALERT_KIND[d.alert_kind] ?? d.alert_kind) : d.requested_by)

/** 묶음 크기 한 줄 — 「3장 · 3초」, 덜 온 묶음은 「3장 중 2장」, 묶음 이전 덤프는 「1장」 */
function batchLabel(d: Pick<ThreadDumpMeta, 'requested_count' | 'dump_count' | 'interval_ms'>): string {
  if (d.dump_count < d.requested_count) return `${d.requested_count}장 중 ${d.dump_count}장`
  return d.dump_count > 1 ? `${d.dump_count}장 · ${d.interval_ms / 1000}초` : '1장'
}

type Props = {
  dumpId: string | null
  /** 묶음에서 보는 장 (주소 dview) — 1~5. null 이면 첫 장 */
  view: string | null
  onView: (v: string | null) => void
  dumpAgent: string | null
  period: DumpPeriod
  /** 스레드 표 정렬 (주소 dsort). null 이면 덤프 순서 */
  sort: DumpSort | null
  onOpen: (id: string) => void
  onAgent: (key: string | null) => void
  onPeriod: (p: DumpPeriod) => void
  onSort: (s: DumpSort | null) => void
  /** 「다시 요청」 — 같은 파드로 요청 모달을 연다 */
  onRequest: (agent: { agent_uuid: string; agent_key: string }) => void
}

/** 스레드 덤프 탭 (S05) — 왼쪽 덤프 묶음 목록, 오른쪽 고른 묶음의 비교 또는 한 장의 스레드 표 · 스택 */
export function DumpsTab({ dumpId, view, onView, dumpAgent, period, sort, onOpen, onAgent, onPeriod, onSort, onRequest }: Props) {
  const serviceName = useServiceName()
  // from · to 는 쌍으로만 받는다(하나만 보내면 400). 끝을 조회 시각으로 매번 새로 찍어 탭을 연 뒤 뜬 덤프도 다시 받으면 들어온다
  const range = () => {
    const ms = PERIOD_MS[period]
    if (ms === null) return {}
    const to = Date.now()
    return { from: new Date(to - ms).toISOString(), to: new Date(to).toISOString() }
  }

  const agents = useQuery({ queryKey: ['agents', serviceName], queryFn: ({ signal }) => listAgents({ serviceName, limit: 500 }, signal) })
  const list = useInfiniteQuery({
    queryKey: ['thread-dumps', serviceName, dumpAgent, period],
    queryFn: ({ pageParam, signal }) => listThreadDumps({ serviceName, agentKey: dumpAgent, ...range(), cursor: pageParam, limit: LIMIT }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  })
  const rows = list.data?.pages.flatMap((p) => p.items) ?? []
  // 주소의 uuid 는 묶음 uuid 다. 묶음 이전 링크는 한 장 uuid 라 그것도 고른 것으로 본다
  const selected = dumpId ?? rows[0]?.batch_uuid ?? null
  const isSelected = (d: ThreadDumpMeta) => d.batch_uuid === selected || d.dump_uuid === selected

  return (
    <div className="in-dumps">
      <Card className="in-dump-list">
        <header className="in-pods__head">
          <h2 className="text-section-15">덤프 목록</h2>
          <span className="text-caption-12 in-muted">{list.data ? `${rows.length}${list.hasNextPage ? '+' : ''}건` : ''}</span>
        </header>
        <span className="text-mono-11 in-muted">GET /thread-dumps</span>
        <div className="in-dump-list__filters">
          <label className="text-caption-12-medium" htmlFor="in-dump-agent">
            agent_key
          </label>
          <Select id="in-dump-agent" value={dumpAgent ?? ''} onChange={(e) => onAgent(e.target.value || null)}>
            <option value="">전체</option>
            {agents.data?.items.map((a) => (
              <option key={a.agent_uuid} value={a.agent_key}>
                {a.agent_key}
              </option>
            ))}
            {/* 서비스를 바꿔 목록에 없는 파드가 주소에 남아 있어도 고른 값이 보이게 */}
            {dumpAgent && agents.data && !agents.data.items.some((a) => a.agent_key === dumpAgent) ? <option value={dumpAgent}>{dumpAgent}</option> : null}
          </Select>
          <span className="text-caption-12-medium">기간</span>
          <Segmented<DumpPeriod>
            aria-label="덤프 기간"
            value={period}
            onChange={onPeriod}
            options={[
              { value: '24h', label: '24시간' },
              { value: '7d', label: '7일' },
              { value: '93d', label: '93일' },
            ]}
          />
        </div>
        {list.isError && !list.data ? (
          <p className="in-empty text-body-13" role="alert">덤프 목록을 불러오지 못했습니다.</p>
        ) : !list.data ? (
          <p className="in-empty text-body-13" role="status">불러오는 중…</p>
        ) : rows.length === 0 ? (
          <p className="in-empty text-body-13" role="status">이 기간에 찍은 덤프가 없습니다. 메트릭 탭의 「스레드 덤프 요청」으로 뜰 수 있습니다.</p>
        ) : (
          <ul className="in-dump-list__items" aria-label="덤프">
            {rows.map((d) => (
              <li key={d.batch_uuid}>
                <button
                  type="button"
                  className={isSelected(d) ? 'in-dump-item is-selected' : 'in-dump-item'}
                  aria-current={isSelected(d) ? 'true' : undefined}
                  onClick={() => onOpen(d.batch_uuid)}
                >
                  <span className="in-dump-item__text">
                    <span className="text-mono-12-strong">{stamp(d.requested_at)}</span>
                    <span className="text-mono-11">{d.agent_key}</span>
                    <span className="text-caption-12 in-muted">
                      {requester(d)} · <span className={d.dump_count < d.requested_count ? 'in-warn' : undefined}>{batchLabel(d)}</span>
                    </span>
                  </span>
                  <span className="text-section-15 in-mono" title="thread_count">{d.thread_count}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <footer className="in-dump-list__foot">
          <span className="text-caption-12 in-muted">보관: 3일 디스크 · 그 뒤 S3 90일 (합계 93일)</span>
          {list.hasNextPage ? (
            <Button onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
              {list.isFetchingNextPage ? '불러오는 중…' : '더 보기'}
            </Button>
          ) : null}
        </footer>
      </Card>

      <div className="in-dump-main">
        {selected ? (
          <DumpViewer key={selected} dumpId={selected} view={view} onView={onView} agents={agents.data?.items} sort={sort} onSort={onSort} onRequest={onRequest} />
        ) : (
          <Card>
            <p className="in-empty text-body-13" role="status">왼쪽에서 덤프를 고르세요.</p>
          </Card>
        )}
      </div>
    </div>
  )
}

/** 「복사됨」 표시를 2초 보여 준다. 다시 누르면 2초를 새로 세고, 사라질 때 타이머를 정리한다 */
function useCopied() {
  const [copied, setCopied] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = (key: string, text: string) =>
    navigator.clipboard.writeText(text).then(
      () => {
        clearTimeout(timer.current)
        setCopied(key)
        timer.current = setTimeout(() => setCopied(null), 2000)
      },
      () => setCopied(null),
    )
  return { copied, copy }
}

type ViewerProps = {
  dumpId: string
  view: string | null
  onView: Props['onView']
  agents: { agent_uuid: string; agent_key: string; status: string }[] | undefined
  sort: DumpSort | null
  onSort: Props['onSort']
  onRequest: Props['onRequest']
}

function DumpViewer({ dumpId, view, onView, agents, sort, onSort, onRequest }: ViewerProps) {
  const { isAdmin } = useAuth()
  const q = useQuery({ queryKey: ['thread-dump', dumpId], queryFn: ({ signal }) => getThreadDump(dumpId, signal), staleTime: Infinity })
  const { copied, copy } = useCopied()
  const d = q.data
  // 장 사이 사실 (구간 CPU · 자리). 두 장 이상일 때만
  const facts = useMemo(
    () => (d && d.dumps.length > 1 ? batchFacts(d.dumps.map((x) => ({ threads: parseDump(x.dump), takenAtMs: Date.parse(x.taken_at) }))) : null),
    [d],
  )

  if (!d) {
    const code = q.error instanceof ApiError ? q.error.code : ''
    return (
      <Card>
        <p className="in-empty text-body-13" role={q.isError ? 'alert' : 'status'}>
          {q.isError ? (code === 'NOT_FOUND' ? '덤프를 찾을 수 없습니다. 보관 기간(93일)이 지났을 수 있습니다.' : `덤프를 불러오지 못했습니다. ${code ? `(${code})` : ''}`) : '불러오는 중…'}
        </p>
      </Card>
    )
  }

  const agent = agents?.find((a) => a.agent_key === d.agent_key)
  const sheets = d.dumps.length ? d.dumps : [{ dump_uuid: d.dump_uuid, seq: 1, taken_at: d.requested_at, thread_count: d.thread_count, dump: d.dump }]
  const sheet = sheets.find((x) => String(x.seq) === view) ?? sheets[0]
  const views = sheets.map((x) => ({ value: String(x.seq), label: `${x.seq}장 ${formatTime(x.taken_at).slice(0, 8)}` }))
  return (
    <>
      <Card className="in-dump-head">
        <div className="in-dump-head__top">
          <span className="text-caption-12-medium in-muted">batch_uuid</span>
          <span className="text-mono-12-strong" title={d.batch_uuid}>
            {shortId(d.batch_uuid)}
          </span>
          <button type="button" className="in-remove" aria-label="batch_uuid 복사" title="batch_uuid 복사" onClick={() => copy('uuid', d.batch_uuid)}>
            <IconCopy size={14} />
          </button>
          {copied === 'uuid' ? <span className="text-caption-12 in-ok" role="status">복사됨</span> : null}
          <span className="text-mono-11 in-muted">GET /thread-dumps/{'{uuid}'}</span>
          <span className="in-dump-head__actions">
            {isAdmin ? (
              <Button
                variant="primary"
                disabled={!agent || agent.status !== 'UP'}
                title={!agent ? '상단바 서비스에 이 파드가 없습니다' : agent.status !== 'UP' ? `파드가 ${agent.status} 상태라 덤프를 뜰 수 없습니다` : '같은 파드로 다시 뜨기'}
                onClick={() => agent && onRequest(agent)}
              >
                다시 요청
              </Button>
            ) : null}
            <Button onClick={() => copy('all', sheet.dump)}>{copied === 'all' ? '복사됨' : sheets.length > 1 ? '이 장 텍스트 복사' : '전체 텍스트 복사'}</Button>
          </span>
        </div>
        <dl className="in-head__fields">
          {(
            [
              ['agent_key', d.agent_key],
              ['service_name', d.service_name],
              ['requested_by', d.requested_by],
              ['requested_at', stamp(d.requested_at)],
              ['묶음', batchLabel(d)],
              ['thread_count', String(sheet.thread_count)],
            ] as const
          ).map(([k, v]) => (
            <div key={k}>
              <dt className="text-caption-12-medium">{k}</dt>
              <dd className="text-mono-12">{v}</dd>
            </div>
          ))}
        </dl>
        {d.alert_event_uuid ? <AlertLine uuid={d.alert_event_uuid} kind={d.alert_kind} /> : null}
        {views.length > 1 ? (
          views.length <= 5 ? (
            <Segmented aria-label="묶음에서 볼 장" value={String(sheet.seq)} onChange={onView} options={views} />
          ) : (
            <Select aria-label="묶음에서 볼 장" value={String(sheet.seq)} onChange={(e) => onView(e.target.value)}>
              {views.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </Select>
          )
        ) : null}
      </Card>
      <Threads key={sheet.seq} dump={sheet} facts={facts} sort={sort} onSort={onSort} />
    </>
  )
}

/**
 * 자동 덤프를 부른 경보 한 줄 — 규칙 이름 · 관측값과 기준 · 열린 시각 · 지금 상태, 그리고 경보 화면으로 가는 링크.
 * 경보 내용은 덤프에 복사해 두지 않고 사건 번호로 경보 API 에서 읽는다(주인은 알림 파트). 그래서 해소되면 해소로 보인다
 */
function AlertLine({ uuid, kind }: { uuid: string; kind: string | null }) {
  const q = useQuery({ queryKey: ['alert-event', uuid], queryFn: ({ signal }) => getAlertEvent(uuid, signal) })
  const e = q.data
  const unit = ALERT_UNIT[e?.metric_kind ?? kind ?? ''] ?? ''
  return (
    <div className="in-dump-alert">
      <span className="text-caption-12-medium in-muted">경보로 뜬 덤프</span>
      {e ? (
        <>
          <span className="text-body-13-strong">{e.rule_name}</span>
          <span className="text-mono-12">
            관측 {num(e.observed_value)}
            {unit} {OPERATOR[e.operator] ?? e.operator} 기준 {num(e.threshold)}
            {unit}
          </span>
          <span className="text-caption-12 in-muted">{stamp(e.fired_at)} 열림</span>
          <Badge tone={e.state === 'FIRING' ? 'crit' : 'muted'}>{e.state === 'FIRING' ? '진행 중' : '해소'}</Badge>
          <Link className="in-link text-caption-12-medium" to={`/alerts?event=${encodeURIComponent(uuid)}&state=${e.state}`}>
            경보 보기 →
          </Link>
        </>
      ) : (
        <span className="text-caption-12 in-muted" role={q.isError ? 'alert' : 'status'}>
          {q.isError ? `${ALERT_KIND[kind ?? ''] ?? '경보'} 기록을 찾을 수 없습니다 (${shortId(uuid)})` : '경보를 불러오는 중…'}
        </span>
      )}
    </div>
  )
}

type Facts = { spanMs: number; byTid: Map<number, BatchFact> }

function Threads({ dump, facts, sort, onSort }: { dump: { dump: string }; facts: Facts | null; sort: DumpSort | null; onSort: Props['onSort'] }) {
  const threads = useMemo(() => parseDump(dump.dump), [dump.dump])
  const deadlocks = useMemo(() => parseDeadlocks(dump.dump), [dump.dump])
  const owners = useMemo(() => lockOwners(threads), [threads])
  const counts = stateCounts(threads)
  const summary = blockedSummary(threads, owners)

  const [needle, setNeedle] = useState('')
  const [state, setState] = useState<ThreadState | ''>('')
  const [blockedOnly, setBlockedOnly] = useState(false)
  // 덤프를 열 때 표 맨 위 스레드를 고른 것으로 시작한다 — 스택 칸이 비지 않게. 그 뒤 정렬 · 필터를 바꿔도 사람이 다시 고르기 전엔 그대로
  const [picked, setPicked] = useState<number | null>(() => sortThreads(threads, sort, facts?.byTid)[0]?.id ?? null)
  // 펼친 묶음 (StackGroup.key)
  const [open, setOpen] = useState<Set<string>>(() => new Set())

  const n = needle.trim().toLowerCase()
  const filtered = threads.filter((t) => (!n || t.name.toLowerCase().includes(n)) && (!state || t.state === state) && (!blockedOnly || t.state === 'BLOCKED'))
  const groups = groupByStack(sortThreads(filtered, sort, facts?.byTid))
  const factOf = (t: DumpThread) => (facts && t.tid !== null ? facts.byTid.get(t.tid) : undefined)
  const current = threads.find((t) => t.id === picked) ?? null

  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <>
      <Card className="in-dump-states">
        <div className="in-dump-states__chips">
          {THREAD_STATES.map((s) => (
            <Badge key={s} tone={threadTone(s)}>
              {s} {counts[s]}
            </Badge>
          ))}
        </div>
        {deadlocks.length ? (
          <span className="text-body-13 in-crit" role="alert">
            데드락 {deadlocks.length}건 — {deadlocks.map((c) => c.join(' ↔ ')).join(' / ')}
          </span>
        ) : null}
        {summary ? <span className="text-body-13 in-crit">{summary}</span> : <span className="text-caption-12 in-muted">BLOCKED 스레드가 없습니다</span>}
      </Card>

      <Card className="in-threads">
        <div className="in-threads__filters" role="group" aria-label="스레드 필터">
          <label className="text-caption-12-medium" htmlFor="in-thread-q">
            스레드 이름
          </label>
          <Input id="in-thread-q" type="search" placeholder="이름으로 검색" value={needle} onChange={(e) => setNeedle(e.target.value)} />
          <label className="text-caption-12-medium" htmlFor="in-thread-state">
            상태
          </label>
          <Select id="in-thread-state" value={state} onChange={(e) => setState(e.target.value as ThreadState | '')}>
            <option value="">전체</option>
            {THREAD_STATES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Select>
          <span className="in-threads__switch">
            <Switch checked={blockedOnly} onChange={setBlockedOnly} aria-labelledby="in-blocked-only" />
            <span id="in-blocked-only" className="text-caption-12-medium">
              BLOCKED만
            </span>
          </span>
          <span className="text-caption-12 in-muted in-threads__count">
            {threads.length}개 중 {filtered.length}개 표시
            {facts ? ` · 구간 CPU · 자리는 첫 장 → 마지막 장 ${(facts.spanMs / 1000).toFixed(1)}초를 견준 값` : ''}
          </span>
        </div>
        {filtered.length === 0 ? (
          <p className="in-empty text-body-13" role="status">조건에 맞는 스레드가 없습니다.</p>
        ) : (
          <div className="in-threads__scroll">
            <Table>
              <TableHead>
                <TableRow>
                  <SortTh col="name" natural="asc" sort={sort} onSort={onSort}>
                    스레드 이름
                  </SortTh>
                  <SortTh col="state" natural="asc" sort={sort} onSort={onSort}>
                    상태
                  </SortTh>
                  <SortTh col="lock" natural="asc" sort={sort} onSort={onSort}>
                    대기 중인 락
                  </SortTh>
                  <SortTh col="cpu" natural="desc" align="right" sort={sort} onSort={onSort}>
                    CPU 시간
                  </SortTh>
                  {facts ? (
                    <>
                      <SortTh col="span" natural="desc" align="right" sort={sort} onSort={onSort}>
                        구간 CPU
                      </SortTh>
                      <SortTh col="place" natural="asc" sort={sort} onSort={onSort}>
                        자리
                      </SortTh>
                    </>
                  ) : null}
                  <SortTh col="depth" natural="desc" align="right" sort={sort} onSort={onSort}>
                    스택 깊이
                  </SortTh>
                </TableRow>
              </TableHead>
              <TableBody>
                {groups.map((g) =>
                  g.threads.length === 1 ? (
                    <ThreadRow key={g.threads[0].id} t={g.threads[0]} owners={owners} picked={picked} onPick={setPicked} fact={facts ? factOf : null} />
                  ) : (
                    <GroupRows key={g.key} group={g} open={open.has(g.key)} owners={owners} picked={picked} onPick={setPicked} onToggle={() => toggle(g.key)} fact={facts ? factOf : null} />
                  ),
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      <Card className="in-stack">
        <header className="in-stack__head">
          <h3 className="text-section-15">스택 트레이스</h3>
          {current ? (
            <>
              <span className="text-mono-12">{current.name}</span>
              <Badge tone={threadTone(current.state)}>{current.state}</Badge>
            </>
          ) : null}
          <span className="text-caption-12 in-muted in-stack__hint">노란 줄이 이 스레드가 멈춰 선 지점입니다</span>
        </header>
        {current ? (
          <CodeBlock className="in-stack__code" aria-label={`${current.name} 스택 트레이스`}>
            {current.lines.map((l, i) => (
              <span key={i} className={i === current.waitingLine ? 'in-stack__line is-stop' : 'in-stack__line'}>
                {l}
                {'\n'}
              </span>
            ))}
          </CodeBlock>
        ) : (
          <p className="in-empty text-body-13">표에서 스레드를 고르세요.</p>
        )}
      </Card>
    </>
  )
}

/** 열 머리 정렬 버튼 — 누를 때마다 그 열의 자연 방향 → 반대 방향 → 덤프 순서(해제) */
function SortTh({
  col,
  natural,
  align,
  sort,
  onSort,
  children,
}: {
  col: DumpSortCol
  natural: 'asc' | 'desc'
  align?: 'left' | 'right'
  sort: DumpSort | null
  onSort: Props['onSort']
  children: string
}) {
  const dir = sort?.col === col ? sort.dir : null
  const next = () => onSort(dir === null ? { col, dir: natural } : dir === natural ? { col, dir: natural === 'asc' ? 'desc' : 'asc' } : null)
  return (
    <TableHeaderCell align={align} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined}>
      <button type="button" className="in-th-sort" onClick={next} title={dir === null ? '이 열로 정렬' : dir === natural ? '반대로 정렬' : '덤프 순서로'}>
        {children}
        <span aria-hidden="true" className="in-th-sort__mark">
          {dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : ''}
        </span>
      </button>
    </TableHeaderCell>
  )
}

/** 묶음일 때만 넘긴다. 장 사이 사실이 없는 스레드(어느 장에 없음)는 undefined */
type FactOf = ((t: DumpThread) => BatchFact | undefined) | null

/** 구간 CPU · 자리 두 칸. fact 가 null 이면(한 장) 칸을 그리지 않는다 */
function FactCells({ t, fact }: { t: DumpThread; fact: FactOf }) {
  if (!fact) return null
  const f = fact(t)
  return (
    <>
      <TableCell type="number">{f?.cpuMs == null ? '—' : `${f.cpuMs.toFixed(0)} ms · ${(f.pct ?? 0).toFixed(0)}%`}</TableCell>
      <TableCell>{f ? <span className="text-caption-12">{f.same ? '그대로' : '바뀜'}</span> : <span className="text-caption-12 in-muted">—</span>}</TableCell>
    </>
  )
}

type RowProps = { t: DumpThread; owners: Map<string, string>; picked: number | null; onPick: (id: number) => void; fact: FactOf; member?: boolean }

function ThreadRow({ t, owners, picked, onPick, fact, member }: RowProps) {
  return (
    <TableRow className={member ? 'in-thread-row--member' : undefined} onClick={() => onPick(t.id)} selected={t.id === picked} aria-label={`${t.name} 스택 보기`}>
      <TableCell type="mono">{t.name}</TableCell>
      <TableCell type="badge">
        <Badge tone={threadTone(t.state)}>{t.state}</Badge>
      </TableCell>
      <TableCell>
        <LockCell t={t} owners={owners} />
      </TableCell>
      <TableCell type="number">{t.cpuMs === null ? '—' : `${t.cpuMs.toFixed(1)} ms`}</TableCell>
      <FactCells t={t} fact={fact} />
      <TableCell type="number">{t.depth}</TableCell>
    </TableRow>
  )
}

/** 같은 스택 묶음 — 접혀 있으면 대표 스레드 한 줄에 「외 N」, 누르면 전부 펼친다. 고른 스레드가 안에 있으면 접힌 줄을 표시한다 */
function GroupRows({ group, open, owners, picked, onPick, onToggle, fact }: { group: StackGroup; open: boolean; owners: Map<string, string>; picked: number | null; onPick: (id: number) => void; onToggle: () => void; fact: FactOf }) {
  const head = group.threads[0]
  const holds = picked !== null && group.threads.some((t) => t.id === picked)
  return (
    <>
      <TableRow onClick={onToggle} selected={!open && holds} aria-expanded={open} aria-label={`${head.name} 외 ${group.threads.length - 1} ${open ? '접기' : '펼치기'}`}>
        <TableCell type="mono">
          <span aria-hidden="true" className="in-thread-row__fold">
            {open ? '▾' : '▸'}
          </span>
          {head.name}
          <span className="text-caption-12 in-muted"> 외 {group.threads.length - 1}</span>
        </TableCell>
        <TableCell type="badge">
          {THREAD_STATES.filter((s) => group.states[s]).map((s) => (
            <Badge key={s} tone={threadTone(s)}>
              {s} {group.states[s]}
            </Badge>
          ))}
        </TableCell>
        <TableCell>
          <span className="text-caption-12 in-muted">같은 스택 {group.threads.length}개</span>
        </TableCell>
        <TableCell type="number">{head.cpuMs === null ? '—' : `${head.cpuMs.toFixed(1)} ms`}</TableCell>
        <FactCells t={head} fact={fact} />
        <TableCell type="number">{head.depth}</TableCell>
      </TableRow>
      {open ? group.threads.map((t) => <ThreadRow key={t.id} t={t} owners={owners} picked={picked} onPick={onPick} fact={fact} member />) : null}
    </>
  )
}

function LockCell({ t, owners }: { t: DumpThread; owners: Map<string, string> }) {
  if (t.waiting) {
    const owner = owners.get(t.waiting.addr)
    return (
      <span className="in-lock">
        <span className="text-mono-12">{t.waiting.addr}</span>
        {owner && owner !== t.name ? <span className="text-caption-12 in-muted">소유 {owner}</span> : null}
      </span>
    )
  }
  return <span className="text-caption-12 in-muted">{t.locked.length ? '락 보유 중 · 대기 없음' : '대기 없음'}</span>
}
