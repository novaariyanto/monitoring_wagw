import { cancelPending } from './commands.js'
import { db } from './db.js'

const flows = new Map()

const clip = (value, max) => String(value || '').trim().slice(0, max)

const serverName = (server) => server.displayName || server.name || server.hostname || server.serverId

const indoTime = (value) => {
    if (!value) {
        return '—'
    }

    const date = new Date(value)

    if (Number.isNaN(date.getTime())) {
        return '—'
    }

    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date)
    const part = (type) => parts.find((item) => item.type === type)?.value || '00'

    return `${part('day')}/${part('month')}/${part('year')} ${part('hour')}:${part('minute')}:${part('second')}`
}

const sizeOf = (value) => {
    const number = Number(value)

    if (!Number.isFinite(number)) {
        return 'ukuran belum ada'
    }

    const units = ['B', 'KB', 'MB', 'GB']
    let size = number
    let index = 0

    while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
    }

    return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}

const menus = {
    menu: [
        ['summary', 'Ringkasan'],
        ['sessions', 'Sesi'],
        ['servers', 'Server'],
        ['alerts', 'Alert'],
        ['ask', 'Tanya'],
    ],
    sessions: [
        ['ses:up', 'Terhubung'],
        ['ses:down', 'Putus'],
        ['ses:detail', 'Detail sesi'],
        ['ses:restart', 'Restart sesi'],
        ['ses:connect', 'Sambungkan'],
        ['ses:disconnect', 'Putuskan'],
        ['ses:logout', 'Logout'],
        ['ses:bulk', 'Restart semua'],
        ['menu', 'Kembali'],
    ],
    alerts: [
        ['al:open', 'Alert terbuka'],
        ['al:close', 'Tutup alert'],
        ['menu', 'Kembali'],
    ],
}

const serverMenu = [
    ['srv:list', 'Daftar server'],
    ['srv:refresh', 'Muat ulang'],
    ['srv:test', 'Uji koneksi'],
    ['srv:pm2', 'Restart PM2'],
    ['srv:on', 'Pantau hidup'],
    ['srv:off', 'Pantau mati'],
    ['srv:revoke', 'Cabut akses'],
    ['srv:reset', 'Reset server'],
    ['srv:rename', 'Ubah nama'],
    ['menu', 'Kembali'],
]

const titles = {
    menu: 'Monitoring WAGW. Pilih menu.',
    sessions: 'Sesi WhatsApp.',
    servers: 'Server WAGW.',
    alerts: 'Alert.',
}

const menuWord = /^(menu|halo|hai|hi|mulai|start)$/i
const needsServer = new Set(['ses:detail', 'ses:restart', 'ses:connect', 'ses:disconnect', 'ses:logout', 'ses:bulk', 'srv:refresh', 'srv:test', 'srv:pm2', 'srv:on', 'srv:off', 'srv:revoke', 'srv:reset', 'srv:rename'])
const needsSession = new Set(['ses:detail', 'ses:restart', 'ses:connect', 'ses:disconnect', 'ses:logout'])
const confirmWord = { 'ses:logout': 'LOGOUT', 'ses:bulk': 'RESTART', 'srv:revoke': 'REVOKE', 'srv:reset': 'RESET', 'srv:rename': 'SIMPAN' }

const flowOf = (from) => flows.get(from) || { step: '', action: '', serverId: '', serverLabel: '', options: [] }

const saveFlow = (from, patch) => {
    const next = { ...flowOf(from), ...patch }
    flows.set(from, next)
    return next
}

const clearFlow = (from) => flows.delete(from)

const loadServers = () => db().collection('servers').find({ revoked: { $ne: true } }).sort({ name: 1 }).limit(100).toArray()

const sessionsOf = (server) => (Array.isArray(server.cache?.sessions) ? server.cache.sessions : [])

const sendText = (sock, jid, text) => sock.sendMessage(jid, { text: clip(text, 3500) })

const sendChoices = async (sock, jid, from, body, items, asList) => {
    const rows = items.filter((item) => item.id && item.title).slice(0, asList ? 100 : 10)

    try {
        if (asList || rows.length > 10) {
            const sections = []

            for (let index = 0; index < rows.length; index += 10) {
                sections.push({
                    title: `Bagian ${sections.length + 1}`,
                    rows: rows.slice(index, index + 10).map((item) => ({
                        id: item.id,
                        title: clip(item.title, 24),
                        description: clip(item.description || '', 72),
                    })),
                })
            }

            await sock.sendMessage(jid, {
                interactive: {
                    body: clip(body, 1024),
                    footer: 'WAGW Monitoring',
                    nativeFlow: { buttons: [{ type: 'single_select', title: 'Pilih', sections }] },
                },
            })
        } else {
            await sock.sendMessage(jid, {
                interactive: {
                    body: clip(body, 1024),
                    footer: 'WAGW Monitoring',
                    nativeFlow: {
                        buttons: rows.map((item) => ({ type: 'quick_reply', id: item.id, text: clip(item.title, 20) })),
                    },
                },
            })
        }

        saveFlow(from, { options: [] })
    } catch {
        saveFlow(from, { options: rows.map((item) => item.id) })
        const lines = rows.map((item, index) => `${index + 1}. ${item.title}`)
        await sendText(sock, jid, `${body}\n${lines.join('\n')}\nBalas dengan nomor.`)
    }
}

const showMenu = (sock, jid, from, name) => sendChoices(
    sock,
    jid,
    from,
    titles[name] || titles.menu,
    (menus[name] || menus.menu).map(([id, title]) => ({ id, title })),
    false,
)

const showServers = async (sock, jid, from) => {
    const servers = await loadServers()
    const lines = servers.map((server) => `${serverName(server)}: ${server.status || 'unknown'}, heartbeat ${indoTime(server.lastHeartbeatAt)}`)
    const text = lines.length ? lines.join('\n') : 'Belum ada server.'
    await sendText(sock, jid, text)
    await showMenu(sock, jid, from, 'servers')
}

const showServerList = async (sock, jid, from) => {
    const rows = serverMenu.map(([id, title]) => ({ id, title }))
    await sendChoices(sock, jid, from, titles.servers, rows, false)
}

const listSessions = async (sock, jid, from, connected) => {
    const servers = await loadServers()
    const lines = []

    for (const server of servers) {
        const items = sessionsOf(server).filter((item) => connected
            ? item.connected || item.status === 'connected'
            : item.status === 'disconnected')

        if (!items.length) {
            continue
        }

        lines.push(`${serverName(server)}: ${items.map((item) => `${item.instanceId} ${item.status || ''} ${sizeOf(item.bytes)}`).join(', ')}`)
    }

    await sendText(sock, jid, lines.length ? lines.join('\n') : (connected ? 'Tidak ada sesi terhubung.' : 'Tidak ada sesi putus.'))
    await showMenu(sock, jid, from, 'sessions')
}

const showSummary = async (sock, jid, from) => {
    const servers = await loadServers()
    const alerts = await db().collection('alerts').countDocuments({ status: 'open' })
    const online = servers.filter((server) => server.status === 'online').length
    const connected = servers.reduce((sum, server) => sum + Number(server.sessions?.connected || 0), 0)
    const disconnected = servers.reduce((sum, server) => sum + Number(server.sessions?.disconnected || 0), 0)
    await sendText(sock, jid, `Server online ${online}, offline ${Math.max(0, servers.length - online)}. Sesi terhubung ${connected}, putus ${disconnected}. Alert terbuka ${alerts}.`)
    await showMenu(sock, jid, from, 'menu')
}

const showAlerts = async (sock, jid, from) => {
    const alerts = await db().collection('alerts').find({ status: 'open' }).sort({ openedAt: -1 }).limit(15).toArray()
    const text = alerts.length
        ? alerts.map((alert) => `${alert.serverName || 'server'} ${alert.kind}: ${alert.message || alert.severity}`).join('\n')
        : 'Tidak ada alert terbuka.'
    await sendText(sock, jid, text)
    await showMenu(sock, jid, from, 'alerts')
}

const pickServer = async (sock, jid, from, action) => {
    const servers = await loadServers()

    if (!servers.length) {
        await sendText(sock, jid, 'Belum ada server.')
        await showMenu(sock, jid, from, 'menu')
        return
    }

    saveFlow(from, { step: 'server', action })
    const back = action.startsWith('ses:') ? 'sessions' : 'servers'
    await sendChoices(sock, jid, from, 'Pilih server.', [
        ...servers.map((server) => ({
            id: `srv|${action}|${server.serverId}`,
            title: serverName(server),
            description: server.status || '',
        })),
        { id: back, title: 'Kembali' },
    ], true)
}

const pickSession = async (sock, jid, from, action, server) => {
    const items = sessionsOf(server).filter((item) => item.instanceId)

    if (!items.length) {
        await sendText(sock, jid, `Daftar sesi ${serverName(server)} belum ada.`)
        await showMenu(sock, jid, from, 'sessions')
        return
    }

    saveFlow(from, { step: 'session', action, serverId: server.serverId, serverLabel: serverName(server) })
    await sendChoices(sock, jid, from, `Pilih sesi ${serverName(server)}.`, [
        ...items.slice(0, 99).map((item) => ({
            id: `ses|${action}|${server.serverId}|${item.instanceId}`,
            title: String(item.instanceId),
            description: `${item.status || ''} ${sizeOf(item.bytes)}`,
        })),
        { id: 'sessions', title: 'Kembali' },
    ], true)
}

const pickAlert = async (sock, jid, from) => {
    const alerts = await db().collection('alerts').find({ status: 'open' }).sort({ openedAt: -1 }).limit(30).toArray()

    if (!alerts.length) {
        await sendText(sock, jid, 'Tidak ada alert terbuka.')
        await showMenu(sock, jid, from, 'alerts')
        return
    }

    await sendChoices(sock, jid, from, 'Pilih alert yang ditutup.', [
        ...alerts.map((alert) => ({
            id: `al|${alert.serverName || ''}|${alert.kind || ''}`,
            title: clip(`${alert.serverName || 'server'} ${alert.kind || ''}`, 24),
            description: clip(alert.message || '', 72),
        })),
        { id: 'alerts', title: 'Kembali' },
    ], true)
}

const confirm = async (sock, jid, from, word, preview) => {
    saveFlow(from, { step: 'confirm', word })
    await sendChoices(sock, jid, from, preview, [
        { id: `ok|${word}`, title: 'Lanjut' },
        { id: 'cancel', title: 'Batal' },
    ], false)
}

const sessionDetail = async (server, instanceId) => {
    const item = sessionsOf(server).find((row) => String(row.instanceId) === String(instanceId))
    const meta = await db().collection('session_meta').findOne({ serverId: server.serverId, instanceId: String(instanceId) })
    const status = item?.status || (item?.connected ? 'connected' : 'tidak ada di cache')
    return `${instanceId} di ${serverName(server)}: ${status}, ${sizeOf(item?.bytes)}, terakhir terhubung ${indoTime(meta?.lastConnectedAt)}, reconnect ${meta?.reconnectCount || 0}.`
}

const commandFor = (action, serverLabel, instanceId, extra) => {
    const name = serverLabel

    if (action === 'ses:restart') return `restart sesi ${instanceId}`
    if (action === 'ses:connect') return `sambungkan ${instanceId}`
    if (action === 'ses:disconnect') return `putuskan ${instanceId}`
    if (action === 'ses:logout') return `logout ${instanceId}`
    if (action === 'ses:bulk') return `restart semua sesi ${name}`
    if (action === 'srv:refresh') return `muat ulang ${name}`
    if (action === 'srv:test') return `uji koneksi ${name}`
    if (action === 'srv:pm2') return `restart pm2 ${name}`
    if (action === 'srv:on') return `aktifkan pemantauan ${name}`
    if (action === 'srv:off') return `nonaktifkan pemantauan ${name}`
    if (action === 'srv:revoke') return `cabut akses ${name}`
    if (action === 'srv:reset') return `reset server ${name}`
    if (action === 'srv:rename') return `ubah nama ${name} menjadi ${extra}`
    if (action === 'al:close') return `tutup alert ${name} ${extra}`
    return ''
}

const runAsk = async (ask, question) => {
    const answer = await ask(question)
    return answer || 'Perintah tidak dikenali.'
}

const after = async (sock, jid, from, text, menu) => {
    await sendText(sock, jid, text)
    await showMenu(sock, jid, from, menu)
}

const handleWaTurn = async ({ sock, jid, from, text, choiceId, ask }) => {
    const raw = String(choiceId || '').trim()
    const typed = String(text || '').trim()
    const flow = flowOf(from)
    let id = raw

    if (!id && flow.options.length && /^\d+$/.test(typed)) {
        id = flow.options[Number(typed) - 1] || ''
    }

    if (!id && menuWord.test(typed)) {
        id = 'menu'
    }

    if (!id && flow.step === 'ask') {
        clearFlow(from)
        await after(sock, jid, from, await runAsk(ask, typed), 'menu')
        return true
    }

    if (!id && flow.step === 'rename') {
        const question = commandFor('srv:rename', flow.serverLabel, '', typed)
        const answer = await runAsk(ask, question)
        await confirm(sock, jid, from, 'SIMPAN', answer)
        return true
    }

    if (!id) {
        return false
    }

    if (id === 'cancel') {
        cancelPending(`chat:${from}`)
        clearFlow(from)
        await after(sock, jid, from, 'Dibatalkan.', 'menu')
        return true
    }

    if (id.startsWith('ok|')) {
        const word = id.slice(3)
        clearFlow(from)
        await after(sock, jid, from, await runAsk(ask, word), 'menu')
        return true
    }

    if (id === 'servers') {
        clearFlow(from)
        await showServerList(sock, jid, from)
        return true
    }

    if (menus[id]) {
        clearFlow(from)
        await showMenu(sock, jid, from, id)
        return true
    }

    if (id === 'summary') {
        clearFlow(from)
        await showSummary(sock, jid, from)
        return true
    }

    if (id === 'ask') {
        saveFlow(from, { step: 'ask', options: [] })
        await sendText(sock, jid, 'Tulis pertanyaan monitoring. Contoh: server 11 yang terhubung berapa?')
        return true
    }

    if (id === 'ses:up' || id === 'ses:down') {
        await listSessions(sock, jid, from, id === 'ses:up')
        return true
    }

    if (id === 'srv:list') {
        await showServers(sock, jid, from)
        return true
    }

    if (id === 'al:open') {
        await showAlerts(sock, jid, from)
        return true
    }

    if (id === 'al:close') {
        await pickAlert(sock, jid, from)
        return true
    }

    if (needsServer.has(id)) {
        await pickServer(sock, jid, from, id)
        return true
    }

    if (id.startsWith('srv|')) {
        const [, action, serverId] = id.split('|')
        const server = (await loadServers()).find((item) => item.serverId === serverId)

        if (!server) {
            await after(sock, jid, from, 'Server tidak ditemukan.', 'menu')
            return true
        }

        if (needsSession.has(action)) {
            await pickSession(sock, jid, from, action, server)
            return true
        }

        if (action === 'srv:rename') {
            saveFlow(from, { step: 'rename', serverLabel: serverName(server), options: [] })
            await sendText(sock, jid, `Ketik nama baru untuk ${serverName(server)}.`)
            return true
        }

        const question = commandFor(action, serverName(server))
        const answer = await runAsk(ask, question)

        if (confirmWord[action]) {
            await confirm(sock, jid, from, confirmWord[action], answer)
            return true
        }

        await after(sock, jid, from, answer, action.startsWith('ses:') ? 'sessions' : 'servers')
        return true
    }

    if (id.startsWith('ses|')) {
        const [, action, serverId, instanceId] = id.split('|')
        const server = (await loadServers()).find((item) => item.serverId === serverId)

        if (!server || !instanceId) {
            await after(sock, jid, from, 'Sesi tidak ditemukan.', 'sessions')
            return true
        }

        if (action === 'ses:detail') {
            await after(sock, jid, from, await sessionDetail(server, instanceId), 'sessions')
            return true
        }

        const question = commandFor(action, serverName(server), instanceId)
        const answer = await runAsk(ask, question)

        if (confirmWord[action]) {
            await confirm(sock, jid, from, confirmWord[action], answer)
            return true
        }

        await after(sock, jid, from, answer, 'sessions')
        return true
    }

    if (id.startsWith('al|')) {
        const [, name, kind] = id.split('|')
        await after(sock, jid, from, await runAsk(ask, commandFor('al:close', name, '', kind)), 'alerts')
        return true
    }

    return false
}

export { handleWaTurn }
