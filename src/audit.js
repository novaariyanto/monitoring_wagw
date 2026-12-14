import { db } from './db.js'
import { clientIp } from './net.js'

const audit = async (req, action, detail = {}, actor) => {
    await db().collection('audit').insertOne({
        at: new Date(),
        actor: actor || req?.user?.username || 'sistem',
        action,
        detail,
        ip: req ? clientIp(req) : '',
    })
}

export { audit }
