import { Router } from 'express'
import { notifySessionDrop, resolveKind, syncMetricAlerts } from './alerts.js'
import { encrypt, hashToken, randomToken, tokenEquals } from './crypto.js'
import { db } from './db.js'
import { cleanString, clientIp, ipAllowedByList, isUuid, safeId, wrap } from './net.js'
import { defaultThresholds, healthOf, presence } from './presence.js'
import { getSettings } from './settings.js'

const buckets = new Map()

const rateLimit = (key, limit, windowMs) => {
    const now = Date.now()
    const hits = (buckets.get(key) || []).filter((at) => now - at < windowMs)

    if (hits.length >= limit) {
        buckets.set(key, hits)
        return false
    }

    hits.push(now)
    buckets.set(key, hits)
    return true
}

const bearer = (req) => {
    const header = String(req.headers.authorization || '')
    return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

const num = (value) => {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
}

const apiUrlOf = (value) => {
    const raw = cleanString(value, 300)

    if (!raw) {
        return ''
    }

    try {
        const url = new URL(raw)

        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            return ''
        }

        url.hash = ''
        url.search = ''
        return url.toString().replace(/\/$/, '')
    } catch {
        return ''
    }
}

const snapshot = (body) => {
    const memory = body.memory || {}
    const disk = body.disk || {}
    const swap = body.swap || {}
    const network = body.network || {}
    const sessions = body.sessions || {}
    const uptime = body.uptime || {}
    const diskTotal = num(disk.total)
    const diskFree = num(disk.free)
    const diskUsed = diskTotal != null && diskFree != null ? Math.max(0, diskTotal - diskFree) : null

    return {
        cpu: num(body.cpu),
        ramPercent: num(memory.percent),
        ramUsed: num(memory.used),
        ramTotal: num(memory.total),
        diskPercent: diskTotal ? Math.round((diskUsed / diskTotal) * 1000) / 10 : null,
        diskUsed,
        diskTotal,
        swapUsed: num(swap.used),
        swapTotal: num(swap.total),
        netRx: num(network.rx),
        netTx: num(network.tx),
        eventLoopLagMs: num(body.eventLoopLagMs),
        processCpu: num(body.process?.cpuPercent),
        processRss: num(body.process?.rss),
        sessionsTotal: num(sessions.total) ?? 0,
        sessionsConnected: num(sessions.connected) ?? 0,
        sessionsDisconnected: num(sessions.disconnected) ?? 0,
        sessionsReconnecting: num(sessions.reconnecting) ?? 0,
        sessionsLoggedOut: num(sessions.loggedOut) ?? 0,
        storageBytes: num(sessions.storageBytes) ?? 0,
        uptimeServer: num(uptime.server),
        uptimeApp: num(uptime.application),
    }
}

const pm2Of = (value) => {
    if (!value || typeof value !== 'object') {
        return null
    }

    return {
        name: cleanString(value.name, 80) || null,
        pmId: value.pmId ?? null,
        pid: num(value.pid),
        status: cleanString(value.status, 40) || null,
        restartCount: num(value.restartCount) ?? 0,
        uptime: num(value.uptime),
    }
}

const sessionListOf = (value) => {
    if (!Array.isArray(value)) {
        return null
    }

    const list = []

    for (const item of value.slice(0, 200)) {
        if (!item || typeof item !== 'object') {
            continue
        }

        const instanceId = cleanString(item.instanceId, 64)

        if (!safeId(instanceId)) {
            continue
        }

        list.push({
            instanceId,
            status: cleanString(item.status, 40) || 'unknown',
            connected: !!item.connected,
            reconnecting: !!item.reconnecting,
            authStatus: cleanString(item.authStatus, 40) || '',
            bytes: num(item.bytes),
        })
    }

    return list
}

const rememberSessions = async (server, list) => {
    if (!server.cache?.sessionsAt) {
        return
    }

    const previous = new Map((server.cache.sessions || []).map((item) => [item.instanceId, item.status]))

    for (const item of list) {
        const before = previous.get(item.instanceId)

        if (!before || before === item.status) {
            continue
        }

        await db().collection('connection_events').insertOne({
            serverId: server.serverId,
            serverName: server.displayName || server.name,
            instanceId: item.instanceId,
            from: before,
            to: item.status,
            at: new Date(),
        })

        const update = { $set: { lastStatusAt: new Date(), status: item.status } }

        if (item.status === 'connected') {
            update.$set.lastConnectedAt = new Date()
        }

        if (item.status === 'reconnecting') {
            update.$inc = { reconnectCount: 1 }
        } else {
            update.$setOnInsert = { reconnectCount: 0 }
        }

        await db().collection('session_meta').updateOne(
            { serverId: server.serverId, instanceId: item.instanceId },
            update,
            { upsert: true },
        )
        await notifySessionDrop(server, item.instanceId, before, item.status)
    }
}

const sessionsOf = (metrics) => ({
    total: metrics.sessionsTotal,
    connected: metrics.sessionsConnected,
    disconnected: metrics.sessionsDisconnected,
    reconnecting: metrics.sessionsReconnecting,
    loggedOut: metrics.sessionsLoggedOut,
    storageBytes: metrics.storageBytes,
})

const recordRegistration = async (entry) => {
    await db().collection('registration_events').insertOne({ at: new Date(), ...entry })
}

const router = Router()

router.post('/register', wrap(async (req, res) => {
    const ip = clientIp(req)

    if (!rateLimit(`register:${ip}`, 30, 60000)) {
        return res.status(429).json({ message: 'Terlalu banyak registrasi.' })
    }

    const settings = await getSettings()
    const token = bearer(req)

    if (!settings.apiKeyHash || settings.apiKeyRevoked || !tokenEquals(token, settings.apiKeyHash)) {
        return res.status(401).json({ message: 'API key registrasi tidak valid.' })
    }

    await db().collection('settings').updateOne({ _id: 'app' }, { $set: { apiKeyLastUsedAt: new Date() } })

    if (settings.registrationEnabled === false) {
        return res.status(403).json({ message: 'Registrasi otomatis sedang dimatikan.' })
    }

    if (!ipAllowedByList(ip, settings.registrationAllowlist || [])) {
        return res.status(403).json({ message: 'Alamat IP tidak ada di allowlist registrasi.' })
    }

    const body = req.body

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(422).json({ message: 'Payload registrasi tidak valid.' })
    }

    const serverId = cleanString(body.serverId, 64)

    if (!isUuid(serverId) || (body.server?.id && body.server.id !== serverId)) {
        return res.status(422).json({ message: 'UUID server tidak valid.' })
    }

    const apiUrl = apiUrlOf(body.server?.apiUrl)
    const name = cleanString(body.server?.name, 120)

    if (!name || !apiUrl) {
        return res.status(422).json({ message: 'Nama server dan API URL wajib diisi.' })
    }

    const port = Number(body.server?.port)
    const profile = {
        name,
        hostname: cleanString(body.server?.hostname, 120),
        ip: cleanString(body.server?.ip, 64),
        apiUrl,
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
        os: cleanString(body.server?.os, 120),
        cpuInfo: body.server?.cpu && typeof body.server.cpu === 'object' ? {
            model: cleanString(body.server.cpu.model, 160),
            cores: num(body.server.cpu.cores),
        } : null,
        memoryTotal: num(body.server?.memoryTotal),
        diskTotal: num(body.server?.diskTotal),
        application: {
            name: cleanString(body.application?.name, 40),
            version: cleanString(body.application?.version, 40),
            node: cleanString(body.application?.node, 40),
            baileys: cleanString(body.application?.baileys, 40),
        },
        pm2: pm2Of(body.pm2),
        sessions: body.sessions && typeof body.sessions === 'object' && !Array.isArray(body.sessions) ? {
            total: num(body.sessions.total) ?? 0,
            connected: num(body.sessions.connected) ?? 0,
            disconnected: num(body.sessions.disconnected) ?? 0,
            reconnecting: num(body.sessions.reconnecting) ?? 0,
            loggedOut: num(body.sessions.loggedOut) ?? 0,
            storageBytes: num(body.sessions.storageBytes) ?? 0,
        } : null,
        lastRegistrationAt: new Date(),
        registrationIp: ip,
        updatedAt: new Date(),
    }

    const servers = db().collection('servers')
    const existing = await servers.findOne({ serverId })
    const listed = sessionListOf(body.sessions?.items)
    const sessionCache = listed ? { 'cache.sessions': listed, 'cache.sessionsAt': new Date(), 'cache.sessionsTruncated': !!body.sessions?.itemsTruncated } : {}

    if (existing?.revoked) {
        await recordRegistration({ serverId, name, ip: profile.ip, remoteIp: ip, result: 'rejected', reason: 'revoked' })
        return res.status(403).json({ message: 'Akses server telah dicabut.' })
    }

    if (existing && !tokenEquals(body.proof, existing.agentTokenHash)) {
        await recordRegistration({ serverId, name, ip: profile.ip, remoteIp: ip, result: 'rejected', reason: 'proof' })
        return res.status(409).json({ message: 'Bukti kepemilikan tidak cocok.' })
    }

    const agentToken = randomToken()
    const managementToken = randomToken()
    const credentials = {
        agentTokenHash: hashToken(agentToken),
        managementTokenEnc: encrypt(managementToken),
    }

    if (!existing) {
        await servers.insertOne({
            serverId,
            ...profile,
            ...credentials,
            displayName: '',
            description: '',
            tags: [],
            status: 'offline',
            health: 'ok',
            monitoringEnabled: true,
            revoked: false,
            thresholds: defaultThresholds(),
            firstRegisteredAt: new Date(),
            lastHeartbeatAt: null,
            metrics: null,
            managementReachable: null,
            managementError: null,
            managementCheckedAt: null,
            cache: listed ? { sessions: listed, sessionsAt: new Date(), sessionsTruncated: !!body.sessions?.itemsTruncated } : {},
        })
        await recordRegistration({ serverId, name, ip: profile.ip, remoteIp: ip, result: 'created', reason: '' })
        return res.status(201).json({
            data: { registered: true, serverId, agentToken, managementToken },
        })
    }

    await servers.updateOne({ serverId }, { $set: { ...profile, ...credentials, ...sessionCache } })
    await recordRegistration({ serverId, name, ip: profile.ip, remoteIp: ip, result: 'updated', reason: '' })
    return res.status(200).json({
        data: { registered: true, serverId, agentToken, managementToken },
    })
}))

router.post('/heartbeat', wrap(async (req, res) => {
    const ip = clientIp(req)

    if (!rateLimit(`heartbeat:${ip}`, 3000, 60000)) {
        return res.status(200).json({ data: { ok: true, skipped: true } })
    }

    const token = bearer(req)
    const servers = db().collection('servers')
    const server = token ? await servers.findOne({ agentTokenHash: hashToken(token) }) : null

    if (!server || !tokenEquals(token, server.agentTokenHash)) {
        tokenEquals(token || 'x', '0'.repeat(64))
        return res.status(401).json({ message: 'Credential heartbeat tidak valid.' })
    }

    if (server.revoked) {
        return res.status(403).json({ message: 'Akses server telah dicabut.' })
    }

    const body = req.body

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(422).json({ message: 'Payload heartbeat tidak valid.' })
    }

    if (body.serverId && body.serverId !== server.serverId) {
        return res.status(403).json({ message: 'Heartbeat tidak sesuai server.' })
    }

    const metrics = snapshot(body)
    const pm2 = pm2Of(body.pm2) || server.pm2
    const listed = sessionListOf(body.sessions?.items)
    const now = new Date()
    const tooSoon = server.lastHeartbeatAt && now.getTime() - new Date(server.lastHeartbeatAt).getTime() < 5000
    const settings = await getSettings()
    const enabled = server.monitoringEnabled !== false
    const next = enabled
        ? { status: 'online', health: healthOf(metrics, server.thresholds) }
        : presence({ ...server, monitoringEnabled: false }, settings.offlineThresholdSeconds || 90)

    await servers.updateOne({ serverId: server.serverId }, {
        $set: {
            metrics,
            pm2,
            sessions: sessionsOf(metrics),
            ...(listed ? { 'cache.sessions': listed, 'cache.sessionsAt': now, 'cache.sessionsTruncated': !!body.sessions?.itemsTruncated } : {}),
            lastHeartbeatAt: now,
            status: next.status,
            health: next.health,
            updatedAt: now,
        },
    })

    if (listed) {
        await rememberSessions(server, listed)
    }

    if (enabled && !tooSoon) {
        await db().collection('metrics').insertOne({ serverId: server.serverId, at: now, ...metrics, pm2 })
        await syncMetricAlerts({ ...server, thresholds: server.thresholds }, metrics)
        await resolveKind(server.serverId, 'offline', 'Heartbeat diterima.')
    }

    res.json({ data: { ok: true, serverId: server.serverId } })
}))

export { apiUrlOf }
export default router
