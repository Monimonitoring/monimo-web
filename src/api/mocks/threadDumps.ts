// 스레드 덤프 가짜 응답 (POST /agents/:uuid/thread-dumps · GET /thread-dumps · GET /thread-dumps/:uuid).
// 요청 한 번 = 묶음(기본 3장 · 3초). 본문은 jstack 형식 글자. 묶음마다 정해지는 난수로 스레드를 한 번 만들고 장마다 cpu= 만 늘린다 —
// 비교 탭이 같은 스레드를 잇고 CPU 차이를 볼 수 있게. 일부 묶음에는 BLOCKED 스레드 여럿이 락 하나(StockLock)를 기다리고
// 그 락을 exec-12 가 쥔 장면, 같은 자리에서 CPU 를 태우는 스레드(exec-3)를 넣는다. 요청 중인 스레드는 장마다 다른 프레임에 있다.
// 요청: 끊긴 파드(DOWN · UNKNOWN)는 503 AGENT_NOT_REACHABLE, 느린 파드(z9k1w)는 503 THREAD_DUMP_TIMEOUT,
// 같은 파드의 묶음이 도는 중이면 409 THREAD_DUMP_IN_PROGRESS, 같은 파드에 60초 안의 덤프가 있으면 429 TOO_MANY_REQUESTS (backend #330)
import { http } from 'msw'
import { API_BASE } from '../client'
import type { ThreadDump, ThreadDumpItem, ThreadDumpMeta } from '../threadDumps'
import { AGENTS } from './agents'
import { currentUser, fail, notAdmin, ok, okPage, seeded, unauthenticated } from './common'

const HOUR = 3_600_000
const LOCK = '0x00007f3a8c41e2b0'

const hex = (r: () => number, n = 12) => `0x${Math.floor(r() * 16 ** n).toString(16).padStart(n, '0')}`

/** cpuRate = 1초에 쓰는 CPU ms (0 이면 놀거나 기다림). frames 가 여럿이면 장마다 돌아가며 쓴다 — 일하는 중이라 자리가 바뀐다 */
type T = { name: string; daemon: boolean; state: 'RUNNABLE' | 'WAITING' | 'TIMED_WAITING' | 'BLOCKED'; head: string; frames: string[]; moves?: string[][]; cpuRate?: number }

/** 서비스 이름 → 가짜 패키지 (shop-order → com.shop.order) */
const pkg = (service: string) => `com.shop.${service.replace(/^shop-/, '')}`

function threads(service: string, total: number, blocked: number, spin: boolean, r: () => number): T[] {
  const p = pkg(service)
  const Svc = service.replace(/^shop-/, '').replace(/^./, (c) => c.toUpperCase())
  const web = ['at o.s.w.s.DispatcherServlet.doDispatch(DispatcherServlet.java:1089)', 'at o.a.c.c.StandardWrapperValve.invoke(StandardWrapperValve.java:166)', 'at o.a.t.u.n.NioEndpoint$SocketProcessor.doRun(NioEndpoint.java:1740)', 'at java.lang.Thread.run(Thread.java:1583)']
  const idle = ['at jdk.internal.misc.Unsafe.park(Native Method)', `- parking to wait for <${hex(r)}> (a java.util.concurrent.locks.AbstractQueuedSynchronizer$ConditionObject)`, 'at java.util.concurrent.locks.LockSupport.park(LockSupport.java:371)', 'at o.a.t.u.t.TaskQueue.take(TaskQueue.java:117)', 'at java.util.concurrent.ThreadPoolExecutor.getTask(ThreadPoolExecutor.java:1070)', 'at java.lang.Thread.run(Thread.java:1583)']
  const out: T[] = [
    { name: 'Reference Handler', daemon: true, state: 'RUNNABLE', head: 'runnable', frames: ['at java.lang.ref.Reference.waitForReferencePendingList(Native Method)', 'at java.lang.ref.Reference.processPendingReferences(Reference.java:246)'] },
    { name: 'Finalizer', daemon: true, state: 'WAITING', head: 'in Object.wait()', frames: ['at java.lang.Object.wait0(Native Method)', `- waiting on <${hex(r)}> (a java.lang.ref.NativeReferenceQueue$Lock)`, 'at java.lang.ref.ReferenceQueue.remove(ReferenceQueue.java:158)', 'at java.lang.ref.Finalizer$FinalizerThread.run(Finalizer.java:172)'] },
    { name: 'Signal Dispatcher', daemon: true, state: 'RUNNABLE', head: 'waiting on condition', frames: [] },
    { name: 'C2 CompilerThread0', daemon: true, state: 'RUNNABLE', head: 'waiting on condition', frames: [] },
    { name: 'Common-Cleaner', daemon: true, state: 'TIMED_WAITING', head: 'waiting on condition', frames: ['at jdk.internal.misc.Unsafe.park(Native Method)', `- parking to wait for <${hex(r)}> (a java.util.concurrent.locks.AbstractQueuedSynchronizer$ConditionObject)`, 'at java.lang.ref.ReferenceQueue.remove(ReferenceQueue.java:167)', 'at jdk.internal.ref.CleanerImpl.run(CleanerImpl.java:140)'] },
    { name: 'HikariPool-1 connection adder', daemon: true, state: 'TIMED_WAITING', head: 'waiting on condition', frames: ['at jdk.internal.misc.Unsafe.park(Native Method)', `- parking to wait for <0x00007f3a91b07d58> (a java.util.concurrent.SynchronousQueue$TransferStack)`, 'at java.util.concurrent.LinkedBlockingQueue.poll(LinkedBlockingQueue.java:460)', 'at java.util.concurrent.ThreadPoolExecutor.getTask(ThreadPoolExecutor.java:1069)', 'at java.lang.Thread.run(Thread.java:1583)'] },
    { name: 'kafka-producer-network-thread | producer-1', daemon: true, state: 'RUNNABLE', head: 'runnable', frames: ['at sun.nio.ch.EPoll.wait(Native Method)', 'at sun.nio.ch.EPollSelectorImpl.doSelect(EPollSelectorImpl.java:121)', 'at o.a.k.common.network.Selector.select(Selector.java:874)', 'at o.a.k.clients.producer.internals.Sender.run(Sender.java:243)', 'at java.lang.Thread.run(Thread.java:1583)'] },
    { name: 'lettuce-eventExecutorLoop-1-3', daemon: true, state: 'WAITING', head: 'waiting on condition', frames: ['at jdk.internal.misc.Unsafe.park(Native Method)', '- parking to wait for <0x00007f3a8d22ca10> (a java.util.concurrent.locks.AbstractQueuedSynchronizer$ConditionObject)', 'at io.netty.util.concurrent.SingleThreadEventExecutor.takeTask(SingleThreadEventExecutor.java:243)', 'at java.lang.Thread.run(Thread.java:1583)'] },
    { name: 'scheduling-1', daemon: false, state: 'TIMED_WAITING', head: 'sleeping', frames: ['at java.lang.Thread.sleep0(Native Method)', 'at java.lang.Thread.sleep(Thread.java:509)', `at ${p}.job.MetricsFlushJob.run(MetricsFlushJob.java:41)`, 'at java.lang.Thread.run(Thread.java:1583)'] },
  ]
  // 같은 자리에서 CPU 를 태우는 스레드 (할인 계산이 끝나지 않는 반복)
  if (spin) {
    out.push({
      name: 'http-nio-8080-exec-3',
      daemon: true,
      state: 'RUNNABLE',
      head: 'runnable',
      cpuRate: 930,
      frames: [`at ${p}.${Svc}PriceCalculator.applyDiscounts(${Svc}PriceCalculator.java:212)`, `at ${p}.${Svc}PriceCalculator.total(${Svc}PriceCalculator.java:64)`, `at ${p}.${Svc}Service.create(${Svc}Service.java:76)`, ...web],
    })
  }
  // 락을 쥔 스레드와 기다리는 스레드들 (BLOCKED 가 있을 때만)
  if (blocked > 0) {
    out.push({
      name: 'http-nio-8080-exec-12',
      daemon: true,
      state: 'RUNNABLE',
      head: 'runnable',
      frames: [
        'at java.net.SocketInputStream.socketRead0(Native Method)',
        'at o.p.core.PGStream.receiveChar(PGStream.java:453)',
        `at ${p}.${Svc}Repository.decreaseStock(${Svc}Repository.java:132)`,
        `- locked <${LOCK}> (a ${p}.StockLock)`,
        `at ${p}.${Svc}Service.create(${Svc}Service.java:81)`,
        ...web,
      ],
    })
    for (let i = 0; i < blocked; i++) {
      out.push({
        name: `http-nio-8080-exec-${7 + i * 3}`,
        daemon: true,
        state: 'BLOCKED',
        head: 'waiting for monitor entry',
        frames: [
          `at ${p}.${Svc}Service.create(${Svc}Service.java:87)`,
          `- waiting to lock <${LOCK}> (a ${p}.StockLock)`,
          `- locked <${hex(r)}> (a ${p}.${Svc}Context)`,
          `at ${p}.${Svc}Controller.post${Svc}(${Svc}Controller.java:54)`,
          'at j.i.r.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)',
          'at o.s.w.m.s.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:895)',
          ...web,
        ],
      })
    }
  }
  // 나머지는 요청을 처리 중(RUNNABLE) 이거나 놀고 있는(WAITING) 웹 스레드 · 공용 풀
  let n = 1
  while (out.length < total) {
    const busy = r() < 0.3
    let name = `http-nio-8080-exec-${n++}`
    while (out.some((t) => t.name === name)) name = `http-nio-8080-exec-${n++}`
    if (r() < 0.12) {
      out.push({ name: `ForkJoinPool.commonPool-worker-${out.length}`, daemon: true, state: 'WAITING', head: 'waiting on condition', frames: ['at jdk.internal.misc.Unsafe.park(Native Method)', `- parking to wait for <${hex(r)}> (a java.util.concurrent.ForkJoinPool)`, 'at java.util.concurrent.ForkJoinPool.awaitWork(ForkJoinPool.java:1893)', 'at java.util.concurrent.ForkJoinWorkerThread.run(ForkJoinWorkerThread.java:188)'] })
    } else if (busy) {
      const db = ['at java.net.SocketInputStream.socketRead0(Native Method)', 'at o.p.core.PGStream.receiveChar(PGStream.java:453)', `at ${p}.${Svc}Repository.findById(${Svc}Repository.java:58)`, `at ${p}.${Svc}Service.get(${Svc}Service.java:40)`, ...web]
      const json = ['at c.f.jackson.databind.ser.BeanSerializer.serialize(BeanSerializer.java:178)', `at ${p}.${Svc}Controller.get${Svc}(${Svc}Controller.java:33)`, ...web]
      const list = [`at ${p}.${Svc}Repository.findAll(${Svc}Repository.java:71)`, `at ${p}.${Svc}Service.list(${Svc}Service.java:52)`, ...web]
      out.push({ name, daemon: true, state: 'RUNNABLE', head: 'runnable', cpuRate: 20 + Math.floor(r() * 120), frames: db, moves: [db, json, list] })
    } else {
      out.push({ name, daemon: true, state: 'WAITING', head: 'waiting on condition', frames: idle })
    }
  }
  return out
}

function render(t: T, i: number, cpuMs: number, frames: string[], r: () => number): string {
  const desc = { RUNNABLE: '', WAITING: ' (parking)', TIMED_WAITING: ' (parking)', BLOCKED: ' (on object monitor)' }[t.state]
  return [
    `"${t.name}" #${i + 1}${t.daemon ? ' daemon' : ''} prio=5 os_prio=0 cpu=${cpuMs.toFixed(2)}ms elapsed=${(r() * 90000).toFixed(2)}s tid=${hex(r, 16)} nid=0x${Math.floor(r() * 65535).toString(16)} ${t.head}  [${hex(r)}]`,
    `   java.lang.Thread.State: ${t.state}${desc}`,
    ...frames.map((f) => `\t${f}`),
    '',
  ].join('\n')
}

type Shape = { blocked: number; spin: boolean; requested: number; got: number; intervalMs: number }
/** 자동 덤프를 부른 경보 [사건 uuid, 지표]. 가짜 경보(mocks/alerts.ts)의 사건과 같은 파드 · 시각으로 맞춘다 */
type Alert = [eventUuid: string, kind: string] | null

/** 묶음 하나. 스레드는 한 번만 만들고 장마다 cpu= 를 간격만큼 늘린다 (seq 1 은 요청 시각) */
function build(meta: Omit<ThreadDumpMeta, 'requested_count' | 'interval_ms' | 'dump_count' | 'alert_event_uuid' | 'alert_kind'>, agentUuid: string | null, shape: Shape, alert: Alert = null): ThreadDump {
  const r = seeded(meta.batch_uuid)
  const ts = threads(meta.service_name, meta.thread_count, shape.blocked, shape.spin, r)
  const base = ts.map(() => r() * 900)
  const dumps: ThreadDumpItem[] = Array.from({ length: shape.got }, (_, k) => {
    const at = new Date(Date.parse(meta.requested_at) + k * shape.intervalMs)
    const head = `${at.toISOString().slice(0, 19).replace('T', ' ')}\nFull thread dump OpenJDK 64-Bit Server VM (21.0.4+7-LTS mixed mode, sharing):\n\n`
    const sec = (k * shape.intervalMs) / 1000
    const body = ts.map((t, i) => render(t, i, base[i] + (t.cpuRate ?? 0) * sec, t.moves ? t.moves[k % t.moves.length] : t.frames, r)).join('\n')
    // 둘째 장부터는 묶음 uuid 앞 24자 + 장 번호. 끝자리만 바꾸면 다른 묶음의 uuid 와 겹친다(씨앗 묶음 uuid 가 …0001 · …0002 로 이어져서)
    return { dump_uuid: k === 0 ? meta.dump_uuid : `${meta.batch_uuid.slice(0, 24)}5eed${String(k + 1).padStart(8, '0')}`, seq: k + 1, taken_at: at.toISOString(), thread_count: ts.length, dump: head + body }
  })
  return {
    ...meta,
    agent_uuid: agentUuid,
    requested_count: shape.requested,
    interval_ms: shape.intervalMs,
    dump_count: dumps.length,
    dump: dumps[0].dump,
    dumps,
    alert_event_uuid: alert?.[0] ?? null,
    alert_kind: alert?.[1] ?? null,
  }
}

const USERS_BY_SEED = ['seungjo@monimo.io', 'jihoon@monimo.io', 'onduty@monimo.io', 'detector']

/**
 * 이미 찍어 둔 묶음 7건. 시각은 지금 기준 몇 시간 전. 뒤의 셋은 묶음 이전에 뜬 1장짜리, payment 는 3장 중 2장만 온 묶음.
 * detector 둘은 가짜 경보 사건(HEAP 6분 전 · GC_TIME 114분 전)이 부른 자동 덤프다
 */
const SEEDS: [agentKey: string, hoursAgo: number, count: number, blocked: number, user: number, spin: boolean, requested: number, got: number, alert: Alert][] = [
  ['shop-inventory-7d9f4-x2k8q', 0.1, 92, 0, 3, false, 3, 3, ['7c1e0a52-0001-4a00-9000-000000000003', 'HEAP']],
  ['shop-order-7d9f4-x2k8q', 0.9, 142, 4, 0, true, 3, 3, null],
  ['shop-payment-7d9f4-x2k8q', 3.4, 96, 2, 1, false, 3, 2, null],
  ['shop-order-7d9f4-q4t0b', 1.9, 128, 0, 3, true, 3, 3, ['7c1e0a52-0001-4a00-9000-000000000006', 'GC_TIME']],
  ['shop-gateway-7d9f4-x2k8q', 16.6, 211, 0, 2, false, 1, 1, null],
  ['shop-inventory-7d9f4-x2k8q', 22.2, 84, 1, 1, false, 1, 1, null],
  ['shop-order-6c81b-h5r3n', 28.8, 119, 3, 0, false, 1, 1, null],
]

const DUMPS: ThreadDump[] = []
let seededAt = 0

/** 처음 부를 때 한 번 지금 기준으로 7건을 만든다 (그 뒤 요청한 묶음이 앞에 쌓인다) */
function all(): ThreadDump[] {
  if (!seededAt) {
    seededAt = Date.now()
    SEEDS.forEach(([agentKey, hoursAgo, count, blocked, user, spin, requested, got, alert], i) => {
      const a = AGENTS.find((x) => x.agent_key === agentKey)!
      const id = `7c41a8e2-0000-4c00-9000-0000000000${String(i + 1).padStart(2, '0')}`
      DUMPS.push(
        build(
          {
            batch_uuid: id,
            dump_uuid: id,
            agent_key: agentKey,
            service_name: a.service_name,
            requested_by: USERS_BY_SEED[user],
            requested_at: new Date(seededAt - hoursAgo * HOUR).toISOString(),
            thread_count: count,
          },
          a.agent_uuid,
          { blocked, spin, requested, got, intervalMs: requested > 1 ? 3000 : 0 },
          alert,
        ),
      )
    })
  }
  return DUMPS
}

const toMeta = ({ dump: _d, dumps: _ds, agent_uuid: _a, ...meta }: ThreadDump): ThreadDumpMeta => meta
const MANUAL_COOLDOWN_MS = 60_000

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()))
  })

/** 묶음이 도는 중인 파드 (agent_uuid) — 서버의 파드당 하나를 흉내 낸다 */
const inFlight = new Set<string>()

export const threadDumpsHandlers = [
  http.get(`${API_BASE}/thread-dumps`, ({ request }) => {
    const denied = unauthenticated(request)
    if (denied) return denied
    const q = new URL(request.url).searchParams
    // backend 와 같다: from · to 는 둘 다 보내거나 둘 다 안 보낸다. 하나만 오면 400, 7일 넘으면 422
    if ((q.get('from') === null) !== (q.get('to') === null)) return fail(400, 'INVALID_REQUEST', 'from 과 to 는 같이 보내야 합니다.')
    const from = Date.parse(q.get('from') ?? '')
    const to = Date.parse(q.get('to') ?? '')
    if (from >= to) return fail(422, 'UNPROCESSABLE', 'from 은 to 보다 앞이어야 합니다.')
    if (to - from > 7 * 24 * 3_600_000) return fail(422, 'TIME_RANGE_TOO_WIDE', '시간 범위는 최대 7일입니다.')
    const rows = all()
      .filter(
        (d) =>
          (!q.get('service_name') || d.service_name === q.get('service_name')) &&
          (!q.get('agent_key') || d.agent_key === q.get('agent_key')) &&
          (Number.isNaN(from) || Date.parse(d.requested_at) >= from) &&
          (Number.isNaN(to) || Date.parse(d.requested_at) < to),
      )
      .sort((a, b) => b.requested_at.localeCompare(a.requested_at))
      .map(toMeta)
    const limit = Math.min(Number(q.get('limit')) || 50, 500)
    const offset = Number(q.get('cursor')) || 0
    return okPage(rows.slice(offset, offset + limit), limit, offset + limit < rows.length ? String(offset + limit) : null)
  }),

  // 묶음 uuid 로 연다. 한 장의 dump_uuid 를 줘도 그 장의 묶음을 준다 (backend 와 같다)
  http.get(`${API_BASE}/thread-dumps/:uuid`, ({ request, params }) => {
    const denied = unauthenticated(request)
    if (denied) return denied
    const d = all().find((x) => x.batch_uuid === params.uuid || x.dumps.some((i) => i.dump_uuid === params.uuid))
    return d ? ok(d) : fail(404, 'NOT_FOUND', '덤프를 찾을 수 없습니다.')
  }),

  // 동기 요청: 실제는 3장 · 3초라 7초쯤 걸린다. 화면 확인 · 계약 테스트가 오래 걸리지 않게 2.5초(느린 파드는 1.5초 뒤 시간 초과)로 줄였다
  http.post(`${API_BASE}/agents/:uuid/thread-dumps`, async ({ request, params }) => {
    const denied = notAdmin(request)
    if (denied) return denied
    const a = AGENTS.find((x) => x.agent_uuid === params.uuid)
    if (!a) return fail(404, 'NOT_FOUND', '파드를 찾을 수 없습니다.')
    if (inFlight.has(a.agent_uuid)) return fail(409, 'THREAD_DUMP_IN_PROGRESS', '이 파드는 스레드 덤프를 뜨는 중입니다.')
    // 수동 쿨다운 — 그 파드의 모든 덤프(자동 포함)를 센다
    const last = Math.max(0, ...all().filter((d) => d.agent_key === a.agent_key).map((d) => Date.parse(d.requested_at)))
    const waitSec = Math.ceil((last + MANUAL_COOLDOWN_MS - Date.now()) / 1000)
    if (waitSec > 0) {
      return fail(429, 'TOO_MANY_REQUESTS', `같은 파드는 60초에 한 번만 덤프를 뜰 수 있습니다. ${waitSec}초 뒤에 다시 요청하세요 — 직전 덤프는 덤프 목록에 있습니다.`)
    }
    inFlight.add(a.agent_uuid)
    try {
      const slow = a.agent_key.endsWith('z9k1w')
      await wait(slow ? 1500 : 2500, request.signal)
      // 화면이 창을 닫아 요청을 끊었으면 덤프를 만들지 않는다 (취소한 요청이 목록에 쌓이지 않게)
      if (request.signal.aborted) return new Response(null, { status: 499 })
      if (a.status !== 'UP') return fail(503, 'AGENT_NOT_REACHABLE', '파드에 연결된 Collector 가 없습니다.')
      if (slow) return fail(503, 'THREAD_DUMP_TIMEOUT', '스레드 덤프 응답 시간이 초과됐습니다.')
      const n = all().length + 1
      const r = seeded(`${a.agent_key}|${n}`)
      const id = crypto.randomUUID()
      const d = build(
        {
          batch_uuid: id,
          dump_uuid: crypto.randomUUID(),
          agent_key: a.agent_key,
          service_name: a.service_name,
          requested_by: currentUser(request)!.email,
          requested_at: new Date().toISOString(),
          thread_count: 90 + Math.floor(r() * 80),
        },
        a.agent_uuid,
        { blocked: r() < 0.5 ? 2 + Math.floor(r() * 3) : 0, spin: r() < 0.5, requested: 3, got: 3, intervalMs: 3000 },
      )
      DUMPS.push(d)
      return ok(d)
    } finally {
      inFlight.delete(a.agent_uuid)
    }
  }),
]
