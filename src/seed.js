import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { adminPassword, adminUsername, dataDir, privateAllowlist, publicUrl } from './config.js'
import { encrypt, hashPassword, hashToken } from './crypto.js'
import { db } from './db.js'
import { DEFAULT_ROLES } from './permissions.js'

const apiKeyFile = () => join(dataDir, 'registration-api-key.txt')

const createApiKey = () => `wagw_${randomBytes(24).toString('base64url')}`

const seed = async () => {
    mkdirSync(dataDir, { recursive: true })
    const roles = db().collection('roles')

    for (const role of DEFAULT_ROLES) {
        const found = await roles.findOne({ name: role.name })

        if (!found) {
            await roles.insertOne(role)
        }
    }

    const users = db().collection('users')
    const settings = db().collection('settings')
    const username = adminUsername()
    const passwordFile = join(dataDir, 'admin-initial-password.txt')
    const freshInstall = !await settings.findOne({ _id: 'app' })
    let password = ''

    if (await users.countDocuments() === 0) {
        password = adminPassword() || randomBytes(9).toString('base64url')
        await users.insertOne({
            username,
            passwordHash: hashPassword(password),
            role: 'admin',
            disabled: false,
            createdAt: new Date(),
        })

        if (!adminPassword()) {
            writeFileSync(passwordFile, `${username}\n${password}\n`, { mode: 0o600 })
        }
    } else if (freshInstall && !adminPassword() && !existsSync(passwordFile)) {
        password = randomBytes(9).toString('base64url')
        const updated = await users.updateOne({ username, role: 'admin' }, { $set: { passwordHash: hashPassword(password) } })

        if (updated.matchedCount) {
            writeFileSync(passwordFile, `${username}\n${password}\n`, { mode: 0o600 })
        } else {
            password = ''
        }
    }

    let apiKey = ''

    if (freshInstall) {
        apiKey = createApiKey()
        const now = new Date()
        await settings.insertOne({
            _id: 'app',
            registrationEnabled: true,
            apiKeyHash: hashToken(apiKey),
            apiKeyPrefix: apiKey.slice(0, 10),
            apiKeyCreatedAt: now,
            apiKeyLastUsedAt: null,
            apiKeyRevoked: false,
            apiKeyRevealEnc: encrypt(apiKey),
            registrationAllowlist: [],
            publicUrl: publicUrl(),
            offlineThresholdSeconds: 90,
            poll: { pm2: 30, summary: 60, sessions: 120, storage: 900, logs: 120 },
            privateAllowlist: privateAllowlist(),
            notifications: { webhookUrl: '', onWarning: true, onCritical: true, onOffline: true, whatsapp: true, onSession: true, summaryEnabled: true, summaryHour: 7, summarySentOn: '' },
        })
        writeFileSync(apiKeyFile(), apiKey, { mode: 0o600 })
    }

    return { username, password, apiKey }
}

export { seed, createApiKey, apiKeyFile }
