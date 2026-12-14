import { MongoClient } from 'mongodb'
import { mongoUri } from './config.js'

let client
let database

const connect = async () => {
    client = new MongoClient(mongoUri())
    await client.connect()
    database = client.db()
    await database.command({ ping: 1 })
    return database
}

const db = () => {
    if (!database) {
        throw new Error('Database belum terhubung.')
    }

    return database
}

const ensureIndexes = async () => {
    const database = db()
    await database.collection('servers').createIndex({ serverId: 1 }, { unique: true })
    await database.collection('servers').createIndex({ agentTokenHash: 1 }, { unique: true, sparse: true })
    await database.collection('metrics').createIndex({ serverId: 1, at: -1 })
    await database.collection('metrics').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 })
    await database.collection('alerts').createIndex({ serverId: 1, kind: 1, status: 1 })
    await database.collection('admin_sessions').createIndex({ tokenHash: 1 }, { unique: true })
    await database.collection('admin_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    await database.collection('users').createIndex({ username: 1 }, { unique: true })
    await database.collection('roles').createIndex({ name: 1 }, { unique: true })
    await database.collection('remote_actions').createIndex({ id: 1 }, { unique: true })
    await database.collection('remote_actions').createIndex({ idempotencyKey: 1 }, { unique: true, sparse: true })
    await database.collection('remote_actions').createIndex({ serverId: 1, createdAt: -1 })
    await database.collection('registration_events').createIndex({ at: -1 })
    await database.collection('audit').createIndex({ at: -1 })
    await database.collection('audit').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 })
    await database.collection('connection_events').createIndex({ at: -1 })
    await database.collection('connection_events').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })
    await database.collection('session_meta').createIndex({ serverId: 1, instanceId: 1 }, { unique: true })
    await database.collection('ai_chats').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })
}

export { connect, db, ensureIndexes }
