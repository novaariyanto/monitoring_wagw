import { randomUUID } from 'crypto'
import { ObjectId } from 'mongodb'
import { audit } from './audit.js'
import { db } from './db.js'
import { cleanString, httpError, safeId } from './net.js'
import { allowed } from './permissions.js'
import { presence } from './presence.js'
import { getSettings } from './settings.js'
import { callAgent } from './wagw.js'

const verbs = [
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

const interpretCommand = (question) => {
    const text = String(question || '').toLowerCase().replace(/\s+/g, ' ').trim()
    const found = verbs.find(([, pattern]) => pattern.test(text))

    if (!found) {
        return null
    }

    return { action: found[0], rest: text.replace(found[1], '').trim() }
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

const runAlert = async (actor, names) => {
    const alerts = await db().collection('alerts').find({ status: 'open' }).sort({ openedAt: -1 }).limit(20).toArray()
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

const runChatCommand = async ({ question, actor, permissions }) => {
    const command = interpretCommand(question)

    if (!command) {
        return ''
    }

    const user = { permissions: permissions || [] }

    if (!allowed(user, permissionOf[command.action])) {
        throw httpError(403, 'Tidak diizinkan menjalankan perintah itu.')
    }

    const { servers, sessions } = await loadSessions()
    const words = wordsOf(command.rest)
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

    const wantedServers = pickServers(servers, names)
    const targets = ids.filter((item) => !names.length || wantedServers.some((server) => server.serverId === item.server.serverId))

    if (['logout', 'restart', 'connect', 'disconnect'].includes(command.action)) {
        const chosen = targets

        if (!chosen.length) {
            const sample = sessions.slice(0, 8).map((item) => item.instanceId).join(', ') || 'belum ada'
            throw httpError(422, `Sebutkan instance. Contoh: ${command.action} ${sample === 'belum ada' ? '3951' : sessions[0].instanceId}. Yang ada: ${sample}.`)
        }

        const lines = []

        for (const target of chosen.slice(0, 5)) {
            lines.push(await runSession(actor, command.action, target))
        }

        return lines.join(' ')
    }

    if (command.action === 'bulk') {
        const pool = targets.length ? targets : sessions.filter((item) => wantedServers.some((server) => server.serverId === item.server.serverId))
        return runBulk(actor, pool.slice(0, 20))
    }

    const server = oneServer(names.length ? wantedServers : (servers.length === 1 ? servers : wantedServers))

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

    return runAlert(actor, names)
}

export { interpretCommand, runChatCommand }
