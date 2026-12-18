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

const groups = {
    hub: [
        ['group:sesi', 'Sesi'],
        ['group:server', 'Kelola server'],
        ['group:alert', 'Alert'],
        ['servers', 'Ganti server'],
        ['menu', 'Menu utama'],
    ],
    sesi: [
        ['go:up', 'Terhubung'],
        ['go:down', 'Putus'],
        ['go:detail', 'Detail sesi'],
        ['go:restart', 'Restart sesi'],
        ['go:connect', 'Sambungkan'],
        ['go:disconnect', 'Putuskan'],
        ['go:logout', 'Logout'],
        ['go:bulk', 'Restart semua'],
        ['group:hub', 'Kembali'],
    ],
    server: [
        ['go:status', 'Status'],
        ['go:refresh', 'Muat ulang'],
        ['go:test', 'Uji koneksi'],
        ['go:pm2', 'Restart PM2'],
        ['go:on', 'Pantau hidup'],
        ['go:off', 'Pantau mati'],
        ['go:rename', 'Ubah nama'],
        ['go:revoke', 'Cabut akses'],
        ['go:reset', 'Reset server'],
        ['group:hub', 'Kembali'],
    ],
    alert: [
        ['go:alert', 'Tutup alert'],
        ['group:hub', 'Kembali'],
    ],
}

const groupOfAction = {
    up: 'sesi',
    down: 'sesi',
    detail: 'sesi',
    restart: 'sesi',
    connect: 'sesi',
    disconnect: 'sesi',
    logout: 'sesi',
    bulk: 'sesi',
    status: 'server',
    refresh: 'server',
    test: 'server',
    pm2: 'server',
    on: 'server',
    off: 'server',
    rename: 'server',
    revoke: 'server',
    reset: 'server',
    alert: 'alert',
}

const titles = {
    menu: 'Monitoring WAGW. Pilih menu.',
    alerts: 'Alert terbuka. Untuk menutup alert, pilih server lalu Tutup alert.',
}

const menuWord = /^(menu|halo|hai|hi|mulai|start)$/i
const needsSession = new Set(['detail', 'restart', 'connect', 'disconnect', 'logout'])
const confirmWord = { logout: 'LOGOUT', bulk: 'RESTART', revoke: 'REVOKE', reset: 'RESET', rename: 'SIMPAN' }

const flowOf = (from) => flows.get(from) || { step: '', action: '', serverId: '', serverLabel: '', serverAt: 0, options: [], picks: [], pickNames: [] }

const saveFlow = (from, patch) => {
    const next = { ...flowOf(from), ...patch }
    flows.set(from, next)
    return next
}

const dropServer = (from) => flows.delete(from)

const loadServers = () => db().collection('servers').find({ revoked: { $ne: true } }).sort({ name: 1 }).limit(100).toArray()

const sessionsOf = (server) => (Array.isArray(server.cache?.sessions) ? server.cache.sessions : [])

const sendText = (sock, jid, text) => sock.sendMessage(jid, { text: clip(text, 3500) })

const buttonLimit = 10

const choiceBody = (body, rows) => {
    const details = rows
        .filter((item) => item.description)
        .map((item) => `${item.title}: ${item.description}`)
        .join('\n')

    return clip(details ? `${body}\n${details}` : body, 1024)
}

const sendButtons = (sock, jid, body, rows) => sock.sendMessage(jid, {
    interactive: {
        body: clip(body, 1024),
        footer: 'WAGW Monitoring',
        nativeFlow: {
            buttons: rows.map((item) => ({ type: 'quick_reply', id: item.id, text: clip(item.label || item.title, 20) })),
        },
    },
})

const sendNumbered = async (sock, jid, from, body, rows) => {
    saveFlow(from, { options: rows.map((item) => item.id) })
    const lines = rows.map((item, index) => `${index + 1}. ${item.title}${item.description ? ` — ${item.description}` : ''}`)
    await sendText(sock, jid, `${body}\n${lines.join('\n')}\nBalas dengan nomor.`)
}

const sendChoices = async (sock, jid, from, body, items) => {
    const rows = items.filter((item) => item.id && item.title).slice(0, 100)

    if (!rows.length) {
        await sendText(sock, jid, body)
        return
    }

    if (rows.length > buttonLimit * 3) {
        await sendNumbered(sock, jid, from, body, rows)
        return
    }

    const chunks = []

    for (let index = 0; index < rows.length; index += buttonLimit) {
        chunks.push(rows.slice(index, index + buttonLimit))
    }

    try {
        for (let index = 0; index < chunks.length; index += 1) {
            await sendButtons(sock, jid, index === 0 ? choiceBody(body, rows) : 'Pilihan lainnya.', chunks[index])
        }

        saveFlow(from, { options: [] })
    } catch {
        await sendNumbered(sock, jid, from, body, rows)
    }
}

const showMenu = (sock, jid, from, name) => sendChoices(
    sock,
    jid,
    from,
    titles[name] || titles.menu,
    (menus[name] || menus.menu).map(([id, title]) => ({ id, title })),
)

const serverTitle = (server) => server.displayName || server.name || server.hostname || server.ip || 'Server'

const showServerPicker = async (sock, jid, from) => {
    const servers = (await loadServers()).slice(0, 99)

    if (!servers.length) {
        await sendText(sock, jid, 'Belum ada server.')
        await showMenu(sock, jid, from, 'menu')
        return
    }

    const names = servers.map(serverTitle)
    const shared = new Set(names.filter((title, index) => names.indexOf(title) !== index))
    const rows = servers.map((server, index) => {
        const title = names[index]
        const mark = shared.has(title) ? (server.ip || server.hostname || '') : ''

        return {
            id: `s${index}`,
            title,
            description: [server.status || 'unknown', mark, indoTime(server.lastHeartbeatAt)].filter(Boolean).join(' · '),
        }
    })

    saveFlow(from, { step: 'pick-server', action: '', picks: servers.map((server) => server.serverId), pickNames: names })
    await sendChoices(sock, jid, from, 'Pilih server yang akan dikelola.', [
        ...rows,
        { id: 'menu', title: 'Menu utama' },
    ])
}

const showGroup = async (sock, jid, from, server, name = 'hub') => {
    const rows = groups[name] || groups.hub
    const body = name === 'hub'
        ? `Server ${serverTitle(server)} (${server.status || 'unknown'}). Pilih kelompok.`
        : `${name === 'sesi' ? 'Sesi' : name === 'server' ? 'Kelola server' : 'Alert'} ${serverTitle(server)}.`

    saveFlow(from, { step: 'ready', action: '', group: rows === groups.hub ? 'hub' : name })
    await sendChoices(sock, jid, from, body, rows.map(([id, title]) => ({ id, title })))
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
    await showGroup(sock, jid, from, server, 'sesi')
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
    await showGroup(sock, jid, from, server, 'server')
}

const pickSession = async (sock, jid, from, action, server) => {
    const items = sessionsOf(server).filter((item) => item.instanceId)

    if (!items.length) {
        await sendText(sock, jid, `Daftar sesi ${serverName(server)} belum ada.`)
        await showGroup(sock, jid, from, server, 'sesi')
        return
    }

    saveFlow(from, { step: 'session', action })
    await sendChoices(sock, jid, from, `Pilih sesi ${serverName(server)}.`, [
        ...items.slice(0, 99).map((item) => ({
            id: `ses|${action}|${item.instanceId}`,
            title: String(item.instanceId),
            description: `${item.status || ''} ${sizeOf(item.bytes)}`,
        })),
        { id: 'group:sesi', title: 'Kembali' },
    ])
}

const pickAlert = async (sock, jid, from, server) => {
    const alerts = await db().collection('alerts').find({ serverId: server.serverId, status: 'open' }).sort({ openedAt: -1 }).limit(30).toArray()

    if (!alerts.length) {
        await sendText(sock, jid, `Tidak ada alert terbuka di ${serverName(server)}.`)
        await showGroup(sock, jid, from, server, 'alert')
        return
    }

    await sendChoices(sock, jid, from, `Pilih alert ${serverName(server)} yang ditutup.`, [
        ...alerts.map((alert) => ({
            id: `al|${alert.kind || 'alert'}`,
            title: clip(alert.kind || 'alert', 24),
            description: clip(alert.message || '', 72),
        })),
        { id: 'group:alert', title: 'Kembali' },
    ])
}

const confirm = async (sock, jid, from, word, preview) => {
    saveFlow(from, { step: 'confirm', word })
    await sendChoices(sock, jid, from, preview, [
        { id: `ok|${word}`, title: 'Lanjut' },
        { id: 'cancel', title: 'Batal' },
    ])
}

const sessionDetail = async (server, instanceId) => {
    const item = sessionsOf(server).find((row) => String(row.instanceId) === String(instanceId))
    const meta = await db().collection('session_meta').findOne({ serverId: server.serverId, instanceId: String(instanceId) })
    const status = item?.status || (item?.connected ? 'connected' : 'tidak ada di cache')
    return `${instanceId} di ${serverName(server)}: ${status}, ${sizeOf(item?.bytes)}, terakhir terhubung ${indoTime(meta?.lastConnectedAt)}, reconnect ${meta?.reconnectCount || 0}.`
}

const commandFor = (action, serverId, instanceId, extra) => {
    if (action === 'restart') return `restart sesi ${instanceId} ${serverId}`
    if (action === 'connect') return `sambungkan ${instanceId} ${serverId}`
    if (action === 'disconnect') return `putuskan ${instanceId} ${serverId}`
    if (action === 'logout') return `logout ${instanceId} ${serverId}`
    if (action === 'bulk') return `restart semua sesi ${serverId}`
    if (action === 'refresh') return `muat ulang ${serverId}`
    if (action === 'test') return `uji koneksi ${serverId}`
    if (action === 'pm2') return `restart pm2 ${serverId}`
    if (action === 'on') return `aktifkan pemantauan ${serverId}`
    if (action === 'off') return `nonaktifkan pemantauan ${serverId}`
    if (action === 'revoke') return `cabut akses ${serverId}`
    if (action === 'reset') return `reset server ${serverId}`
    if (action === 'rename') return `ubah nama ${serverId} menjadi ${extra}`
    if (action === 'alert') return `tutup alert ${serverId} ${extra}`
    return ''
}

const runAsk = async (ask, question) => {
    const answer = await ask(question)
    return answer || 'Perintah tidak dikenali.'
}

const leaveStep = (from) => saveFlow(from, { step: '', action: '', word: '', options: [] })

const returnHere = async (sock, jid, from, text, group) => {
    await sendText(sock, jid, text)
    const server = await resolveServer(from)

    if (server) {
        await showGroup(sock, jid, from, server, group || flowOf(from).group || 'hub')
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

    const question = commandFor(action, server.serverId)
    const answer = await runAsk(ask, question)

    if (confirmWord[action]) {
        await confirm(sock, jid, from, confirmWord[action], answer)
        return
    }

    await returnHere(sock, jid, from, answer, groupOfAction[action] || 'hub')
}

const handleWaTurn = async ({ sock, jid, from, text, choiceId, ask }) => {
    const raw = String(choiceId || '').trim()
    const typed = String(text || '').trim()
    const flow = flowOf(from)
    let id = raw

    if (!id && flow.options.length && /^\d+$/.test(typed)) {
        id = flow.options[Number(typed) - 1] || ''
    }

    if (!id && flow.step === 'pick-server' && Array.isArray(flow.pickNames)) {
        const wanted = typed.toLowerCase()
        const hits = flow.pickNames
            .map((name, index) => ({ name, index }))
            .filter((item) => item.name.toLowerCase() === wanted || clip(item.name, 20).toLowerCase() === wanted)

        if (hits.length === 1) {
            id = `s${hits[0].index}`
        }
    }

    if (!id && flow.step !== 'rename' && menuWord.test(typed)) {
        id = 'menu'
    }

    if (id && flow.step === 'pick-server' && !/^s\d+$/.test(id) && !id.startsWith('use|') && Array.isArray(flow.pickNames)) {
        const wanted = id.toLowerCase()
        const hits = flow.pickNames
            .map((name, index) => ({ name, index }))
            .filter((item) => item.name.toLowerCase() === wanted || clip(item.name, 20).toLowerCase() === wanted)

        if (hits.length === 1) {
            id = `s${hits[0].index}`
        }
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

        const answer = await runAsk(ask, commandFor('rename', server.serverId, '', typed))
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
            await showGroup(sock, jid, from, server, flow.group || 'hub')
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

    if (/^s\d+$/.test(id) || id.startsWith('use|')) {
        const picks = flowOf(from).picks || []
        const pickedId = id.startsWith('use|') ? id.slice(3) : picks[Number(id.slice(1))]
        const servers = await loadServers()
        const exact = servers.find((item) => item.serverId === pickedId)
        const partial = pickedId
            ? servers.filter((item) => String(item.serverId).startsWith(pickedId))
            : []
        const server = exact || (partial.length === 1 ? partial[0] : null)

        if (!server) {
            await sendText(sock, jid, 'Server tidak ditemukan. Pilih server lagi.')
            await showServerPicker(sock, jid, from)
            return true
        }

        rememberServer(from, server)
        await showGroup(sock, jid, from, server, 'hub')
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

    if (id === 'features' || id.startsWith('group:')) {
        const server = await needServer(sock, jid, from)
        const name = id === 'features' ? 'hub' : id.slice(6)

        if (server) {
            await showGroup(sock, jid, from, server, groups[name] ? name : 'hub')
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
            await returnHere(sock, jid, from, 'Sesi tidak ditemukan.', 'sesi')
            return true
        }

        if (action === 'detail') {
            await returnHere(sock, jid, from, await sessionDetail(server, instanceId), 'sesi')
            return true
        }

        const question = commandFor(action, server.serverId, instanceId)
        const answer = await runAsk(ask, question)

        if (confirmWord[action]) {
            await confirm(sock, jid, from, confirmWord[action], answer)
            return true
        }

        await returnHere(sock, jid, from, answer, 'sesi')
        return true
    }

    if (id.startsWith('al|')) {
        const server = await needServer(sock, jid, from)

        if (!server) {
            return true
        }

        const kind = id.slice(3)
        await returnHere(sock, jid, from, await runAsk(ask, commandFor('alert', server.serverId, '', kind)), 'alert')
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
