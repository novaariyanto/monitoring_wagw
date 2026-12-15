import { randomUUID } from 'crypto'
import { Router } from 'express'
import { existsSync, unlinkSync, writeFileSync } from 'fs'
import { ObjectId } from 'mongodb'
import { audit } from './audit.js'
import { db } from './db.js'
import { decrypt, encrypt, hashPassword, hashToken, randomToken, verifyPassword } from './crypto.js'
import {
    cleanString,
    clientIp,
    escapeRegex,
    httpError,
    isUuid,
    readCookie,
    safeId,
    setCookie,
    validCidr,
    wrap,
} from './net.js'
import { assertSafeUrl } from './net.js'
import { PERMISSIONS, allowed } from './permissions.js'
import { normalizeThresholds, presence } from './presence.js'
import { apiKeyFile, createApiKey } from './seed.js'
import { getSettings, pollOf } from './settings.js'
import { callAgent } from './wagw.js'
import { datagoApiKey, datagoModel } from './config.js'
import { answerQuestion, listAiChats } from './ai.js'
import { connectWhatsApp, logoutWhatsApp, updateWhatsApp, whatsAppView } from './wa.js'

const hits = new Map()

const rateLimit = (key, limit, windowMs) => {
    const now = Date.now()
    const recent = (hits.get(key) || []).filter((at) => now - at < windowMs)

    if (recent.length >= limit) {
        hits.set(key, recent)
        return false
    }

    recent.push(now)
    hits.set(key, recent)
    return true
}

const requirePerm = (permission) => (req, res, next) => {
    if (!allowed(req.user, permission)) {
        return res.status(403).json({ message: 'Tidak diizinkan.' })
    }

    next()
}

const viewServer = (server, detail = false) => {
    const copy = { ...server }
    delete copy._id
    delete copy.agentTokenHash
    delete copy.managementTokenEnc

    if (!detail) {
        delete copy.cache
    }

    return copy
}

const viewAction = (action) => ({
    id: action.id,
    serverId: action.serverId,
    serverName: action.serverName,
    type: action.type,
    target: action.target,
    status: action.status,
    remoteStatus: action.remoteStatus || '',
    remoteActionId: action.remoteActionId || '',
    error: action.error || '',
    actor: action.actor,
    createdAt: action.createdAt,
    updatedAt: action.updatedAt,
})

const viewAlert = (alert) => ({
    id: String(alert._id),
    serverId: alert.serverId,
    serverName: alert.serverName,
    kind: alert.kind,
    severity: alert.severity,
    message: alert.message,
    status: alert.status,
    openedAt: alert.openedAt,
    resolvedAt: alert.resolvedAt,
})

const viewUser = (user) => ({
    username: user.username,
    role: user.role,
    disabled: !!user.disabled,
    createdAt: user.createdAt,
})

const resetServerRecord = async (server) => {
    const serverId = server.serverId
    await db().collection('servers').deleteOne({ serverId })
    await db().collection('metrics').deleteMany({ serverId })
    await db().collection('alerts').deleteMany({ serverId })
    await db().collection('connection_events').deleteMany({ serverId })
    await db().collection('session_meta').deleteMany({ serverId })
}

const loadServer = async (id) => {
    const serverId = String(id || '')

    if (!isUuid(serverId)) {
        throw httpError(404, 'Server tidak ditemukan.')
    }

    const server = await db().collection('servers').findOne({ serverId })

    if (!server) {
        throw httpError(404, 'Server tidak ditemukan.')
    }

    return server
}

const allowlistOf = (value) => {
    const source = Array.isArray(value) ? value : String(value || '').split(/[\n,]/)
    const list = [...new Set(source.map((item) => cleanString(item, 64)).filter(Boolean))]

    if (list.length > 50 || list.some((item) => !validCidr(item))) {
        throw httpError(422, 'Allowlist berisi alamat yang tidak valid.')
    }

    return list
}

const originOf = (value) => {
    let url

    try {
        url = new URL(cleanString(value, 300))
    } catch {
        throw httpError(422, 'URL publik tidak valid.')
    }

    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw httpError(422, 'URL publik tidak valid.')
    }

    return url.origin
}

const settingsView = async () => {
    const settings = await getSettings()
    const totalServers = await db().collection('servers').countDocuments()
    let apiKey = null

    if (settings.apiKeyRevealEnc) {
        try {
            apiKey = decrypt(settings.apiKeyRevealEnc)
        } catch {
            apiKey = null
        }
    }

    const base = String(settings.publicUrl || '').replace(/\/$/, '')

    return {
        publicUrl: base,
        registrationEnabled: settings.registrationEnabled !== false,
        registrationEndpoint: `${base}/api/agents/v1/register`,
        heartbeatEndpoint: `${base}/api/agents/v1/heartbeat`,
        apiKeyPrefix: settings.apiKeyPrefix || '',
        apiKeyCreatedAt: settings.apiKeyCreatedAt,
        apiKeyLastUsedAt: settings.apiKeyLastUsedAt,
        apiKeyRevoked: !!settings.apiKeyRevoked,
        apiKey,
        registrationAllowlist: settings.registrationAllowlist || [],
        offlineThresholdSeconds: settings.offlineThresholdSeconds || 90,
        poll: pollOf(settings),
        privateAllowlist: settings.privateAllowlist || [],
        notifications: settings.notifications || { webhookUrl: '', onWarning: true, onCritical: true, onOffline: true },
        totalServers,
        envExample: `MONITORING_PROJECT_URL=${base}\nMONITORING_API_KEY=${apiKey || '<salin saat key dibuat>'}`,
    }
}

const saveApiKey = async (apiKey, actor, req) => {
    const now = new Date()
    await db().collection('settings').updateOne({ _id: 'app' }, {
        $set: {
            apiKeyHash: hashToken(apiKey),
            apiKeyPrefix: apiKey.slice(0, 10),
            apiKeyCreatedAt: now,
            apiKeyRevoked: false,
            apiKeyRevealEnc: encrypt(apiKey),
        },
    })
    writeFileSync(apiKeyFile(), apiKey, { mode: 0o600 })
    await audit(req, 'apikey.rotate', { prefix: apiKey.slice(0, 10) }, actor)
}

const attachUser = async (req, res, next) => {
    try {
        const token = readCookie(req, 'mc_session')

        if (!token) {
            return res.status(401).json({ message: 'Login diperlukan.' })
        }

        const session = await db().collection('admin_sessions').findOne({ tokenHash: hashToken(token) })

        if (!session || new Date(session.expiresAt) < new Date()) {
            return res.status(401).json({ message: 'Sesi berakhir.' })
        }

        const user = await db().collection('users').findOne({ username: session.username })

        if (!user || user.disabled) {
            return res.status(401).json({ message: 'Akun tidak aktif.' })
        }

        const role = await db().collection('roles').findOne({ name: user.role })
        req.user = { username: user.username, role: user.role, permissions: role?.permissions || [] }
        next()
    } catch (error) {
        next(error)
    }
}

const inventory = async () => {
    const servers = await db().collection('servers').find().sort({ name: 1 }).toArray()
    const metas = await db().collection('session_meta').find().toArray()
    const metaMap = new Map(metas.map((item) => [`${item.serverId}:${item.instanceId}`, item]))
    const actions = await db().collection('remote_actions').find({ type: 'pm2.restart' }).sort({ createdAt: -1 }).limit(200).toArray()
    const latestPm2 = new Map()
    const sessions = []
    const pm2 = []

    for (const action of actions) {
        if (!latestPm2.has(action.serverId)) {
            latestPm2.set(action.serverId, viewAction(action))
        }
    }

    for (const server of servers) {
        const serverName = server.displayName || server.name

        for (const item of server.cache?.sessions || []) {
            const meta = metaMap.get(`${server.serverId}:${item.instanceId}`) || {}
            sessions.push({
                serverId: server.serverId,
                serverName,
                instanceId: item.instanceId,
                status: item.status,
                connected: !!item.connected,
                reconnecting: !!item.reconnecting,
                authStatus: item.authStatus || '',
                bytes: item.bytes ?? null,
                reconnectCount: meta.reconnectCount || 0,
                lastConnectedAt: meta.lastConnectedAt || null,
                lastStatusAt: meta.lastStatusAt || null,
            })
        }

        const processes = server.cache?.pm2?.length ? server.cache.pm2 : (server.pm2 ? [server.pm2] : [])

        for (const item of processes) {
            pm2.push({
                serverId: server.serverId,
                serverName,
                serverStatus: server.status,
                managementReachable: server.managementReachable,
                name: item.name,
                pmId: item.pmId ?? null,
                pid: item.pid ?? null,
                status: item.status || null,
                restartCount: item.restartCount ?? 0,
                uptime: item.uptime ?? null,
                cpu: server.metrics?.processCpu ?? server.metrics?.cpu ?? null,
                ram: server.metrics?.processRss ?? null,
                action: latestPm2.get(server.serverId) || null,
            })
        }
    }

    return { servers, sessions, pm2 }
}

const avg = (values) => {
    const numbers = values.filter((value) => typeof value === 'number')
    return numbers.length ? Math.round(numbers.reduce((sum, value) => sum + value, 0) / numbers.length * 10) / 10 : 0
}

const serverCard = (server) => ({
    serverId: server.serverId,
    name: server.displayName || server.name,
    hostname: server.hostname,
    ip: server.ip,
    apiUrl: server.apiUrl,
    pm2: server.pm2?.name || null,
    cpu: server.metrics?.cpu ?? null,
    ram: server.metrics?.ramPercent ?? null,
    disk: server.metrics?.diskPercent ?? null,
    netRx: server.metrics?.netRx ?? null,
    netTx: server.metrics?.netTx ?? null,
    lag: server.metrics?.eventLoopLagMs ?? null,
    sessions: server.sessions?.total ?? server.metrics?.sessionsTotal ?? 0,
    connected: server.sessions?.connected ?? server.metrics?.sessionsConnected ?? 0,
    disconnected: server.sessions?.disconnected ?? server.metrics?.sessionsDisconnected ?? 0,
    reconnecting: server.sessions?.reconnecting ?? server.metrics?.sessionsReconnecting ?? 0,
            storageBytes: server.sessions?.storageBytes ?? server.metrics?.storageBytes ?? 0,
            ramUsed: server.metrics?.ramUsed ?? null,
            ramTotal: server.metrics?.ramTotal ?? server.memoryTotal ?? null,
            diskUsed: server.metrics?.diskUsed ?? null,
            diskTotal: server.metrics?.diskTotal ?? server.diskTotal ?? null,
            swapUsed: server.metrics?.swapUsed ?? null,
            uptimeApp: server.metrics?.uptimeApp ?? null,
    status: server.status,
    health: server.health,
    managementReachable: server.managementReachable,
    managementError: server.managementError,
    firstRegisteredAt: server.firstRegisteredAt,
    lastHeartbeatAt: server.lastHeartbeatAt,
    monitoringEnabled: server.monitoringEnabled !== false,
    revoked: !!server.revoked,
    tags: server.tags || [],
})

const bucketSeries = (metrics, events) => {
    const buckets = new Map()
    const ensure = (date) => {
        const stamp = new Date(date)
        stamp.setSeconds(0, 0)
        const key = stamp.toISOString()

        if (!buckets.has(key)) {
            buckets.set(key, { t: key, cpu: [], ram: [], disk: [], lag: [], netRx: 0, netTx: 0, sessions: 0, storage: 0, reconnects: 0 })
        }

        return buckets.get(key)
    }

    for (const item of metrics) {
        const row = ensure(item.at)
        if (typeof item.cpu === 'number') row.cpu.push(item.cpu)
        if (typeof item.ramPercent === 'number') row.ram.push(item.ramPercent)
        if (typeof item.diskPercent === 'number') row.disk.push(item.diskPercent)
        if (typeof item.eventLoopLagMs === 'number') row.lag.push(item.eventLoopLagMs)
        row.netRx += Number(item.netRx) || 0
        row.netTx += Number(item.netTx) || 0
        row.sessions += Number(item.sessionsConnected) || 0
        row.storage += Number(item.storageBytes) || 0
    }

    for (const event of events) {
        ensure(event.at).reconnects += 1
    }

    const mean = (list) => (list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length * 10) / 10 : null)

    return [...buckets.values()]
        .sort((left, right) => (left.t < right.t ? -1 : 1))
        .map((row) => ({
            t: row.t,
            cpu: mean(row.cpu),
            ram: mean(row.ram),
            disk: mean(row.disk),
            lag: mean(row.lag),
            netRx: row.netRx,
            netTx: row.netTx,
            sessions: row.sessions,
            storage: row.storage,
            reconnects: row.reconnects,
        }))
}

const beginAction = async (req, server, type, target, meta = {}, suffix = '') => {
    const rawKey = cleanString(req.get('idempotency-key') || req.body?.idempotencyKey || '', 60)
    const idempotencyKey = rawKey ? cleanString(`${rawKey}${suffix}`, 80) : ''

    if (idempotencyKey) {
        const existing = await db().collection('remote_actions').findOne({ idempotencyKey })

        if (existing) {
            return { action: existing, reused: true }
        }
    }

    const action = {
        id: randomUUID(),
        serverId: server.serverId,
        serverName: server.displayName || server.name,
        type,
        target,
        status: 'running',
        remoteStatus: '',
        remoteActionId: '',
        error: '',
        actor: req.user.username,
        meta,
        createdAt: new Date(),
        updatedAt: new Date(),
    }

    if (idempotencyKey) {
        action.idempotencyKey = idempotencyKey
    }

    try {
        await db().collection('remote_actions').insertOne(action)
    } catch (error) {
        if (error.code === 11000 && idempotencyKey) {
            return { action: await db().collection('remote_actions').findOne({ idempotencyKey }), reused: true }
        }

        throw error
    }

    return { action, reused: false }
}

const finishAction = async (action, run) => {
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

const router = Router()

router.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('x-requested-with') !== 'monitoring') {
        return res.status(403).json({ message: 'Header keamanan tidak ada.' })
    }

    next()
})

router.post('/login', wrap(async (req, res) => {
    const ip = clientIp(req)
    const username = cleanString(req.body?.username, 32)
    const password = String(req.body?.password || '')
    const user = await db().collection('users').findOne({ username })

    if (!user || user.disabled || !verifyPassword(password, user.passwordHash)) {
        if (!rateLimit(`login:${ip}`, 8, 15 * 60 * 1000)) {
            throw httpError(429, 'Terlalu banyak percobaan.')
        }

        throw httpError(401, 'Nama pengguna atau kata sandi salah.')
    }

    const token = randomToken()
    await db().collection('admin_sessions').insertOne({
        tokenHash: hashToken(token),
        username,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
    })
    setCookie(res, 'mc_session', token, 12 * 60 * 60)
    await audit(req, 'login', { username }, username)
    res.json({ username, role: user.role })
}))

router.post('/logout', wrap(async (req, res) => {
    const token = readCookie(req, 'mc_session')

    if (token) {
        await db().collection('admin_sessions').deleteOne({ tokenHash: hashToken(token) })
    }

    setCookie(res, 'mc_session', '', 0)
    res.json({ ok: true })
}))

router.use(attachUser)

router.get('/me', wrap(async (req, res) => {
    res.json({ username: req.user.username, role: req.user.role, permissions: req.user.permissions })
}))

router.get('/dashboard', requirePerm('dashboard.view'), wrap(async (req, res) => {
    const since = new Date(Date.now() - 2 * 60 * 60 * 1000)
    const servers = await db().collection('servers').find().toArray()
    const active = servers.filter((server) => !server.revoked)
    const online = servers.filter((server) => server.status === 'online')
    const sum = (list, pick) => list.reduce((total, item) => total + (Number(pick(item)) || 0), 0)
    const metrics = await db().collection('metrics').find({ at: { $gte: since } }).sort({ at: 1 }).toArray()
    const events = await db().collection('connection_events').find({ at: { $gte: since }, to: 'reconnecting' }).toArray()
    const alerts = await db().collection('alerts').find({ status: 'open' }).sort({ openedAt: -1 }).limit(8).toArray()

    res.json({
        cards: {
            servers: servers.length,
            online: online.length,
            offline: servers.filter((server) => server.status === 'offline').length,
            warning: online.filter((server) => server.health === 'warning').length,
            critical: online.filter((server) => server.health === 'critical').length,
            sessions: sum(active, (server) => server.sessions?.total ?? server.metrics?.sessionsTotal),
            connected: sum(active, (server) => server.sessions?.connected ?? server.metrics?.sessionsConnected),
            disconnected: sum(active, (server) => server.sessions?.disconnected ?? server.metrics?.sessionsDisconnected),
            avgCpu: avg(online.map((server) => server.metrics?.cpu)),
            totalRamUsed: sum(online, (server) => server.metrics?.ramUsed),
            totalRam: sum(online, (server) => server.metrics?.ramTotal),
            totalDiskUsed: sum(online, (server) => server.metrics?.diskUsed),
            totalDisk: sum(online, (server) => server.metrics?.diskTotal),
            totalStorage: sum(active, (server) => server.sessions?.storageBytes ?? server.metrics?.storageBytes),
        },
        series: bucketSeries(metrics, events),
        servers: servers.map(serverCard).sort((left, right) => left.name.localeCompare(right.name)),
        alerts: alerts.map(viewAlert),
    })
}))

router.get('/servers', requirePerm('servers.view'), wrap(async (req, res) => {
    const q = cleanString(req.query.q, 80)
    const status = cleanString(req.query.status, 20)
    const filter = {}

    if (status) {
        filter.status = status
    }

    if (q) {
        const pattern = escapeRegex(q)
        filter.$or = ['name', 'displayName', 'hostname', 'ip', 'serverId'].map((field) => ({ [field]: { $regex: pattern, $options: 'i' } }))
    }

    const servers = await db().collection('servers').find(filter).sort({ name: 1 }).limit(200).toArray()
    res.json({ servers: servers.map(serverCard) })
}))

router.get('/servers/:serverId', requirePerm('servers.view'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)
    const since = new Date(Date.now() - 2 * 60 * 60 * 1000)
    const points = await db().collection('metrics').find({ serverId: server.serverId, at: { $gte: since } }).sort({ at: 1 }).limit(240).toArray()
    const alerts = await db().collection('alerts').find({ serverId: server.serverId, status: 'open' }).toArray()
    res.json({ server: viewServer(server, true), points, alerts: alerts.map(viewAlert) })
}))

router.patch('/servers/:serverId', requirePerm('servers.manage'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)
    const patch = { updatedAt: new Date() }

    if ('displayName' in req.body) patch.displayName = cleanString(req.body.displayName, 80)
    if ('description' in req.body) patch.description = cleanString(req.body.description, 300)

    if ('tags' in req.body) {
        if (!Array.isArray(req.body.tags) || req.body.tags.length > 12) {
            throw httpError(422, 'Tag tidak valid.')
        }

        patch.tags = req.body.tags.map((tag) => cleanString(tag, 24)).filter(Boolean)
    }

    if (req.body.thresholds) {
        patch.thresholds = normalizeThresholds(req.body.thresholds, server.thresholds)
    }

    await db().collection('servers').updateOne({ serverId: server.serverId }, { $set: patch })
    await audit(req, 'server.update', { serverId: server.serverId })
    res.json({ ok: true })
}))

router.post('/servers/:serverId/monitoring', requirePerm('servers.manage'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)

    if (server.revoked) {
        throw httpError(403, 'Server yang dicabut harus dihapus sebelum didaftarkan ulang.')
    }

    const enabled = !!req.body?.enabled
    const settings = await getSettings()
    const next = presence({ ...server, monitoringEnabled: enabled }, settings.offlineThresholdSeconds || 90)
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { monitoringEnabled: enabled, status: next.status, health: next.health, updatedAt: new Date() },
    })
    await audit(req, enabled ? 'server.enable' : 'server.disable', { serverId: server.serverId })
    res.json({ ok: true, status: next.status })
}))

router.post('/servers/:serverId/test', requirePerm('servers.manage'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)

    try {
        const health = await callAgent(server, 'GET', '/health')
        await db().collection('servers').updateOne({ serverId: server.serverId }, {
            $set: { managementReachable: true, managementError: null, managementCheckedAt: new Date() },
        })
        await audit(req, 'server.test', { serverId: server.serverId, ok: true })
        res.json({ ok: true, health })
    } catch (error) {
        await db().collection('servers').updateOne({ serverId: server.serverId }, {
            $set: { managementReachable: false, managementError: error.message, managementCheckedAt: new Date() },
        })
        await audit(req, 'server.test', { serverId: server.serverId, ok: false })
        throw error
    }
}))

router.post('/servers/:serverId/refresh', requirePerm('servers.manage'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)

    if (server.revoked) {
        throw httpError(403, 'Server telah dicabut.')
    }

    const patch = { managementCheckedAt: new Date() }

    try {
        const [sessions, processes, logs] = await Promise.all([
            callAgent(server, 'GET', '/sessions'),
            callAgent(server, 'GET', '/pm2/processes'),
            callAgent(server, 'GET', '/logs'),
        ])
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
        await audit(req, 'server.refresh', { serverId: server.serverId })
        res.json({ ok: true })
    } catch (error) {
        patch.managementReachable = false
        patch.managementError = error.message
        await db().collection('servers').updateOne({ serverId: server.serverId }, { $set: patch })
        throw error
    }
}))

router.post('/servers/reset-all', requirePerm('servers.manage'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'RESET') {
        throw httpError(422, 'Konfirmasi RESET wajib diisi.')
    }

    const filter = {}
    const status = cleanString(req.body?.status, 20)
    const q = cleanString(req.body?.q, 80)

    if (status) {
        if (!['online', 'offline', 'disabled', 'revoked'].includes(status)) {
            throw httpError(422, 'Status tidak valid.')
        }

        filter.status = status
    }

    if (q) {
        const pattern = escapeRegex(q)
        filter.$or = ['name', 'displayName', 'hostname', 'ip', 'serverId'].map((field) => ({ [field]: { $regex: pattern, $options: 'i' } }))
    }

    const servers = await db().collection('servers').find(filter).limit(200).toArray()

    for (const server of servers) {
        await resetServerRecord(server)
    }

    await audit(req, 'server.reset-all', { count: servers.length })
    res.json({ ok: true, count: servers.length })
}))

router.post('/servers/:serverId/reset', requirePerm('servers.manage'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'RESET') {
        throw httpError(422, 'Konfirmasi RESET wajib diisi.')
    }

    const server = await loadServer(req.params.serverId)
    await resetServerRecord(server)
    await audit(req, 'server.reset', { serverId: server.serverId })
    res.json({ ok: true })
}))

router.post('/servers/:serverId/revoke', requirePerm('servers.revoke'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'REVOKE') {
        throw httpError(422, 'Konfirmasi REVOKE wajib diisi.')
    }

    const server = await loadServer(req.params.serverId)
    await db().collection('servers').updateOne({ serverId: server.serverId }, {
        $set: { revoked: true, status: 'revoked', monitoringEnabled: false, updatedAt: new Date() },
    })
    await audit(req, 'server.revoke', { serverId: server.serverId })
    res.json({ ok: true })
}))

router.delete('/servers/:serverId', requirePerm('servers.revoke'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'REMOVE') {
        throw httpError(422, 'Konfirmasi REMOVE wajib diisi.')
    }

    const server = await loadServer(req.params.serverId)
    await db().collection('servers').deleteOne({ serverId: server.serverId })
    await db().collection('metrics').deleteMany({ serverId: server.serverId })
    await db().collection('alerts').deleteMany({ serverId: server.serverId })
    await db().collection('connection_events').deleteMany({ serverId: server.serverId })
    await db().collection('session_meta').deleteMany({ serverId: server.serverId })
    await audit(req, 'server.remove', { serverId: server.serverId, name: server.name })
    res.json({ ok: true })
}))

router.get('/servers/:serverId/metrics', requirePerm('dashboard.view'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)
    const hours = Math.min(168, Math.max(1, Number(req.query.hours) || 24))
    const points = await db().collection('metrics')
        .find({ serverId: server.serverId, at: { $gte: new Date(Date.now() - hours * 3600 * 1000) } })
        .sort({ at: 1 })
        .toArray()
    const max = 360
    const step = points.length > max ? Math.ceil(points.length / max) : 1
    res.json({
        points: points.filter((_, index) => index % step === 0).map((item) => ({
            t: item.at,
            cpu: item.cpu,
            ram: item.ramPercent,
            disk: item.diskPercent,
            lag: item.eventLoopLagMs,
            netRx: item.netRx,
            netTx: item.netTx,
            sessions: item.sessionsConnected,
            storage: item.storageBytes,
            reconnects: item.sessionsReconnecting,
        })),
    })
}))

router.get('/resources', requirePerm('servers.view'), wrap(async (req, res) => {
    const servers = await db().collection('servers').find().sort({ name: 1 }).toArray()
    res.json({ servers: servers.map(serverCard) })
}))

router.get('/pm2', requirePerm('pm2.view'), wrap(async (req, res) => {
    const data = await inventory()
    res.json({ processes: data.pm2 })
}))

router.post('/servers/:serverId/pm2/restart', requirePerm('pm2.restart'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'RESTART') {
        throw httpError(422, 'Konfirmasi RESTART wajib diisi.')
    }

    const server = await loadServer(req.params.serverId)
    const name = cleanString(req.body?.name, 80)
    const allowedName = server.pm2?.name || server.cache?.pm2?.[0]?.name

    if (!allowedName || name !== allowedName || name === 'all') {
        throw httpError(403, 'Restart hanya diizinkan untuk proses PM2 WAGW ini.')
    }

    const inflight = await db().collection('remote_actions').findOne({
        serverId: server.serverId,
        type: 'pm2.restart',
        status: { $in: ['queued', 'running'] },
    })

    if (inflight) {
        throw httpError(409, 'Restart sebelumnya belum selesai.')
    }

    const { action, reused } = await beginAction(req, server, 'pm2.restart', name, {
        pid: server.pm2?.pid ?? null,
        restartCount: server.pm2?.restartCount ?? 0,
        uptime: server.pm2?.uptime ?? null,
    })

    if (reused) {
        return res.status(202).json({ action: viewAction(action) })
    }

    const done = await finishAction(action, () => callAgent(server, 'POST', `/pm2/processes/${encodeURIComponent(name)}/restart`))
    await audit(req, 'pm2.restart', { serverId: server.serverId, name })
    res.status(202).json({ action: viewAction(done) })
}))

router.get('/sessions', requirePerm('sessions.view'), wrap(async (req, res) => {
    const { sessions } = await inventory()
    const q = cleanString(req.query.q, 80).toLowerCase()
    const status = cleanString(req.query.status, 40)
    const serverId = cleanString(req.query.serverId, 64)
    const filtered = sessions.filter((item) => {
        if (serverId && item.serverId !== serverId) return false
        if (status && item.status !== status) return false
        if (q && !`${item.instanceId} ${item.serverName}`.toLowerCase().includes(q)) return false
        return true
    })
    res.json({ sessions: filtered.slice(0, 500) })
}))

router.get('/sessions/:serverId/:instanceId', requirePerm('sessions.view'), wrap(async (req, res) => {
    const server = await loadServer(req.params.serverId)
    const instanceId = String(req.params.instanceId || '')

    if (!safeId(instanceId)) {
        throw httpError(422, 'instance_id tidak valid.')
    }

    const { sessions } = await inventory()
    const session = sessions.find((item) => item.serverId === server.serverId && item.instanceId === instanceId)

    if (!session) {
        throw httpError(404, 'Sesi tidak ditemukan.')
    }

    const events = await db().collection('connection_events').find({ serverId: server.serverId, instanceId }).sort({ at: -1 }).limit(50).toArray()
    res.json({ session, events })
}))

const sessionCommand = (type, confirm, pathOf, body) => wrap(async (req, res) => {
    if (req.body?.confirm !== confirm) {
        throw httpError(422, 'Konfirmasi tidak sesuai.')
    }

    const server = await loadServer(req.params.serverId)
    const instanceId = String(req.params.instanceId || '')

    if (!safeId(instanceId)) {
        throw httpError(422, 'instance_id tidak valid.')
    }

    if (server.revoked || server.monitoringEnabled === false) {
        throw httpError(403, 'Monitoring server tidak aktif.')
    }

    const inflight = await db().collection('remote_actions').findOne({
        serverId: server.serverId,
        target: instanceId,
        status: { $in: ['queued', 'running'] },
    })

    if (inflight) {
        throw httpError(409, 'Aksi untuk sesi ini masih berjalan.')
    }

    const { action, reused } = await beginAction(req, server, type, instanceId)

    if (reused) {
        return res.status(202).json({ action: viewAction(action) })
    }

    const done = await finishAction(action, () => callAgent(server, 'POST', pathOf(instanceId), body))
    await audit(req, type, { serverId: server.serverId, instanceId })
    res.status(202).json({ action: viewAction(done) })
})

router.post('/sessions/:serverId/:instanceId/restart', requirePerm('sessions.manage'), sessionCommand('session.restart', 'RESTART', (id) => `/sessions/${encodeURIComponent(id)}/restart`))
router.post('/sessions/:serverId/:instanceId/connect', requirePerm('sessions.manage'), sessionCommand('session.connect', 'CONNECT', (id) => `/sessions/${encodeURIComponent(id)}/connect`))
router.post('/sessions/:serverId/:instanceId/disconnect', requirePerm('sessions.manage'), sessionCommand('session.disconnect', 'DISCONNECT', (id) => `/sessions/${encodeURIComponent(id)}/disconnect`))
router.post('/sessions/:serverId/:instanceId/logout', requirePerm('sessions.manage'), sessionCommand('session.logout', 'LOGOUT', (id) => `/sessions/${encodeURIComponent(id)}/logout`, { confirm: 'LOGOUT' }))

router.post('/sessions/bulk/restart', requirePerm('sessions.manage'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'RESTART') {
        throw httpError(422, 'Konfirmasi RESTART wajib diisi.')
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : []

    if (!items.length || items.length > 20) {
        throw httpError(422, 'Pilih 1 sampai 20 sesi.')
    }

    const groups = new Map()

    for (const item of items) {
        const serverId = cleanString(item?.serverId, 64)
        const instanceId = cleanString(item?.instanceId, 64)

        if (!isUuid(serverId) || !safeId(instanceId)) {
            throw httpError(422, 'Daftar sesi tidak valid.')
        }

        if (!groups.has(serverId)) {
            groups.set(serverId, [])
        }

        groups.get(serverId).push(instanceId)
    }

    const actions = []

    for (const [serverId, instanceIds] of groups) {
        if (instanceIds.length > 20) {
            throw httpError(422, 'Maksimal 20 sesi per server.')
        }

        const server = await loadServer(serverId)

        if (server.revoked || server.monitoringEnabled === false) {
            throw httpError(403, `Monitoring ${server.name} tidak aktif.`)
        }

        const { action, reused } = await beginAction(req, server, 'session.bulk-restart', instanceIds.join(','), {}, `:${serverId}`)
        actions.push(reused ? action : await finishAction(action, () => callAgent(server, 'POST', '/sessions/bulk/restart', { instanceIds })))
    }

    await audit(req, 'session.bulk-restart', { count: items.length })
    res.status(202).json({ actions: actions.map(viewAction) })
}))

router.get('/storage', requirePerm('sessions.view'), wrap(async (req, res) => {
    const { sessions, servers } = await inventory()
    res.json({
        sessions: sessions.map((item) => ({ ...item })),
        totals: servers.map((server) => ({
            serverId: server.serverId,
            name: server.displayName || server.name,
            storageBytes: server.sessions?.storageBytes ?? server.metrics?.storageBytes ?? server.cache?.storage?.storageBytes ?? 0,
            scannedAt: server.cache?.storage?.storageScannedAt || server.cache?.storageAt || null,
        })),
    })
}))

router.get('/connections', requirePerm('sessions.view'), wrap(async (req, res) => {
    const events = await db().collection('connection_events').find().sort({ at: -1 }).limit(200).toArray()
    res.json({
        events: events.map((item) => ({
            serverId: item.serverId,
            serverName: item.serverName,
            instanceId: item.instanceId,
            from: item.from,
            to: item.to,
            at: item.at,
        })),
    })
}))

router.get('/alerts', requirePerm('alerts.view'), wrap(async (req, res) => {
    const status = cleanString(req.query.status, 20) || 'open'
    const filter = status === 'all' ? {} : { status }
    const alerts = await db().collection('alerts').find(filter).sort({ openedAt: -1 }).limit(200).toArray()
    res.json({ alerts: alerts.map(viewAlert) })
}))

router.post('/alerts/:id/resolve', requirePerm('alerts.manage'), wrap(async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) {
        throw httpError(404, 'Alert tidak ditemukan.')
    }

    const result = await db().collection('alerts').updateOne(
        { _id: new ObjectId(req.params.id), status: 'open' },
        { $set: { status: 'resolved', resolvedAt: new Date(), resolveReason: 'ditutup manual', updatedAt: new Date() } },
    )

    if (!result.matchedCount) {
        throw httpError(404, 'Alert tidak ditemukan.')
    }

    await audit(req, 'alert.resolve', { id: req.params.id })
    res.json({ ok: true })
}))

router.get('/logs', requirePerm('logs.view'), wrap(async (req, res) => {
    const serverId = cleanString(req.query.serverId, 64)
    const servers = await db().collection('servers').find(serverId ? { serverId } : {}).toArray()
    const logs = servers.flatMap((server) => (server.cache?.logs || []).map((item) => ({
        serverId: server.serverId,
        serverName: server.displayName || server.name,
        at: item.at,
        type: item.type,
        target: item.target,
        status: item.status,
        actionId: item.actionId || '',
    })))
    logs.sort((left, right) => new Date(right.at) - new Date(left.at))
    res.json({ logs: logs.slice(0, 300) })
}))

router.get('/actions', requirePerm('actions.view'), wrap(async (req, res) => {
    const actions = await db().collection('remote_actions').find().sort({ createdAt: -1 }).limit(200).toArray()
    res.json({ actions: actions.map(viewAction) })
}))

router.get('/actions/:id', requirePerm('actions.view'), wrap(async (req, res) => {
    const action = await db().collection('remote_actions').findOne({ id: String(req.params.id || '') })

    if (!action) {
        throw httpError(404, 'Aksi tidak ditemukan.')
    }

    res.json({ action: viewAction(action) })
}))

router.get('/registrations', requirePerm('audit.view'), wrap(async (req, res) => {
    const events = await db().collection('registration_events').find().sort({ at: -1 }).limit(200).toArray()
    res.json({
        events: events.map((item) => ({
            at: item.at,
            serverId: item.serverId,
            name: item.name,
            ip: item.ip,
            remoteIp: item.remoteIp,
            result: item.result,
            reason: item.reason,
        })),
    })
}))

router.get('/audit', requirePerm('audit.view'), wrap(async (req, res) => {
    const events = await db().collection('audit').find().sort({ at: -1 }).limit(200).toArray()
    res.json({
        events: events.map((item) => ({
            at: item.at,
            actor: item.actor,
            action: item.action,
            detail: item.detail || {},
            ip: item.ip,
        })),
    })
}))

router.get('/users', requirePerm('users.manage'), wrap(async (req, res) => {
    const users = await db().collection('users').find().sort({ username: 1 }).toArray()
    res.json({ users: users.map(viewUser) })
}))

router.post('/users', requirePerm('users.manage'), wrap(async (req, res) => {
    const username = cleanString(req.body?.username, 32)
    const password = String(req.body?.password || '')
    const role = cleanString(req.body?.role, 32)

    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username) || password.length < 8) {
        throw httpError(422, 'Username 3-32 karakter dan password minimal 8 karakter.')
    }

    if (!await db().collection('roles').findOne({ name: role })) {
        throw httpError(422, 'Peran tidak ditemukan.')
    }

    try {
        await db().collection('users').insertOne({
            username,
            passwordHash: hashPassword(password),
            role,
            disabled: false,
            createdAt: new Date(),
        })
    } catch (error) {
        if (error.code === 11000) {
            throw httpError(409, 'Username sudah dipakai.')
        }

        throw error
    }

    await audit(req, 'user.create', { username, role })
    res.status(201).json({ ok: true })
}))

router.patch('/users/:username', requirePerm('users.manage'), wrap(async (req, res) => {
    const username = cleanString(req.params.username, 32)
    const user = await db().collection('users').findOne({ username })

    if (!user) {
        throw httpError(404, 'Pengguna tidak ditemukan.')
    }

    const patch = {}

    if (req.body?.password) {
        if (String(req.body.password).length < 8) {
            throw httpError(422, 'Password minimal 8 karakter.')
        }

        patch.passwordHash = hashPassword(String(req.body.password))
    }

    if (req.body?.role) {
        if (!await db().collection('roles').findOne({ name: req.body.role })) {
            throw httpError(422, 'Peran tidak ditemukan.')
        }

        patch.role = cleanString(req.body.role, 32)
    }

    if ('disabled' in (req.body || {})) {
        if (username === req.user.username && req.body.disabled) {
            throw httpError(422, 'Tidak dapat menonaktifkan akun sendiri.')
        }

        patch.disabled = !!req.body.disabled
    }

    const leavesAdmin = user.role === 'admin' && !user.disabled && ((patch.role && patch.role !== 'admin') || patch.disabled)
    const otherAdmins = await db().collection('users').countDocuments({ role: 'admin', disabled: { $ne: true }, username: { $ne: username } })

    if (leavesAdmin && otherAdmins === 0) {
        throw httpError(422, 'Harus ada minimal satu admin aktif.')
    }

    await db().collection('users').updateOne({ username }, { $set: patch })
    await audit(req, 'user.update', { username })
    res.json({ ok: true })
}))

router.delete('/users/:username', requirePerm('users.manage'), wrap(async (req, res) => {
    const username = cleanString(req.params.username, 32)

    if (username === req.user.username) {
        throw httpError(422, 'Tidak dapat menghapus akun sendiri.')
    }

    const user = await db().collection('users').findOne({ username })

    if (!user) {
        throw httpError(404, 'Pengguna tidak ditemukan.')
    }

    const otherAdmins = await db().collection('users').countDocuments({ role: 'admin', disabled: { $ne: true }, username: { $ne: username } })

    if (user.role === 'admin' && !user.disabled && otherAdmins === 0) {
        throw httpError(422, 'Harus ada minimal satu admin aktif.')
    }

    await db().collection('users').deleteOne({ username })
    await db().collection('admin_sessions').deleteMany({ username })
    await audit(req, 'user.delete', { username })
    res.json({ ok: true })
}))

router.get('/roles', requirePerm('roles.manage'), wrap(async (req, res) => {
    const roles = await db().collection('roles').find().sort({ name: 1 }).toArray()
    res.json({
        permissions: PERMISSIONS.map(([key, label]) => ({ key, label })),
        roles: roles.map((role) => ({ name: role.name, permissions: role.permissions })),
    })
}))

router.put('/roles/:name', requirePerm('roles.manage'), wrap(async (req, res) => {
    const name = cleanString(req.params.name, 32)

    if (name === 'admin') {
        throw httpError(403, 'Peran admin tidak dapat diubah.')
    }

    if (!await db().collection('roles').findOne({ name })) {
        throw httpError(404, 'Peran tidak ditemukan.')
    }

    const known = new Set(PERMISSIONS.map(([key]) => key))
    const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions.filter((item) => known.has(item)) : null

    if (!permissions) {
        throw httpError(422, 'Daftar izin tidak valid.')
    }

    await db().collection('roles').updateOne({ name }, { $set: { permissions } })
    await audit(req, 'role.update', { name })
    res.json({ ok: true })
}))

router.get('/settings', requirePerm('settings.manage'), wrap(async (req, res) => {
    res.json(await settingsView())
}))

router.put('/settings/integration', requirePerm('settings.manage'), wrap(async (req, res) => {
    const patch = {
        publicUrl: originOf(req.body?.publicUrl),
        registrationEnabled: !!req.body?.registrationEnabled,
        registrationAllowlist: allowlistOf(req.body?.registrationAllowlist),
    }
    await db().collection('settings').updateOne({ _id: 'app' }, { $set: patch })
    await audit(req, 'settings.integration', { registrationEnabled: patch.registrationEnabled })
    res.json(await settingsView())
}))

router.put('/settings/app', requirePerm('settings.manage'), wrap(async (req, res) => {
    const offline = Number(req.body?.offlineThresholdSeconds)

    if (!Number.isFinite(offline) || offline < 30 || offline > 3600) {
        throw httpError(422, 'Ambang offline harus 30-3600 detik.')
    }

    const patch = {
        offlineThresholdSeconds: Math.round(offline),
        poll: pollOf({ poll: req.body?.poll || {} }),
        privateAllowlist: allowlistOf(req.body?.privateAllowlist),
    }
    await db().collection('settings').updateOne({ _id: 'app' }, { $set: patch })
    await audit(req, 'settings.app', {})
    res.json(await settingsView())
}))

router.put('/settings/notifications', requirePerm('settings.manage'), wrap(async (req, res) => {
    const webhookUrl = cleanString(req.body?.webhookUrl, 300)
    const settings = await getSettings()

    if (webhookUrl) {
        await assertSafeUrl(webhookUrl, settings.privateAllowlist || [])
    }

    const hour = Number(req.body?.summaryHour)
    const notifications = {
        webhookUrl,
        onWarning: !!req.body?.onWarning,
        onCritical: !!req.body?.onCritical,
        onOffline: !!req.body?.onOffline,
        whatsapp: !!req.body?.whatsapp,
        onSession: !!req.body?.onSession,
        summaryEnabled: !!req.body?.summaryEnabled,
        summaryHour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 7,
        summarySentOn: settings.notifications?.summarySentOn || '',
    }
    await db().collection('settings').updateOne({ _id: 'app' }, { $set: { notifications } })
    await audit(req, 'settings.notifications', { webhook: webhookUrl ? 'set' : 'empty' })
    res.json(await settingsView())
}))

router.post('/settings/api-key', requirePerm('settings.manage'), wrap(async (req, res) => {
    const action = cleanString(req.body?.action, 20)
    const settings = await getSettings()

    if (action === 'dismiss') {
        await db().collection('settings').updateOne({ _id: 'app' }, { $set: { apiKeyRevealEnc: '' } })

        if (existsSync(apiKeyFile())) {
            unlinkSync(apiKeyFile())
        }

        return res.json(await settingsView())
    }

    if (action === 'generate') {
        if (settings.apiKeyHash && !settings.apiKeyRevoked) {
            throw httpError(409, 'API key masih aktif. Gunakan regenerate.')
        }

        const apiKey = createApiKey()
        await saveApiKey(apiKey, req.user.username, req)
        return res.json(await settingsView())
    }

    if (action === 'regenerate') {
        if (req.body?.confirm !== 'REGENERATE') {
            throw httpError(422, 'Konfirmasi REGENERATE wajib diisi.')
        }

        const apiKey = createApiKey()
        await saveApiKey(apiKey, req.user.username, req)
        return res.json(await settingsView())
    }

    if (action === 'revoke') {
        if (req.body?.confirm !== 'REVOKE') {
            throw httpError(422, 'Konfirmasi REVOKE wajib diisi.')
        }

        await db().collection('settings').updateOne({ _id: 'app' }, {
            $set: { apiKeyHash: '', apiKeyPrefix: '', apiKeyRevoked: true, apiKeyRevealEnc: '' },
        })

        if (existsSync(apiKeyFile())) {
            unlinkSync(apiKeyFile())
        }

        await audit(req, 'apikey.revoke', {})
        return res.json(await settingsView())
    }

    throw httpError(422, 'Aksi API key tidak dikenal.')
}))

router.get('/ai', requirePerm('dashboard.view'), wrap(async (req, res) => {
    const view = await whatsAppView()
    const manage = allowed(req.user, 'settings.manage')

    if (!manage) {
        view.qr = ''
        view.allowedCount = view.allowedNumbers.length
        view.allowedNumbers = []
    }

    const chats = await listAiChats(20)
    res.json({
        model: datagoModel(),
        configured: !!datagoApiKey(),
        whatsapp: view,
        chats: manage ? chats : chats.filter((item) => item.source === 'web'),
    })
}))

router.put('/ai/whatsapp', requirePerm('settings.manage'), wrap(async (req, res) => {
    await updateWhatsApp({ enabled: !!req.body?.enabled, allowedNumbers: req.body?.allowedNumbers })
    await audit(req, 'ai.whatsapp', { enabled: !!req.body?.enabled })
    res.json(await whatsAppView())
}))

router.post('/ai/whatsapp/connect', requirePerm('settings.manage'), wrap(async (req, res) => {
    await connectWhatsApp()
    await audit(req, 'ai.whatsapp.connect', {})
    res.json(await whatsAppView())
}))

router.post('/ai/whatsapp/logout', requirePerm('settings.manage'), wrap(async (req, res) => {
    if (req.body?.confirm !== 'LOGOUT') {
        throw httpError(422, 'Konfirmasi LOGOUT wajib diisi.')
    }

    await logoutWhatsApp()
    await audit(req, 'ai.whatsapp.logout', {})
    res.json(await whatsAppView())
}))

router.post('/ai/ask', requirePerm('dashboard.view'), wrap(async (req, res) => {
    if (!rateLimit(`ai:${req.user.username}`, 20, 60000)) {
        throw httpError(429, 'Terlalu banyak pertanyaan. Coba lagi sebentar.')
    }

    const answer = await answerQuestion({ question: req.body?.question, from: req.user.username, source: 'web', permissions: req.user.permissions })
    res.json({ answer })
}))

export default router
