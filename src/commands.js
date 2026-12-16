import { randomUUID } from 'crypto'
import { ObjectId } from 'mongodb'
import { audit } from './audit.js'
import { db } from './db.js'
import { cleanString, httpError, isUuid, safeId } from './net.js'
import { allowed } from './permissions.js'
import { presence } from './presence.js'
import { getSettings } from './settings.js'
import { callAgent } from './wagw.js'

const verbs = [
    ['rename', /^(?:tolong |mohon )?ubah nama\b/],
    ['revoke', /^(?:tolong |mohon )?(?:cabut akses|revoke)\b/],
    ['reset', /^(?:tolong |mohon )?reset(?: server)?\b/],
    ['bulk', /^(?:tolong |mohon )?(?:restart semua sesi|bulk restart)\b/],
    ['pm2', /^(?:tolong |mohon )?restart pm2\b/],
    ['refresh', /^(?:tolong |mohon )?(?:muat ulang|refresh)(?: cache)?\b/],
    ['test', /^(?:tolong |mohon )?(?:uji koneksi|test koneksi)\b/],
    ['monitoring-off', /^(?:tolong |mohon )?nonaktifkan pemantauan\b/],
    ['monitoring-on', /^(?:tolong |mohon )?aktifkan pemantauan\b/],
    ['alert', /^(?:tolong |mohon )?tutup alert\b/],
    ['logout', /^(?:tolong |mohon )?(?:logout|keluarkan|logoutkan)\b/],
    ['disconnect', /^(?:tolong |mohon )?(?:putuskan|disconnect)\b/],
    ['connect', /^(?:tolong |mohon )?(?:sambungkan|hubungkan|connect)\b/],
    ['restart', /^(?:tolong |mohon )?(?:restart sesi|restart instance|restart)\b/],
]

const permissionOf = {
    bulk: 'sessions.manage',
    pm2: 'pm2.restart',
    refresh: 'servers.manage',
    test: 'servers.manage',
    'monitoring-off': 'servers.manage',
    'monitoring-on': 'servers.manage',
    alert: 'alerts.manage',
    revoke: 'servers.revoke',
    reset: 'servers.manage',
    rename: 'servers.manage',
    logout: 'sessions.manage',
    disconnect: 'sessions.manage',
    connect: 'sessions.manage',
    restart: 'sessions.manage',
}

const sessionPath = {
    logout: (id) => [`/sessions/${encodeURIComponent(id)}/logout`, { confirm: 'LOGOUT' }],
    disconnect: (id) => [`/sessions/${encodeURIComponent(id)}/disconnect`],
    connect: (id) => [`/sessions/${encodeURIComponent(id)}/connect`],
    restart: (id) => [`/sessions/${encodeURIComponent(id)}/restart`],
}

const wordsOf = (value) => String(value || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && !['sesi', 'instance', 'server', 'cache', 'alert', 'pm2', 'yang', 'di', 'pada', 'semua', 'koneksi'].includes(word))

const confirmWord = { logout: 'LOGOUT', bulk: 'RESTART', revoke: 'REVOKE', reset: 'RESET', rename: 'SIMPAN' }
const pending = new Map()

const interpretCommand = (question) => {
    const raw = String(question || '').replace(/\s+/g, ' ').trim()
    const text = raw.toLowerCase()
    const found = verbs.find(([, pattern]) => pattern.test(text))

    if (!found) {
        return null
    }

    return { action: found[0], rest: raw.replace(new RegExp(found[1].source, 'i'), '').trim() }
}

const holdCommand = (actor, question, action, preview) => {
    const word = confirmWord[action]
    pending.set(actor, { question, word, expires: Date.now() + 5 * 60 * 1000 })
    return `${preview} Ketik ${word} dalam 5 menit untuk melanjutkan.`
}

const serverName = (server) => server.displayName || server.name || server.hostname || server.serverId

const serverTokens = (server) => new Set(wordsOf(`${server.displayName} ${server.name} ${server.hostname} ${server.ip}`))

const loadSessions = async () => {
    const servers = await db().collection('servers').find().sort({ name: 1 }).toArray()
    const sessions = []

    for (const server of servers) {
        for (const item of server.cache?.sessions || []) {
            if (safeId(item.instanceId)) {
                sessions.push({ server, instanceId: String(item.instanceId), status: item.status || '' })
            }
        }
    }

    return { servers, sessions }
}

const pickServers = (servers, names) => {
    if (!names.length) {
        return servers
    }

    return servers.filter((server) => {
        const tokens = serverTokens(server)
        return names.every((name) => tokens.has(name) || [...tokens].some((token) => token.includes(name) && name.length >= 3))
    })
}

const takeServer = (servers, text) => {
    const raw = String(text || '')
    const id = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i)?.[0] || ''

    if (!id || !isUuid(id)) {
        return { server: null, missing: false, rest: raw }
    }

    const server = servers.find((item) => String(item.serverId).toLowerCase() === id.toLowerCase()) || null

    return { server, missing: !server, rest: raw.replace(id, ' ') }
}

const beginChatAction = async (actor, server, type, target) => {
    const idempotencyKey = cleanString(`chat:${actor}:${type}:${target}:${Math.floor(Date.now() / 60000)}`, 120)
    const existing = await db().collection('remote_actions').findOne({ idempotencyKey })

    if (existing) {
        return { action: existing, reused: true }
    }

    const action = {
        id: randomUUID(),
        idempotencyKey,
        serverId: server.serverId,
        serverName: serverName(server),
        type,
        target: cleanString(target, 200),
        status: 'running',
        remoteStatus: '',
        remoteActionId: '',
        error: '',
        actor: cleanString(actor, 40),
        meta: { source: 'chat' },
        createdAt: new Date(),
        updatedAt: new Date(),
    }

    try {
        await db().collection('remote_actions').insertOne(action)
    } catch (error) {
        if (error.code === 11000) {
            return { action: await db().collection('remote_actions').findOne({ idempotencyKey }), reused: true }
        }

        throw error
    }

    return { action, reused: false }
}

const finishChatAction = async (action, run) => {
    try {
        const data = await run()
        const next = {
            remoteActionId: data?.actionId || '',
            remoteStatus: data?.status || 'queued',
            status: data?.status === 'failed' ? 'failed' : 'running',
            updatedAt: new Date(),
        }
        await db().collection('remote_actions').updateOne({ id: action.id }, { $set: next })
        return { ...action, ...next }
    } catch (error) {
        await db().collection('remote_actions').updateOne({ id: action.id }, {
            $set: { status: 'failed', error: error.message, updatedAt: new Date() },
        })
        throw error
    }
}

const ensureActive = (server) => {
    if (server.revoked || server.monitoringEnabled === false) {
        throw httpError(403, `Pemantauan ${serverName(server)} tidak aktif.`)
    }
}

const oneServer = (matches, label) => {
    if (!matches.length) {
        throw httpError(404, 'Server tidak ditemukan.')
    }

    if (matches.length > 1) {
        throw httpError(422, `Sebutkan salah satu server: ${matches.map(serverName).join(', ')}.`)
    }

    return matches[0] || label
}

const runSession = async (actor, action, target) => {
    const server = target.server
    ensureActive(server)
    const inflight = await db().collection('remote_actions').findOne({
        serverId: server.serverId,
        target: target.instanceId,
        status: { $in: ['queued', 'running'] },
    })

    if (inflight) {
        throw httpError(409, `Aksi untuk sesi ${target.instanceId} masih berjalan.`)
    }

    const type = `session.${action}`
    const { action: row, reused } = await beginChatAction(actor, server, type, target.instanceId)

    if (!reused) {
        const [path, body] = sessionPath[action](target.instanceId)
        await finishChatAction(row, () => callAgent(server, 'POST', path, body))
    }

    await audit(null, type, { serverId: server.serverId, instanceId: target.instanceId, source: 'chat' }, actor)
    const verb = { logout: 'Logout', restart: 'Restart', connect: 'Connect', disconnect: 'Disconnect' }[action]
    return `${verb} sesi ${target.instanceId} di ${serverName(server)} dikirim.`
}

const runBulk = async (actor, targets) => {
    if (!targets.length || targets.length > 20) {
        throw httpError(422, 'Restart massal memakai 1 sampai 20 sesi.')
    }

    const groups = new Map()

    for (const target of targets) {
        ensureActive(target.server)
        const list = groups.get(target.server.serverId) || []
        list.push(target)
        groups.set(target.server.serverId, list)
    }

    const lines = []

    for (const list of groups.values()) {
        const server = list[0].server
        const instanceIds = [...new Set(list.map((item) => item.instanceId))]
        const { action, reused } = await beginChatAction(actor, server, 'session.bulk-restart', instanceIds.join(','))

        if (!reused) {
            await finishChatAction(action, () => callAgent(server, 'POST', '/sessions/bulk/restart', { instanceIds }))
        }

        lines.push(`${serverName(server)}: ${instanceIds.join(', ')}`)
    }

    await audit(null, 'session.bulk-restart', { count: targets.length, source: 'chat' }, actor)
    return `Restart massal dikirim. ${lines.join('. ')}`
}

const runPm2 = async (actor, server) => {
    ensureActive(server)
    const name = server.pm2?.name || server.cache?.pm2?.[0]?.name

    if (!name || name === 'all') {
        throw httpError(403, 'Restart hanya untuk proses PM2 WAGW server ini.')
    }

    const inflight = await db().collection('remote_actions').findOne({
        serverId: server.serverId,
        type: 'pm2.restart',
        status: { $in: ['queued', 'running'] },
    })

    if (inflight) {
        throw httpError(409, 'Restart PM2 sebelumnya belum selesai.')
    }

    const { action, reused } = await beginChatAction(actor, server, 'pm2.restart', name)

    if (!reused) {
        await finishChatAction(action, () => callAgent(server, 'POST', `/pm2/processes/${encodeURIComponent(name)}/restart`))
    }

    await audit(null, 'pm2.restart', { serverId: server.serverId, name, source: 'chat' }, actor)
    return `Restart PM2 ${name} di ${serverName(server)} dikirim.`
}

const runRefresh = async (actor, server) => {
    if (server.revoked) {
        throw httpError(403, 'Server telah dicabut.')
    }

    const patch = { managementCheckedAt: new Date() }
    let sessions
    let processes
    let logs

    try {
        ;[sessions, processes, logs] = await Promise.all([
            callAgent(server, 'GET', '/sessions'),
            callAgent(server, 'GET', '/pm2/processes'),
            callAgent(server, 'GET', '/logs'),
        ])
    } catch (error) {
        await db().collection('servers').updateOne({ serverId: server.serverId }, {
            $set: { ...patch, managementReachable: false, managementError: error.message },
        })
        throw error
    }

    patch.managementReachable = true
    patch.managementError = null
    patch['cache.sessions'] = Array.isArray(sessions) ? sessions : []
    patch['cache.sessionsAt'] = new Date()
    patch['cache.pm2'] = Array.isArray(processes) ? processes : []
    patch['cache.pm2At'] = new Date()
    patch['cache.logs'] = Array.isArray(logs) ? logs.slice(0, 100) : []
    patch['cache.logsAt'] = new Date()

    if (patch['cache.pm2'][0]) {
        patch.pm2 = patch['cache.pm2'][0]
    }

    await db().collection('servers').updateOne({ serverId: server.serverId }, { $set: patch })
    await audit(null, 'server.refresh', { serverId: server.serverId, source: 'chat' }, actor)
    return `Cache ${serverName(server)} dimuat ulang. ${patch['cache.sessions'].length} sesi.`
}

const runTest = async (actor, server) => {
    const health = await callAgent(server, 'GET', '/health')
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { managementReachable: true, managementError: null, managementCheckedAt: new Date() },
    })
    await audit(null, 'server.test', { serverId: server.serverId, source: 'chat' }, actor)
    return `Koneksi ${serverName(server)} berhasil${health?.status ? `, status ${health.status}` : ''}.`
}

const runMonitoring = async (actor, server, enabled) => {
    if (server.revoked) {
        throw httpError(403, 'Server yang dicabut tidak bisa diaktifkan dari chat.')
    }

    const settings = await getSettings()
    const next = presence({ ...server, monitoringEnabled: enabled }, settings.offlineThresholdSeconds || 90)
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { monitoringEnabled: enabled, status: next.status, health: next.health, updatedAt: new Date() },
    })
    await audit(null, enabled ? 'server.enable' : 'server.disable', { serverId: server.serverId, source: 'chat' }, actor)
    return `Pemantauan ${serverName(server)} ${enabled ? 'diaktifkan' : 'dinonaktifkan'}.`
}

const runAlert = async (actor, names, server) => {
    const query = { status: 'open', ...(server ? { serverId: server.serverId } : {}) }
    const alerts = await db().collection('alerts').find(query).sort({ openedAt: -1 }).limit(20).toArray()
    const matched = names.length
        ? alerts.filter((alert) => names.every((name) => `${alert.serverName} ${alert.kind} ${alert.message}`.toLowerCase().includes(name)))
        : alerts

    if (!matched.length) {
        throw httpError(404, 'Alert terbuka tidak ditemukan.')
    }

    if (matched.length > 1) {
        throw httpError(422, `Sebutkan alert yang ditutup: ${matched.map((alert) => `${alert.serverName} ${alert.kind}`).join(', ')}.`)
    }

    await db().collection('alerts').updateOne({ _id: new ObjectId(matched[0]._id), status: 'open' }, {
        $set: { status: 'resolved', resolvedAt: new Date(), resolveReason: 'ditutup dari chat', updatedAt: new Date() },
    })
    await audit(null, 'alert.resolve', { id: String(matched[0]._id), source: 'chat' }, actor)
    return `Alert ${matched[0].serverName} ${matched[0].kind} ditutup.`
}

const resetServer = async (actor, server) => {
    const serverId = server.serverId
    await db().collection('servers').deleteOne({ serverId })
    await db().collection('metrics').deleteMany({ serverId })
    await db().collection('alerts').deleteMany({ serverId })
    await db().collection('connection_events').deleteMany({ serverId })
    await db().collection('session_meta').deleteMany({ serverId })
    await audit(null, 'server.reset', { serverId, source: 'chat' }, actor)
    return `${serverName(server)} dihapus beserta riwayatnya.`
}

const runRevoke = async (actor, server) => {
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { revoked: true, status: 'revoked', monitoringEnabled: false, updatedAt: new Date() },
    })
    await audit(null, 'server.revoke', { serverId: server.serverId, source: 'chat' }, actor)
    return `Akses ${serverName(server)} dicabut.`
}

const runRename = async (actor, server, nextName) => {
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { displayName: nextName, updatedAt: new Date() },
    })
    await audit(null, 'server.update', { serverId: server.serverId, source: 'chat' }, actor)
    return `Nama ${serverName(server)} diubah menjadi ${nextName}.`
}

const runChatCommand = async ({ question, actor, permissions, confirmed }) => {
    const bare = String(question || '').trim().toUpperCase()

    if (!confirmed && Object.values(confirmWord).includes(bare)) {
        const job = pending.get(actor)

        if (!job || job.expires < Date.now()) {
            pending.delete(actor)
            return 'Tidak ada perintah yang menunggu konfirmasi.'
        }

        if (job.word !== bare) {
            return `Konfirmasi yang ditunggu adalah ${job.word}.`
        }

        pending.delete(actor)

        return runChatCommand({ question: job.question, actor, permissions, confirmed: true })
    }

    const command = interpretCommand(question)

    if (!command) {
        return ''
    }

    const user = { permissions: permissions || [] }

    if (!allowed(user, permissionOf[command.action])) {
        throw httpError(403, 'Tidak diizinkan menjalankan perintah itu.')
    }

    const { servers, sessions } = await loadSessions()
    const pinned = takeServer(servers, command.rest)

    if (pinned.missing) {
        throw httpError(404, 'Server tidak ditemukan.')
    }

    if (['revoke', 'reset', 'rename'].includes(command.action)) {
        const source = command.action === 'rename' ? command.rest.split(/\s+(?:menjadi|jadi)\s+/i)[0] : command.rest
        const serverWords = wordsOf(pinned.server ? pinned.rest : source)
        const wanted = pinned.server ? [pinned.server] : pickServers(servers, serverWords)
        const server = oneServer(serverWords.length || pinned.server ? wanted : (servers.length === 1 ? servers : wanted))

        if (command.action === 'rename') {
            const parts = command.rest.split(/\s+(?:menjadi|jadi)\s+/i)
            const nextName = cleanString(parts.slice(1).join(' menjadi '), 120)

            if (parts.length < 2 || nextName.length < 2) {
                throw httpError(422, 'Gunakan: ubah nama <server> menjadi <nama baru>.')
            }

            if (!confirmed) {
                return holdCommand(actor, question, 'rename', `Ubah nama ${serverName(server)} menjadi ${nextName}.`)
            }

            return runRename(actor, server, nextName)
        }

        if (!confirmed) {
            const preview = command.action === 'reset'
                ? `Reset menghapus ${serverName(server)} beserta riwayatnya.`
                : `Cabut akses ${serverName(server)}. Server ini tidak bisa aktif lagi lewat heartbeat.`
            return holdCommand(actor, question, command.action, preview)
        }

        return command.action === 'reset' ? resetServer(actor, server) : runRevoke(actor, server)
    }

    const words = wordsOf(pinned.rest)
    const known = new Map()

    for (const item of sessions) {
        const key = item.instanceId.toLowerCase()
        known.set(key, [...(known.get(key) || []), item])
    }

    const ids = []
    const names = []

    for (const word of words) {
        const found = known.get(word) || []

        if (found.length) {
            ids.push(...found)
        } else if (/^\d+$/.test(word)) {
            throw httpError(404, `Sesi ${word} tidak ditemukan.`)
        } else {
            names.push(word)
        }
    }

    const wantedServers = pinned.server ? [pinned.server] : pickServers(servers, names)
    const targets = ids.filter((item) => {
        if (pinned.server && item.server.serverId !== pinned.server.serverId) {
            return false
        }

        return !names.length || wantedServers.some((server) => server.serverId === item.server.serverId)
    })

    if (['logout', 'restart', 'connect', 'disconnect'].includes(command.action)) {
        const chosen = targets

        if (!chosen.length) {
            const sample = sessions.slice(0, 8).map((item) => item.instanceId).join(', ') || 'belum ada'
            throw httpError(422, `Sebutkan instance. Contoh: ${command.action} ${sample === 'belum ada' ? '3951' : sessions[0].instanceId}. Yang ada: ${sample}.`)
        }

        if (command.action === 'logout' && !confirmed) {
            const listed = chosen.slice(0, 5).map((target) => `${target.instanceId} di ${serverName(target.server)}`).join(', ')
            return holdCommand(actor, question, 'logout', `Logout sesi ${listed}.`)
        }

        const lines = []

        for (const target of chosen.slice(0, 5)) {
            lines.push(await runSession(actor, command.action, target))
        }

        return lines.join(' ')
    }

    if (command.action === 'bulk') {
        const pool = targets.length ? targets : sessions.filter((item) => wantedServers.some((server) => server.serverId === item.server.serverId))
        const limited = pool.slice(0, 20)

        if (!limited.length) {
            throw httpError(422, 'Tidak ada sesi untuk di-restart.')
        }

        if (!confirmed) {
            const listed = limited.map((target) => target.instanceId).join(', ') || 'tidak ada'
            return holdCommand(actor, question, 'bulk', `Restart ${limited.length} sesi: ${listed}.`)
        }

        return runBulk(actor, limited)
    }

    const server = pinned.server || oneServer(names.length ? wantedServers : (servers.length === 1 ? servers : wantedServers))

    if (command.action === 'pm2') {
        return runPm2(actor, server)
    }

    if (command.action === 'refresh') {
        return runRefresh(actor, server)
    }

    if (command.action === 'test') {
        return runTest(actor, server)
    }

    if (command.action === 'monitoring-on' || command.action === 'monitoring-off') {
        return runMonitoring(actor, server, command.action === 'monitoring-on')
    }

    return runAlert(actor, names, pinned.server)
}

const cancelPending = (actor) => {
    pending.delete(actor)
}

export { cancelPending, interpretCommand, runChatCommand }
