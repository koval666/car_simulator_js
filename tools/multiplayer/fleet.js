import { Election, rankCandidates } from './election.js'
import { FleetFeed } from './fleetFeed.js'
import { FleetLinks } from './fleetLinks.js'

const ids = ['A', 'B', 'C', 'D', 'E']
const periodMs = 1000 / 60
const silenceMs = 600

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

export class Fleet {
    #links = new FleetLinks((from, to, data) => this.#receive(from, to, data))
    #peers = new Map()
    #offline = new Set()
    #warming = new Array()
    #failure
    #replay
    #log = new Array()
    #results = new Array()
    #status = ''
    #onChange
    #ticker
    #display
    #closed = false
    #busy = false
    #host = ids[0]

    constructor(onChange) {
        this.#onChange = onChange
        const initial = {
            generation: 1, group: [this.#host],
            state: {
                members: ids, startedMs: performance.now(),
                cars: ids.map((owner, car) => ({ owner, car })),
                laps: [1, 2, 1, 1, 0], confirmedEvent: 6, pendingEvents: [7]
            }
        }
        for (const id of ids) {
            const feed = new FleetFeed(id)
            const election = new Election(id, initial,
                (to, packet) => this.#send(id, to, packet), ids,
                proposal => {
                    const { state, generation, group } = election.current
                    const eventOnly = proposal.state.confirmedEvent === state.pendingEvents[0]
                        && proposal.state.members.join() === state.members.join()
                        && proposal.group.join() === group.join()
                    return eventOnly || feed.ready(proposal.state.members, performance.now(), generation)
                })
            this.#peers.set(id, { id, feed, election })
        }
    }

    get #current() {
        return this.#peers.get(this.#host).election.current
    }

    get #online() {
        return ids.filter(id => !this.#offline.has(id))
    }

    #note(message) {
        this.#status = message
        this.#log.unshift(message)
        this.#log.length = Math.min(this.#log.length, 40)
    }

    async #wait(condition, reason) {
        const deadline = performance.now() + 4000
        while (!condition()) {
            if (performance.now() > deadline) throw new Error(reason)
            await delay(10)
            this.#checkOpen()
        }
    }

    #checkOpen() {
        if (this.#closed) throw new Error('Опыт остановлен')
    }

    async start() {
        this.#busy = true
        this.#note('Открываем десять пар WebRTC для временных проб')
        this.#display = setInterval(() => this.#render(), 250)
        await this.#links.connect(ids, ids)
        this.#checkOpen()

        this.#warming = ids
        this.#tick(performance.now())
        const ranking = await this.#measure(ids)
        const reserves = ranking.filter(id => id !== this.#host).slice(0, 2)
        if (reserves.length < 2) throw new Error('Недостаточно кандидатов с полным покрытием')

        const group = [this.#host, ...reserves]
        await this.#prepare(group, ids)
        await this.#agree(group, ids)
        this.#warming = []
        this.#links.retain(group, ids)
        this.#note(`Создатель ${this.#host} и резервы ${reserves.join(', ')} подтвердили состав`)
        this.#busy = false
        this.#render()
    }

    async #measure(members) {
        this.#note(`Измеряем RTT и потери между ${members.join(', ')}`)
        this.#links.beginProbes(members)
        for (let i = 0; i < 20; i++) {
            this.#links.probe()
            await delay(25)
            this.#checkOpen()
        }
        await delay(150)
        this.#checkOpen()
        const ranking = rankCandidates(members, this.#links.endProbes())
        for (const candidate of ranking) this.#peers.get(candidate.id).probe = candidate
        const order = ranking.map(candidate => candidate.id)
        this.#note(`Порядок по результатам проб · ${order.join(' → ')}`)
        return order
    }

    async #prepare(group, members) {
        this.#warming = group
        await this.#links.connect(group, members)
        this.#checkOpen()
        await this.#waitForFrames(group, members, this.#current.generation)
    }

    async #waitForFrames(group, members, generation) {
        await this.#wait(() => group.every(id => this.#peers.get(id).feed.ready(members, performance.now(), generation)),
            'Не все координаторы получили свежие снимки')
    }

    async #agree(group, members) {
        const { state, generation } = this.#current
        const host = this.#peers.get(group[0])
        if (!host.election.propose(group, { ...state, members })) {
            throw new Error('Координатор не готов подтвердить состав')
        }
        await this.#settle(group[0], generation + 1, members)
    }

    async #settle(host, generation, members) {
        await this.#wait(() => members.every(id => this.#peers.get(id).election.current.generation === generation),
            'Не все участники получили решение. Запустите опыт заново')
        this.#host = host
        await this.#waitForFrames(this.#current.group, members, generation)
    }

    #send(from, to, packet) {
        const fault = this.#failure
        if (fault?.action === 'ack' && to === fault.from && packet.type === 'commit') {
            fault.lost = packet
            this.#note(`Ответ для ${to} задержан. Прежнее поколение заблокировано голосом`)
            return
        }
        this.#links.send(from, to, packet)
        if (fault?.action === 'freeze' && from === fault.from && packet.type === 'vote') {
            this.#offline.add(from)
            this.#note(`${from} остановлен сразу после голоса`)
        }
    }

    #receive(from, to, packet) {
        if (this.#offline.has(to)) return
        const { feed, election } = this.#peers.get(to)
        if (packet instanceof Float64Array) {
            const fault = this.#failure
            if (fault?.blocked === from && fault.first === to) return
            const result = feed.receive(from, packet, election, performance.now())
            if (to === this.#host && from === this.#replay?.from && packet[1] === 1
                && packet[0] === this.#replay.packet[0] && packet[3] === this.#replay.packet[3]) {
                this.#replay.rejected = result === 'stale'
            }
        } else if (packet.type === 'handoff') {
            if (election.accepts(from, packet.generation)) election.propose(packet.group, packet.state)
        } else {
            const accepted = election.receive(from, packet)
            const fault = this.#failure
            if (fault?.lost && to === fault.from && packet.type === 'commit'
                && packet.record.proposal.generation === fault.lost.record.proposal.generation) {
                fault.rejected = !accepted
            }
        }
    }

    #tick(due) {
        const now = performance.now()
        for (const { id, feed, election } of this.#peers.values()) {
            const { group, state, generation } = election.current
            const frame = feed.sample(generation, now)
            if (this.#offline.has(id)) continue

            for (const peer of new Set([...group, ...this.#warming])) {
                if (peer !== id) this.#links.snapshot(id, peer, frame)
            }
            if (group[0] !== id || (election.pending && election.pending.group[0] !== id)) continue
            for (const peer of state.members) {
                if (group.includes(peer)) continue
                this.#links.snapshot(id, peer, feed.batch(peer, state.members, now, generation))
            }
        }
        const next = Math.max(due + periodMs, now + 1)
        this.#ticker = setTimeout(() => this.#tick(next), next - performance.now())
    }

    #confirmed(now) {
        const { group, generation } = this.#current
        const host = this.#peers.get(this.#host)
        if (host.election.pending || this.#offline.has(this.#host)) return false
        const live = group.filter(id => {
            const { election } = this.#peers.get(id)
            return !this.#offline.has(id) && !election.pending && election.current.generation === generation
                && host.feed.hasDirect(id, now, generation)
        })
        return live.length > group.length / 2
    }

    #actions() {
        if (this.#busy) return []
        if (this.#offline.size) return ['restore']
        return ['handoff', 'ack', 'crash', 'second', 'freeze', 'quorum']
    }

    async run(action) {
        if (!this.#actions().includes(action)) throw new Error('Действие сейчас недоступно')
        this.#busy = true
        if (action === 'restore') await this.#restore()
        else if (action === 'quorum') await this.#loseMajority()
        else await this.#switchHost(action)
        this.#busy = false
        this.#render()
    }

    #stale() {
        let total = 0
        for (const peer of this.#peers.values()) total += peer.feed.stale
        return total
    }

    #record(result) {
        this.#results.unshift(result)
        this.#results.length = Math.min(this.#results.length, 20)
    }

    async #switchHost(action) {
        const { group: [from, first, second], generation, state } = this.#current
        const drivers = ids.filter(id => !this.#current.group.includes(id))
        const members = action === 'ack' ? ids : ids.filter(id => id !== from)
        const blocked = action === 'second' ? drivers[0] : null
        const fault = { action, from, first, blocked, lost: null, rejected: false }

        let group = [first, second]
        if (action === 'ack') group.push(from)
        if (action === 'second') {
            group = [second, drivers[0]]
            await this.#prepare(group, members)
            this.#note(`Резерв ${first} перестал получать снимки ${blocked}`)
        }
        const to = group[0]
        const observer = this.#peers.get(drivers[1]).feed
        const successor = this.#peers.get(to)
        await this.#wait(() => observer.lastUpdate?.generation === generation, 'Нет базового потока хоста')
        const stale = this.#stale()
        const start = performance.now()
        this.#failure = fault
        observer.startMeasurement(generation + 1)
        this.#replay = { from, packet: this.#peers.get(from).feed.batch(drivers[1], ids, start, generation) }

        if (action === 'crash' || action === 'second') {
            this.#offline.add(from)
            this.#links.retain(members, members)
            this.#note(`Связи ${from} оборваны без передачи роли`)
            await this.#wait(() => performance.now() - start >= silenceMs
                && !successor.feed.hasDirect(from, performance.now(), generation), 'Хост остаётся на связи')
            if (action === 'second' && this.#peers.get(first).feed.ready(members, performance.now(), generation)) {
                throw new Error('Первый резерв сохранил полное покрытие')
            }
            if (!successor.election.propose(group, { ...successor.election.current.state, members })) {
                throw new Error('Преемник не готов к аварийному переходу')
            }
        } else {
            this.#note(`${from} передаёт роль узлу ${to}`)
            this.#links.send(from, to, { type: 'handoff', generation, group, state: { ...state, members } })
        }

        await this.#wait(() => successor.election.current.generation === generation + 1,
            'Преемник не получил большинство голосов')
        this.#host = to
        const confirmedMs = performance.now() - start
        if (action === 'ack') {
            await this.#wait(() => fault.lost && this.#peers.get(from).election.pending,
                'Не удалось воспроизвести потерю ответа')
            await delay(350)
            this.#checkOpen()
            this.#peers.get(from).election.recover(to)
        }
        await this.#settle(to, generation + 1, members)
        if (action === 'handoff') {
            await this.#wait(() => this.#peers.get(from).election.current.generation === generation + 1,
                'Прежний хост не получил подтверждение выхода')
            this.#offline.add(from)
        }
        if (action === 'freeze') {
            await this.#wait(() => this.#offline.has(from), 'Не удалось остановить хост после голоса')
        }
        this.#warming = []
        if (action === 'ack') {
            this.#links.send(to, from, fault.lost)
            await this.#wait(() => fault.rejected, 'Не удалось подтвердить отклонение запоздалого решения')
            this.#note(`${from} восстановил решение по запросу и отклонил запоздалый ответ`)
        }
        this.#failure = null
        await this.#wait(() => observer.firstUpdate, 'Нет свежего пакета от преемника')
        this.#record({
            action, from, to, confirmedMs, firstMs: observer.firstUpdate.at - start,
            gapMs: observer.gapMs, stale: this.#stale() - stale
        })
        this.#note(`Поколение ${generation + 1} · хост ${to}, контрольный водитель ${drivers[1]}`)

        if (group.length === 2) await this.#replenish(members, group)
        this.#links.retain(this.#current.group, members)
        this.#note(`Обмен продолжается. Хост ${to}, резервы ${this.#current.group.slice(1).join(', ')}`)
    }

    async #replenish(members, group) {
        this.#note('Проверяем маршруты для пополнения резерва')
        await this.#prepare(members, members)
        const ranking = await this.#measure(members)
        const backup = ranking.find(id => !group.includes(id))
        if (!backup) throw new Error('Нет резервов с полным покрытием')
        const next = [...group, backup]
        await this.#prepare(next, members)
        await this.#agree(next, members)
        this.#warming = []
        this.#note(`Новый резерв ${backup} получил состояния всех машин`)
    }

    async #loseMajority() {
        const { group, state, generation } = this.#current
        this.#offline = new Set(group.slice(1))
        this.#links.retain([this.#host], this.#online)
        this.#note('Оба резерва изолированы. Запрашиваем подтверждение события')
        await delay(silenceMs)
        this.#checkOpen()
        const host = this.#peers.get(this.#host)
        const proposal = { ...state, confirmedEvent: state.pendingEvents[0], pendingEvents: [state.pendingEvents[0] + 1] }
        if (!host.election.propose(group, proposal)) throw new Error('Не удалось запросить подтверждение события')
        if (this.#confirmed(performance.now()) || host.election.current.generation !== generation) {
            throw new Error('Без большинства подтверждение недопустимо')
        }
        this.#note('Голосов недостаточно. Зачёт остановлен, локальное движение продолжается')
        this.#record({ action: 'quorum', from: this.#host, to: null, stale: 0 })
    }

    async #restore() {
        const { group, generation } = this.#current
        const missing = [...this.#offline]
        const start = performance.now()
        this.#note(`Восстанавливаем связи ${missing.join(', ')} с координаторами`)
        await this.#links.connect(group, ids)
        this.#checkOpen()
        this.#offline.clear()
        if (missing.length === 1) this.#peers.get(missing[0]).election.recover(this.#host)
        await this.#wait(() => missing.every(id => this.#peers.get(id).election.current.generation === generation),
            'Не восстановлена общая история')
        const stale = this.#stale()
        if (missing.length === 1) {
            this.#links.snapshot(missing[0], this.#host, this.#replay.packet)
            await this.#wait(() => this.#replay.rejected, 'Старый пакет не отклонён')
            this.#note('Снимок прежнего поколения отклонён после возврата')
        }
        await this.#prepare(group, ids)
        if (missing.length === 1) {
            await this.#agree(group, ids)
        } else {
            for (const id of missing) this.#peers.get(id).election.recover(this.#host)
            await this.#settle(this.#host, generation + 1, ids)
        }
        this.#warming = []
        this.#links.retain(group, ids)
        this.#record({
            action: 'restore', from: this.#host, to: this.#host, stale: this.#stale() - stale,
            confirmedMs: performance.now() - start
        })
        this.#note(`Все пять участников сверили решение. Хостом остаётся ${this.#host}`)
    }

    #render() {
        if (this.#closed) return
        const now = performance.now()
        const { group, generation, state } = this.#current
        const nodes = Array.from(this.#peers.values(), ({ id, election, feed, probe }) => {
            const online = !this.#offline.has(id)
            const ready = online && group.includes(id) && election.current.generation === generation
                && feed.ready(state.members, now, generation)
            return {
                id, online, ready, generation: election.current.generation, ...feed.report(state.members, now, generation),
                rttMs: probe?.maxRttMs ?? null, lossPct: probe ? probe.loss * 100 : null
            }
        })
        this.#onChange({
            status: this.#status, actions: this.#actions(), host: this.#host, reserves: group.slice(1),
            generation, confirmed: this.#confirmed(now), nodes, ...this.#links.report(),
            log: this.#log, results: this.#results
        })
    }

    close() {
        this.#closed = true
        clearTimeout(this.#ticker)
        clearInterval(this.#display)
        this.#links.retain([], [])
    }
}
