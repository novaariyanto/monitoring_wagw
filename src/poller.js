import { apiUrlOf } from './agents.js'
import { notifySessionDrop, openKind, resolveKind } from './alerts.js'
import { db } from './db.js'
import { cleanString } from './net.js'
import { presence } from './presence.js'
import { getSettings, pollOf } from './settings.js'
import { callAgent } from './wagw.js'

let timer = null
let kick = null
let running = false

const due = (at, seconds) => !at || Date.now() - new Date(at).getTime() >= seconds * 1000

const pool = async (items, limit, worker) => {
    let index = 0
    const run = async () => {
        while (index < items.length) {
            const current = items[index]
            index += 1
            await worker(current)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
}

const diffSessions = async (server, list) => {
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

const pollServer = async (server, settings) => {
    if (server.revoked || server.monitoringEnabled === false) {
        return
    }

    const poll = pollOf(settings)
    const cache = server.cache || {}
    const jobs = []

    if (due(cache.pm2At, poll.pm2)) {
        jobs.push(async () => {
            const data = await callAgent(server, 'GET', '/pm2/processes')
            const list = Array.isArray(data) ? data : []
            return { 'cache.pm2': list, 'cache.pm2At': new Date(), ...(list[0] ? { pm2: list[0] } : {}) }
        })
    }

    if (due(cache.summaryAt, poll.summary)) {
        jobs.push(async () => {
            const data = await callAgent(server, 'GET', '/sessions/summary')
            return { 'cache.summary': data, 'cache.summaryAt': new Date() }
        })
    }

    if (due(cache.sessionsAt, poll.sessions)) {
        jobs.push(async () => {
            const data = await callAgent(server, 'GET', '/sessions')
            const list = Array.isArray(data) ? data : []
            await diffSessions(server, list)
            return { 'cache.sessions': list, 'cache.sessionsAt': new Date() }
        })
    }

    if (due(cache.storageAt, poll.storage)) {
        jobs.push(async () => {
            const data = await callAgent(server, 'GET', '/server/storage')
            return { 'cache.storage': data, 'cache.storageAt': new Date() }
        })
    }

    if (due(cache.logsAt, poll.logs)) {
        jobs.push(async () => {
            const data = await callAgent(server, 'GET', '/logs')
            return { 'cache.logs': Array.isArray(data) ? data.slice(0, 100) : [], 'cache.logsAt': new Date() }
        })
    }

    if (due(cache.infoAt, 300)) {
        jobs.push(async () => {
            const info = await callAgent(server, 'GET', '/server/info')
            const apiUrl = apiUrlOf(info?.apiUrl)
            const patch = { 'cache.infoAt': new Date() }

            if (info?.hostname) patch.hostname = cleanString(info.hostname, 120)
            if (info?.ip) patch.ip = cleanString(info.ip, 64)
            if (info?.name) patch.name = cleanString(info.name, 120)
            if (apiUrl) patch.apiUrl = apiUrl

            return patch
        })
    }

    if (!jobs.length) {
        return
    }

    const patch = { managementCheckedAt: new Date() }
    let failed = null

    for (const job of jobs) {
        try {
            Object.assign(patch, await job())
        } catch (error) {
            failed = error.message || 'API manajemen gagal.'
        }
    }

    patch.managementReachable = !failed
    patch.managementError = failed
    await db().collection('servers').updateOne({ serverId: server.serverId }, { $set: patch })

    if (failed && server.managementReachable !== false) {
        await openKind(server, 'management', 'warning', `Management API tidak dapat dihubungi. ${failed}`)
    }

    if (!failed && server.managementReachable === false) {
        await resolveKind(server.serverId, 'management', 'Management API kembali.')
    }
}

const reconcile = async (settings) => {
    const threshold = Number(settings.offlineThresholdSeconds) || 90
    const servers = await db().collection('servers').find().toArray()

    for (const server of servers) {
        const next = presence(server, threshold)

        if (next.status !== server.status || next.health !== server.health) {
            await db().collection('servers').updateOne({ serverId: server.serverId }, { $set: { status: next.status, health: next.health } })
        }

        if (next.status === 'offline' && server.status !== 'offline' && server.lastHeartbeatAt) {
            await openKind(server, 'offline', 'warning', 'Heartbeat tidak diterima dalam ambang offline.')

            for (const kind of ['cpu', 'ram', 'disk', 'lag']) {
                await resolveKind(server.serverId, kind, 'Server offline.')
            }
        } else if (server.status === 'offline' && next.status !== 'offline') {
            await resolveKind(server.serverId, 'offline', 'Server kembali terpantau.')
        }
    }
}

const pm2Verified = (action, server) => {
    const pm2 = server?.pm2
    const meta = action.meta || {}

    if (!pm2 || !server.lastHeartbeatAt || new Date(server.lastHeartbeatAt) <= new Date(action.createdAt)) {
        return false
    }

    if (meta.pid != null && pm2.pid != null && pm2.pid !== meta.pid) {
        return true
    }

    if (meta.restartCount != null && Number(pm2.restartCount) > Number(meta.restartCount)) {
        return true
    }

    return meta.uptime != null && pm2.uptime != null && pm2.uptime + 5 < meta.uptime
}

const syncActions = async () => {
    const pending = await db().collection('remote_actions').find({ status: { $in: ['queued', 'running'] } }).toArray()

    for (const action of pending) {
        const age = Date.now() - new Date(action.createdAt).getTime()
        const server = await db().collection('servers').findOne({ serverId: action.serverId })
        const limit = action.type === 'pm2.restart' ? 180000 : 90000
        let status = action.status
        let error = action.error || ''
        let remoteStatus = action.remoteStatus || ''

        if (action.remoteActionId && server && !server.revoked) {
            try {
                const remote = await callAgent(server, 'GET', `/actions/${action.remoteActionId}`)
                remoteStatus = remote?.status || remoteStatus

                if (remoteStatus === 'failed') {
                    status = 'failed'
                    error = remote?.error || 'Aksi gagal di WAGW.'
                } else if (remoteStatus === 'succeeded' && action.type !== 'pm2.restart') {
                    status = 'succeeded'
                }
            } catch {
                // Proses bisa sedang restart. Status tetap berjalan sampai batas waktu.
            }
        }

        if (action.type === 'pm2.restart' && pm2Verified(action, server)) {
            status = 'verified'
            error = ''
        }

        if (status !== 'verified' && status !== 'failed' && status !== 'succeeded' && age > limit) {
            status = 'failed'
            error = action.type === 'pm2.restart' ? 'Restart tidak terverifikasi dalam 3 menit.' : 'Aksi sesi tidak selesai dalam 90 detik.'
        }

        if (status !== action.status || remoteStatus !== action.remoteStatus || error !== (action.error || '')) {
            await db().collection('remote_actions').updateOne({ id: action.id }, {
                $set: { status, remoteStatus, error, updatedAt: new Date() },
            })
        }
    }
}

const tick = async () => {
    const settings = await getSettings()
    const servers = await db().collection('servers').find().toArray()
    await pool(servers, 3, async (server) => {
        try {
            await pollServer(server, settings)
        } catch (error) {
            console.log('poll gagal', server.serverId, error.message)
        }
    })
    await reconcile(settings)
    await syncActions()
}

const startPoller = () => {
    const loop = async () => {
        if (running) {
            return
        }

        running = true

        try {
            await tick()
        } catch (error) {
            console.log('poller gagal', error.message)
        } finally {
            running = false
        }
    }

    timer = setInterval(loop, 5000)
    kick = setTimeout(loop, 1500)
}

const stopPoller = () => {
    clearInterval(timer)
    clearTimeout(kick)
    timer = null
    kick = null
}

export { startPoller, stopPoller }
