// 스레드 덤프 본문(jstack 형식) 읽기 — 스레드마다 이름 · 상태 · CPU 시간 · 기다리는 락 · 쥔 락 · 스택 깊이, 끝의 데드락 절. React 와 무관한 계산만 둔다
//
//   "http-nio-8080-exec-7" #142 daemon prio=5 cpu=12.34ms waiting for monitor entry  [0x…]
//      java.lang.Thread.State: BLOCKED (on object monitor)
//      at com.shop.order.OrderService.create(OrderService.java:87)
//      - waiting to lock <0x00007f3a8c41e2b0> (a com.shop.order.StockLock)
//      - locked <0x00007f3a8c41f118> (a com.shop.order.OrderContext)
//
// agent-extension 은 이 모양으로 쓰되 nid · elapsed 가 없다 (shop #57). 머리줄에 상태 낱말을 적던 옛 모양 덤프도 보관 기간 동안 읽힌다

export type ThreadState = 'RUNNABLE' | 'WAITING' | 'TIMED_WAITING' | 'BLOCKED' | 'NEW' | 'TERMINATED'
export const THREAD_STATES: ThreadState[] = ['RUNNABLE', 'WAITING', 'TIMED_WAITING', 'BLOCKED']

export type LockRef = { addr: string; cls: string }

export type DumpThread = {
  /** 덤프 안의 순번. 풀 일꾼은 이름이 같아(OkHttp collector ×3) 이름으로는 고르거나 key 를 줄 수 없다 */
  id: number
  /** 머리줄의 JVM 스레드 번호(#142). 묶음의 장끼리 같은 스레드를 잇는다. 없는 모양이면 null */
  tid: number | null
  name: string
  state: ThreadState
  /** 머리줄 cpu=…ms 누적 CPU 시간. 없는 모양이면 null */
  cpuMs: number | null
  /** 이 스레드의 원문 줄 (머리 줄 포함) */
  lines: string[]
  /** 기다리는 대상 — waiting to lock(모니터) · waiting on(Object.wait) · parking to wait for(LockSupport.park) */
  waiting: (LockRef & { kind: 'lock' | 'wait' | 'park' }) | null
  /** lines 안에서 기다리는 줄의 위치 — 뷰어가 강조한다 */
  waitingLine: number
  /** 쥐고 있는 모니터 */
  locked: LockRef[]
  /** at … 줄 수 */
  depth: number
}

const HEAD = /^"(.+?)"\s/
const HEAD_STATE = /\s(RUNNABLE|BLOCKED|WAITING|TIMED_WAITING|NEW|TERMINATED)\b/
const CPU = /\scpu=(\d+(?:\.\d+)?)ms/
const TID = /^#(\d+)\b/
const WAIT = /^\s*- (waiting to lock|waiting on|parking to wait for)\s+<(0x[0-9a-f]+)>\s+\(a ([^)]+)\)/
const LOCKED = /^\s*- locked\s+<(0x[0-9a-f]+)>\s+\(a ([^)]+)\)/
const KIND = { 'waiting to lock': 'lock', 'waiting on': 'wait', 'parking to wait for': 'park' } as const

export function parseDump(text: string): DumpThread[] {
  const out: DumpThread[] = []
  let cur: DumpThread | null = null
  for (const line of text.split('\n')) {
    const head = HEAD.exec(line)
    if (head) {
      // 상태 낱말은 이름 뒤에서만 찾는다 — 이름에 WAITING 이 들어간 스레드가 있을 수 있다
      const rest = line.slice(head[0].length)
      const hs = HEAD_STATE.exec(rest)
      const cpu = CPU.exec(rest)
      const tid = TID.exec(rest)
      cur = { id: out.length, tid: tid ? Number(tid[1]) : null, name: head[1], state: (hs?.[1] as ThreadState | undefined) ?? 'RUNNABLE', cpuMs: cpu ? Number(cpu[1]) : null, lines: [line], waiting: null, waitingLine: -1, locked: [], depth: 0 }
      out.push(cur)
      continue
    }
    if (!cur) continue
    if (!line.trim()) {
      cur = null
      continue
    }
    cur.lines.push(line)
    const st = /java\.lang\.Thread\.State: (\w+)/.exec(line)
    if (st) cur.state = st[1] as ThreadState
    else if (/^\s*at /.test(line)) cur.depth++
    else {
      const w = WAIT.exec(line)
      if (w && !cur.waiting) {
        cur.waiting = { kind: KIND[w[1] as keyof typeof KIND], addr: w[2], cls: w[3] }
        cur.waitingLine = cur.lines.length - 1
      }
      const l = LOCKED.exec(line)
      if (l) cur.locked.push({ addr: l[1], cls: l[2] })
    }
  }
  return out
}

/**
 * 끝의 데드락 절 — 고리마다 스레드 이름 묶음. 없으면 빈 배열
 *
 *   Found one Java-level deadlock:
 *   =============================
 *   "dead-1":
 *     waiting to lock <0x…> (a java.lang.Object),
 *     which is held by "dead-2"
 *   …
 *   Java stack information for the threads listed above:
 */
export function parseDeadlocks(text: string): string[][] {
  const out: string[][] = []
  let cur: string[] | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('Found one Java-level deadlock')) {
      cur = []
      out.push(cur)
      continue
    }
    if (!cur) continue
    if (line.startsWith('Java stack information')) {
      cur = null
      continue
    }
    const m = /^"(.+)":$/.exec(line)
    if (m) cur.push(m[1])
  }
  return out
}

/** span · place 는 묶음(2장 이상)에서만 값이 있다 (batchFacts) */
export type DumpSortCol = 'name' | 'state' | 'lock' | 'cpu' | 'span' | 'place' | 'depth'
export const DUMP_SORT_COLS: DumpSortCol[] = ['name', 'state', 'lock', 'cpu', 'span', 'place', 'depth']
export type DumpSort = { col: DumpSortCol; dir: 'asc' | 'desc' }

// JDK 가 Thread.State 를 선언한 순서 그대로 — 우리가 매긴 순서가 아니다
const STATE_ORDER: Record<ThreadState, number> = { NEW: 0, RUNNABLE: 1, BLOCKED: 2, WAITING: 3, TIMED_WAITING: 4, TERMINATED: 5 }
// exec-2 가 exec-10 앞에 오게 숫자는 숫자로 비교한다
const collator = new Intl.Collator(undefined, { numeric: true })

/** 값이 없는 쪽(락 없음 · cpu= 없음)은 방향과 무관하게 맨 뒤 */
function missingLast<T>(a: T | null | undefined, b: T | null | undefined, cmp: (x: T, y: T) => number, sign: number): number {
  if (a == null && b == null) return 0
  if (a == null) return sign
  if (b == null) return -sign
  return cmp(a, b)
}

/** 열 하나로 정렬한 새 배열. sort 가 없으면 덤프 순서 그대로, 동점은 덤프 순서. facts 가 없으면 span · place 는 전부 없는 값 */
export function sortThreads(threads: DumpThread[], sort: DumpSort | null, facts?: Map<number, BatchFact>): DumpThread[] {
  if (!sort) return threads
  const sign = sort.dir === 'asc' ? 1 : -1
  const fact = (t: DumpThread) => (t.tid === null ? undefined : facts?.get(t.tid))
  const cmp: Record<DumpSortCol, (a: DumpThread, b: DumpThread) => number> = {
    name: (a, b) => collator.compare(a.name, b.name),
    state: (a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state],
    lock: (a, b) => missingLast(a.waiting?.addr, b.waiting?.addr, (x, y) => (x < y ? -1 : x > y ? 1 : 0), sign),
    cpu: (a, b) => missingLast(a.cpuMs, b.cpuMs, (x, y) => x - y, sign),
    span: (a, b) => missingLast(fact(a)?.cpuMs, fact(b)?.cpuMs, (x, y) => x - y, sign),
    // 그대로(0) → 바뀜(1)
    place: (a, b) => missingLast(fact(a)?.same, fact(b)?.same, (x, y) => Number(!x) - Number(!y), sign),
    depth: (a, b) => a.depth - b.depth,
  }
  return [...threads].sort((a, b) => sign * cmp[sort.col](a, b) || a.id - b.id)
}

export type StackGroup = {
  /** at … 줄을 이은 것. 펼침 상태의 열쇠 */
  key: string
  /** 묶음의 스레드들, 들어온 순서. 첫 스레드가 접힌 줄의 대표 */
  threads: DumpThread[]
  states: Partial<Record<ThreadState, number>>
}

/**
 * at … 줄이 글자 단위로 같은 스레드 묶음. 묶음 순서와 묶음 안 순서는 들어온 순서(정렬된 뒤 처음 나타난 자리)를 지킨다.
 * 머리줄과 락 줄은 스레드마다 다르므로(이름 · 락 주소) 기준에서 뺀다
 */
export function groupByStack(threads: DumpThread[]): StackGroup[] {
  const m = new Map<string, StackGroup>()
  for (const t of threads) {
    const key = t.lines
      .filter((l) => /^\s*at /.test(l))
      .map((l) => l.trim())
      .join('\n')
    let g = m.get(key)
    if (!g) m.set(key, (g = { key, threads: [], states: {} }))
    g.threads.push(t)
    g.states[t.state] = (g.states[t.state] ?? 0) + 1
  }
  return [...m.values()]
}

/** 락 주소 → 그 락을 쥔 스레드 이름 */
export function lockOwners(threads: DumpThread[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const t of threads) for (const l of t.locked) if (!m.has(l.addr)) m.set(l.addr, t.name)
  return m
}

export function stateCounts(threads: DumpThread[]): Record<ThreadState, number> {
  const c = { RUNNABLE: 0, WAITING: 0, TIMED_WAITING: 0, BLOCKED: 0, NEW: 0, TERMINATED: 0 }
  for (const t of threads) c[t.state] = (c[t.state] ?? 0) + 1
  return c
}

/** BLOCKED 요약 한 줄 — 가장 많이 기다리는 락과 그 주인. 없으면 null */
export function blockedSummary(threads: DumpThread[], owners: Map<string, string>): string | null {
  const blocked = threads.filter((t) => t.state === 'BLOCKED' && t.waiting)
  if (!blocked.length) return null
  const by = new Map<string, number>()
  for (const t of blocked) by.set(t.waiting!.addr, (by.get(t.waiting!.addr) ?? 0) + 1)
  const [addr, n] = [...by].sort((a, b) => b[1] - a[1])[0]
  const cls = blocked.find((t) => t.waiting!.addr === addr)!.waiting!.cls.split('.').pop()
  const owner = owners.get(addr)
  const who = owner ? ` — 주인 ${owner}` : ''
  return n === blocked.length
    ? `BLOCKED ${n}건이 같은 락 하나(${cls})를 기다리는 중입니다${who}`
    : `BLOCKED ${blocked.length}건 중 ${n}건이 같은 락(${cls})을 기다리는 중입니다${who}`
}

/**
 * 묶음에서 한 스레드의 장 사이 사실. 모든 장에 있는 스레드만 갖는다.
 * cpuMs = 첫 장 → 마지막 장 사이 쓴 CPU(cpu= 가 없으면 null), pct = 그 구간 길이 대비(코어 하나 = 100),
 * same = 모든 장에서 위 SAME_FRAMES 프레임이 같은가
 */
export type BatchFact = { cpuMs: number | null; pct: number | null; same: boolean }

/** 자리를 견주는 맨 위 프레임 수 */
const SAME_FRAMES = 5

const topFrames = (t: DumpThread) =>
  t.lines
    .filter((l) => /^\s*at /.test(l))
    .slice(0, SAME_FRAMES)
    .map((l) => l.trim())
    .join('\n')

/**
 * 묶음의 장들(seq 순)을 JVM 스레드 번호로 이어 스레드마다 장 사이 사실을 뽑는다.
 * 사실만 낸다 — 어느 스레드가 문제인지는 정하지 않는다(#106). 표의 열 · 정렬로 사람이 고른다
 */
export function batchFacts(sheets: { threads: DumpThread[]; takenAtMs: number }[]): { spanMs: number; byTid: Map<number, BatchFact> } {
  const spanMs = sheets[sheets.length - 1].takenAtMs - sheets[0].takenAtMs
  const maps = sheets.map((s) => new Map(s.threads.filter((t) => t.tid !== null).map((t) => [t.tid!, t])))
  const byTid = new Map<number, BatchFact>()
  for (const [tid, start] of maps[0]) {
    const all = maps.map((m) => m.get(tid))
    if (all.some((t) => !t)) continue
    const end = all[all.length - 1]!
    const cpuMs = start.cpuMs !== null && end.cpuMs !== null ? Math.max(0, end.cpuMs - start.cpuMs) : null
    const key = topFrames(start)
    byTid.set(tid, { cpuMs, pct: cpuMs !== null && spanMs > 0 ? (cpuMs / spanMs) * 100 : null, same: all.every((t) => topFrames(t!) === key) })
  }
  return { spanMs, byTid }
}
