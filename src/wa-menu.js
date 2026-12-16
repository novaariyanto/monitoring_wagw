import { cancelPending } from './commands.js'
import { db } from './db.js'

const flows = new Map()
const serverTtl = 15 * 60 * 1000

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
        ['servers', 'Server'],
        ['alerts', 'Alert'],
        ['ask', 'Tanya'],
    ],
    alerts: [
        ['al:open', 'Alert terbuka'],
        ['menu', 'Kembali'],
    ],
}

const features = [
    ['go:status', 'Status'],
    ['go:up', 'Sesi terhubung'],
    ['go:down', 'Sesi putus'],
    ['go:detail', 'Detail sesi'],
    ['go:restart', 'Restart sesi'],
    ['go:connect', 'Sambungkan'],
    ['go:disconnect', 'Putuskan'],
    ['go:logout', 'Logout'],
    ['go:bulk', 'Restart semua'],
    ['go:refresh', 'Muat ulang'],
    ['go:test', 'Uji koneksi'],
    ['go:pm2', 'Restart PM2'],
    ['go:on', 'Pantau hidup'],
    ['go:off', 'Pantau mati'],
    ['go:alert', 'Tutup alert'],
    ['go:revoke', 'Cabut akses'],
    ['go:reset', 'Reset server'],
    ['go:rename', 'Ubah nama'],
    ['servers', 'Ganti server'],
    ['menu', 'Menu utama'],
]

const titles = {
    menu: 'Monitoring WAGW. Pilih menu.',
    alerts: 'Alert terbuka. Untuk menutup alert, pilih server lalu Tutup alert.',
}

const menuWord = /^(menu|halo|hai|hi|mulai|start)$/i
const needsSession = new Set(['detail', 'restart', 'connect', 'disconnect', 'logout'])
const confirmWord = { logout: 'LOGOUT', bulk: 'RESTART', revoke: 'REVOKE', reset: 'RESET', rename: 'SIMPAN' }

const flowOf = (from) => flows.get(from) || { step: '', action: '', serverId: '', serverLabel: '', serverAt: 0, options: [] }

const saveFlow = (from, patch) => {
    const next = { ...flowOf(from), ...patch }
    flows.set(from, next)
    return next
}

const dropServer = (from) => flows.delete(from)

const loadServers = () => db().collection('servers').find({ revoked: { $ne: true } }).sort({ name: 1 }).limit(100).toArray()

const sessionsOf = (server) => (Array.isArray(server.cache?.sessions) ? server.cache.sessions : [])

const sendText = (sock, jid, text) => sock.sendMessage(jid, { text: clip(text, 3500) })

const sendChoices = async (sock, jid, from, body, items, asList, sectionTitle = 'Pilihan') => {
    const rows = items.filter((item) => item.id && item.title).slice(0, asList ? 100 : 10)

    try {
        if (asList || rows.length > 10) {
            const sections = []

            for (let index = 0; index < rows.length; index += 10) {
                sections.push({
                    title: clip(sections.length ? `${sectionTitle} ${sections.length + 1}` : sectionTitle, 24),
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

const showServerPicker = async (sock, jid, from) => {
    const servers = await loadServers()

    if (!servers.length) {
        await sendText(sock, jid, 'Belum ada server.')
        await showMenu(sock, jid, from, 'menu')
        return
    }

    saveFlow(from, { step: 'pick-server', action: '' })
    await sendChoices(sock, jid, from, 'Pilih server yang akan dikelola.', [
        ...servers.slice(0, 99).map((server) => ({
            id: `use|${server.serverId}`,
            title: serverName(server),
            description: `${server.status || 'unknown'} · ${indoTime(server.lastHeartbeatAt)}`,
        })),
        { id: 'menu', title: 'Menu utama' },
    ], true, 'Server')
}

const showFeatures = async (sock, jid, from, server) => {
    saveFlow(from, { step: 'ready', action: '' })
    await sendChoices(
        sock,
        jid,
        from,
        `Server ${serverName(server)} (${server.status || 'unknown'}). Pilih fitur.`,
        features.map(([id, title]) => ({ id, title })),
        true,
        'Fitur',
    )
}

const resolveServer = async (from) => {
    const flow = flowOf(from)

    if (!flow.serverId || !flow.serverAt || Date.now() - flow.serverAt > serverTtl) {
        return null
    }

    const server = (await loadServers()).find((item) => item.serverId === flow.serverId)

    if (!server) {
        dropServer(from)
        return null
    }

    saveFlow(from, { serverLabel: serverName(server), serverAt: Date.now() })
    return server
}

const needServer = async (sock, jid, from) => {
    const flow = flowOf(from)
    const known = Boolean(flow.serverId)
    const fresh = known && Date.now() - Number(flow.serverAt || 0) <= serverTtl
    const server = await resolveServer(from)

    if (server) {
        return server
    }

    const text = known && fresh
        ? 'Server yang dipilih tidak tersedia. Pilih server lagi.'
        : 'Pilih server dulu. Konteks server belum ada atau sudah kedaluwarsa.'
    await sendText(sock, jid, text)
    await showServerPicker(sock, jid, from)
    return null
}

const rememberServer = (from, server) => saveFlow(from, {
    serverId: server.serverId,
    serverLabel: serverName(server),
    serverAt: Date.now(),
    step: 'ready',
    action: '',
    word: '',
    options: [],
})

const listSessions = async (sock, jid, from, server, connected) => {
    const items = sessionsOf(server).filter((item) => connected
        ? item.connected || item.status === 'connected'
        : item.status === 'disconnected')
    const text = items.length
        ? items.map((item) => `${item.instanceId} ${item.status || ''} ${sizeOf(item.bytes)}`).join('\n')
        : (connected ? 'Tidak ada sesi terhubung.' : 'Tidak ada sesi putus.')

    await sendText(sock, jid, text)
    await showFeatures(sock, jid, from, server)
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

const showStatus = async (sock, jid, from, server) => {
    const connected = Number(server.sessions?.connected || 0)
    const disconnected = Number(server.sessions?.disconnected || 0)
    await sendText(sock, jid, `${serverName(server)}: ${server.status || 'unknown'}, heartbeat ${indoTime(server.lastHeartbeatAt)}. Sesi terhubung ${connected}, putus ${disconnected}.`)
    await showFeatures(sock, jid, from, server)
}

const pickSession = async (sock, jid, from, action, server) => {
    const items = sessionsOf(server).filter((item) => item.instanceId)

    if (!items.length) {
        await sendText(sock, jid, `Daftar sesi ${serverName(server)} belum ada.`)
        await showFeatures(sock, jid, from, server)
        return
    }

    saveFlow(from, { step: 'session', action })
    await sendChoices(sock, jid, from, `Pilih sesi ${serverName(server)}.`, [
        ...items.slice(0, 99).map((item) => ({
            id: `ses|${action}|${item.instanceId}`,
            title: String(item.instanceId),
            description: `${item.status || ''} ${sizeOf(item.bytes)}`,
        })),
        { id: 'features', title: 'Kembali' },
    ], true, 'Sesi')
}

const pickAlert = async (sock, jid, from, server) => {
    const alerts = await db().collection('alerts').find({ serverId: server.serverId, status: 'open' }).sort({ openedAt: -1 }).limit(30).toArray()

    if (!alerts.length) {
        await sendText(sock, jid, `Tidak ada alert terbuka di ${serverName(server)}.`)
        await showFeatures(sock, jid, from, server)
        return
    }

    await sendChoices(sock, jid, from, `Pilih alert ${serverName(server)} yang ditutup.`, [
        ...alerts.map((alert) => ({
            id: `al|${alert.kind || 'alert'}`,
            title: clip(alert.kind || 'alert', 24),
            description: clip(alert.message || '', 72),
        })),
        { id: 'features', title: 'Kembali' },
    ], true, 'Alert')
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

    if (action === 'restart') return `restart sesi ${instanceId} ${name}`
    if (action === 'connect') return `sambungkan ${instanceId} ${name}`
    if (action === 'disconnect') return `putuskan ${instanceId} ${name}`
    if (action === 'logout') return `logout ${instanceId} ${name}`
    if (action === 'bulk') return `restart semua sesi ${name}`
    if (action === 'refresh') return `muat ulang ${name}`
    if (action === 'test') return `uji koneksi ${name}`
    if (action === 'pm2') return `restart pm2 ${name}`
    if (action === 'on') return `aktifkan pemantauan ${name}`
    if (action === 'off') return `nonaktifkan pemantauan ${name}`
    if (action === 'revoke') return `cabut akses ${name}`
    if (action === 'reset') return `reset server ${name}`
    if (action === 'rename') return `ubah nama ${name} menjadi ${extra}`
    if (action === 'alert') return `tutup alert ${name} ${extra}`
    return ''
}

const runAsk = async (ask, question) => {
    const answer = await ask(question)
    return answer || 'Perintah tidak dikenali.'
}

const leaveStep = (from) => saveFlow(from, { step: '', action: '', word: '', options: [] })

const returnHere = async (sock, jid, from, text) => {
    await sendText(sock, jid, text)
    const server = await resolveServer(from)

    if (server) {
        await showFeatures(sock, jid, from, server)
        return
    }

    await showServerPicker(sock, jid, from)
}

const runFeature = async (sock, jid, from, action, ask) => {
    const server = await needServer(sock, jid, from)

    if (!server) {
        return
    }

    const label = serverName(server)

    if (action === 'status') {
        await showStatus(sock, jid, from, server)
        return
    }

    if (action === 'up' || action === 'down') {
        await listSessions(sock, jid, from, server, action === 'up')
        return
    }

    if (needsSession.has(action)) {
        await pickSession(sock, jid, from, action, server)
        return
    }

    if (action === 'alert') {
        await pickAlert(sock, jid, from, server)
        return
    }

    if (action === 'rename') {
        saveFlow(from, { step: 'rename', options: [] })
        await sendText(sock, jid, `Ketik nama baru untuk ${label}.`)
        return
    }

    const question = commandFor(action, label)
    const answer = await runAsk(ask, question)

    if (confirmWord[action]) {
        await confirm(sock, jid, from, confirmWord[action], answer)
        return
    }

    await returnHere(sock, jid, from, answer)
}

const handleWaTurn = async ({ sock, jid, from, text, choiceId, ask }) => {
    const raw = String(choiceId || '').trim()
    const typed = String(text || '').trim()
    const flow = flowOf(from)
    let id = raw

    if (!id && flow.options.length && /^\d+$/.test(typed)) {
        id = flow.options[Number(typed) - 1] || ''
    }

    if (!id && flow.step !== 'rename' && menuWord.test(typed)) {
        id = 'menu'
    }

    if (!id && flow.step === 'ask') {
        leaveStep(from)
        await sendText(sock, jid, await runAsk(ask, typed))
        await showMenu(sock, jid, from, 'menu')
        return true
    }

    if (!id && flow.step === 'rename') {
        const server = await needServer(sock, jid, from)

        if (!server) {
            return true
        }

        if (typed.length < 2) {
            await sendText(sock, jid, 'Nama minimal 2 karakter.')
            return true
        }

        const answer = await runAsk(ask, commandFor('rename', serverName(server), '', typed))
        await confirm(sock, jid, from, 'SIMPAN', answer)
        return true
    }

    if (!id) {
        return false
    }

    if (id === 'cancel') {
        cancelPending(`chat:${from}`)
        leaveStep(from)
        await sendText(sock, jid, 'Dibatalkan.')
        const server = await resolveServer(from)

        if (server) {
            await showFeatures(sock, jid, from, server)
        } else {
            await showMenu(sock, jid, from, 'menu')
        }

        return true
    }

    if (id.startsWith('ok|')) {
        const word = id.slice(3)
        leaveStep(from)
        await returnHere(sock, jid, from, await runAsk(ask, word))
        return true
    }

    if (id.startsWith('use|')) {
        const serverId = id.slice(3)
        const server = (await loadServers()).find((item) => item.serverId === serverId)

        if (!server) {
            await sendText(sock, jid, 'Server tidak ditemukan.')
            await showServerPicker(sock, jid, from)
            return true
        }

        rememberServer(from, server)
        await showFeatures(sock, jid, from, server)
        return true
    }

    if (id === 'menu') {
        leaveStep(from)
        await showMenu(sock, jid, from, 'menu')
        return true
    }

    if (id === 'summary') {
        leaveStep(from)
        await showSummary(sock, jid, from)
        return true
    }

    if (id === 'ask') {
        saveFlow(from, { step: 'ask', action: '', options: [] })
        await sendText(sock, jid, 'Tulis pertanyaan monitoring. Contoh: server yang terhubung berapa?')
        return true
    }

    if (id === 'alerts') {
        leaveStep(from)
        await showMenu(sock, jid, from, 'alerts')
        return true
    }

    if (id === 'al:open') {
        await showAlerts(sock, jid, from)
        return true
    }

    if (id === 'servers') {
        await showServerPicker(sock, jid, from)
        return true
    }

    if (id === 'features') {
        const server = await needServer(sock, jid, from)

        if (server) {
            await showFeatures(sock, jid, from, server)
        }

        return true
    }

    if (id.startsWith('go:')) {
        await runFeature(sock, jid, from, id.slice(3), ask)
        return true
    }

    if (id.startsWith('ses|')) {
        const [, action, ...rest] = id.split('|')
        const instanceId = rest.join('|')
        const server = await needServer(sock, jid, from)

        if (!server) {
            return true
        }

        if (!instanceId) {
            await returnHere(sock, jid, from, 'Sesi tidak ditemukan.')
            return true
        }

        if (action === 'detail') {
            await returnHere(sock, jid, from, await sessionDetail(server, instanceId))
            return true
        }

        const question = commandFor(action, serverName(server), instanceId)
        const answer = await runAsk(ask, question)

        if (confirmWord[action]) {
            await confirm(sock, jid, from, confirmWord[action], answer)
            return true
        }

        await returnHere(sock, jid, from, answer)
        return true
    }

    if (id.startsWith('al|')) {
        const server = await needServer(sock, jid, from)

        if (!server) {
            return true
        }

        const kind = id.slice(3)
        const alert = await db().collection('alerts').findOne({ serverId: server.serverId, status: 'open', kind })
        const name = alert?.serverName || serverName(server)
        await returnHere(sock, jid, from, await runAsk(ask, commandFor('alert', name, '', kind)))
        return true
    }

    if (id.startsWith('srv|') || id.startsWith('srv:') || id.startsWith('ses:')) {
        await sendText(sock, jid, 'Pilih server dulu, lalu pilih fitur di submenu.')
        await showServerPicker(sock, jid, from)
        return true
    }

    return false
}

export { handleWaTurn }
