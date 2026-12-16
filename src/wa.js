import { mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, getInteractiveResponse, useMultiFileAuthState } from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import { answerQuestion } from './ai.js'
import { dataDir } from './config.js'
import { db } from './db.js'
import { httpError } from './net.js'
import { getSettings } from './settings.js'
import { handleWaTurn } from './wa-menu.js'

const authDir = () => join(dataDir, 'wa-auth')
const logger = pino({ level: 'silent' })

let sock = null
let status = 'disconnected'
let qr = ''
let phone = ''
let lastError = ''
let generation = 0
let hold = false
let retryTimer = null
const seen = new Set()
const busy = new Set()
const hits = new Map()

const normalizePhone = (value) => {
    let digits = String(value || '').replace(/\D/g, '')

    if (!digits) {
        return ''
    }

    if (digits.startsWith('0')) {
        digits = `62${digits.slice(1)}`
    } else if (digits.startsWith('8')) {
        digits = `62${digits}`
    }

    return digits.length >= 10 && digits.length <= 15 ? digits : ''
}

const phoneList = (value) => {
    const source = Array.isArray(value) ? value : String(value || '').split(/[\n,;]/)
    const filled = source.map((item) => String(item || '').trim()).filter(Boolean)
    const numbers = [...new Set(filled.map(normalizePhone).filter(Boolean))]

    if (filled.some((item) => !normalizePhone(item))) {
        throw httpError(422, 'Ada nomor yang tidak valid. Gunakan format 628123456789.')
    }

    if (numbers.length > 30) {
        throw httpError(422, 'Maksimal 30 nomor.')
    }

    return numbers
}

const phoneOf = (sockUser) => normalizePhone(String(sockUser?.id || '').split('@')[0].split(':')[0])

const textOf = (message) => {
    if (!message) {
        return ''
    }

    const wrapped = message.ephemeralMessage?.message
        || message.viewOnceMessage?.message
        || message.viewOnceMessageV2?.message
        || message.documentWithCaptionMessage?.message

    if (wrapped) {
        return textOf(wrapped)
    }

    return message.conversation || message.extendedTextMessage?.text || message.imageMessage?.caption || ''
}

const candidatesOf = (key) => {
    const raw = [key.remoteJidAlt, key.participantAlt, key.remoteJid, key.participant, key.remoteJidUsername, key.participantUsername]
    return [...new Set(raw.map((item) => normalizePhone(String(item || '').split('@')[0].split(':')[0])).filter(Boolean))]
}

const allowRate = (number) => {
    const now = Date.now()
    const recent = (hits.get(number) || []).filter((at) => now - at < 60000)

    if (recent.length >= 8) {
        hits.set(number, recent)
        return false
    }

    recent.push(now)
    hits.set(number, recent)
    return true
}

const endSocket = async () => {
    const current = sock
    sock = null

    if (!current) {
        return
    }

    try {
        await current.end(undefined)
    } catch {
        // socket sudah tertutup
    }
}

const scheduleReconnect = () => {
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => {
        if (!hold) {
            openSocket().catch((error) => {
                lastError = error.message || 'Gagal menyambungkan WhatsApp.'
                status = 'disconnected'
            })
        }
    }, 3000)
}

const onMessage = async (current, msg) => {
    const key = msg.key || {}
    const jid = String(key.remoteJid || '')

    if (key.fromMe || !key.id || seen.has(key.id) || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) {
        return
    }

    seen.add(key.id)

    if (seen.size > 500) {
        seen.clear()
    }

    const seconds = Number(msg.messageTimestamp?.toString?.() || msg.messageTimestamp || 0)

    if (seconds && Date.now() - seconds * 1000 > 120000) {
        return
    }

    const choice = getInteractiveResponse(msg)
    const choiceId = String(choice?.id || '').trim()
    const question = String(textOf(msg.message) || choice?.text || '').trim()

    if (!choiceId && question.length < 2) {
        return
    }

    const settings = await getSettings()

    if (settings.wa?.enabled === false) {
        return
    }

    const allowed = new Set(settings.wa?.allowedNumbers || [])
    const from = candidatesOf(key).find((number) => allowed.has(number))

    if (!from || busy.has(from)) {
        return
    }

    busy.add(from)

    try {
        if (sock !== current) {
            return
        }

        if (!allowRate(from)) {
            await current.sendMessage(jid, { text: 'Terlalu banyak pertanyaan. Coba lagi sebentar.' })
            return
        }

        const text = !choiceId && question.length > 500 ? '' : question

        if (!choiceId && !text) {
            await current.sendMessage(jid, { text: 'Pertanyaan terlalu panjang. Maksimal 500 karakter.' })
            return
        }

        const handled = await handleWaTurn({
            sock: current,
            jid,
            from,
            text,
            choiceId,
            ask: (value) => answerQuestion({
                question: value,
                from,
                source: 'whatsapp',
                permissions: ['sessions.manage', 'pm2.restart', 'servers.manage', 'servers.revoke', 'alerts.manage'],
            }),
        })

        if (handled) {
            await current.readMessages?.([key]).catch(() => {})
            return
        }

        await current.sendPresenceUpdate?.('composing', jid)
        const answer = await answerQuestion({
            question: text,
            from,
            source: 'whatsapp',
            permissions: ['sessions.manage', 'pm2.restart', 'servers.manage', 'servers.revoke', 'alerts.manage'],
        })

        if (sock !== current) {
            return
        }

        await current.sendPresenceUpdate?.('paused', jid)
        await current.sendMessage(jid, { text: answer })
        await current.readMessages?.([key]).catch(() => {})
    } catch (error) {
        if (sock === current) {
            await current.sendMessage(jid, { text: error.message || 'Gagal menjawab.' }).catch(() => {})
        }
    } finally {
        busy.delete(from)
    }
}

const openSocket = async () => {
    if (hold) {
        return
    }

    const token = ++generation
    await endSocket()
    status = 'connecting'
    qr = ''
    lastError = ''
    mkdirSync(authDir(), { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(authDir())

    if (token !== generation || hold) {
        return
    }

    let version

    try {
        version = (await fetchLatestBaileysVersion()).version
    } catch {
        version = undefined
    }

    if (token !== generation || hold) {
        return
    }

    const created = makeWASocket({
        auth: state,
        logger,
        ...(version ? { version } : {}),
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        generateHighQualityLinkPreview: false,
        getMessage: async () => undefined,
    })

    if (token !== generation || hold) {
        await created.end(undefined).catch(() => {})
        return
    }

    created._token = token
    sock = created
    created.ev.on('creds.update', async () => {
        if (created._token !== generation || hold) {
            return
        }

        phone = phoneOf(created.user) || phone
        await saveCreds()
    })
    created.ev.on('connection.update', async (update) => {
        if (created._token !== generation || hold) {
            return
        }

        if (update.qr) {
            status = 'qr'
            phone = ''
            qr = await QRCode.toDataURL(update.qr, { margin: 1, width: 280 })
        }

        if (update.connection === 'open') {
            status = 'open'
            qr = ''
            lastError = ''
            phone = phoneOf(created.user)
        }

        if (update.connection === 'close') {
            const code = update.lastDisconnect?.error?.output?.statusCode
            qr = ''

            if (code === DisconnectReason.loggedOut) {
                status = 'logged_out'
                phone = ''
                lastError = 'Sesi WhatsApp berakhir. Hubungkan lagi untuk memindai QR baru.'
                return
            }

            if (code === DisconnectReason.connectionReplaced) {
                status = 'disconnected'
                lastError = 'Sesi WhatsApp sedang dipakai di tempat lain.'
                return
            }

            status = 'disconnected'
            lastError = code ? `Koneksi WhatsApp tertutup (${code}). Menyambungkan ulang.` : 'Koneksi WhatsApp tertutup. Menyambungkan ulang.'
            scheduleReconnect()
        }
    })
    created.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || created._token !== generation) {
            return
        }

        for (const msg of messages) {
            await onMessage(created, msg)
        }
    })
}

const startWhatsApp = async () => {
    const settings = await getSettings()

    if (settings.wa?.enabled === false) {
        hold = true
        status = 'disabled'
        return
    }

    hold = false
    await openSocket()
}

const stopWhatsApp = async () => {
    hold = true
    generation += 1
    clearTimeout(retryTimer)
    await endSocket()
}

const connectWhatsApp = async () => {
    hold = false
    clearTimeout(retryTimer)
    await db().collection('settings').updateOne({ _id: 'app' }, { $set: { 'wa.enabled': true } })

    if (status === 'logged_out') {
        rmSync(authDir(), { recursive: true, force: true })
    }

    await openSocket()
}

const logoutWhatsApp = async () => {
    hold = true
    generation += 1
    clearTimeout(retryTimer)
    status = 'logged_out'
    qr = ''
    phone = ''
    lastError = ''
    const current = sock
    sock = null

    try {
        await current?.logout('Logout dari Monitoring Center')
    } catch {
        try {
            await current?.end(undefined)
        } catch {
            // sudah tertutup
        }
    }

    rmSync(authDir(), { recursive: true, force: true })
    await db().collection('settings').updateOne({ _id: 'app' }, { $set: { 'wa.enabled': false } })
}

const updateWhatsApp = async ({ enabled, allowedNumbers }) => {
    const numbers = phoneList(allowedNumbers)
    await db().collection('settings').updateOne({ _id: 'app' }, {
        $set: { 'wa.enabled': !!enabled, 'wa.allowedNumbers': numbers },
    })

    if (!enabled) {
        hold = true
        generation += 1
        clearTimeout(retryTimer)
        status = 'disabled'
        qr = ''
        await endSocket()
        return
    }

    hold = false

    if (!sock || status === 'disabled' || status === 'logged_out' || status === 'disconnected') {
        if (status === 'logged_out') {
            rmSync(authDir(), { recursive: true, force: true })
        }

        await openSocket()
    }
}

const broadcastWhatsApp = async (text) => {
    const current = sock

    if (!current || status !== 'open') {
        return 0
    }

    const settings = await getSettings()

    if (settings.wa?.enabled === false) {
        return 0
    }

    const body = String(text || '').slice(0, 3500)
    let sent = 0

    for (const number of settings.wa?.allowedNumbers || []) {
        try {
            await current.sendMessage(`${number}@s.whatsapp.net`, { text: body })
            sent += 1
        } catch (error) {
            console.log('WhatsApp gagal mengirim', error.message)
        }
    }

    return sent
}

const whatsAppView = async () => {
    const settings = await getSettings()

    return {
        status,
        phone,
        qr,
        enabled: settings.wa?.enabled !== false,
        allowedNumbers: settings.wa?.allowedNumbers || [],
        lastError,
    }
}

export { broadcastWhatsApp, connectWhatsApp, logoutWhatsApp, startWhatsApp, stopWhatsApp, updateWhatsApp, whatsAppView }
