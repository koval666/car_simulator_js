import { stunServers } from './stunServers.js'
import { externalRelay, pairIceServers } from './nostr.js'
import { startPhoneSession } from './phoneSession.js'
import { failureText, formatPhoneReport } from './phoneReport.js'

const $ = id => document.getElementById(id)
const invitation = /^#([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\/(host|guest)\/(wifi|mobile|unknown)\/([012])$/
const stages = {
    relay: 'Подключение к реле…',
    publish: 'Ожидание подтверждения публикации…',
    host: 'Ожидание хоста…',
    guest: 'Ожидание гостя…',
    prepare: 'Подготовка параметров WebRTC…',
    sending: 'Ожидание подтверждения отправки от реле…',
    signaling: 'Применение ответа хоста…',
    direct: 'Обмен кандидатами ICE и открытие прямого канала…',
    measuring: 'Идёт замер · 30 секунд…',
    delivery: 'Передача отчёта на ПК…'
}

function showStatus(message, error = false) {
    $('checkStatus').textContent = message
    $('checkStatus').classList.toggle('error', error)
}

async function copyText(element, text, message) {
    try {
        await navigator.clipboard.writeText(text)
        $('copyStatus').textContent = message
    } catch {
        const selection = window.getSelection()
        if (element.select) element.select()
        else selection.selectAllChildren(element)
        $('copyStatus').textContent = 'Автокопирование недоступно. Скопируйте выделенный текст вручную.'
    }
    $('copyStatus').hidden = false
}

function phoneStunServices(configuredUrl) {
    const services = new Map()
    if (!configuredUrl) return services

    const configured = stunServers.find(server => server.url === configuredUrl)
    services.set('1', configured ?? { url: configuredUrl })
    if (!import.meta.env.VITE_MULTIPLAYER_STATIC) {
        const cloudflare = stunServers.find(server => server.name === 'Cloudflare')
        if (cloudflare) services.set('2', cloudflare)
    }
    return services
}

export function configurePhoneCheck(side, localRelay) {
    const pc = side === 'pc'
    const link = invitation.exec(location.hash)
    if (pc ? location.hash : side !== 'phone' || !link) {
        showStatus('Ссылка повреждена. Скопируйте её целиком с ПК.', true)
        return
    }

    const services = phoneStunServices(localRelay ? '' : import.meta.env.VITE_PHONE_STUN)
    let relayUrl = localRelay
    if (!localRelay) {
        if (location.protocol !== 'https:' || !import.meta.env.VITE_PHONE_RELAY) {
            showStatus('Для проверки с телефона откройте стенд по HTTPS с настроенным реле.', true)
            return
        }
        try {
            relayUrl = externalRelay(import.meta.env.VITE_PHONE_RELAY)
            if (!import.meta.env.VITE_MULTIPLAYER_STATIC && new URL(relayUrl.url).host !== location.host) {
                showStatus('Откройте стенд по настроенному HTTPS-адресу сервера разработки.', true)
                return
            }
            for (const service of services.values()) pairIceServers(relayUrl, service.url)
        } catch (error) {
            showStatus(error.message, true)
            return
        }
    }

    if (!pc && link[4] !== '0' && !services.has(link[4])) {
        showStatus('Выбранная служба STUN недоступна. Проверьте версию стенда на обоих устройствах.', true)
        return
    }

    let checkId = pc ? crypto.randomUUID() : link[1]
    let session
    $('settings').hidden = !pc
    $('checkHint').hidden = Boolean(localRelay)
    $('stunChoice').hidden = !pc || !services.size
    const stunChoice = $('checkStun')
    for (const [code, service] of services) stunChoice.add(new Option(service.name ?? 'Из конфигурации', code))
    stunChoice.value = pc ? '0' : link[4]
    $('notice').hidden = false
    $('shareHint').textContent = localRelay ? 'Ссылка работает только на этом ПК. Откройте её во второй вкладке.'
        : 'Передайте ссылку только владельцу телефона. ПК ждёт до 3 минут.'
    $('beginCheck').hidden = false
    if (!pc) {
        $('checkHost').value = link[2] === 'host' ? 'phone' : 'pc'
        $('phoneNetwork').value = link[3]
    }

    function describe() {
        const roles = $('checkHost').value === 'phone' ? 'Телефон — хост · ПК — гость' : 'ПК — хост · телефон — гость'
        const phoneNetwork = $('phoneNetwork').selectedOptions[0].textContent
        $('checkRole').textContent = pc ? 'Настройка на ПК' : roles + ' · сеть телефона — ' + phoneNetwork
        $('services').textContent = 'Реле ' + (localRelay || relayUrl.url) + ' · STUN ' + (services.get(stunChoice.value)?.url ?? 'отключён')
        showStatus(localRelay ? 'Локальная проверка. Телефон имитируется второй вкладкой на этом же ПК.'
            : pc ? 'Выберите фактическую сеть телефона. После запуска ПК ждёт до 3 минут.'
                : 'Сверьте сеть и роли с ПК. Открытие ссылки ничего не публикует.')
    }

    function setRunning(running) {
        for (const field of $('settings').querySelectorAll('select, input')) field.disabled = running
        $('beginCheck').hidden = running
        $('cancelCheck').hidden = !running
    }

    function finish({ report, phoneReport, delivered }, service) {
        session = null
        setRunning(false)
        const result = report.failure ? failureText(report.failure) + '.' : 'Замер завершён.'
        const receipt = pc
            ? phoneReport ? 'Отчёт телефона получен.' : 'Отчёт телефона не получен.'
            : delivered ? 'ПК подтвердил получение отчёта.' : 'Скопируйте отчёт и передайте его вручную.'
        showStatus(result + ' ' + receipt, Boolean(report.failure))
        const reports = pc && phoneReport ? [report, phoneReport] : [report]
        const context = localRelay ? 'Локальная проверка · роль телефона имитируется на ПК.\n\n'
            : service?.name ? 'Служба STUN · ' + service.name + '\n\n' : ''
        $('checkReport').textContent = context + reports.map(formatPhoneReport).join('\n\n')
        $('checkReport').hidden = false
        $('copyReport').hidden = false
        $('beginCheck').textContent = 'Повторить проверку'
    }

    function begin() {
        const role = $('checkHost').value === side ? 'host' : 'guest'
        const service = services.get(stunChoice.value)
        setRunning(true)
        $('copyStatus').hidden = $('copyReport').hidden = $('checkReport').hidden = true
        if (pc) {
            const url = new URL(location.pathname, location.origin)
            url.search = '?check=phone'
            url.hash = [checkId, role === 'host' ? 'guest' : 'host', $('phoneNetwork').value, stunChoice.value].join('/')
            $('checkLink').value = url.href
            $('invitation').hidden = false
        }
        session = startPhoneSession({
            side, role, checkId, relayUrl, stunUrl: service?.url ?? '',
            network: $(side + 'Network').value,
            onStage: stage => showStatus(stage === 'search'
                ? pc ? 'Поиск телефона · до 3 минут…' : 'Поиск ПК · до 1 минуты…'
                : stages[stage]),
            onResult: result => finish(result, service)
        })
    }

    $('settings').onchange = () => {
        checkId = crypto.randomUUID()
        $('invitation').hidden = $('copyStatus').hidden = true
        $('beginCheck').textContent = 'Начать проверку'
        describe()
    }
    $('beginCheck').onclick = begin
    $('cancelCheck').onclick = () => session?.cancel()
    $('copyLink').onclick = () => copyText($('checkLink'), $('checkLink').value, 'Ссылка скопирована.')
    $('copyReport').onclick = () => copyText($('checkReport'), $('checkReport').textContent, 'Отчёт скопирован.')
    window.addEventListener('pagehide', () => session?.cancel())
    window.addEventListener('hashchange', () => location.reload())
    describe()
}
